import { expect } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionInboxTable, SessionMessageTable } from "@opencode/core/session/sql"
import { SessionWatch } from "@opencode/core/session/watch"
import { SessionWatchAccess } from "@opencode/core/session/watch-access"
import { SessionWatchDelivery } from "@opencode/core/session/watch-delivery"
import { SessionWatchNoticeTable } from "@opencode/core/session/watch.sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

testEffect(Layer.empty).live("watch admission and lost delivery ACK survive two SQLite reopens without replay", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const filename = path.join(tmp.path, "watch.sqlite")
    const location = { directory: AbsolutePath.make(tmp.path) }
    const layer = AppNodeBuilder.build(
      LayerNode.group([Session.node, LocationServiceMap.node, Database.node, SessionInbox.node, Bus.node]),
      [
        offlineModels,
        Database.node.replace(Database.configured({ path: filename })),
        SessionExecution.node.replace(SessionExecution.noopLayer),
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        PluginSupervisor.node.replace(Layer.empty),
      ],
    )
    const open = Effect.gen(function* () {
      const { db } = yield* Database.Service
      const inbox = yield* SessionInbox.Service
      const locations = yield* LocationServiceMap.Service
      const services = yield* locations.contextEffect(location)
      const agents = yield* Agent.Service.pipe(Effect.provide(services))
      yield* agents.transform((editor) =>
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.permissions.push({ action: "*", resource: "*", effect: "ask" })
        }),
      )
      const scope = yield* Effect.scope
      const { sweep } = SessionWatchDelivery.make(
        db,
        inbox,
        scope,
        locations,
        () => true,
        SessionExecution.noop().notify,
      )
      const replay = (sessionID: Session.ID) =>
        db
          .transaction(() => SessionWatch.capture(db, { sessionID, executionID: "run", event: "completed" }))
          .pipe(Effect.andThen(sweep))
      return { db, sweep, replay }
    })

    const ids = yield* Effect.gen(function* () {
      const { db, sweep, replay } = yield* open
      const sessions = yield* Session.Service
      const owner = yield* sessions.create({ location })
      const source = yield* sessions.create({ location })
      const scopes = [owner, source].map((s) => ({
        sessionID: s.id,
        projectID: s.projectID,
        directory: location.directory,
      }))
      const permissions = [
        ...SessionWatchAccess.resources(scopes[0], scopes[1], "observe"),
        ...SessionWatchAccess.resources(scopes[0], scopes[0], "deliver"),
      ]
      const input = {
        ownerID: owner.id,
        destinationID: owner.id,
        sessionID: source.id,
        scope: JSON.stringify({ agent: "build", scopes, permissions }),
        mode: "persistent",
      } as const
      const watch = yield* SessionWatch.create(db, input)
      yield* sweep
      expect(yield* db.select().from(SessionWatchNoticeTable)).toEqual([])
      expect(yield* db.select().from(SessionInboxTable)).toEqual([])
      yield* replay(source.id)
      const [notice] = yield* db.select().from(SessionWatchNoticeTable)
      expect(notice).toMatchObject({ watch_id: watch.id, state: "accepted" })
      if (!notice.message_id) throw new Error("Missing accepted watch input")
      // A late subscription must not consume the old event when the writer retries.
      yield* SessionWatch.create(db, input)
      return { source: source.id, owner: owner.id, notice: notice.id, message: notice.message_id }
    }).pipe(Effect.provide(Layer.fresh(layer)), Effect.scoped)

    expect(yield* Effect.promise(() => Bun.file(filename).exists())).toBe(true)
    yield* Effect.gen(function* () {
      const { db, replay } = yield* open
      yield* replay(ids.source)
      expect(yield* db.select().from(SessionWatchNoticeTable)).toMatchObject([
        { id: ids.notice, state: "accepted", message_id: ids.message },
      ])
      expect(yield* db.select().from(SessionInboxTable)).toMatchObject([
        { id: ids.message, session_id: ids.owner, type: "synthetic" },
      ])
      expect(yield* db.select().from(SessionMessageTable)).toEqual([])
      const bus = yield* Bus.Service
      const result = yield* bus
        .publish(SessionEvent.InboxDelivered, { sessionID: ids.owner, inboxID: ids.message })
        .pipe(Effect.andThen(Effect.fail("lost ACK")), Effect.flip)
      expect(result).toBe("lost ACK")
    }).pipe(Effect.provide(Layer.fresh(layer)), Effect.scoped)

    yield* Effect.gen(function* () {
      const { db, replay } = yield* open
      yield* replay(ids.source)
      const notices = yield* db.select().from(SessionWatchNoticeTable)
      expect(notices).toHaveLength(1)
      expect(notices[0]).toMatchObject({ id: ids.notice, state: "delivered", message_id: ids.message })
      expect(yield* db.select().from(SessionInboxTable)).toEqual([])
      const messages = yield* db.select().from(SessionMessageTable)
      expect(messages).toHaveLength(1)
      expect(messages[0]).toMatchObject({ id: ids.message, session_id: ids.owner, type: "synthetic" })
    }).pipe(Effect.provide(Layer.fresh(layer)), Effect.scoped)
  }),
)
