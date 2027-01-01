export * as SessionLimits from "./limits"
import fs, { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { Global } from "@opencode-ai/core/global"
import type { Rule } from "@opencode-ai/schema/v1/session-limits"
import { CodexRemaining } from "../plugin/openai/remaining"
import { metrics } from "./limit-metrics"
import type { SessionID } from "./schema"

type Source = "queue" | "manual" | "scheduled"
type State = { rule: Rule; elapsed: number; triggered?: number; reset?: number }
type Watch = { stop: boolean; interrupted: boolean; interrupt: () => void; previous: Map<string, number> }
type Running = { since: number; watches: Set<Watch>; saved?: string }
const active = new Map<SessionID, Running>()
const waiting = new Set<SessionID>()
let observer: fs.FSWatcher | undefined
let unsubscribe: (() => void) | undefined
const timers = new Map<SessionID, ReturnType<typeof setTimeout>>()
const listeners = new Set<(id: SessionID) => void>()
const dir = path.join(Global.Path.state, "session-limits")
const file = (id: SessionID) => path.join(dir, encodeURIComponent(id) + ".json")
function load(id: SessionID): State[] {
  const name = file(id)
  return existsSync(name) ? JSON.parse(readFileSync(name, "utf8")) : []
}
function save(id: SessionID, states: State[]) {
  const name = file(id)
  if (!states.length) return rmSync(name, { force: true })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = name + "." + crypto.randomUUID()
  const data = JSON.stringify(states)
  writeFileSync(temp, data, { mode: 0o600 })
  renameSync(temp, name)
  const running = active.get(id)
  if (running) running.saved = data
}
export function matches(rule: Rule, n: number | undefined) {
  if (n === undefined) return false
  const lo = rule.value
  const hi = rule.upper ?? lo
  switch (rule.op) {
    case "lt":
      return n < lo
    case "lte":
      return n <= lo
    case "eq":
      return n === lo
    case "ne":
      return n !== lo
    case "gt":
      return n > lo
    case "gte":
      return n >= lo
    case "inside":
      return n >= lo && n <= hi
    case "between":
      return n > lo && n < hi
    case "outside":
      return n < lo || n > hi
    case "beyond":
      return n <= lo || n >= hi
  }
}
function calendar(rule: Rule, now: number) {
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: rule.zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
  const [date, time] = fmt.format(now).split(" ")
  const day = new Date(date).getUTCDay()
  return {
    date,
    due:
      time >= rule.time! &&
      ((!rule.dates?.length && !rule.days?.length) || rule.days?.includes(day) || rule.dates?.includes(date)),
  }
}
function evaluate(id: SessionID, states: State[], changed = false) {
  const now = Date.now()
  const running = active.get(id)
  const delta = running ? Math.max(0, now - running.since) : 0
  if (running) running.since = now
  let wake = Infinity
  let release = false
  let usage: ReturnType<typeof metrics> | undefined
  const rules = states.map((state) => {
    const rule = state.rule
    const field = rule.field
    const quota = field === "weekly" || field === "fiveHour" ? CodexRemaining.reading(field) : undefined
    const day = field === "calendar" ? calendar(rule, now) : undefined
    if (field === "activeMinutes" && !rule.paused && delta) {
      state.elapsed += delta
      changed = true
    }
    const current =
      field === "deadline"
        ? now
        : field === "activeMinutes"
          ? state.elapsed / 60000
          : field === "calendar"
            ? undefined
            : field === "weekly" || field === "fiveHour"
              ? quota?.current
              : (usage ??= metrics(id))[field]
    if (
      state.triggered &&
      rule.rearm &&
      ((state.reset && now >= state.reset) ||
        (!state.reset && quota?.current === 100 && !matches(rule, 100)) ||
        (day && calendar(rule, state.triggered).date !== day.date))
    ) {
      state.triggered = undefined
      state.reset = undefined
      changed = release = true
    }
    if (!rule.paused && !state.triggered && (day ? day.due : matches(rule, current))) {
      state.triggered = now
      state.reset = quota?.reset
      changed = true
    } else if (state.triggered && rule.rearm && !state.reset && quota?.reset) {
      state.reset = quota.reset
      changed = true
    }
    if (!rule.paused) {
      if (state.triggered && rule.rearm && state.reset) wake = Math.min(wake, state.reset - now)
      if (day && ((!state.triggered && running) || (state.triggered && rule.rearm)))
        wake = Math.min(wake, 60000 - (now % 60000))
      if (running && !state.triggered && (field === "deadline" || field === "activeMinutes")) {
        const scale = field === "deadline" ? 1 : 60000
        if (field === "activeMinutes") wake = Math.min(wake, 5000)
        for (const bound of [rule.value, rule.upper])
          if (bound !== undefined && bound >= current!) wake = Math.min(wake, Math.max(1, (bound - current!) * scale))
      }
    }
    return { ...rule, current, updated: quota?.updated, unavailable: quota?.unavailable, triggered: state.triggered }
  })
  if (changed) save(id, states)
  clearTimeout(timers.get(id))
  timers.delete(id)
  if (Number.isFinite(wake)) {
    const timer = setTimeout(() => refresh(id), Math.min(2147483647, Math.ceil(wake)))
    timer.unref()
    timers.set(id, timer)
  }
  if (states.some((s) => s.triggered && s.rule.rearm && (s.rule.field === "weekly" || s.rule.field === "fiveHour")))
    waiting.add(id)
  else waiting.delete(id)
  if (active.size || waiting.size) {
    unsubscribe ??= CodexRemaining.subscribe(() => {
      for (const key of new Set([...active.keys(), ...waiting])) refresh(key)
    })
  } else {
    unsubscribe?.()
    unsubscribe = undefined
  }
  for (const watch of running?.watches ?? []) {
    const hits = rules.filter((r) => r.triggered && watch.previous.get(r.id) !== r.triggered)
    watch.stop = watch.interrupted || hits.length > 0
    if (!watch.interrupted && hits.some((r) => r.mode === "immediate")) {
      watch.interrupted = true
      watch.interrupt()
    }
  }
  if (release) notify(id)
  return { rules }
}
export function get(id: SessionID) {
  return evaluate(id, load(id))
}
export function refresh(id: SessionID) {
  get(id)
}
export function set(id: SessionID, rules: readonly Rule[]) {
  const old = load(id)
  if (active.has(id)) evaluate(id, old)
  const next = rules.map(({ triggered, current, updated, unavailable, ...rule }) => {
    const prior = old.find((s) => s.rule.id === rule.id)
    if (prior && isDeepStrictEqual(prior.rule, rule)) return prior
    return { rule, elapsed: prior?.rule.field === rule.field ? prior.elapsed : 0 }
  })
  const result = evaluate(id, next, true)
  if (old.some((state) => state.triggered && !next.includes(state))) notify(id)
  return result
}
export function blocked(id: SessionID, source: Source) {
  return get(id).rules.some((r) => r.triggered && r[source])
}
export function awaitingRelease(id: SessionID) {
  return load(id).some((s) => s.triggered && s.rule.queue && s.rule.rearm)
}
function notify(id: SessionID) {
  queueMicrotask(() => listeners.forEach((listener) => listener(id)))
}
export function onRelease(listener: (id: SessionID) => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export function watch(id: SessionID, interrupt: () => void) {
  if (!observer) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    observer = fs.watch(dir, { persistent: false }, (_, name) => {
      if (name && !name.endsWith(".json")) return
      for (const [key, run] of active) {
        if (name && name !== path.basename(file(key))) continue
        const states = load(key)
        if (JSON.stringify(states) !== run.saved) evaluate(key, states)
      }
    })
  }
  const running: Running = active.get(id) ?? { since: Date.now(), watches: new Set<Watch>() }
  // Previously fired rules gate admission, but must not stop an allowed follow-up message.
  const previous = new Map<string, number>()
  for (const state of load(id)) if (state.triggered) previous.set(state.rule.id, state.triggered)
  const watch = { stop: false, interrupted: false, interrupt, previous }
  running.watches.add(watch)
  active.set(id, running)
  refresh(id)
  return {
    stop: () => {
      refresh(id)
      return watch.stop
    },
    close: () => {
      refresh(id)
      running.watches.delete(watch)
      if (!running.watches.size) {
        active.delete(id)
        if (!active.size) {
          observer?.close()
          observer = undefined
        }
        refresh(id)
      }
    },
  }
}
