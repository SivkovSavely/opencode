import { randomUUID } from "node:crypto"
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { SessionHandoffEnrollment } from "@opencode-ai/core/session/handoff-enrollment"
import { SessionHandoffRecoveryQueue } from "@opencode-ai/core/session/handoff-recovery-queue"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { MessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionQueueStateTable, SessionQueueTable } from "@opencode-ai/core/session/queue.sql"
import { SessionQueueV1 } from "@opencode-ai/schema/v1/session-queue"
import { SessionV1 } from "@opencode-ai/schema/v1/session"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { EventV2Bridge } from "@/event-v2-bridge"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { MessageID, type SessionID } from "./schema"
import { SessionQueueMigration } from "./queue-migration"

export const Event = SessionQueueV1.Event

export class QueueError extends Schema.TaggedErrorClass<QueueError>()("SessionQueueError", {
  reason: Schema.Literals(["not_found", "scope", "archived", "conflict", "invalid"]),
  message: Schema.String,
}) {}

type Result<A> = Effect.Effect<A, QueueError>

export interface Interface {
  readonly list: (sessionID: SessionID) => Result<SessionQueueV1.Snapshot>
  readonly workerHeld: (sessionID: SessionID) => Result<boolean>
  readonly workerControl: (sessionID: SessionID) => Result<{
    held: boolean
    version: number
    action: string | null
    promptID: MessageID | null
    failedPromptID: MessageID | null
  }>
  readonly workerSnapshot: (sessionID: SessionID) => Result<{
    snapshot: SessionQueueV1.Snapshot
    held: boolean
    version: number
    promptID: MessageID | null
  }>
  readonly workerUnsettled: (sessionID: SessionID, ignoreFence?: number, ignoreManagedOwner?: string) => Result<boolean>
  readonly workerHold: (
    sessionID: SessionID,
    held: boolean,
    version: number,
  ) => Result<{ snapshot: SessionQueueV1.Snapshot; changed: boolean }>
  readonly workerResume: (
    sessionID: SessionID,
    version: number,
  ) => Effect.Effect<{ snapshot: SessionQueueV1.Snapshot; changed: boolean; attempt: boolean }, QueueError>
  readonly workerResumeReady: (sessionID: SessionID, version: number) => Result<boolean>
  readonly workerResumeFailed: (sessionID: SessionID, version: number) => Result<void>
  readonly workerPromptSet: (sessionID: SessionID, promptID: MessageID) => Result<void>
  readonly workerFailed: (sessionID: SessionID, promptID: MessageID) => Result<void>
  readonly markSideEffectStarted: (sessionID: SessionID, id: string) => Result<boolean>
  readonly discardWorkerSteers: (sessionID: SessionID, executionID: string) => Result<void>
  readonly discardOrphanWorkerSteers: (sessionID: SessionID) => Result<void>
  readonly discardOtherWorkerSteers: (sessionID: SessionID, executionID: string) => Result<void>
  readonly dispatchWorkerSteers: (sessionID: SessionID, ids: string[], executionID: string) => Result<boolean>
  readonly releaseUnstartedSteers: (sessionID: SessionID, ids: string[]) => Result<void>
  readonly releaseUnstartedQueue: (sessionID: SessionID, ids: string[]) => Result<void>
  readonly markUncertain: (sessionID: SessionID, id: string) => Result<void>
  readonly enqueue: (sessionID: SessionID, input: SessionQueueV1.Submit) => Result<SessionQueueV1.Snapshot>
  readonly enqueueWatch: (sessionID: SessionID, input: SessionQueueV1.Submit, deliveryID: string) => Result<SessionQueueV1.Snapshot>
  readonly prepareScheduled: (sessionID: SessionID) => Effect.Effect<void>
  readonly enqueueScheduled: (
    sessionID: SessionID,
    input: SessionQueueV1.Submit,
    origin: SessionV1.ScheduledOrigin,
    options?: { prepared?: boolean },
  ) => Result<SessionQueueV1.Snapshot>
  readonly update: (sessionID: SessionID, input: SessionQueueV1.Update) => Result<SessionQueueV1.Snapshot>
  readonly registerSteer: (
    sessionID: SessionID,
    id: string,
    payload: SessionQueueV1.Payload,
    messageID: MessageID,
    executionID?: string,
  ) => Result<SessionQueueV1.Entry>
  readonly attachSteer: (sessionID: SessionID, id: string, messageID: MessageID) => Result<SessionQueueV1.Entry>
  readonly claimSteers: (
    sessionID: SessionID,
    messageIDs: readonly MessageID[],
    executionID?: string | null,
  ) => Result<Array<SessionQueueV1.Entry & { workerExecutionID?: string }>>
  readonly watchSteers: (sessionID: SessionID, messageID: MessageID) => Result<string[]>
  readonly claimNext: (
    sessionID: SessionID,
    explicit?: boolean,
    ids?: ReadonlySet<string>,
  ) => Result<SessionQueueV1.Entry | undefined>
  readonly delivered: (sessionID: SessionID, id: string, messageID?: MessageID) => Result<SessionQueueV1.Entry>
  readonly releaseClaim: (sessionID: SessionID, id: string) => Result<void>
  readonly block: (sessionID: SessionID) => Result<SessionQueueV1.Snapshot>
  readonly blockForRecovery: (sessionID: SessionID) => Result<SessionQueueV1.Snapshot>
  readonly abandon: (sessionID: SessionID) => Result<SessionQueueV1.Snapshot>
  readonly unblock: (sessionID: SessionID) => Result<SessionQueueV1.Snapshot>
  readonly get: (sessionID: SessionID, id: string) => Result<SessionQueueV1.Entry>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionQueue") {}

// A service/layer rebuild is not a process restart. Never automatically retry an
// entry reserved by another process, even when explicitly bypassing pause/block.
const ClaimOwner = Schema.fromJsonString(
  Schema.Struct({ id: Schema.String, process: Schema.optional(RuntimeLifecycle.ProcessIdentity) }),
)
const owner = JSON.stringify({ id: randomUUID(), process: RuntimeLifecycle.processIdentity() })
type Row = typeof SessionQueueTable.$inferSelect
type State = typeof SessionQueueStateTable.$inferSelect

const entry = (row: Row): SessionQueueV1.Entry => ({
  id: row.id,
  sessionID: row.session_id,
  delivery: row.delivery,
  state: row.state,
  position: row.position,
  payload: Schema.decodeUnknownSync(SessionQueueV1.Payload)(row.payload),
  ...(row.origin ? { origin: row.origin } : {}),
  ...(row.message_id ? { messageID: row.message_id } : {}),
  created: row.time_created,
})

// Compare persisted JSON identities independently of object key order and omitted
// optional fields, including legacy part inputs that encode undefined properties.
function identity(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  })
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const events = yield* EventV2Bridge.Service

    const rows = (sessionID: SessionID) =>
      db
        .select()
        .from(SessionQueueTable)
        .where(
          and(
            eq(SessionQueueTable.session_id, sessionID),
            inArray(SessionQueueTable.state, ["pending", "claimed", "uncertain"]),
          ),
        )
        .orderBy(asc(SessionQueueTable.position), asc(SessionQueueTable.id))
        .all()
        .pipe(Effect.orDie)

    const requireRow = Effect.fnUntraced(function* (sessionID: SessionID, id: string) {
      const row = yield* db
        .select()
        .from(SessionQueueTable)
        .where(and(eq(SessionQueueTable.id, id), eq(SessionQueueTable.session_id, sessionID)))
        .get()
        .pipe(Effect.orDie)
      if (!row) return yield* new QueueError({ reason: "not_found", message: `Queue entry not found: ${id}` })
      return row
    })

    const requireMessage = Effect.fnUntraced(function* (sessionID: SessionID, messageID: MessageID, id: string) {
      const message = yield* db
        .select()
        .from(MessageTable)
        .where(and(eq(MessageTable.id, messageID), eq(MessageTable.session_id, sessionID)))
        .get()
        .pipe(Effect.orDie)
      if (!message || message.data.role !== "user")
        return yield* new QueueError({
          reason: "invalid",
          message: "Steer requires a persisted user message in this session",
        })
      const existing = yield* db
        .select()
        .from(SessionQueueTable)
        .where(and(eq(SessionQueueTable.message_id, messageID), ne(SessionQueueTable.id, id)))
        .get()
        .pipe(Effect.orDie)
      if (existing)
        return yield* new QueueError({ reason: "conflict", message: "Message already belongs to another queue entry" })
    })

    const transaction = <A>(
      sessionID: SessionID,
      action: (state: State) => Result<{ value: A; changed: boolean }>,
      prepared = false,
    ) =>
      Effect.gen(function* () {
        const imported = prepared
          ? undefined
          : yield* SessionQueueMigration.ensure(sessionID).pipe(Effect.provideService(Database.Service, { db }))
        const result = yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                const ctx = yield* InstanceRef
                const workspaceID = yield* WorkspaceRef
                const session = yield* db
                  .select({
                    project_id: SessionTable.project_id,
                    directory: SessionTable.directory,
                    workspace_id: SessionTable.workspace_id,
                    time_archived: SessionTable.time_archived,
                  })
                  .from(SessionTable)
                  .where(eq(SessionTable.id, sessionID))
                  .get()
                  .pipe(Effect.orDie)
                if (!session)
                  return yield* new QueueError({ reason: "not_found", message: `Session not found: ${sessionID}` })
                if (
                  !ctx ||
                  session.project_id !== ctx.project.id ||
                  session.directory !== ctx.directory ||
                  (session.workspace_id ?? undefined) !== workspaceID
                )
                  return yield* new QueueError({
                    reason: "scope",
                    message: "Session is outside the active project/directory/workspace",
                  })
                if (session.time_archived !== null)
                  return yield* new QueueError({ reason: "archived", message: "Session is archived" })

                yield* db
                  .insert(SessionQueueStateTable)
                  .values({ session_id: sessionID })
                  .onConflictDoNothing()
                  .run()
                  .pipe(Effect.orDie)
                const foreign = yield* db
                  .select()
                  .from(SessionQueueTable)
                  .where(
                    and(
                      eq(SessionQueueTable.session_id, sessionID),
                      eq(SessionQueueTable.state, "claimed"),
                      or(ne(SessionQueueTable.owner, owner), isNull(SessionQueueTable.owner)),
                    ),
                  )
                  .all()
                  .pipe(Effect.orDie)
                const recovered = foreign.filter((row) => {
                  const identity = Schema.decodeUnknownOption(ClaimOwner)(row.owner)
                  return (
                    Option.isSome(identity) &&
                    identity.value.process &&
                    RuntimeLifecycle.processLiveness(identity.value.process) === "dead"
                  )
                })
                if (recovered.length) {
                  yield* db
                    .update(SessionQueueTable)
                    .set({ state: "uncertain" })
                    .where(
                      inArray(
                        SessionQueueTable.id,
                        recovered.map((row) => row.id),
                      ),
                    )
                    .run()
                    .pipe(Effect.orDie)
                  yield* db
                    .update(SessionQueueStateTable)
                    .set({ blocked: true, restartable: false, revision: sql`${SessionQueueStateTable.revision} + 1` })
                    .where(eq(SessionQueueStateTable.session_id, sessionID))
                    .run()
                    .pipe(Effect.orDie)
                }
                const state = yield* db
                  .select()
                  .from(SessionQueueStateTable)
                  .where(eq(SessionQueueStateTable.session_id, sessionID))
                  .get()
                  .pipe(Effect.orDie)
                if (!state) return yield* Effect.die("Missing queue state")
                const output = yield* action(state)
                const changed = imported === true || recovered.length > 0 || output.changed
                if (output.changed)
                  yield* db
                    .update(SessionQueueStateTable)
                    .set({ revision: sql`${SessionQueueStateTable.revision} + 1` })
                    .where(
                      and(
                        eq(SessionQueueStateTable.session_id, sessionID),
                        eq(SessionQueueStateTable.revision, state.revision),
                      ),
                    )
                    .run()
                    .pipe(Effect.orDie)
                const current = yield* db
                  .select()
                  .from(SessionQueueStateTable)
                  .where(eq(SessionQueueStateTable.session_id, sessionID))
                  .get()
                  .pipe(Effect.orDie)
                if (!current) return yield* Effect.die("Missing queue state")
                const snapshot: SessionQueueV1.Snapshot = {
                  sessionID,
                  revision: current.revision,
                  paused: current.paused,
                  blocked: current.blocked,
                  items: (yield* rows(sessionID)).map(entry),
                }
                return { value: output.value, snapshot, changed }
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.catchTag("SqlError", Effect.die))
        // With an ambient transaction this is after savepoint release, NOT outer
        // commit. Runtime callers must treat the event as an invalidation hint.
        if (result.changed) yield* events.publish(Event.Changed, { sessionID, revision: result.snapshot.revision })
        return result
      })

    const list = Effect.fn("SessionQueue.list")(function* (sessionID: SessionID) {
      return (yield* transaction(sessionID, () => Effect.succeed({ value: undefined, changed: false }))).snapshot
    })

    const workerControl = Effect.fn("SessionQueue.workerControl")(function* (sessionID: SessionID) {
      const state = yield* db
        .select({
          worker_held: SessionQueueStateTable.worker_held,
          worker_version: SessionQueueStateTable.worker_version,
          worker_action: SessionQueueStateTable.worker_action,
          worker_prompt_id: SessionQueueStateTable.worker_prompt_id,
          worker_failed_prompt_id: SessionQueueStateTable.worker_failed_prompt_id,
        })
        .from(SessionQueueStateTable)
        .where(eq(SessionQueueStateTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie)
      return {
        held: state?.worker_held ?? false,
        version: state?.worker_version ?? 0,
        action: state?.worker_action ?? null,
        promptID: state?.worker_prompt_id ?? null,
        failedPromptID: state?.worker_failed_prompt_id ?? null,
      }
    })
    const workerHeld = Effect.fn("SessionQueue.workerHeld")(function* (sessionID: SessionID) {
      return (yield* workerControl(sessionID)).held
    })
    const workerSnapshot = Effect.fn("SessionQueue.workerSnapshot")(function* (sessionID: SessionID) {
      const result = yield* transaction(sessionID, (state) =>
        Effect.succeed({
          value: { held: state.worker_held, version: state.worker_version, promptID: state.worker_prompt_id ?? null },
          changed: false,
        }),
      )
      return { snapshot: result.snapshot, ...result.value }
    })
    const workerUnsettled = Effect.fn("SessionQueue.workerUnsettled")(function* (
      sessionID: SessionID,
      ignoreFence?: number,
      ignoreManagedOwner?: string,
    ) {
      return (
        yield* transaction(sessionID, () =>
          Effect.gen(function* () {
            const work = yield* db.get(sql`
              WITH RECURSIVE tree(id) AS (
                SELECT ${sessionID}
                UNION
                SELECT child.id FROM session child JOIN tree ON child.parent_id = tree.id
                UNION
                SELECT runtime_execution.session_id
                FROM runtime_execution JOIN tree ON runtime_execution.parent_session_id = tree.id
              )
              SELECT 1 FROM runtime_execution
              WHERE session_id IN (SELECT id FROM tree)
                AND (state NOT IN ('completed','cancelled')
                  OR (parent_mode = 'background' AND parent_notification_state IN ('pending','delivering')))
                AND NOT (session_id = ${sessionID} AND fence = ${ignoreFence ?? -1})
              UNION ALL
              SELECT 1 FROM part
              WHERE session_id IN (SELECT id FROM tree)
                AND json_extract(data, '$.type') = 'tool'
                AND json_extract(data, '$.state.status') IN ('pending','running')
              UNION ALL
              SELECT 1 FROM managed_command
              WHERE (session_id IN (SELECT id FROM tree) OR root_session_id = ${sessionID})
                AND state IN ('pending','running','unknown')
                AND NOT (
                  ${ignoreManagedOwner !== undefined ? 1 : 0} = 1
                  AND session_id = ${sessionID} AND owner_instance = ${ignoreManagedOwner ?? ""}
                  AND execution_generation = 'managed-execution' AND state IN ('pending','running')
                )
              UNION ALL
              SELECT 1 FROM session_queue
              WHERE session_id IN (SELECT id FROM tree)
                AND state IN ('pending','claimed','uncertain')
              LIMIT 1
            `).pipe(Effect.orDie)
            return { value: work !== undefined, changed: false }
          }),
        )
      ).value
    })
    const workerPromptSet = Effect.fn("SessionQueue.workerPromptSet")(function* (
      sessionID: SessionID,
      promptID: MessageID,
    ) {
      yield* transaction(sessionID, () =>
        Effect.gen(function* () {
          yield* db
            .update(SessionQueueStateTable)
            .set({ worker_prompt_id: promptID, worker_failed_prompt_id: null })
            .where(eq(SessionQueueStateTable.session_id, sessionID))
            .run()
            .pipe(Effect.orDie)
          return { value: undefined, changed: false }
        }),
      )
    })
    const workerFailed = Effect.fn("SessionQueue.workerFailed")(function* (
      sessionID: SessionID,
      promptID: MessageID,
    ) {
      yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          if (state.worker_prompt_id !== promptID || state.worker_held)
            return { value: undefined, changed: false }
          yield* db
            .update(SessionQueueStateTable)
            .set({ worker_failed_prompt_id: promptID })
            .where(eq(SessionQueueStateTable.session_id, sessionID))
            .run()
            .pipe(Effect.orDie)
          return { value: undefined, changed: true }
        }),
      )
    })

    const workerHold = Effect.fn("SessionQueue.workerHold")(function* (
      sessionID: SessionID,
      held: boolean,
      version: number,
    ) {
      const result = yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          const action = held ? "stop" : "resume"
          if (version < state.worker_version)
            return yield* new QueueError({ reason: "conflict", message: "Stale worker control version" })
          if (version === state.worker_version) {
            if (state.worker_action === action) return { value: undefined, changed: false }
            return yield* new QueueError({ reason: "conflict", message: "Conflicting worker control version" })
          }
          yield* db
            .update(SessionQueueStateTable)
            .set({ worker_held: held, worker_version: version, worker_action: action })
            .where(eq(SessionQueueStateTable.session_id, sessionID))
            .run()
            .pipe(Effect.orDie)
          if (held) {
            const steers = yield* db
              .all<{ id: string; message_id: string }>(
                sql`
              SELECT id, message_id FROM session_queue
              WHERE session_id = ${sessionID} AND delivery = 'steer' AND worker_execution_id IS NOT NULL
                AND state IN ('pending','claimed','uncertain') AND message_id IS NOT NULL`,
              )
              .pipe(Effect.orDie)
            for (const steer of steers) {
              yield* db
                .run(sql`DELETE FROM message WHERE session_id = ${sessionID} AND id = ${steer.message_id}`)
                .pipe(Effect.orDie)
              yield* db
                .run(
                  sql`
                UPDATE session_queue SET state = 'deleted', message_id = NULL
                WHERE session_id = ${sessionID} AND id = ${steer.id}`,
                )
                .pipe(Effect.orDie)
              yield* events.publish(SessionV1.Event.MessageRemoved, {
                sessionID,
                messageID: MessageID.make(steer.message_id),
              })
            }
          }
          return { value: undefined, changed: true }
        }),
      )
      return { snapshot: result.snapshot, changed: result.changed }
    })

    const workerResume = Effect.fn("SessionQueue.workerResume")(function* (sessionID: SessionID, version: number) {
      const result = yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          if (version < state.worker_version)
            return yield* new QueueError({ reason: "conflict", message: "Stale worker control version" })
          if (version === state.worker_version) {
            if (state.worker_action === "resume" && !state.worker_held) return { value: false, changed: false }
            if (state.worker_action === "resume_pending" && state.worker_held) return { value: true, changed: false }
            return yield* new QueueError({ reason: "conflict", message: "Conflicting worker control version" })
          }
          if (!state.worker_held)
            return yield* new QueueError({ reason: "conflict", message: "Worker is not held" })
          yield* db
            .update(SessionQueueStateTable)
            .set({ worker_version: version, worker_action: "resume_pending" })
            .where(eq(SessionQueueStateTable.session_id, sessionID))
            .run()
            .pipe(Effect.orDie)
          return { value: true, changed: true }
        }),
      )
      return { snapshot: result.snapshot, changed: result.changed, attempt: result.value }
    })

    const workerResumeReady = Effect.fn("SessionQueue.workerResumeReady")(function* (
      sessionID: SessionID,
      version: number,
    ) {
      return (
        yield* transaction(sessionID, (state) =>
          Effect.gen(function* () {
            if (state.worker_version !== version || state.worker_action !== "resume_pending")
              return { value: false, changed: false }
            yield* db
              .update(SessionQueueStateTable)
              .set({ worker_held: false, worker_action: "resume" })
              .where(eq(SessionQueueStateTable.session_id, sessionID))
              .run()
              .pipe(Effect.orDie)
            return { value: true, changed: true }
          }),
        )
      ).value
    })

    const workerResumeFailed = Effect.fn("SessionQueue.workerResumeFailed")(function* (
      sessionID: SessionID,
      version: number,
    ) {
      yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          if (state.worker_version !== version || state.worker_action !== "resume" || state.worker_held)
            return { value: undefined, changed: false }
          yield* db
            .update(SessionQueueStateTable)
            .set({ worker_held: true, worker_action: "resume_pending" })
            .where(eq(SessionQueueStateTable.session_id, sessionID))
            .run()
            .pipe(Effect.orDie)
          return { value: undefined, changed: true }
        }),
      )
    })

    const discardWorkerSteers = Effect.fn("SessionQueue.discardWorkerSteers")(function* (
      sessionID: SessionID,
      executionID: string,
    ) {
      yield* transaction(sessionID, () =>
        Effect.gen(function* () {
          const steers = yield* db
            .all<{ id: string; message_id: string }>(
              sql`
            SELECT id, message_id FROM session_queue
            WHERE session_id = ${sessionID} AND delivery = 'steer' AND worker_execution_id IS NOT NULL
                AND worker_execution_id = ${executionID} AND state IN ('pending','claimed','uncertain')
              AND message_id IS NOT NULL`,
            )
            .pipe(Effect.orDie)
          for (const steer of steers) {
            yield* db
              .run(sql`DELETE FROM message WHERE session_id = ${sessionID} AND id = ${steer.message_id}`)
              .pipe(Effect.orDie)
            yield* db
              .run(sql`UPDATE session_queue SET state = 'deleted', message_id = NULL WHERE id = ${steer.id}`)
              .pipe(Effect.orDie)
            yield* events.publish(SessionV1.Event.MessageRemoved, {
              sessionID,
              messageID: MessageID.make(steer.message_id),
            })
          }
          return { value: undefined, changed: steers.length > 0 }
        }),
      )
    })

    const discardOrphanWorkerSteers = Effect.fn("SessionQueue.discardOrphanWorkerSteers")(function* (
      sessionID: SessionID,
    ) {
      yield* transaction(sessionID, () =>
        Effect.gen(function* () {
          const execution = yield* db.get<{ state: string }>(sql`
            SELECT state FROM runtime_execution WHERE session_id = ${sessionID}`).pipe(Effect.orDie)
          if (execution && !["completed", "cancelled", "recovery_needed", "parked"].includes(execution.state))
            return { value: undefined, changed: false }
          const steers = yield* db
            .all<{ id: string; message_id: string }>(sql`
              SELECT id, message_id FROM session_queue
              WHERE session_id = ${sessionID} AND delivery = 'steer' AND worker_execution_id IS NOT NULL
                AND state IN ('pending', 'claimed', 'uncertain') AND message_id IS NOT NULL
            `)
            .pipe(Effect.orDie)
          for (const steer of steers) {
            yield* db
              .run(sql`DELETE FROM message WHERE session_id = ${sessionID} AND id = ${steer.message_id}`)
              .pipe(Effect.orDie)
            yield* db
              .run(sql`UPDATE session_queue SET state = 'deleted', message_id = NULL WHERE id = ${steer.id}`)
              .pipe(Effect.orDie)
            yield* events.publish(SessionV1.Event.MessageRemoved, {
              sessionID,
              messageID: MessageID.make(steer.message_id),
            })
          }
          return { value: undefined, changed: steers.length > 0 }
        }),
      )
    })

    const discardOtherWorkerSteers = Effect.fn("SessionQueue.discardOtherWorkerSteers")(function* (
      sessionID: SessionID,
      executionID: string,
    ) {
      yield* transaction(sessionID, () =>
        Effect.gen(function* () {
          const steers = yield* db
            .all<{ id: string; message_id: string }>(
              sql`
            SELECT id, message_id FROM session_queue
            WHERE session_id = ${sessionID} AND delivery = 'steer' AND worker_execution_id IS NOT NULL
              AND worker_execution_id <> ${executionID} AND state IN ('pending','claimed','uncertain')
              AND message_id IS NOT NULL`,
            )
            .pipe(Effect.orDie)
          for (const steer of steers) {
            yield* db
              .run(sql`DELETE FROM message WHERE session_id = ${sessionID} AND id = ${steer.message_id}`)
              .pipe(Effect.orDie)
            yield* db
              .run(sql`UPDATE session_queue SET state = 'deleted', message_id = NULL WHERE id = ${steer.id}`)
              .pipe(Effect.orDie)
            yield* events.publish(SessionV1.Event.MessageRemoved, {
              sessionID,
              messageID: MessageID.make(steer.message_id),
            })
          }
          return { value: undefined, changed: steers.length > 0 }
        }),
      )
    })

    const dispatchWorkerSteers = Effect.fn("SessionQueue.dispatchWorkerSteers")(function* (
      sessionID: SessionID,
      ids: string[],
      executionID: string,
    ) {
      if (ids.length === 0) return true
      return (
        yield* transaction(sessionID, (state) =>
          Effect.gen(function* () {
            if (state.worker_held) return { value: false, changed: false }
            const claimed = yield* db
              .select({ id: SessionQueueTable.id })
              .from(SessionQueueTable)
              .where(
                and(
                  eq(SessionQueueTable.session_id, sessionID),
                  eq(SessionQueueTable.delivery, "steer"),
                  eq(SessionQueueTable.worker_execution_id, executionID),
                  eq(SessionQueueTable.state, "claimed"),
                  inArray(SessionQueueTable.id, ids),
                ),
              )
              .all()
              .pipe(Effect.orDie)
            if (claimed.length !== ids.length) return { value: false, changed: false }
            yield* db
              .update(SessionQueueTable)
              .set({ state: "delivered" })
              .where(inArray(SessionQueueTable.id, ids))
              .run()
              .pipe(Effect.orDie)
            return { value: true, changed: true }
          }),
        )
      ).value
    })

    const markSideEffectStarted = Effect.fn("SessionQueue.markSideEffectStarted")(function* (
      sessionID: SessionID,
      id: string,
    ) {
      return (
        yield* transaction(sessionID, (state) =>
          Effect.gen(function* () {
            if (state.worker_held) return { value: false, changed: false }
            const row = yield* db
              .select({ state: SessionQueueTable.state, owner: SessionQueueTable.owner, started: SessionQueueTable.side_effect_started })
              .from(SessionQueueTable)
              .where(and(eq(SessionQueueTable.session_id, sessionID), eq(SessionQueueTable.id, id)))
              .get()
              .pipe(Effect.orDie)
            if (!row || row.state !== "claimed" || row.owner !== owner)
              return { value: false, changed: false }
            if (row.started) return { value: true, changed: false }
            yield* db
              .update(SessionQueueTable)
              .set({ side_effect_started: true })
              .where(eq(SessionQueueTable.id, id))
              .run()
              .pipe(Effect.orDie)
            return { value: true, changed: true }
          }),
        )
      ).value
    })

    const releaseUnstartedSteers = Effect.fn("SessionQueue.releaseUnstartedSteers")(function* (
      sessionID: SessionID,
      ids: string[],
    ) {
      if (ids.length === 0) return
      yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          if (!state.worker_held) return { value: undefined, changed: false }
          const steers = yield* db
            .select({ id: SessionQueueTable.id })
            .from(SessionQueueTable)
            .where(
              and(
                eq(SessionQueueTable.session_id, sessionID),
                eq(SessionQueueTable.delivery, "steer"),
                isNull(SessionQueueTable.worker_execution_id),
                eq(SessionQueueTable.side_effect_started, false),
                inArray(SessionQueueTable.state, ["claimed", "delivered"]),
                inArray(SessionQueueTable.id, ids),
              ),
            )
            .all()
            .pipe(Effect.orDie)
          if (!steers.length) return { value: undefined, changed: false }
          yield* db
            .update(SessionQueueTable)
            .set({ state: "pending", owner: null })
            .where(inArray(SessionQueueTable.id, steers.map((row) => row.id)))
            .run()
            .pipe(Effect.orDie)
          return { value: undefined, changed: true }
        }),
      )
    })

    const releaseUnstartedQueue = Effect.fn("SessionQueue.releaseUnstartedQueue")(function* (
      sessionID: SessionID,
      ids: string[],
    ) {
      if (ids.length === 0) return
      yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          if (!state.worker_held) return { value: undefined, changed: false }
          const rows = yield* db
            .select({ id: SessionQueueTable.id })
            .from(SessionQueueTable)
            .where(
              and(
                eq(SessionQueueTable.session_id, sessionID),
                eq(SessionQueueTable.delivery, "queue"),
                eq(SessionQueueTable.state, "claimed"),
                eq(SessionQueueTable.side_effect_started, false),
                eq(SessionQueueTable.owner, owner),
                isNull(SessionQueueTable.message_id),
                inArray(SessionQueueTable.id, ids),
              ),
            )
            .all()
            .pipe(Effect.orDie)
          if (!rows.length) return { value: undefined, changed: false }
          yield* db
            .update(SessionQueueTable)
            .set({ state: "pending", owner: null })
            .where(inArray(SessionQueueTable.id, rows.map((row) => row.id)))
            .run()
            .pipe(Effect.orDie)
          return { value: undefined, changed: true }
        }),
      )
    })

    const admit = Effect.fnUntraced(function* (
      sessionID: SessionID,
      input: SessionQueueV1.Submit,
      delivery: SessionQueueV1.Delivery,
      messageID?: MessageID,
      origin?: SessionV1.ScheduledOrigin,
      prepared = false,
      workerExecutionID?: string,
      watchDeliveryID?: string,
    ) {
      const encoded = yield* Schema.encodeEffect(SessionQueueV1.Payload)(input.payload).pipe(
        Effect.mapError((error) => new QueueError({ reason: "invalid", message: error.message })),
      )
      const submission = yield* Effect.try({
        try: () =>
          identity({
            payload: encoded,
            front: input.front ?? false,
            delivery,
            ...(messageID ? { messageID } : {}),
            ...(origin ? { origin } : {}),
            ...(watchDeliveryID ? { watchDeliveryID } : {}),
            ...(workerExecutionID ? { workerExecutionID } : {}),
          }),
        catch: () => new QueueError({ reason: "invalid", message: "Queue payload must be JSON serializable" }),
      })
      return yield* transaction(
        sessionID,
        (state) =>
          Effect.gen(function* () {
            const retired = yield* db
              .get<{
                root_session_id: string
              }>(sql`SELECT root_session_id FROM runtime_retirement WHERE session_id = ${sessionID}`)
              .pipe(Effect.orDie)
            if (retired) return yield* new QueueError({ reason: "conflict", message: "Session root is retired" })
            const existing = yield* db
              .select()
              .from(SessionQueueTable)
              .where(eq(SessionQueueTable.id, input.id))
              .get()
              .pipe(Effect.orDie)
            if (existing) {
              if (existing.session_id !== sessionID || existing.submission !== submission)
                return yield* new QueueError({
                  reason: "conflict",
                  message: "Queue ID was already submitted with different input",
                })
              return { value: entry(existing), changed: false }
            }
            if (yield* SessionCooperativePause.active({ db }, sessionID).pipe(Effect.orDie))
              return yield* new QueueError({ reason: "conflict", message: "Session has a cooperative pause barrier" })
            if (messageID) yield* requireMessage(sessionID, messageID, input.id)
            const group = (yield* rows(sessionID)).filter((row) => row.delivery === delivery)
            const position = group.length
              ? input.front
                ? Math.min(...group.map((row) => row.position)) - 1
                : Math.max(...group.map((row) => row.position)) + 1
              : 0
            const row = {
              id: input.id,
              session_id: sessionID,
              payload: encoded,
              submission,
              origin: origin ?? null,
              delivery,
              state: "pending" as const,
              position,
              message_id: messageID ?? null,
              owner: null,
              worker_execution_id: workerExecutionID ?? null,
              side_effect_started: false,
              time_created: Date.now(),
            }
            yield* db.insert(SessionQueueTable).values(row).run().pipe(Effect.orDie)
            return { value: entry(row), changed: true }
          }),
        prepared,
      )
    })

    const enqueue = Effect.fn("SessionQueue.enqueue")(function* (
      sessionID: SessionID,
      input: SessionQueueV1.Submit,
      origin?: SessionV1.ScheduledOrigin,
      prepared = false,
      watchDeliveryID?: string,
    ) {
      const payload = input.payload
      if (
        !input.id.trim() ||
        !payload.agent.trim() ||
        !payload.model.providerID.trim() ||
        !payload.model.modelID.trim() ||
        (payload.kind === "prompt" && !payload.parts.some((part) => part.type !== "text" || part.text.trim())) ||
        ((payload.kind === "shell" || payload.kind === "command") && !payload.command.trim())
      )
        return yield* new QueueError({
          reason: "invalid",
          message: "Queue input is empty or missing submission metadata",
        })
      if (
        (payload.kind === "prompt" || payload.kind === "command") &&
        payload.parts?.some((part) => part.type === "file" && part.url.startsWith("blob:"))
      )
        return yield* new QueueError({
          reason: "invalid",
          message: "Queue attachments must use durable URLs, not browser blob URLs",
        })
      return (yield* admit(sessionID, input, "queue", undefined, origin, prepared, undefined, watchDeliveryID)).snapshot
    })
    const prepareScheduled = Effect.fn("SessionQueue.prepareScheduled")(function* (sessionID: SessionID) {
      const imported = yield* SessionQueueMigration.ensure(sessionID).pipe(
        Effect.provideService(Database.Service, { db }),
      )
      if (!imported) return
      const state = yield* db
        .select()
        .from(SessionQueueStateTable)
        .where(eq(SessionQueueStateTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (state) yield* events.publish(Event.Changed, { sessionID, revision: state.revision })
    })
    const enqueueScheduled = Effect.fn("SessionQueue.enqueueScheduled")(function* (
      sessionID: SessionID,
      input: SessionQueueV1.Submit,
      origin: SessionV1.ScheduledOrigin,
      options?: { prepared?: boolean },
    ) {
      if (input.payload.kind !== "prompt" || input.id !== origin.occurrenceID)
        return yield* new QueueError({ reason: "invalid", message: "Invalid scheduled submission identity" })
      return yield* enqueue(sessionID, input, origin, options?.prepared)
    })
    const registerSteer = Effect.fn("SessionQueue.registerSteer")(function* (
      sessionID: SessionID,
      id: string,
      payload: SessionQueueV1.Payload,
      messageID: MessageID,
      executionID?: string,
    ) {
      return (yield* admit(sessionID, { id, payload }, "steer", messageID, undefined, false, executionID)).value
    })

    const update = Effect.fn("SessionQueue.update")(function* (sessionID: SessionID, input: SessionQueueV1.Update) {
      return (yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          if (state.revision !== input.revision)
            return yield* new QueueError({
              reason: "conflict",
              message: `Stale queue revision: expected ${state.revision}, received ${input.revision}`,
            })
          const mutation = input.mutation
          if (mutation.action === "pause") {
            yield* db
              .update(SessionQueueStateTable)
              .set({ paused: mutation.paused })
              .where(eq(SessionQueueStateTable.session_id, sessionID))
              .run()
              .pipe(Effect.orDie)
            return { value: undefined, changed: state.paused !== mutation.paused }
          }
          const pending = (yield* rows(sessionID)).filter((row) => row.state === "pending")
          if (mutation.action === "reorder") {
            const group = pending.filter((row) => row.delivery === mutation.delivery)
            if (
              mutation.ids.length !== group.length ||
              new Set(mutation.ids).size !== group.length ||
              group.some((row) => !mutation.ids.includes(row.id))
            )
              return yield* new QueueError({
                reason: "invalid",
                message: "Reorder must contain every pending ID in the delivery group exactly once",
              })
            yield* Effect.forEach(mutation.ids, (id, position) =>
              db
                .update(SessionQueueTable)
                .set({ position })
                .where(eq(SessionQueueTable.id, id))
                .run()
                .pipe(Effect.orDie),
            )
            return {
              value: undefined,
              changed: group.some((row, position) => row.id !== mutation.ids[position] || row.position !== position),
            }
          }
          const targets =
            mutation.action === "clear"
              ? pending.filter((row) => row.delivery === "queue")
              : [yield* requireRow(sessionID, mutation.id)]
          if (targets.some((row) => row.state !== "pending"))
            return yield* new QueueError({ reason: "conflict", message: "Only pending entries can be changed" })
          const changed = targets.filter((row) => mutation.action !== "convert" || row.delivery !== mutation.delivery)
          if (mutation.action === "convert" && changed.some((row) => row.worker_execution_id !== null))
            return yield* new QueueError({
              reason: "conflict",
              message: "Worker steers cannot be converted to queue inputs",
            })
          yield* Effect.forEach(changed, (row) =>
            Effect.gen(function* () {
              if (row.delivery === "steer" && row.message_id) {
                yield* db
                  .delete(MessageTable)
                  .where(and(eq(MessageTable.id, row.message_id), eq(MessageTable.session_id, sessionID)))
                  .run()
                  .pipe(Effect.orDie)
                // Keep the durable legacy journal consistent with its projection.
                yield* events.publish(SessionV1.Event.MessageRemoved, { sessionID, messageID: row.message_id })
              }
              const group =
                mutation.action === "convert" ? pending.filter((item) => item.delivery === mutation.delivery) : []
              yield* db
                .update(SessionQueueTable)
                .set(
                  mutation.action === "convert"
                    ? {
                        delivery: mutation.delivery,
                        message_id: null,
                        position: group.length ? Math.max(...group.map((item) => item.position)) + 1 : 0,
                      }
                    : { state: "deleted", message_id: null },
                )
                .where(and(eq(SessionQueueTable.id, row.id), eq(SessionQueueTable.state, "pending")))
                .run()
                .pipe(Effect.orDie)
            }),
          )
          return { value: undefined, changed: changed.length > 0 }
        }),
      )).snapshot
    })

    const attachSteer = Effect.fn("SessionQueue.attachSteer")(function* (
      sessionID: SessionID,
      id: string,
      messageID: MessageID,
    ) {
      return (yield* transaction(sessionID, () =>
        Effect.gen(function* () {
          const row = yield* requireRow(sessionID, id)
          if (row.delivery !== "steer" || row.state !== "pending" || (row.message_id && row.message_id !== messageID))
            return yield* new QueueError({ reason: "conflict", message: "Entry is not an unattached pending steer" })
          yield* requireMessage(sessionID, messageID, id)
          yield* db
            .update(SessionQueueTable)
            .set({ message_id: messageID })
            .where(eq(SessionQueueTable.id, id))
            .run()
            .pipe(Effect.orDie)
          return { value: entry({ ...row, message_id: messageID }), changed: row.message_id !== messageID }
        }),
      )).value
    })

    const claimSteers = Effect.fn("SessionQueue.claimSteers")(function* (
      sessionID: SessionID,
      messageIDs: readonly MessageID[],
      executionID?: string | null,
    ) {
      return (yield* transaction(sessionID, () =>
        Effect.gen(function* () {
          const state = yield* db
            .select({ worker_held: SessionQueueStateTable.worker_held })
            .from(SessionQueueStateTable)
            .where(eq(SessionQueueStateTable.session_id, sessionID))
            .get()
            .pipe(Effect.orDie)
          if (state?.worker_held)
            return { value: [], changed: false }
          const pending = (yield* rows(sessionID)).filter(
            (row) =>
              row.delivery === "steer" &&
              row.state === "pending" &&
              (!row.worker_execution_id || row.worker_execution_id === executionID) &&
              row.message_id &&
              messageIDs.includes(row.message_id),
          )
          const nativeStart = pending.find(
            (row) => !row.worker_execution_id && (row.payload.kind === "shell" || row.payload.kind === "command"),
          )
          const claimed = yield* Effect.forEach(
            pending.filter(
              (row) =>
                row.worker_execution_id !== null ||
                (row.payload.kind !== "shell" && row.payload.kind !== "command") ||
                row === nativeStart,
            ),
            (row) =>
              Effect.gen(function* () {
                if (!row.message_id) return yield* Effect.die("Missing steer message")
                yield* requireMessage(sessionID, row.message_id, row.id)
                const worker = row.worker_execution_id !== null
                const state = row.payload.kind === "shell" || row.payload.kind === "command" || worker ? "claimed" : "delivered"
                yield* db
                  .update(SessionQueueTable)
                  .set({ state, owner: state === "claimed" ? owner : row.owner })
                  .where(and(eq(SessionQueueTable.id, row.id), eq(SessionQueueTable.state, "pending")))
                  .run()
                  .pipe(Effect.orDie)
                return {
                  ...entry({ ...row, state }),
                  ...(row.worker_execution_id ? { workerExecutionID: row.worker_execution_id } : {}),
                }
              }),
          )
          return { value: claimed, changed: claimed.length > 0 }
        }),
      )).value
    })

    // Only the provider admission transaction may promote these queue rows. They stay
    // ordinary pending inputs until then, including for idle wake and explicit Resume.
    const watchSteers = Effect.fn("SessionQueue.watchSteers")(function* (sessionID: SessionID, messageID: MessageID) {
      return (yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          const batch: string[] = []
          if (state.paused || state.blocked) return { value: batch, changed: false }
          const pending = yield* db.all<{ id: string; delivery: string; text: string }>(sql`
            SELECT q.id, d.id AS delivery, json_extract(q.payload, '$.parts[0].text') AS text
            FROM session_queue q JOIN session_watch_delivery d ON d.queue_id = q.id AND d.destination_id = q.session_id
            JOIN session_watch w ON w.id = d.watch_id
            WHERE q.session_id = ${sessionID} AND q.state = 'pending' AND q.delivery = 'queue'
              AND d.state = 'accepted' AND w.delivery = 'auto' AND json_extract(w.submission, '$.delivery') = 'steer'
              AND json_extract(q.submission, '$.watchDeliveryID') = d.id
              AND json_extract(q.payload, '$.parts[0].synthetic') = 1
              AND NOT EXISTS (SELECT 1 FROM session_queue WHERE session_id = q.session_id AND state = 'claimed')
            ORDER BY q.position, q.id`).pipe(Effect.orDie)
          for (const row of pending) {
            yield* db.update(SessionQueueTable).set({ state: "delivered", message_id: messageID })
              .where(eq(SessionQueueTable.id, row.id)).run().pipe(Effect.orDie)
            yield* db.run(sql`UPDATE session_watch_delivery SET state = 'delivered' WHERE id = ${row.delivery}`).pipe(Effect.orDie)
            batch.push(row.text)
          }
          return { value: batch, changed: batch.length > 0 }
        }),
      )).value
    })

    const claimNext = Effect.fn("SessionQueue.claimNext")(function* (
      sessionID: SessionID,
      explicit = false,
      ids?: ReadonlySet<string>,
    ) {
      return (yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          const items = yield* rows(sessionID)
          if (
            state.worker_held ||
            (!explicit && (state.paused || state.blocked)) ||
            items.some((row) => row.state === "claimed")
          )
            return { value: undefined, changed: false }
          const row = items.find(
            (row) => row.state === "pending" && row.delivery === "queue" && (!ids || ids.has(row.id)),
          )
          if (!row) return { value: undefined, changed: false }
          yield* SessionHandoffEnrollment.close({ db }, sessionID, "competing").pipe(Effect.orDie)
          yield* db
            .update(SessionQueueTable)
            .set({ state: "claimed", owner })
            .where(and(eq(SessionQueueTable.id, row.id), eq(SessionQueueTable.state, "pending")))
            .run()
            .pipe(Effect.orDie)
          return { value: entry({ ...row, state: "claimed" }), changed: true }
        }),
      )).value
    })

    const releaseClaim = Effect.fn("SessionQueue.releaseClaim")(function* (sessionID: SessionID, id: string) {
      return (yield* transaction(sessionID, () =>
        Effect.gen(function* () {
          const row = yield* requireRow(sessionID, id)
          if (
            row.state !== "claimed" ||
            row.owner !== owner ||
            row.message_id ||
            row.origin?.type !== "scheduled" ||
            row.payload.kind !== "prompt"
          )
            return yield* new QueueError({
              reason: "conflict",
              message: "Scheduled input is not an unused owned claim",
            })
          yield* db
            .update(SessionQueueTable)
            .set({ state: "pending", owner: null })
            .where(eq(SessionQueueTable.id, id))
            .run()
            .pipe(Effect.orDie)
          return { value: undefined, changed: true }
        }),
      )).value
    })

    const delivered = Effect.fn("SessionQueue.delivered")(function* (
      sessionID: SessionID,
      id: string,
      messageID?: MessageID,
    ) {
      return (yield* transaction(sessionID, () =>
        Effect.gen(function* () {
          const row = yield* requireRow(sessionID, id)
          if (row.state === "delivered" && (!messageID || row.message_id === messageID))
            return { value: entry(row), changed: false }
          if (
            row.state !== "claimed" ||
            row.owner !== owner ||
            (row.message_id && messageID && row.message_id !== messageID)
          )
            return yield* new QueueError({ reason: "conflict", message: "Entry is not claimed by this process" })
          const next = { ...row, state: "delivered" as const, message_id: messageID ?? row.message_id }
          yield* db
            .update(SessionQueueTable)
            .set({ state: next.state, message_id: next.message_id })
            .where(eq(SessionQueueTable.id, id))
            .run()
            .pipe(Effect.orDie)
          return { value: entry(next), changed: true }
        }),
      )).value
    })

    const markUncertain = Effect.fn("SessionQueue.markUncertain")(function* (sessionID: SessionID, id: string) {
      yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          const row = yield* requireRow(sessionID, id)
          if (row.state === "uncertain") return { value: undefined, changed: false }
          if (row.state !== "claimed" || row.owner !== owner)
            return yield* new QueueError({ reason: "conflict", message: "Entry is not claimed by this process" })
          yield* db
            .update(SessionQueueTable)
            .set({ state: "uncertain", owner: null })
            .where(eq(SessionQueueTable.id, id))
            .run()
            .pipe(Effect.orDie)
          yield* db
            .update(SessionQueueStateTable)
            .set({ blocked: true, restartable: false })
            .where(eq(SessionQueueStateTable.session_id, sessionID))
            .run()
            .pipe(Effect.orDie)
          return { value: undefined, changed: true }
        }),
      )
    })

    const setBlocked = Effect.fnUntraced(function* (sessionID: SessionID, blocked: boolean, abandon = false) {
      return (yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          const abandoned = abandon
            ? yield* db
                .update(SessionQueueTable)
                .set({ state: "uncertain" })
                .where(
                  and(
                    eq(SessionQueueTable.session_id, sessionID),
                    eq(SessionQueueTable.state, "claimed"),
                    eq(SessionQueueTable.owner, owner),
                  ),
                )
                .returning()
                .all()
                .pipe(Effect.orDie)
            : []
          yield* db
            .update(SessionQueueStateTable)
            .set({ blocked, restartable: blocked && (!state.blocked || state.restartable) })
            .where(eq(SessionQueueStateTable.session_id, sessionID))
            .run()
            .pipe(Effect.orDie)
          return { value: undefined, changed: (blocked && !abandon) || state.blocked !== blocked || abandoned.length > 0 }
        }),
      )).snapshot
    })

    const get = Effect.fn("SessionQueue.get")(function* (sessionID: SessionID, id: string) {
      return (yield* transaction(sessionID, () =>
        requireRow(sessionID, id).pipe(Effect.map((row) => ({ value: entry(row), changed: false }))),
      )).value
    })

    const blockForRecovery = Effect.fn("SessionQueue.blockForRecovery")(function* (sessionID: SessionID) {
      const frame = yield* SessionHandoffRecoveryQueue.CurrentFrame
      return (yield* transaction(sessionID, (state) =>
        Effect.gen(function* () {
          if (
            frame?.sessionID === sessionID &&
            (yield* SessionHandoffRecoveryQueue.block({ db }, frame).pipe(Effect.orDie)) === "owned"
          )
            return { value: undefined, changed: false }
          yield* db
            .update(SessionQueueStateTable)
            .set({ blocked: true, restartable: false })
            .where(eq(SessionQueueStateTable.session_id, sessionID))
            .run()
            .pipe(Effect.orDie)
          return { value: undefined, changed: !state.blocked || state.restartable }
        }),
      )).snapshot
    })

    return Service.of({
      list,
      workerControl,
      workerHeld,
      workerSnapshot,
      workerUnsettled,
      workerHold,
      workerResume,
      workerResumeReady,
      workerResumeFailed,
      workerPromptSet,
      workerFailed,
      markSideEffectStarted,
      discardWorkerSteers,
      discardOrphanWorkerSteers,
      discardOtherWorkerSteers,
      dispatchWorkerSteers,
      releaseUnstartedSteers,
      releaseUnstartedQueue,
      enqueue: (sessionID, input) => enqueue(sessionID, input),
      enqueueWatch: (sessionID, input, deliveryID) => enqueue(sessionID, input, undefined, false, deliveryID),
      prepareScheduled,
      enqueueScheduled,
      update,
      registerSteer,
      attachSteer,
      claimSteers,
      watchSteers,
      claimNext,
      releaseClaim,
      delivered,
      markUncertain,
      get,
      blockForRecovery,
      block: (sessionID) => setBlocked(sessionID, true),
      abandon: (sessionID) => setBlocked(sessionID, true, true),
      unblock: (sessionID) => setBlocked(sessionID, false),
    })
  }),
)

export const node = LayerNode.make({ service: Service, layer, deps: [Database.node, EventV2Bridge.node] })

export * as SessionQueue from "./queue"
import { SessionCooperativePause } from "@opencode-ai/core/session/cooperative-pause"
