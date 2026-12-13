import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Context, Deferred, Effect, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Agent } from "@opencode/core/agent"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { SessionQueueRuntime } from "@opencode/core/session/queue-runtime"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { Snapshot } from "@opencode/core/snapshot"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { TestDatabase } from "./lib/database"
import { Location } from "@opencode/core/location"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { ManagedCommand } from "@opencode/core/managed-command"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { Session } from "@opencode/core/session"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Tool } from "@opencode/core/tool"
import { SessionControlTool } from "@opencode/core/tool/plugin/session-control"
import { Wildcard } from "@opencode/core/util/wildcard"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const globals = AppNodeBuilder.build(
  LayerNode.group([
    Bus.node,
    Job.node,
    SessionQueueRuntime.node,
    Session.node,
    LocationServiceMap.node,
    Database.node,
    SessionStore.node,
    SessionExecution.node,
    SessionInbox.node,
    SessionSearch.node,
    FSUtil.node,
  ]),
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
      const dir = yield* tmpdirScoped()
      return locations.get({ directory: AbsolutePath.make(dir.path) })
    }),
  ).pipe(Layer.provideMerge(globals)),
)
const managed = ManagedProfile.capture("1", undefined)
const name = "session_control"
const run = (tools: Tool.Interface, sessionID: Session.ID, input: Record<string, unknown>) =>
  executeTool(tools, { sessionID, ...toolIdentity, call: { type: "tool-call", name, id: "call_control", input } })

it.live("hides managed control and refuses managed invocation of a previously registered tool", () =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    yield* registerToolPlugin(SessionControlTool.Plugin).pipe(Effect.provideService(ManagedProfile.Policy, managed))
    expect((yield* tools.list()).some((tool) => tool.name === name)).toBe(false)
    yield* registerToolPlugin(SessionControlTool.Plugin)
    expect((yield* tools.list()).some((tool) => tool.name === name)).toBe(true)
    const id = Session.ID.make("ses_controller")
    const snapshot = yield* tools.snapshot()
    const denied = yield* snapshot
      .execute({
        sessionID: id,
        ...toolIdentity,
        call: { type: "tool-call", name, id: "stale", input: { action: "status", sessionID: id } },
      })
      .pipe(Effect.provideService(ManagedProfile.Policy, managed), Effect.flip)
    expect(denied.message).toContain("managed")
    expect((yield* run(tools, id, { action: "create" })).error?.message).toContain("tracked")
    expect((yield* run(tools, id, { action: "cancel", sessionID: id })).error?.message).toContain("itself")
  }),
)

it.live("routes tracked creation to the approved directory, retaining the original key on retry", () =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const caller = yield* sessions.create({ location })
    const db = (yield* Database.Service).db
    const ownership = yield* SessionExecutionStore.make(db)
    const permit = yield* ownership.begin(caller.id)
    if (!permit) throw new Error("Missing execution permit")
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    const approvals: string[] = []
    yield* registerToolPlugin(SessionControlTool.Plugin).pipe(
      Effect.provide(
        permissionLayer({
          assert: (request) =>
            Effect.sync(() => {
              approvals.push(`${request.action}/${request.resources.join()}`)
              expect(request.save).toEqual(request.resources)
            }),
        }),
      ),
    )
    const create = (requestID?: string) =>
      run(tools, caller.id, { action: "create", directory, ...(requestID ? { requestID } : {}) }).pipe(
        Effect.provideService(ManagedCommand.Current, permit),
      )
    const first = yield* create("stable")
    expect(first.error).toBeUndefined()
    const target = yield* sessions.get(first.output.sessionID)
    expect(target.location.directory).toBe(directory)
    expect((yield* create("stable")).output.sessionID).toBe(target.id)
    const expected = [
      `session_control/create:${caller.id}:${caller.projectID}:${location.directory}:local`,
      `external_directory/${directory.replaceAll("\\", "/")}/*`,
      `session_control/create:${directory}`,
      `session_control/create:${target.projectID}:${directory}:local`,
    ]
    expect(approvals).toEqual([...expected, ...expected])
    const fallback = yield* create()
    expect(fallback.output.sessionID).not.toBe(target.id)
    expect((yield* create()).output.sessionID).toBe(fallback.output.sessionID)
  }),
)

// Windows does not permit these characters in directory names.
if (process.platform !== "win32") {
  it.live("rejects POSIX backslash placements before matching permissions for creation or existing targets", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const caller = yield* sessions.create({ location })
      const directory = AbsolutePath.make((yield* tmpdirScoped("a\\b-")).path)
      const target = yield* sessions.create({ location: { directory } })
      expect(target.location.directory).toBe(directory)
      const database = yield* Database.Service
      const ownership = yield* SessionExecutionStore.make(database.db)
      const permit = yield* ownership.begin(caller.id)
      if (!permit) throw new Error("Missing execution permit")
      const requests: string[] = []
      yield* registerToolPlugin(SessionControlTool.Plugin).pipe(
        Effect.provide(
          permissionLayer({
            assert: (request) =>
              Effect.sync(() => {
                requests.push(...request.resources)
              }),
          }),
        ),
      )
      const create = yield* run(tools, caller.id, { action: "create", directory }).pipe(
        Effect.provideService(ManagedCommand.Current, permit),
      )
      const status = yield* run(tools, caller.id, { action: "status", sessionID: target.id })
      expect(requests).toEqual([])
      expect(create.error?.message).toContain("backslash")
      expect(status.error?.message).toContain("backslash")
    }),
  )

  it.live("literal wildcard directories never grant session or external access to sibling paths", () =>
    Effect.gen(function* () {
      const tools = yield* Tool.Service
      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const caller = yield* sessions.create({ location })
      const database = yield* Database.Service
      const ownership = yield* SessionExecutionStore.make(database.db)
      const permit = yield* ownership.begin(caller.id)
      if (!permit) throw new Error("Missing execution permit")
      const requests: string[] = []
      const saved: string[] = []
      yield* registerToolPlugin(SessionControlTool.Plugin).pipe(
        Effect.provide(
          permissionLayer({
            assert: (request) =>
              Effect.sync(() => {
                requests.push(...request.resources)
                saved.push(...(request.save ?? []))
              }),
          }),
        ),
      )
      const leaks: string[] = []
      for (const mark of ["*", "?"]) {
        const directory = (yield* tmpdirScoped(`literal-${mark}-`)).path
        const sibling = directory.replace(`literal-${mark}-`, "literal-x-")
        const created = yield* run(tools, caller.id, {
          action: "create",
          directory,
          requestID: `literal-${mark}`,
        }).pipe(Effect.provideService(ManagedCommand.Current, permit))
        expect(created.error).toBeUndefined()
        const target = yield* sessions.get(created.output.sessionID)
        expect(target.location.directory).toBe(AbsolutePath.make(directory))
        expect((yield* run(tools, caller.id, { action: "status", sessionID: target.id })).status).toBe("completed")
        const placements = requests.filter((resource) => resource.includes(directory))
        expect(placements).toEqual([
          `${directory}/*`,
          `create:${directory}`,
          `create:${target.projectID}:${directory}:local`,
          `${directory}/*`,
          `status:${target.id}:${target.projectID}:${directory}:local`,
        ])
        for (const resource of placements) {
          if (saved.some((pattern) => Wildcard.match(resource.replace(directory, sibling), pattern)))
            leaks.push(resource)
        }
      }
      expect(leaks).toEqual([])
    }),
  )
}

const fixtureModel = Effect.gen(function* () {
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(Agent.defaultID, (agent) => {
      agent.model = { providerID: Provider.ID.make("fixture"), id: Model.ID.make("chat") }
    }),
  )
  const providers = yield* Provider.Service
  yield* providers.transform((editor) =>
    editor.models.update(Provider.ID.make("fixture"), Model.ID.make("chat"), (info) => {
      info.variants = []
    }),
  )
})

it.live("tracked prompt and steer retries recheck changed caller grants and preserve the original admissions", () =>
  Effect.gen(function* () {
    yield* fixtureModel
    const tools = yield* Tool.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const caller = yield* sessions.create({ location })
    const target = yield* sessions.create({ location })
    const database = yield* Database.Service
    const ownership = yield* SessionExecutionStore.make(database.db)
    const permit = yield* ownership.begin(caller.id)
    if (!permit) throw new Error("Missing execution permit")
    yield* registerToolPlugin(SessionControlTool.Plugin)
    const grant = (action: string, effect: "allow" | "deny") =>
      sessions.setPermissions({
        sessionID: caller.id,
        permissions: [
          { action: name, resource: "*", effect: "deny" },
          { action: name, resource: `${action}:${target.id}:${target.projectID}:${location.directory}:local`, effect },
        ],
      })
    const ids = []
    for (const action of ["prompt", "steer"]) {
      const submit = (prompt = action) =>
        run(tools, caller.id, { action, sessionID: target.id, requestID: action, prompt, model: "fixture/chat" }).pipe(
          Effect.provideService(ManagedCommand.Current, permit),
        )
      yield* grant(action, "allow")
      const first = yield* submit()
      expect(first.error).toBeUndefined()
      expect(first.output).toMatchObject({ accepted: true, requestID: action, sessionID: target.id })
      ids.push(first.output.messageID)
      yield* grant(action, "deny")
      const denied = yield* submit()
      expect(denied.status).toBe("error")
      expect(denied.output).toBeUndefined()
      yield* grant(action, "allow")
      expect((yield* submit()).output).toMatchObject({
        accepted: true,
        replay: true,
        messageID: first.output.messageID,
      })
      expect((yield* submit("changed")).error?.message).toContain("Conflicting")
    }
    const pending = yield* sessions.inbox(target.id)
    expect(pending.map((item) => item.id)).toEqual(ids)
    expect(pending.map((item) => item.delivery)).toEqual(["queue", "steer"])
  }),
)

it.live("controller Stop preserves admitted work and replaying cancellation spares a replacement execution", () =>
  Effect.gen(function* () {
    yield* fixtureModel
    const tools = yield* Tool.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const caller = yield* sessions.create({ location, permissions: [{ action: name, resource: "*", effect: "allow" }] })
    const target = yield* sessions.create({ location })
    const started = yield* Deferred.make<void>()
    const replacement = yield* Deferred.make<void>()
    const ready = yield* Deferred.make<SessionExecutionStore.Permit>()
    const resumed = yield* Deferred.make<SessionExecutionStore.Permit>()
    const runner = SessionRunner.Service.of({
      drain: (input) =>
        Effect.gen(function* () {
          if (!input.execution?.managed) return yield* Effect.die("Untracked drain")
          yield* input.execution.prepare(Effect.void)
          yield* input.execution.ready
          if (input.sessionID === caller.id) {
            if (!(yield* Deferred.succeed(ready, input.execution.managed)))
              yield* Deferred.succeed(resumed, input.execution.managed)
          } else if (!(yield* Deferred.succeed(started, undefined))) yield* Deferred.succeed(replacement, undefined)
          return yield* Effect.never
        }),
    })
    const services = Context.add(yield* Effect.context<Instance.Services>(), SessionRunner.Service, runner)
    const context = yield* Layer.build(
      SessionExecution.layer.pipe(
        Layer.provide(
          Layer.succeed(Instance.Service, Instance.Service.of({ provide: () => Effect.provide(services) })),
        ),
      ),
    )
    const execution = Context.get(context, SessionExecution.Service)
    yield* registerToolPlugin(SessionControlTool.Plugin).pipe(Effect.provide(context))
    yield* execution.resume(caller.id).pipe(Effect.forkScoped)
    const permit = yield* Deferred.await(ready)
    const submit = (claim: SessionExecutionStore.Permit, input: Record<string, unknown>) =>
      run(tools, caller.id, { sessionID: target.id, ...input }).pipe(
        Effect.provideService(ManagedCommand.Current, claim),
      )
    const prompt = { action: "prompt", prompt: "stay", model: "fixture/chat", requestID: "stay" }
    const first = yield* submit(permit, prompt)
    expect(first.error).toBeUndefined()
    yield* Deferred.await(started)
    const generation = yield* execution.controlGeneration(target.id)
    expect(generation).toBeDefined()
    const steer = { action: "steer", prompt: "adjust", model: "fixture/chat", requestID: "adjust" }
    const second = yield* submit(permit, steer)
    expect(second.output).toMatchObject({ accepted: true, action: "steer" })
    const pending = [first.output.messageID, second.output.messageID]
    yield* execution.interrupt(caller.id)
    yield* execution.awaitIdle(caller.id)
    expect(yield* execution.controlGeneration(target.id)).toBe(generation)
    expect((yield* sessions.inbox(target.id)).map((item) => item.id)).toEqual(pending)
    expect((yield* submit(permit, prompt)).error?.message).toContain("tracked")
    yield* execution.resume(caller.id).pipe(Effect.forkScoped)
    const next = yield* Deferred.await(resumed)
    expect((yield* submit(next, prompt)).output).toMatchObject({ replay: true, messageID: first.output.messageID })
    expect((yield* submit(next, steer)).output).toMatchObject({ replay: true, messageID: second.output.messageID })
    expect((yield* sessions.inbox(target.id)).map((item) => item.id)).toEqual(pending)
    const cancel = { action: "cancel", requestID: "stop" }
    expect((yield* submit(next, cancel)).output).toMatchObject({ cancellation: "applied" })
    yield* execution.awaitIdle(target.id)
    yield* execution.resume(target.id).pipe(Effect.forkScoped)
    yield* Deferred.await(replacement)
    const current = yield* execution.controlGeneration(target.id)
    expect(current).toBeDefined()
    expect(current).not.toBe(generation)
    expect((yield* submit(next, cancel)).output).toMatchObject({ cancellation: "applied" })
    expect(yield* execution.controlGeneration(target.id)).toBe(current)
    yield* execution.interrupt(target.id)
    yield* execution.interrupt(caller.id)
  }),
)

it.live("reads exclusive owned pages newest first with bounded previews", () =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const sessions = yield* Session.Service
    const db = (yield* Database.Service).db
    const location = yield* Location.Service
    const caller = yield* sessions.create({ location })
    const target = yield* sessions.create({ location })
    yield* registerToolPlugin(SessionControlTool.Plugin).pipe(
      Effect.provide(permissionLayer({ assert: () => Effect.void })),
    )
    yield* db.insert(SessionMessageTable).values(
      Array.from({ length: 13 }, (_, seq) => ({
        session_id: seq === 0 ? caller.id : target.id,
        id: SessionMessage.ID.make(`msg_control_${seq}`),
        type: "user" as const,
        seq,
        time_created: 100,
        time_updated: 100,
        data: { text: "x".repeat(4000), time: { created: 100 } },
      })),
    )
    const input = { action: "read", sessionID: target.id }
    const first = yield* run(tools, caller.id, input)
    expect(first.status).toBe("completed")
    expect(first.output.items).toHaveLength(10)
    expect(first.output.items[0].id).toBe("msg_control_12")
    expect(first.output.items[0].text).toHaveLength(2000)
    expect(first.output.next).toBe("msg_control_3")
    const second = yield* run(tools, caller.id, { ...input, before: first.output.next })
    expect(second.output.items.map((row: { id: string }) => row.id)).toEqual(["msg_control_2", "msg_control_1"])
    expect(second.output.more).toBe(false)
    expect((yield* run(tools, caller.id, { ...input, before: "msg_control_0" })).status).toBe("error")
    expect((yield* run(tools, caller.id, { ...input, limit: 21 })).status).toBe("error")
  }),
)

it.live("checks the caller's exact resource on every call and refuses a target archived during approval", () =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const db = (yield* Database.Service).db
    const caller = yield* sessions.create({ location })
    const target = yield* sessions.create({ location })
    const approvals: string[] = []
    yield* registerToolPlugin(SessionControlTool.Plugin).pipe(
      Effect.provide(
        permissionLayer({
          assert: (request) =>
            Effect.gen(function* () {
              expect(request.sessionID).toBe(caller.id)
              expect(request.action).toBe(name)
              approvals.push(...request.resources)
              if (approvals.length === 2)
                yield* db
                  .update(SessionTable)
                  .set({ time_archived: 123 })
                  .where(eq(SessionTable.id, target.id))
                  .pipe(Effect.orDie)
            }),
        }),
      ),
    )
    const input = { action: "status", sessionID: target.id }
    const result = yield* run(tools, caller.id, input)
    expect(result.output).toMatchObject({ sessionID: target.id, execution: null, queue: { pending: 0 } })
    expect((yield* run(tools, caller.id, input)).error?.message).toContain("archived")
    const key = `status:${target.id}:${location.project.id}:${location.directory}:local`
    expect(approvals).toEqual([key, key])
  }),
)
