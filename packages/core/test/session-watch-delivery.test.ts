import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { eq, sql } from "drizzle-orm"
import { Bus } from "@opencode/core/bus"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionExecutionTable } from "@opencode/core/session/execution/sql"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionQueueControlTable } from "@opencode/core/session/queue.sql"
import { SessionInboxTable, SessionMessageTable } from "@opencode/core/session/sql"
import { SessionWatch } from "@opencode/core/session/watch"
import { SessionWatchAccess } from "@opencode/core/session/watch-access"
import { SessionWatchDelivery } from "@opencode/core/session/watch-delivery"
import { SessionWatchNoticeTable } from "@opencode/core/session/watch.sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"

const native = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Session.node, LocationServiceMap.node, Database.node, SessionInbox.node, SessionExecution.node]),
    [
      offlineModels,
      TestDatabase.replacement,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      PluginSupervisor.node.replace(Layer.empty),
      Plugin.node.replace(
        Layer.mock(Plugin.Service, { awaitActivation: Effect.die(new Error("synthetic setup failure")) }),
      ),
    ],
  ),
)

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Session.node, LocationServiceMap.node, Database.node, SessionInbox.node, Bus.node]),
    [
      offlineModels,
      TestDatabase.replacement,
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      PluginSupervisor.node.replace(Layer.empty),
    ],
  ),
)

const fixture = Effect.gen(function* () {
  const database = yield* Database.Service
  const db = database.db
  const sessions = yield* Session.Service
  const inbox = yield* SessionInbox.Service
  const locations = yield* LocationServiceMap.Service
  const location = { directory: AbsolutePath.make((yield* tmpdirScoped()).path) }
  const services = yield* locations.contextEffect(location)
  const agents = yield* Agent.Service.pipe(Effect.provide(services))
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("build"), (agent) => {
      agent.permissions.push({ action: "*", resource: "*", effect: "ask" })
    }),
  )
  const owner = yield* sessions.create({ location })
  const source = yield* sessions.create({ location })
  const register = (destination: typeof owner) => {
    const scopes = [destination, source].map((s) => ({
      sessionID: s.id,
      projectID: s.projectID,
      directory: location.directory,
    }))
    const permissions = [
      ...SessionWatchAccess.resources(scopes[0], scopes[1], "observe"),
      ...SessionWatchAccess.resources(scopes[0], scopes[0], "deliver"),
    ]
    return SessionWatch.create(db, {
      ownerID: destination.id,
      destinationID: destination.id,
      sessionID: source.id,
      scope: JSON.stringify({ agent: "build", scopes, permissions }),
      mode: "persistent",
      limit: 64,
    })
  }
  const watch = yield* register(owner)
  expect(yield* SessionWatchAccess.allowed(db, watch)).toBe(true)
  const capture = db.transaction(() =>
    SessionWatch.capture(db, { sessionID: source.id, executionID: "synthetic", event: "completed" }),
  )
  const scope = yield* Effect.scope
  const { sweep } = SessionWatchDelivery.make(db, inbox, scope, locations, () => true, SessionExecution.noop().notify)
  const receipt = () =>
    db.select().from(SessionWatchNoticeTable).where(eq(SessionWatchNoticeTable.watch_id, watch.id)).get()
  return { db, sessions, location, owner, source, capture, sweep, receipt, register }
})

native.live("a denial while waiting for notification admission prevents the watch start", () =>
  Effect.gen(function* () {
    const { db, owner, sessions, capture, receipt } = yield* fixture
    const execution = yield* SessionExecution.Service
    const other = yield* sessions.synthetic({ sessionID: owner.id, text: "hold admission", resume: false })
    const locked = yield* Deferred.make<void>()
    const release = yield* Deferred.make<boolean>()
    const blocker = yield* execution.notify(owner.id, other.id,
      Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkScoped)
    yield* Deferred.await(locked)
    const waiting = yield* Deferred.make<void>()
    const finished = yield* Deferred.make<void>()
    const inbox = yield* SessionInbox.Service
    const scope = yield* Effect.scope
    const locations = yield* LocationServiceMap.Service
    const worker = SessionWatchDelivery.make(db, inbox, scope, locations, () => true, (...args) =>
      Deferred.succeed(waiting, undefined).pipe(
        Effect.andThen(execution.notify(...args)),
        Effect.ensuring(Deferred.succeed(finished, undefined)),
      ),
    )
    yield* capture
    yield* worker.sweep
    yield* Deferred.await(waiting)
    expect((yield* receipt())?.state).toBe("accepted")
    yield* sessions.setPermissions({
      sessionID: owner.id,
      permissions: [{ action: "session_watch", resource: "*", effect: "deny" }],
    })
    yield* Deferred.succeed(release, false)
    yield* Fiber.join(blocker)
    yield* Deferred.await(finished)
    expect((yield* receipt())?.state).toBe("accepted")
    expect(yield* db.select().from(SessionExecutionTable)).toHaveLength(0)
    expect(yield* db.select().from(SessionInboxTable)).toHaveLength(2)
  }),
)

native.live("parked cancellation rolls back on idle capture failure and delivers after commit", () =>
  Effect.gen(function* () {
    const { db, owner, source, receipt } = yield* fixture
    const execution = yield* SessionExecution.Service
    const store = yield* SessionExecutionStore.make(db)
    const permit = yield* store.begin(source.id)
    if (!permit) throw new Error("Missing execution permit")
    yield* store.relinquish(permit)
    yield* SessionWatch.create(db, {
      ownerID: owner.id, destinationID: owner.id, sessionID: source.id,
      scope: "{}", events: ["idle"], delivery: "record",
    })
    yield* db.run(sql`CREATE TRIGGER reject_cancel_idle BEFORE INSERT ON session_watch_notice
      WHEN NEW.event = 'idle' BEGIN SELECT RAISE(FAIL, 'refused idle notice'); END`)
    expect(Exit.isFailure(yield* execution.discardWorker(source.id).pipe(Effect.exit))).toBe(true)
    expect(yield* store.read(source.id)).toMatchObject({ state: "parked", desired_active: true })
    expect(yield* db.select().from(SessionWatchNoticeTable)).toHaveLength(0)
    yield* db.run(sql`DROP TRIGGER reject_cancel_idle`)
    yield* execution.discardWorker(source.id)
    yield* execution.discardWorker(source.id)
    expect(yield* store.read(source.id)).toMatchObject({ state: "cancelled", desired_active: false })
    yield* Effect.gen(function* () {
      while ((yield* receipt())?.state !== "delivered") yield* Effect.yieldNow
    }).pipe(Effect.timeout("5 seconds"))
    yield* execution.awaitIdle(owner.id)
    expect(yield* db.select().from(SessionWatchNoticeTable).orderBy(SessionWatchNoticeTable.event)).toMatchObject([
      { execution_id: permit.id, event: "cancelled", state: "delivered" },
      { execution_id: permit.id, event: "idle", state: "recorded" },
    ])
  }),
)

native.live("postcommit starts only the exact watch input without waking unrelated backlog", () =>
  Effect.gen(function* () {
    const { db, owner, source, sessions, receipt } = yield* fixture
    const execution = yield* SessionExecution.Service
    const other = yield* sessions.synthetic({ sessionID: owner.id, text: "untouched", resume: false })
    yield* execution.resume(source.id).pipe(Effect.exit)
    yield* Effect.gen(function* () {
      while ((yield* receipt())?.state !== "delivered") yield* Effect.yieldNow
    }).pipe(Effect.timeout("5 seconds"))
    yield* execution.awaitIdle(owner.id)
    expect(yield* db.select().from(SessionInboxTable)).toMatchObject([{ id: other.id }])
    expect(yield* receipt()).toMatchObject({ event: "failed", state: "delivered" })
  }),
)

it.live("only the exact committed delivery consumes a watch receipt across two replays", () =>
  Effect.gen(function* () {
    const { db, owner, capture, sweep, receipt } = yield* fixture
    const bus = yield* Bus.Service
    yield* sweep
    expect(yield* receipt()).toBeUndefined()
    yield* capture
    yield* sweep
    const accepted = yield* receipt()
    expect(accepted?.state).toBe("accepted")
    if (!accepted?.message_id) throw new Error("Missing receipt")
    expect(yield* SessionInbox.has(db, owner.id, "input")).toBe(false)
    yield* db.run(
      sql`CREATE TRIGGER reject_watch_message BEFORE INSERT ON session_message BEGIN SELECT RAISE(FAIL, 'refused message'); END`,
    )
    expect(
      Exit.isFailure(
        yield* bus
          .publish(SessionEvent.InboxDelivered, { sessionID: owner.id, inboxID: accepted.message_id })
          .pipe(Effect.exit),
      ),
    ).toBe(true)
    expect((yield* receipt())?.state).toBe("accepted")
    yield* db.run(sql`DROP TRIGGER reject_watch_message`)
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID: owner.id, inboxID: accepted.message_id })
    for (let i = 0; i < 2; i++) {
      yield* capture
      yield* sweep
    }
    expect(yield* receipt()).toMatchObject({ state: "delivered", message_id: accepted.message_id })
    expect(yield* db.select().from(SessionInboxTable)).toHaveLength(0)
    expect(yield* db.select().from(SessionMessageTable)).toMatchObject([{ id: accepted.message_id, type: "synthetic" }])
  }),
)

it.live("a new denial prevents admission and does not wake previously accepted work", () =>
  Effect.gen(function* () {
    const { db, owner, source, sessions, sweep, capture } = yield* fixture
    yield* capture
    yield* sweep
    yield* sessions.setPermissions({
      sessionID: owner.id,
      permissions: [{ action: "session_watch", resource: "*", effect: "deny" }],
    })
    yield* db.transaction(() =>
      SessionWatch.capture(db, { sessionID: source.id, executionID: "second", event: "failed" }),
    )
    const inbox = yield* SessionInbox.Service
    const scope = yield* Effect.scope
    const locations = yield* LocationServiceMap.Service
    const wakes: Session.ID[] = []
    const worker = SessionWatchDelivery.make(
      db,
      inbox,
      scope,
      locations,
      () => true,
      (id) => {
        wakes.push(id)
        return Effect.succeed(false)
      },
    )
    yield* worker.sweep
    expect(wakes).toEqual([])
    expect(yield* db.select().from(SessionWatchNoticeTable).orderBy(SessionWatchNoticeTable.state)).toMatchObject([
      { state: "accepted" },
      { state: "pending" },
    ])
  }),
)

it.live("missing accepted work becomes uncertain, never recreated or inferred from identical text", () =>
  Effect.gen(function* () {
    const { db, owner, capture, sweep, receipt, sessions } = yield* fixture
    yield* capture
    yield* sweep
    const accepted = yield* receipt()
    if (!accepted?.message_id) throw new Error("Missing receipt")
    const removed = yield* db.delete(SessionInboxTable).returning().get()
    if (!removed || !("text" in removed.payload)) throw new Error("Missing synthetic input")
    yield* sessions.synthetic({ sessionID: owner.id, text: removed.payload.text, resume: false })
    yield* sweep
    yield* sweep
    expect(yield* receipt()).toMatchObject({ state: "uncertain" })
    expect(yield* db.select().from(SessionInboxTable)).toHaveLength(1)
  }),
)

it.live("a full blocked page cannot starve the next eligible destination", () =>
  Effect.gen(function* () {
    const { db, sessions, location, register, capture, receipt, sweep } = yield* fixture
    const blocked = yield* sessions.create({ location })
    const watch = yield* register(blocked)
    yield* db.insert(SessionQueueControlTable).values({ session_id: blocked.id, paused: true })
    yield* capture
    const first = yield* db
      .select()
      .from(SessionWatchNoticeTable)
      .where(eq(SessionWatchNoticeTable.watch_id, watch.id))
      .get()
    if (!first) throw new Error("Missing blocked notice")
    yield* db
      .insert(SessionWatchNoticeTable)
      .values(Array.from({ length: 32 }, (_, i) => ({ ...first, id: `!${i}`, execution_id: `blocked-${i}` })))
    yield* sweep
    expect((yield* receipt())?.state).toBe("accepted")
    expect(yield* db.select().from(SessionInboxTable)).toHaveLength(1)
  }),
)
