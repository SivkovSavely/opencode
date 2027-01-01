import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { isRecord } from "../../util/record"
import { extractAccountId } from "./oauth"

type Field = "weekly" | "fiveHour"
type Reading = { current?: number; updated?: number; unavailable?: boolean; reset?: number }
const listeners = new Set<() => void>()
const directory = path.join(Global.Path.state, "codex-remaining")
let watcher: FSWatcher | undefined

function file(account: string, field: Field) {
  return path.join(directory, `${createHash("sha256").update(account).digest("hex")}.${field}.json`)
}

export function reading(field: Field): Reading {
  // Resolve auth on every evaluation, never from the last request to finish.
  try {
    const raw = process.env.OPENCODE_AUTH_CONTENT || readFileSync(path.join(Global.Path.data, "auth.json"), "utf8")
    const auth = JSON.parse(raw)?.openai
    if (auth?.type !== "oauth") return { unavailable: true }
    const account = (auth.accountId || extractAccountId({ access_token: auth.access }))?.trim()
    if (!account) return {}
    const value = stored(account, field)
    if (value) return value
    if (field === "fiveHour" && stored(account, "weekly")?.current !== undefined) return { unavailable: true }
    return {}
  } catch {
    return {}
  }
}

function stored(account: string, field: Field): Reading | undefined {
  try {
    const value: Reading = JSON.parse(readFileSync(file(account, field), "utf8"))
    if (value.unavailable === true) return { unavailable: true }
    if (
      !Number.isSafeInteger(value.updated) ||
      typeof value.current !== "number" ||
      !(value.current >= 0 && value.current <= 100)
    )
      return {}
    if (value.reset !== undefined && (!Number.isFinite(value.reset) || value.reset <= Date.now())) return {}
    return value
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined
    return {}
  }
}

export function subscribe(callback: () => void): () => void {
  listeners.add(callback)
  if (!watcher) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      watcher = watch(directory, { persistent: false }, (_, name) => {
        if (!name || name.endsWith(".json")) notify()
      })
      watcher.on("error", () => {
        watcher?.close()
        watcher = undefined
      })
    } catch {
      // Local notifications still work when filesystem watching is unavailable.
    }
  }
  return () => {
    listeners.delete(callback)
    if (listeners.size) return
    watcher?.close()
    watcher = undefined
  }
}

function numeric(value: unknown) {
  if (typeof value === "number") return value
  return typeof value === "string" && /^[-+]?\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN
}

export function ingest(account: string | undefined, headers?: Headers, event?: Record<string, unknown>) {
  if (!account?.trim()) return
  const updated = Date.now()
  const changes = new Map<Field, Reading>()
  const limits = event?.type === "codex.rate_limits" && isRecord(event.rate_limits) ? event.rate_limits : undefined
  const frame = isRecord(event?.headers)
    ? Object.fromEntries(Object.entries(event.headers).map(([k, v]) => [k.toLowerCase(), v]))
    : undefined
  let unsupported = false
  for (const bucket of ["primary", "secondary"]) {
    const window = limits?.[bucket]
    const get = (name: string) => {
      const key = `x-codex-${bucket}-${name}`
      return isRecord(window) ? window[name.replaceAll("-", "_")] : (headers?.get(key) ?? frame?.[key])
    }
    const minutes = numeric(get("window-minutes"))
    if (!Number.isSafeInteger(minutes) || minutes <= 0) continue
    const field = minutes === 300 ? "fiveHour" : minutes === 10080 ? "weekly" : undefined
    if (!field) {
      unsupported = true
      continue
    }
    const percent = get("used-percent")
    if (percent === undefined) continue
    const used = numeric(percent)
    const at = get("reset-at")
    const after = get("reset-after-seconds")
    const reset = at != null ? numeric(at) * 1000 : after != null ? updated + numeric(after) * 1000 : undefined
    if (!Number.isFinite(used) || (reset !== undefined && (!Number.isSafeInteger(reset) || reset <= updated))) {
      changes.set(field, {})
      continue
    }
    changes.set(field, {
      current: Math.max(0, Math.min(100, 100 - used)),
      updated,
      reset: reset ?? stored(account.trim(), field)?.reset,
    })
  }
  if (unsupported) {
    for (const field of ["weekly", "fiveHour"] as const) {
      if (!changes.has(field) && !existsSync(file(account.trim(), field))) changes.set(field, { unavailable: true })
    }
  }
  if (!changes.size) return
  try {
    // Independent atomic replacements keep partial updates from overwriting the other window.
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    for (const [field, value] of changes) {
      const target = file(account.trim(), field)
      const temp = `${target}.${randomUUID()}.tmp`
      try {
        writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 })
        renameSync(temp, target)
      } finally {
        rmSync(temp, { force: true })
      }
    }
  } catch {
    // Usage tracking must not fail the provider request.
    return
  }
  notify()
}

function notify() {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      /* isolate subscribers from the response stream */
    }
  }
}

export * as CodexRemaining from "./remaining"
