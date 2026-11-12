import { spawn } from "node:child_process"
import { access, readlink } from "node:fs/promises"
import { ManagedPidfd } from "../../src/managed-linux/pidfd.js"

// Probe prerequisites independently of the launcher/helper being tested. Strict native
// owners fail rather than skip; ordinary Linux CI need not enable user namespaces.
export const managedCapability = await probe()
if (!managedCapability.available) {
  console.warn(`Managed Linux native capability unavailable: ${managedCapability.reason}`)
  if (process.env.OPENCODE_TEST_MANAGED_LINUX === "1") throw new Error(managedCapability.reason)
}

async function probe() {
  if (process.platform !== "linux") return { available: false, reason: "requires Linux" }
  const prerequisites = await Promise.allSettled([
    access("/usr/bin/bwrap"),
    access("/usr/bin/cc"),
    ...["bin", "lib", "lib64"].map(async (name) => {
      if ((await readlink(`/${name}`)) !== (name === "bin" ? "usr/bin" : "usr/lib"))
        throw new Error(`unsupported /${name} runtime link`)
    }),
  ])
  const missing = prerequisites.find((result) => result.status === "rejected")
  if (missing?.status === "rejected") return { available: false, reason: String(missing.reason) }
  const native = await ManagedPidfd.load().catch((error: unknown) => ({ error }))
  if ("error" in native) return { available: false, reason: String(native.error) }
  const child = spawn(
    "/usr/bin/bwrap",
    [
      "--unshare-user",
      "--unshare-pid",
      "--unshare-net",
      "--unshare-ipc",
      "--unshare-uts",
      "--unshare-cgroup",
      "--disable-userns",
      "--assert-userns-disabled",
      "--cap-drop",
      "ALL",
      "--die-with-parent",
      "--new-session",
      "--clearenv",
      "--ro-bind",
      "/usr",
      "/usr",
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib",
      "/lib64",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "/usr/bin/true",
    ],
    { env: {}, cwd: "/", stdio: ["ignore", "pipe", "pipe"] },
  )
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once("exit", resolve)
    child.once("error", reject)
  })
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  const pid = child.pid
  const target = pid
    ? (() => {
        try {
          return native.monitor(pid)
        } catch {
          return undefined
        }
      })()
    : undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const [code, messages] = await Promise.race([
      Promise.all([ended, output]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Never fall back to a numeric signal when the probe raced identity capture.
          try {
            target?.kill()
          } catch (error) {
            reject(new Error("Managed capability probe cleanup failed", { cause: error }))
            return
          }
          reject(new Error("Managed capability probe timed out; cleanup is not certified"))
        }, 10_000)
      }),
    ])
    if (code === null) throw new Error("Managed capability probe did not terminate normally")
    return {
      available: code === 0,
      reason: code === 0 ? "mandatory namespaces and pidfds usable" : messages.join("\n").trim(),
    }
  } finally {
    clearTimeout(timer)
    target?.close()
    native.close()
  }
}
