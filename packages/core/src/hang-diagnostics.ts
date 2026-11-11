export * as HangDiagnostics from "./hang-diagnostics.js"

import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { DatabaseDiagnostics } from "./database/diagnostics.js"

export const Limits = {
  subscribers: 4096,
  subscriberDetails: 256,
  eventTypes: 128,
  markers: 256,
  rowBytes: 256 * 1024,
} as const
export const SizeThresholds = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024] as const
export const BacklogThresholds = [16, 64, 256, 1024, 4096] as const

type Fields = {
  sessionID?: string
  parentID?: string
  childID?: string
  promptID?: string
  messageID?: string
  callID?: string
  instance?: string
  lineage?: string
  executionID?: string
  fence?: number
  phase?: string
  action?: string
  state?: string
  outcome?: string
  attempt?: number
  at?: number | null
  cause?: string
  count?: number
  accepted?: boolean
}

type Subscriber = {
  id: number
  transport: string
  backlogKind: "queue" | "estimated"
  directory?: string
  workspaceID?: string
  connected: number
  offers: number
  drains: number
  offeredChars: number
  offeredBytes: number
  drainedChars: number
  drainedBytes: number
  backlog: number
  maxBacklog: number
}

type Counts = {
  publications: number
  encodes: number
  encodedChars: number
  encodedBytes: number
  offers: number
  drains: number
  offeredChars: number
  offeredBytes: number
  drainedChars: number
  drainedBytes: number
}

const counts = (): Counts => ({
  publications: 0,
  encodes: 0,
  encodedChars: 0,
  encodedBytes: 0,
  offers: 0,
  drains: 0,
  offeredChars: 0,
  offeredBytes: 0,
  drainedChars: 0,
  drainedBytes: 0,
})
const limited = (text: string) => text.slice(0, 256)

/** Process-local evidence only. No payload, arguments, headers, SQL, or error bodies enter this recorder. */
export function make(enabled: boolean, now: () => number = () => performance.now()) {
  const subscribers = new Map<number, Subscriber>()
  const types = new Map<string, Counts>()
  const pending: Record<string, unknown>[] = []
  let sequence = 0
  let active = 0
  let connected = 0
  let disconnected = 0
  let omittedMarkers = 0
  let activeDiffs = 0
  let total = counts()
  let largest: { type: string; transport: string; chars: number; bytes: number } | undefined

  function row(kind: string, fields: Record<string, unknown>) {
    if (!enabled) return
    if (pending.length >= Limits.markers) {
      omittedMarkers++
      const detail =
        kind === "diff.end" ? pending.findIndex((row) => row.kind === "diff.file" || row.kind === "diff.batch") : -1
      if (detail < 0) return
      pending.splice(detail, 1)
    }
    pending.push({ kind, uptimeMs: now(), ...fields })
  }

  function event(type: string) {
    const key = limited(type)
    const bucket = types.has(key) || types.size < Limits.eventTypes - 1 ? key : "[other]"
    const value = types.get(bucket) ?? counts()
    types.set(bucket, value)
    return value
  }

  function mark(kind: string, fields: Fields = {}) {
    if (!enabled) return
    row(
      limited(kind),
      Object.fromEntries(
        Object.entries(fields).map(([key, value]) => [key, typeof value === "string" ? limited(value) : value]),
      ),
    )
  }

  function publish(type: string) {
    if (!enabled) return
    total.publications++
    event(type).publications++
  }

  function encode(type: string, transport: string, text: string) {
    if (!enabled) return
    const bytes = Buffer.byteLength(text)
    const value = event(type)
    for (const target of [total, value]) {
      target.encodes++
      target.encodedChars += text.length
      target.encodedBytes += bytes
    }
    if (!largest || bytes > largest.bytes) largest = { type: limited(type), transport, chars: text.length, bytes }
    const thresholds = SizeThresholds.filter((limit) => bytes >= limit)
    if (thresholds.length) row("sse.size", { type: limited(type), transport, chars: text.length, bytes, thresholds })
  }

  function connect(input: {
    transport: string
    backlogKind: Subscriber["backlogKind"]
    directory?: string
    workspaceID?: string
  }) {
    if (!enabled) return undefined
    const id = ++sequence
    active++
    connected++
    if (subscribers.size < Limits.subscribers)
      subscribers.set(id, {
        id,
        transport: limited(input.transport),
        backlogKind: input.backlogKind,
        directory: input.directory && limited(input.directory),
        workspaceID: input.workspaceID && limited(input.workspaceID),
        connected: now(),
        offers: 0,
        drains: 0,
        offeredChars: 0,
        offeredBytes: 0,
        drainedChars: 0,
        drainedBytes: 0,
        backlog: 0,
        maxBacklog: 0,
      })
    row("subscriber.connect", { id, transport: limited(input.transport), tracked: subscribers.has(id) })
    return id
  }

  function disconnect(id: number | undefined, cause: "scope" | "overflow" | "encoding" = "scope") {
    if (!enabled || id === undefined) return
    // Callers own the id and close it exactly once, including overflow before scope disposal.
    active = Math.max(0, active - 1)
    disconnected++
    const value = subscribers.get(id)
    subscribers.delete(id)
    row("subscriber.disconnect", { ...value, id, cause })
  }

  function transfer(kind: "offers" | "drains", id: number | undefined, type: string, text: string, backlog?: number) {
    if (!enabled) return
    const bytes = Buffer.byteLength(text)
    for (const target of [total, event(type)]) {
      target[kind]++
      target[kind === "offers" ? "offeredChars" : "drainedChars"] += text.length
      target[kind === "offers" ? "offeredBytes" : "drainedBytes"] += bytes
    }
    const value = id === undefined ? undefined : subscribers.get(id)
    if (!value) return
    value[kind]++
    value[kind === "offers" ? "offeredChars" : "drainedChars"] += text.length
    value[kind === "offers" ? "offeredBytes" : "drainedBytes"] += bytes
    value.backlog = Math.max(0, backlog ?? value.offers - value.drains)
    const crossed = BacklogThresholds.filter((limit) => value.maxBacklog < limit && value.backlog >= limit)
    value.maxBacklog = Math.max(value.maxBacklog, value.backlog)
    if (crossed.length)
      row("subscriber.backlog", { id, backlog: value.backlog, backlogKind: value.backlogKind, thresholds: crossed })
  }

  function diffStart(input: { directory: string; from: string; to: string; paths?: number }) {
    if (!enabled) return undefined
    const id = ++sequence
    const started = now()
    activeDiffs++
    let files = 0
    let skippedFiles = 0
    let skippedBytes = 0
    let inputBytes = 0
    let patchBytes = 0
    let largestInput: { file: string; bytes: number } | undefined
    let largestPatch: { file: string; bytes: number } | undefined
    let slowest: { file: string; durationMs: number } | undefined
    row("diff.start", {
      id,
      directory: limited(input.directory),
      from: limited(input.from),
      to: limited(input.to),
      paths: input.paths,
    })
    return {
      batch(input: { files: number; inputBytes: number; patchBytes: number; durationMs: number; truncated: boolean }) {
        row("diff.batch", { id, ...input })
      },
      file(input: {
        file: string
        inputBytes: number
        patchBytes: number
        durationMs: number
        reasons: readonly string[]
      }) {
        files++
        inputBytes += input.inputBytes
        patchBytes += input.patchBytes
        if (input.reasons.length) {
          skippedFiles++
          skippedBytes += input.inputBytes
        }
        const file = limited(input.file)
        if (!largestInput || input.inputBytes > largestInput.bytes) largestInput = { file, bytes: input.inputBytes }
        if (!largestPatch || input.patchBytes > largestPatch.bytes) largestPatch = { file, bytes: input.patchBytes }
        if (!slowest || input.durationMs > slowest.durationMs) slowest = { file, durationMs: input.durationMs }
        row("diff.file", { id, ...input, file, timing: "batch-shared", slow: input.durationMs >= 100 })
      },
      end(outcome: "completed" | "failed" | "aborted") {
        activeDiffs--
        row("diff.end", {
          id,
          outcome,
          durationMs: now() - started,
          files,
          skippedFiles,
          skippedBytes,
          inputBytes,
          patchBytes,
          largestInput,
          largestPatch,
          slowest,
        })
      },
    }
  }

  function sample() {
    const result = {
      enabled,
      events: { ...total, types: Array.from(types, ([type, value]) => ({ type, ...value })), largest },
      subscribers: {
        active,
        tracked: subscribers.size,
        untracked: Math.max(0, active - subscribers.size),
        connected,
        disconnected,
        omittedDetails: Math.max(0, subscribers.size - Limits.subscriberDetails),
        details: Array.from(subscribers.values())
          .slice(0, Limits.subscriberDetails)
          .map((value) => ({ ...value })),
      },
      diffs: { active: activeDiffs },
      markers: pending.splice(0),
      omittedMarkers,
    }
    total = counts()
    types.clear()
    largest = undefined
    connected = 0
    disconnected = 0
    omittedMarkers = 0
    return result
  }
  return { enabled, mark, publish, encode, connect, disconnect, transfer, diffStart, sample }
}

export const diagnostics = make(process.env.OPENCODE_HANG_DIAGNOSTICS === "1")
let running: { file: string | undefined; users: number; close: () => void } | undefined

/** One unref'ed timer per process; each native server scope holds one reference. */
export function start(input: { log: string; version: string }) {
  if (!diagnostics.enabled) return undefined
  if (running) {
    running.users++
    return { file: running.file, close: release }
  }
  const identity = `${Date.now()}-${process.pid}-${randomUUID()}`
  const file = path.join(input.log, "hang-diagnostics", `hang-diagnostics-${identity}.jsonl`)
  const envelope = { schema: 1, process: identity, pid: process.pid }
  let failed = false
  const write = (rows: ReadonlyArray<Record<string, unknown>>) => {
    if (failed) return
    try {
      appendFileSync(
        file,
        rows
          .map((row) => {
            const text = JSON.stringify({
              ...envelope,
              time: new Date().toISOString(),
              uptimeMs: process.uptime() * 1000,
              ...row,
            })
            return Buffer.byteLength(text) <= Limits.rowBytes
              ? text
              : JSON.stringify({ ...envelope, kind: "row.omitted", time: new Date().toISOString() })
          })
          .join("\n") + "\n",
        { mode: 0o600 },
      )
    } catch {
      failed = true
    }
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  } catch {
    failed = true
  }
  write([
    {
      kind: "startup",
      version: limited(input.version),
      platform: process.platform,
      arch: process.arch,
      runtime: process.version,
      file,
      retention: "manual-process-files",
      limits: Limits,
    },
  ])
  let expected = performance.now() + 1000
  const flush = (kind: "sample" | "shutdown") => {
    const actual = performance.now()
    const sample = diagnostics.sample()
    write([
      ...sample.markers,
      {
        ...sample,
        markers: undefined,
        kind,
        expectedUptimeMs: expected,
        actualUptimeMs: actual,
        lagMs: Math.max(0, actual - expected),
        memory: process.memoryUsage(),
        database: DatabaseDiagnostics.diagnostics.snapshot(),
      },
    ])
    expected = actual + 1000
  }
  const timer = setInterval(() => flush("sample"), 1000)
  timer.unref()
  running = {
    file: failed ? undefined : file,
    users: 1,
    close: () => {
      clearInterval(timer)
      flush("shutdown")
    },
  }
  return { file: failed ? undefined : file, close: release }
}

function release() {
  if (!running || --running.users > 0) return
  running.close()
  running = undefined
}

export const scoped = (version: string) =>
  Effect.gen(function* () {
    if (!diagnostics.enabled) return
    const sink = yield* Effect.acquireRelease(
      Effect.sync(() => start({ log: Global.Path.log, version })),
      (sink) => Effect.sync(() => sink?.close()),
    )
    if (sink?.file) yield* Effect.logInfo("hang diagnostics enabled", { file: sink.file })
    if (!sink?.file) yield* Effect.logWarning("hang diagnostics sink unavailable; ordinary logging is unchanged")
  })
