export * as DatabaseDiagnostics from "./diagnostics.js"

type Mode = "query" | "reservation"
type Waiter = { id: number; fiber: number; mode: Mode; since: number }
const keywords = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "BEGIN",
  "SAVEPOINT",
  "RELEASE",
  "ROLLBACK",
  "COMMIT",
  "PRAGMA",
  "CREATE",
  "ALTER",
  "DROP",
])

/** Leading-keyword evidence is approximate, never SQL or bound parameter storage. */
export function make(enabled: boolean, now: () => number = () => performance.now()) {
  const clients = new Map<
    number,
    {
      id: number
      backend: string
      acquired: number
      completed: number
      queries: number
      queryCompleted: number
      waiting: number
      waiters: Map<number, Waiter>
      owner?: Waiter
      keyword: string
      depthEstimate: number
      transactionBodies: number
      progress: number
    }
  >()
  let sequence = 0
  let active = 0
  function register(backend: string) {
    if (!enabled) return undefined
    const id = ++sequence
    active++
    const state =
      clients.size < 16
        ? {
            id,
            backend,
            acquired: 0,
            completed: 0,
            queries: 0,
            queryCompleted: 0,
            waiting: 0,
            waiters: new Map<number, Waiter>(),
            owner: undefined as Waiter | undefined,
            keyword: "unknown",
            depthEstimate: 0,
            transactionBodies: 0,
            progress: now(),
          }
        : undefined
    if (state) clients.set(id, state)
    let closed = false
    return {
      id,
      tracked: state !== undefined,
      wait(fiber: number, mode: Mode) {
        if (!state) return undefined
        const waiter = { id: ++sequence, fiber, mode, since: now() }
        state.waiting++
        if (state.waiters.size < 16) state.waiters.set(waiter.id, waiter)
        return waiter
      },
      acquired(waiter: Waiter | undefined) {
        if (!state || !waiter) return
        state.waiting--
        state.waiters.delete(waiter.id)
        state.owner = waiter
        state.acquired++
        state.progress = now()
      },
      cancelled(waiter: Waiter | undefined) {
        if (!state || !waiter) return
        state.waiting--
        state.waiters.delete(waiter.id)
      },
      released(waiter: Waiter | undefined) {
        if (!state || !waiter) return
        if (state.owner?.id === waiter.id) state.owner = undefined
        state.completed++
        state.progress = now()
      },
      query(sql: string) {
        if (!state) return
        const keyword = /^\s*([A-Za-z]+)(?=[^\w]|$)/.exec(sql.slice(0, 128))?.[1]?.toUpperCase()
        state.keyword = keyword && keywords.has(keyword) ? keyword : "unknown"
        state.queries++
        if (state.keyword === "BEGIN" || state.keyword === "SAVEPOINT") state.depthEstimate++
        if (state.keyword === "RELEASE") state.depthEstimate = Math.max(0, state.depthEstimate - 1)
        if (state.keyword === "COMMIT" || state.keyword === "ROLLBACK") state.depthEstimate = 0
        state.progress = now()
      },
      queryCompleted() {
        if (state) {
          state.queryCompleted++
          state.progress = now()
        }
      },
      transactionBody(change: 1 | -1) {
        if (state) state.transactionBodies += change
      },
      close() {
        if (closed) return
        closed = true
        clients.delete(id)
        active--
      },
    }
  }
  function snapshot() {
    const time = now()
    return {
      enabled,
      active,
      omittedClients: Math.max(0, active - clients.size),
      clients: Array.from(clients.values(), (state) => ({
        id: state.id,
        backend: state.backend,
        acquired: state.acquired,
        completed: state.completed,
        queries: state.queries,
        queryCompleted: state.queryCompleted,
        keyword: state.keyword,
        transactionDepth: { estimate: Math.max(state.depthEstimate, state.transactionBodies), approximate: true },
        progressAgeMs: time - state.progress,
        owner: state.owner && { fiber: state.owner.fiber, mode: state.owner.mode, ageMs: time - state.owner.since },
        waiting: state.waiting,
        omittedWaiters: Math.max(0, state.waiting - state.waiters.size),
        waiters: Array.from(state.waiters.values(), (waiter) => ({
          fiber: waiter.fiber,
          mode: waiter.mode,
          ageMs: time - waiter.since,
        })),
      })),
    }
  }
  return { enabled, register, snapshot }
}

export const diagnostics = make(process.env.OPENCODE_HANG_DIAGNOSTICS === "1")
