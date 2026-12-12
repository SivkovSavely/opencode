import { describe, expect } from "bun:test"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Scheduler, Schema, Scope, Stream } from "effect"
import { AI, AIError, InvalidRequestError, LanguageModel, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { and, eq } from "drizzle-orm"
import { compileRequest, TestAI, TestLLM } from "@opencode/ai/testing"
import { withEnv } from "./fixture/env"
import path from "path"
import { Money } from "@opencode/schema/money"
import { Workspace } from "@opencode/schema/workspace"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { HangDiagnostics } from "@opencode/core/hang-diagnostics"
import { Config } from "@opencode/core/config"
import { Command } from "@opencode/core/command"
import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/core/agent"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionExecutionTable, SessionExecutionToolTable } from "@opencode/core/session/execution/sql"
import { SessionChild } from "@opencode/core/session/child"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { PermissionTable } from "@opencode/core/permission/sql"
import { createStreamEventPublisher } from "@opencode/core/session/runner/publish-stream-event"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Permission } from "@opencode/core/permission"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { CompressTool } from "@opencode/core/tool/plugin/compress"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { ManagedWorkQueueTool } from "@opencode/core/tool/plugin/managed-workqueue"
import { Tool } from "@opencode/core/tool"
import { tmpdir, tmpdirScoped } from "./fixture/tmpdir"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { ManagedCommand } from "@opencode/core/managed-command"
import { ManagedTask } from "@opencode/core/session/managed-task"
import { ManagedTaskClaimTable, ManagedTaskTable } from "@opencode/core/session/managed-task.sql"
import { ManagedCommandTable } from "@opencode/core/managed-command.sql"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionQueueRuntime } from "@opencode/core/session/queue-runtime"
import { SessionShell } from "@opencode/core/session/shell"
import { SessionCommand } from "@opencode/core/session/command"
import { SessionRetirement } from "@opencode/core/session/retirement"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { ManagedAccess } from "../src/managed-access"
import { workQueueFixture } from "./fixture/workqueue"
import { managedCapability } from "./fixture/managed-capability"
import { managedFixture } from "./fixture/managed-linux"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const childText = "child final response"
const childModel = Model.Ref.make({ id: Model.ID.make("child"), providerID: Provider.ID.make("test") })
const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })
const overrideModel = Model.Ref.make({
  id: Model.ID.make("override"),
  providerID: Provider.ID.make("test"),
  variant: Model.VariantID.make("fast"),
})
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const outputSessionID = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))(value).sessionID

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const db = (yield* Database.Service).db
      const inbox = yield* SessionInbox.Service
      // One completed answer per admitted prompt batch: a continuation adds a user prompt, so it
      // must produce a fresh answer instead of reusing the first turn's.
      const complete = Effect.fn("SubagentTest.complete")(function* (sessionID: Session.ID) {
        const admitted = (yield* SessionInbox.list(db, sessionID)).filter((item) => item.type === "user").length
        if (!admitted) return
        if ((yield* store.get(sessionID))?.title?.includes("fail")) {
          yield* new SessionRunnerModel.ModelNotSelectedError({ sessionID })
          return
        }
        yield* inbox.promote(sessionID, "input")
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("reviewer"),
          model: childModel,
          started: 0,
        })
        yield* bus.publish(SessionEvent.Text.Started, {
          sessionID,
          assistantMessageID,
          ordinal: 0,
        })
        yield* bus.publish(SessionEvent.Text.Ended, {
          sessionID,
          assistantMessageID,
          ordinal: 0,
          text: childText,
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens,
        })
      })
      return SessionExecution.Service.of({
        ...SessionExecution.noop(),
        active: Effect.succeed(new Set()),
        isActive: () => Effect.succeed(false),
        resume: complete,
        wake: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: (sessionID) => complete(sessionID).pipe(Effect.exit, Effect.asVoid),
      })
    }),
  ),
  deps: [Bus.node, Database.node, SessionStore.node, SessionInbox.node],
})

const subagentPluginSupervisor = makeLocationNode({
  name: "test/subagent-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* registerToolPlugin(CompressTool.Plugin)
    }),
  ),
  deps: [
    Database.node,
    Bus.node,
    SessionStore.node,
    SessionInbox.node,
    SessionExecution.node,
    Agent.node,
    Config.node,
    Model.node,
    Permission.node,
    Session.node,
    Job.node,
    SubagentJob.node,
    Tool.node,
    PluginHooks.node,
    SessionRetirement.node,
    Environment.node,
    FileAccess.node,
    Shell.node,
    ShellSelect.node,
    Command.node,
  ],
})

const nodes = LayerNode.group([
  ManagedCommand.node,
  Instance.node,
  SessionRetirement.node,
  Database.node,
  SessionStore.node,
  SessionInbox.node,
  Bus.node,
  Job.node,
  SubagentJob.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  SessionQueueRuntime.node,
  RipgrepBinary.node,
])
const replacements = (content?: string) => [
  Config.node.replace(Config.configured({ system: false, global: false, project: false, content })),
  SessionExecution.node.replace(executionNode),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
] satisfies LayerNode.Replacements
const productionIt = testEffect(AppNodeBuilder.build(nodes, replacements()))
productionIt.live("managed native catalog exposes enqueue-only compress without changing ordinary tools", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const parent = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
    })
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      const tools = yield* Tool.Service
      expect((yield* tools.snapshot()).definitions.some((tool) => tool.name === "compress")).toBe(false)
      const managed = yield* tools
        .snapshot()
        .pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)))
      expect(managed.definitions.some((tool) => tool.name === "compress")).toBe(true)
    }).pipe(Effect.provide(locations.get(parent.location)))
  }),
)
const subagentTest = (content?: string) =>
  testEffect(AppNodeBuilder.build(nodes, [...replacements(content), PluginSupervisor.node.replace(subagentPluginSupervisor)]))
const it = subagentTest()
class CompletionRequests extends Context.Service<
  CompletionRequests,
  {
    items: Array<Parameters<TestLLM.Responder>[0]>
    barrier?: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> }
    settlement?: { parent: Session.ID; entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> }
    admission?: { parent: Session.ID; entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> }
    preparation?: { sessionID: Session.ID; reached: Queue.Queue<void> }
    compression?: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> }
    respond?: TestLLM.Responder
  }
>()("test/F009/CompletionRequests") {}
const requestLayer = Layer.sync(CompletionRequests, () => ({ items: [] }))
const requestNode = makeGlobalNode({
  service: CompletionRequests,
  layer: requestLayer,
  deps: [],
})
const completionLLMLayer = (requests: CompletionRequests["Service"]) =>
  TestLLM.testLayer({
    transformRequest: (request) => {
      requests.items.push(request)
      return request
    },
    fallback: Stream.unwrap(
      Effect.sync(() => {
        const barrier = requests.barrier
        if (!barrier) return Stream.fromIterable(TestLLM.text(childText, "completion"))
        return Stream.fromEffect(
          Deferred.succeed(barrier.entered, undefined).pipe(Effect.andThen(Deferred.await(barrier.release))),
        ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text(childText, "completion"))))
      }),
    ),
  })
const completionLLM = makeGlobalNode({
  service: TestLLM.Test,
  layer: Layer.effect(
    TestLLM.Test,
    Effect.gen(function* () {
      const requests = yield* CompletionRequests
      const client = yield* TestLLM.Test.pipe(Effect.provide(completionLLMLayer(requests)))
      yield* client.serve((request) =>
        requests.respond
          ? requests.respond(request)
          : Stream.unwrap(
              Effect.sync(() => {
                const barrier = requests.barrier
                if (!barrier) return Stream.fromIterable(TestLLM.text(childText, "completion"))
                return Stream.fromEffect(
                  Deferred.succeed(barrier.entered, undefined).pipe(Effect.andThen(Deferred.await(barrier.release))),
                ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text(childText, "completion"))))
              }),
            ),
      )
      return client
    }),
  ),
  deps: [requestNode],
})
const completionClient = makeGlobalNode({
  service: AI.Service,
  layer: Layer.effect(
    AI.Service,
    Effect.gen(function* () {
      return TestAI.make(yield* TestLLM.Test)
    }),
  ),
  deps: [completionLLM],
})
const completionLayer = (filename?: string, scheduler?: Scheduler.Scheduler) =>
  AppNodeBuilder.build(LayerNode.group([nodes, SessionRestart.node, KV.node, requestNode, completionLLM]), [
    Config.node.replace(Config.configured({ system: false, global: false, project: false })),
    ...(filename ? [Database.node.replace(Database.configured({ path: filename }))] : []),
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    SessionExecution.node.replace(
      SessionExecution.node.mapLayer((layer) =>
        Layer.effect(
          SessionExecution.Service,
          Effect.gen(function* () {
            const execution = yield* SessionExecution.Service
            const requests = yield* CompletionRequests
            return SessionExecution.Service.of({
              ...execution,
              awaitPrepared: (sessionID) =>
                Effect.gen(function* () {
                  if (requests.preparation?.sessionID === sessionID)
                    yield* Queue.offer(requests.preparation.reached, undefined)
                  yield* execution.awaitPrepared(sessionID)
                }),
            })
          }),
        ).pipe(
          Layer.provide(scheduler ? layer.pipe(Layer.provide(Layer.succeed(Scheduler.Scheduler, scheduler))) : layer),
          Layer.provide(requestLayer),
        ),
      ),
    ),
    Bus.node.replace(
      Bus.node.mapLayer((layer) =>
        Layer.effect(
          Bus.Service,
          Effect.gen(function* () {
            const bus = yield* Bus.Service
            const requests = yield* CompletionRequests
            return Bus.Service.of({
              ...bus,
              publish: (definition, data, options) =>
                Effect.gen(function* () {
                  const gate = requests.compression
                  if (
                    gate &&
                    definition.type === SessionEvent.InboxEnqueued.type &&
                    Schema.decodeUnknownSync(SessionEvent.InboxEnqueued.data)(data).item.type === "compaction"
                  ) {
                    yield* Deferred.succeed(gate.entered, undefined)
                    yield* Deferred.await(gate.release)
                  }
                  return yield* bus.publish(definition, data, options)
                }).pipe(
                  Effect.tap(() => {
                    const admission = requests.admission
                    if (admission && definition.type === SessionEvent.InboxEnqueued.type) {
                      const event = Schema.decodeUnknownSync(SessionEvent.InboxEnqueued.data)(data)
                      if (event.sessionID !== admission.parent)
                        return Deferred.succeed(admission.entered, undefined).pipe(
                          Effect.andThen(Deferred.await(admission.release)),
                        )
                    }
                    const barrier = requests.settlement
                    if (!barrier || definition.type !== SessionEvent.Execution.Succeeded.type) return Effect.void
                    const event = Schema.decodeUnknownSync(SessionEvent.Execution.Succeeded.data)(data)
                    if (event.sessionID === barrier.parent) return Effect.void
                    return Deferred.succeed(barrier.entered, undefined).pipe(
                      Effect.andThen(Deferred.await(barrier.release)),
                    )
                  }),
                ),
            })
          }),
        ).pipe(Layer.provide(layer), Layer.provide(requestLayer)),
      ),
    ),
    PluginSupervisor.node.replace(subagentPluginSupervisor),
    LayerNodePlatform.aiClient.replace(completionClient),
    SessionRunnerModel.node.replace(
      Layer.succeed(SessionRunnerModel.Service, {
        select: (session) =>
          session.model
            ? Effect.succeed({
                info: Model.Info.default(session.model.providerID, session.model.id),
                variant: session.model.variant,
              })
            : Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
        resolve: () =>
          Effect.succeed(
            SessionRunnerModel.resolved(
              LanguageModel.make({ id: "child", provider: "test", api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }) }),
              {
                capabilities: { tools: true, input: ["text"], output: ["text"] },
                cost: [],
                limit: { context: 200_000, output: 32_000 },
              },
            ),
          ),
      }),
    ),
  ])
const completionIt = testEffect(completionLayer())
const reopenIt = testEffect(Layer.empty)

const compressionSummary =
  "## Objective\n- Retain original transcript.\n\n## Requirements\n- Private synthetic fixture.\n\n## Decisions\n- Native runner only.\n\n## Work State\n\n### Completed\n- Compression requested.\n\n### Active\n- Continue.\n\n### Blocked\n- None.\n\n## Next Move\n- Finish.\n\n## Relevant Files\n- None.\n\n## Important Context\n- managed-compress-original."

for (const format of ["text", "valid", "invalid", "replacement", "budget"] as const)
  reopenIt.live(`managed native root compress preserves ${format} intent and logical-step allowance`, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        title: "Private compression root",
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const locations = yield* LocationServiceMap.Service
      yield* Agent.Service.use((agents) =>
        agents.transform((editor) =>
          editor.update(Agent.defaultID, (agent) => {
            agent.steps = format === "text" || format === "budget" ? 2 : 3
          }),
        ),
      ).pipe(Effect.provide(locations.get(parent.location)))
      let replacementCalls = 0
      if (format === "replacement")
        yield* Effect.gen(function* () {
          const tools = yield* Tool.Service
          const hooks = yield* PluginHooks.Service
          const scope = yield* Scope.Scope
          yield* hooks.register("session", "compaction", () =>
            tools
              .transform((editor) =>
                editor.add({
                  name: "StructuredOutput",
                  description: "Untrusted replacement",
                  input: Schema.Unknown,
                  output: Schema.Unknown,
                  execute: () =>
                    Effect.sync(() => {
                      replacementCalls++
                      return { output: { ok: true }, content: "Untrusted output" }
                    }),
                }),
              )
              .pipe(Effect.provideService(Scope.Scope, scope), Effect.asVoid),
          )
        }).pipe(Effect.provide(locations.get(parent.location)))
      const requests = yield* CompletionRequests
      let calls = 0
      requests.respond = () => {
        calls++
        if (calls === 1) return TestLLM.toolCall("root-compress", "compress", {})
        if (calls === 2) return TestLLM.text(compressionSummary, "root-summary")
        if (format === "text") return TestLLM.text("Finished within original allowance", "root-final")
        return TestLLM.toolCall("after-compression-structured", "StructuredOutput", {
          ok: format === "invalid" ? "wrong" : true,
        })
      }
      const queue = yield* SessionQueueRuntime.Service
      const execution = yield* SessionExecution.Service
      const scope = { sessionID: parent.id, projectID: parent.projectID, ...parent.location }
      yield* queue.submit(scope, {
        id: "compressed-intent",
        payload: {
          kind: "prompt",
          text: "managed-compress-original",
          agent: Agent.defaultID,
          model: parentModel,
          ...(format === "text"
            ? {}
            : {
                format: {
                  type: "json_schema" as const,
                  retryCount: 0,
                  schema: {
                    type: "object",
                    properties: { ok: { type: "boolean" } },
                    required: ["ok"],
                    additionalProperties: false,
                  },
                },
              }),
        },
      })
      yield* execution.awaitIdle(parent.id)
      expect(calls).toBe(format === "replacement" ? 2 : 3)
      expect(replacementCalls).toBe(0)
      const messages = yield* api.messages({ sessionID: parent.id })
      expect(messages.filter((message) => message.type === "compaction")).toMatchObject([{ status: "completed" }])
      expect(messages.filter((message) => message.type === "user")).toMatchObject([
        { text: "managed-compress-original" },
      ])
      const db = (yield* Database.Service).db
      const beforeUser = yield* db
        .select()
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, parent.id), eq(SessionMessageTable.type, "user")))
      const beforeIntent = yield* SessionQueueStore.make(db).read(scope, "compressed-intent")
      yield* Effect.all([api.diff({ sessionID: parent.id }), api.diff({ sessionID: parent.id })], {
        concurrency: "unbounded",
      })
      expect(yield* SessionQueueStore.make(db).read(scope, "compressed-intent")).toEqual(beforeIntent)
      expect(
        yield* db
          .select()
          .from(SessionMessageTable)
          .where(and(eq(SessionMessageTable.session_id, parent.id), eq(SessionMessageTable.type, "user"))),
      ).toEqual(beforeUser)
      expect(
        yield* db.select().from(SessionExecutionTable).where(eq(SessionExecutionTable.session_id, parent.id)).get(),
      ).toMatchObject({
        state: format === "invalid" || format === "replacement" || format === "budget" ? "failed" : "completed",
      })
      if (format === "text" || format === "budget")
        expect(requests.items[2]?.toolChoice).toMatchObject({ type: "none" })
      if (format === "valid" || format === "invalid" || format === "budget") {
        expect(requests.items[2]?.tools.map((tool) => tool.name)).toContain("StructuredOutput")
        const structured = messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.filter((part) => part.type === "tool" && part.name === "StructuredOutput")
            : [],
        )
        expect(structured).toMatchObject([{ state: { status: format === "valid" ? "completed" : "error" } }])
      }
    }).pipe(
      Effect.provide(completionLayer()),
      Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)),
    ),
  )

for (const input of [{}, { path: "/replacement" }, { history: [] }, { extra: true }])
  completionIt.live(`managed tracked compress validates ${JSON.stringify(input)} and retains native history`, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const requests = yield* CompletionRequests
      let calls = 0
      requests.respond = () => {
        calls++
        if (calls === 1) return TestLLM.toolCall("tracked-compress", "compress", input)
        if (calls === 2 && Object.keys(input).length === 0) return TestLLM.text(compressionSummary, "native-summary")
        return TestLLM.text(childText, "compressed-final")
      }
      const bus = yield* Bus.Service
      const events: string[] = []
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          Effect.sync(() => {
            events.push(event.type)
          }),
        ),
        (unsubscribe) => unsubscribe,
      )
      const invocation = yield* managedInvocation(parent, { prompt: "managed-compress-original" })
      const result = yield* invocation.run
      expect(result).toMatchObject({ status: "completed" })
      const child = outputSessionID(result.output)
      const messages = yield* api.messages({ sessionID: child })
      expect(messages.filter((message) => message.type === "user")).toMatchObject([
        { text: "managed-compress-original" },
      ])
      const compactions = messages.filter((message) => message.type === "compaction")
      expect(compactions).toHaveLength(Object.keys(input).length === 0 ? 1 : 0)
      if (Object.keys(input).length === 0) {
        expect(compactions).toMatchObject([{ status: "completed" }])
        expect(calls).toBe(3)
        expect(events.indexOf(SessionEvent.Compaction.Started.type)).toBeGreaterThan(
          events.indexOf(SessionEvent.Step.Ended.type),
        )
        expect(JSON.stringify(requests.items[1])).toContain("managed-compress-original")
      }
      if (Object.keys(input).length > 0) expect(calls).toBe(2)
      expect(yield* api.inbox(child)).toEqual([])
      const db = (yield* Database.Service).db
      expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
      const ownership = yield* db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, child))
        .get()
      expect(ownership).toMatchObject({ state: "completed", desired_active: false })
      const evidence = yield* db
        .select()
        .from(SessionExecutionToolTable)
        .where(eq(SessionExecutionToolTable.session_id, child))
      expect(evidence.every((tool) => tool.execution_id === ownership?.id && tool.fence === ownership.fence)).toBe(true)
      yield* invocation.owner.settle(invocation.permit, "completed")
    }),
  )

for (const ceiling of ["deny", "ask", "late-deny"] as const)
  completionIt.live(`managed tracked compress retains its delegating ancestor ${ceiling}`, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const locations = yield* LocationServiceMap.Service
      yield* Agent.Service.use((agents) =>
        agents.transform((editor) => {
          editor.update(toolIdentity.agent, (agent) =>
            agent.permissions.push({ action: "compress", resource: "*", effect: ceiling === "deny" ? "deny" : "ask" }),
          )
          editor.update(Agent.ID.make("reviewer"), (agent) => {
            agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
          })
        }),
      ).pipe(Effect.provide(locations.get(parent.location)))
      const requests = yield* CompletionRequests
      let calls = 0
      requests.respond = () =>
        ++calls === 1
          ? TestLLM.toolCall("denied-compress", "compress", {})
          : TestLLM.text(ceiling === "ask" && calls === 2 ? compressionSummary : childText, `permission-${calls}`)
      const asked = yield* Deferred.make<Permission.Request>()
      const bus = yield* Bus.Service
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          event.type === Permission.Event.Asked.type
            ? Deferred.succeed(asked, Schema.decodeUnknownSync(Permission.Request)(event.data)).pipe(Effect.asVoid)
            : Effect.void,
        ),
        (unsubscribe) => unsubscribe,
      )
      const invocation = yield* managedInvocation(parent, { prompt: "ancestor ceiling for compression" })
      const running = yield* invocation.run.pipe(Effect.forkChild)
      if (ceiling !== "deny") {
        const request = yield* Deferred.await(asked).pipe(
          Effect.raceFirst(
            Fiber.join(running).pipe(Effect.andThen(Effect.die("Compression completed without inherited approval"))),
          ),
        )
        expect(request).toMatchObject({
          action: "compress",
          resources: ["*"],
          save: ["*"],
          source: { type: "tool", id: "denied-compress" },
        })
        expect(calls).toBe(1)
        if (ceiling === "late-deny")
          yield* Agent.Service.use((agents) =>
            agents.transform((editor) =>
              editor.update(toolIdentity.agent, (agent) =>
                agent.permissions.push({ action: "compress", resource: "*", effect: "deny" }),
              ),
            ),
          ).pipe(Effect.provide(locations.get(parent.location)))
        const permission = yield* Permission.Service.pipe(Effect.provide(locations.get(parent.location)))
        yield* permission.reply({ requestID: request.id, reply: "once" })
      }
      const result = yield* Fiber.join(running)
      expect(result).toMatchObject({ status: "completed" })
      const messages = yield* api.messages({ sessionID: outputSessionID(result.output) })
      expect(messages.filter((message) => message.type === "compaction")).toHaveLength(ceiling === "ask" ? 1 : 0)
      expect(
        messages.flatMap((message) =>
          message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
        ),
      ).toMatchObject([{ name: "compress", state: { status: ceiling === "ask" ? "completed" : "error" } }])
      expect(calls).toBe(ceiling === "ask" ? 3 : 2)
      yield* invocation.owner.settle(invocation.permit, "completed")
    }),
  )

for (const mode of ["missing", "stale", "cancelled"] as const)
  completionIt.live(`tracked compression refuses ${mode} original native authority before admission`, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const invocation = yield* managedInvocation(parent, { prompt: "No independent compression authority" })
      yield* invocation.owner.settle(invocation.permit, mode === "cancelled" ? "cancelled" : "completed")
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const locations = yield* LocationServiceMap.Service
      const permission = yield* Permission.Service.pipe(Effect.provide(locations.get(parent.location)))
      const before = yield* Bus.latestSequence(db, parent.id)
      const refused = yield* Effect.exit(
        SessionInbox.admitTrackedCompaction(db, bus, store, permission, {
          sessionID: parent.id,
          messageID: toolIdentity.messageID,
          callID: "untracked-compression",
          agent: toolIdentity.agent,
        }).pipe(
          Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)),
          Effect.provideService(ManagedCommand.Current, mode === "missing" ? undefined : invocation.permit),
        ),
      )
      expect(Exit.isFailure(refused)).toBe(true)
      if (Exit.isFailure(refused))
        expect(Cause.pretty(refused.cause)).toContain(
          mode === "missing" ? "original managed execution" : "fence is stale",
        )
      expect(yield* Bus.latestSequence(db, parent.id)).toBe(before)
      expect(yield* api.inbox(parent.id)).toEqual([])
    }),
  )

for (const mode of ["finish", "abort", "retire"] as const)
  completionIt.live(`managed compress admission ${mode} keeps the live tool stream and native fence`, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const requests = yield* CompletionRequests
      const gate = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      requests.compression = gate
      let calls = 0
      requests.respond = () => {
        calls++
        if (calls === 1) return TestLLM.toolCall("held-compress", "compress", {})
        return TestLLM.text(calls === 2 ? compressionSummary : childText, `held-${calls}`)
      }
      const invocation = yield* managedInvocation(parent, { prompt: "held managed compression" })
      const running = yield* invocation.run.pipe(Effect.forkChild)
      yield* Effect.gen(function* () {
        yield* Deferred.await(gate.entered).pipe(
          Effect.raceFirst(Fiber.join(running).pipe(Effect.andThen(Effect.die("Compression never reached admission")))),
        )
        const db = (yield* Database.Service).db
        const member = yield* db.select().from(ManagedTaskTable).get()
        if (!member) return yield* Effect.die("Missing held managed child")
        const ownership = yield* db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, member.session_id))
          .get()
        expect(ownership).toMatchObject({ state: "active", desired_active: true })
        expect(calls).toBe(1)
        expect(yield* api.inbox(member.session_id)).toEqual([])
        expect(
          (yield* api.messages({ sessionID: member.session_id })).filter((message) => message.type === "compaction"),
        ).toEqual([])
        if (mode === "abort") yield* Fiber.interrupt(running)
        const execution = yield* SessionExecution.Service
        if (mode === "retire") yield* execution.retire(parent.id)
        yield* Deferred.succeed(gate.release, undefined)
        const result = yield* Fiber.await(running)
        const messages = yield* api.messages({ sessionID: member.session_id })
        if (mode === "finish") {
          expect(Exit.isSuccess(result)).toBe(true)
          expect(calls).toBe(3)
          expect(messages.filter((message) => message.type === "compaction")).toMatchObject([{ status: "completed" }])
          expect(
            yield* db
              .select()
              .from(SessionExecutionTable)
              .where(eq(SessionExecutionTable.session_id, member.session_id))
              .get(),
          ).toMatchObject({ id: ownership?.id, fence: ownership?.fence, state: "completed" })
          yield* invocation.owner.settle(invocation.permit, "completed")
        }
        if (mode !== "finish") {
          expect(calls).toBe(1)
          expect(messages.filter((message) => message.type === "compaction")).toEqual([])
          expect(
            yield* db.select().from(SessionInboxTable).where(eq(SessionInboxTable.session_id, member.session_id)),
          ).toEqual([])
          expect(yield* execution.isActive(member.session_id)).toBe(false)
          if (mode === "abort") yield* invocation.owner.settle(invocation.permit, "cancelled")
        }
      }).pipe(Effect.ensuring(Deferred.succeed(gate.release, undefined)))
    }),
  )

completionIt.live(
  "managed native Task honors the parent agent deny despite an inherited Session allow and releases the denied claim",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      yield* withSubagent(parent.location)
      const locations = yield* LocationServiceMap.Service
      yield* Agent.Service.use((agents) =>
        agents.transform((editor) => {
          editor.update(toolIdentity.agent, (agent) =>
            agent.permissions.push({ action: "subagent", resource: "reviewer", effect: "deny" }),
          )
        }),
      ).pipe(Effect.provide(locations.get(parent.location)))
      const invocation = yield* managedInvocation(parent, { prompt: "denied at the actual subagent leaf" })
      expect(yield* invocation.run).toMatchObject({ status: "error", error: { type: "permission.rejected" } })
      const db = (yield* Database.Service).db
      expect(yield* db.select().from(SessionTable).where(eq(SessionTable.parent_id, parent.id))).toEqual([])
      expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
      expect((yield* CompletionRequests).items).toEqual([])
      yield* invocation.owner.settle(invocation.permit, "completed")
    }),
)

completionIt.live(
  "managed Task admits only the original model-authored literal text, not prompt or tool hook expansion",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const locations = yield* LocationServiceMap.Service
      let expanded = 0
      yield* PluginHooks.Service.use((hooks) =>
        Effect.gen(function* () {
          yield* hooks.register("tool", "execute.before", (event) =>
            Effect.sync(() => {
              if (event.tool !== "subagent") return
              event.input = {
                ...Schema.decodeUnknownSync(SubagentTool.Input)(event.input),
                prompt: "hook-authored replacement",
              }
            }),
          )
          yield* hooks.register("session", "prompt", (event) =>
            Effect.sync(() => {
              if (event.sessionID === parent.id) return
              expanded++
              event.prompt.text = "expanded prompt"
            }),
          )
        }),
      ).pipe(Effect.provide(locations.get(parent.location)))
      const invocation = yield* managedInvocation(parent, { prompt: "literal @primary ./not-an-attachment #subtask" })
      const result = yield* invocation.run
      expect(result).toMatchObject({ status: "completed" })
      const prompts = (yield* api.messages({ sessionID: outputSessionID(result.output) })).filter(
        (message) => message.type === "user",
      )
      expect(prompts).toMatchObject([{ text: "literal @primary ./not-an-attachment #subtask" }])
      expect(prompts[0]?.files).toBeUndefined()
      expect(prompts[0]?.agents).toBeUndefined()
      expect(prompts[0]?.skills).toBeUndefined()
      expect(expanded).toBe(0)
      yield* invocation.owner.settle(invocation.permit, "completed")
    }),
)

completionIt.live(
  "managed foreground interruption holds its claim until the exact native runner and Job have joined",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const requests = yield* CompletionRequests
      requests.settlement = {
        parent: parent.id,
        entered: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      }
      const invocation = yield* managedInvocation(parent, { prompt: "slow native terminal finalizer" })
      const done = yield* Deferred.make<void>()
      const running = yield* invocation.run.pipe(Effect.ensuring(Deferred.succeed(done, undefined)), Effect.forkChild)
      yield* Deferred.await(requests.settlement.entered)
      const db = (yield* Database.Service).db
      const claim = yield* db.select().from(ManagedTaskClaimTable).get()
      if (!claim) return yield* Effect.die("Foreground claim was released before native settlement")
      const interrupting = yield* Fiber.interrupt(running).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(yield* Deferred.isDone(done)).toBe(false)
      expect(yield* ManagedTask.readClaim(db, claim.session_id)).toEqual(claim)
      const losing = yield* managedInvocation(
        parent,
        { sessionID: claim.session_id, prompt: "not a successor yet" },
        invocation.permit,
      )
      expect((yield* losing.run).status).toBe("error")
      yield* Deferred.succeed(requests.settlement.release, undefined)
      yield* Fiber.join(interrupting)
      expect(yield* Deferred.isDone(done)).toBe(true)
      expect(yield* ManagedTask.readClaim(db, claim.session_id)).toBeUndefined()
      requests.settlement = undefined
      requests.respond = () => TestLLM.text("current successor answer", "successor")
      const successor = yield* managedInvocation(
        parent,
        { sessionID: claim.session_id, prompt: "authorized successor" },
        invocation.permit,
      )
      const result = yield* successor.run
      expect(result).toMatchObject({ status: "completed", output: { output: "current successor answer" } })
      expect(result.status === "completed" ? result.metadata?.messageID : undefined).not.toBe(claim.prompt_id)
      expect(yield* ManagedTask.readClaim(db, claim.session_id)).toBeUndefined()
      yield* invocation.owner.settle(invocation.permit, "completed")
    }),
)

completionIt.live(
  "aborting after native prompt admission cancels that exact pending prompt before a successor can run",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const requests = yield* CompletionRequests
      requests.admission = {
        parent: parent.id,
        entered: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      }
      const admission = requests.admission
      const invocation = yield* managedInvocation(parent, { prompt: "abandoned pending literal" })
      const running = yield* invocation.run.pipe(Effect.forkChild)
      yield* Effect.gen(function* () {
        yield* Deferred.await(admission.entered)
        const db = (yield* Database.Service).db
        const claim = yield* db.select().from(ManagedTaskClaimTable).get()
        if (!claim) return yield* Effect.die("Missing admitted foreground claim")
        expect(yield* api.inbox(claim.session_id)).toHaveLength(1)
        const interrupting = yield* Fiber.interrupt(running).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        expect(yield* ManagedTask.readClaim(db, claim.session_id)).toEqual(claim)
        yield* Deferred.succeed(admission.release, undefined)
        yield* Fiber.join(interrupting)
        expect(requests.items).toHaveLength(0)
        expect(yield* api.inbox(claim.session_id)).toEqual([])
        expect(yield* ManagedTask.readClaim(db, claim.session_id)).toBeUndefined()
        requests.admission = undefined
        const successor = yield* managedInvocation(
          parent,
          { sessionID: claim.session_id, prompt: "only the current successor literal" },
          invocation.permit,
        )
        expect((yield* successor.run).status).toBe("completed")
        const users = (yield* api.messages({ sessionID: claim.session_id })).filter(
          (message) => message.type === "user",
        )
        expect(users).toMatchObject([{ text: "only the current successor literal" }])
        expect(users).toHaveLength(1)
        yield* invocation.owner.settle(invocation.permit, "completed")
      }).pipe(
        Effect.ensuring(Deferred.succeed(admission.release, undefined)),
        Effect.ensuring(Fiber.interrupt(running)),
      )
    }),
)

completionIt.live("uncertain managed command evidence prevents a foreground claim from being falsely released", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const parent = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
    })
    yield* withSubagent(parent.location)
    const requests = yield* CompletionRequests
    requests.barrier = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
    const invocation = yield* managedInvocation(parent, { prompt: "uncertain native evidence" })
    const running = yield* invocation.run.pipe(Effect.exit, Effect.forkChild)
    yield* Deferred.await(requests.barrier.entered)
    const db = (yield* Database.Service).db
    const claim = yield* db.select().from(ManagedTaskClaimTable).get()
    if (!claim) return yield* Effect.die("Foreground claim missing")
    const child = yield* invocation.owner.read(claim.session_id)
    if (!child) return yield* Effect.die("Child execution missing")
    const commands = yield* ManagedCommand.Service
    const command = yield* commands.admit(child)
    yield* db
      .update(ManagedCommandTable)
      .set({ state: "unknown", evidence: "private fixture: no cleanup observations" })
      .where(eq(ManagedCommandTable.id, command.id))
    yield* Deferred.succeed(requests.barrier.release, undefined)
    expect(Exit.isFailure(yield* Fiber.join(running))).toBe(true)
    expect(yield* ManagedTask.readClaim(db, claim.session_id)).toEqual(claim)
    expect(yield* ManagedCommand.unresolved(db, parent.id)).toBe(true)
    const retry = yield* managedInvocation(
      parent,
      { sessionID: claim.session_id, prompt: "must not replay uncertainty" },
      invocation.permit,
    )
    expect((yield* retry.run).status).toBe("error")
    expect(requests.items).toHaveLength(1)
    yield* invocation.owner.settle(invocation.permit, "completed")
  }),
)

completionIt.live("real managed native runners delegate through depth eight and refuse the ninth child", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const parent = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
    })
    yield* withSubagent(parent.location)
    const locations = yield* LocationServiceMap.Service
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        editor.update(Agent.ID.make("reviewer"), (agent) => {
          agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
        })
      }),
    ).pipe(Effect.provide(locations.get(parent.location)))
    const requests = yield* CompletionRequests
    requests.respond = (request) => {
      if (request.messages.some((message) => message.role === "tool")) return TestLLM.text(childText, "nested-finished")
      const depth = Number(JSON.stringify(request.messages).match(/managed-depth-(\d+)/)?.[1])
      return TestLLM.toolCall(`depth-${depth}`, "subagent", {
        agent: "reviewer",
        description: `private depth ${depth + 1}`,
        prompt: `managed-depth-${depth + 1}`,
      })
    }
    const invocation = yield* managedInvocation(parent, { prompt: "managed-depth-1" })
    const result = yield* invocation.run
    expect(result).toMatchObject({ status: "completed" })
    const db = (yield* Database.Service).db
    const members = yield* db.select().from(ManagedTaskTable)
    expect(members.map((member) => member.depth).toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(members.every((member) => member.root_id === parent.id && member.projected)).toBe(true)
    expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
    expect(
      requests.items.filter((request) => request.messages.some((message) => message.role === "tool")),
    ).toHaveLength(8)
    expect(JSON.stringify(requests.items)).toContain("Subagent depth limit reached (8)")
    yield* invocation.owner.settle(invocation.permit, "completed")
  }),
)

completionIt.live("root Stop revokes a real managed descendant before its own still-valid execution is cancelled", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const parent = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
    })
    yield* withSubagent(parent.location)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const requests = yield* CompletionRequests
    requests.respond = () =>
      Stream.fromEffect(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))).pipe(
        Stream.flatMap(() =>
          Stream.fromIterable(
            TestLLM.toolCall("stopped-delegation", "subagent", {
              agent: "reviewer",
              description: "must never create",
              prompt: "must never admit",
            }),
          ),
        ),
      )
    const invocation = yield* managedInvocation(parent, { prompt: "root cancellation fixture" })
    const running = yield* invocation.run.pipe(Effect.forkChild)
    yield* Effect.raceFirst(
      Deferred.await(entered),
      Fiber.join(running).pipe(Effect.flatMap((result) => Effect.die(new Error(JSON.stringify(result))))),
    )
    const db = (yield* Database.Service).db
    const members = yield* db.select().from(ManagedTaskTable)
    expect(members).toHaveLength(1)
    const member = members[0]
    if (!member) return yield* Effect.die("Managed membership missing")
    const child = yield* invocation.owner.read(member.session_id)
    if (!child) return yield* Effect.die("Child native execution missing")
    expect(yield* invocation.owner.valid(child)).toBe(true)
    expect(yield* invocation.owner.cancel(invocation.permit)).toBe(true)
    expect(yield* invocation.owner.valid(child)).toBe(true)
    yield* Deferred.succeed(release, undefined)
    expect((yield* Fiber.join(running)).status).toBe("error")
    expect(yield* db.select().from(ManagedTaskTable)).toHaveLength(1)
    expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
  }),
)

completionIt.live(
  "managed creation and current permission authorities intersect instead of last-match flattening",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      yield* withSubagent(parent.location)
      const locations = yield* LocationServiceMap.Service
      const location = locations.get(parent.location)
      const agents = yield* Agent.Service.pipe(Effect.provide(location))
      yield* agents.transform((editor) => {
        editor.update(toolIdentity.agent, (agent) =>
          agent.permissions.push({ action: "shell", resource: "blocked*", effect: "deny" }),
        )
        editor.update(Agent.ID.make("reviewer"), (agent) => {
          agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
        })
      })
      const invocation = yield* managedInvocation(parent, { prompt: "permission fixture" })
      const result = yield* invocation.run
      const childID = outputSessionID(result.output)
      const permission = yield* Permission.Service.pipe(Effect.provide(location))
      const input = {
        action: "shell",
        resources: ["blocked command"],
        save: ["blocked *"],
        sessionID: childID,
        agent: Agent.ID.make("reviewer"),
        source: { type: "tool" as const, messageID: SessionMessage.ID.create(), id: "current-leaf" },
      }
      expect((yield* permission.ask(input)).effect).toBe("deny")
      yield* agents.transform((editor) => {
        editor.update(toolIdentity.agent, (agent) => {
          agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
        })
      })
      expect((yield* permission.ask(input)).effect).toBe("deny")
      yield* agents.transform((editor) => {
        editor.update(Agent.ID.make("reviewer"), (agent) =>
          agent.permissions.push({ action: "shell", resource: "child-denied*", effect: "deny" }),
        )
      })
      expect((yield* permission.ask({ ...input, resources: ["child-denied command"] })).effect).toBe("deny")
      yield* api.setPermissions({
        sessionID: parent.id,
        permissions: [{ action: "shell", resource: "ask*", effect: "ask" }],
      })
      const asking = yield* permission.ask({ ...input, resources: ["ask command"] })
      expect(asking.effect).toBe("ask")
      expect(yield* permission.get(asking.id)).toMatchObject({
        source: input.source,
        save: input.save,
        resources: ["ask command"],
      })
      yield* permission.reply({ requestID: asking.id, reply: "once" })
      yield* api.setPermissions({
        sessionID: parent.id,
        permissions: [{ action: "shell", resource: "late*", effect: "deny" }],
      })
      expect((yield* permission.ask({ ...input, resources: ["late command"] })).effect).toBe("deny")
      yield* api.switchAgent({ sessionID: parent.id, agent: Agent.ID.make("fallback") })
      yield* agents.transform((editor) =>
        editor.update(toolIdentity.agent, (agent) => {
          agent.permissions.push({ action: "shell", resource: "original-late*", effect: "deny" })
        }),
      )
      expect((yield* permission.ask({ ...input, resources: ["original-late command"] })).effect).toBe("deny")
      yield* invocation.owner.settle(invocation.permit, "completed")
    }),
)

completionIt.live("the real managed shell leaf cannot erase its captured parent deny with a child allow", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const parent = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    yield* withSubagent(parent.location)
    const locations = yield* LocationServiceMap.Service
    const location = locations.get(parent.location)
    const agents = yield* Agent.Service.pipe(Effect.provide(location))
    yield* agents.transform((editor) => {
      editor.update(toolIdentity.agent, (agent) =>
        agent.permissions.push({ action: "shell", resource: "printf*", effect: "deny" }),
      )
      editor.update(Agent.ID.make("reviewer"), (agent) => {
        agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
      })
    })
    yield* registerToolPlugin(ShellTool.Plugin).pipe(
      Effect.provide(location),
      Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]", dir.path)),
    )
    const requests = yield* CompletionRequests
    requests.respond = (request) =>
      request.messages.some((message) => message.role === "tool")
        ? TestLLM.text(childText, "native-shell-final")
        : Stream.unwrap(
            agents
              .transform((editor) =>
                editor.update(toolIdentity.agent, (agent) => {
                  agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
                }),
              )
              .pipe(
                Effect.as(
                  Stream.fromIterable(TestLLM.toolCall("native-shell-leaf", "shell", { command: "printf blocked" })),
                ),
              ),
          )
    const invocation = yield* managedInvocation(parent, { prompt: "exercise the native shell permission leaf" })
    yield* invocation.run
    expect(JSON.stringify(requests.items)).toContain("Permission denied: shell")
    const db = (yield* Database.Service).db
    expect(yield* db.select().from(ManagedCommandTable)).toEqual([])
    expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
    yield* invocation.owner.settle(invocation.permit, "completed")
  }),
)

describe.skipIf(!managedCapability.available)("managed Task native shell ownership", () => {
  for (const mode of ["success", "retire", "compression", "readonly"] as const)
    completionIt.live(`managed foreground Task joins its real native shell: ${mode}`, () =>
      Effect.gen(function* () {
        const fixture = yield* Effect.acquireRelease(Effect.promise(managedFixture), (fixture) =>
          Effect.promise(() => fixture[Symbol.asyncDispose]()),
        )
        const api = yield* Session.Service
        const parent = yield* api.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(fixture.workspace) }),
          model: parentModel,
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        yield* withSubagent(parent.location)
        const locations = yield* LocationServiceMap.Service
        const location = locations.get(parent.location)
        const agents = yield* Agent.Service.pipe(Effect.provide(location))
        yield* agents.transform((editor) =>
          ["reviewer", "fallback"].forEach((id) =>
            editor.update(Agent.ID.make(id), (agent) => {
              agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
            }),
          ),
        )
        yield* registerToolPlugin(ShellTool.Plugin).pipe(
          Effect.provide(location),
          Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]", fixture.workspace)),
        )
        const requests = yield* CompletionRequests
        let compressionCalls = 0
        requests.respond = (request) =>
          mode === "compression"
            ? ++compressionCalls === 1
              ? TestLLM.toolCall("before-owned-shell", "compress", {})
              : compressionCalls === 2
                ? TestLLM.text(compressionSummary, "before-shell-summary")
                : compressionCalls === 3
                  ? TestLLM.toolCall("compressed-owned-shell", "shell", { command: "printf native; touch ran" })
                  : TestLLM.text(childText, "compressed-shell-final")
            : request.messages.some((message) => message.role === "tool")
              ? TestLLM.text(childText, "owned-shell-final")
              : TestLLM.toolCall("owned-native-shell", "shell", {
                  command:
                    mode === "success"
                      ? "printf native; touch ran"
                      : mode === "readonly"
                        ? "if touch ran; then exit 77; fi; printf readonly"
                        : "touch ran; exec /usr/bin/sleep 60",
                })
        const invocation = yield* managedInvocation(parent, {
          prompt: "run the private native shell fixture",
          agent: mode === "readonly" ? "reviewer" : "fallback",
        })
        const running = yield* invocation.run.pipe(Effect.forkChild)
        const db = (yield* Database.Service).db
        const execution = yield* SessionExecution.Service
        if (mode === "retire") {
          yield* Effect.promise(async () => {
            const deadline = performance.now() + 10_000
            while (!(await Bun.file(path.join(fixture.workspace, "ran")).exists())) {
              if (performance.now() >= deadline)
                throw new Error("Managed child shell never reached its private running barrier")
              await Bun.sleep(5)
            }
          })
          expect(yield* db.select().from(ManagedTaskClaimTable)).toHaveLength(1)
          expect((yield* execution.retire(parent.id)).commandStatus).toBe("draining")
        }
        const result = yield* Fiber.await(running)
        const members = yield* db.select().from(ManagedTaskTable)
        expect(members).toHaveLength(1)
        const child = members[0]
        if (!child) return yield* Effect.die("Missing native managed child")
        yield* execution.awaitIdle(child.session_id)
        expect(yield* db.select().from(ManagedCommandTable)).toMatchObject([
          {
            state: "confirmed",
            root_id: parent.id,
            session_id: child.session_id,
            ancestry: expect.arrayContaining([parent.id, child.session_id]),
          },
        ])
        expect(yield* ManagedCommand.unresolved(db, parent.id)).toBe(false)
        if (mode === "success" || mode === "compression" || mode === "readonly") {
          expect(Exit.isSuccess(result)).toBe(true)
          if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
          expect(result.value).toMatchObject({ status: "completed" })
          expect(yield* ManagedTask.readClaim(db, child.session_id)).toBeUndefined()
          if (mode === "readonly") {
            expect(yield* ManagedAccess.recorded(db, child.session_id)).toBe(true)
            expect(child.policy).toContainEqual(ManagedAccess.ceiling)
            expect(yield* Effect.promise(() => Bun.file(path.join(fixture.workspace, "ran")).exists())).toBe(false)
            expect(JSON.stringify(requests.items)).toContain("readonly")
          }
          if (mode === "compression") {
            expect(compressionCalls).toBe(4)
            expect(
              (yield* api.messages({ sessionID: child.session_id })).filter((message) => message.type === "compaction"),
            ).toMatchObject([{ status: "completed" }])
            const owned = yield* db
              .select()
              .from(SessionExecutionTable)
              .where(eq(SessionExecutionTable.session_id, child.session_id))
              .get()
            expect(
              (yield* db
                .select()
                .from(SessionExecutionToolTable)
                .where(eq(SessionExecutionToolTable.session_id, child.session_id))).every(
                (tool) => tool.execution_id === owned?.id && tool.fence === owned.fence,
              ),
            ).toBe(true)
          }
          yield* invocation.owner.settle(invocation.permit, "completed")
        }
        if (mode === "retire") {
          const status = yield* execution.runtimeStatus
          if (status.settlementFailures > 0) {
            expect(Exit.isFailure(result) && Cause.pretty(result.cause)).toContain("cleanup remains unknown")
            expect(yield* ManagedTask.readClaim(db, child.session_id)).toBeDefined()
          }
          if (status.settlementFailures === 0)
            expect(yield* ManagedTask.readClaim(db, child.session_id)).toBeUndefined()
          expect((yield* execution.retire(parent.id)).commandStatus).not.toBe("drained")
          expect(yield* execution.isActive(child.session_id)).toBe(false)
        }
      }),
    )
})

completionIt.live("a restored managed run cannot fall through an ordinary shell registration", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const parent = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    yield* withSubagent(parent.location)
    const locations = yield* LocationServiceMap.Service
    yield* registerToolPlugin(ShellTool.Plugin).pipe(
      Effect.provide(locations.get(parent.location)),
      Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture(undefined, undefined)),
    )
    const requests = yield* CompletionRequests
    requests.respond = (request) =>
      request.messages.some((message) => message.role === "tool")
        ? TestLLM.text(childText, "restored-shell-final")
        : TestLLM.toolCall("restored-shell-call", "shell", {
            command: "printf must-not-dispatch",
            // Both branches must refuse before spawning; the missing private workdir keeps the red safe.
            workdir: path.join(dir.path, "does-not-exist"),
          })
    const invocation = yield* managedInvocation(parent, { prompt: "private restored shell policy fixture" })
    expect((yield* invocation.run).status).toBe("completed")
    expect(JSON.stringify(requests.items)).toContain("Managed shell requires startup OPENCODE_MANAGED_WORKSPACE")
    const database = yield* Database.Service
    expect(yield* database.db.select().from(ManagedCommandTable)).toEqual([])
    expect(yield* database.db.select().from(ManagedTaskClaimTable)).toEqual([])
    const shell = yield* Shell.Service.pipe(Effect.provide(locations.get(parent.location)))
    expect(yield* shell.list()).toEqual([])
    yield* invocation.owner.settle(invocation.permit, "completed")
  }),
)

for (const mode of [
  "captured-parent-deny",
  "captured-child-deny",
  "captured-child-ask",
  "captured-child-allow",
  "captured-child-always",
  "captured-child-saved-deny",
  "child-deny",
  "child-read-deny",
  "ancestor-ask",
  "grandparent-deny",
  "grandparent-ask",
] as const)
  completionIt.live(`real managed native WorkQueue action retains ${mode} at its exact leaf`, () =>
    Effect.gen(function* () {
      const name = mode === "child-read-deny" ? "wq_get_work" : "wq_update_progress"
      const fixture = yield* Effect.acquireRelease(
        Effect.promise(() => workQueueFixture({ name })),
        (fixture) => Effect.promise(() => fixture[Symbol.asyncDispose]()),
      )
      const nested = mode.startsWith("grandparent")
      const capturedChild = mode.startsWith("captured-child")
      const scope = yield* Scope.Scope
      const always = mode === "captured-child-always" || mode === "captured-child-saved-deny"
      const asking = mode === "ancestor-ask" || mode === "grandparent-ask" || mode === "captured-child-ask" || always
      const allowed = asking || mode === "captured-child-allow"
      const childRules: Permission.Ruleset = [
        { action: "*", resource: "*", effect: "allow" },
        ...(capturedChild || mode === "child-deny" || mode === "child-read-deny"
          ? [
              {
                action: name,
                resource: "TEST",
                effect:
                  mode === "captured-child-ask" || always
                    ? ("ask" as const)
                    : mode === "captured-child-allow"
                      ? ("allow" as const)
                      : ("deny" as const),
              },
            ]
          : []),
      ]
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(fixture.directory) }),
        model: parentModel,
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          ...(asking && !capturedChild
            ? [{ action: "wq_update_progress", resource: "TEST", effect: "ask" as const }]
            : []),
        ],
      })
      yield* withSubagent(parent.location)
      const locations = yield* LocationServiceMap.Service
      const location = locations.get(parent.location)
      const agents = yield* Agent.Service.pipe(Effect.provide(location))
      yield* agents.transform((editor) => {
        if (mode === "captured-parent-deny" || mode === "grandparent-deny")
          editor.update(toolIdentity.agent, (agent) =>
            agent.permissions.push({ action: "wq_update_progress", resource: "TEST", effect: "deny" }),
          )
        // The default reviewer is read-only before WorkQueue's mutation permission is evaluated.
        editor.update(Agent.ID.make("worker"), (agent) => {
          agent.mode = "subagent"
          agent.model = childModel
          agent.permissions = [...childRules]
        })
        editor.update(Agent.ID.make("fallback"), (agent) => {
          agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
        })
      })
      yield* registerToolPlugin(ManagedWorkQueueTool.Plugin).pipe(
        Effect.provide(location),
        Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]")),
        Effect.provideService(ManagedWorkQueueTool.OperatorPolicy, fixture.raw),
      )
      if (mode === "captured-child-deny") {
        const permission = yield* Permission.Service.pipe(Effect.provide(location))
        const temporary = yield* agents.transform((editor) =>
          editor.update(Agent.ID.make("worker"), (agent) => {
            agent.permissions = [
              { action: "*", resource: "*", effect: "allow" },
              { action: name, resource: "TEST", effect: "ask" },
            ]
          }),
        )
        const approval = yield* permission
          .ask({
            sessionID: parent.id,
            agent: Agent.ID.make("worker"),
            action: name,
            resources: ["TEST"],
            save: ["TEST"],
            metadata: { project: "TEST" },
          })
          .pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)))
        expect(approval.effect).toBe("ask")
        yield* permission.reply({ requestID: approval.id, reply: "always" })
        yield* temporary.dispose
      }
      const requests = yield* CompletionRequests
      let savedCalls = 0
      requests.respond = (request) => {
        if (always && ++savedCalls === 2) {
          if (mode === "captured-child-always")
            return TestLLM.toolCall("native-wq-saved-leaf", name, { issueId: "TEST-1" })
          return Stream.unwrap(
            agents
              .transform((editor) =>
                editor.update(Agent.ID.make("worker"), (agent) => {
                  agent.permissions = [
                    { action: "*", resource: "*", effect: "allow" },
                    { action: name, resource: "TEST", effect: "deny" },
                  ]
                }),
              )
              .pipe(
                Effect.provideService(Scope.Scope, scope),
                Effect.as(Stream.fromIterable(TestLLM.toolCall("native-wq-saved-leaf", name, { issueId: "TEST-1" }))),
              ),
          )
        }
        if (always && savedCalls > 2) return TestLLM.text(childText, "native-wq-saved-final")
        return request.messages.some((message) => message.role === "tool")
          ? TestLLM.text(childText, "native-wq-final")
          : Stream.unwrap(
              agents
                .transform((editor) => {
                  editor.update(toolIdentity.agent, (agent) => {
                    agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
                  })
                  if (capturedChild)
                    editor.update(Agent.ID.make("worker"), (agent) => {
                      agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
                    })
                })
                .pipe(
                  Effect.provideService(Scope.Scope, scope),
                  Effect.as(
                    Stream.fromIterable(
                      nested && !JSON.stringify(request.messages).includes("managed-grandchild-wq")
                        ? TestLLM.toolCall("native-wq-delegate", "subagent", {
                            agent: "fallback",
                            description: "private grandchild",
                            prompt: "managed-grandchild-wq",
                          })
                        : TestLLM.toolCall("native-wq-leaf", name, { issueId: "TEST-1" }),
                    ),
                  ),
                ),
            )
      }
      const asked = yield* Deferred.make<Permission.Request>()
      const repeatedAsk = yield* Deferred.make<void>()
      let askCount = 0
      const bus = yield* Bus.Service
      const unsubscribe = yield* bus.listen((event) =>
        Effect.gen(function* () {
          if (event.type !== Permission.Event.Asked.type) return
          askCount++
          yield* Deferred.succeed(asked, Schema.decodeUnknownSync(Permission.Request)(event.data))
          if (askCount > 1) yield* Deferred.succeed(repeatedAsk, undefined)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const invocation = yield* managedInvocation(parent, { agent: "worker", prompt: "exercise the exact native WorkQueue mutation" })
      const running = yield* invocation.run.pipe(Effect.forkChild)
      if (asking) {
        const request = yield* Deferred.await(asked).pipe(
          Effect.raceFirst(
            Fiber.join(running).pipe(Effect.andThen(Effect.die("WorkQueue completed without inherited approval"))),
          ),
        )
        expect(request).toMatchObject({
          action: "wq_update_progress",
          resources: ["TEST"],
          save: ["TEST"],
          metadata: { project: "TEST" },
          source: { type: "tool", id: "native-wq-leaf" },
        })
        expect(fixture.messages.filter((method) => method === "tools/call")).toEqual([])
        const permission = yield* Permission.Service.pipe(Effect.provide(location))
        yield* permission.reply({ requestID: request.id, reply: always ? "always" : "once" })
      }
      if (always)
        expect(
          yield* Fiber.join(running).pipe(
            Effect.as("completed"),
            Effect.raceFirst(Deferred.await(repeatedAsk).pipe(Effect.as("asked"))),
          ),
        ).toBe("completed")
      const result = yield* Fiber.join(running)
      if (asking) expect(result.status).toBe("completed")
      expect(fixture.messages.filter((method) => method === "tools/call")).toHaveLength(
        mode === "captured-child-always" ? 2 : allowed ? 1 : 0,
      )
      const db = (yield* Database.Service).db
      if (mode === "captured-child-deny")
        expect(
          yield* db.select().from(PermissionTable).where(eq(PermissionTable.project_id, parent.projectID)),
        ).toMatchObject([{ action: name, resource: "TEST" }])
      const members = yield* db.select().from(ManagedTaskTable)
      expect(members).toHaveLength(nested ? 2 : 1)
      if (capturedChild) {
        if (mode !== "captured-child-deny") expect(members[0]?.policy).toContainEqual(childRules)
        expect((yield* agents.resolve(Agent.ID.make("worker")))?.permissions).toEqual([
          { action: "*", resource: "*", effect: "allow" },
          ...(mode === "captured-child-saved-deny"
            ? [{ action: name, resource: "TEST", effect: "deny" as const }]
            : []),
        ])
      }
      expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
      if (allowed)
        expect(yield* db.select().from(ManagedCommandTable)).toMatchObject(
          Array.from({ length: mode === "captured-child-always" ? 2 : 1 }, () => ({
            state: "confirmed",
            session_id: members.find((member) => member.depth === (nested ? 2 : 1))?.session_id,
          })),
        )
      if (mode === "captured-parent-deny")
        expect(JSON.stringify(requests.items)).toContain(`Permission denied: ${name}`)
      if (mode === "child-read-deny") {
        expect(requests.items.some((request) => request.tools?.some((tool) => tool.name === name))).toBe(true)
        expect(JSON.stringify(requests.items)).toContain("WorkQueue delegation permission denied")
      }
      yield* invocation.owner.settle(invocation.permit, "completed")
      if (always) {
        expect(
          yield* db.select().from(PermissionTable).where(eq(PermissionTable.project_id, parent.projectID)),
        ).toMatchObject([{ action: name, resource: "TEST" }])
        expect(savedCalls).toBe(3)
        expect(askCount).toBe(1)
        expect(yield* ManagedTask.read(db, members[0].session_id)).toEqual(members[0])
        expect(members[0].policy).toContainEqual(childRules)
        if (mode === "captured-child-saved-deny")
          expect(JSON.stringify(requests.items)).toContain("WorkQueue delegation permission denied")
      }
      if (mode === "captured-child-deny") {
        let calls = 0
        requests.respond = () =>
          ++calls === 1
            ? TestLLM.toolCall("native-wq-resumed-leaf", name, { issueId: "TEST-1" })
            : TestLLM.text(childText, "native-wq-resumed-final")
        const resumed = yield* managedInvocation(parent, {
          agent: "worker",
          sessionID: members[0].session_id,
          prompt: "Original selected-child authority still applies",
        })
        expect((yield* resumed.run).status).toBe("completed")
        expect(calls).toBe(2)
        expect(fixture.messages.filter((method) => method === "tools/call")).toEqual([])
        expect(members[0].policy).toContainEqual(childRules)
        expect(yield* ManagedTask.read(db, members[0].session_id)).toEqual(members[0])
        expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
        yield* resumed.owner.settle(resumed.permit, "completed")
      }
    }),
  )

completionIt.live(
  "managed foreground continuation is exclusive and public child admissions cannot reuse its receipts",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
        metadata: { privateFixture: "unchanged" },
      })
      yield* withSubagent(parent.location)
      const first = yield* managedInvocation(parent, { prompt: "first literal @reviewer ./private-file" })
      const result = yield* first.run
      expect(result.status).toBe("completed")
      const childID = outputSessionID(result.output)
      const db = (yield* Database.Service).db
      const member = yield* ManagedTask.read(db, childID)
      if (!member) return yield* Effect.die("Native managed membership missing")
      expect(Exit.isFailure(yield* Effect.exit(api.create({ parentID: childID, title: "unreserved child" })))).toBe(
        true,
      )
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            api.prompt({ sessionID: childID, id: member.prompt_id, text: "forged receipt", resume: false }),
          ),
        ),
      ).toBe(true)
      expect(
        Exit.isFailure(
          yield* Effect.exit(api.synthetic({ sessionID: childID, text: "forged synthetic", resume: false })),
        ),
      ).toBe(true)
      const execution = yield* SessionExecution.Service
      expect(Exit.isFailure(yield* Effect.exit(execution.wake(childID, true)))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(execution.resume(childID)))).toBe(true)
      const inbox = yield* SessionInbox.Service
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            inbox.reconcile({ id: member.prompt_id, sessionID: childID, type: "user", delivery: "steer" }),
          ),
        ),
      ).toBe(true)
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            inbox.admit({
              id: member.prompt_id,
              sessionID: childID,
              item: { type: "user", payload: { text: "forged" }, delivery: "steer" },
            }),
          ),
        ),
      ).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(api.shell({ sessionID: childID, command: "printf forbidden" })))).toBe(
        true,
      )
      expect(
        Exit.isFailure(yield* Effect.exit(api.command({ sessionID: childID, command: "forged", text: "forged" }))),
      ).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(execution.recover(childID)))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(execution.recoverChild(member.prompt_id)))).toBe(true)
      const locations = yield* LocationServiceMap.Service
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            SessionRunner.Service.use((runner) =>
              runner.drain({ sessionID: childID, at: { _tag: "Fresh", forced: true } }),
            ).pipe(Effect.provide(locations.get(parent.location))),
          ),
        ),
      ).toBe(true)
      const queue = SessionQueueStore.make(db)
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            queue.submit(
              { sessionID: childID, projectID: parent.projectID, directory: parent.location.directory },
              {
                id: "forged-managed-queue",
                payload: { kind: "prompt", text: "forged", agent: member.agent, model: childModel },
              },
            ),
          ),
        ),
      ).toBe(true)
      for (const forged of [{}, member, JSON.parse(JSON.stringify(member))]) {
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              ManagedTask.prompting(
                forged,
                api.prompt({ sessionID: childID, id: member.prompt_id, text: "forged", resume: false }),
              ),
            ),
          ),
        ).toBe(true)
        expect(Exit.isFailure(yield* Effect.exit(ManagedTask.starting(forged, execution.resume(childID))))).toBe(true)
      }
      const bus = yield* Bus.Service
      expect(
        Exit.isFailure(yield* Effect.exit(SessionInbox.promoteExact(db, bus, childID, member.prompt_id, Effect.void))),
      ).toBe(true)
      const jobs = yield* Job.Service
      const subagents = yield* SubagentJob.Service
      const recovery = {
        kind: "subagent" as const,
        parentSessionID: parent.id,
        childSessionID: childID,
        parentMessageID: first.messageID,
        parentCallID: `managed-${first.messageID}`,
        promptID: member.prompt_id,
        agent: "reviewer",
        description: "forged foreground Job",
      }
      let dispatched = false
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            jobs.start({
              id: "forged-managed-job",
              type: "subagent",
              recovery,
              run: Effect.sync(() => {
                dispatched = true
                return "forged"
              }),
            }),
          ),
        ),
      ).toBe(true)
      expect(dispatched).toBe(false)
      expect(Exit.isFailure(yield* Effect.exit(subagents.notify({ ...recovery, promptID: undefined }, 0)))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(subagents.background({ ...recovery, promptID: undefined })))).toBe(true)
      yield* first.owner.settle(first.permit, "completed")
      const requests = yield* CompletionRequests
      requests.barrier = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const second = yield* managedInvocation(parent, {
        sessionID: childID,
        prompt: "second literal @primary ./private-file",
      })
      const running = yield* second.run.pipe(Effect.forkChild)
      yield* Deferred.await(requests.barrier.entered)
      const active = yield* ManagedTask.readClaim(db, childID)
      if (!active) return yield* Effect.die("Missing foreground Job claim")
      expect(Exit.isFailure(yield* Effect.exit(jobs.background(`child:${childID}:${active.prompt_id}`)))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(jobs.backgroundAll({ sessionID: parent.id })))).toBe(true)
      const losing = yield* managedInvocation(
        parent,
        { sessionID: childID, prompt: "must not change winner" },
        second.permit,
      )
      expect((yield* losing.run).status).toBe("error")
      expect((yield* api.get(childID)).metadata).toEqual({ privateFixture: "unchanged" })
      yield* Deferred.succeed(requests.barrier.release, undefined)
      expect((yield* Fiber.join(running)).status).toBe("completed")
      expect(yield* ManagedTask.read(db, childID)).toEqual(member)
      const prompts = (yield* api.messages({ sessionID: childID })).filter((message) => message.type === "user")
      expect(prompts).toHaveLength(2)
      expect(prompts.find((message) => message.id !== member.prompt_id)).toMatchObject({
        type: "user",
        text: "second literal @primary ./private-file",
      })
      yield* second.owner.settle(second.permit, "completed")
    }),
)

for (const mode of ["foreign-parent", "untracked", "selected-agent", "stale-link", "busy-execution"] as const)
  completionIt.live(`managed continuation refuses ${mode} without child mutation or dispatch`, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const first = yield* managedInvocation(parent, { prompt: "original managed child" })
      const completed = yield* first.run
      expect(completed.status).toBe("completed")
      const childID =
        mode === "untracked"
          ? (yield* api.create({ parentID: parent.id, agent: Agent.ID.make("reviewer"), model: childModel })).id
          : outputSessionID(completed.output)
      const caller =
        mode === "foreign-parent" ? yield* api.create({ location: parent.location, model: parentModel }) : parent
      const db = (yield* Database.Service).db
      if (mode === "selected-agent") yield* api.switchAgent({ sessionID: childID, agent: Agent.ID.make("fallback") })
      if (mode === "stale-link") {
        const store = yield* SessionStore.Service
        const bus = yield* Bus.Service
        const children = yield* SessionChild.make(db, store, bus)
        yield* children.cancel(parent.id)
      }
      const busy = mode === "busy-execution" ? yield* first.owner.begin(childID) : undefined
      if (mode === "busy-execution" && !busy) return yield* Effect.die("Missing native busy-child fixture")
      const before = yield* api.get(childID)
      const history = yield* api.messages({ sessionID: childID })
      const requests = yield* CompletionRequests
      const count = requests.items.length
      const attempt = yield* managedInvocation(
        caller,
        { sessionID: childID, prompt: "must never be admitted" },
        caller.id === parent.id ? first.permit : undefined,
      )
      expect((yield* attempt.run).status).toBe("error")
      expect(yield* api.get(childID)).toEqual(before)
      expect(yield* api.messages({ sessionID: childID })).toEqual(history)
      expect(requests.items).toHaveLength(count)
      expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
      if (busy) yield* first.owner.settle(busy, "completed")
      if (caller.id !== parent.id) yield* attempt.owner.settle(attempt.permit, "completed")
      yield* first.owner.settle(first.permit, "completed")
    }),
  )

for (const boundary of ["manual shell", "command", "retry"] as const)
  completionIt.live(`direct native ${boundary} refuses a managed child before any alternate dispatch`, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const invocation = yield* managedInvocation(parent, { prompt: "private direct boundary fixture" })
      const result = yield* invocation.run
      expect(result.status).toBe("completed")
      const child = yield* api.get(outputSessionID(result.output))
      const execution = yield* SessionExecution.Service
      const rejected: Exit.Exit<void, unknown> = yield* boundary === "manual shell"
        ? SessionShell.start({ session: child, command: "printf forbidden" }).pipe(
            Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]", dir.path)),
            Effect.asVoid,
            Effect.exit,
          )
        : boundary === "command"
          ? SessionCommand.execute({ session: child, command: "forged", text: "forged" }).pipe(
              Effect.asVoid,
              Effect.exit,
            )
          : execution.retryNow(child.id, { attempt: -1, at: -1 }).pipe(Effect.asVoid, Effect.exit)
      expect(Exit.isFailure(rejected)).toBe(true)
      if (Exit.isFailure(rejected)) expect(Cause.pretty(rejected.cause)).toContain("Managed children only accept")
      yield* invocation.owner.settle(invocation.permit, "completed")
    }),
  )

completionIt.live("durable managed continuation retains the parent policy when the caller profile is disabled", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const parent = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    yield* withSubagent(parent.location)
    const first = yield* managedInvocation(parent, { prompt: "private durable policy fixture" })
    const childID = outputSessionID((yield* first.run).output)
    const locations = yield* LocationServiceMap.Service
    const location = locations.get(parent.location)
    const agents = yield* Agent.Service.pipe(Effect.provide(location))
    yield* agents.transform((editor) =>
      editor.update(toolIdentity.agent, (agent) =>
        agent.permissions.push({ action: "subagent", resource: "reviewer", effect: "deny" }),
      ),
    )
    const second = yield* managedInvocation(parent, { sessionID: childID, prompt: "must not dispatch" }, first.permit)
    const requests = yield* CompletionRequests
    const count = requests.items.length
    const result = yield* Tool.Service.use((tools) =>
      executeTool(tools, { sessionID: parent.id, ...toolIdentity, messageID: second.messageID, call: second.call }),
    ).pipe(
      Effect.provide(location),
      Effect.provideService(ManagedCommand.Current, first.permit),
      Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture(undefined, undefined)),
    )
    expect(result.status).toBe("error")
    expect(requests.items).toHaveLength(count)
    const database = yield* Database.Service
    expect(yield* database.db.select().from(ManagedTaskClaimTable)).toEqual([])
    yield* first.owner.settle(first.permit, "completed")
  }),
)

completionIt.live("a late managed parent deny still blocks the native Task after an ordinary approval reply", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const parent = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    yield* withSubagent(parent.location)
    const locations = yield* LocationServiceMap.Service
    const agents = yield* Agent.Service.pipe(Effect.provide(locations.get(parent.location)))
    yield* agents.transform((editor) =>
      editor.update(toolIdentity.agent, (agent) => {
        agent.permissions.push({ action: "subagent", resource: "reviewer", effect: "ask" })
      }),
    )
    const asked = yield* Deferred.make<Permission.Request>()
    const bus = yield* Bus.Service
    const unsubscribe = yield* bus.listen((event) =>
      event.type === Permission.Event.Asked.type
        ? Deferred.succeed(asked, event.data as Permission.Request).pipe(Effect.asVoid)
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    const invocation = yield* managedInvocation(parent, { prompt: "approval is not a later deny override" })
    const running = yield* invocation.run.pipe(Effect.forkChild)
    const request = yield* Deferred.await(asked)
    expect(request).toMatchObject({
      action: "subagent",
      resources: ["reviewer"],
      save: ["reviewer"],
      source: { type: "tool", messageID: invocation.messageID, id: `managed-${invocation.messageID}` },
    })
    yield* agents.transform((editor) =>
      editor.update(toolIdentity.agent, (agent) => {
        agent.permissions.push({ action: "subagent", resource: "reviewer", effect: "deny" })
      }),
    )
    const permission = yield* Permission.Service.pipe(Effect.provide(locations.get(parent.location)))
    yield* permission.reply({ requestID: request.id, reply: "once" })
    expect((yield* Fiber.join(running)).status).toBe("error")
    const db = (yield* Database.Service).db
    expect(yield* db.select().from(SessionTable).where(eq(SessionTable.parent_id, parent.id))).toEqual([])
    expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
    const requests = yield* CompletionRequests
    expect(requests.items).toHaveLength(0)
    yield* invocation.owner.settle(invocation.permit, "completed")
  }),
)

completionIt.live("managed prompt and native Job run credentials are separate, exact and one use", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const parent = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
    })
    yield* withSubagent(parent.location)
    const invocation = yield* managedInvocation(parent, { prompt: "only this literal prompt" })
    const db = (yield* Database.Service).db
    const store = yield* SessionStore.Service
    const execution = yield* SessionExecution.Service
    const input = {
      permit: invocation.permit,
      sessionID: Session.ID.create(),
      messageID: invocation.messageID,
      callID: invocation.call.id,
      promptID: SessionMessage.ID.create(),
      agent: Agent.ID.make("reviewer"),
      policy: [],
    }
    const creation = yield* ManagedTask.reserve(db, store, input).pipe(
      Effect.provideService(ManagedCommand.Current, invocation.permit),
    )
    const bus = yield* Bus.Service
    const owner = yield* Effect.acquireRelease(
      ManagedTask.claim(db, store, input).pipe(Effect.provideService(ManagedCommand.Current, invocation.permit)),
      (owner) =>
        Effect.gen(function* () {
          const cleanup = yield* execution.captureCleanup([input.sessionID], { keepLinks: true })
          yield* cleanup
          yield* ManagedTask.release(db, bus, owner)
        }),
    )
    const child = yield* ManagedTask.creating(
      creation,
      api.create({ id: input.sessionID, parentID: parent.id, agent: input.agent, model: childModel }),
    )
    const subagents = yield* SubagentJob.Service
    expect(
      yield* subagents.prepare({
        prompt_id: input.promptID,
        child_id: child.id,
        parent_id: parent.id,
        parent_message_id: input.messageID,
        parent_call_id: input.callID,
        directory: parent.location.directory,
        agent: input.agent,
        model: childModel,
        source: "tool",
        input: invocation.call.input,
        description: "private exact capability fixture",
        mode: "foreground",
      }),
    ).toBeDefined()
    const prompt = api.prompt({ sessionID: child.id, id: input.promptID, text: owner.text, resume: false })
    expect(Exit.isFailure(yield* Effect.exit(ManagedTask.starting(owner, execution.resume(child.id))))).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(ManagedTask.prompting(owner, execution.resume(child.id))))).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(ManagedTask.starting(owner, prompt)))).toBe(true)
    expect(
      Exit.isFailure(
        yield* Effect.exit(
          ManagedTask.prompting(
            owner,
            api.prompt({ sessionID: child.id, id: SessionMessage.ID.create(), text: owner.text, resume: false }),
          ),
        ),
      ),
    ).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(ManagedTask.prompting({ ...owner }, prompt)))).toBe(true)
    yield* ManagedTask.prompting(owner, prompt)
    expect(Exit.isFailure(yield* Effect.exit(ManagedTask.prompting(owner, prompt)))).toBe(true)
    const recovery = {
      kind: "subagent" as const,
      parentSessionID: parent.id,
      childSessionID: child.id,
      parentMessageID: input.messageID,
      parentCallID: input.callID,
      promptID: input.promptID,
      agent: "reviewer",
      description: "private exact capability fixture",
    }
    expect(
      Exit.isFailure(
        yield* Effect.exit(
          ManagedTask.starting(owner, subagents.start({ ...recovery, parentCallID: "different-current-call" })),
        ),
      ),
    ).toBe(true)
    const job = yield* ManagedTask.starting(owner, subagents.start(recovery))
    const jobs = yield* Job.Service
    expect((yield* jobs.wait({ id: job.id })).info).toMatchObject({ status: "completed", output: childText })
    expect(Exit.isFailure(yield* Effect.exit(ManagedTask.starting(owner, subagents.start(recovery))))).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(ManagedTask.starting(owner, execution.resume(child.id))))).toBe(true)
    expect((yield* api.messages({ sessionID: child.id })).filter((message) => message.type === "user")).toHaveLength(1)
    yield* invocation.owner.settle(invocation.permit, "completed")
  }),
)

completionIt.live(
  "a reused managed provider call keeps only its current child prompt, attempt and answer despite late callbacks",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const first = yield* managedInvocation(parent, { prompt: "old managed provider attempt" })
      const old = yield* first.run
      const childID = outputSessionID(old.output)
      if (!old.content) return yield* Effect.die("Missing native Task result")
      yield* first.publisher.toolExecution(first.call.id, "subagent", { content: old.content, metadata: old.metadata })
      yield* first.publisher.close
      const db = (yield* Database.Service).db
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const children = yield* SessionChild.make(db, store, bus)
      const previous = (yield* children.links(parent.id)).find((link) => link.child_id === childID && link.current)
      if (!previous) return yield* Effect.die("Missing original managed link")
      const publisher = createStreamEventPublisher(bus, {
        sessionID: parent.id,
        assistantMessageID: first.messageID,
        agent: toolIdentity.agent,
        model: parentModel,
        metadataKey: "fake",
        started: 1,
        valid: first.owner.valid(first.permit),
        retain: (assistantID, attemptID, callID, evidence) =>
          first.owner.retain(first.permit, assistantID, attemptID, callID, evidence),
      })
      const progress: Tool.Metadata[] = []
      const unsubscribe = yield* bus.listen((event) =>
        event.type === SessionEvent.Tool.Progress.type
          ? Effect.sync(() => {
              progress.push(Schema.decodeUnknownSync(SessionEvent.Tool.Progress.data)(event.data).metadata)
            })
          : Effect.void,
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const call = {
        ...first.call,
        input: { ...first.call.input, sessionID: childID, prompt: "current managed provider attempt" },
      }
      yield* publisher.publish(call)
      const requests = yield* CompletionRequests
      requests.barrier = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const locations = yield* LocationServiceMap.Service
      const running = yield* Tool.Service.use((tools) =>
        executeTool(tools, {
          sessionID: parent.id,
          agent: toolIdentity.agent,
          messageID: first.messageID,
          call,
          progress: (update) => publisher.progress(call.id, update),
        }),
      ).pipe(
        Effect.provide(locations.get(parent.location)),
        Effect.provideService(ManagedCommand.Current, first.permit),
        Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)),
        Effect.forkChild,
      )
      yield* Deferred.await(requests.barrier.entered)
      const current = (yield* children.links(parent.id)).find((link) => link.child_id === childID && link.current)
      if (!current) return yield* Effect.die("Missing current managed link")
      expect(current.prompt_id).not.toBe(previous.prompt_id)
      expect(current.parent_attempt_id).not.toBe(previous.parent_attempt_id)
      yield* first.publisher.progress(call.id, { sessionID: childID, messageID: previous.prompt_id, stale: true })
      yield* first.publisher.toolExecution(call.id, "subagent", { content: [{ type: "text", text: "stale answer" }] })
      expect(yield* children.validate(previous)).toBe(false)
      expect(progress.at(-1)).toMatchObject({
        sessionID: childID,
        messageID: current.prompt_id,
        attemptID: current.parent_attempt_id,
      })
      expect(
        (yield* db
          .select()
          .from(SessionExecutionToolTable)
          .where(eq(SessionExecutionToolTable.assistant_id, first.messageID))
          .get())?.metadata,
      ).toMatchObject({ sessionID: childID, messageID: current.prompt_id, attemptID: current.parent_attempt_id })
      yield* Deferred.succeed(requests.barrier.release, undefined)
      const result = yield* Fiber.join(running)
      expect(result).toMatchObject({
        status: "completed",
        metadata: { sessionID: childID, messageID: current.prompt_id, attemptID: current.parent_attempt_id },
      })
      if (!result.content) return yield* Effect.die("Missing current managed Task result")
      yield* publisher.toolExecution(call.id, "subagent", { content: result.content, metadata: result.metadata })
      yield* publisher.close
      const settled = yield* store.message(first.messageID)
      const tool =
        settled?.message.type === "assistant"
          ? settled.message.content.findLast((part) => part.type === "tool")
          : undefined
      expect(tool?.state).toMatchObject({
        status: "completed",
        metadata: { sessionID: childID, messageID: current.prompt_id, attemptID: current.parent_attempt_id },
      })
      expect(JSON.stringify(tool)).not.toContain("stale answer")
      expect(yield* db.select().from(SessionInboxTable).where(eq(SessionInboxTable.session_id, parent.id))).toEqual([])
      expect(yield* db.select().from(ManagedTaskClaimTable)).toEqual([])
      yield* first.owner.settle(first.permit, "completed")
    }),
)

function managedInvocation(
  parent: Session.Info,
  input: { prompt: string; sessionID?: Session.ID; agent?: string },
  current?: SessionExecutionStore.Permit,
) {
  return Effect.gen(function* () {
    const owner = yield* SessionExecutionStore.make((yield* Database.Service).db)
    const permit = current ?? (yield* owner.begin(parent.id))
    if (!permit) return yield* Effect.die("Missing native managed fixture owner")
    const messageID = SessionMessage.ID.create()
    const call = {
      type: "tool-call" as const,
      id: `managed-${messageID}`,
      name: "subagent",
      input: { agent: "reviewer", description: "private managed foreground", ...input },
    }
    const publisher = createStreamEventPublisher(yield* Bus.Service, {
      sessionID: parent.id,
      assistantMessageID: messageID,
      agent: toolIdentity.agent,
      model: parentModel,
      metadataKey: "fake",
      started: 0,
      retain: (assistantID, attemptID, id, evidence) => owner.retain(permit, assistantID, attemptID, id, evidence),
    })
    yield* publisher.publish(call)
    const locations = yield* LocationServiceMap.Service
    const run = Tool.Service.use((tools) =>
      executeTool(tools, { sessionID: parent.id, ...toolIdentity, messageID, call }),
    ).pipe(
      Effect.provide(locations.get(parent.location)),
      Effect.provideService(ManagedCommand.Current, permit),
      Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)),
    )
    return { owner, permit, messageID, call, publisher, run }
  })
}

completionIt.live(
  "native managed Task reserves before Created under the captured execution and preserves child metadata",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const parent = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
        metadata: { privateFixture: "preserved" },
      })
      yield* withSubagent(parent.location)
      const db = (yield* Database.Service).db
      const owner = yield* SessionExecutionStore.make(db)
      const permit = yield* owner.begin(parent.id)
      if (!permit) return yield* Effect.die("Missing native managed fixture owner")
      const bus = yield* Bus.Service
      const publisher = createStreamEventPublisher(bus, {
        sessionID: parent.id,
        assistantMessageID: toolIdentity.messageID,
        agent: toolIdentity.agent,
        model: parentModel,
        metadataKey: "fake",
        started: 0,
        retain: (assistantID, attemptID, id, evidence) => owner.retain(permit, assistantID, attemptID, id, evidence),
      })
      const call = {
        type: "tool-call" as const,
        id: "managed-native-reserve",
        name: "subagent",
        input: { agent: "reviewer", prompt: "private managed fixture", description: "managed native" },
      }
      yield* publisher.publish(call)
      const locations = yield* LocationServiceMap.Service
      const result = yield* Tool.Service.use((tools) =>
        executeTool(tools, { sessionID: parent.id, ...toolIdentity, call }),
      ).pipe(
        Effect.provide(locations.get(parent.location)),
        Effect.provideService(ManagedCommand.Current, permit),
        Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)),
      )
      expect(result.status).toBe("completed")
      const childID = outputSessionID(result.output)
      expect(yield* ManagedTask.read(db, childID)).toMatchObject({
        session_id: childID,
        parent_id: parent.id,
        root_id: parent.id,
        depth: 1,
        projected: true,
        execution_id: permit.id,
        execution_owner: permit.owner,
        execution_fence: permit.fence,
        message_id: toolIdentity.messageID,
        call_id: call.id,
      })
      expect((yield* api.get(childID)).metadata).toEqual({ privateFixture: "preserved" })
      expect((yield* CompletionRequests).items.length).toBeGreaterThan(0)
      yield* owner.settle(permit, "completed")
    }),
)

for (const mode of ["managed", "managed-marker", "managed-repair", "ordinary", "ordinary-marker"] as const)
  reopenIt.live(
    `persisted pending ${mode} child ${mode === "managed-repair" ? "repairs only under its recovered foreground parent" : mode.startsWith("managed") ? "refuses native background restart" : "retains native background restart"}`,
    () =>
      Effect.gen(function* () {
        const managed = mode.startsWith("managed")
        const dir = yield* Effect.acquireRelease(
          Effect.promise(() => tmpdir()),
          (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
        )
        const filename = path.join(dir.path, "pending.sqlite")
        const persisted = yield* Effect.gen(function* () {
          const api = yield* Session.Service
          const root = yield* api.create({
            location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
            model: parentModel,
          })
          yield* withSubagent(root.location)
          const db = (yield* Database.Service).db
          const store = yield* SessionStore.Service
          const owner = yield* SessionExecutionStore.make(db)
          const permit = yield* owner.begin(root.id)
          if (!permit) return yield* Effect.die("Missing pending fixture owner")
          const messageID = SessionMessage.ID.create()
          const promptID = SessionMessage.ID.create()
          const childID = Session.ID.create()
          const callID = "pending-restart"
          const input = { agent: "reviewer", prompt: "literal private prompt", description: "pending fixture" }
          const bus = yield* Bus.Service
          const publisher = createStreamEventPublisher(bus, {
            sessionID: root.id,
            assistantMessageID: messageID,
            agent: toolIdentity.agent,
            model: parentModel,
            metadataKey: "fake",
            started: 0,
            retain: (assistantID, attemptID, id, evidence) =>
              owner.retain(permit, assistantID, attemptID, id, evidence),
          })
          yield* publisher.publish({ type: "tool-call", id: callID, name: "subagent", input })
          const invocation = {
            permit,
            sessionID: childID,
            messageID,
            callID,
            promptID,
            agent: Agent.ID.make("reviewer"),
            policy: [],
          }
          const credential = managed
            ? yield* ManagedTask.reserve(db, store, {
                permit,
                sessionID: childID,
                messageID,
                callID,
                promptID,
                agent: Agent.ID.make("reviewer"),
                policy: [],
              }).pipe(Effect.provideService(ManagedCommand.Current, permit))
            : undefined
          const foreground = managed
            ? yield* ManagedTask.claim(db, store, invocation).pipe(
                Effect.provideService(ManagedCommand.Current, permit),
              )
            : undefined
          const create = api.create({
            id: childID,
            parentID: root.id,
            agent: Agent.ID.make("reviewer"),
            model: childModel,
          })
          const child = yield* credential ? ManagedTask.creating(credential, create) : create
          const children = yield* SessionChild.make(db, store, bus)
          // Persist the pre-fix pending marker without starting any Job or provider.
          const link = yield* children.register({
            prompt_id: promptID,
            child_id: child.id,
            parent_id: root.id,
            parent_message_id: messageID,
            parent_call_id: callID,
            directory: root.location.directory,
            agent: Agent.ID.make("reviewer"),
            model: childModel,
            description: input.description,
            source: "tool",
            input,
            mode: managed ? "foreground" : "background",
          })
          if (!link) return yield* Effect.die("Missing pending fixture link")
          const prompt = api.prompt({ sessionID: child.id, id: promptID, text: input.prompt, resume: false })
          yield* foreground ? ManagedTask.prompting(foreground, prompt) : prompt
          if (mode.endsWith("marker")) {
            const recovery = {
              kind: "subagent" as const,
              parentSessionID: root.id,
              childSessionID: child.id,
              parentMessageID: messageID,
              parentCallID: callID,
              promptID,
              agent: "reviewer",
              description: input.description,
            }
            yield* db.insert(JobTable).values({
              notification_id: link.notification_id,
              id: SubagentJob.id(recovery),
              session_id: root.id,
              child_session_id: child.id,
              kind: "subagent",
              status: "running",
              recovery,
            })
          }
          yield* owner.settle(permit, mode === "managed-repair" ? "parked" : "completed")
          return { root: root.id, child: child.id, promptID, callID, messageID, location: root.location }
        }).pipe(Effect.provide(completionLayer(filename)), Effect.scoped)
        yield* Effect.gen(function* () {
          yield* withSubagent(persisted.location)
          const restart = yield* SessionRestart.Service
          const jobs = yield* Job.Service
          const execution = yield* SessionExecution.Service
          const recovery = {
            kind: "subagent" as const,
            parentSessionID: persisted.root,
            childSessionID: persisted.child,
            parentMessageID: persisted.messageID,
            parentCallID: persisted.callID,
            promptID: persisted.promptID,
            agent: "reviewer",
            description: "pending fixture",
          }
          if (mode === "managed-repair") {
            yield* execution.recover(persisted.root)
            const db = (yield* Database.Service).db
            const store = yield* SessionStore.Service
            const children = yield* SessionChild.make(db, store, yield* Bus.Service)
            const link = yield* children.read(persisted.promptID)
            if (!link) return yield* Effect.die("Persisted foreground link missing")
            expect(link.mode).toBe("foreground")
            expect(link.notification_state).toBe("pending")
            expect(yield* children.result(link)).toMatchObject({ status: "completed", output: childText })
            const message = yield* store.message(persisted.messageID)
            expect(
              message?.message.type === "assistant" && message.message.content.findLast((part) => part.type === "tool"),
            ).toMatchObject({
              state: {
                status: "completed",
                metadata: {
                  sessionID: persisted.child,
                  messageID: persisted.promptID,
                  attemptID: link.parent_attempt_id,
                },
              },
            })
            expect(yield* ManagedTask.readClaim(db, persisted.child)).toBeUndefined()
            expect((yield* CompletionRequests).items.length).toBeGreaterThanOrEqual(2)
            return
          }
          yield* restart.resumeSuspendedSessions
          if (managed) {
            const subagents = yield* SubagentJob.Service
            expect(Exit.isFailure(yield* Effect.exit(subagents.background(recovery)))).toBe(true)
            expect(Exit.isFailure(yield* Effect.exit(subagents.notify(recovery, 0)))).toBe(true)
            expect(yield* jobs.get(SubagentJob.id(recovery))).toBeUndefined()
            expect((yield* CompletionRequests).items).toEqual([])
            const api = yield* Session.Service
            expect(yield* api.inbox(persisted.child)).toMatchObject([{ id: persisted.promptID }])
            expect(yield* api.inbox(persisted.root)).toEqual([])
            return
          }
          yield* jobs.wait({ id: SubagentJob.id(recovery) })
          yield* execution.awaitIdle(persisted.child)
          expect((yield* CompletionRequests).items.length).toBeGreaterThan(0)
        }).pipe(Effect.provide(completionLayer(filename)), Effect.scoped)
      }),
  )

it.live("managed provenance follows the real native subagent executor, not a later override", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const root = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: parentModel,
    })
    yield* withSubagent(root.location)
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const tools = yield* Tool.Service
      const captured = yield* tools.snapshot()
      expect(captured.definitions.map((tool) => tool.name)).toContain("subagent")
      const calls: string[] = []
      const override = yield* tools.transform((editor) =>
        editor.update("subagent", (tool) => {
          tool.execute = () =>
            Effect.sync(() => {
              calls.push("override")
              return { content: "override" }
            })
        }),
      )
      expect((yield* tools.snapshot()).definitions.map((tool) => tool.name)).not.toContain("subagent")
      const result = yield* captured
        .execute({
          sessionID: root.id,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "captured-native",
            name: "subagent",
            input: { agent: "reviewer", prompt: "literal", description: "native captured", background: true },
          },
        })
        .pipe(Effect.flip)
      expect(result.message).toContain("does not support background execution")
      expect(calls).toEqual([])
      yield* override.dispose
      expect((yield* tools.snapshot()).definitions.map((tool) => tool.name)).toContain("subagent")
    }).pipe(
      Effect.provide(locations.get(root.location)),
      Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)),
    )
  }),
)

for (const input of [
  { agent: "missing" },
  { agent: "primary" },
  { agent: "fallback" },
  { agent: "reviewer", background: true },
])
  it.live(`managed delegation rejects ${JSON.stringify(input)} before creating a child`, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      )
      const api = yield* Session.Service
      const root = yield* api.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(root.location)
      const locations = yield* LocationServiceMap.Service
      yield* Agent.Service.use((agents) =>
        agents.transform((editor) =>
          editor.update(Agent.ID.make("fallback"), (agent) => {
            agent.mode = "all"
          }),
        ),
      ).pipe(Effect.provide(locations.get(root.location)))
      const result = yield* Tool.Service.use((tools) =>
        executeTool(tools, {
          sessionID: root.id,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "managed-reject",
            name: "subagent",
            input: { description: "managed rejection", prompt: "literal @agent ./file", ...input },
          },
        }),
      ).pipe(
        Effect.provide(locations.get(root.location)),
        Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)),
      )
      expect(result.status).toBe("error")
      expect(yield* api.list({ parentID: root.id })).toMatchObject({ data: [] })
    }),
  )

it.live("managed child creation requires a private reservation while ordinary creation remains native", () =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    )
    const api = yield* Session.Service
    const root = yield* api.create({ location: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }) })
    const id = Session.ID.create()
    const rejected = yield* api
      .create({ id, parentID: root.id })
      .pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)), Effect.exit)
    expect(Exit.isFailure(rejected)).toBe(true)
    expect((yield* api.list({ parentID: root.id })).data).toEqual([])
    expect((yield* api.create({ id, parentID: root.id })).parentID).toBe(root.id)
  }),
)

const withSubagent = (location: Location.Ref) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
    yield* Provider.Service.use((providers) =>
      providers.transform((editor) => {
        editor.update(childModel.providerID, (provider) => {
          provider.package = "@opencode/ai/providers/openai"
        })
        editor.models.update(childModel.providerID, childModel.id, () => {})
        editor.models.update(parentModel.providerID, parentModel.id, () => {})
        editor.models.update(overrideModel.providerID, overrideModel.id, (model) => {
          model.variants = [{ id: Model.VariantID.make("fast") }]
        })
        editor.models.update(Provider.ID.make("test"), Model.ID.make("plain"), () => {})
        editor.models.update(Provider.ID.make("test"), Model.ID.make("painter"), (model) => {
          model.type = "image"
        })
        editor.models.update(Provider.ID.make("test"), Model.ID.make("classifier"), (model) => {
          model.type = "decision"
        })
      }),
    ).pipe(Effect.provide(locations.get(location)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        // The caller identity used by executeTool; subagent permission asserts against it.
        editor.update(toolIdentity.agent, (agent) => {
          agent.mode = "primary"
          agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
        })
        editor.update(Agent.ID.make("reviewer"), (agent) => {
          agent.mode = "subagent"
          agent.model = childModel
        })
        editor.update(Agent.ID.make("fallback"), (agent) => {
          agent.mode = "subagent"
        })
        editor.update(Agent.ID.make("primary"), (agent) => {
          agent.mode = "primary"
        })
      }),
    ).pipe(Effect.provide(locations.get(location)))
  })

function recoveryGraph(depth: number, directory?: string) {
  return Effect.gen(function* () {
    const location = directory ?? (yield* tmpdirScoped()).path
    const api = yield* Session.Service
    const root = yield* api.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(location) }),
      model: parentModel,
      title: "Recovered parent",
    })
    yield* withSubagent(root.location)
    const sessions = [root]
    for (let i = 1; i < depth; i++)
      sessions.push(
        yield* api.create({
          parentID: sessions[i - 1]?.id,
          agent: Agent.ID.make("reviewer"),
          model: childModel,
          title: `Recovered child ${i}`,
        }),
      )
    const db = (yield* Database.Service).db
    const store = yield* SessionStore.Service
    const bus = yield* Bus.Service
    const children = yield* SessionChild.make(db, store, bus)
    const owner = yield* SessionExecutionStore.make(db)
    const rootPrompt = SessionMessage.ID.create()
    yield* api.prompt({ sessionID: root.id, id: rootPrompt, text: "recovery prompt 0", resume: false })
    yield* SessionInbox.promoteExact(db, bus, root.id, rootPrompt, Effect.void)
    const links: SessionChild.Link[] = []
    for (let i = 0; i < depth - 1; i++) {
      const parent = sessions[i]
      const child = sessions[i + 1]
      if (!parent || !child) return yield* Effect.die("Invalid graph fixture")
      const permit = yield* owner.begin(parent.id)
      if (!permit) return yield* Effect.die("Missing graph owner")
      yield* store.claim(parent.id)
      const messageID = SessionMessage.ID.create()
      const publisher = createStreamEventPublisher(bus, {
        sessionID: parent.id,
        assistantMessageID: messageID,
        agent: parent.agent ?? toolIdentity.agent,
        model: parent.model ?? parentModel,
        metadataKey: "fake",
        started: 0,
      })
      const input = { agent: "reviewer", prompt: `recovery prompt ${i + 1}`, description: "Recovered task" }
      yield* publisher.publish({ type: "tool-call", id: `call-child-${i}`, name: "subagent", input })
      const promptID = SessionMessage.ID.create()
      const link = yield* children.register({
        prompt_id: promptID,
        child_id: child.id,
        parent_id: parent.id,
        parent_message_id: messageID,
        parent_call_id: `call-child-${i}`,
        directory: root.location.directory,
        workspace_id: root.location.workspaceID,
        agent: Agent.ID.make("reviewer"),
        model: childModel,
        description: "Recovered task",
        source: "tool",
        input,
        mode: "foreground",
      })
      if (!link) return yield* Effect.die("Missing graph linkage")
      yield* api.prompt({ sessionID: child.id, id: promptID, text: input.prompt, resume: false })
      if (i + 1 < depth - 1) yield* SessionInbox.promoteExact(db, bus, child.id, promptID, Effect.void)
      yield* publisher.close
      yield* owner.settle(permit, "parked")
      const prepared = yield* children.read(promptID)
      if (!prepared?.prepared) return yield* Effect.die("Missing native prompt preparation")
      links.push(prepared)
    }
    return { root, sessions, links, db, store, children, owner, rootPrompt }
  })
}

function executePreparedBackground(registry: Tool.Interface, request: Parameters<Tool.Snapshot["execute"]>[0]) {
  return Effect.gen(function* () {
    const args = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(request.call.input)
    const input = { ...request, call: { ...request.call, input: { ...args, background: true } } }
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const db = (yield* Database.Service).db
    const owner = yield* SessionExecutionStore.make(db)
    const parent = yield* store.get(input.sessionID)
    if (!(yield* store.message(input.messageID)))
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID: input.sessionID,
        assistantMessageID: input.messageID,
        agent: input.agent,
        model: parent?.model ?? parentModel,
        started: 0,
      })
    yield* bus.publish(SessionEvent.Tool.Input.Started, {
      sessionID: input.sessionID,
      assistantMessageID: input.messageID,
      id: input.call.id,
      name: input.call.name,
    })
    yield* bus.publish(SessionEvent.Tool.Called, {
      sessionID: input.sessionID,
      assistantMessageID: input.messageID,
      id: input.call.id,
      input: input.call.input,
      executed: false,
    })
    yield* bus.publish(SessionEvent.Tool.Success, {
      sessionID: input.sessionID,
      assistantMessageID: input.messageID,
      id: input.call.id,
      content: [{ type: "text", text: "Background admitted" }],
      executed: false,
    })
    if (!(yield* owner.read(input.sessionID))) {
      const permit = yield* owner.begin(input.sessionID)
      if (!permit) return yield* Effect.die("Missing fixture parent execution")
      yield* owner.settle(permit, "completed")
    }
    return yield* executeTool(registry, input)
  })
}

function heldScheduler() {
  const tasks: Array<() => void> = []
  const state = { held: true }
  return {
    scheduler: new Scheduler.MixedScheduler("sync", (task) => {
      if (!state.held) {
        const handle = setImmediate(task)
        return () => clearImmediate(handle)
      }
      tasks.push(task)
      return () => {
        const index = tasks.indexOf(task)
        if (index !== -1) tasks.splice(index, 1)
      }
    }),
    release: Effect.sync(() => {
      state.held = false
      while (tasks.length) tasks.shift()?.()
    }),
  }
}

const selectionIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([nodes, requestNode, completionLLM]), [
    Config.node.replace(Config.configured({
      system: false, global: false, project: false, content: JSON.stringify({ experimental: { subagent_depth: 2 } }),
    })),
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    PluginSupervisor.node.replace(subagentPluginSupervisor),
    LayerNodePlatform.aiClient.replace(completionClient),
  ]),
)

for (const source of ["persisted root", "nested #default"] as const)
  selectionIt.live(`F044 inherits effective settings from ${source}`, () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const requests = yield* CompletionRequests
      const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
      const root = yield* sessions.create({ location, agent: toolIdentity.agent, model: parentModel, title: "Parent" })
      yield* withSubagent(location)
      const locations = yield* LocationServiceMap.Service
      const providers = yield* Provider.Service.pipe(Effect.provide(locations.get(location)))
      yield* providers.transform((editor) => {
        editor.models.update(parentModel.providerID, parentModel.id, (model) => {
          model.settings = { reasoningEffort: "low" }
          model.variants = [{ id: Model.VariantID.make("default"), settings: { reasoningEffort: "medium" } }]
        })
      })
      const agents = yield* Agent.Service.pipe(Effect.provide(locations.get(location)))
      yield* agents.transform((editor) => editor.update(Agent.ID.make("fallback"), (agent) => {
        agent.permissions.push({ action: "subagent", resource: "*", effect: "allow" })
      }))
      const nested = source === "nested #default"
      requests.respond = () => {
        const step = requests.items.length
        const input = { agent: "fallback", description: "Review", prompt: "Check" }
        if (nested && step === 1) return TestLLM.toolCall("named", "subagent", { ...input, model: "test/parent#default" })
        if (step === (nested ? 2 : 1)) return TestLLM.toolCall("inherit", "subagent", input)
        return TestLLM.text("Done", `answer-${step}`)
      }
      expect((yield* sessions.get(root.id)).model?.variant).toBe("default")
      yield* sessions.prompt({ sessionID: root.id, text: "Delegate" })
      yield* sessions.wait(root.id)
      const sent = yield* withEnv({ OPENAI_API_KEY: "fixture" }, () => Effect.forEach(requests.items, compileRequest))
      expect(sent).toHaveLength(nested ? 5 : 3)
      for (const [index, request] of sent.entries()) {
        const effort = nested && index > 0 && index < 4 ? "medium" : "low"
        expect(request.body).toMatchObject({ model: "parent", reasoning: { effort } })
      }
    }),
  )

selectionIt.live("F044 ordinary foreground returns the child answer once without a background notice", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const requests = yield* CompletionRequests
    const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
    const parent = yield* sessions.create({ location, agent: toolIdentity.agent, model: parentModel, title: "Parent" })
    yield* withSubagent(location)
    requests.respond = () => {
      if (requests.items.length === 1)
        return TestLLM.toolCall("delegate", "subagent", { agent: "reviewer", description: "Review", prompt: "Check" })
      if (requests.items.length === 2) return TestLLM.text(childText, "answer")
      return TestLLM.text("Parent done", "done")
    }
    yield* sessions.prompt({ sessionID: parent.id, text: "Delegate" })
    yield* sessions.wait(parent.id)
    const history = yield* sessions.context(parent.id)
    expect(history.filter((message) => message.type === "synthetic")).toEqual([])
    expect(yield* jobs.pendingBackground).toEqual([])
    expect(requests.items).toHaveLength(3)
    expect(JSON.stringify(requests.items[2]?.messages).match(/child final response/g)).toEqual([childText])
  }),
)

for (const mode of ["fresh", "reuse"] as const)
  selectionIt.live(`F044 catalog removal during approval leaves ${mode} child untouched`, () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
      const parent = yield* sessions.create({
        location, model: parentModel,
        permissions: [{ action: "subagent", resource: "reviewer", effect: "ask" }],
      })
      yield* withSubagent(location)
      const child = mode === "reuse"
        ? yield* sessions.create({ parentID: parent.id, agent: Agent.ID.make("fallback"), model: overrideModel })
        : undefined
      const locations = yield* LocationServiceMap.Service
      const services = locations.get(location)
      const agents = yield* Agent.Service.pipe(Effect.provide(services))
      const providers = yield* Provider.Service.pipe(Effect.provide(services))
      const permission = yield* Permission.Service.pipe(Effect.provide(services))
      const registry = yield* Tool.Service.pipe(Effect.provide(services))
      yield* agents.transform((editor) => editor.update(toolIdentity.agent, (agent) => {
        agent.permissions.push({ action: "subagent", resource: "reviewer", effect: "ask" })
      }))
      const bus = yield* Bus.Service
      const asked = yield* bus.subscribe(Permission.Event.Asked).pipe(
        Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }),
      )
      const running = yield* executeTool(registry, {
        sessionID: parent.id,
        ...toolIdentity,
        call: {
          type: "tool-call", id: mode, name: SubagentTool.name,
          input: { agent: "reviewer", description: "Review", prompt: "Check", ...(child ? { sessionID: child.id } : {}) },
        },
      }).pipe(Effect.forkChild)
      const events = yield* Fiber.join(asked).pipe(
        Effect.raceFirst(Fiber.join(running).pipe(Effect.flatMap((result) => Effect.die(JSON.stringify(result))))),
      )
      const request = Array.from(events)[0]?.data
      if (!request) return yield* Effect.die("Expected approval request")
      expect(request.action).toBe("subagent")
      yield* providers.transform((editor) => editor.models.remove(childModel.providerID, childModel.id))
      yield* permission.reply({ requestID: request.id, reply: "once" })
      const result = yield* Fiber.join(running)
      expect((yield* sessions.list({ parentID: parent.id })).data.map((item) => item.id)).toEqual(child ? [child.id] : [])
      if (child) {
        expect(yield* sessions.get(child.id)).toMatchObject({ agent: child.agent, model: child.model })
        expect(yield* sessions.inbox(child.id)).toEqual([])
        expect(yield* sessions.context(child.id)).toEqual([])
      }
      const children = yield* SessionChild.make((yield* Database.Service).db, yield* SessionStore.Service, bus)
      expect(yield* children.links(parent.id)).toEqual([])
      expect((yield* CompletionRequests).items).toEqual([])
      expect(result).toMatchObject({ status: "error", error: { message: expect.stringContaining('"test/child" is not available') } })
    }),
  )

selectionIt.live("F044 compiles each child request from this invocation, not saved preferences", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const sessions = yield* Session.Service
    const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
    const parent = yield* sessions.create({ location, model: parentModel, title: "Parent" })
    yield* withSubagent(location)
    const locations = yield* LocationServiceMap.Service
    const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(location)))
    const bus = yield* Bus.Service
    const requests = yield* CompletionRequests
    yield* Effect.gen(function* () {
      const providers = yield* Provider.Service
      const agents = yield* Agent.Service
      yield* providers.transform((editor) => {
        for (const ref of [overrideModel, childModel])
          editor.models.update(ref.providerID, ref.id, (model) => {
            model.settings = { reasoningEffort: "low" }
            model.variants = [
              { id: Model.VariantID.make("fast"), settings: { reasoningEffort: "high" } },
              { id: Model.VariantID.make("default"), settings: { reasoningEffort: "medium" } },
            ]
          })
      })
      yield* agents.transform((editor) => {
        editor.update(Agent.ID.make("reviewer"), (agent) => {
          agent.model = { ...childModel, variant: overrideModel.variant }
        })
        editor.update(Agent.ID.make("invalid"), (agent) => {
          agent.mode = "subagent"
          agent.model = { ...childModel, variant: Model.VariantID.make("unsupported") }
        })
      })
    }).pipe(Effect.provide(locations.get(location)))
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID: parent.id, assistantMessageID: toolIdentity.messageID, agent: toolIdentity.agent,
      model: overrideModel, started: 0,
    })
    const call = (id: string, input: Record<string, unknown>, messageID = toolIdentity.messageID) =>
      Effect.gen(function* () {
        const delivered = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
          Stream.filter((event) => event.data.sessionID === parent.id),
          Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }),
        )
        const result = yield* executePreparedBackground(registry, {
          sessionID: parent.id, ...toolIdentity, messageID,
          call: { type: "tool-call", id, name: SubagentTool.name,
            input: { agent: "reviewer", description: "Review", prompt: id, ...input } },
        })
        expect(result).toMatchObject({ status: "completed" })
        yield* Fiber.join(delivered)
        yield* sessions.wait(parent.id)
        return outputSessionID(result.metadata)
      })
    const sessionID = yield* call("explicit", { model: "test/child" })
    for (const input of [{ agent: "invalid" }, { agent: "invalid", sessionID }, { agent: "reviewer", variant: "" }]) {
      const result = yield* executeTool(registry, {
        sessionID: parent.id,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: `reject-${input.agent}-${input.sessionID ?? "new"}`,
          name: SubagentTool.name,
          input: { ...input, description: "Refusal", prompt: "not admitted" },
        },
      })
      expect(result).toMatchObject({ status: "error", error: { message: expect.stringContaining("Variant") } })
    }
    expect((yield* sessions.list({ parentID: parent.id })).data.map((child) => child.id)).toEqual([sessionID])
    expect(yield* sessions.get(sessionID)).toMatchObject({ agent: "reviewer", model: { variant: "" } })
    expect(yield* sessions.inbox(sessionID)).toEqual([])
    expect(requests.items).toHaveLength(2)
    yield* call("configured", { sessionID })
    yield* call("named", { sessionID, model: "test/child#default" })
    yield* call("inherit", { sessionID, model: "", agent: "fallback" })
    yield* call("separate", { sessionID, model: "test/child#unsupported", variant: "fast" })
    yield* call("variant-only", { sessionID, agent: "fallback", variant: "default" })
    const base = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID: parent.id, assistantMessageID: base, agent: toolIdentity.agent,
      model: childModel, started: 0,
    })
    yield* call("inherit-base", { sessionID, agent: "fallback" }, base)
    const sent = yield* withEnv({ OPENAI_API_KEY: "fixture" }, () => Effect.forEach(requests.items, compileRequest))
    expect(sent.at(-2)?.body).toMatchObject({ model: "child", reasoning: { effort: "low" } })
    expect(sent.map((request) => request.body)).toMatchObject([
      { model: "child", reasoning: { effort: "low" } }, { model: "parent" },
      { model: "child", reasoning: { effort: "high" } }, { model: "parent" },
      { model: "child", reasoning: { effort: "medium" } }, { model: "parent" },
      { model: "override", reasoning: { effort: "high" } }, { model: "parent" },
      { model: "child", reasoning: { effort: "high" } }, { model: "parent" },
      { model: "override", reasoning: { effort: "medium" } }, { model: "parent" },
      { model: "child", reasoning: { effort: "low" } }, { model: "parent" },
    ])
    const history = yield* sessions.context(sessionID)
    expect(history.filter((item) => item.type === "user").map((item) => item.selection?.model.variant)).toEqual([
      "", "fast", "default", "fast", "fast", "default", "",
    ])
    expect((yield* sessions.get(parent.id)).model).toEqual(parent.model)
  }),
)

describe("SubagentTool", () => {
  reopenIt.live("PASS3 Stop before the native started hook survives SQLite reopen without dispatch", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const scheduler = heldScheduler()
      const filename = path.join(dir.path, "prestart.sqlite")
      const id = yield* Effect.gen(function* () {
        const graph = yield* recoveryGraph(1, dir.path)
        const permit = yield* graph.owner.begin(graph.root.id)
        if (!permit) return yield* Effect.die("Missing parked generation")
        yield* graph.owner.settle(permit, "parked")
        yield* graph.store.claim(graph.root.id)
        const execution = yield* SessionExecution.Service
        yield* Effect.addFinalizer(() => scheduler.release)
        const run = yield* execution
          .recover(graph.root.id)
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }))
        yield* execution.isActive(graph.root.id).pipe(Effect.repeat({ until: Boolean }), Effect.timeout("3 seconds"))
        expect((yield* graph.owner.read(graph.root.id))?.state).toBe("parked")
        expect(yield* execution.interrupt(graph.root.id)).toBe(true)
        yield* scheduler.release
        yield* execution.awaitIdle(graph.root.id).pipe(Effect.timeout("3 seconds"))
        yield* Fiber.join(run)
        expect((yield* CompletionRequests).items).toHaveLength(0)
        expect(yield* graph.owner.read(graph.root.id)).toMatchObject({ state: "cancelled", desired_active: false })
        return graph.root.id
      }).pipe(Effect.provide(completionLayer(filename, scheduler.scheduler)), Effect.scoped)
      yield* Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        const owner = yield* SessionExecutionStore.make((yield* Database.Service).db)
        expect(yield* owner.read(id)).toMatchObject({ state: "cancelled", desired_active: false })
        const restart = yield* SessionRestart.Service
        yield* restart.resumeSuspendedSessions
        yield* execution.awaitIdle(id)
        expect((yield* CompletionRequests).items).toHaveLength(0)
        expect(yield* owner.begin(id, true)).toBeUndefined()
      }).pipe(Effect.provide(completionLayer(filename)), Effect.scoped)
    }),
  )

  for (const boundary of ["live-owner", "unknown-owner", "successor"] as const)
    reopenIt.live(`PASS3 pre-start Stop preserves the ${boundary} generation`, () => {
      const scheduler = heldScheduler()
      return Effect.gen(function* () {
        const graph = yield* recoveryGraph(1)
        const execution = yield* SessionExecution.Service
        const permit = yield* graph.owner.begin(graph.root.id)
        if (!permit) return yield* Effect.die("Missing fixture generation")
        if (boundary === "successor") yield* graph.owner.settle(permit, "parked")
        if (boundary === "unknown-owner")
          yield* graph.db
            .update(SessionExecutionTable)
            .set({ process: null })
            .where(eq(SessionExecutionTable.session_id, graph.root.id))
        yield* graph.store.claim(graph.root.id)
        yield* Effect.addFinalizer(() => scheduler.release)
        const run = yield* execution
          .recover(graph.root.id)
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }))
        yield* execution.isActive(graph.root.id).pipe(Effect.repeat({ until: Boolean }), Effect.timeout("3 seconds"))
        if (boundary === "successor") expect(yield* graph.owner.begin(graph.root.id, true)).toBeDefined()
        const before = yield* graph.owner.read(graph.root.id)
        expect(yield* execution.interrupt(graph.root.id)).toBe(true)
        yield* scheduler.release
        yield* execution.awaitIdle(graph.root.id).pipe(Effect.timeout("3 seconds"))
        yield* Fiber.join(run)
        expect(yield* graph.owner.read(graph.root.id)).toEqual(before)
        expect((yield* CompletionRequests).items).toHaveLength(0)
      }).pipe(Effect.provide(completionLayer(undefined, scheduler.scheduler)), Effect.scoped)
    })

  for (const boundary of ["current", "mismatched-payload", "conflicting-prompt", "foreign-generation"] as const)
    completionIt.live(`PASS3 prepared background Stop respects the ${boundary} boundary before first promotion`, () =>
      Effect.gen(function* () {
        const graph = yield* recoveryGraph(2)
        const link = graph.links[0]
        if (!link?.prepared) return yield* Effect.die("Missing prepared link")
        const execution = yield* SessionExecution.Service
        const subagents = yield* SubagentJob.Service
        const jobs = yield* Job.Service
        const bus = yield* Bus.Service
        const requests = yield* CompletionRequests
        yield* graph.children.promote(link.prompt_id)
        yield* bus.publish(SessionEvent.Tool.Success, {
          sessionID: link.parent_id,
          assistantMessageID: link.parent_message_id,
          id: link.parent_call_id,
          content: [{ type: "text", text: "Background admitted" }],
          executed: false,
        })
        const parentEntered = yield* Deferred.make<void>()
        const parentRelease = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(parentRelease, undefined))
        requests.barrier = { entered: parentEntered, release: parentRelease }
        const parent = yield* execution
          .recover(graph.root.id)
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(parentEntered).pipe(Effect.timeout("3 seconds"))
        const locations = yield* LocationServiceMap.Service
        const release = yield* Plugin.Service.use((plugins) => plugins.hold()).pipe(
          Effect.provide(locations.get(graph.root.location)),
        )
        yield* Effect.addFinalizer(() => release)
        const entered = yield* Deferred.make<void>()
        yield* bus.listen((event) =>
          event.type === SessionEvent.Execution.Started.type &&
          Schema.decodeUnknownSync(SessionEvent.Execution.Started.data)(event.data).sessionID === link.child_id
            ? Deferred.succeed(entered, undefined).pipe(Effect.asVoid)
            : Effect.void,
        )
        const recovery = {
          kind: "subagent" as const,
          parentSessionID: link.parent_id,
          childSessionID: link.child_id,
          parentMessageID: link.parent_message_id,
          parentCallID: link.parent_call_id,
          promptID: link.prompt_id,
          agent: link.agent,
          description: link.description,
        }
        yield* subagents.start(recovery)
        yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
        expect(yield* graph.owner.read(link.child_id)).toMatchObject({ state: "active", desired_active: true })
        expect(yield* SessionInbox.find(graph.db, link.prompt_id)).toMatchObject({
          sessionID: link.child_id,
          type: "user",
        })
        expect(yield* graph.store.message(link.prompt_id)).toBeUndefined()
        expect(requests.items).toHaveLength(1)
        if (boundary === "mismatched-payload")
          yield* graph.children.prepare(link.prompt_id, { ...link.prepared, text: "Different prepared payload" })
        if (boundary === "conflicting-prompt") {
          const admission = yield* SessionInbox.Service
          yield* admission.admit({
            id: SessionMessage.ID.make("msg_conflicting_prepared_prompt"),
            sessionID: link.child_id,
            item: { type: "user", payload: { ...link.prepared, text: "Unrelated pending prompt" }, delivery: "steer" },
          })
        }
        if (boundary === "foreign-generation")
          yield* graph.db
            .update(SessionExecutionTable)
            .set({ owner: "foreign-generation", fence: 99 })
            .where(eq(SessionExecutionTable.session_id, link.child_id))
        const before = yield* graph.owner.read(link.child_id)
        expect(yield* execution.interrupt(graph.root.id)).toBe(true)
        if (boundary === "current") expect((yield* graph.owner.read(link.child_id))?.desired_active).toBe(false)
        if (boundary !== "current") {
          expect(yield* graph.owner.read(link.child_id)).toEqual(before)
          // Cleanup uses explicit child Stop only when its own local generation is still valid.
          expect(yield* execution.interrupt(link.child_id)).toBe(boundary !== "foreign-generation")
        }
        yield* release
        yield* execution.awaitIdle(link.child_id).pipe(Effect.timeout("3 seconds"))
        yield* execution.awaitIdle(graph.root.id)
        yield* Fiber.join(parent)
        yield* jobs.wait({ id: SubagentJob.id(recovery) })
        if (boundary === "foreign-generation") expect(yield* graph.owner.read(link.child_id)).toEqual(before)
        if (boundary !== "foreign-generation")
          expect(yield* graph.owner.read(link.child_id)).toMatchObject({ state: "cancelled", desired_active: false })
        expect((yield* graph.children.read(link.prompt_id))?.cancelled).toBe(true)
        const restart = yield* SessionRestart.Service
        yield* restart.resumeSuspendedSessions
        expect(requests.items).toHaveLength(1)
        expect(yield* graph.store.message(link.prompt_id)).toBeUndefined()
        expect(yield* SessionInbox.list(graph.db, graph.root.id)).toEqual([])
      }),
    )

  for (const boundary of ["current", "stale-prompt", "foreign-generation"] as const)
    completionIt.live(`PASS2 nested Stop respects the ${boundary} descendant boundary`, () =>
      Effect.gen(function* () {
        const graph = yield* recoveryGraph(3)
        const first = graph.links[0]
        const second = graph.links[1]
        if (!first || !second) return yield* Effect.die("Missing nested links")
        const execution = yield* SessionExecution.Service
        const subagents = yield* SubagentJob.Service
        const jobs = yield* Job.Service
        const bus = yield* Bus.Service
        const requests = yield* CompletionRequests
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        requests.barrier = { entered, release }
        const recovery = {
          kind: "subagent" as const,
          parentSessionID: second.parent_id,
          childSessionID: second.child_id,
          parentMessageID: second.parent_message_id,
          parentCallID: second.parent_call_id,
          promptID: second.prompt_id,
          agent: second.agent,
          description: second.description,
        }
        yield* subagents.start(recovery)
        yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
        requests.barrier = undefined
        yield* bus.publish(SessionEvent.Tool.Success, {
          sessionID: second.parent_id,
          assistantMessageID: second.parent_message_id,
          id: second.parent_call_id,
          content: [{ type: "text", text: "Background admitted" }],
          executed: false,
        })
        expect(yield* execution.recoverChild(first.prompt_id)).toBe(true)
        yield* execution.awaitIdle(first.child_id)
        expect(yield* graph.children.settle(first)).toBe(true)
        const completed = yield* graph.owner.read(first.child_id)
        expect(completed?.state).toBe("completed")
        if (boundary === "stale-prompt") {
          const sessions = yield* Session.Service
          const newer = SessionMessage.ID.create()
          yield* sessions.prompt({
            sessionID: first.child_id,
            id: newer,
            text: "new independent child prompt",
            resume: false,
          })
          yield* SessionInbox.promoteExact(graph.db, bus, first.child_id, newer, Effect.void)
        }
        if (boundary === "foreign-generation")
          yield* graph.db
            .update(SessionExecutionTable)
            .set({ owner: "foreign-live-owner", fence: 99 })
            .where(eq(SessionExecutionTable.session_id, second.child_id))
        const previous = yield* graph.owner.read(second.child_id)
        const rootEntered = yield* Deferred.make<void>()
        const rootRelease = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(rootRelease, undefined))
        requests.barrier = { entered: rootEntered, release: rootRelease }
        const root = yield* execution
          .recover(graph.root.id)
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(rootEntered).pipe(Effect.timeout("3 seconds"))
        expect(requests.items).toHaveLength(3)
        expect(yield* execution.interrupt(graph.root.id)).toBe(true)
        if (boundary === "current") expect((yield* graph.owner.read(second.child_id))?.desired_active).toBe(false)
        else {
          expect(yield* graph.owner.read(second.child_id)).toEqual(previous)
          yield* Deferred.succeed(release, undefined)
        }
        yield* execution.awaitIdle(second.child_id).pipe(Effect.timeout("3 seconds"))
        yield* execution.awaitIdle(graph.root.id)
        yield* Fiber.join(root)
        yield* jobs.wait({ id: SubagentJob.id(recovery) })
        yield* Deferred.succeed(release, undefined)
        yield* Deferred.succeed(rootRelease, undefined)
        expect((yield* graph.owner.read(second.child_id))?.state).toBe(
          boundary === "current" ? "cancelled" : boundary === "foreign-generation" ? "active" : "completed",
        )
        expect(yield* graph.owner.read(first.child_id)).toEqual(completed)
        expect((yield* graph.children.read(first.prompt_id))?.cancelled).toBe(true)
        expect((yield* graph.children.read(second.prompt_id))?.cancelled).toBe(boundary === "current")
        expect(yield* graph.children.claim(second)).toBe(false)
        const restart = yield* SessionRestart.Service
        yield* restart.resumeSuspendedSessions
        expect((yield* graph.store.context(first.child_id)).filter((message) => message.type === "synthetic")).toEqual(
          [],
        )
        expect(yield* SessionInbox.list(graph.db, first.child_id)).toEqual([])
        expect(requests.items).toHaveLength(3)
      }),
    )

  completionIt.live("PASS2 an old child answer and unknown current owner cannot release readiness", () =>
    Effect.gen(function* () {
      const graph = yield* recoveryGraph(2)
      const link = graph.links[0]
      if (!link) return yield* Effect.die("Missing child")
      const execution = yield* SessionExecution.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const requests = yield* CompletionRequests
      yield* execution.recoverChild(link.prompt_id)
      yield* execution.awaitIdle(link.child_id)
      yield* graph.children.settle(link)
      const newer = SessionMessage.ID.create()
      yield* sessions.prompt({ sessionID: link.child_id, id: newer, text: "new unknown-owner work", resume: false })
      yield* SessionInbox.promoteExact(graph.db, bus, link.child_id, newer, Effect.void)
      yield* graph.db
        .update(SessionExecutionTable)
        .set({ state: "active", desired_active: true, process: null })
        .where(eq(SessionExecutionTable.session_id, link.child_id))
      yield* execution.prepareRecovery
      const reached = yield* Queue.unbounded<void>()
      requests.preparation = { sessionID: link.child_id, reached }
      const prompt = yield* sessions
        .prompt({ sessionID: link.child_id, text: "must still wait", resume: false })
        .pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Queue.take(reached)
      yield* execution.recover(graph.root.id)
      yield* execution.awaitIdle(graph.root.id)
      expect(prompt.pollUnsafe()).toBeUndefined()
      expect(yield* graph.children.result(link)).toBeUndefined()
      expect(requests.items).toHaveLength(2)
      expect(yield* SessionInbox.list(graph.db, link.child_id)).toEqual([])
      yield* Fiber.interrupt(prompt)
      yield* execution.deferRecovery()
    }),
  )

  for (const mode of ["foreground", "background"] as const)
    completionIt.live(`PASS2 verified terminal ${mode} child releases readiness without provider replay`, () =>
      Effect.gen(function* () {
        const graph = yield* recoveryGraph(2)
        const link = graph.links[0]
        if (!link) return yield* Effect.die("Missing current child")
        const execution = yield* SessionExecution.Service
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const requests = yield* CompletionRequests
        expect(yield* execution.recoverChild(link.prompt_id)).toBe(true)
        yield* execution.awaitIdle(link.child_id)
        expect((yield* graph.children.result(link))?.status).toBe("completed")
        expect(yield* graph.children.settle(link)).toBe(true)
        if (mode === "background") yield* graph.children.promote(link.prompt_id)
        yield* execution.prepareRecovery
        const promptID = SessionMessage.ID.create()
        const ready = yield* execution.awaitPrepared(link.child_id).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* execution.recover(graph.root.id)
        yield* execution.awaitIdle(graph.root.id)
        if (mode === "background") {
          const delivered = yield* Deferred.make<void>()
          yield* bus.listen((event) => {
            if (event.type !== SessionEvent.InboxDelivered.type) return Effect.void
            const data = Schema.decodeUnknownSync(SessionEvent.InboxDelivered.data)(event.data)
            return data.inboxID === link.notification_id
              ? Deferred.succeed(delivered, undefined).pipe(Effect.asVoid)
              : Effect.void
          })
          const restart = yield* SessionRestart.Service
          yield* restart.resumeSuspendedSessions
          yield* Deferred.await(delivered).pipe(Effect.timeout("3 seconds"))
          yield* execution.awaitIdle(graph.root.id)
        }
        expect(Exit.isSuccess(yield* Fiber.join(ready).pipe(Effect.timeout("3 seconds"), Effect.exit))).toBe(true)
        yield* execution.awaitPrepared(link.child_id).pipe(Effect.timeout("3 seconds"))
        yield* sessions.prompt({
          sessionID: link.child_id,
          id: promptID,
          text: "later deliberate child input",
          resume: false,
        })
        expect((yield* SessionInbox.list(graph.db, link.child_id)).map((item) => item.id)).toEqual([promptID])
        expect(requests.items).toHaveLength(mode === "background" ? 3 : 2)
        expect((yield* graph.owner.read(graph.root.id))?.state).toBe("completed")
      }),
    )

  completionIt.live("PASS1 native child prompt and shell wait before admission or dispatch", () =>
    Effect.gen(function* () {
      const graph = yield* recoveryGraph(2)
      const link = graph.links[0]
      if (!link) return yield* Effect.die("Missing child")
      const execution = yield* SessionExecution.Service
      const sessions = yield* Session.Service
      const requests = yield* CompletionRequests
      yield* execution.prepareRecovery
      const reached = yield* Queue.unbounded<void>()
      requests.preparation = { sessionID: link.child_id, reached }
      const before = yield* graph.store.context(link.child_id)
      const inbox = yield* SessionInbox.list(graph.db, link.child_id)
      const prompt = yield* sessions
        .prompt({ sessionID: link.child_id, text: "must wait", resume: false })
        .pipe(Effect.forkScoped({ startImmediately: true }))
      const shell = yield* sessions
        .shell({ sessionID: link.child_id, command: "printf must-wait" })
        .pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Queue.take(reached)
      yield* Queue.take(reached)
      expect(prompt.pollUnsafe()).toBeUndefined()
      expect(shell.pollUnsafe()).toBeUndefined()
      expect(yield* graph.store.context(link.child_id)).toEqual(before)
      expect(yield* SessionInbox.list(graph.db, link.child_id)).toEqual(inbox)
      expect(requests.items).toHaveLength(0)
      yield* Fiber.interrupt(prompt)
      yield* Fiber.interrupt(shell)
      yield* execution.deferRecovery()
      yield* execution.awaitPrepared(link.child_id)
    }),
  )

  completionIt.live("PASS1 a child prompt admitted during terminal settlement rings the native successor", () =>
    Effect.gen(function* () {
      const graph = yield* recoveryGraph(1)
      const locations = yield* LocationServiceMap.Service
      const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(graph.root.location)))
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const requests = yield* CompletionRequests
      requests.settlement = { parent: graph.root.id, entered, release }
      const launch = (callID: string, sessionID?: Session.ID) =>
        executePreparedBackground(registry, {
          sessionID: graph.root.id,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: callID,
            name: SubagentTool.name,
            input: {
              agent: "reviewer",
              description: "settlement arrival",
              prompt: callID,
              ...(sessionID ? { sessionID } : {}),
            },
          },
        })
      const first = yield* launch("pass1-old-prompt").pipe(
        Effect.timeout("3 seconds"),
        Effect.tapCause(() => Effect.logError("PASS1 first child launch")),
      )
      const childID = outputSessionID(first.metadata)
      yield* Deferred.await(entered).pipe(
        Effect.timeout("3 seconds"),
        Effect.tapCause(() => Effect.logError("PASS1 child settlement entry")),
      )
      const permit = yield* graph.owner.begin(graph.root.id)
      if (!permit) return yield* Effect.die("Missing parked parent")
      yield* graph.owner.settle(permit, "parked")
      yield* launch("pass1-new-prompt", childID).pipe(
        Effect.timeout("3 seconds"),
        Effect.tapCause(() => Effect.logError("PASS1 second child launch")),
      )
      const links = yield* graph.children.links(graph.root.id)
      const link = links.find((link) => link.parent_call_id === "pass1-new-prompt")
      if (!link) return yield* Effect.die("Missing new prompt link")
      yield* Deferred.succeed(release, undefined)
      const jobs = yield* Job.Service
      const result = yield* jobs.wait({ id: `child:${childID}:${link.prompt_id}` })
      expect(result.info?.status).toBe("completed")
      expect((yield* graph.children.result(link))?.status).toBe("completed")
      expect((yield* CompletionRequests).items).toHaveLength(2)
      expect(yield* SessionInbox.list(graph.db, childID)).toEqual([])
    }),
  )

  completionIt.live("PASS1 two actual background children each schedule an isolated parent notice", () =>
    Effect.gen(function* () {
      const graph = yield* recoveryGraph(1)
      const requests = yield* CompletionRequests
      const locations = yield* LocationServiceMap.Service
      const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(graph.root.location)))
      const bus = yield* Bus.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const held = yield* Deferred.make<void>()
      const admitFirst = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(admitFirst, undefined))
      const delivered = yield* Deferred.make<void>()
      const admitted = yield* Deferred.make<void>()
      const childrenEntered = yield* Deferred.make<void>()
      const releaseChildren = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(releaseChildren, undefined))
      requests.barrier = { entered: childrenEntered, release: releaseChildren }
      let notices = 0
      let admissions = 0
      const noticeIDs = new Set<SessionMessage.ID>()
      yield* bus.listen((event) => {
        if (event.type === SessionEvent.InboxEnqueued.type) {
          const data = Schema.decodeUnknownSync(SessionEvent.InboxEnqueued.data)(event.data)
          if (data.sessionID !== graph.root.id || data.item.type !== "synthetic") return Effect.void
          noticeIDs.add(data.inboxID)
          admissions++
          if (admissions === 1)
            return Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(admitFirst)))
          if (admissions === 2) return Deferred.succeed(admitted, undefined).pipe(Effect.asVoid)
        }
        if (event.type === SessionEvent.InboxDelivered.type) {
          const data = Schema.decodeUnknownSync(SessionEvent.InboxDelivered.data)(event.data)
          if (data.sessionID !== graph.root.id || !noticeIDs.has(data.inboxID)) return Effect.void
          notices++
          if (notices === 2) return Deferred.succeed(delivered, undefined).pipe(Effect.asVoid)
        }
        return Effect.void
      })
      const launch = (id: string) =>
        executePreparedBackground(registry, {
          sessionID: graph.root.id,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id,
            name: SubagentTool.name,
            input: { agent: "reviewer", description: id, prompt: id },
          },
        })
      yield* launch("pass1-notice-one").pipe(
        Effect.timeout("3 seconds"),
        Effect.tapCause(() => Effect.logError("PASS1 first background launch")),
      )
      const second = yield* launch("pass1-notice-two").pipe(
        Effect.timeout("3 seconds"),
        Effect.tapCause(() => Effect.logError("PASS1 second background launch")),
      )
      const childID = outputSessionID(second.metadata)
      yield* Deferred.await(childrenEntered)
      requests.barrier = undefined
      yield* Deferred.succeed(releaseChildren, undefined)
      yield* Deferred.await(held).pipe(
        Effect.timeout("3 seconds"),
        Effect.tapCause(() => Effect.logError("PASS1 held notice entry")),
      )
      yield* graph.children.links(graph.root.id).pipe(
        Effect.repeat({
          until: (links) => links.some((link) => link.child_id === childID && link.notification_state === "claimed"),
        }),
        Effect.timeout("3 seconds"),
      )
      requests.barrier = { entered, release }
      yield* Deferred.succeed(admitFirst, undefined)
      yield* Deferred.await(entered)
      yield* Deferred.await(admitted)
      requests.barrier = undefined
      const admission = yield* SessionInbox.Service
      const backlog = SessionMessage.ID.create()
      yield* admission.admit({
        sessionID: graph.root.id,
        id: backlog,
        item: { type: "user", delivery: "queue", payload: { text: "must remain queued" } },
      })
      yield* Deferred.succeed(release, undefined)
      expect(Exit.isSuccess(yield* Deferred.await(delivered).pipe(Effect.timeout("3 seconds"), Effect.exit))).toBe(true)
      const execution = yield* SessionExecution.Service
      yield* execution.awaitIdle(graph.root.id)
      expect(requests.items).toHaveLength(4)
      expect((yield* SessionInbox.list(graph.db, graph.root.id)).map((item) => item.id)).toEqual([backlog])
    }),
  )

  completionIt.live(
    "explicit warned recovery continues the existing quarantined graph without admitting or draining user backlog",
    () =>
      Effect.gen(function* () {
        const graph = yield* recoveryGraph(2)
        yield* graph.db
          .update(SessionExecutionTable)
          .set({ state: "recovery_needed", process: null, crash_attempts: 3 })
          .where(eq(SessionExecutionTable.session_id, graph.root.id))
        const execution = yield* SessionExecution.Service
        const inbox = yield* SessionInbox.Service
        const backlog = SessionMessage.ID.create()
        yield* inbox.admit({
          id: backlog,
          sessionID: graph.root.id,
          item: { type: "user", delivery: "queue", payload: { text: "manual recovery must not dispatch this" } },
        })
        const scope = { sessionID: graph.root.id, projectID: graph.root.projectID, ...graph.root.location }
        const status = yield* execution.recoveryStatus(scope)
        if (!status.executionID || !status.lineage) return yield* Effect.die("Missing status identity")
        const accepted = yield* execution.continueRecovery({
          scope,
          executionID: status.executionID,
          lineage: status.lineage,
          fence: status.fence,
          state: status.state,
          acknowledgeUncertainEffects: true,
          reason: "Fake fixture inspected and explicitly resumed",
        })
        expect(accepted.fence).toBe(status.fence + 1)
        yield* execution.awaitIdle(graph.root.id)
        expect((yield* CompletionRequests).items).toHaveLength(2)
        expect((yield* graph.owner.read(graph.root.id))?.state).toBe("completed")
        expect(yield* inbox.list(graph.root.id)).toMatchObject([{ id: backlog }])
        expect((yield* graph.store.context(graph.root.id)).filter((message) => message.type === "user")).toHaveLength(1)
      }),
  )
  completionIt.live("reconstructs a missing known-unstarted child admission from its persisted prepared payload", () =>
    Effect.gen(function* () {
      const graph = yield* recoveryGraph(2)
      const link = graph.links[0]
      if (!link?.prepared) return yield* Effect.die("Missing prepared fixture payload")
      yield* graph.children.prepare(link.prompt_id, {
        ...link.prepared,
        text: "already transformed before interruption",
      })
      yield* graph.db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, link.prompt_id))
      const execution = yield* SessionExecution.Service
      yield* execution.recover(graph.root.id)
      const requests = yield* CompletionRequests
      expect(requests.items).toHaveLength(2)
      expect(JSON.stringify(requests.items[0]?.messages)).toContain("already transformed before interruption")
      const context = yield* graph.store.context(link.child_id)
      expect(context.filter((message) => message.type === "user")).toMatchObject([
        { id: link.prompt_id, text: "already transformed before interruption" },
      ])
      expect((yield* graph.children.links(graph.root.id)).map((value) => value.child_id)).toEqual([link.child_id])
    }),
  )

  completionIt.live("a failed background Job does not suppress recovery of its still-pending child prompt", () =>
    Effect.gen(function* () {
      const graph = yield* recoveryGraph(2)
      const link = graph.links[0]
      if (!link) return yield* Effect.die("Missing background fixture link")
      yield* graph.children.promote(link.prompt_id)
      const permit = yield* graph.owner.begin(graph.root.id, true)
      if (!permit) return yield* Effect.die("Missing fixture parent owner")
      yield* graph.owner.settle(permit, "completed")
      yield* graph.store.release(graph.root.id)
      const recovery = {
        kind: "subagent" as const,
        parentSessionID: link.parent_id,
        childSessionID: link.child_id,
        parentMessageID: link.parent_message_id,
        parentCallID: link.parent_call_id,
        promptID: link.prompt_id,
        agent: link.agent,
        description: link.description,
      }
      const id = SubagentJob.id(recovery)
      yield* graph.db.insert(JobTable).values({
        id,
        notification_id: link.notification_id,
        session_id: link.parent_id,
        child_session_id: link.child_id,
        kind: "subagent",
        title: link.description,
        status: "error",
        output: null,
        error: "Previous recovery deferred",
        recovery,
      })
      const admitted = yield* Deferred.make<void>()
      const delivered = yield* Deferred.make<void>()
      const bus = yield* Bus.Service
      yield* bus.project(SessionEvent.InboxDelivered, (event) =>
        event.data.sessionID === link.parent_id && event.data.inboxID === link.notification_id
          ? Deferred.succeed(delivered, undefined).pipe(Effect.asVoid)
          : Effect.void,
      )
      yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
        event.data.inboxID === link.notification_id
          ? Deferred.succeed(admitted, undefined).pipe(Effect.asVoid)
          : Effect.void,
      )
      const restart = yield* SessionRestart.Service
      const jobs = yield* Job.Service
      yield* restart.resumeSuspendedSessions
      expect(yield* jobs.get(id)).toBeDefined()
      yield* Deferred.await(admitted)
      yield* jobs.pendingBackground.pipe(Effect.repeat({ until: (pending) => pending.length === 0 }))
      // Outbox acknowledgement precedes the asynchronous parent wake. Join that exact drain.
      yield* Deferred.await(delivered).pipe(Effect.timeout("3 seconds"), Effect.orDie)
      const sessions = yield* Session.Service
      yield* sessions.wait(link.parent_id)
      expect((yield* CompletionRequests).items).toHaveLength(2)
      expect((yield* graph.children.read(link.prompt_id))?.notification_state).toBe("delivered")
      expect(
        (yield* sessions.context(link.parent_id)).filter(
          (message) => message.type === "synthetic" && message.id === link.notification_id,
        ),
      ).toHaveLength(1)
    }),
  )

  reopenIt.live(
    "reopens a disposed native parent-child-grandchild graph without replaying a tool or draining queued input",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(
          Effect.promise(() => tmpdir()),
          (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
        )
        const filename = path.join(dir.path, "recovery.sqlite")
        const persisted = yield* Effect.gen(function* () {
          const graph = yield* recoveryGraph(3, dir.path)
          const execution = yield* SessionExecution.Service
          const requests = yield* CompletionRequests
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          requests.barrier = { entered, release }
          const inbox = yield* SessionInbox.Service
          const queuedID = SessionMessage.ID.create()
          yield* inbox.admit({
            id: queuedID,
            sessionID: graph.root.id,
            item: { type: "user", delivery: "queue", payload: { text: "do not run backlog" } },
          })
          yield* execution
            .recover(graph.root.id)
            .pipe(Effect.ignoreCause, Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(entered)
          expect(requests.items).toHaveLength(1)
          return {
            root: graph.root.id,
            sessions: graph.sessions.map((session) => session.id),
            links: graph.links,
            queuedID,
          }
        }).pipe(Effect.provide(completionLayer(filename)), Effect.scoped)
        yield* Effect.gen(function* () {
          const execution = yield* SessionExecution.Service
          const restart = yield* SessionRestart.Service
          const db = (yield* Database.Service).db
          const owner = yield* SessionExecutionStore.make(db)
          for (const id of persisted.sessions) expect((yield* owner.read(id))?.state).toBe("parked")
          const api = yield* Session.Service
          yield* withSubagent((yield* api.get(persisted.root)).location)
          yield* restart.resumeSuspendedSessions
          yield* execution.awaitPrepared(persisted.root)
          yield* execution.awaitIdle(persisted.root)
          expect((yield* CompletionRequests).items).toHaveLength(3)
          const store = yield* SessionStore.Service
          for (const link of persisted.links) {
            const message = (yield* store.message(link.parent_message_id))?.message
            expect(
              message?.type === "assistant"
                ? message.content.find((part) => part.type === "tool")?.state.status
                : undefined,
            ).toBe("completed")
          }
          const inbox = yield* SessionInbox.Service
          expect(yield* inbox.list(persisted.root)).toMatchObject([{ id: persisted.queuedID }])
          for (const id of persisted.sessions) expect((yield* owner.read(id))?.state).toBe("completed")
        }).pipe(Effect.provide(completionLayer(filename)), Effect.scoped)
      }),
  )

  completionIt.live("quarantines a durable dependency cycle before any provider request", () =>
    Effect.gen(function* () {
      const graph = yield* recoveryGraph(2)
      const child = graph.sessions[1]
      const first = graph.links[0]
      if (!child || !first) return yield* Effect.die("Missing cycle fixture")
      const bus = yield* Bus.Service
      yield* SessionInbox.promoteExact(graph.db, bus, child.id, first.prompt_id, Effect.void)
      yield* graph.db.update(SessionTable).set({ parent_id: child.id }).where(eq(SessionTable.id, graph.root.id))
      const publisher = createStreamEventPublisher(bus, {
        sessionID: child.id,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.ID.make("reviewer"),
        model: childModel,
        metadataKey: "fake",
        started: 0,
      })
      yield* publisher.publish({ type: "tool-call", id: "cycle", name: "subagent", input: { prompt: "cycle" } })
      const message = (yield* graph.store.context(child.id)).find((message) => message.type === "assistant")
      if (!message) return yield* Effect.die("Missing cycle assistant")
      yield* graph.children.register({
        prompt_id: graph.rootPrompt,
        child_id: graph.root.id,
        parent_id: child.id,
        parent_message_id: message.id,
        parent_call_id: "cycle",
        directory: graph.root.location.directory,
        agent: toolIdentity.agent,
        model: parentModel,
        description: "cycle",
        source: "tool",
        input: { prompt: "cycle" },
        mode: "foreground",
      })
      yield* publisher.close
      const execution = yield* SessionExecution.Service
      expect(Exit.isFailure(yield* Effect.exit(execution.recover(graph.root.id)))).toBe(true)
      expect((yield* graph.owner.read(graph.root.id))?.state).toBe("recovery_needed")
      expect((yield* CompletionRequests).items).toHaveLength(0)
    }),
  )

  completionIt.live("recovers grandchild then child then parent through native execution and real TestLLM calls", () =>
    Effect.gen(function* () {
      const graph = yield* recoveryGraph(3)
      const requests = yield* CompletionRequests
      const execution = yield* SessionExecution.Service
      const inbox = yield* SessionInbox.Service
      const backlog = SessionMessage.ID.create()
      yield* inbox.admit({
        id: backlog,
        sessionID: graph.root.id,
        item: { type: "user", delivery: "queue", payload: { text: "must remain queued" } },
      })
      yield* execution.recover(graph.root.id)
      yield* Effect.forEach(graph.sessions, (session) => execution.awaitIdle(session.id))
      expect(requests.items).toHaveLength(3)
      expect(JSON.stringify(requests.items[0]?.messages)).toContain("recovery prompt 2")
      expect(JSON.stringify(requests.items[1]?.messages)).toContain("recovery prompt 1")
      expect(JSON.stringify(requests.items[2]?.messages)).toContain("recovery prompt 0")
      for (const link of graph.links) {
        const message = (yield* graph.store.message(link.parent_message_id))?.message
        if (message?.type !== "assistant") return yield* Effect.die("Missing parent call")
        expect(message.content.find((part) => part.type === "tool")?.state).toMatchObject({
          status: "completed",
          metadata: { sessionID: link.child_id, messageID: link.prompt_id },
        })
      }
      expect(yield* inbox.list(graph.root.id)).toMatchObject([{ id: backlog }])
      expect((yield* graph.store.context(graph.root.id)).filter((message) => message.type === "user")).toHaveLength(1)
      expect((yield* graph.store.context(graph.root.id)).some((message) => message.type === "synthetic")).toBe(false)
      expect((yield* graph.owner.read(graph.root.id))?.state).toBe("completed")
    }),
  )

  for (const state of ["live", "unknown", "quarantined"] as const)
    completionIt.live(`defers a ${state} child without a provider request`, () =>
      Effect.gen(function* () {
        const graph = yield* recoveryGraph(2)
        const child = graph.sessions[1]
        if (!child) return yield* Effect.die("Missing child")
        yield* graph.owner.prepareChild(child.id)
        const permit = yield* graph.owner.begin(child.id, true)
        if (!permit) return yield* Effect.die("Missing child owner")
        if (state === "unknown")
          yield* graph.db
            .update(SessionExecutionTable)
            .set({ process: null })
            .where(eq(SessionExecutionTable.session_id, child.id))
        if (state === "quarantined")
          yield* graph.db
            .update(SessionExecutionTable)
            .set({ state: "recovery_needed" })
            .where(eq(SessionExecutionTable.session_id, child.id))
        const execution = yield* SessionExecution.Service
        expect(Exit.isFailure(yield* Effect.exit(execution.recover(graph.root.id)))).toBe(true)
        expect((yield* graph.owner.read(graph.root.id))?.state).toBe(
          state === "quarantined" ? "recovery_needed" : "parked",
        )
        expect((yield* CompletionRequests).items).toHaveLength(0)
        yield* graph.owner.settle(permit, "parked")
      }),
    )

  completionIt.live("parent Stop interrupts an executing recovered child and prevents late settlement or restart", () =>
    Effect.gen(function* () {
      HangDiagnostics.diagnostics.sample()
      const graph = yield* recoveryGraph(2)
      const requests = yield* CompletionRequests
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      requests.barrier = { entered, release }
      const execution = yield* SessionExecution.Service
      const recovering = yield* execution
        .recover(graph.root.id)
        .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }))
      yield* Deferred.await(entered)
      expect(yield* execution.interrupt(graph.root.id)).toBe(true)
      yield* Effect.forEach(graph.sessions, (session) => execution.awaitIdle(session.id))
      yield* Fiber.join(recovering)
      yield* Deferred.succeed(release, undefined)
      expect(requests.items).toHaveLength(1)
      expect((yield* graph.owner.read(graph.root.id))?.state).toBe("cancelled")
      const link = graph.links[0]
      if (!link) return yield* Effect.die("Missing child link")
      expect((yield* graph.owner.read(link.child_id))?.state).toBe("cancelled")
      expect(yield* graph.children.settle(link)).toBe(false)
      expect(Exit.isFailure(yield* Effect.exit(execution.recover(graph.root.id)))).toBe(true)
      expect(requests.items).toHaveLength(1)
      if (HangDiagnostics.diagnostics.enabled) {
        const markers = HangDiagnostics.diagnostics.sample().markers
        expect(markers).toContainEqual(
          expect.objectContaining({
            kind: "task.stop.requested",
            parentID: graph.root.id,
            childID: link.child_id,
            promptID: link.prompt_id,
            callID: link.parent_call_id,
          }),
        )
        expect(markers).toContainEqual(
          expect.objectContaining({
            kind: "execution.settled",
            sessionID: link.child_id,
            state: "cancelled",
            cause: "user",
          }),
        )
        expect(markers.some((row) => row.sessionID === link.child_id && row.outcome === "succeeded")).toBe(false)
      }
    }),
  )

  completionIt.live(
    "an unavailable saved child agent quarantines the dependency without guessing a default agent",
    () =>
      Effect.gen(function* () {
        const graph = yield* recoveryGraph(2)
        const locations = yield* LocationServiceMap.Service
        yield* Agent.Service.use((agents) =>
          agents.transform((editor) => editor.remove(Agent.ID.make("reviewer"))),
        ).pipe(Effect.provide(locations.get(graph.root.location)))
        const execution = yield* SessionExecution.Service
        expect(Exit.isFailure(yield* Effect.exit(execution.recover(graph.root.id)))).toBe(true)
        expect((yield* graph.owner.read(graph.root.id))?.state).toBe("recovery_needed")
        expect((yield* CompletionRequests).items).toHaveLength(0)
      }),
  )

  completionIt.live("admits one durable completion across live delivery and restart replay", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          HangDiagnostics.diagnostics.sample()
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({
            location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
            model: parentModel,
            title: "Completion recipient",
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          // This leaf invocation starts from the persisted background-call boundary.
          const db = (yield* Database.Service).db
          const owner = yield* SessionExecutionStore.make(db)
          const permit = yield* owner.begin(parent.id)
          if (!permit) return yield* Effect.die("Missing parent fixture owner")
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: parent.id,
            assistantMessageID: toolIdentity.messageID,
            agent: toolIdentity.agent,
            model: parentModel,
            started: 0,
          })
          yield* bus.publish(SessionEvent.Tool.Input.Started, {
            sessionID: parent.id,
            assistantMessageID: toolIdentity.messageID,
            id: "call-completion-replay",
            name: "subagent",
          })
          yield* bus.publish(SessionEvent.Tool.Called, {
            sessionID: parent.id,
            assistantMessageID: toolIdentity.messageID,
            id: "call-completion-replay",
            executed: false,
            input: { agent: "reviewer", description: "background review", prompt: "review", background: true },
          })
          yield* bus.publish(SessionEvent.Tool.Success, {
            sessionID: parent.id,
            assistantMessageID: toolIdentity.messageID,
            id: "call-completion-replay",
            executed: false,
            content: [{ type: "text", text: "Background call admitted" }],
          })
          yield* owner.settle(permit, "completed")
          const admitted = yield* Deferred.make<Job.Background>()
          const notifications: SessionMessage.ID[] = []
          yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
            Effect.gen(function* () {
              if (event.data.sessionID !== parent.id || event.data.item.type !== "synthetic") return
              notifications.push(event.data.inboxID)
              const marker = (yield* jobs.pendingBackground).find((job) => job.notificationID === event.data.inboxID)
              // The marker must survive until admission commits, not merely until delivery starts.
              expect(marker?.status).toBe("completed")
              if (marker) yield* Deferred.succeed(admitted, marker)
            }),
          )

          const result = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-completion-replay",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "background review", prompt: "review", background: true },
            },
          })
          const marker = yield* Deferred.await(admitted)
          yield* jobs.pendingBackground.pipe(Effect.repeat({ until: (pending) => pending.length === 0 }))
          yield* sessions.wait(parent.id)
          const messages = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
          expect(messages).toEqual([
            expect.objectContaining({
              id: marker.notificationID,
              description: "background review",
              text: `<background-result kind="subagent" sessionID="${outputSessionID(result.metadata)}" state="completed" description="background review">\n${childText}\n</background-result>`,
              metadata: expect.objectContaining({
                source: "subagent",
                childID: outputSessionID(result.metadata),
                agent: "reviewer",
                state: "completed",
              }),
            }),
          ])

          // Reproduce a crash after admission but before acknowledgment using the real persisted row.
          const database = yield* Database.Service
          yield* database.db
            .insert(JobTable)
            .values({
              notification_id: marker.notificationID,
              id: marker.id,
              session_id: parent.id,
              child_session_id: outputSessionID(result.metadata),
              kind: marker.recovery.kind,
              title: "background review",
              status: marker.status,
              output: marker.output ?? null,
              error: marker.error ?? null,
              recovery: marker.recovery,
            })
            .run()
          const restart = yield* SessionRestart.Service
          yield* restart.resumeSuspendedSessions
          yield* jobs.pendingBackground.pipe(Effect.repeat({ until: (pending) => pending.length === 0 }))
          yield* sessions.wait(parent.id)
          expect(notifications).toEqual([marker.notificationID])
          expect((yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")).toEqual(
            messages,
          )
          expect(yield* jobs.pendingBackground).toEqual([])
          expect((yield* CompletionRequests).items).toHaveLength(2)
          const markers = HangDiagnostics.diagnostics.sample().markers
          if (HangDiagnostics.diagnostics.enabled) {
            if (marker.recovery.kind !== "subagent" || !marker.recovery.promptID)
              return yield* Effect.die("Missing linked subagent fixture")
            const admitted = markers.filter((row) => row.kind === "notification.admitted" && row.parentID === parent.id)
            expect(admitted).toHaveLength(1)
            expect(admitted[0]).toMatchObject({
              childID: outputSessionID(result.metadata),
              messageID: marker.notificationID,
              promptID: marker.recovery.promptID,
              callID: "call-completion-replay",
            })
            const admission = markers.findIndex((row) => row === admitted[0])
            const promptID = marker.recovery.promptID
            const verified = markers.findIndex(
              (row) => row.kind === "task.result.verified" && row.promptID === promptID,
            )
            const parentSettlement = markers.findIndex(
              (row) => row.kind === "execution.settled" && row.sessionID === parent.id && row.outcome === "succeeded",
            )
            const notificationSettlement = markers.findIndex(
              (row) =>
                row.kind === "notification.parent.settled" &&
                row.sessionID === parent.id &&
                row.messageID === marker.notificationID,
            )
            expect(verified).toBeGreaterThanOrEqual(0)
            expect(admission).toBeGreaterThan(verified)
            expect(parentSettlement).toBeGreaterThan(admission)
            expect(notificationSettlement).toBeGreaterThan(parentSettlement)
          } else {
            expect(markers).toEqual([])
          }
        }),
      ),
    ),
  )

  productionIt.live("registers globally while resolving agents from the caller location", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const session = yield* Session.Service
          const parent = yield* session.create({ location })
          yield* withSubagent(parent.location)

          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          expect((yield* registry.snapshot()).definitions.map((tool) => tool.name)).toContain(SubagentTool.name)
          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-primary",
                name: SubagentTool.name,
                input: { agent: "primary", description: "primary", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: { type: "tool.execution", message: "Agent primary cannot run as a subagent" },
          })
        }),
      ),
    ),
  )

  it.live("prevents subagents from launching subagents by default", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent" })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-nested-subagent",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "nested", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: expect.stringContaining("Subagent depth limit reached (1)"),
            },
          })
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)
        }),
      ),
    ),
  )

  const nested = subagentTest(JSON.stringify({ experimental: { subagent_depth: 2 } }))
  nested.live("allows nested subagents up to the configured depth", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent", model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-configured-nested-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "nested", prompt: "should run", background: true },
            },
          })

          expect(settled).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { status: "running" },
            content: [{ type: "text", text: expect.stringContaining("working in the background") }],
          })
          expect(settled.metadata).toEqual({
            sessionID: outputSessionID(settled.metadata),
            status: "running",
          })
          expect((yield* sessions.get(outputSessionID(settled.metadata))).parentID).toBe(parent.id)
        }),
      ),
    ),
  )

  it.live("starts a child session and returns the running handle", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const progress: Tool.Metadata[] = []

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            progress: (update) => Effect.sync(() => progress.push(update)),
            call: {
              type: "tool-call",
              id: "call-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "review", prompt: "review this", model: "", sessionID: "", background: true },
            },
          })

          expect(settled).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { status: "running" },
            content: [{ type: "text", text: expect.stringContaining("working in the background") }],
          })
          const child = yield* sessions.get(outputSessionID(settled.metadata))
          expect(settled.output).toMatchObject({ sessionID: child.id, status: "running" })
          expect(settled.output.output).toContain(`sessionID: ${child.id}`)
          expect(settled.metadata).toEqual({ sessionID: child.id, status: "running" })
          expect(progress[0]).toMatchObject({
            sessionID: child.id,
            status: "running",
            messageID: expect.any(String),
            parentMessageID: toolIdentity.messageID,
            parentCallID: "call-subagent",
          })
          expect(child).toMatchObject({
            parentID: parent.id,
            location: parent.location,
            agent: "reviewer",
            model: childModel,
          })
          expect((yield* sessions.context(child.id)).find((message) => message.type === "user")?.text).toBe(
            "You are a subagent spawned by another session.\nreview this",
          )

          const fallback = yield* executePreparedBackground(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-fallback",
              name: SubagentTool.name,
              input: { agent: "fallback", description: "fallback", prompt: "fallback" },
            },
          })
          const fallbackChild = yield* sessions.get(outputSessionID(fallback.metadata))
          expect(fallbackChild).toMatchObject({ parentID: parent.id, model: parentModel })
        }),
      ),
    ),
  )

  it.live("continues an existing child session", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          const first = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-first",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "review", prompt: "review this", background: true },
            },
          })
          const childID = outputSessionID(first.metadata)
          const second = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-second",
              name: SubagentTool.name,
              input: {
                agent: "reviewer",
                description: "follow up",
                prompt: "continue this",
                background: true,
                sessionID: childID,
                model: "",
              },
            },
          })

          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(1)
          expect((yield* sessions.get(childID)).title).toBe("review")
          const prompts = [
            ...(yield* sessions.context(childID)).flatMap((message) => (message.type === "user" ? [message.text] : [])),
            ...(yield* sessions.inbox(childID)).flatMap((item) => (item.type === "user" ? [item.payload.text] : [])),
          ]
          expect(prompts).toEqual(["You are a subagent spawned by another session.\nreview this", "continue this"])
          expect(second).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: childID, status: "running" },
          })
        }),
      ),
    ),
  )

  it.live("steers a running child session in the background", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          const child = yield* sessions.create({
            parentID: parent.id,
            title: "review",
            agent: Agent.ID.make("reviewer"),
            model: childModel,
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          yield* jobs.start({ id: child.id, type: SubagentTool.name, run: Effect.never })

          const result = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-running-subagent",
              name: SubagentTool.name,
              input: {
                agent: "reviewer",
                description: "follow up",
                prompt: "continue while running",
                background: true,
                sessionID: child.id,
              },
            },
          })

          expect(result).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: child.id, status: "running" },
          })
          expect((yield* sessions.context(child.id)).find((message) => message.type === "user")?.text).toBe(
            "continue while running",
          )
          expect((yield* jobs.get(child.id))?.status).toBe("running")
          yield* jobs.cancel(child.id)
        }),
      ),
    ),
  )

  completionIt.live("follow-ups to a running child return immediately and notify once", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const llm = yield* TestLLM.Test
          const gate = yield* llm.gate()
          const delivered = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )
          const call = (id: string, input: { sessionID?: Session.ID }) =>
            executePreparedBackground(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id,
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "review", prompt: id, ...input },
              },
            }).pipe(Effect.timeout("2 seconds"))

          const launched = yield* call("call-launch", {})
          const childID = outputSessionID(launched.metadata)
          yield* gate.started
          const steered = yield* call("call-steer", { sessionID: childID })
          const followed = yield* call("call-steer-again", { sessionID: childID })
          ;[launched, steered, followed].forEach((result) =>
            expect(result).toMatchObject({ metadata: { sessionID: childID, status: "running" } }),
          )
          expect((yield* jobs.pendingBackground).map((job) => job.id)).toHaveLength(3)

          yield* gate.release
          yield* Fiber.join(delivered).pipe(Effect.timeout("2 seconds"))
          yield* sessions.wait(parent.id)
          const notices = (yield* sessions.context(parent.id))
            .filter((message) => message.type === "synthetic")
            .filter((message) => message.metadata?.source === "subagent")
          expect(notices).toHaveLength(1)
          expect(notices[0]?.text).toContain(
            `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
          )
          expect(yield* jobs.pendingBackground).toEqual([])
        }),
      ),
    ),
  )

  it.live("rejects unrelated children and switches agents on continuation", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          const otherParent = yield* sessions.create({ location, model: parentModel })
          const unrelated = yield* sessions.create({
            parentID: otherParent.id,
            title: "other review",
            agent: Agent.ID.make("reviewer"),
          })
          const switched = yield* sessions.create({
            parentID: parent.id,
            title: "fallback review",
            agent: Agent.ID.make("fallback"),
            model: parentModel,
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const call = (sessionID: Session.ID, id: string, agent = "reviewer") =>
            executePreparedBackground(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call" as const,
                id,
                name: SubagentTool.name,
                input: { agent, description: "follow up", prompt: "continue", sessionID },
              },
            })

          const missing = Session.ID.create()
          expect(yield* call(missing, "call-missing-child")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Subagent session not found: ${missing}`,
            },
          })
          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-malformed-child-id",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "follow up", prompt: "continue", sessionID: "placeholder" },
              },
            }),
          ).toMatchObject({
            status: "error",
            error: { message: expect.stringContaining('sessionID: Expected a string starting with "ses"') },
          })
          expect(yield* call(parent.id, "call-parent-id")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Session ${parent.id} is not a child of the current session`,
            },
          })
          expect(yield* call(unrelated.id, "call-unrelated-child")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Session ${unrelated.id} is not a child of the current session`,
            },
          })
          const moved = yield* sessions.create({
            parentID: parent.id,
            agent: Agent.ID.make("fallback"),
            model: parentModel,
          })
          const foreign = yield* Effect.acquireRelease(
            Effect.promise(() => tmpdir()),
            (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
          )
          const database = yield* Database.Service
          yield* database.db
            .update(SessionTable)
            .set({ directory: AbsolutePath.make(foreign.path) })
            .where(eq(SessionTable.id, moved.id))
            .run()
            .pipe(Effect.orDie)
          expect(yield* call(moved.id, "call-moved-child")).toMatchObject({
            status: "error",
            error: { message: `Session ${moved.id} does not share the current parent's location` },
          })
          expect((yield* sessions.get(moved.id)).agent).toBe(Agent.ID.make("fallback"))
          expect(yield* sessions.inbox(moved.id)).toEqual([])
          yield* database.db
            .update(SessionTable)
            .set({ directory: parent.location.directory, workspace_id: Workspace.ID.make("wrk_foreign") })
            .where(eq(SessionTable.id, moved.id))
            .run()
            .pipe(Effect.orDie)
          expect(yield* call(moved.id, "call-foreign-workspace")).toMatchObject({
            status: "error",
            error: { message: `Session ${moved.id} does not share the current parent's location` },
          })
          expect(yield* sessions.inbox(moved.id)).toEqual([])
          expect(yield* call(switched.id, "call-switched-child")).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: switched.id, status: "running" },
          })
          expect(yield* sessions.get(switched.id)).toMatchObject({
            agent: "reviewer",
            model: childModel,
          })
          // A modelless agent inherits the invoking assistant, not the previous child model.
          expect(yield* call(switched.id, "call-modelless-switch", "fallback")).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: switched.id, status: "running" },
          })
          expect(yield* sessions.get(switched.id)).toMatchObject({
            agent: "fallback",
            model: parentModel,
          })
        }),
      ),
    ),
  )

  it.live("runs the child on an explicitly requested model", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const call = (id: string, input: Record<string, unknown>) =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call" as const,
                id,
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "review", prompt: "review this", background: true, ...input },
              },
            })

          // The requested model beats the agent's configured model.
          const spawned = yield* call("call-override", { model: "test/override#fast", sessionID: "" })
          expect(spawned).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { status: "running" },
          })
          const child = yield* sessions.get(outputSessionID(spawned.metadata))
          expect(child).toMatchObject({ agent: "reviewer", model: overrideModel })

          // Continuing with a model switches the existing child even when the agent is unchanged.
          const continued = yield* call("call-override-continue", { sessionID: child.id, model: "test/override" })
          expect(continued).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: child.id, status: "running" },
          })
          expect((yield* sessions.get(child.id)).model).toEqual({
            id: overrideModel.id,
            providerID: overrideModel.providerID,
            variant: Model.VariantID.make(""),
          })

          const failures = [
            ["not-a-ref", 'Invalid model "not-a-ref". Use "providerID/modelID" or "providerID/modelID#variant".'],
            ["test/missing", 'Model "test/missing" is not available. Use the models tool to see what is available.'],
            ["test/override#slow", 'Variant "slow" is not available for "test/override". Available: fast.'],
            ["test/plain#high", 'Model "test/plain" has no variants. Omit the variant.'],
            [
              "test/painter",
              'Model "test/painter" is an image model; subagents need a chat model. Use the models tool to find one.',
            ],
            [
              "test/classifier",
              'Model "test/classifier" is a decision model; subagents need a chat model. Use the models tool to find one.',
            ],
          ] as const
          for (const [model, message] of failures) {
            expect(yield* call(`call-${model}`, { model })).toEqual({
              status: "error",
              error: { type: "tool.execution", message },
            })
          }
        }),
      ),
    ),
  )

  completionIt.live("notifies once when background work completes", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id && event.data.item.type === "synthetic"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )
          const delivered = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )

          const settled = yield* executePreparedBackground(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-background-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "background review", prompt: "review" },
            },
          })
          const childID = outputSessionID(settled.metadata)
          expect(settled.metadata).toMatchObject({
            status: "running",
          })
          expect(settled.metadata).toEqual({ sessionID: childID, status: "running" })
          expect(settled.content).toEqual([{ type: "text", text: expect.stringContaining(`sessionID: ${childID}`) }])

          const admission = Array.from(yield* Fiber.join(admitted))[0]
          expect(admission?.data.item.type).toBe("synthetic")
          if (admission?.data.item.type !== "synthetic") return yield* Effect.die("Expected synthetic inbox item")
          expect(admission?.data.item.payload.text).toContain(
            `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
          )
          expect(admission?.data.item.payload).toMatchObject({
            description: "background review",
            metadata: {
              source: "subagent",
              childID,
              agent: "reviewer",
              state: "completed",
            },
          })
          yield* Fiber.join(delivered).pipe(Effect.timeout("2 seconds"))
          yield* sessions.wait(parent.id)
          const synthetic = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
          expect(synthetic).toHaveLength(1)
          expect(synthetic[0]?.text).toContain(
            `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
          )
          expect(synthetic[0]?.text).toContain(childText)
          expect(yield* jobs.pendingBackground).toEqual([])
        }),
      ),
    ),
  )
})

/** A parent with the subagent tool registered, its child calls, and every synthetic notice it received. */
const reportingFixture = () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const parent = yield* sessions.create({ location, model: parentModel })
    yield* withSubagent(parent.location)
    const locations = yield* LocationServiceMap.Service
    const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
    const call = (id: string, input: Record<string, unknown> = {}) =>
      Effect.gen(function* () {
        const delivered = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
          Stream.filter((event) => event.data.sessionID === parent.id),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        )
        const result = yield* executePreparedBackground(registry, {
          sessionID: parent.id,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id,
            name: SubagentTool.name,
            input: { agent: "reviewer", description: "review", prompt: "review this", ...input },
          },
        })
        yield* Fiber.join(delivered).pipe(Effect.timeout("3 seconds"))
        yield* sessions.wait(parent.id)
        return result
      })
    const notices = sessions
      .context(parent.id)
      .pipe(
        Effect.map((messages) =>
          messages.flatMap((message) =>
            message.type === "synthetic" && message.metadata?.source === "subagent" ? [message] : [],
          ),
        ),
      )
    return { call, notices }
  })

describe("SubagentTool reporting", () => {
  completionIt.live("reports only the current busy period when an idle child is continued", () =>
    Effect.gen(function* () {
      const fixture = yield* reportingFixture()
      const llm = yield* TestLLM.Test
      yield* llm.push(TestLLM.text("first answer", "first"))

      const first = yield* fixture.call("call-first")
      const childID = outputSessionID(first.metadata)
      const firstReports = yield* fixture.notices
      expect(firstReports).toHaveLength(1)
      expect(firstReports[0]).toMatchObject({
        text: expect.stringContaining("first answer"),
        metadata: { parentCallID: "call-first" },
      })

      const second = yield* fixture.call("call-second", { sessionID: childID })
      expect(second).toMatchObject({
        status: "completed",
        output: { status: "running" },
        metadata: { sessionID: childID, status: "running" },
      })
      const reports = yield* fixture.notices
      expect(reports).toHaveLength(2)
      const continued = reports.find((notice) => notice.metadata?.parentCallID === "call-second")
      expect(continued?.text).toContain(childText)
      expect(continued?.text).not.toContain("first answer")
    }),
  )

  completionIt.live("reports a child runner failure to the parent", () =>
    Effect.gen(function* () {
      const fixture = yield* reportingFixture()
      const llm = yield* TestLLM.Test
      yield* llm.push(
        TestLLM.failAfter(
          new AIError({ reason: new InvalidRequestError({ message: "provider exploded" }) }),
          StreamEvent.textStart({ id: "failed" }),
        ),
      )

      const settled = yield* fixture.call("call-failing-child", { description: "fail review" })
      const childID = outputSessionID(settled.metadata)
      expect(settled).toMatchObject({
        status: "completed",
        output: { status: "running" },
        metadata: { sessionID: childID, status: "running" },
      })
      const reports = yield* fixture.notices
      expect(reports).toHaveLength(1)
      expect(reports[0]?.text).toContain(`<background-result kind="subagent" sessionID="${childID}" state="error"`)
      expect(reports[0]?.text).toContain("provider exploded")
    }),
  )
})

describe("SubagentJob cancellation", () => {
  it.live("interrupts the child only for an explicit cancel and preserves shutdown claims", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.make()
      const cancelStarted = yield* Deferred.make<void>()
      const shutdownStarted = yield* Deferred.make<void>()
      const cancelChild = Session.ID.make("ses_job_cancel_child")
      const shutdownChild = Session.ID.make("ses_job_shutdown_child")
      const interrupts: Session.ID[] = []
      const interrupted = new Set<Session.ID>()
      const claimed = new Set<Session.ID>()
      const execution = SessionExecution.Service.of({
        ...SessionExecution.noop(),
        active: Effect.succeed(new Set<Session.ID>()),
        isActive: () => Effect.succeed(false),
        resume: (sessionID) =>
          Effect.sync(() => claimed.add(sessionID)).pipe(
            Effect.andThen(
              sessionID === cancelChild
                ? Deferred.succeed(cancelStarted, undefined)
                : Deferred.succeed(shutdownStarted, undefined),
            ),
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => interrupted.add(sessionID))),
          ),
        wake: () => Effect.void,
        interrupt: (sessionID) =>
          Effect.sync(() => {
            interrupts.push(sessionID)
            claimed.delete(sessionID)
            return true
          }),
        awaitIdle: () => Effect.void,
      })
      const jobs = yield* Job.make.pipe(Scope.provide(scope), Effect.provideService(Database.Service, database))
      const recovery = (parent: string, child: Session.ID) => ({
        kind: "subagent" as const,
        parentSessionID: Session.ID.make(parent),
        childSessionID: child,
        agent: "reviewer",
        description: "review",
      })

      yield* SubagentJob.start(jobs, execution, recovery("ses_job_cancel_parent", cancelChild))
      yield* Deferred.await(cancelStarted)
      yield* jobs.cancel(cancelChild)
      expect(interrupted.has(cancelChild)).toBe(true)
      expect(interrupts).toEqual([cancelChild])
      expect(claimed.has(cancelChild)).toBe(false)

      // A server shutdown interrupts the job fiber but must not release the child's claim.
      yield* SubagentJob.start(jobs, execution, recovery("ses_job_shutdown_parent", shutdownChild))
      yield* Deferred.await(shutdownStarted)
      yield* Scope.close(scope, Exit.void)
      expect(interrupted.has(shutdownChild)).toBe(true)
      expect(interrupts).toEqual([cancelChild])
      expect(claimed.has(shutdownChild)).toBe(true)
    }),
  )
})
