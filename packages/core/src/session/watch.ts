export * as SessionWatch from "./watch.js"

type Registration<ID> = { owner: ID; target: ID; agent: string; after: number }
type Outcome = "completed" | "failed" | "cancelled"
type Watch<ID> = Registration<ID> & { id: string; outcome?: Outcome }

export const valid = (target: string) => /^ses_[a-zA-Z0-9_-]{1,64}$/.test(target)

export function allowed<ID extends string, Agent extends string, Result>(
  permission: { allows: (input: { action: string; sessionID: ID; agent: Agent; resources: ID[] }) => Result },
  watch: Registration<ID>,
  agent: Agent,
) {
  return permission.allows({ action: "session_watch", sessionID: watch.owner, agent, resources: [watch.target] })
}

export function make<ID extends string>() {
  const pending = new Map<string, Watch<ID>>()
  const list = (owner: ID) => Array.from(pending.values()).filter((watch) => watch.owner === owner)
  const cancel = (owner: ID, id: string) => pending.get(id)?.owner === owner && pending.delete(id)
  return {
    list,
    cancel,
    manage(owner: ID, id?: string) {
      const cancelled = id !== undefined && cancel(owner, id)
      return { cancelled, pending: list(owner).map((watch) => ({ watchID: watch.id, sessionID: watch.target })) }
    },
    add(input: Registration<ID>): Watch<ID> | undefined {
      if (input.owner === input.target || !valid(input.target)) return
      const owned = list(input.owner)
      const existing = owned.find((watch) => watch.target === input.target && watch.agent === input.agent)
      if (existing) return existing
      if (owned.length >= 8 || pending.size >= 256) return
      const watch = { ...input, id: crypto.randomUUID() }
      pending.set(watch.id, watch)
      return watch
    },
    observe(target: ID, seq: number, outcome: Outcome) {
      for (const watch of pending.values()) {
        if (watch.target === target && seq > watch.after) watch.outcome ??= outcome
      }
    },
    invalidate(session: ID) {
      for (const watch of pending.values()) {
        if (watch.owner === session || watch.target === session) pending.delete(watch.id)
      }
    },
    take(watch: Watch<ID>) {
      // Recheck identity after asynchronous permission and placement checks.
      if (!watch.outcome || pending.get(watch.id) !== watch) return
      pending.delete(watch.id)
      return `Session watch: ${watch.target} ${watch.outcome}. Status only; no action requested.`
    },
  }
}
