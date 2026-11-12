export * as RetirementCoverage from "./retirement-coverage.js"

import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { ManagedProfile } from "../managed-profile.js"
import { SessionRetirementCoverageTable } from "./retirement.sql.js"
import type { SessionSchema } from "./schema.js"

/** Only the native Created publication calls this, inside its projection transaction. */
export const created = Effect.fn("RetirementCoverage.created")(function* (
  db: Database.Interface["db"],
  rootID: SessionSchema.ID,
) {
  const profile = yield* ManagedProfile.Policy
  const fresh = yield* db
    .get(
      sql`
    SELECT 1 FROM session_v2 WHERE id = ${rootID} AND parent_id IS NULL AND time_suspended IS NULL
      AND NOT EXISTS (SELECT 1 FROM event_sequence WHERE aggregate_id = ${rootID})
      AND NOT EXISTS (SELECT 1 FROM session_message WHERE session_id = ${rootID})
      AND NOT EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ${rootID})
      AND NOT EXISTS (SELECT 1 FROM session_queue_entry WHERE session_id = ${rootID})
      AND NOT EXISTS (SELECT 1 FROM session_execution WHERE session_id = ${rootID})
      AND NOT EXISTS (SELECT 1 FROM session_v2 WHERE parent_id = ${rootID})
      AND NOT EXISTS (SELECT 1 FROM session_child WHERE parent_id = ${rootID} OR child_id = ${rootID})
      AND NOT EXISTS (SELECT 1 FROM session_retirement_member WHERE session_id = ${rootID})
  `,
    )
    .pipe(Effect.orDie)
  const eligible = profile.coverageEligible && fresh !== undefined
  yield* db
    .insert(SessionRetirementCoverageTable)
    .values({
      root_id: rootID,
      eligible,
      reason: eligible ? null : "historical state, untrusted profile or external plugin authority",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie, Effect.asVoid)
})

export const invalidate = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  db
    .run(
      sql`
    WITH RECURSIVE ancestors(id) AS (
      SELECT ${sessionID}
      UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id WHERE s.parent_id IS NOT NULL
      UNION SELECT c.parent_id FROM session_child c JOIN ancestors a ON c.child_id = a.id
    )
    UPDATE session_retirement_coverage SET eligible = 0, reason = coalesce(reason, 'untracked execution')
    WHERE root_id IN (SELECT id FROM ancestors)
  `,
    )
    .pipe(Effect.orDie, Effect.asVoid)

export const confirmedEmpty = Effect.fn("RetirementCoverage.confirmedEmpty")(function* (
  db: Database.Interface["db"],
  rootID: SessionSchema.ID,
) {
  const profile = yield* ManagedProfile.Policy
  const coverage = yield* db
    .select()
    .from(SessionRetirementCoverageTable)
    .where(eq(SessionRetirementCoverageTable.root_id, rootID))
    .get()
    .pipe(Effect.orDie)
  const historical = yield* db
    .get(
      sql`SELECT 1 FROM historical_fence_evidence WHERE root_session_id = ${rootID}
      UNION SELECT 1 FROM session_prune WHERE root_id = ${rootID} LIMIT 1`,
    )
    .pipe(Effect.orDie)
  return !historical && profile.coverageEligible && coverage?.eligible === true
})
