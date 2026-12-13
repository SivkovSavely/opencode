export * as SessionExecutionStore from "./store.js"

import { randomUUID } from "node:crypto"
import { hostname } from "node:os"
import { and, eq, inArray, isNull, isNotNull, or, sql } from "drizzle-orm"
import { Clock, Effect, Option, Schema } from "effect"
import type { Database } from "../../database/database.js"
import { SessionQueueProcess } from "../queue-process.js"
import { SessionTable } from "../sql.js"
import type { SessionSchema } from "../schema.js"
import {
  SessionExecutionLineageTable,
  SessionExecutionTable,
  SessionExecutionToolTable,
  SessionExecutionImportTable,
} from "./sql.js"
import type { SessionMessage } from "../message.js"
import type { Tool } from "../../tool.js"
import { ExecutionImport } from "../../database/execution-import.js"
import { SessionRetirement } from "../retirement.js"

const Process = Schema.Struct({ host: Schema.String, identity: SessionQueueProcess.Identity })
export type Record = typeof SessionExecutionTable.$inferSelect
export type Permit = Pick<Record, "session_id" | "id" | "owner" | "fence" | "lineage">
export type ToolEvidence = { readonly metadata: Tool.Metadata; readonly raw?: string }
type State = Record["state"]

export const valid = (db: Database.Interface["db"], permit: Permit) =>
  db
    .select({ fence: SessionExecutionTable.fence })
    .from(SessionExecutionTable)
    .where(matches(permit))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row !== undefined),
    )

const matches = (permit: Permit, { placement = true, settling = false } = {}) =>
  and(
    eq(SessionExecutionTable.session_id, permit.session_id),
    eq(SessionExecutionTable.id, permit.id),
    eq(SessionExecutionTable.owner, permit.owner),
    eq(SessionExecutionTable.lineage, permit.lineage),
    eq(SessionExecutionTable.fence, permit.fence),
    settling ? undefined : eq(SessionExecutionTable.desired_active, true),
    sql`not exists (select 1 from session_retirement_member where session_id = ${SessionExecutionTable.session_id})`,
    inArray(SessionExecutionTable.state, ["active", "retry_wait"]),
    placement
      ? sql`exists (select 1 from ${SessionTable} where ${SessionTable.id} = ${SessionExecutionTable.session_id}
      and ${SessionTable.directory} = ${SessionExecutionTable.directory} and ${SessionTable.workspace_id} is ${SessionExecutionTable.workspace_id})`
      : undefined,
    sql`exists (select 1 from ${SessionExecutionLineageTable} where ${SessionExecutionLineageTable.id} = ${permit.lineage})`,
  )

// Liveness and intent are sampled before the write. Only transfer the exact claim inspected.
export const claimable = (previous: Record, recovery: boolean) =>
  and(
    eq(SessionExecutionTable.session_id, previous.session_id),
    eq(SessionExecutionTable.id, previous.id),
    eq(SessionExecutionTable.lineage, previous.lineage),
    eq(SessionExecutionTable.owner, previous.owner),
    eq(SessionExecutionTable.fence, previous.fence),
    eq(SessionExecutionTable.state, previous.state),
    eq(SessionExecutionTable.desired_active, previous.desired_active),
    eq(SessionExecutionTable.directory, previous.directory),
    sql`${SessionExecutionTable.workspace_id} is ${previous.workspace_id}`,
    sql`${SessionExecutionTable.process} is ${previous.process}`,
    sql`exists (select 1 from session_execution_lineage where key = 1 and id = ${previous.lineage})`,
    sql`not exists (select 1 from session_retirement_member where session_id = ${previous.session_id})`,
    sql`exists (select 1 from session_v2 s where s.id = ${previous.session_id}
      and s.directory = ${previous.directory} and s.workspace_id is ${previous.workspace_id}
      ${recovery ? sql`and (s.parent_id is null or exists (select 1 from session_v2 p where p.id = s.parent_id))` : sql``})`,
  )

/** One runtime instance, not a lease on a model, tool, queue entry, or remote process. */
export const make = Effect.fn("SessionExecutionStore.make")(function* (db: Database.Interface["db"]) {
  yield* ExecutionImport.capture(db, "native-legacy", (statement) => db.all(sql.raw(statement))).pipe(Effect.orDie)
  yield* db
    .insert(SessionExecutionLineageTable)
    .values({ key: 1, id: randomUUID() })
    .onConflictDoNothing()
    .pipe(Effect.orDie)
  const lineage = yield* db.select().from(SessionExecutionLineageTable).get().pipe(Effect.orDie)
  if (!lineage) return yield* Effect.die("Missing execution lineage")
  const owner = randomUUID()
  const identity = yield* SessionQueueProcess.capture
  const process = identity ? JSON.stringify({ host: hostname(), identity }) : null
  const read = (sessionID: SessionSchema.ID) =>
    db
      .select()
      .from(SessionExecutionTable)
      .where(eq(SessionExecutionTable.session_id, sessionID))
      .get()
      .pipe(Effect.orDie)
  const update = (permit: Permit, values: Partial<typeof SessionExecutionTable.$inferInsert>) =>
    db
      .update(SessionExecutionTable)
      .set(values)
      .where(matches(permit))
      .returning({ fence: SessionExecutionTable.fence })
      .get()
      .pipe(
        Effect.orDie,
        Effect.map((row) => row !== undefined),
      )
  const valid = (permit: Permit, settling: boolean) =>
    db
      .select({ fence: SessionExecutionTable.fence })
      .from(SessionExecutionTable)
      .where(matches(permit, { settling }))
      .get()
      .pipe(
        Effect.orDie,
        Effect.map((row) => row !== undefined),
      )
  const liveness = Effect.fnUntraced(function* (serialized: string | null) {
    if (!serialized) return "unknown" as const
    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Process))(serialized)
    if (Option.isNone(parsed) || parsed.value.host !== hostname()) return "unknown" as const
    return yield* SessionQueueProcess.liveness(JSON.stringify(parsed.value.identity))
  })
  const begin = Effect.fn("SessionExecutionStore.begin")(function* (
    sessionID: SessionSchema.ID,
    recovery = false,
    userIntent: boolean | ((required: boolean) => Effect.Effect<boolean>) = false,
  ) {
    const authorize = (required: boolean) =>
      typeof userIntent === "function" ? userIntent(required) : Effect.succeed(userIntent)
    if (yield* SessionRetirement.blockingRoot(db, sessionID)) return undefined
    const previous = yield* read(sessionID)
    if (
      yield* db
        .select()
        .from(SessionExecutionImportTable)
        .where(eq(SessionExecutionImportTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie)
    )
      return undefined
    const session = yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie)
    if (!session) return undefined
    if (!previous) {
      // A timestamp cannot establish who owned an older native claim. Keep its evidence intact.
      if (session.time_suspended !== null || recovery) return undefined
      yield* authorize(false)
      return yield* db
        .insert(SessionExecutionTable)
        .select(
          sql`SELECT id, ${randomUUID()}, ${lineage.id}, ${owner}, ${process}, 1, 1, 'active',
          directory, workspace_id, 0, 0, NULL, NULL, 0, NULL FROM session_v2
          WHERE id = ${sessionID} AND time_suspended IS NULL
            AND EXISTS (SELECT 1 FROM session_execution_lineage WHERE key = 1 AND id = ${lineage.id})
            AND NOT EXISTS (SELECT 1 FROM session_retirement_member WHERE session_id = ${sessionID})`,
        )
        .onConflictDoNothing()
        .returning()
        .get()
        .pipe(Effect.orDie)
    }
    if (previous.lineage !== lineage.id) return undefined
    if (previous.directory !== session.directory || previous.workspace_id !== session.workspace_id) return undefined
    if (recovery && (!previous.desired_active || previous.state === "recovery_needed")) return undefined
    if (previous.state === "recovery_needed") return undefined
    const active = previous.state === "active" || previous.state === "retry_wait"
    const crash = active && (yield* liveness(previous.process)) === "dead"
    if (active && (!recovery || !crash)) return undefined
    const exhausted = crash && previous.crash_attempts >= 3
    const requiresUser =
      (!previous.desired_active && previous.state !== "completed") || (previous.state === "parked" && !recovery)
    // Sample intent after the asynchronous reads. Only a refusal based on intent can hand off to a late Resume.
    const user = yield* authorize(requiresUser)
    if (requiresUser && !user) return undefined
    const row = yield* db
      .update(SessionExecutionTable)
      .set({
        owner,
        process,
        fence: previous.fence + 1,
        id: recovery || previous.desired_active ? previous.id : randomUUID(),
        state: exhausted ? "recovery_needed" : "active",
        desired_active: true,
        crash_attempts: previous.desired_active ? previous.crash_attempts + (crash && !exhausted ? 1 : 0) : 0,
        ...(previous.desired_active ? {} : { preparation_attempts: 0, preparation_retry_at: null, retry_at: null }),
        prepared: false,
        reason: exhausted ? "Crash recovery budget exhausted" : null,
      })
      .where(claimable(previous, recovery))
      .returning()
      .get()
      .pipe(Effect.orDie)
    return row?.state === "active" ? row : undefined
  })
  return {
    lineage: lineage.id,
    owner,
    process,
    parked: db
      .select({ count: sql<number>`count(*)` })
      .from(SessionExecutionTable)
      .where(
        and(
          eq(SessionExecutionTable.lineage, lineage.id),
          eq(SessionExecutionTable.desired_active, true),
          inArray(SessionExecutionTable.state, ["parked", "retry_wait"]),
        ),
      )
      .get()
      .pipe(
        Effect.orDie,
        Effect.map((row) => row?.count ?? 0),
      ),
    read,
    begin,
    prepareChild: (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        if (yield* SessionRetirement.blockingRoot(db, sessionID)) return
        const session = yield* db
          .select()
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        if (!session || session.time_suspended !== null) return
        yield* db
          .insert(SessionExecutionTable)
          .select(
            sql`SELECT id, ${randomUUID()}, ${lineage.id}, ${owner}, ${process}, 0, 1, 'parked',
            directory, workspace_id, 0, 0, NULL, NULL, 0, NULL FROM session_v2
            WHERE id = ${sessionID} AND time_suspended IS NULL
              AND EXISTS (SELECT 1 FROM session_execution_lineage WHERE key = 1 AND id = ${lineage.id})
              AND NOT EXISTS (SELECT 1 FROM session_retirement_member WHERE session_id = ${sessionID})`,
          )
          .onConflictDoNothing()
          .pipe(Effect.orDie)
      }),
    liveness,
    relocate: (permit: Permit) =>
      db
        .transaction(
          () =>
            Effect.gen(function* () {
              const session = yield* db.select().from(SessionTable).where(eq(SessionTable.id, permit.session_id)).get()
              if (!session) return false
              return (
                (yield* db
                  .update(SessionExecutionTable)
                  .set({ directory: session.directory, workspace_id: session.workspace_id })
                  .where(matches(permit, { placement: false }))
                  .returning()
                  .get()) !== undefined
              )
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
    // Include a death between the owner CAS and the native lifecycle publication.
    roots: (includeChildren = false) =>
      db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .leftJoin(SessionExecutionTable, eq(SessionExecutionTable.session_id, SessionTable.id))
        .where(
          and(
            includeChildren ? undefined : isNull(SessionTable.parent_id),
            sql`not exists (select 1 from session_retirement_member where session_id = ${SessionTable.id})`,
            or(
              isNotNull(SessionTable.time_suspended),
              eq(SessionExecutionTable.desired_active, true),
              includeChildren
                ? sql`exists (select 1 from session_child c where c.child_id = ${SessionTable.id}
                  and c.current = 1 and c.cancelled = 0 and c.prepared is not null
                  and ((c.mode = 'background' and c.notification_state != 'delivered')
                    or exists (select 1 from session_execution p where p.session_id = c.parent_id and p.desired_active = 1)))`
                : undefined,
            ),
          ),
        )
        .all()
        .pipe(
          Effect.orDie,
          Effect.map((rows) => rows.map((row) => row.id)),
        ),
    defer: (sessionID: SessionSchema.ID, reason: string) =>
      db
        .update(SessionExecutionTable)
        .set({ state: "recovery_needed", reason })
        .where(
          and(
            eq(SessionExecutionTable.session_id, sessionID),
            eq(SessionExecutionTable.lineage, lineage.id),
            eq(SessionExecutionTable.state, "parked"),
            eq(SessionExecutionTable.desired_active, true),
          ),
        )
        .pipe(Effect.orDie, Effect.asVoid),
    retain: (
      permit: Permit,
      assistantID: SessionMessage.ID,
      attemptID: string,
      callID: string,
      evidence: ToolEvidence | undefined,
    ) =>
      db
        .transaction(
          () =>
            Effect.gen(function* () {
              // Stop closes admissions before the existing attempt joins its cleanup.
              const current = yield* db
                .select()
                .from(SessionExecutionTable)
                .where(matches(permit, { settling: evidence === undefined }))
                .get()
              if (!current) return
              if (evidence === undefined) {
                yield* db
                  .delete(SessionExecutionToolTable)
                  .where(
                    and(
                      eq(SessionExecutionToolTable.session_id, permit.session_id),
                      eq(SessionExecutionToolTable.assistant_id, assistantID),
                      eq(SessionExecutionToolTable.call_id, callID),
                      eq(SessionExecutionToolTable.execution_id, permit.id),
                      eq(SessionExecutionToolTable.attempt_id, attemptID),
                      eq(SessionExecutionToolTable.fence, permit.fence),
                    ),
                  )
                return
              }
              const values = {
                session_id: permit.session_id,
                assistant_id: assistantID,
                call_id: callID,
                execution_id: permit.id,
                attempt_id: attemptID,
                fence: permit.fence,
                metadata: evidence.metadata,
                raw_input: evidence.raw ?? null,
              }
              yield* db
                .insert(SessionExecutionToolTable)
                .values(values)
                .onConflictDoUpdate({
                  target: [
                    SessionExecutionToolTable.session_id,
                    SessionExecutionToolTable.assistant_id,
                    SessionExecutionToolTable.call_id,
                  ],
                  set: values,
                })
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie),
    list: () =>
      db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.desired_active, true))
        .all()
        .pipe(Effect.orDie),
    valid: (permit: Permit) => valid(permit, false),
    controllable: (permit: Permit) =>
      db
        .select({ fence: SessionExecutionTable.fence })
        .from(SessionExecutionTable)
        .innerJoin(SessionTable, eq(SessionTable.id, SessionExecutionTable.session_id))
        .where(and(matches(permit), isNull(SessionTable.parent_id), isNull(SessionTable.time_archived)))
        .get()
        .pipe(Effect.orDie, Effect.map((row) => row !== undefined)),
    settlementValid: (permit: Permit) => valid(permit, true),
    unclaimed: (sessionID: SessionSchema.ID) =>
      db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(
          and(
            eq(SessionTable.id, sessionID),
            isNull(SessionTable.time_suspended),
            sql`not exists (select 1 from ${SessionExecutionTable} where ${SessionExecutionTable.session_id} = ${SessionTable.id})`,
            sql`not exists (select 1 from ${SessionExecutionImportTable} where ${SessionExecutionImportTable.session_id} = ${SessionTable.id})`,
          ),
        )
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((row) => row !== undefined),
        ),
    settle: (permit: Permit, state: State) =>
      state === "cancelled"
        ? db
            .update(SessionExecutionTable)
            .set({ state, desired_active: false, retry_at: null, preparation_retry_at: null })
            .where(
              and(
                eq(SessionExecutionTable.session_id, permit.session_id),
                eq(SessionExecutionTable.id, permit.id),
                eq(SessionExecutionTable.lineage, permit.lineage),
                eq(SessionExecutionTable.owner, permit.owner),
                eq(SessionExecutionTable.fence, permit.fence),
              ),
            )
            .returning()
            .get()
            .pipe(
              Effect.orDie,
              Effect.map((row) => row !== undefined),
            )
        : update(permit, {
            state,
            desired_active: state === "parked" || state === "recovery_needed",
            ...(state === "completed"
              ? { retry_at: null, preparation_retry_at: null, crash_attempts: 0, preparation_attempts: 0 }
              : {}),
          }),
    progress: (permit: Permit) =>
      update(permit, { crash_attempts: 0, preparation_attempts: 0, preparation_retry_at: null }),
    prepared: (permit: Permit) =>
      update(permit, { prepared: true, preparation_attempts: 0, preparation_retry_at: null }),
    preparationFailed: Effect.fnUntraced(function* (permit: Permit) {
      const row = yield* read(permit.session_id)
      if (!row || row.prepared) return undefined
      const attempts = row.preparation_attempts + 1
      const at = attempts >= 3 ? null : (yield* Clock.currentTimeMillis) + attempts * 250
      if (
        !(yield* update(permit, {
          preparation_attempts: attempts,
          preparation_retry_at: at,
          ...(attempts >= 3 ? { state: "recovery_needed", reason: "Safe preparation budget exhausted" } : {}),
        }))
      )
        return undefined
      return attempts
    }),
    retry: (permit: Permit, at: number | null) =>
      update(permit, { retry_at: at, state: at === null ? "active" : "retry_wait" }),
    cancelBeforeStart: Effect.fn("SessionExecutionStore.cancelBeforeStart")(function* (previous: Record) {
      if (previous.lineage !== lineage.id || !previous.desired_active) return false
      if (
        previous.state !== "parked" &&
        (!(previous.state === "active" || previous.state === "retry_wait") ||
          (yield* liveness(previous.process)) !== "dead")
      )
        return false
      return yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              const cancelled = yield* db
                .update(SessionExecutionTable)
                .set({ state: "cancelled", desired_active: false, retry_at: null, preparation_retry_at: null })
                .where(
                  and(
                    eq(SessionExecutionTable.session_id, previous.session_id),
                    eq(SessionExecutionTable.id, previous.id),
                    eq(SessionExecutionTable.lineage, previous.lineage),
                    eq(SessionExecutionTable.owner, previous.owner),
                    eq(SessionExecutionTable.fence, previous.fence),
                    eq(SessionExecutionTable.state, previous.state),
                    eq(SessionExecutionTable.desired_active, true),
                    eq(SessionExecutionTable.directory, previous.directory),
                    sql`${SessionExecutionTable.workspace_id} is ${previous.workspace_id}`,
                    sql`${SessionExecutionTable.process} is ${previous.process}`,
                    sql`exists (select 1 from ${SessionTable} where ${SessionTable.id} = ${previous.session_id}
                      and ${SessionTable.directory} = ${previous.directory} and ${SessionTable.workspace_id} is ${previous.workspace_id})`,
                    sql`exists (select 1 from ${SessionExecutionLineageTable} where ${SessionExecutionLineageTable.id} = ${previous.lineage})`,
                  ),
                )
                .returning()
                .get()
              if (!cancelled) return false
              yield* db
                .update(SessionTable)
                .set({ time_suspended: null })
                .where(eq(SessionTable.id, previous.session_id))
              return true
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    }),
    relinquish: (permit: Permit) =>
      db
        .update(SessionExecutionTable)
        .set({ state: "parked" })
        .where(matches(permit, { placement: false }))
        .pipe(Effect.orDie, Effect.asVoid),
    cancel: (permit: Permit) =>
      db
        .update(SessionExecutionTable)
        .set({
          desired_active: false,
          // Cancellation is not a handoff: the live fence remains occupied until cleanup joins.
          state: sql`case when ${SessionExecutionTable.state} in ('active', 'retry_wait') then ${SessionExecutionTable.state} else 'cancelled' end`,
          retry_at: null,
          preparation_retry_at: null,
        })
        .where(and(matches(permit), eq(SessionExecutionTable.owner, owner)))
        .returning()
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((row) => row !== undefined),
        ),
  }
})
