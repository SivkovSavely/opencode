import { interval, monitor, transition, type Pulse, type Sample } from "./machine"
import { diagnostics } from "./storage"

const clock = () => ({ wall: Date.now(), time: performance.now() })

const run = crypto.getRandomValues(new Uint32Array(1))[0]

let state: ReturnType<typeof monitor> | undefined

let dropped = 0

let lost = 0

let generation: number | undefined

let available = 0

let retry = interval

function reset(current: number) {
  generation = current
  lost = 0
  dropped = 0

  if (state) state = monitor(clock(), state.visibility)
  self.postMessage({ kind: "reset", generation: current })
}

// No write queue: skip observations while a transaction is pending or backing off.
async function save(kind: Sample["kind"], duration?: number, metrics?: Pulse["metrics"]) {
  if (!state || performance.now() < available) {
    lost++

    return
  }

  available = Infinity

  try {
    if (generation === undefined) {
      generation = (await diagnostics("generation")).generation

      if (generation !== 0) reset(generation)
      kind = "start"
      duration = undefined
      metrics = undefined
    }

    const sample = { at: Date.now(), run, visibility: state.visibility, kind, duration, metrics, dropped: lost + dropped }
    const result = await diagnostics({ generation, sample })

    if (result.generation !== generation) reset(result.generation)

    available = 0
    retry = interval
    self.postMessage("saved")
  } catch {
    lost++
    available = performance.now() + retry
    retry = Math.min(60_000, retry * 2)
    self.postMessage("failed")
  }
}

function observe(pulse?: Pulse) {
  if (!state) return
  const event = transition(state, clock(), pulse?.visibility)
  state = event.state

  const metrics = pulse?.metrics

  if (!metrics) {
    if (event.kind) void save(event.kind, event.duration)

    return
  }

  void save(event.kind ?? "summary", event.duration, {
    deltas: numeric(metrics.deltas),
    statuses: numeric(metrics.statuses),
    delay: numeric(metrics.delay),
    cost: numeric(metrics.cost),
  })
}

function numeric(value: number) {
  return Number.isFinite(value) && value >= 0 ? value : 0
}

self.onmessage = ({ data }: MessageEvent<Pulse & { generation: number }>) => {
  // A pulse already in transit when Clear was observed still carries useful visibility, not valid counts.
  const fresh = data.generation === (generation ?? 0)
  dropped = fresh ? numeric(data.dropped) : 0

  if (state) observe(fresh ? data : { visibility: data.visibility, dropped: 0 })
  else {
    state = monitor(clock(), data.visibility)
    void save("start")
    setInterval(observe, interval)
  }

  self.postMessage("ack")
}
