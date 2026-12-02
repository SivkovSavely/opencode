import { createSignal } from "solid-js"
import { version } from "../../package.json"
import { browserMeasurements, browserMetricDefinitions } from "./browser"
import { metrics, metricDefinitions } from "./metrics"
import {
  cleanMetrics,
  heartbeatMs,
  stallMs,
  summaryMs,
  type PageState,
  type Pulse,
  type WorkerInput,
  type WorkerOutput,
} from "./schema"

// App storage quota recovery can evict keys prefixed with `opencode.`.
const preference = "opencode-frontend-diagnostics-enabled"
const build = version
const definitions = { ...browserMetricDefinitions, ...metricDefinitions }
const [enabled, setEnabled] = createSignal(true)
const [preferenceSaved, setPreferenceSaved] = createSignal(true)
const [status, setStatus] = createSignal<"disabled" | "starting" | "healthy" | "degraded">("starting")
let owners = 0
let runId: string | undefined
let close: VoidFunction | undefined

function sync() {
  close?.()
  close = undefined
  if (!enabled()) return void setStatus("disabled")
  setStatus("starting")
  try {
    runId ??=
      window.crypto.randomUUID?.() ??
      Array.from(window.crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, "0")).join("")
    close = start(runId)
  } catch {
    setStatus("degraded")
  }
}

function storage(event: StorageEvent) {
  if (event.key !== preference && event.key !== null) return
  let next: boolean
  try {
    if (event.storageArea !== window.localStorage) return
    next = window.localStorage.getItem(preference) !== "false"
  } catch {
    return
  }
  if (!preferenceSaved() && !enabled() && next) return
  setPreferenceSaved(true)
  if (enabled() === next) return
  setEnabled(next)
  sync()
}

export const diagnostics = {
  enabled,
  preferenceSaved,
  status,
  setEnabled(next: boolean) {
    try {
      window.localStorage.setItem(preference, String(next))
      setPreferenceSaved(true)
    } catch {
      // The preference still applies in this document when storage is denied.
      setPreferenceSaved(false)
    }
    if (enabled() === next) return
    setEnabled(next)
    if (owners) sync()
  },
  acquire() {
    if (typeof window === "undefined") return () => {}
    if (owners++ === 0) {
      try {
        if (preferenceSaved()) setEnabled(window.localStorage.getItem(preference) !== "false")
      } catch {
        // Keep the in-document preference.
      }
      window.addEventListener("storage", storage)
      sync()
    }
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (--owners !== 0) return
      window.removeEventListener("storage", storage)
      close?.()
      close = undefined
    }
  },
}

function start(runId: string) {
  const worker = new Worker(new URL("./recorder.worker.ts", import.meta.url), { type: "module" })
  const browser = browserMeasurements(window.performance, window.PerformanceObserver)
  const now = () => performance.now()
  let state: PageState = document.hidden ? "hidden" : "visible"
  let lastSample = now()
  let expected = lastSample + heartbeatMs
  let sentAt: number | undefined
  let pendingTransition = false
  let dropped = 0
  let healthy: boolean | undefined
  let disposed = false
  metrics.setEnabled(true)

  const pulse = (): Pulse => ({ state, wallTime: Date.now(), monotonicTime: now(), dropped })
  function post(message: WorkerInput) {
    try {
      worker.postMessage(message)
      sentAt = now()
    } catch {
      fail()
    }
  }
  function beat() {
    if (disposed) return
    const time = now()
    if (sentAt !== undefined) {
      if (time - sentAt >= stallMs) setStatus("degraded")
      return
    }
    const value = pulse()
    if (pendingTransition) value.transition = true
    pendingTransition = false
    if (time - lastSample >= summaryMs && state !== "ended" && state !== "frozen") {
      let app: Record<string, number> = {}
      try {
        app = metrics.take()
      } catch {
        // A metric probe cannot stop lifecycle/heartbeat delivery.
        value.dropped = ++dropped
      }
      value.metrics = cleanMetrics({ ...browser.take(), ...app, "browser.sampleMs": time - lastSample }, definitions)
      value.metrics["browser.collectorMs"] = Math.round((now() - time) * 100) / 100
      lastSample = time
    }
    post({ kind: "pulse", pulse: value })
  }
  function transition(next: PageState) {
    if (state === "ended") return
    state = next
    if (pendingTransition) dropped++
    pendingTransition = true
    beat()
  }
  const visibility = () => {
    if (state !== "frozen") transition(document.hidden ? "hidden" : "visible")
  }
  const freeze = () => transition("frozen")
  const resume = () => transition(document.hidden ? "hidden" : "visible")
  const pagehide = (event: PageTransitionEvent) => transition(event.persisted ? "frozen" : "ended")
  const pageshow = (event: PageTransitionEvent) => {
    if (event.persisted) resume()
  }

  const timer = window.setInterval(() => {
    const time = now()
    browser.delay(time - expected)
    expected = time + heartbeatMs
    if (state !== "frozen" && state !== "ended") beat()
  }, heartbeatMs)

  function dispose() {
    if (disposed) return
    disposed = true
    metrics.setEnabled(false)
    browser.close()
    window.clearInterval(timer)
    document.removeEventListener("visibilitychange", visibility)
    document.removeEventListener("freeze", freeze)
    document.removeEventListener("resume", resume)
    window.removeEventListener("pagehide", pagehide)
    window.removeEventListener("pageshow", pageshow)
    worker.terminate()
  }
  function fail() {
    dispose()
    setStatus("degraded")
  }
  worker.onmessage = ({ data }: MessageEvent<WorkerOutput>) => {
    if (disposed) return
    if (data.kind === "status") healthy = data.healthy
    if (data.kind === "ack") sentAt = undefined
    if (healthy !== undefined) setStatus(healthy ? "healthy" : "degraded")
    if (data.kind === "ack" && pendingTransition) beat()
  }
  worker.onerror = fail
  worker.onmessageerror = fail
  document.addEventListener("visibilitychange", visibility)
  document.addEventListener("freeze", freeze)
  document.addEventListener("resume", resume)
  window.addEventListener("pagehide", pagehide)
  window.addEventListener("pageshow", pageshow)
  post({ kind: "start", runId, build, origin: performance.timeOrigin, pulse: pulse() })
  return dispose
}
