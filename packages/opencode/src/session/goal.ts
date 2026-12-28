import { Database } from "@opencode-ai/core/database/database"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { MessageID, SessionID } from "./schema"

export type Proposal = { status: "checkpoint" | "complete" | "blocked"; reason: string; progress?: string }
export type Review = {
  sessionID: SessionID
  stage: "first" | "blind" | "adjudication"
  model: string
  variant: string
  verdict: string
  finding?: string
  resolution?: string
  reason?: string
  audit?: string
  gapProof?: { source: string; check: string; result: string }
  action?: string
  violation?: string
}
export type Finding = { finding: string; action: string; attempt: number; tree?: string; resolution?: string; evidence?: string; guided?: boolean }
export type Evidence = { text: string; proposal?: Proposal; tree?: string }
export type Goal = {
  objective: string
  status: "active" | "paused" | "cancelled" | "complete" | "blocked"
  reason?: string
  history: Review[]
  model: string
  variant: string
  agent: string
  epoch: string
  lineage: string
  owner: string
  running?: MessageID
  stopped?: boolean
  proposal?: Proposal
  process?: import("../server/runtime-lifecycle").ProcessIdentity
  stage: "executor" | Review["stage"]
  evidence?: string[]
  stalled?: number
  untracked?: number
  steer?: string
  ledger: Finding[]
  dispute?: string
  votes?: Review[]
  failures: number
  tree?: string
  root: string
  requests: Record<string, string>
  feedback?: string
}

export const makeGoals = Effect.fnUntraced(function* () {
  const database = yield* Database.Service
  const db = database.db
  const restrict = (id: SessionID) => db.run(sql`INSERT INTO session_goal_verifier(session_id) VALUES(${id})`).pipe(Effect.orDie)
  const restricted = Effect.fnUntraced(function* (id: SessionID) {
    return !!(yield* db.get(sql`SELECT 1 FROM session_goal_verifier WHERE session_id=${id}`).pipe(Effect.orDie))
  })
  const pending = Effect.fnUntraced(function* (lineage: string, owner: string) {
    return yield* db.all<{id: string; directory: string; epoch: string}>(sql`
      SELECT s.id,s.directory,json_extract(g.data,'$.epoch') epoch FROM session_goal g JOIN session s ON s.id=g.session_id
      WHERE s.time_archived IS NULL AND json_extract(g.data,'$.status')='active'
      AND json_extract(g.data,'$.lineage')=${lineage} AND json_extract(g.data,'$.owner') IS NOT ${owner}
    `).pipe(Effect.orDie)
  })
  const read = Effect.fnUntraced(function* (id: SessionID) {
    const row = yield* db.get<{data: string}>(sql`SELECT data FROM session_goal WHERE session_id=${id}`).pipe(Effect.orDie)
    const goal: Goal | undefined = row && JSON.parse(row.data)
    return goal
  })
  const change = Effect.fnUntraced(function* (id: SessionID, update: (goal?: Goal) => Goal | undefined) {
    return yield* db.transaction(() => Effect.gen(function* () {
      const current = yield* read(id)
      const next = update(current)
      if (!next) return current
      yield* db.run(sql`INSERT INTO session_goal(session_id,data) VALUES(${id},${JSON.stringify(next)})
        ON CONFLICT(session_id) DO UPDATE SET data=excluded.data`)
      yield* db.run(sql`UPDATE session SET metadata = json_set(coalesce(metadata, '{}'), '$.goalStatus', ${next.status})
        WHERE id = ${id} AND json_extract(metadata, '$.goalStatus') IS NOT ${next.status}`)
      return next
    }), {behavior: "immediate"}).pipe(Effect.orDie)
  })
  const pause = (id: SessionID, reason: string, epoch?: string) => change(id, goal => {
    if (goal?.status !== "active" || (epoch && goal.epoch !== epoch)) return
    return {...goal, status: "paused", reason, stopped:reason === "Stopped" || goal.stopped}
  })
  const unsettled = Effect.fnUntraced(function* (id: SessionID) {
    return !!(yield* db.get(sql`SELECT 1 FROM runtime_execution WHERE session_id=${id} AND state NOT IN ('completed','cancelled')`).pipe(Effect.orDie))
  })
  return { read, change, pause, restrict, restricted, pending, unsettled }
})
