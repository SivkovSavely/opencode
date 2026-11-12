export * as ExecutionRecovery from "./recovery.js"

import { and, eq, sql } from "drizzle-orm"
import { Clock, Effect, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { SessionRecovery } from "@opencode/schema/session-recovery"
import type { Database } from "../../database/database.js"
import { SessionTable } from "../sql.js"
import { SessionExecutionStore } from "./store.js"
import { SessionExecutionTable, SessionExecutionImportTable, SessionRecoveryDecisionTable } from "./sql.js"
import { RuntimeDrainingError, SessionRetirement } from "../retirement.js"

export class Error extends Schema.TaggedError<Error>()("ExecutionRecovery.Error", {
  code: Schema.Literals(["forbidden", "not-found", "conflict", "invalid"]),
  message: Schema.String,
}) {}

export const make = Effect.fn("ExecutionRecovery.make")(function* (
  db: Database.Interface["db"],
  ownership: Effect.Success<ReturnType<typeof SessionExecutionStore.make>>,
) {
  const scope = Effect.fnUntraced(function* (input: SessionRecovery.Scope) {
    const session = yield* db
      .select()
      .from(SessionTable)
      .where(eq(SessionTable.id, input.sessionID))
      .get()
      .pipe(Effect.orDie)
    if (!session) return yield* new Error({ code: "not-found", message: "Session not found" })
    if (
      session.project_id !== input.projectID ||
      session.directory !== input.directory ||
      session.workspace_id !== (input.workspaceID ?? null)
    )
      return yield* new Error({ code: "forbidden", message: "Recovery scope does not match Session placement" })
    if (session.time_archived !== null)
      return yield* new Error({ code: "conflict", message: "Archived Session cannot continue" })
    const blocked = yield* db
      .get(
        sql`WITH RECURSIVE ancestors(id) AS (
      SELECT parent_id FROM session_v2 WHERE id = ${input.sessionID}
      UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id
    ) SELECT 1 FROM session_v2 s LEFT JOIN session_execution e ON e.session_id = s.id
      WHERE s.id IN (SELECT id FROM ancestors) AND (s.time_archived IS NOT NULL OR e.state = 'cancelled'
        OR (e.desired_active = 0 AND e.state IN ('active','retry_wait'))) LIMIT 1`,
      )
      .pipe(Effect.orDie)
    if (blocked)
      return yield* new Error({ code: "conflict", message: "Cancelled or retired ancestry blocks continuation" })
    return session
  })
  const status = Effect.fnUntraced(function* (input: SessionRecovery.Scope) {
    yield* scope(input)
    const row = yield* ownership.read(input.sessionID)
    const imported = yield* db
      .select()
      .from(SessionExecutionImportTable)
      .where(eq(SessionExecutionImportTable.session_id, input.sessionID))
      .all()
      .pipe(Effect.orDie)
    return {
      state: row?.state ?? "untracked",
      executionID: row?.id ?? null,
      lineage: row?.lineage ?? null,
      fence: row?.fence ?? 0,
      desiredActive: row?.desired_active ?? false,
      liveness: yield* ownership.liveness(row?.process ?? null),
      crashAttempts: row?.crash_attempts ?? 0,
      preparationAttempts: row?.preparation_attempts ?? 0,
      retryAt: row?.retry_at ?? null,
      preparationRetryAt: row?.preparation_retry_at ?? null,
      warning: SessionRecovery.Warning,
      reconciliation: imported.map((row) => ({ id: row.id, classification: row.classification, reason: row.reason })),
    }
  })
  const authorize = Effect.fnUntraced(function* (input: SessionRecovery.Continue) {
    yield* SessionRetirement.assertOpen(db, input.scope.sessionID)
    if (input.acknowledgeUncertainEffects !== true || !input.reason.trim())
      return yield* new Error({
        code: "invalid",
        message: "Explicit uncertainty acknowledgment and operator reason are required",
      })
    yield* scope(input.scope)
    const previous = yield* ownership.read(input.scope.sessionID)
    if (
      !previous ||
      previous.id !== input.executionID ||
      previous.lineage !== input.lineage ||
      previous.lineage !== ownership.lineage ||
      previous.directory !== input.scope.directory ||
      previous.workspace_id !== (input.scope.workspaceID ?? null) ||
      previous.fence !== input.fence ||
      previous.state !== input.state
    )
      return yield* new Error({ code: "conflict", message: "Recovery state or fence changed; inspect status again" })
    if (!previous.desired_active || !["active", "retry_wait", "recovery_needed", "parked"].includes(previous.state))
      return yield* new Error({ code: "conflict", message: "Cancelled or terminal intent cannot be recovered" })
    if ((yield* ownership.liveness(previous.process)) === "live")
      return yield* new Error({ code: "conflict", message: "A positively live owner cannot be displaced" })
    const time = yield* Clock.currentTimeMillis
    return yield* db
      .transaction(
        () =>
          Effect.gen(function* () {
            yield* SessionRetirement.assertOpen(db, input.scope.sessionID)
            yield* scope(input.scope)
            const imported = yield* db
              .select()
              .from(SessionExecutionImportTable)
              .where(eq(SessionExecutionImportTable.session_id, input.scope.sessionID))
              .get()
            if (imported)
              return yield* new Error({
                code: "conflict",
                message:
                  "Imported execution requires linkage reconciliation; warning consent alone cannot authorize it",
              })
            const row = yield* db
              .update(SessionExecutionTable)
              .set({
                owner: ownership.owner,
                process: ownership.process,
                state: "active",
                fence: previous.fence + 1,
                prepared: false,
                reason: "Explicit warned continuation",
              })
              .where(
                and(
                  eq(SessionExecutionTable.session_id, previous.session_id),
                  eq(SessionExecutionTable.id, previous.id),
                  eq(SessionExecutionTable.lineage, previous.lineage),
                  eq(SessionExecutionTable.owner, previous.owner),
                  eq(SessionExecutionTable.fence, previous.fence),
                  eq(SessionExecutionTable.state, previous.state),
                  eq(SessionExecutionTable.desired_active, true),
                  eq(SessionExecutionTable.directory, input.scope.directory),
                  sql`${SessionExecutionTable.workspace_id} is ${input.scope.workspaceID ?? null}`,
                ),
              )
              .returning()
              .get()
            if (!row) return yield* new Error({ code: "conflict", message: "Recovery lost its compare-and-swap" })
            yield* db.insert(SessionRecoveryDecisionTable).values({
              id: randomUUID(),
              session_id: row.session_id,
              execution_id: row.id,
              previous_fence: previous.fence,
              fence: row.fence,
              previous_state: previous.state,
              previous_process: previous.process,
              reason: input.reason.trim(),
              acknowledged_warning: SessionRecovery.Warning,
              time_created: time,
            })
            return row
          }),
        { behavior: "immediate" },
      )
      .pipe(
        Effect.catch(
          (error): Effect.Effect<never, Error | RuntimeDrainingError> =>
            error instanceof Error || error instanceof RuntimeDrainingError ? Effect.fail(error) : Effect.die(error),
        ),
      )
  })
  return { status, authorize }
})
