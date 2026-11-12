export * as SessionRetirement from "./retirement.js"

import { asc, eq, sql } from "drizzle-orm"
import { Clock, Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Database } from "../database/database.js"
import { SessionSchema } from "./schema.js"
import { SessionRetirementMemberTable, SessionRetirementTable } from "./retirement.sql.js"
import { RetirementCoverage } from "./retirement-coverage.js"
import { HistoricalFence } from "../historical-fence.js"
import { RootRetirementError, RuntimeDrainingError } from "@opencode/schema/session-retirement"
export { RootRetirementError, RuntimeDrainingError, type Result } from "@opencode/schema/session-retirement"

export const blockingRoot = Effect.fn("SessionRetirement.blockingRoot")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .get<{ root_id: SessionSchema.ID }>(
      sql`
      WITH RECURSIVE ancestors(id) AS (
        SELECT ${sessionID}
        UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id WHERE s.parent_id IS NOT NULL
        UNION SELECT c.parent_id FROM session_child c JOIN ancestors a ON c.child_id = a.id
      )
      SELECT m.root_id FROM session_retirement_member m
       WHERE m.session_id IN (SELECT id FROM ancestors)
         AND (EXISTS (SELECT 1 FROM session_retirement r WHERE r.root_id = m.root_id)
           OR EXISTS (SELECT 1 FROM session_prune p WHERE p.root_id = m.root_id))
      -- Retirement insertion order survives equal or backwards-moving clocks.
       ORDER BY m.rowid LIMIT 1
    `,
    )
    .pipe(Effect.orDie)
  return row?.root_id
})

/** Read committed state on every boundary, never a process-local cached fence. */
export const assertOpen = Effect.fn("SessionRetirement.assertOpen")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const rootID = yield* blockingRoot(db, sessionID)
  if (rootID) return yield* new RuntimeDrainingError({ reason: "retired", rootID })
})

export const make = (db: Database.Interface["db"]) => ({
  assertOpen: (sessionID: SessionSchema.ID) => assertOpen(db, sessionID),
  untracked: (sessionID: SessionSchema.ID) => RetirementCoverage.invalidate(db, sessionID),
  retire: Effect.fn("SessionRetirement.retire")(function* (rootID: SessionSchema.ID) {
    const time = yield* Clock.currentTimeMillis
    return yield* db
      .transaction(
        () =>
          Effect.gen(function* () {
            const existing = yield* db
              .select()
              .from(SessionRetirementTable)
              .where(eq(SessionRetirementTable.root_id, rootID))
              .get()
            if (!existing) {
              const session = yield* db.get<{ parent_id: string | null }>(
                sql`SELECT parent_id FROM session_v2 WHERE id = ${rootID}`,
              )
              if (!session) {
                const retiredMember = yield* db.get(
                  sql`SELECT 1 FROM session_retirement_member WHERE session_id = ${rootID} LIMIT 1`,
                )
                return yield* new RootRetirementError({ reason: retiredMember ? "not_root" : "not_found", rootID })
              }
              const child = yield* db.get(sql`SELECT 1 FROM session_child WHERE child_id = ${rootID} LIMIT 1`)
              if (session.parent_id !== null || child)
                return yield* new RootRetirementError({ reason: "not_root", rootID })
              yield* db.insert(SessionRetirementTable).values({ root_id: rootID, time_created: time })
              yield* db.run(sql`
                WITH RECURSIVE members(id) AS (
                  SELECT ${rootID}
                  UNION SELECT s.id FROM session_v2 s JOIN members m ON s.parent_id = m.id
                  UNION SELECT c.child_id FROM session_child c JOIN members m ON c.parent_id = m.id
                )
                 INSERT OR IGNORE INTO session_retirement_member(root_id, session_id) SELECT ${rootID}, id FROM members
              `)
              // Revoke once, in the same transaction as membership. No cancellation joins under SQL.
              yield* db.run(sql`
                UPDATE session_execution SET desired_active = 0, state = 'cancelled', fence = fence + 1,
                  retry_at = NULL, preparation_retry_at = NULL, reason = 'Root permanently retired'
                WHERE session_id IN (SELECT session_id FROM session_retirement_member WHERE root_id = ${rootID})
                  AND NOT EXISTS (SELECT 1 FROM session_retirement_member WHERE session_id = session_execution.session_id AND root_id != ${rootID})
              `)
              yield* db.run(sql`
                UPDATE session_v2 SET time_suspended = NULL
                WHERE id IN (SELECT session_id FROM session_retirement_member WHERE root_id = ${rootID})
              `)
            }
            const members = yield* db
              .select()
              .from(SessionRetirementMemberTable)
              .where(eq(SessionRetirementMemberTable.root_id, rootID))
              .orderBy(asc(SessionRetirementMemberTable.session_id))
              .all()
            return {
              rootSessionID: rootID,
              sessionIDs: members.map((member) => member.session_id),
              ...(yield* HistoricalFence.partialEvidence(db, rootID)),
            }
          }),
        { behavior: "immediate" },
      )
      .pipe(Effect.catch((error) => (error instanceof RootRetirementError ? Effect.fail(error) : Effect.die(error))))
  }),
})

export type Interface = ReturnType<typeof make>
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRetirement") {}
export const layer = Layer.effect(
  Service,
  Effect.map(Database.Service, (database) => make(database.db)),
)
export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
