import { dlopen } from "bun:ffi"
import {
  closeSync,
  constants,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { readdir } from "node:fs/promises"
import { ManagedLinux } from "../../src/managed-linux.js"
import { ManagedPidfd } from "../../src/managed-linux/pidfd.js"
import { ManagedWait } from "../../src/managed-linux/wait.js"

const root = process.argv[2]!
const mode = process.argv[3]!
const workspace = `${root}/workspace`

if (["bad-elf", "hardlink", "missing", "success", "compile-failed"].includes(mode)) {
  const native = await ManagedPidfd.load()
  const changed = { value: false }
  try {
    const helper = await ManagedWait.create(workspace, native, () => {
      const dir = readdirSync(root).find((entry) => entry.startsWith("opencode-managed-wait-"))
      if (!dir || changed.value) return
      if (mode === "compile-failed") {
        if (!existsSync(`${root}/${dir}/wait.c`) || statSync(`${root}/${dir}/wait.c`).size === 0) return
        changed.value = true
        const limit = Bun.spawnSync(["/usr/bin/prlimit", "--pid", String(process.pid), "--fsize=0:0"], { env: {} })
        if (limit.exitCode !== 0) throw new Error("Cannot set owned compiler output limit")
        return
      }
      const partial = `${root}/${dir}/wait.partial`
      if (!existsSync(partial) || !["bad-elf", "hardlink", "missing"].includes(mode)) return
      if (children(process.pid).length) return
      // This genuine cancellation-check boundary is also immediately before ELF validation.
      // Only modify a completed binary: GCC's initially empty output is not sufficient.
      if (readFileSync(partial).subarray(0, 4).toString("hex") !== "7f454c46") return
      changed.value = true
      if (mode === "bad-elf") writeFileSync(partial, "not an ELF")
      if (mode === "hardlink") linkSync(partial, `${root}/${dir}/alias`)
      if (mode === "missing") unlinkSync(partial)
    })
    if (mode !== "success") throw new Error("Invalid helper accepted")
    await helper.close()
    console.log(JSON.stringify({ mode }))
  } catch (error) {
    if (mode === "success") throw error
    const message = String(error)
    if (
      mode === "compile-failed"
        ? !message.includes("Cannot compile")
        : !message.includes("ELF") && !message.includes("ENOENT")
    )
      throw error
    console.log(JSON.stringify({ mode, rejected: true }))
  } finally {
    native.close()
  }
} else {
  const native = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
  })
  await using handle = await ManagedLinux.prepare({
    workspace,
    argv: ["/usr/bin/touch", "/work/escaped"],
    timeoutMs: mode === "timeout" ? 2500 : 15_000,
    cleanupMs: 2000,
  })
  const running = handle.start()
  const state: { fd?: number; tasks: { directory: number; start: string }[] } = { tasks: [] }
  try {
    const deadline = performance.now() + 10_000
    while (state.fd === undefined && performance.now() < deadline) {
      const monitor = children(process.pid).find((pid) => {
        const argv = text(`/proc/${pid}/cmdline`).split("\0")
        return (
          argv[0] === "/usr/bin/bwrap" &&
          argv.includes(`${root}/` + readdirSync(root).find((x) => x.startsWith("opencode-managed-wait-")))
        )
      })
      if (monitor) {
        const tasks = [monitor, ...descendants(monitor)]
        const worker = tasks.find((pid) =>
          text(`/proc/${pid}/cmdline`)
            .split("\0")
            .some((arg) => arg.endsWith("/cc1")),
        )
        if (worker) {
          const directory = openSync(`/proc/${worker}`, constants.O_RDONLY | constants.O_DIRECTORY)
          const fd = native.symbols.pidfd_open(worker, 0)
          try {
            const before = text(`/proc/self/fd/${directory}/stat`)
            if (fd < 0 || !before || /\) [ZX] /.test(before) || !descendants(monitor).includes(worker))
              throw new Error("Compiler worker identity unavailable")
            if (native.symbols.pidfd_send_signal(fd, 19, null, 0) !== 0) throw new Error("pidfd SIGSTOP failed")
            state.fd = fd
            state.tasks = tasks.map((pid) => {
              const directory = openSync(`/proc/${pid}`, constants.O_RDONLY | constants.O_DIRECTORY)
              return { directory, start: text(`/proc/self/fd/${directory}/stat`) }
            })
          } finally {
            closeSync(directory)
            if (state.fd !== fd && fd >= 0) closeSync(fd)
          }
          while (!/\) T /.test(text(`/proc/${worker}/stat`))) {
            if (performance.now() >= deadline) throw new Error("Compiler did not stop")
            await Bun.sleep(1)
          }
        }
      }
      if (state.fd === undefined) await Bun.sleep(1)
    }
    if (state.fd === undefined || state.tasks.length < 4) throw new Error("No owned stopped compiler worker")
    if (mode === "cancel") void handle.cancel()
    if (mode === "gate-inside") {
      process.env.TMPDIR = workspace
      if (native.symbols.pidfd_send_signal(state.fd, 18, null, 0) !== 0) throw new Error("pidfd SIGCONT failed")
    }
    const result = await running
    if (result.reason !== (mode === "cancel" ? "cancelled" : mode === "timeout" ? "timeout" : "setup-failed"))
      throw new Error(`Unexpected result ${JSON.stringify(result)}`)
    if (result.cleanup !== "confirmed") throw new Error(`Unconfirmed cleanup ${JSON.stringify(result)}`)
    if (
      state.tasks.some((task) => {
        const stat = text(`/proc/self/fd/${task.directory}/stat`)
        return stat && !/\) [ZX] /.test(stat)
      })
    )
      throw new Error("Owned compiler task survived namespace teardown")
    if ((await readdir(workspace)).length) throw new Error("User code executed during setup cancellation")
    console.log(JSON.stringify({ mode, tasks: state.tasks.length, cleanup: result.cleanup }))
  } finally {
    await handle.cancel()
    if (state.fd !== undefined) closeSync(state.fd)
    state.tasks.forEach((task) => closeSync(task.directory))
    native.close()
  }
}
if ((await readdir(root)).some((entry) => entry.startsWith("opencode-managed-")))
  throw new Error("Private artifacts remain")

function text(file: string) {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return ""
    throw error
  }
}

function children(pid: number): number[] {
  return text(`/proc/${pid}/task/${pid}/children`).trim().split(/\s+/).filter(Boolean).map(Number)
}

function descendants(pid: number): number[] {
  return children(pid).flatMap((child) => [child, ...descendants(child)])
}
