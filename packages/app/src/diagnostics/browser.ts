import { createStore } from "solid-js/store"
import { interval, type Visibility } from "./machine"

const key = "opencode-frontend-diagnostics-enabled"

const [recorder, set] = createStore({ enabled: false, unsaved: false, degraded: false, ready: false })

export { recorder }

let stop: VoidFunction | undefined

let counts: { deltas: number; statuses: number } | undefined

export function countEvent(type: string) {
  if (!counts) return

  if (type === "session.text.delta") counts.deltas++

  if (type === "session.status") counts.statuses++
}

export function preference(value?: boolean) {
  let enabled = value ?? recorder.enabled

  try {
    if (value !== undefined) localStorage.setItem(key, String(value))
    enabled = localStorage.getItem(key) !== "false"
    set("unsaved", false)
  } catch {
    set("unsaved", true)
  }

  if (enabled === recorder.enabled) return
  stop?.()
  stop = undefined
  set({ enabled, degraded: false, ready: false })

  if (!enabled) return

  try {
    stop = record()
  } catch {
    set("degraded", true)
  }
}

export function startDiagnostics() {
  preference()
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) preference()
  })
}

function record() {
  const worker = new Worker(new URL("./recorder.worker.ts", import.meta.url), { type: "module" })
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  counts = { deltas: 0, statuses: 0 }
  let sent: { at: number; visibility: Visibility } | undefined
  let generation = 0
  let dropped = 0
  let previous = performance.now()
  let summary = previous
  let delay = 0
  let visibility: Visibility = document.hidden ? "hidden" : "visible"

  function pulse() {
    const now = performance.now()

    if (sent !== undefined) {
      dropped++

      if (now - sent.at >= 15_000) set("degraded", true)

      return
    }

    sent = { at: now, visibility }

    if (now - summary < 10_000) return worker.postMessage({ generation, visibility, dropped })
    const metrics = { ...counts, delay: Math.round(delay), cost: performance.now() - now }
    counts = { deltas: 0, statuses: 0 }
    summary = now
    delay = 0
    worker.postMessage({ generation, visibility, dropped, metrics })
  }

  const timer = setInterval(() => {
    const now = performance.now()
    delay = Math.max(delay, now - previous - interval)
    previous = now
    pulse()
  }, interval)

  const change = (event: Event) => {
    visibility = event.type === "freeze" || event.type === "pagehide" ? "frozen" : document.hidden ? "hidden" : "visible"
    pulse()
  }

  for (const name of ["visibilitychange", "freeze", "resume"]) document.addEventListener(name, change, options)
  window.addEventListener("pagehide", change, options)
  window.addEventListener("pageshow", change, options)

  const close = () => {
    listeners.abort()
    clearInterval(timer)
    counts = undefined
    worker.onmessage = null
    worker.onerror = null
    worker.terminate()
  }

  worker.onerror = () => {
    close()
    set("degraded", true)
  }

  worker.onmessage = ({ data }) => {
    if (data === "ack" && sent) {
      const changed = sent.visibility !== visibility
      sent = undefined

      if (changed) pulse()
    }

    if (data.kind === "reset") {
      generation = data.generation
      counts = { deltas: 0, statuses: 0 }
      dropped = 0
      delay = 0
      previous = performance.now()
      summary = previous
    }

    if (data === "failed") set("degraded", true)

    if (data === "saved") set({ ready: true, degraded: false })
  }

  pulse()

  return close
}
