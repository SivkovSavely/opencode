import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { open, readFile } from "node:fs/promises"
import { hostname } from "node:os"
import { promisify } from "node:util"
import { Option, Schema } from "effect"
import {
  type LegacyResourceApprovalEntry,
  LegacyResourceApprovalFile,
  type LegacyResourceApprovalReference,
  type RecoveryRequest,
} from "@opencode/schema/session-handoff"

const limit = 64 * 1024
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const run = promisify(execFile)
const options = { timeout: 10_000, maxBuffer: limit * 4 }
const id = /^[0-9a-f]{32}$/

export type Observation = {
  sessionID: string
  assistantMessageID: string
  partID: string
  callID: string
  tool: string
  command: string
}

type Host = {
  uid: number
  host: string
  machineID: string
  bootID: string
  manager(): Promise<string>
  journal(unit: string, bootID: string): Promise<string>
  state(unit: string): Promise<string>
}

export async function verify(
  input: RecoveryRequest,
  observed: readonly Observation[],
  source?: Host,
): Promise<boolean> {
  const ref = input.legacyResourceApproval
  if (process.platform !== "linux" || !ref || input.mode || !observed.length || !ref.path.startsWith("/")) return false
  try {
    const file = await read(ref)
    if (
      !file ||
      canonical(file.expected) !== canonical(input.expected) ||
      file.expectedRecoveryRevision !== input.recoveryRevision ||
      file.expectedDescendantDigest !== input.descendantDigest ||
      file.resources.length !== observed.length
    )
      return false

    const calls = new Map(observed.map((item) => [key(item), item.command]))
    for (const entry of file.resources) {
      const command = calls.get(key(entry))
      if (
        !command ||
        !["bash", "shell"].includes(entry.tool) ||
        entry.resourceRef !== undefined ||
        !id.test(entry.invocationID) ||
        hash(command) !== entry.commandSHA256 ||
        command !==
          `while systemctl --user is-active --quiet ${entry.unit}; do sleep 2; done\nsystemctl --user show ${entry.unit} --property=Id,LoadState,ActiveState,SubState,ControlGroup`
      )
        return false
      calls.delete(key(entry))
    }

    const host = source ?? (await local())
    const boot = normalize(host.bootID)
    if (!id.test(boot) || !id.test(host.machineID)) return false
    for (const entry of file.resources) {
      if (entry.host !== host.host || normalize(entry.bootID) !== boot) return false
      const pid = (await host.manager()).match(/^u ([1-9]\d*)\s*$/)?.[1]
      if (!pid || !closed(await host.journal(entry.unit, boot), entry, host, boot, pid)) return false
      const [state, invocation, ...extra] = (await host.state(entry.unit)).trim().split("\n")
      if (
        (state !== "inactive" && state !== "failed") ||
        extra.length ||
        (invocation !== undefined && invocation !== entry.invocationID)
      )
        return false
    }
    return true
  } catch {
    // Missing or unreadable evidence leaves the interrupted call unresolved.
    return false
  }
}

function key(item: Observation | LegacyResourceApprovalEntry) {
  return JSON.stringify([item.sessionID, item.assistantMessageID, item.partID, item.callID, item.tool])
}

async function read(ref: LegacyResourceApprovalReference) {
  const handle = await open(ref.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat()
    if (
      !before.isFile() ||
      before.uid !== process.getuid?.() ||
      (before.mode & 0o7777) !== 0o600 ||
      before.size > limit
    )
      return
    const bytes = Buffer.alloc(before.size)
    for (let offset = 0; offset < bytes.length; ) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) return
      offset += bytesRead
    }
    const after = await handle.stat()
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      after.uid !== before.uid ||
      after.mode !== before.mode ||
      hash(bytes) !== ref.sha256
    )
      return
    const parsed = decodeJson(bytes.toString("utf8"))
    if (Option.isNone(parsed)) return
    const file = Schema.decodeUnknownOption(LegacyResourceApprovalFile)(parsed.value)
    if (Option.isSome(file) && canonical(file.value) === canonical(ref.content)) return file.value
  } finally {
    await handle.close()
  }
}

async function local(): Promise<Host> {
  return {
    uid: process.getuid!(),
    host: hostname(),
    machineID: (await readFile("/etc/machine-id", "utf8")).trim(),
    bootID: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
    manager: async () =>
      (
        await run(
          "/usr/bin/busctl",
          [
            "--user",
            "call",
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "GetConnectionUnixProcessID",
            "s",
            "org.freedesktop.systemd1",
          ],
          options,
        )
      ).stdout,
    journal: async (unit, boot) =>
      (
        await run(
          "/usr/bin/journalctl",
          ["--user", "--no-pager", "--output=json", `--boot=${boot}`, `--user-unit=${unit}`],
          options,
        )
      ).stdout,
    state: async (unit) =>
      (
        await run(
          "/usr/bin/systemctl",
          ["--user", "show", "--property=ActiveState", "--property=InvocationID", "--value", unit],
          options,
        )
      ).stdout,
  }
}

function closed(stdout: string, entry: LegacyResourceApprovalEntry, host: Host, boot: string, pid: string) {
  const service = `user@${host.uid}.service`
  let count = 0
  let time = 0n
  let started = false
  let stopped = false
  for (const line of stdout.split("\n").filter(Boolean)) {
    const parsed = decodeJson(line)
    if (Option.isNone(parsed) || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value))
      return false
    const record = parsed.value as Record<string, unknown>
    if (record.USER_UNIT !== entry.unit) continue
    if (
      record.USER_INVOCATION_ID !== entry.invocationID ||
      record._UID !== String(host.uid) ||
      record._MACHINE_ID !== host.machineID ||
      record._BOOT_ID !== boot ||
      record._HOSTNAME !== host.host ||
      typeof record._EXE !== "string" ||
      !record._EXE.endsWith("/systemd") ||
      record._COMM !== "systemd" ||
      record._PID !== pid ||
      record._SYSTEMD_UNIT !== service ||
      record._SYSTEMD_USER_UNIT !== "init.scope" ||
      record._SYSTEMD_CGROUP !== `/user.slice/user-${host.uid}.slice/${service}/init.scope` ||
      record._RUNTIME_SCOPE !== "system" ||
      typeof record.__MONOTONIC_TIMESTAMP !== "string" ||
      !/^\d+$/.test(record.__MONOTONIC_TIMESTAMP) ||
      hash(canonical(record)) !== entry.evidenceSHA256[count]
    )
      return false
    const timestamp = BigInt(record.__MONOTONIC_TIMESTAMP)
    if (timestamp < time) return false
    time = timestamp
    count++
    if (
      record.MESSAGE_ID === "39f53479d3a045ac8e11786248231fbf" &&
      record.JOB_TYPE === "start" &&
      record.JOB_RESULT === "done"
    ) {
      if (started) return false
      started = true
    }
    if (record.MESSAGE_ID === "ae8f7b866b0347b9af31fe1c80b127c0") {
      if (!started || stopped) return false
      stopped = true
    }
  }
  return stopped && count === entry.evidenceSHA256.length
}

function normalize(boot: string) {
  return boot.replaceAll("-", "").toLowerCase()
}

function hash(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex")
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`
  return JSON.stringify(value) ?? "null"
}
