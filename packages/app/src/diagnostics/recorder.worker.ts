import { heartbeatMonitor } from "./heartbeat"
import {
  heartbeatMs,
  schemaVersion,
  type Clock,
  type DiagnosticRecord,
  type Pulse,
  type WorkerInput,
  type WorkerOutput,
} from "./schema"
import { openDiagnostics, type DiagnosticsStorage } from "./storage"
import { createWriter } from "./writer"

const send = (message: WorkerOutput) => self.postMessage(message)
let receive: ((pulse: Pulse) => void) | undefined

self.onmessage = ({ data }: MessageEvent<WorkerInput>) => {
  if (data.kind === "start" && !receive) receive = start(data)
  if (data.kind === "pulse") receive?.(data.pulse)
  send({ kind: "ack" })
}

function start(input: Extract<WorkerInput, { kind: "start" }>) {
  const now = (): Clock => ({
    wallTime: Date.now(),
    monotonicTime: Math.max(0, performance.timeOrigin - input.origin + performance.now()),
  })
  const monitor = heartbeatMonitor(now(), input.pulse.state)
  let state = input.pulse.state
  let heartbeatAt = input.pulse.wallTime
  let dropped = 0
  let lastLifecycle = -Infinity
  let pendingLifecycle: Clock | undefined
  let storage: DiagnosticsStorage | undefined
  let pulseAfter = Infinity
  let started = false
  const writer = createWriter<DiagnosticRecord>({
    async initialize() {
      storage = await openDiagnostics(indexedDB)
      const clock = now()
      pulseAfter = clock.monotonicTime
      if (started) return
      started = true
      // Take a fresh observation, not the startup pulse that may have queued before Clear.
      return sample(clock, "start")
    },
    async commit(batch) {
      const store = storage!
      try {
        const generation = store.generation
        const lost = await store.append(batch)
        if (store.generation !== generation) {
          writer.discardPending()
          discardLifecycle()
          pulseAfter = now().monotonicTime
        }
        return lost
      } catch (error) {
        store.close()
        storage = undefined
        discardLifecycle()
        pulseAfter = Infinity
        throw error
      }
    },
    status: (healthy) => send({ kind: "status", healthy }),
  })

  const sample = (
    clock: Clock,
    kind: DiagnosticRecord["kind"],
    extra?: Partial<DiagnosticRecord>,
  ): DiagnosticRecord => ({
    schemaVersion,
    runId: input.runId,
    build: input.build,
    documentStartedAt: input.origin,
    wallTime: clock.wallTime,
    monotonicTime: clock.monotonicTime,
    kind,
    state,
    heartbeatAt,
    dropped: dropped + writer.dropped,
    ...extra,
  })
  const record = (clock: Clock, kind: DiagnosticRecord["kind"], extra?: Partial<DiagnosticRecord>) => {
    writer.add(sample(clock, kind, extra), performance.now())
  }
  const discardLifecycle = () => {
    if (pendingLifecycle) writer.drop()
    pendingLifecycle = undefined
    lastLifecycle = -Infinity
  }
  void writer.flush(performance.now())

  const lifecycle = (clock: Clock) => {
    if (!pendingLifecycle || (state !== "ended" && clock.monotonicTime - lastLifecycle < heartbeatMs)) return
    lastLifecycle = clock.monotonicTime
    record(pendingLifecycle, "lifecycle")
    pendingLifecycle = undefined
  }
  const timer = setInterval(() => {
    const clock = now()
    lifecycle(clock)
    for (const event of monitor.check(clock)) record(clock, event.kind, event)
    void writer.flush(performance.now())
  }, heartbeatMs)

  return (pulse: Pulse) => {
    const clock = now()
    heartbeatAt = pulse.wallTime
    dropped = pulse.dropped ?? 0
    const changed = state !== pulse.state
    state = pulse.state
    const events = monitor.arrive(clock, state)
    // Both contexts use the document's monotonic timeline. A message already in transit
    // when the worker adopts a generation must not be captured under that generation.
    if (pulse.monotonicTime <= pulseAfter) {
      if (events.length || changed || pulse.transition || pulse.metrics) writer.drop()
      void writer.flush(performance.now())
      if (state === "ended") clearInterval(timer)
      return
    }
    for (const event of events) record(clock, event.kind, event)
    if (changed || pulse.transition) {
      if (pendingLifecycle) writer.drop()
      pendingLifecycle = pulse
      lifecycle(clock)
    }
    if (pulse.metrics) {
      // Worst-case numeric widths and all gauges enabled can exceed 4 KiB.
      // Keep chunks joinable by run and timestamp, only splitting large summaries.
      const entries = Object.entries(pulse.metrics)
      if (JSON.stringify(pulse.metrics).length < 3600) record(pulse, "summary", { metrics: pulse.metrics })
      else {
        for (let i = 0; i < entries.length; i += 48) {
          record(pulse, "summary", { metrics: Object.fromEntries(entries.slice(i, i + 48)) })
        }
      }
    }
    void writer.flush(performance.now())
    if (state === "ended") clearInterval(timer)
  }
}
