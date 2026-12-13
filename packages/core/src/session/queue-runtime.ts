export * as SessionQueueRuntime from "./queue-runtime.js"

import { createHash, randomUUID } from "node:crypto"
import { eq } from "drizzle-orm"
import { Cause, Context, Effect, Layer } from "effect"
import { Node } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { SessionQueue } from "@opencode/schema/session-queue"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Instance } from "../instance/service.js"
import { SessionEvent } from "./event.js"
import { SessionExecutionImportTable, SessionExecutionTable } from "./execution/sql.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionQueueMaterializer } from "./queue-materializer-service.js"
import { SessionQueueProcess } from "./queue-process.js"
import { SessionQueueStore } from "./queue-store.js"
import { SessionSchema } from "./schema.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "./sql.js"
import { SessionStore } from "./store.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { SessionQueueMigration } from "./queue-migration.js"
import type { SessionRunner } from "./runner/index.js"
import { RuntimeDrainingError, SessionRetirement } from "./retirement.js"

type Scope = SessionQueueStore.Scope
type Fence = { readonly owner: string; readonly intent: string }
type Options = { readonly wake?: boolean }
type State = {
  epoch: number
  active?: string
  held?: string
  recovery: boolean
  flush?: Set<string>
  operations: Set<Fence>
  settlementFailure?: Cause.Cause<SessionQueueStore.Failure>
}

export interface Interface {
  readonly snapshot: (scope: Scope) => Effect.Effect<SessionQueue.Snapshot, SessionQueueStore.Failure>
  readonly submit: (
    scope: Scope,
    input: SessionQueue.Submit,
    options?: Options,
  ) => Effect.Effect<SessionQueue.Entry, SessionQueueStore.Failure>
  readonly update: (
    scope: Scope,
    input: SessionQueue.Update,
    options?: Options,
  ) => Effect.Effect<void, SessionQueueStore.Failure>
  readonly resume: (scope: Scope, revision?: number) => Effect.Effect<void, SessionQueueStore.Failure>
  readonly flush: (scope: Scope, revision?: number) => Effect.Effect<void, SessionQueueStore.Failure>
  readonly eligible: (
    sessionID: SessionSchema.ID,
    mode: SessionInbox.Promotable,
  ) => Effect.Effect<boolean, SessionQueueStore.Failure>
  readonly boundary: (
    sessionID: SessionSchema.ID,
    mode: SessionInbox.Promotable,
    admit?: Effect.Effect<void>,
    execution?: SessionRunner.Execution,
  ) => Effect.Effect<{ readonly prompt: boolean; readonly delivered: boolean }, SessionQueueStore.Failure>
  readonly begin: (sessionID: SessionSchema.ID, recovery?: boolean) => Effect.Effect<void>
  readonly end: (sessionID: SessionSchema.ID, failed: boolean, settled?: Effect.Effect<void>) => Effect.Effect<void>
  readonly stop: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly bind: (
    wake: (sessionID: SessionSchema.ID, mode?: SessionInbox.Promotable) => Effect.Effect<void>,
    awaitPrepared?: (sessionID: SessionSchema.ID) => Effect.Effect<void>,
  ) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionQueueRuntime") {}

// An unverifiable platform identity is useful only inside this process, never as evidence
// that an orphaned effect is safe to replay. Linux capture itself is process-cached.
const unknownOwner = JSON.stringify({ unknownProcess: randomUUID() })

export const messageID = (sessionID: SessionSchema.ID, id: string, attempt = 0) =>
  SessionMessage.ID.make(
    `msg_queue_${createHash("sha256")
      .update(JSON.stringify(["f006", sessionID, id, attempt]))
      .digest("hex")}`,
  )

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const sessions = yield* SessionStore.Service
    const instances = yield* Instance.Service
    const store = SessionQueueStore.make(db, (sessionID, revision) =>
      Effect.gen(function* () {
        const session = yield* sessions.get(sessionID)
        if (!session) return
        yield* bus.publish(SessionQueue.Changed, { sessionID, revision }, { location: session.location })
      }),
    )
    const states = new Map<SessionSchema.ID, State>()
    const operations = KeyedMutex.makeUnsafe<SessionSchema.ID>()
    const identity = yield* SessionQueueProcess.capture
    const owner = identity ? JSON.stringify(identity) : unknownOwner
    const dispatch = {
      wake: (_sessionID: SessionSchema.ID, _mode?: SessionInbox.Promotable): Effect.Effect<void> => Effect.void,
      awaitPrepared: (_sessionID: SessionSchema.ID): Effect.Effect<void> => Effect.void,
    }
    const state = (sessionID: SessionSchema.ID) => {
      const existing = states.get(sessionID)
      if (existing) return existing
      const created: State = { epoch: 0, recovery: false, operations: new Set() }
      states.set(sessionID, created)
      return created
    }
    const scopeFor = Effect.fn("SessionQueue.scope")(function* (sessionID: SessionSchema.ID) {
      const session = yield* sessions.get(sessionID)
      if (!session) return yield* new SessionQueueStore.Error({ code: "not-found", message: "Session not found" })
      yield* SessionQueueMigration.ensure(db, sessionID)
      return { sessionID, projectID: session.projectID, ...session.location }
    })
    const fail = (message: string) => new SessionQueueStore.Error({ code: "conflict", message })
    const publish = (
      events: readonly [Bus.PublishInput, ...Bus.PublishInput[]],
      expected?: number,
      admit = Effect.void,
    ) =>
      bus
        .publishAll(
          expected === undefined
            ? events
            : [
                [
                  events[0][0],
                  events[0][1],
                  {
                    ...events[0][2],
                    commit: (seq) =>
                      Effect.gen(function* () {
                        yield* admit
                        if (seq !== expected + 1)
                          return yield* fail(
                            "Session history changed before queue admission; refetch before retrying",
                          ).pipe(Effect.orDie)
                        if (events[0][2]?.commit) yield* events[0][2].commit(seq)
                      }),
                  },
                ],
                ...events.slice(1),
              ],
        )
        .pipe(
          Effect.asVoid,
          Effect.catchDefect((error) =>
            error instanceof SessionQueueStore.Error ? Effect.fail(error) : Effect.die(error),
          ),
        )
    // Read after preparation, release SQL before acquiring Bus's aggregate lock, then fence that snapshot.
    const admission = (scope: Scope, kind: SessionQueue.Payload["kind"]) =>
      kind === "shell"
        ? Effect.succeed(undefined)
        : db
            .transaction(() =>
              Effect.gen(function* () {
                const session = yield* sessions.get(scope.sessionID)
                return { to: session?.revert?.messageID, seq: yield* Bus.latestSequence(db, scope.sessionID) }
              }),
            )
            .pipe(Effect.orDie)
    const enqueued = (scope: Scope, id: SessionMessage.ID, seq: number) =>
      Effect.gen(function* () {
        const pending = yield* db
          .select()
          .from(SessionInboxTable)
          .where(eq(SessionInboxTable.id, id))
          .get()
          .pipe(Effect.orDie)
        if (!pending || pending.session_id !== scope.sessionID || pending.enqueued_seq !== seq)
          return yield* fail("Deterministic queue message identity collides with existing native input")
      })
    const recovering = Effect.fn("SessionQueue.recovering")(function* (sessionID: SessionSchema.ID) {
      const current = state(sessionID)
      if (current.active) return current.recovery
      const session = yield* db
        .select({
          suspended: SessionTable.time_suspended,
          desired: SessionExecutionTable.desired_active,
          execution: SessionExecutionTable.state,
          imported: SessionExecutionImportTable.session_id,
        })
        .from(SessionTable)
        .leftJoin(SessionExecutionTable, eq(SessionExecutionTable.session_id, SessionTable.id))
        .leftJoin(SessionExecutionImportTable, eq(SessionExecutionImportTable.session_id, SessionTable.id))
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      return (
        !!session &&
        (session.suspended !== null ||
          session.desired === true ||
          session.execution === "recovery_needed" ||
          session.imported !== null)
      )
    })
    const requireRecovered = Effect.fn("SessionQueue.requireRecovered")(function* (sessionID: SessionSchema.ID) {
      if (yield* recovering(sessionID))
        return yield* fail(
          "Native Session recovery is required; queue controls do not certify unfinished execution safe",
        )
    })
    const wake = Effect.fn("SessionQueue.wake")(function* (
      sessionID: SessionSchema.ID,
      mode?: SessionInbox.Promotable,
    ) {
      yield* SessionRetirement.assertOpen(db, sessionID)
      if (yield* recovering(sessionID)) {
        yield* store.settle(sessionID, { owner, intent: "", failed: true })
        return
      }
      yield* dispatch.wake(sessionID, mode)
    })
    const fenceGuard = (sessionID: SessionSchema.ID, epoch: number, active?: string) =>
      SessionRetirement.assertOpen(db, sessionID).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const current = state(sessionID)
            return current.epoch === epoch && current.active === active
              ? Effect.void
              : fail("Native execution intent changed during queue preparation")
          }),
        ),
      )
    const materializer = <A>(
      sessionID: SessionSchema.ID,
      effect: (service: SessionQueueMaterializer.Interface) => Effect.Effect<A, unknown>,
    ) =>
      Effect.gen(function* () {
        const session = yield* sessions.get(sessionID)
        if (!session) return yield* new SessionQueueStore.Error({ code: "not-found", message: "Session not found" })
        return yield* SessionQueueMaterializer.Service.use(effect).pipe(
          instances.provide(session),
          Effect.mapError((error) =>
            error instanceof SessionQueueStore.Error || error instanceof RuntimeDrainingError
              ? error
              : new SessionQueueStore.Error({
                  code: "bad-request",
                  message: error instanceof Error ? error.message : String(error),
                }),
          ),
        )
      })
    const collision = Effect.fn("SessionQueue.collision")(function* (id: SessionMessage.ID) {
      const message = yield* db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.id, id))
        .get()
        .pipe(Effect.orDie)
      const pending = yield* db
        .select({ id: SessionInboxTable.id })
        .from(SessionInboxTable)
        .where(eq(SessionInboxTable.id, id))
        .get()
        .pipe(Effect.orDie)
      if (message || pending)
        return yield* fail("Deterministic queue message identity collides with existing native input")
    })
    const detach = Effect.fn("SessionQueue.detach")(function* (scope: Scope, id: SessionMessage.ID) {
      const attached = yield* SessionInbox.find(db, id)
      if (!attached || attached.sessionID !== scope.sessionID || attached.delivery !== "steer")
        return yield* fail("Queue association is no longer an attached pending steer")
      return [SessionEvent.InboxCancelled, { sessionID: scope.sessionID, inboxID: id }] as const
    })
    const prepare = Effect.fn("SessionQueue.prepareClaim")(function* (
      scope: Scope,
      fence: Fence,
      entry: SessionQueue.Entry,
      row: Effect.Success<ReturnType<typeof store.read>>,
      messageID: SessionMessage.ID,
    ) {
      if (row.prepared && !row.scheduled) return row.prepared
      return yield* materializer(scope.sessionID, (service) =>
        service
          .prepare({ entry, messageID, selection: row.selection, scheduled: row.scheduled, cached: row.prepared })
          .pipe(
            Effect.catch((error) =>
              error instanceof SessionQueueMaterializer.Unavailable
                ? store.defer(scope, { ...fence, id: entry.id, reason: error.message }).pipe(Effect.as(undefined))
                : Effect.fail(error),
            ),
          ),
      )
    })
    const prepareVisible = Effect.fn("SessionQueue.prepareVisible")(function* (
      scope: Scope,
      id: string,
      revision: number,
    ) {
      yield* dispatch.awaitPrepared(scope.sessionID)
      const current = state(scope.sessionID)
      const epoch = current.epoch
      const active = current.active
      const guard = fenceGuard(scope.sessionID, epoch, active)
      const fence = { owner, intent: randomUUID() }
      current.operations.add(fence)
      return yield* Effect.gen(function* () {
        yield* guard
        const before = yield* store.read(scope, id)
        if (before.payload.kind === "command") yield* requireRecovered(scope.sessionID)
        const claimed = yield* store.claim(scope, { ...fence, id, revision, delivery: before.delivery })
        if (!claimed) return yield* fail("Another queue preparation owns this Session")
        const nativeID = messageID(scope.sessionID, id, before.attempt)
        yield* collision(nativeID)
        const prepared = yield* prepare(scope, fence, claimed, before, nativeID)
        if (!prepared) return yield* fail("Scheduled selection unavailable")
        yield* guard
        const staged = yield* admission(scope, prepared.kind)
        const prefix: Bus.PublishInput[] = staged?.to
          ? [[SessionEvent.RevertEvent.Committed, { sessionID: scope.sessionID, to: staged.to }]]
          : []
        const events: Bus.PublishInput[] = [
          ...prefix,
          [
            SessionEvent.InboxEnqueued,
            { sessionID: scope.sessionID, inboxID: nativeID, item: { ...prepared.item, delivery: "steer" } },
            {
              commit: (seq) =>
                Effect.gen(function* () {
                  yield* guard
                  yield* store.read(scope, id)
                  yield* enqueued(scope, nativeID, seq)
                  yield* store.stage(scope, { ...fence, id, prepared, messageID: nativeID })
                }).pipe(Effect.orDie),
            },
          ],
        ]
        yield* publish([events[0], ...events.slice(1)], staged?.seq)
      }).pipe(
        Effect.ensuring(
          store
            .settle(scope.sessionID, { ...fence, failed: false })
            .pipe(Effect.ensuring(Effect.sync(() => current.operations.delete(fence)))),
        ),
      )
    })
    const update: Interface["update"] = Effect.fn("SessionQueue.update")(function* (scope, input, options) {
      const mutation = input.mutation
      if (mutation.action === "pause" && !mutation.paused) yield* requireRecovered(scope.sessionID)
      if (mutation.action === "convert" && mutation.delivery === "steer") {
        const before = yield* store.snapshot(scope)
        if (before.revision !== input.revision) return yield* fail("Stale queue revision; refetch before mutating")
        const row = yield* store.read(scope, mutation.id)
        if (row.state !== "pending") return yield* fail("Queue item is no longer pending")
        if (row.delivery !== "steer" || !row.message_id) yield* prepareVisible(scope, row.id, input.revision)
      } else
        yield* Effect.gen(function* () {
          // CAS is checked before deleting a native association and again by the store.
          if ((yield* store.snapshot(scope)).revision !== input.revision)
            return yield* fail("Stale queue revision; refetch before mutating")
          if (mutation.action === "delete" || mutation.action === "convert" || mutation.action === "reconcile") {
            const row = yield* store.read(scope, mutation.id)
            if (mutation.action !== "reconcile" && row.state !== "pending")
              return yield* fail("Queue item is no longer pending")
            if (row.message_id && (mutation.action !== "reconcile" || (yield* SessionInbox.find(db, row.message_id)))) {
              const event = yield* detach(scope, row.message_id)
              yield* publish([[...event, { commit: () => store.update(scope, input).pipe(Effect.orDie) }]])
              return
            }
          }
          yield* store.update(scope, input)
        })
      if (
        options?.wake !== false &&
        ((mutation.action === "convert" && mutation.delivery === "steer") ||
          (mutation.action === "pause" && !mutation.paused))
      )
        yield* wake(scope.sessionID, mutation.action === "convert" ? "steer" : "input")
    })
    const eligible: Interface["eligible"] = Effect.fn("SessionQueue.eligible")(function* (sessionID, mode) {
      if (yield* SessionRetirement.blockingRoot(db, sessionID)) return false
      const snapshot = yield* store.snapshot(yield* scopeFor(sessionID))
      if (snapshot.items.some((entry) => entry.state === "claimed" || entry.effect === "unconfirmed")) return false
      const current = state(sessionID)
      if (current.active && current.held === current.active) return false
      return snapshot.items.some(
        (entry) =>
          entry.state === "pending" &&
          (entry.delivery === "steer"
            ? !snapshot.blocked &&
              !(current.recovery && (entry.payload.kind === "command" || entry.payload.kind === "shell"))
            : mode === "input" &&
              !current.recovery &&
              (current.flush?.has(entry.id) || (!snapshot.paused && !snapshot.blocked))),
      )
    })
    const boundary: Interface["boundary"] = Effect.fn("SessionQueue.boundary")(function* (
      sessionID,
      mode,
      checkpoint = Effect.void,
      execution,
    ) {
      yield* SessionRetirement.assertOpen(db, sessionID)
      const scope = yield* scopeFor(sessionID)
      const current = state(sessionID)
      if (!(yield* eligible(sessionID, mode))) return { prompt: false, delivered: false }
      if (!current.active) return yield* fail("No native process-local drain owns queue delivery")
      const active = current.active
      const guard = fenceGuard(sessionID, current.epoch, active)
      const fence = { owner, intent: active }
      const snapshot = yield* store.snapshot(scope)
      const steer = snapshot.items.find(
        (entry) =>
          !snapshot.blocked &&
          entry.delivery === "steer" &&
          entry.state === "pending" &&
          !(current.recovery && (entry.payload.kind === "shell" || entry.payload.kind === "command")),
      )
      if (!steer && mode === "steer") return { prompt: false, delivered: false }
      const claimed = yield* store.claim(scope, {
        ...fence,
        delivery: steer ? "steer" : "queue",
        id: steer?.id,
        flush: current.flush,
      })
      if (!claimed) return { prompt: false, delivered: false }
      const row = yield* store.read(scope, claimed.id)
      const nativeID = row.message_id ?? messageID(sessionID, row.id, row.attempt)
      yield* guard
      if (!row.message_id) yield* collision(nativeID)
      const prepared = yield* prepare(scope, fence, claimed, row, nativeID)
      if (!prepared) {
        current.held = active
        return { prompt: false, delivered: false }
      }
      const effect = prepared.kind === "shell" || prepared.kind === "compact" || Boolean(prepared.tasks?.length)
      let rejected = false
      const admit = checkpoint.pipe(
        Effect.tapCause((cause) =>
          Effect.sync(() => {
            if (Cause.hasInterruptsOnly(cause)) rejected = true
          }),
        ),
      )
      yield* materializer(sessionID, (service) =>
        service.execute({
          sessionID,
          messageID: nativeID,
          prepared,
          execution,
          guard,
          commit: (publication) =>
            Effect.gen(function* () {
              yield* guard
              const owned = yield* store.read(scope, row.id)
              if (owned.state !== "claimed" || owned.owner !== owner || owned.intent !== active)
                return yield* fail("Queue reservation changed before delivery")
              if (owned.message_id) {
                const attached = yield* SessionInbox.find(db, nativeID)
                if (
                  !attached ||
                  attached.sessionID !== sessionID ||
                  attached.delivery !== "steer" ||
                  attached.type !== prepared.item.type
                )
                  return yield* fail("Queue input is not attached to its pending native steer")
              } else {
                yield* collision(nativeID)
              }
              const staged = yield* admission(scope, prepared.kind)
              const revert: Bus.PublishInput[] = staged?.to
                ? [[SessionEvent.RevertEvent.Committed, { sessionID, to: staged.to }]]
                : []
              const prefix: Bus.PublishInput[] = owned.message_id
                ? prepared.kind === "shell"
                  ? [yield* detach(scope, nativeID)]
                  : revert
                : prepared.kind === "shell"
                  ? []
                  : [
                      ...revert,
                      [
                        SessionEvent.InboxEnqueued,
                        {
                          sessionID,
                          inboxID: nativeID,
                          item: { ...prepared.item, delivery: claimed.delivery },
                        },
                        { commit: (seq) => enqueued(scope, nativeID, seq).pipe(Effect.orDie) },
                      ],
                    ]
              const last = publication[publication.length - 1]
              const events: Bus.PublishInput[] = [
                ...prefix,
                ...publication.slice(0, -1),
                [
                  last[0],
                  last[1],
                  {
                    ...last[2],
                    commit: (seq) =>
                      Effect.gen(function* () {
                        yield* guard
                        if (last[2]?.commit) yield* last[2].commit(seq)
                        yield* admit
                        yield* store.deliver(scope, { ...fence, id: row.id, messageID: nativeID, prepared, effect })
                      }).pipe(Effect.orDie),
                  },
                ],
              ]
              yield* publish([events[0], ...events.slice(1)], staged?.seq, admit)
              current.flush?.delete(row.id)
              if (current.flush?.size === 0) current.flush = undefined
            }),
          done: effect
            ? guard.pipe(Effect.andThen(store.completeEffect(scope, { ...fence, id: row.id })))
            : Effect.void,
        }),
      ).pipe(
        Effect.onExit(() =>
          // These two preparations only select typed intent. Other kinds can already have
          // external effects, so their interrupted claims retain F006's uncertainty rules.
          rejected && (prepared.kind === "shell" || prepared.kind === "compact")
            ? store.defer(scope, { ...fence, id: row.id, prepared }).pipe(
                Effect.tapCause((cause) =>
                  Effect.sync(() => {
                    current.settlementFailure = cause
                  }),
                ),
                Effect.orDie,
              )
            : Effect.void,
        ),
      )
      return { prompt: prepared.item.type === "user", delivered: true }
    })
    const stop: Interface["stop"] = Effect.fn("SessionQueue.stop")(function* (sessionID) {
      const current = states.get(sessionID)
      if (!current || (!current.active && current.operations.size === 0)) return
      const active = current.active
      current.epoch++
      current.active = undefined
      current.flush = undefined
      if (active) yield* store.settle(sessionID, { owner, intent: active, failed: true })
      yield* Effect.forEach(current.operations, (fence) => store.settle(sessionID, { ...fence, failed: true }), {
        discard: true,
      })
    })
    return Service.of({
      snapshot: (scope) =>
        store
          .snapshot(scope)
          .pipe(
            Effect.andThen(SessionQueueMigration.ensure(db, scope.sessionID)),
            Effect.andThen(store.snapshot(scope)),
          ),
      update: (scope, input, options) =>
        operations.withLock(scope.sessionID)(
          store
            .snapshot(scope)
            .pipe(
              Effect.andThen(SessionQueueMigration.ensure(db, scope.sessionID)),
              Effect.andThen(update(scope, input, options)),
            ),
        ),
      eligible,
      boundary,
      stop,
      bind: (wake, awaitPrepared) =>
        Effect.sync(() => {
          dispatch.wake = wake
          dispatch.awaitPrepared = awaitPrepared ?? (() => Effect.void)
        }),
      submit: (scope, input, options) =>
        SessionRetirement.assertOpen(db, scope.sessionID).pipe(
          Effect.andThen(dispatch.awaitPrepared(scope.sessionID)),
          Effect.andThen(
            operations.withLock(scope.sessionID)(
              Effect.gen(function* () {
                yield* store.snapshot(scope)
                yield* SessionQueueMigration.ensure(db, scope.sessionID)
                const receipt = yield* store.submit(scope, input, undefined, (request) =>
                  materializer(scope.sessionID, (service) => service.check(scope.sessionID, request)),
                )
                if (receipt.state === "pending" && receipt.delivery === "steer" && !receipt.messageID)
                  yield* prepareVisible(scope, receipt.id, (yield* store.snapshot(scope)).revision)
                const row = yield* store.read(scope, receipt.id)
                yield* SessionRetirement.assertOpen(db, scope.sessionID)
                if (options?.wake !== false && receipt.state === "pending")
                  yield* wake(scope.sessionID, receipt.delivery === "steer" ? "steer" : "input")
                return { ...receipt, state: row.state, ...(row.message_id ? { messageID: row.message_id } : {}) }
              }),
            ),
          ),
        ),
      resume: (scope, revision) =>
        operations.withLock(scope.sessionID)(
          Effect.gen(function* () {
            yield* store.snapshot(scope)
            yield* SessionQueueMigration.ensure(db, scope.sessionID)
            const snapshot = yield* store.snapshot(scope)
            if (revision !== undefined && snapshot.revision !== revision)
              return yield* fail("Stale queue revision; refetch before mutating")
            yield* requireRecovered(scope.sessionID)
            yield* SessionRetirement.assertOpen(db, scope.sessionID)
            yield* store.update(scope, { revision: snapshot.revision, mutation: { action: "pause", paused: false } })
            yield* wake(scope.sessionID)
          }),
        ),
      flush: (scope, revision) =>
        operations.withLock(scope.sessionID)(
          Effect.gen(function* () {
            yield* store.snapshot(scope)
            yield* SessionQueueMigration.ensure(db, scope.sessionID)
            const snapshot = yield* store.snapshot(scope)
            if (revision !== undefined && snapshot.revision !== revision)
              return yield* fail("Stale queue revision; refetch before mutating")
            yield* requireRecovered(scope.sessionID)
            yield* SessionRetirement.assertOpen(db, scope.sessionID)
            const current = state(scope.sessionID)
            if (current.flush) return
            current.flush = new Set(
              snapshot.items
                .filter((entry) => entry.state === "pending" && entry.delivery === "queue")
                .map((entry) => entry.id),
            )
            if (current.flush.size === 0) {
              current.flush = undefined
              return
            }
            yield* wake(scope.sessionID)
          }),
        ),
      begin: Effect.fn("SessionQueue.begin")(function* (sessionID, recovery) {
        const current = state(sessionID)
        current.epoch++
        current.active = randomUUID()
        const session = yield* db
          .select({ suspended: SessionTable.time_suspended })
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        current.recovery = recovery === true || (session?.suspended !== null && session?.suspended !== undefined)
        if (current.recovery) {
          current.flush = undefined
          yield* store.settle(sessionID, { owner, intent: "", failed: true })
        }
      }),
      end: Effect.fn("SessionQueue.end")(function* (sessionID, failed, settled = Effect.void) {
        const current = state(sessionID)
        if (current.settlementFailure) return yield* Effect.failCause(current.settlementFailure).pipe(Effect.orDie)
        const active = current.active
        current.epoch++
        current.flush = undefined
        // Keep local ownership visible until terminal publication releases durable suspension.
        yield* (active ? store.settle(sessionID, { owner, intent: active, failed }) : Effect.void).pipe(
          Effect.andThen(settled),
          Effect.ensuring(
            Effect.sync(() => {
              current.active = undefined
            }),
          ),
        )
      }),
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Bus.node, SessionInbox.node, SessionStore.node, Instance.node],
})
