import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { eq } from "drizzle-orm"
import { Agent } from "@opencode/core/agent"
import { Permission } from "@opencode/core/permission"
import { SessionWatchAccess } from "@opencode/core/session/watch-access"
import { SessionWatch } from "@opencode/core/session/watch"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { ManagedCommand } from "@opencode/core/managed-command"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SessionWatchTable } from "@opencode/core/session/watch.sql"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { SessionWatchTool } from "@opencode/core/tool/plugin/session-watch"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const globals = AppNodeBuilder.build(
  LayerNode.group([Session.node, LocationServiceMap.node, Database.node, SessionStore.node, FSUtil.node]),
  [
    offlineModels,
    TestDatabase.replacement,
    SessionExecution.node.replace(SessionExecution.noopLayer),
    Watcher.node.replace(Watcher.configured({ enabled: false })),
    PluginSupervisor.node.replace(Layer.empty),
    Snapshot.node.replace(Snapshot.noopLayer),
  ],
)
const it = testEffect(
  Layer.unwrap(
    Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      return locations.get({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) })
    }),
  ).pipe(Layer.provideMerge(globals)),
)
const watch = "session_watch"
const manage = "session_watch_manage"
const run = (tools: Tool.Interface, sessionID: Session.ID, name: string, input: Record<string, unknown>) =>
  executeTool(tools, { sessionID, ...toolIdentity, call: { type: "tool-call", name, id: "call_watch", input } })

it.live("hides both tools in managed mode and denies stale snapshots and untracked mutations", () =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const managed = ManagedProfile.capture("1", undefined)
    yield* registerToolPlugin(SessionWatchTool.Plugin).pipe(Effect.provideService(ManagedProfile.Policy, managed))
    const names = (yield* tools.list()).map((tool) => tool.name)
    expect(names).not.toContain(watch)
    expect(names).not.toContain(manage)
    yield* registerToolPlugin(SessionWatchTool.Plugin)
    const snapshot = yield* tools.snapshot()
    const sessionID = Session.ID.make("ses_owner")
    for (const name of [watch, manage]) {
      const input = name === watch ? { sessionID: "ses_other" } : { action: "cancel", watchID: "watch_other" }
      const denied = yield* snapshot
        .execute({ sessionID, ...toolIdentity, call: { type: "tool-call", name, input, id: "stale" } })
        .pipe(Effect.provideService(ManagedProfile.Policy, managed), Effect.flip)
      expect(denied.message).toContain("managed")
      expect((yield* run(tools, sessionID, name, input)).error?.message).toContain("tracked")
    }
  }),
)

it.live("persists approvals privately, retries the same call and manages only owned watches", () =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const owner = yield* sessions.create({ location })
    const source = yield* sessions.create({ location })
    const db = (yield* Database.Service).db
    const ownership = yield* SessionExecutionStore.make(db)
    const permit = yield* ownership.begin(owner.id)
    if (!permit) throw new Error("Missing execution permit")
    yield* registerToolPlugin(SessionWatchTool.Plugin).pipe(
      Effect.provide(permissionLayer({ assert: () => Effect.void })),
    )
    const create = run(tools, owner.id, watch, { sessionID: source.id }).pipe(
      Effect.provideService(ManagedCommand.Current, permit),
    )
    const result = yield* create
    expect(result.error).toBeUndefined()
    const watchID = result.output.id
    expect(result.output.scope).toBeUndefined()
    expect((yield* create).output.id).toBe(watchID)
    const row = yield* db.select().from(SessionWatchTable).where(eq(SessionWatchTable.id, watchID)).get()
    if (!row) throw new Error("Missing durable watch")
    expect(JSON.parse(row.scope)).toEqual({
      agent: toolIdentity.agent,
      scopes: [owner, source].map((session) => ({
        sessionID: session.id,
        projectID: session.projectID,
        directory: location.directory,
      })),
      permissions: [
        { action: watch, resource: `observe:${source.id}:${source.projectID}:${location.directory}:local` },
        { action: watch, resource: `deliver:${owner.id}:${owner.projectID}:${location.directory}:local` },
      ],
    })
    const list = yield* run(tools, owner.id, manage, { action: "list" })
    expect(list.output.watches).toEqual([result.output])
    const inspect = { action: "inspect", watchID }
    expect((yield* run(tools, source.id, manage, inspect)).error?.message).toContain("not found")
    expect((yield* run(tools, owner.id, manage, inspect)).output.watch).toEqual(result.output)
    const cancelled = yield* run(tools, owner.id, manage, { action: "cancel", watchID }).pipe(
      Effect.provideService(ManagedCommand.Current, permit),
    )
    expect(cancelled.output.watch.status).toBe("cancelled")
  }),
)

for (const missing of ["archived source", "deleted destination", "unavailable directory"]) {
  it.live(`only the owner can revoke pending and future notices: ${missing}`, () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const owner = yield* sessions.create({ location })
      const other = yield* sessions.create({ location })
      const source = yield* sessions.create({ location })
      const destination = yield* sessions.create({ location })
      const db = (yield* Database.Service).db
      const ownership = yield* SessionExecutionStore.make(db)
      yield* registerToolPlugin(SessionWatchTool.Plugin)
      for (const session of [owner, other]) {
        yield* sessions.setPermissions({
          sessionID: session.id,
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
      }
      const permit = yield* ownership.begin(owner.id)
      const foreign = yield* ownership.begin(other.id)
      if (!permit || !foreign) throw new Error("Missing execution permit")
      const created = yield* run(tools, owner.id, watch, {
        sessionID: source.id,
        destinationID: destination.id,
        mode: "persistent",
      }).pipe(Effect.provideService(ManagedCommand.Current, permit))
      expect(created.error).toBeUndefined()
      const watchID = created.output.id
      const capture = (executionID: string) =>
        SessionWatch.capture(db, { sessionID: source.id, executionID, event: "completed" })
      yield* capture("before")
      if (missing === "archived source")
        yield* db.update(SessionTable).set({ time_archived: 123 }).where(eq(SessionTable.id, source.id))
      if (missing === "deleted destination") yield* db.delete(SessionTable).where(eq(SessionTable.id, destination.id))
      if (missing === "unavailable directory")
        yield* db
          .update(SessionTable)
          .set({ directory: `${location.directory}/missing` })
          .where(eq(SessionTable.id, destination.id))
      const cancel = { action: "cancel", watchID }
      const denied = yield* run(tools, other.id, manage, cancel).pipe(
        Effect.provideService(ManagedCommand.Current, foreign),
      )
      expect(denied.error?.message).toContain("not found")
      const inspect = SessionWatch.manage(db, { ownerID: owner.id, action: "inspect", watchID })
      expect((yield* inspect).notices?.map((notice) => notice.state)).toEqual(["pending"])
      const result = yield* run(tools, owner.id, manage, cancel).pipe(
        Effect.provideService(ManagedCommand.Current, permit),
      )
      expect(result.error).toBeUndefined()
      expect(result.output.watch.status).toBe("cancelled")
      yield* capture("after")
      expect((yield* inspect).notices?.map((notice) => notice.state)).toEqual(["cancelled"])
    }),
  )
}

it.live("durable watch approval survives ask without prompting but not denies or changed placement", () =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const agents = yield* Agent.Service
    const permission = yield* Permission.Service
    yield* agents.transform((editor) =>
      editor.update(toolIdentity.agent, (agent) => {
        agent.permissions.push({ action: "*", resource: "*", effect: "ask" })
      }),
    )
    const owner = yield* sessions.create({ location, permissions: [{ action: "*", resource: "*", effect: "allow" }] })
    const source = yield* sessions.create({ location })
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    const destination = yield* sessions.create({ location: { directory } })
    const db = (yield* Database.Service).db
    const ownership = yield* SessionExecutionStore.make(db)
    const permit = yield* ownership.begin(owner.id)
    if (!permit) throw new Error("Missing execution permit")
    yield* registerToolPlugin(SessionWatchTool.Plugin)
    const result = yield* run(tools, owner.id, watch, { sessionID: source.id, destinationID: destination.id }).pipe(
      Effect.provideService(ManagedCommand.Current, permit),
    )
    expect(result.error).toBeUndefined()
    const row = yield* db.select().from(SessionWatchTable).where(eq(SessionWatchTable.id, result.output.id)).get()
    if (!row) throw new Error("Missing durable watch")
    const check = SessionWatchAccess.allowed(db, row)
    yield* sessions.setPermissions({ sessionID: owner.id, permissions: [] })
    expect(yield* check).toBe(true)
    expect(yield* permission.forSession(owner.id)).toEqual([])
    expect(
      yield* check.pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined))),
    ).toBe(false)
    for (const scope of [
      "{",
      JSON.stringify({ ...JSON.parse(row.scope), permissions: [] }),
      row.scope.replace('"build"', '"missing"'),
    ]) {
      expect(yield* SessionWatchAccess.allowed(db, { ...row, scope })).toBe(false)
    }
    for (const rule of [
      { action: watch, resource: `observe:${source.id}:${source.projectID}:${location.directory}:local` },
      { action: watch, resource: `deliver:${destination.id}:${destination.projectID}:${directory}:local` },
      { action: "external_directory", resource: `${directory.replaceAll("\\", "/")}/*` },
    ]) {
      yield* sessions.setPermissions({ sessionID: owner.id, permissions: [{ ...rule, effect: "deny" }] })
      expect(yield* check).toBe(false)
    }
    yield* sessions.setPermissions({ sessionID: owner.id, permissions: [] })
    expect(yield* check).toBe(true)
    yield* db.update(SessionTable).set({ directory: location.directory }).where(eq(SessionTable.id, destination.id))
    expect(yield* check).toBe(false)
    yield* db.update(SessionTable).set({ directory }).where(eq(SessionTable.id, destination.id))
    expect(yield* check).toBe(true)
    yield* db.update(SessionTable).set({ time_archived: 123 }).where(eq(SessionTable.id, source.id))
    expect(yield* check).toBe(false)
    expect(yield* permission.forSession(owner.id)).toEqual([])
  }),
)

it.live("approves exact external observation and local delivery, then rechecks the source", () =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const owner = yield* sessions.create({ location })
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    const source = yield* sessions.create({ location: { directory } })
    const db = (yield* Database.Service).db
    const ownership = yield* SessionExecutionStore.make(db)
    const permit = yield* ownership.begin(owner.id)
    if (!permit) throw new Error("Missing execution permit")
    const approvals: string[] = []
    yield* registerToolPlugin(SessionWatchTool.Plugin).pipe(
      Effect.provide(
        permissionLayer({
          assert: (request) =>
            Effect.gen(function* () {
              expect(request.sessionID).toBe(owner.id)
              approvals.push(`${request.action}/${request.resources.join()}`)
              if (request.resources[0]?.startsWith("deliver:"))
                yield* db
                  .update(SessionTable)
                  .set({ time_archived: 123 })
                  .where(eq(SessionTable.id, source.id))
                  .pipe(Effect.orDie)
            }),
        }),
      ),
    )
    const result = yield* run(tools, owner.id, watch, { sessionID: source.id }).pipe(
      Effect.provideService(ManagedCommand.Current, permit),
    )
    expect(approvals).toEqual([
      `external_directory/${directory.replaceAll("\\", "/")}/*`,
      `${watch}/observe:${source.id}:${source.projectID}:${directory}:local`,
      `${watch}/deliver:${owner.id}:${owner.projectID}:${location.directory}:local`,
    ])
    expect(result.error?.message).toContain("archived")
  }),
)
