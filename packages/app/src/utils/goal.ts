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
  const requests = new Map<string, { promise: Promise<void>; dirty: boolean; idle: boolean }>()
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
    const before = goalState(scope, id)?.status
    const request = { dirty: false, idle, promise: Promise.resolve() }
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
        tracked.set(id, directory)
        finished.delete(id)
        return
      }
      tracked.delete(id)
      const terminal = status === "complete" || status === "blocked"
      if (!request.idle && !(goalRunning(before) && terminal)) return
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
    updated(directory: string, id: string) {
      return touch(directory, id)
    },
    verifier(directory: string, parent: string, id: string) {
      reviewers.add(ScopedKey.from(scope, id))
      return touch(directory, parent, true)
    },
    reconnect() {
      return Promise.all(Array.from(tracked, ([id, directory]) => touch(directory, id)))
    },
    idle(directory: string, id: string) {
      void touch(directory, id, true, !active(id) && !finished.has(id))
      return true
    },
    busy(id: string) {
      finished.delete(id)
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
