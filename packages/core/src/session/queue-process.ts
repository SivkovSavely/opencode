export * as SessionQueueProcess from "./queue-process.js"

import { readFile, readlink } from "node:fs/promises"
import { Effect, Option, Schema } from "effect"

export const Identity = Schema.Struct({
  machine: Schema.String,
  boot: Schema.String,
  namespace: Schema.String,
  pid: Schema.Int,
  start: Schema.String.check(Schema.isPattern(/^\d+$/)),
})
export type Identity = typeof Identity.Type
export type Liveness = "live" | "dead" | "unknown"

/** Only comparable positive process evidence can establish death. */
export function compare(
  owner: Identity,
  current: Identity,
  observed: { start: string } | "missing" | "unknown",
): Liveness {
  if (
    !owner.machine ||
    !owner.boot ||
    !owner.namespace ||
    !/^\d+$/.test(owner.start) ||
    !Number.isInteger(owner.pid) ||
    owner.pid <= 0 ||
    owner.machine !== current.machine ||
    owner.boot !== current.boot ||
    owner.namespace !== current.namespace
  )
    return "unknown"
  if (observed === "unknown") return "unknown"
  if (observed === "missing") return "dead"
  return observed.start === owner.start ? "live" : "dead"
}

const read = (file: string) =>
  readFile(file, "utf8")
    .then((value) => value.trim())
    .catch(() => undefined)

async function identity(): Promise<Identity | undefined> {
  if (process.platform !== "linux") return
  const [machine, boot, namespace, stat] = await Promise.all([
    read("/etc/machine-id"),
    read("/proc/sys/kernel/random/boot_id"),
    readlink("/proc/self/ns/pid").catch(() => undefined),
    read(`/proc/${process.pid}/stat`),
  ])
  const start = stat && startTime(stat)
  if (!machine || !boot || !namespace || !start) return
  return { machine, boot, namespace, pid: process.pid, start }
}

// A service graph rebuild does not create a new process identity.
let captured: Promise<Identity | undefined> | undefined
export const capture = Effect.promise(() => (captured ??= identity()))

export const liveness = Effect.fn("SessionQueueProcess.liveness")(function* (serialized: string | null) {
  if (!serialized || process.platform !== "linux") return "unknown" as const
  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Identity))(serialized)
  if (Option.isNone(parsed)) return "unknown" as const
  const current = yield* capture
  if (!current) return "unknown" as const
  // Cross-host/boot/namespace PIDs cannot be probed in this namespace.
  if (
    parsed.value.machine !== current.machine ||
    parsed.value.boot !== current.boot ||
    parsed.value.namespace !== current.namespace
  )
    return "unknown" as const
  const observed = yield* Effect.promise(() =>
    readFile(`/proc/${parsed.value.pid}/stat`, "utf8")
      .then((stat) => {
        const start = startTime(stat)
        return start ? { start } : ("unknown" as const)
      })
      .catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? ("missing" as const) : ("unknown" as const))),
  )
  return compare(parsed.value, current, observed)
})

function startTime(stat: string) {
  // comm may contain spaces and parentheses; fields after its final ')' start at field 3.
  const end = stat.lastIndexOf(")")
  if (end < 0) return
  const value = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/)[19]
  return value && /^\d+$/.test(value) ? value : undefined
}
