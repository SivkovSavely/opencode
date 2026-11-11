import { dlopen } from "bun:ffi"
import { constants, closeSync, fstatSync, openSync, readFileSync, readlinkSync, statSync } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { setImmediate } from "node:timers/promises"
export { isolatedEnvironment } from "./isolated-environment"

export type ProcessIdentity = {
  pid: number
  start: string
  group: number
  session: number
  image: string
}

type Marker = {
  kind: "opencode-worktree-e2e-v1"
  root: string
  token: string
  inode: string
  owner: ProcessIdentity
  children: ProcessIdentity[]
}

export async function createRunRoot() {
  const root = await mkdtemp("/tmp/opencode-worktree-e2e-")
  await chmod(root, 0o700)
  await Promise.all(["home", "config", "cache", "data", "state", "tmp"].map((name) => mkdir(`${root}/${name}`)))
  return { root, token: crypto.randomUUID() }
}

export function processIdentity(pid: number): ProcessIdentity | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    if (fields[0] === "Z" || fields[0] === "X") return
    const image = statSync(`/proc/${pid}/exe`)
    return {
      pid,
      start: fields[19]!,
      group: Number(fields[2]),
      session: Number(fields[3]),
      image: `${image.dev}:${image.ino}`,
    }
  } catch (error) {
    if (missing(error)) return
    throw error
  }
}

// No numeric-PID or process-group signaling fallback, including on older kernels.
export function requirePidfd(platform = process.platform, arch = process.arch) {
  if (platform !== "linux" || !["x64", "arm64"].includes(arch))
    throw new Error("Linux x64/arm64 with /proc and pidfd is required; no PID signaling fallback")
  const libc = dlopen("libc.so.6", {
    syscall: { args: ["i64", "i64", "i64", "ptr", "i64"], returns: "i64" },
    poll: { args: ["ptr", "u64", "i32"], returns: "i32" },
  })
  const probe = Number(libc.symbols.syscall(434, process.pid, 0, null, 0))
  if (probe < 0) {
    libc.close()
    throw new Error("pidfd_open unavailable; no PID signaling fallback")
  }
  closeSync(probe)
  return libc
}

export function pinProcess(identity: ProcessIdentity, root: string, token: string) {
  const libc = requirePidfd()
  const fd = Number(libc.symbols.syscall(434, identity.pid, 0, null, 0))
  if (fd < 0) {
    libc.close()
    if (!processIdentity(identity.pid)) return
    throw new Error(`Cannot open pidfd for ${identity.pid}; retained ${root}`)
  }
  const poll = Buffer.alloc(8)
  poll.writeInt32LE(fd)
  poll.writeInt16LE(1, 4)
  const stopped = () => {
    const result = libc.symbols.poll(poll, 1, 0)
    if (result < 0) throw new Error(`pidfd poll failed; retained ${root}`)
    return result > 0
  }
  const close = () => {
    closeSync(fd)
    libc.close()
  }
  const check = () => {
    const current = processIdentity(identity.pid)
    if (!sameIdentity(current, identity) || !ownsEnvironment(identity.pid, root, token)) {
      // A child can finish between the proc reads; a terminal pidfd needs no signal.
      if (stopped()) return false
      throw new Error(`Process identity/run-token mismatch for ${identity.pid}; retained ${root}`)
    }
    return true
  }
  try {
    check()
    return {
      identity,
      stopped,
      signal(signal: number) {
        // Revalidate after pinning and immediately before every signal, not just once at discovery.
        if (!check()) return
        if (Number(libc.symbols.syscall(424, fd, signal, null, 0)) < 0 && !stopped())
          throw new Error(`pidfd_send_signal failed for ${identity.pid}; retained ${root}`)
      },
      [Symbol.dispose]: close,
    }
  } catch (error) {
    close()
    throw error
  }
}

export async function ownRun(root: string, token: string) {
  await requireRoot(root)
  const libc = requirePidfd()
  libc.close()
  if (!ownsEnvironment(process.pid, root, token))
    throw new Error("Runner must start with its root and run token in env")
  const owner = processIdentity(process.pid)
  if (!owner || owner.session !== process.pid || owner.group !== process.pid)
    throw new Error("Runner must be a private process-session leader (setsid)")
  const stat = await lstat(root)
  const marker: Marker = {
    kind: "opencode-worktree-e2e-v1",
    root,
    token,
    inode: `${stat.dev}:${stat.ino}`,
    owner,
    children: [],
  }
  await writeFile(`${root}/owner.json`, JSON.stringify(marker), { flag: "wx", mode: 0o600 })
  return {
    root,
    token,
    async record(pid: number) {
      // Bun may return from spawn before exec has installed the child's environment.
      const deadline = Date.now() + 5_000
      while (!ownsEnvironment(pid, root, token)) {
        if (!(await lstat(`/proc/${pid}`).catch(() => undefined))) return
        if (Date.now() >= deadline) throw new Error(`Cannot identify owned child ${pid}; retained ${root}`)
        await setImmediate()
      }
      const identity = processIdentity(pid)
      if (!identity) return
      marker.children.push(identity)
      await writeFile(`${root}/owner.json`, JSON.stringify(marker), { mode: 0o600 })
      return identity
    },
    cleanup: (beforeRemove?: () => Promise<void>) => cleanupRun(root, false, beforeRemove),
  }
}

export async function cleanupRun(root: string, recover = true, beforeRemove?: () => Promise<void>) {
  const marker = await readMarker(root)
  const libc = requirePidfd()
  libc.close()
  const owner = processIdentity(marker.owner.pid)
  if (recover && owner) {
    using pinned = pinProcess(marker.owner, root, marker.token)
    if (pinned && !pinned.stopped()) throw new Error(`Active run; refusing recovery of ${root}`)
  }
  if (!recover && (process.pid !== marker.owner.pid || !sameIdentity(owner, marker.owner)))
    throw new Error(`Only the owning runner may perform normal cleanup; retained ${root}`)
  // Exclusive recovery also prevents two stale recoverers from racing deletion.
  await mkdir(`${root}/cleanup.lock`)
  const deadline = Date.now() + 10_000
  const progress = { signaled: false }
  try {
    while (true) {
      const candidates = await scanOwned(marker, recover ? undefined : process.pid)
      if (!candidates.owned.length && !candidates.uncertain.length) break
      if (!candidates.owned.length) {
        if (!progress.signaled || Date.now() >= deadline) throw new Error(candidates.uncertain.join("; "))
        await setImmediate()
        continue
      }
      const pinned: NonNullable<ReturnType<typeof pinProcess>>[] = []
      try {
        // Stop recorded launchers before discovering their remaining descendants.
        const registered = candidates.owned.filter(
          (identity) =>
            marker.owner.pid === identity.pid || marker.children.some((child) => child.pid === identity.pid),
        )
        ;(registered.length ? registered : candidates.owned).forEach((identity) => {
          const item = pinProcess(identity, root, marker.token)
          if (item) pinned.push(item)
        })
        for (const item of pinned) {
          try {
            item.signal(Date.now() + 5_000 < deadline ? 15 : 9)
          } catch (error) {
            // Exit can clear proc identity/environment before the pidfd becomes terminal.
            // Never signal an uncertain process; only its pinned exit can resolve this race.
            while (!item.stopped() && Date.now() < deadline) await setImmediate()
            if (!item.stopped()) throw error
          }
        }
        progress.signaled = true
        const grace = Math.min(deadline, Date.now() + 5_000)
        while (pinned.some((item) => !item.stopped()) && Date.now() < grace) await setImmediate()
      } finally {
        pinned.forEach((item) => item[Symbol.dispose]())
      }
      if (Date.now() >= deadline && (await scanOwned(marker, recover ? undefined : process.pid)).owned.length)
        throw new Error(`Owned processes not verifiably stopped; retained ${root}`)
    }
    await beforeRemove?.()
    await requireRoot(root)
    const stat = await lstat(root)
    if (`${stat.dev}:${stat.ino}` !== marker.inode) throw new Error(`Root identity changed; retained ${root}`)
    await rm(root, { recursive: true })
    console.log(`F023_CLEAN ${root}: no live owned processes remain; root removed`)
  } catch (error) {
    await rm(`${root}/cleanup.lock`, { recursive: true, force: true })
    throw new Error(`Cleanup uncertain; retained ${root}: ${String(error)}`, { cause: error })
  }
}

async function scanOwned(marker: Marker, exclude?: number) {
  const recorded = new Map([marker.owner, ...marker.children].map((identity) => [identity.pid, identity]))
  const sessions = new Set([marker.owner, ...marker.children].map((identity) => identity.session))
  const uncertain: string[] = []
  const found = await Promise.all(
    (await readdir("/proc"))
      .filter((name) => /^\d+$/.test(name))
      .map(async (name) => {
        const pid = Number(name)
        if (pid === exclude) return
        const session = (() => {
          try {
            if (statSync(`/proc/${pid}`).uid !== process.getuid?.()) return
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
            const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
            if (fields[0] === "Z" || fields[0] === "X") return
            return Number(fields[3])
          } catch (error) {
            if (missing(error)) return
            throw error
          }
        })()
        if (session === undefined) return
        // Avoid reading unrelated processes' environments. Our controlled commands inherit this
        // session or retain a cwd inside the private root, including unmanifested descendants.
        const cwd = (() => {
          try {
            return readlinkSync(`/proc/${pid}/cwd`)
          } catch (error) {
            if (missing(error) || (error instanceof Error && "code" in error && error.code === "EACCES")) return ""
            throw error
          }
        })()
        if (!recorded.has(pid) && !sessions.has(session) && cwd !== marker.root && !cwd.startsWith(`${marker.root}/`))
          return
        const current = processIdentity(pid)
        if (!current) return
        if (recorded.has(pid) && !sameIdentity(current, recorded.get(pid)))
          throw new Error(`Recorded PID identity mismatch ${pid}; retained ${marker.root}`)
        if (!ownsEnvironment(pid, marker.root, marker.token)) {
          if (!processIdentity(pid)) return
          uncertain.push(`Process run-token mismatch ${pid} in owned session/root; retained ${marker.root}`)
          return
        }
        return current
      }),
  )
  return { owned: found.filter((identity) => identity !== undefined), uncertain }
}

async function requireRoot(root: string) {
  if (path.dirname(root) !== "/tmp" || !/^opencode-worktree-e2e-[A-Za-z0-9]{6,32}$/.test(path.basename(root)))
    throw new Error(`Refusing recovery path: ${root}`)
  const stat = await lstat(root)
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    (await realpath(root)) !== root
  )
    throw new Error(`Refusing unsafe test root: ${root}`)
}

async function readMarker(root: string): Promise<Marker> {
  await requireRoot(root)
  const fd = openSync(`${root}/owner.json`, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error("Unsafe ownership marker")
    const value: unknown = JSON.parse(readFileSync(fd, "utf8"))
    if (
      !value ||
      typeof value !== "object" ||
      !("kind" in value) ||
      value.kind !== "opencode-worktree-e2e-v1" ||
      !("root" in value) ||
      value.root !== root ||
      !("token" in value) ||
      typeof value.token !== "string" ||
      !/^[a-f0-9-]{36}$/.test(value.token) ||
      !("inode" in value) ||
      typeof value.inode !== "string" ||
      !("owner" in value) ||
      !isIdentity(value.owner) ||
      !("children" in value) ||
      !Array.isArray(value.children) ||
      !value.children.every(isIdentity)
    )
      throw new Error(`Invalid ownership marker; retained ${root}`)
    const directory = await lstat(root)
    if (`${directory.dev}:${directory.ino}` !== value.inode) throw new Error(`Root identity mismatch; retained ${root}`)
    return {
      kind: value.kind,
      root,
      token: value.token,
      inode: value.inode,
      owner: value.owner,
      children: value.children,
    }
  } finally {
    closeSync(fd)
  }
}

function isIdentity(value: unknown): value is ProcessIdentity {
  return (
    !!value &&
    typeof value === "object" &&
    "pid" in value &&
    Number.isSafeInteger(value.pid) &&
    Number(value.pid) > 0 &&
    "start" in value &&
    typeof value.start === "string" &&
    /^\d+$/.test(value.start) &&
    "group" in value &&
    Number.isSafeInteger(value.group) &&
    Number(value.group) > 0 &&
    "session" in value &&
    Number.isSafeInteger(value.session) &&
    Number(value.session) > 0 &&
    "image" in value &&
    typeof value.image === "string" &&
    /^\d+:\d+$/.test(value.image)
  )
}

function sameIdentity(left: ProcessIdentity | undefined, right: ProcessIdentity | undefined) {
  return (
    !!left &&
    !!right &&
    left.pid === right.pid &&
    left.start === right.start &&
    left.group === right.group &&
    left.session === right.session &&
    left.image === right.image
  )
}

function ownsEnvironment(pid: number, root: string, token: string) {
  try {
    const environment = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")
    return environment.includes(`OPENCODE_E2E_ROOT=${root}`) && environment.includes(`OPENCODE_E2E_TOKEN=${token}`)
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && ["ENOENT", "ESRCH"].includes(String(error.code))
}

if (import.meta.main) {
  if (process.argv[2] !== "recover" || !process.argv[3])
    throw new Error("Usage: bun packages/script/src/isolated-run.ts recover /tmp/opencode-worktree-e2e-<id>")
  await cleanupRun(process.argv[3])
}
