import { createStore, reconcile } from "solid-js/store"
import { Schema } from "effect"
import type { DirectorySDK } from "@/context/sdk"
import { ScopedKey, type ServerScope } from "./server-scope"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  objective: Schema.String,
  status: Schema.String,
  reason: Schema.optional(Schema.String),
  history: Schema.Array(Schema.Struct({
    stage: Schema.Union([Schema.Number, Schema.String]),
    model: Schema.String,
    variant: Schema.optional(Schema.NullOr(Schema.String)),
    verdict: Schema.String,
    reason: Schema.optional(Schema.String),
    finding: Schema.optional(Schema.String),
    resolution: Schema.optional(Schema.String),
    sessionID: Schema.String,
  })),
})))

function parse(parts?: readonly { type: string; text?: string }[]) {
  for (const part of parts ?? []) {
    if (part.type !== "text") continue
    const result = decode(part.text)
    if (result._tag === "Some") return result.value
  }
}

const [goals, setGoals] = createStore<Record<string, ReturnType<typeof parse>>>({})
const pending = new Map<string, symbol>()
const reviewers = new Set<string>()
const watching = new Map<ServerScope, Map<string, string>>()
const commands = new Map<string, symbol>()

export function beginGoalCommand(scope: ServerScope, id: string) {
  const key = ScopedKey.from(scope, id)
  const token = Symbol()
  commands.set(key, token)
  pending.delete(key)
  return () => commands.get(key) === token
}

export function stopGoal(scope: ServerScope, id: string) {
  const key = ScopedKey.from(scope, id)
  commands.delete(key)
  pending.delete(key)
}

export function goalVerifier(info: { parentID?: string; metadata?: Record<string, unknown> }) {
  return !!info.parentID && info.metadata?.goalVerifier === true
}

export function isGoalReviewer(scope: ServerScope, id: string) {
  return reviewers.has(ScopedKey.from(scope, id))
}

export function goalState(scope: ServerScope, id: string) {
  return goals[ScopedKey.from(scope, id)]
}

export function goalRunning(status?: string) {
  return !!status && /^(active|running|verifying|waiting|pending)(_|$)/.test(status)
}

export function goalEvents(scope: ServerScope, client: DirectorySDK["client"], notify: (directory: string, id: string) => void) {
  const finished = new Set<string>()
  const stopped = new Set<string>()
  const requests = new Map<string, { promise: Promise<void>; dirty: boolean; idle: boolean; running: boolean }>()
  const tracked = new Map<string, string>()
  watching.set(scope, tracked)
  const active = (id: string) => goalRunning(goalState(scope, id)?.status)
  function touch(directory: string, id: string, discover = false, idle = false) {
    const current = requests.get(id)
    if (current) {
      current.dirty = true
      current.idle ||= idle
      return current.promise
    }
    if (!discover && !active(id)) return
    const request = { dirty: false, idle, running: active(id), promise: Promise.resolve() }
    requests.set(id, request)
    request.promise = Promise.resolve().then(async () => {
      do {
        // Merge a burst, but keep a trailing read for touches during the request.
        await new Promise((resolve) => setTimeout(resolve, 100))
        if (requests.get(id) !== request) return
        request.dirty = false
        if (!discover && !active(id)) break
        await refreshGoal({ scope, client, directory }, id)
      } while (request.dirty && active(id))
      if (!requests.delete(id)) return
      const status = goalState(scope, id)?.status
      if (active(id)) {
        stopped.delete(id)
        tracked.set(id, directory)
        finished.delete(id)
        return
      }
      tracked.delete(id)
      const terminal = status === "complete" || status === "blocked"
      if (!request.idle && !(request.running && terminal)) return
      if (terminal) finished.add(id)
      notify(directory, id)
    })
    return request.promise
  }
  return {
    touch,
    async lookup(directory: string, sessionID: string) {
      // Notification-only reads must not index hidden children after reconnect.
      const session = await client.session.get({ directory, sessionID }).then((result) => result.data).catch(() => undefined)
      if (session && goalVerifier(session)) reviewers.add(ScopedKey.from(scope, sessionID))
      return session
    },
    updated(directory: string, id: string, status?: unknown) {
      const pending = touch(directory, id, status === "active")
      const request = requests.get(id)
      if (status === "paused" || status === "cancelled") {
        // Stop metadata persists on ordinary turns after busy clears finished.
        if (!stopped.has(id) || active(id) || request?.running) finished.add(id)
        stopped.add(id)
        if (request) request.idle = false
      }
      if (status === "active") {
        stopped.delete(id)
        if (request) request.running = true
      }
      return pending
    },
    verifier(directory: string, parent: string, id: string) {
      reviewers.add(ScopedKey.from(scope, id))
      return touch(directory, parent, true)
    },
    async reconnect() {
      const seen = new Set(tracked.keys())
      const reads = Array.from(tracked, ([id, directory]) => touch(directory, id))
      // Web receives events across projects, including roots outside the sidebar cache.
      let cursor: number | undefined
      do {
        const page = await client.experimental.session.list({ roots: true, cursor }).catch(() => undefined)
        if (watching.get(scope) !== tracked || !page?.data) break
        for (const root of page.data) {
          if (root.parentID || root.metadata?.goalStatus !== "active" || seen.has(root.id) || finished.has(root.id)) continue
          seen.add(root.id)
          reads.push(this.updated(root.directory, root.id, "active"))
        }
        const next = Number(page.response.headers.get("x-next-cursor"))
        if (!next || (cursor !== undefined && next >= cursor)) break
        cursor = next
      } while (cursor)
      await Promise.all(reads)
    },
    idle(directory: string, id: string, status?: unknown) {
      if (finished.has(id)) return true
      if (status !== "active" && !active(id) && !requests.has(id)) return false
      void touch(directory, id, true, !active(id))
      return true
    },
    busy(id: string, status?: unknown) {
      finished.delete(id)
      if (status === "paused" || status === "cancelled") stopped.add(id)
      if (status === "active") stopped.delete(id)
      const request = requests.get(id)
      if (request) request.idle = false
    },
    dispose() {
      if (watching.get(scope) === tracked) watching.delete(scope)
      requests.clear()
    },
  }
}

export function updateGoal(scope: ServerScope, id: string, parts?: Parameters<typeof parse>[0], directory?: string) {
  const goal = parse(parts)
  if (goal) {
    const key = ScopedKey.from(scope, id)
    pending.delete(key)
    if (!goalRunning(goal.status)) watching.get(scope)?.delete(id)
    else if (directory) watching.get(scope)?.set(id, directory)
    for (const row of goal.history) reviewers.add(ScopedKey.from(scope, row.sessionID))
    setGoals(key, reconcile(goal))
  }
  return goal
}

export async function refreshGoal(sdk: Pick<DirectorySDK, "scope" | "directory" | "client">, sessionID: string) {
  const key = ScopedKey.from(sdk.scope, sessionID)
  const token = Symbol()
  pending.set(key, token)
  const result = await sdk.client.session.command({ directory: sdk.directory, sessionID, command: "goal", arguments: "" }).catch(() => undefined)
  if (pending.get(key) !== token) return goals[key]
  pending.delete(key)
  return updateGoal(sdk.scope, sessionID, result?.data?.parts, sdk.directory) ?? goals[key]
}
