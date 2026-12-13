export * as SessionQueueStore from "./queue-store.js"

import { ManagedInput } from "./managed-input.js"

import { and, asc, eq, inArray, sql } from "drizzle-orm"
import { Clock, Effect, Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import type { Project } from "@opencode/schema/project"
import type { Workspace } from "@opencode/schema/workspace"
import type { Database } from "../database/database.js"
import type { SessionSchema } from "./schema.js"
import {
  SessionQueueControlTable,
  SessionQueueDecisionTable,
  SessionQueueEntryTable,
  SessionQueueMessageTable,
  SessionQueueImportTable,
} from "./queue.sql.js"
import { SessionInboxTable, SessionTable } from "./sql.js"
import { SessionQueueProcess } from "./queue-process.js"
import { SessionQueuePrepared } from "./queue-prepared.js"
import { SessionQueueSelection } from "./queue-selection.js"
import type { SessionMessage } from "./message.js"
import { AfterCommit } from "../database/after-commit.js"
import { RuntimeDrainingError, SessionRetirement } from "./retirement.js"
import { ScheduleOccurrence } from "../schedule/occurrence.js"
import { ScheduleOccurrenceTable } from "../schedule/sql.js"

export interface Scope {
  readonly sessionID: SessionSchema.ID
  readonly projectID: Project.ID
  readonly directory: string
  readonly workspaceID?: Workspace.ID
}

export class Error extends Schema.TaggedError<Error>()("SessionQueue.Error", {
  code: Schema.Literals(["bad-request", "not-found", "forbidden", "conflict"]),
  message: Schema.String,
}) {}

export type Failure = Error | RuntimeDrainingError

type Row = typeof SessionQueueEntryTable.$inferSelect
type Fence = { readonly owner: string; readonly intent: string }
type Check = (request: SessionQueue.Submit) => Effect.Effect<void, Failure>

const admission = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ selection: SessionQueue.Submit.fields.selection })),
)

const entry = (row: Row): SessionQueue.Entry => ({
  id: row.id,
  sessionID: row.session_id,
  payload: Schema.decodeUnknownSync(SessionQueue.Payload)(row.payload),
  delivery: row.delivery,
  state: row.state,
  position: row.position,
  created: row.created,
  ...(row.message_id === null ? {} : { messageID: row.message_id }),
  ...(row.effect === null ? {} : { effect: row.effect }),
})

/** Strict receipts survive promotion and conversion independently of the pending-only inbox. */
export function make(
  db: Database.Interface["db"],
  changed?: (sessionID: SessionSchema.ID, revision: number) => Effect.Effect<void>,
) {
  const transact = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    db.transaction(() => effect, { behavior: "immediate" }).pipe(Effect.catchTag("SqlError", Effect.die))

  const checkScope = Effect.fn("SessionQueue.checkScope")(function* (scope: Scope) {
    const session = yield* db
      .select()
      .from(SessionTable)
      .where(eq(SessionTable.id, scope.sessionID))
      .get()
      .pipe(Effect.orDie)
    if (!session) return yield* new Error({ code: "not-found", message: "Session not found" })
    if (
      session.project_id !== scope.projectID ||
      session.directory !== scope.directory ||
      (session.workspace_id ?? undefined) !== scope.workspaceID
    )
      return yield* new Error({ code: "forbidden", message: "Queue scope does not match the Session" })
    if (session.time_archived !== null) return yield* new Error({ code: "conflict", message: "Session is archived" })
    return session
  })

  const controls = Effect.fn("SessionQueue.controls")(function* (sessionID: SessionSchema.ID) {
    const row = yield* db
      .select()
      .from(SessionQueueControlTable)
      .where(eq(SessionQueueControlTable.session_id, sessionID))
      .get()
      .pipe(Effect.orDie)
    return row ?? { session_id: sessionID, revision: 0, paused: false, blocked: false }
  })

  const bump = Effect.fn("SessionQueue.bump")(function* (
    sessionID: SessionSchema.ID,
    flags: { paused?: boolean; blocked?: boolean } = {},
  ) {
    yield* db
      .insert(SessionQueueControlTable)
      .values({ session_id: sessionID, revision: 1, ...flags })
      .onConflictDoUpdate({
        target: SessionQueueControlTable.session_id,
        set: { revision: sql`${SessionQueueControlTable.revision} + 1`, ...flags },
      })
      .run()
      .pipe(Effect.orDie)
    if (changed) yield* AfterCommit.add(changed(sessionID, (yield* controls(sessionID)).revision))
  })

  const rows = (sessionID: SessionSchema.ID) =>
    db
      .select()
      .from(SessionQueueEntryTable)
      .where(eq(SessionQueueEntryTable.session_id, sessionID))
      .orderBy(asc(SessionQueueEntryTable.position), asc(SessionQueueEntryTable.id))
      .all()
      .pipe(Effect.orDie)

  const lookup = Effect.fn("SessionQueue.lookup")(function* (scope: Scope, id: string) {
    const row = yield* db
      .select()
      .from(SessionQueueEntryTable)
      .where(eq(SessionQueueEntryTable.id, id))
      .get()
      .pipe(Effect.orDie)
    if (!row || row.session_id !== scope.sessionID)
      return yield* new Error({ code: "not-found", message: "Queue item not found" })
    return row
  })

  const snapshot = Effect.fn("SessionQueue.snapshot")((scope: Scope) =>
    transact(
      Effect.gen(function* () {
        yield* checkScope(scope)
        const claimed = (yield* rows(scope.sessionID)).filter(
          (row) => row.state === "claimed" || row.effect === "unconfirmed",
        )
        const dead = yield* Effect.filter(claimed, (row) =>
          SessionQueueProcess.liveness(row.owner).pipe(Effect.map((state) => state === "dead")),
        )
        if (dead.length > 0) {
          yield* Effect.forEach(dead, (row) =>
            db
              .update(SessionQueueEntryTable)
              .set(row.state === "claimed" ? { state: "uncertain" } : { effect: "uncertain" })
              .where(eq(SessionQueueEntryTable.id, row.id))
              .run()
              .pipe(Effect.orDie),
          )
          yield* bump(scope.sessionID, { blocked: true })
        }
        const control = yield* controls(scope.sessionID)
        const imported = yield* db
          .select()
          .from(SessionQueueImportTable)
          .where(eq(SessionQueueImportTable.session_id, scope.sessionID))
          .get()
          .pipe(Effect.orDie)
        return {
          sessionID: scope.sessionID,
          revision: control.revision,
          paused: control.paused,
          blocked: control.blocked,
          ...(imported ? { legacyImport: { status: imported.status, diagnostics: imported.diagnostics } } : {}),
          items: (yield* rows(scope.sessionID))
            .filter(
              (row) =>
                (row.state !== "delivered" && row.state !== "deleted") ||
                row.effect === "uncertain" ||
                row.effect === "unconfirmed",
            )
            .map(entry),
        } satisfies SessionQueue.Snapshot
      }),
    ),
  )

  const prepareSubmit = Effect.fn("SessionQueue.prepareSubmit")(
    <E = never, R = never>(
      scope: Scope,
      input: SessionQueue.Submit,
      /** SQL-only ownership/cursor callback; notifications and wake belong after the admission gate. */
      commit?: (receipt: SessionQueue.Entry, existing: boolean) => Effect.Effect<void, E, R>,
      check?: Check,
    ) =>
      Effect.gen(function* () {
        const { ManagedTask } = yield* Effect.promise(() => import("./managed-task.js"))
        yield* ManagedInput.assert(input).pipe(
          Effect.andThen(ManagedInput.assert(input.payload)),
          Effect.mapError(
            () => new Error({ code: "forbidden", message: "Managed queue refuses unsafe prompt authority" }),
          ),
        )
        const request = yield* validate(input)
        // Catalog access stays outside the write transaction. The transaction still arbitrates competing IDs.
        if (check && (request.selection || (request.payload.kind === "command" && request.payload.selection))) {
          const previous = yield* db
            .select({ id: SessionQueueEntryTable.id })
            .from(SessionQueueEntryTable)
            .where(eq(SessionQueueEntryTable.id, request.id))
            .get()
            .pipe(Effect.orDie)
          if (!previous) yield* check(request)
        }
        return transact(
          Effect.gen(function* () {
            yield* ManagedTask.reject(db, scope.sessionID)
            yield* SessionRetirement.assertOpen(db, scope.sessionID)
            yield* checkScope(scope)
            const identity = canonical({
              ...request,
              delivery: request.delivery ?? "queue",
              front: request.front ?? false,
            })
            const existing = yield* db
              .select()
              .from(SessionQueueEntryTable)
              .where(eq(SessionQueueEntryTable.id, request.id))
              .get()
              .pipe(Effect.orDie)
            if (existing) {
              const sameInput =
                (request.payload.kind === "prompt" || request.payload.kind === "command") &&
                existing.payload.kind === request.payload.kind &&
                admission(existing.identity).selection !== undefined &&
                existing.state !== "deleted" &&
                !commit
              if (existing.session_id !== scope.sessionID || (!sameInput && existing.identity !== identity))
                return yield* new Error({
                  code: "conflict",
                  message: "Queue ID already belongs to another immutable admission",
                })
              const receipt = entry(existing)
              if (commit) yield* commit(receipt, true)
              return receipt
            }
            const delivery = request.delivery ?? "queue"
            const group = (yield* rows(scope.sessionID)).filter(
              (row) => row.delivery === delivery && row.state === "pending",
            )
            const row: Row = {
              id: request.id,
              session_id: scope.sessionID,
              identity,
              payload:
                request.payload.kind === "prompt" && request.selection
                  ? {
                      ...request.payload,
                      model: SessionQueueSelection.resolve(request.payload.model, request.selection),
                    }
                  : request.payload,
              delivery,
              state: "pending",
              position: request.front
                ? Math.min(0, ...group.map((row) => row.position)) - 1
                : Math.max(-1, ...group.map((row) => row.position)) + 1,
              created: yield* Clock.currentTimeMillis,
              message_id: null,
              owner: null,
              intent: null,
              prepared: null,
              attempt: 0,
              effect: null,
            }
            yield* db.insert(SessionQueueEntryTable).values(row).run().pipe(Effect.orDie)
            const receipt = entry(row)
            if (commit) yield* commit(receipt, false)
            yield* bump(scope.sessionID)
            return receipt
          }),
        )
      }),
  )
  const submit = Effect.fn("SessionQueue.submit")(
    <E = never, R = never>(
      scope: Scope,
      input: SessionQueue.Submit,
      commit?: (receipt: SessionQueue.Entry, existing: boolean) => Effect.Effect<void, E, R>,
      check?: Check,
    ) => Effect.flatten(prepareSubmit(scope, input, commit, check)),
  )

  const update = Effect.fn("SessionQueue.update")((scope: Scope, input: SessionQueue.Update) =>
    transact(
      Effect.gen(function* () {
        const { ManagedTask } = yield* Effect.promise(() => import("./managed-task.js"))
        yield* ManagedTask.reject(db, scope.sessionID)
        yield* checkScope(scope)
        const request = yield* Schema.decodeUnknownEffect(SessionQueue.Update)(input).pipe(
          Effect.mapError(() => new Error({ code: "bad-request", message: "Invalid queue mutation" })),
        )
        const current = yield* controls(scope.sessionID)
        if (current.revision !== request.revision)
          return yield* new Error({ code: "conflict", message: "Stale queue revision; refetch before mutating" })
        const mutation = request.mutation
        if (mutation.action === "pause") {
          if (current.paused === mutation.paused && (mutation.paused || !current.blocked)) return
          yield* bump(scope.sessionID, { paused: mutation.paused, ...(mutation.paused ? {} : { blocked: false }) })
          return
        }
        if (mutation.action === "unblock") {
          if (!current.blocked) return
          yield* bump(scope.sessionID, { blocked: false })
          return
        }
        if (mutation.action === "clear") {
          const pending = (yield* rows(scope.sessionID)).filter(
            (row) => row.delivery === "queue" && row.state === "pending",
          )
          if (pending.length === 0) return
          yield* db
            .update(SessionQueueEntryTable)
            .set({ state: "deleted" })
            .where(
              inArray(
                SessionQueueEntryTable.id,
                pending.map((row) => row.id),
              ),
            )
            .run()
            .pipe(Effect.orDie)
          yield* bump(scope.sessionID)
          return
        }
        if (mutation.action === "reorder") {
          const group = (yield* rows(scope.sessionID)).filter(
            (row) =>
              row.delivery === mutation.delivery &&
              ((row.state !== "delivered" && row.state !== "deleted") ||
                row.effect === "uncertain" ||
                row.effect === "unconfirmed"),
          )
          const pending = group.filter((row) => row.state === "pending")
          if (
            pending.length !== mutation.ids.length ||
            new Set(mutation.ids).size !== mutation.ids.length ||
            pending.some((row) => !mutation.ids.includes(row.id))
          )
            return yield* new Error({
              code: "bad-request",
              message: "Reorder must name the complete pending delivery group exactly once",
            })
          if (pending.every((row, index) => row.id === mutation.ids[index])) return
          const order = group.map((row) => (row.state === "pending" ? mutation.ids[pending.indexOf(row)] : row.id))
          // Reuse pending slots so immutable rows, front positions and gaps stay in place.
          yield* Effect.forEach(pending, (row, index) =>
            db
              .update(SessionQueueEntryTable)
              .set({ position: row.position })
              .where(eq(SessionQueueEntryTable.id, mutation.ids[index]))
              .run()
              .pipe(Effect.orDie),
          )
          // SQL also sorts equal positions by ID. Reject and roll back if reusing slots
          // cannot represent the requested pending order with immutable barriers intact.
          if (
            (yield* rows(scope.sessionID))
              .filter((row) => order.includes(row.id))
              .some((row, index) => row.id !== order[index])
          )
            return yield* new Error({
              code: "conflict",
              message: "Reorder cannot preserve pending order and immutable barriers; refetch before mutating",
            })
          yield* bump(scope.sessionID)
          return
        }
        const row = yield* lookup(scope, mutation.id)
        if (mutation.action === "reconcile") {
          if (
            row.state !== "uncertain" &&
            row.state !== "claimed" &&
            !(row.state === "delivered" && row.effect === "uncertain")
          )
            return yield* new Error({
              code: "conflict",
              message: "Only uncertain or unverifiable reservations require reconciliation",
            })
          if (!mutation.reason.trim())
            return yield* new Error({ code: "bad-request", message: "A reconciliation reason is required" })
          if (row.state === "claimed" && (yield* SessionQueueProcess.liveness(row.owner)) === "live")
            return yield* new Error({
              code: "conflict",
              message: "A live process still owns this reservation; stop it before reconciliation",
            })
          if (
            row.message_id &&
            (yield* db
              .select({ id: SessionInboxTable.id })
              .from(SessionInboxTable)
              .where(eq(SessionInboxTable.id, row.message_id))
              .get()
              .pipe(Effect.orDie))
          )
            return yield* new Error({
              code: "conflict",
              message: "Reconciliation requires atomic native pending cancellation",
            })
          yield* db
            .insert(SessionQueueDecisionTable)
            .values({
              session_id: scope.sessionID,
              entry_id: row.id,
              revision: current.revision + 1,
              decision: mutation.decision,
              reason: mutation.reason,
              previous_state: row.state,
              previous_owner: row.owner,
              created: yield* Clock.currentTimeMillis,
            })
            .run()
            .pipe(Effect.orDie)
          yield* db
            .update(SessionQueueEntryTable)
            .set({
              state: mutation.decision === "retry" ? "pending" : "deleted",
              owner: null,
              intent: null,
              effect: null,
              message_id: mutation.decision === "retry" ? null : row.message_id,
              attempt: mutation.decision === "retry" ? row.attempt + 1 : row.attempt,
            })
            .where(eq(SessionQueueEntryTable.id, row.id))
            .run()
            .pipe(Effect.orDie)
          // An operator decision is not dispatch consent. Resume remains a separate action.
          yield* bump(scope.sessionID, { blocked: true })
          return
        }
        if (row.state !== "pending")
          return yield* new Error({ code: "conflict", message: "Queue item is no longer pending" })
        if (mutation.action === "delete") {
          yield* db
            .update(SessionQueueEntryTable)
            .set({ state: "deleted", message_id: null })
            .where(eq(SessionQueueEntryTable.id, row.id))
            .run()
            .pipe(Effect.orDie)
          yield* bump(scope.sessionID)
          return
        }
        if (row.delivery === mutation.delivery) return
        if (mutation.delivery === "queue") {
          const group = (yield* rows(scope.sessionID)).filter(
            (item) => item.delivery === "queue" && item.state === "pending",
          )
          yield* db
            .update(SessionQueueEntryTable)
            .set({
              delivery: "queue",
              message_id: null,
              position: Math.max(-1, ...group.map((item) => item.position)) + 1,
            })
            .where(eq(SessionQueueEntryTable.id, row.id))
            .run()
            .pipe(Effect.orDie)
          yield* bump(scope.sessionID)
          return
        }
        // Visible steering requires the runtime's atomic materialization adapter. Never silently
        // create a steer row without the corresponding user message, or remove history here.
        return yield* new Error({
          code: "conflict",
          message: "Queue conversion requires a runtime materialization transaction",
        })
      }),
    ),
  )

  const claim = Effect.fn("SessionQueue.claim")(
    (
      scope: Scope,
      input: Fence & {
        readonly delivery: SessionQueue.Delivery
        readonly flush?: ReadonlySet<string>
        readonly id?: string
        readonly revision?: number
      },
    ) =>
      transact(
        Effect.gen(function* () {
          yield* SessionRetirement.assertOpen(db, scope.sessionID)
          yield* checkScope(scope)
          if (!input.owner || !input.intent)
            return yield* new Error({ code: "bad-request", message: "A runtime ownership fence is required" })
          const all = yield* rows(scope.sessionID)
          if (all.some((row) => row.state === "claimed" || row.effect === "unconfirmed")) return
          const current = yield* controls(scope.sessionID)
          if (input.revision !== undefined && current.revision !== input.revision)
            return yield* new Error({ code: "conflict", message: "Stale queue revision; refetch before preparing" })
          const candidates = input.flush
            ? [...all.filter((row) => input.flush?.has(row.id)), ...all.filter((row) => !input.flush?.has(row.id))]
            : all
          const candidate = candidates.find(
            (row) =>
              row.state === "pending" &&
              (input.id === undefined || row.id === input.id) &&
              row.delivery === input.delivery &&
              (input.revision !== undefined ||
                input.delivery === "steer" ||
                input.flush?.has(row.id) ||
                (!current.paused && !current.blocked)),
          )
          if (!candidate) return
          yield* db
            .update(SessionQueueEntryTable)
            .set({ state: "claimed", owner: input.owner, intent: input.intent })
            .where(eq(SessionQueueEntryTable.id, candidate.id))
            .run()
            .pipe(Effect.orDie)
          yield* bump(scope.sessionID)
          return entry({ ...candidate, state: "claimed", owner: input.owner, intent: input.intent })
        }),
      ),
  )

  const associate = Effect.fn("SessionQueue.associate")(function* (
    scope: Scope,
    id: string,
    messageID: SessionMessage.ID,
  ) {
    const existing = yield* db
      .select()
      .from(SessionQueueMessageTable)
      .where(eq(SessionQueueMessageTable.message_id, messageID))
      .get()
      .pipe(Effect.orDie)
    if (existing && (existing.session_id !== scope.sessionID || existing.entry_id !== id))
      return yield* new Error({
        code: "conflict",
        message: "Native message is already associated with another queue item",
      })
    if (!existing)
      yield* db
        .insert(SessionQueueMessageTable)
        .values({ message_id: messageID, entry_id: id, session_id: scope.sessionID })
        .run()
        .pipe(Effect.orDie)
  })

  const deliver = Effect.fn("SessionQueue.deliver")(
    (
      scope: Scope,
      input: Fence & {
        readonly id: string
        readonly messageID?: SessionMessage.ID
        readonly prepared?: SessionQueuePrepared.Info
        readonly effect?: boolean
      },
    ) =>
      transact(
        Effect.gen(function* () {
          yield* SessionRetirement.assertOpen(db, scope.sessionID)
          yield* checkScope(scope)
          const row = yield* lookup(scope, input.id)
          if (row.state !== "claimed" || row.owner !== input.owner || row.intent !== input.intent)
            return yield* new Error({
              code: "conflict",
              message: "Queue reservation no longer belongs to this execution intent",
            })
          if (input.messageID) yield* associate(scope, row.id, input.messageID)
          yield* db
            .update(SessionQueueEntryTable)
            .set({
              state: "delivered",
              owner: input.effect ? input.owner : null,
              intent: input.effect ? input.intent : null,
              effect: input.effect ? "unconfirmed" : null,
              ...(input.messageID ? { message_id: input.messageID } : {}),
              ...(input.prepared ? { prepared: Schema.encodeSync(SessionQueuePrepared.Info)(input.prepared) } : {}),
            })
            .where(eq(SessionQueueEntryTable.id, row.id))
            .run()
            .pipe(Effect.orDie)
          if (input.messageID) yield* ScheduleOccurrence.delivered(db, scope.sessionID, input.messageID)
          yield* bump(scope.sessionID)
        }),
      ),
  )

  const read = Effect.fn("SessionQueue.read")(function* (scope: Scope, id: string) {
    yield* checkScope(scope)
    const row = yield* lookup(scope, id)
    const occurrence =
      row.payload.kind === "prompt" &&
      (yield* db
        .select({ status: ScheduleOccurrenceTable.status })
        .from(ScheduleOccurrenceTable)
        .where(ScheduleOccurrence.linked(scope.sessionID, id))
        .get()
        .pipe(Effect.orDie))
    return {
      ...row,
      scheduled: !!occurrence,
      selection: occurrence
        ? { model: row.payload.model, variant: row.payload.model.variant ?? null }
        : admission(row.identity).selection,
      prepared: row.prepared === null ? undefined : Schema.decodeUnknownSync(SessionQueuePrepared.Info)(row.prepared),
    }
  })

  const stage = Effect.fn("SessionQueue.stage")(
    (
      scope: Scope,
      input: Fence & {
        readonly id: string
        readonly messageID: SessionMessage.ID
        readonly prepared: SessionQueuePrepared.Info
      },
    ) =>
      transact(
        Effect.gen(function* () {
          yield* SessionRetirement.assertOpen(db, scope.sessionID)
          yield* checkScope(scope)
          const row = yield* lookup(scope, input.id)
          if (row.state !== "claimed" || row.owner !== input.owner || row.intent !== input.intent)
            return yield* new Error({
              code: "conflict",
              message: "Queue reservation was invalidated during preparation",
            })
          yield* associate(scope, row.id, input.messageID)
          const group = (yield* rows(scope.sessionID)).filter(
            (item) => item.delivery === "steer" && item.state === "pending",
          )
          yield* db
            .update(SessionQueueEntryTable)
            .set({
              state: "pending",
              delivery: "steer",
              message_id: input.messageID,
              prepared: Schema.encodeSync(SessionQueuePrepared.Info)(input.prepared),
              owner: null,
              intent: null,
              position:
                row.delivery === "steer" ? row.position : Math.max(-1, ...group.map((item) => item.position)) + 1,
            })
            .where(eq(SessionQueueEntryTable.id, row.id))
            .run()
            .pipe(Effect.orDie)
          yield* bump(scope.sessionID)
        }),
      ),
  )

  const defer = Effect.fn("SessionQueue.defer")(
    (
      scope: Scope,
      input: Fence & { readonly id: string } & ({ prepared: SessionQueuePrepared.Info } | { reason: string }),
    ) =>
      transact(
        Effect.gen(function* () {
          yield* checkScope(scope)
          const row = yield* lookup(scope, input.id)
          if (row.state !== "claimed" || row.owner !== input.owner || row.intent !== input.intent)
            return yield* new Error({ code: "conflict", message: "Queue reservation changed before deferral" })
          if ("reason" in input) {
            if (row.effect !== null || row.payload.kind !== "prompt")
              return yield* new Error({ code: "conflict", message: "Unsafe schedule deferral" })
            const held = yield* db
              .update(ScheduleOccurrenceTable)
              .set({ reason: input.reason, time_updated: yield* Clock.currentTimeMillis })
              .where(
                and(
                  ScheduleOccurrence.linked(scope.sessionID, row.id),
                  inArray(ScheduleOccurrenceTable.status, ["accepted", "uncertain"]),
                ),
              )
              .returning({ id: ScheduleOccurrenceTable.id })
              .get()
              .pipe(Effect.orDie)
            if (!held) return yield* new Error({ code: "conflict", message: "Schedule reservation changed" })
          }
          yield* db
            .update(SessionQueueEntryTable)
            .set({
              state: "pending",
              owner: null,
              intent: null,
              prepared:
                "prepared" in input ? Schema.encodeSync(SessionQueuePrepared.Info)(input.prepared) : row.prepared,
            })
            .where(eq(SessionQueueEntryTable.id, row.id))
            .run()
            .pipe(Effect.orDie)
          yield* bump(scope.sessionID)
        }),
      ),
  )

  const abandon = Effect.fn("SessionQueue.abandon")((scope: Scope, input: Fence) =>
    transact(
      Effect.gen(function* () {
        yield* checkScope(scope)
        const owned = (yield* rows(scope.sessionID)).filter(
          (row) => row.state === "claimed" && row.owner === input.owner && row.intent === input.intent,
        )
        const current = yield* controls(scope.sessionID)
        if (owned.length === 0 && current.blocked) return
        if (owned.length > 0)
          yield* db
            .update(SessionQueueEntryTable)
            .set({ state: "uncertain" })
            .where(
              inArray(
                SessionQueueEntryTable.id,
                owned.map((row) => row.id),
              ),
            )
            .run()
            .pipe(Effect.orDie)
        yield* bump(scope.sessionID, { blocked: true })
      }),
    ),
  )

  const block = Effect.fn("SessionQueue.block")((scope: Scope) =>
    transact(
      Effect.gen(function* () {
        yield* checkScope(scope)
        if ((yield* controls(scope.sessionID)).blocked) return
        yield* bump(scope.sessionID, { blocked: true })
      }),
    ),
  )

  const settle = Effect.fn("SessionQueue.settle")(
    (sessionID: SessionSchema.ID, input: Fence & { readonly failed: boolean }) =>
      transact(
        Effect.gen(function* () {
          if (
            !(yield* db
              .select({ id: SessionTable.id })
              .from(SessionTable)
              .where(eq(SessionTable.id, sessionID))
              .get()
              .pipe(Effect.orDie))
          )
            return
          const owned = (yield* rows(sessionID)).filter(
            (row) =>
              row.owner === input.owner &&
              row.intent === input.intent &&
              (row.state === "claimed" || row.effect === "unconfirmed"),
          )
          yield* Effect.forEach(owned, (row) =>
            db
              .update(SessionQueueEntryTable)
              .set(row.state === "claimed" ? { state: "uncertain" } : { effect: "uncertain" })
              .where(eq(SessionQueueEntryTable.id, row.id))
              .run()
              .pipe(Effect.orDie),
          )
          const current = yield* controls(sessionID)
          if ((input.failed || owned.length > 0) && (!current.blocked || owned.length > 0))
            yield* bump(sessionID, { blocked: true })
        }),
      ),
  )

  const completeEffect = Effect.fn("SessionQueue.completeEffect")(
    (scope: Scope, input: Fence & { readonly id: string }) =>
      transact(
        Effect.gen(function* () {
          yield* checkScope(scope)
          const row = yield* lookup(scope, input.id)
          if (
            row.state !== "delivered" ||
            row.effect !== "unconfirmed" ||
            row.owner !== input.owner ||
            row.intent !== input.intent
          )
            return yield* new Error({
              code: "conflict",
              message: "External effect no longer belongs to this execution intent",
            })
          yield* db
            .update(SessionQueueEntryTable)
            .set({ effect: "completed", owner: null, intent: null })
            .where(eq(SessionQueueEntryTable.id, row.id))
            .run()
            .pipe(Effect.orDie)
          yield* bump(scope.sessionID)
        }),
      ),
  )

  return {
    snapshot,
    submit,
    prepareSubmit,
    update,
    claim,
    deliver,
    defer,
    abandon,
    block,
    read,
    stage,
    settle,
    completeEffect,
  }
}

export function validate(input: SessionQueue.Submit) {
  return Effect.try({
    try: () => {
      // Encode typed optionals first: explicit undefined is the same durable JSON as omission.
      const encoded = Schema.encodeSync(SessionQueue.Submit)(input)
      Schema.decodeUnknownSync(Schema.Json)(encoded)
      const request = Schema.decodeUnknownSync(SessionQueue.Submit)(encoded)
      const payload = request.payload
      if (request.selection && (payload.kind === "shell" || payload.kind === "compact"))
        throw new Error({ code: "bad-request", message: "Selection requires a queued prompt or command" })
      if (!request.id.trim() || !payload.agent.trim() || !payload.model.id.trim() || !payload.model.providerID.trim())
        throw new Error({ code: "bad-request", message: "Queue IDs, agent and model identity must be nonblank" })
      if (
        payload.kind === "prompt" &&
        !payload.text.trim() &&
        !payload.files?.length &&
        !payload.agents?.length &&
        !payload.skills?.length &&
        !payload.subtasks?.length
      )
        throw new Error({ code: "bad-request", message: "Prompt must contain text or a meaningful attachment" })
      if ((payload.kind === "shell" || payload.kind === "command") && !payload.command.trim())
        throw new Error({ code: "bad-request", message: "Command must be nonblank" })
      if (
        (payload.kind === "prompt" || payload.kind === "command") &&
        payload.files?.some((file) => /^blob:/i.test(file.uri))
      )
        throw new Error({ code: "bad-request", message: "Browser blob URLs are not durable queue attachments" })
      return request
    },
    catch: (cause) =>
      cause instanceof Error ? cause : new Error({ code: "bad-request", message: "Invalid durable queue payload" }),
  })
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
      : item,
  )
}
