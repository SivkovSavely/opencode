export * as DetachedJob from "./ledger"

import { createHash, randomUUID } from "node:crypto"
import {
  constants,
  closeSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { Schema } from "effect"

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_.:-]{1,128}$/))
const launchSchema = Schema.Struct({
  id,
  optIn: Schema.Literal(true),
  purpose: Schema.Literals(["build", "test"]),
  project: text,
  directory: text,
  session: text,
  action: text,
  candidate: text,
  executable: text,
  args: Schema.Array(Schema.String.check(Schema.isMaxLength(65536))).check(Schema.isMaxLength(128)),
  env: Schema.Record(Schema.String, Schema.String),
  outputLimit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1048576)),
}).annotate({ parseOptions: { onExcessProperty: "error" } })
export const Binding = Schema.Struct({
  unit: text,
  invocation: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  controlGroup: text,
  boot: text,
})
export type Binding = typeof Binding.Type
const intentSchema = Schema.Struct({
  version: Schema.Literal(1),
  ledgerRoot: text,
  launch: launchSchema,
  executableSHA256: digest,
  runner: text,
  runnerSHA256: digest,
  bun: text,
  bunSHA256: digest,
  service: text,
  unit: text,
  token: text,
})
const terminalSchema = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literals(["completed", "terminated"]),
  binding: Binding,
  code: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(text),
  at: Schema.Int,
})
const markSchema = Schema.Struct({ version: Schema.Literal(1), token: text })
export type Intent = typeof intentSchema.Type

export function syncDirectory(directory: string) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function privateDirectory(directory: string) {
  if (!path.isAbsolute(directory) || realpathSync(directory) !== directory) throw new Error("Noncanonical private path")
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("Ledger directory must be private and UID-owned")
  return directory
}

export function hash(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Expected regular file")
    return createHash("sha256").update(readFileSync(fd)).digest("hex")
  } finally {
    closeSync(fd)
  }
}

function read<A>(directory: string, name: string, schema: Schema.Decoder<A>) {
  const fd = openSync(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 2097152)
      throw new Error("Unsafe or oversized ledger record")
    const value = Schema.decodeUnknownSync(schema)(JSON.parse(readFileSync(fd, "utf8")))
    fsyncSync(fd)
    syncDirectory(directory)
    return value
  } finally {
    closeSync(fd)
  }
}

function exists(directory: string, name: string) {
  try {
    lstatSync(path.join(directory, name))
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw error
  }
}

/** Atomic exclusive publication; partial temporary files are never authoritative. */
export function publish(directory: string, name: string, value: unknown) {
  privateDirectory(directory)
  if (readdirSync(directory).length >= 32) throw new Error("Ledger record bound exceeded; state unknown")
  if (!/^[a-z-]+\.json$/.test(name)) throw new Error("Invalid ledger record name")
  const data = JSON.stringify(value)
  if (Buffer.byteLength(data) > 2097152) throw new Error("Oversized ledger record")
  const temporary = path.join(directory, `.pending-${randomUUID()}`)
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    linkSync(temporary, path.join(directory, name))
  } catch (error) {
    unlinkSync(temporary)
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      syncDirectory(directory)
      return false
    }
    throw error
  }
  syncDirectory(directory)
  unlinkSync(temporary)
  syncDirectory(directory)
  return true
}

function jobDirectory(root: string, stableID: string) {
  Schema.decodeUnknownSync(id)(stableID)
  return path.join(privateDirectory(root), createHash("sha256").update(stableID).digest("hex"))
}

export function create(root: string, input: unknown) {
  const parsed = Schema.decodeUnknownSync(launchSchema)(input)
  if (
    Object.keys(parsed.env).length > 128 ||
    Object.entries(parsed.env).some(
      ([key, value]) => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) || value.includes("\0") || value.length > 65536,
    ) ||
    parsed.args.some((arg) => arg.includes("\0"))
  )
    throw new Error("Invalid explicit environment or arguments")
  const launch = {
    ...parsed,
    directory: realpathSync(parsed.directory),
    executable: realpathSync(path.resolve(parsed.directory, parsed.executable)),
    env: Object.fromEntries(Object.entries(parsed.env).sort(([a], [b]) => a.localeCompare(b))),
  }
  const directory = jobDirectory(root, launch.id)
  if (root === launch.directory || root.startsWith(`${launch.directory}${path.sep}`))
    throw new Error("Ledger must be outside checkout")
  try {
    mkdirSync(directory, { mode: 0o700 })
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    const prior = load(directory)
    if (JSON.stringify(prior.launch) !== JSON.stringify(launch)) throw new Error("Immutable job identity conflict")
    return { directory, intent: prior }
  }
  // Persist the stable ID's directory entry too; losing it could otherwise authorize replay after reboot.
  syncDirectory(root)
  const token = randomUUID()
  const runner = path.join(import.meta.dir, "runner.ts")
  const intent = Schema.decodeUnknownSync(intentSchema)({
    version: 1,
    ledgerRoot: root,
    launch,
    executableSHA256: hash(launch.executable),
    runner,
    runnerSHA256: hash(runner),
    bun: realpathSync(process.execPath),
    bunSHA256: hash(realpathSync(process.execPath)),
    service: `opencode-job-${token}.service`,
    unit: `opencode-job-${token}.scope`,
    token,
  })
  if (!publish(directory, "intent.json", intent)) throw new Error("Intent publication conflict")
  return { directory, intent }
}

export function load(directory: string) {
  const intent = read(privateDirectory(directory), "intent.json", intentSchema)
  if (directory !== jobDirectory(intent.ledgerRoot, intent.launch.id)) throw new Error("Ledger namespace mismatch")
  return intent
}

export function acquire(directory: string, kind: "submission" | "acquired" | "execution") {
  const intent = load(directory)
  const prior = kind === "execution" ? "acquired" : kind === "acquired" ? "submission" : undefined
  if (prior && read(directory, `${prior}.json`, markSchema).token !== intent.token)
    throw new Error("Acquisition authority mismatch")
  return publish(directory, `${kind}.json`, { version: 1, token: intent.token })
}

export function verifyInputs(intent: Intent) {
  if (
    realpathSync(intent.launch.directory) !== intent.launch.directory ||
    hash(intent.runner) !== intent.runnerSHA256 ||
    hash(intent.bun) !== intent.bunSHA256 ||
    hash(intent.launch.executable) !== intent.executableSHA256
  )
    throw new Error("Pinned launch inputs changed")
}

export const managerEnv = () => ({ PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}` })

export async function manager(unit: string) {
  const child = Bun.spawn(
    ["/usr/bin/systemctl", "--user", "show", unit, "--property=Id,InvocationID,ControlGroup,ActiveState"],
    { env: managerEnv(), stdout: "pipe", stderr: "ignore" },
  )
  const output = await new Response(child.stdout).text()
  if ((await child.exited) !== 0 || output.length > 16384) throw new Error("Manager identity unavailable")
  const fields = Object.fromEntries(
    output
      .trim()
      .split("\n")
      .map((line) => {
        const at = line.indexOf("=")
        return [line.slice(0, at), line.slice(at + 1)]
      }),
  )
  if (fields.Id !== unit) throw new Error("Manager unit mismatch")
  return fields
}

export function binding(directory: string) {
  return read(directory, "binding.json", Binding)
}
export function boot() {
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
}

export async function submit(root: string, stableID: string) {
  const directory = jobDirectory(root, stableID)
  const intent = load(directory)
  verifyInputs(intent)
  if (!acquire(directory, "submission")) return inspect(root, stableID)
  const child = Bun.spawn(
    [
      "/usr/bin/systemd-run",
      "--user",
      `--unit=${intent.service}`,
      "--slice=baila-build.slice",
      "--property=Restart=no",
      "--property=Type=exec",
      "--property=UMask=0077",
      "--quiet",
      "--",
      intent.bun,
      intent.runner,
      "supervisor",
      directory,
    ],
    { env: managerEnv(), stdout: "ignore", stderr: "ignore" },
  )
  const code = await child.exited
  publish(directory, "submission-reply.json", { version: 1, token: intent.token, code })
  return inspect(root, stableID)
}

export function inspect(root: string, stableID: string) {
  const directory = jobDirectory(root, stableID)
  try {
    const intent = load(directory)
    const base = {
      id: intent.launch.id,
      scope: {
        project: intent.launch.project,
        directory: intent.launch.directory,
        session: intent.launch.session,
        action: intent.launch.action,
        candidate: intent.launch.candidate,
      },
    }
    if (exists(directory, "terminal.json")) {
      const terminal = read(directory, "terminal.json", terminalSchema)
      if (
        terminal.binding.unit !== intent.unit ||
        JSON.stringify(terminal.binding) !== JSON.stringify(binding(directory)) ||
        read(directory, "execution.json", markSchema).token !== intent.token ||
        (terminal.kind === "completed" && terminal.code === null && terminal.signal === null) ||
        (terminal.kind === "terminated" &&
          (terminal.code !== null ||
            terminal.signal !== null ||
            !acknowledgedCancel(directory, terminal.binding) ||
            read(directory, "wrapper-exit.json", markSchema).token !== intent.token))
      )
        throw new Error("Invalid terminal binding")
      return { ...base, state: terminal.kind, terminal }
    }
    if (!exists(directory, "submission.json")) return { ...base, state: "prepared" as const }
    read(directory, "submission.json", markSchema)
    return { ...base, state: "unknown" as const }
  } catch {
    return { id: stableID, state: "unknown" as const }
  }
}

/** Liveness is an observation, independent of the command's durable terminal record. */
export async function observe(root: string, stableID: string) {
  const status = inspect(root, stableID)
  try {
    const directory = jobDirectory(root, stableID)
    const intent = load(directory)
    const bound = binding(directory)
    const current = await manager(intent.unit)
    const matching =
      bound.boot === boot() && current.InvocationID === bound.invocation && current.ControlGroup === bound.controlGroup
    return {
      ...status,
      liveness:
        matching && current.ActiveState === "active"
          ? ("live" as const)
          : matching && current.ActiveState === "inactive"
            ? ("inactive" as const)
            : ("unknown" as const),
    }
  } catch {
    return { ...status, liveness: "unknown" as const }
  }
}

export async function cancel(root: string, stableID: string) {
  const directory = jobDirectory(root, stableID)
  const intent = load(directory)
  finishCancellation(directory)
  if (inspect(root, stableID).state === "terminated")
    return { ...inspect(root, stableID), cancellation: "acknowledged" as const }
  if (!exists(directory, "binding.json"))
    throw new Error("Cancellation unconfirmed: no binding; execution may still follow")
  const bound = binding(directory)
  const current = await manager(intent.unit)
  if (
    bound.boot !== boot() ||
    bound.unit !== intent.unit ||
    current.InvocationID !== bound.invocation ||
    current.ControlGroup !== bound.controlGroup ||
    current.ActiveState !== "active"
  )
    return { ...inspect(root, stableID), cancellation: "unconfirmed" as const }
  publish(directory, "cancel.json", bound)
  const child = Bun.spawn(["/usr/bin/systemctl", "--user", "stop", intent.unit], {
    env: managerEnv(),
    stdout: "ignore",
    stderr: "ignore",
    timeout: 10000,
    killSignal: "SIGKILL",
  })
  if ((await child.exited) !== 0) throw new Error("Exact stop not acknowledged")
  publish(directory, "cancel-ack.json", bound)
  finishCancellation(directory)
  return { ...inspect(root, stableID), cancellation: "acknowledged" as const }
}

/** Either writer may arrive last; neither wrapper exit nor unit absence alone is closure evidence. */
export function finishCancellation(directory: string) {
  try {
    const intent = load(directory)
    const bound = binding(directory)
    if (
      !acknowledgedCancel(directory, bound) ||
      read(directory, "wrapper-exit.json", markSchema).token !== intent.token
    )
      return false
    return publish(directory, "terminal.json", {
      version: 1,
      kind: "terminated",
      binding: bound,
      code: null,
      signal: null,
      at: Date.now(),
    })
  } catch {
    return false
  }
}

export function acknowledgedCancel(directory: string, bound: Binding) {
  try {
    return (
      JSON.stringify(binding(directory)) === JSON.stringify(bound) &&
      JSON.stringify(read(directory, "cancel.json", Binding)) === JSON.stringify(bound) &&
      JSON.stringify(read(directory, "cancel-ack.json", Binding)) === JSON.stringify(bound)
    )
  } catch {
    return false
  }
}
