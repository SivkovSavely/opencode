import { describe, expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Clock, Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Queue, Schema, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock, TestConsole } from "effect/testing"
import { TestLLM, compileRequest } from "@opencode/ai/testing"
import { AI, AIError, InvalidRequestError, LanguageModel, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { azure } from "@opencode/ai/providers"
import { RequestExecutor } from "@opencode/ai/internal"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Command } from "@opencode/core/command"
import { ConfigCommandPlugin } from "@opencode/core/config/plugin/command"
import { Mcp } from "@opencode/core/mcp/index"
import { CommandPlugin } from "@opencode/core/plugin/command"
import { emptyMcp } from "./fixture/mcp"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Instance } from "@opencode/core/instance/service"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Instructions } from "@opencode/core/instructions/index"
import { Job } from "@opencode/core/job"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { Session } from "@opencode/core/session"
import { Schedule } from "@opencode/core/schedule"
import { ModelResolver } from "@opencode/core/model-resolver"
import { SessionQueueRuntime } from "@opencode/core/session/queue-runtime"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionQueueMessageTable } from "@opencode/core/session/queue.sql"
import { SessionQueuePrepared } from "@opencode/core/session/queue-prepared"
import { SessionQueueMigration } from "@opencode/core/session/queue-migration"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionContext } from "@opencode/core/session/context"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRetirement } from "@opencode/core/session/retirement"
import { SessionExecutionTable } from "@opencode/core/session/execution/sql"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionStore } from "@opencode/core/session/store"
import { SessionStored } from "@opencode/core/session/stored"
import { EventTable } from "@opencode/core/event/sql"
import { SessionRevert } from "@opencode/core/session/revert"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { Skill } from "@opencode/core/skill"
import { Snapshot } from "@opencode/core/snapshot"
import { Shell } from "@opencode/core/shell"
import { Tool } from "@opencode/core/tool"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { ID, type Info } from "@opencode/schema/shell"
import { Document } from "@opencode/schema/config"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Node } from "@opencode/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { host } from "./plugin/host"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationLifecycle } from "@opencode/core/location-lifecycle"
import { ScheduleTable } from "@opencode/core/schedule/sql"
import { SessionQueue } from "@opencode/schema/session-queue"

class QueueBusFixture extends Context.Service<
  QueueBusFixture,
  {
    before: (type: string) => Effect.Effect<void>
    afterTransaction: Effect.Effect<void>
    read: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>
    beforeContext: Effect.Effect<void>
    beforeSelect: Effect.Effect<void>
    activate: Effect.Effect<void>
    variants: string[]
    unavailable: boolean
    beforeResolve: Effect.Effect<void>
    nativeCompaction: boolean
  }
>()("test/QueueBus") {}
const queueBusLayer = Layer.sync(QueueBusFixture, () => ({
  before: (_type: string) => Effect.void,
  afterTransaction: Effect.void,
  read: <A, E>(effect: Effect.Effect<A, E>) => effect,
  beforeContext: Effect.void,
  beforeSelect: Effect.void,
  activate: Effect.void,
  variants: ["high", "low"],
  unavailable: false,
  beforeResolve: Effect.void,
  nativeCompaction: false,
}))
const queueBusNode = Node.makeGlobalNode({
  service: QueueBusFixture,
  layer: queueBusLayer,
  deps: [],
})
// Decorate the implementation, so Stage 1 exports only one Bus to the Location graph.
const observedBus = Bus.configured({ persist: true }).mapLayer((layer) =>
  Layer.effect(
    Bus.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const fixture = yield* QueueBusFixture
      return Bus.Service.of({
        ...bus,
        publish: (definition, data, options) =>
          fixture.before(definition.type).pipe(Effect.andThen(bus.publish(definition, data, options))),
        publishAll: (events) => fixture.before(events[0][0].type).pipe(Effect.andThen(bus.publishAll(events))),
      })
    }),
  ).pipe(Layer.provide(layer), Layer.provide(queueBusLayer)),
)

class ShellFixture extends Context.Service<
  ShellFixture,
  { readonly commands: string[]; beforeSpawn: Effect.Effect<void>; exit: number }
>()("test/QueueShell") {}
const shellFixture = Layer.sync(ShellFixture, () => ({ commands: [], beforeSpawn: Effect.void, exit: 0 }))
const shellFixtureNode = Node.makeGlobalNode({ service: ShellFixture, layer: shellFixture, deps: [] })
const fakeShell = Layer.unwrap(
  Effect.gen(function* () {
    const fixture = yield* ShellFixture
    return Layer.mock(Shell.Service, {
      handoffPrepared: () => false,
      create: (input, _before, admitted) =>
        Effect.gen(function* () {
          const info: Info = {
            id: ID.ascending(),
            command: input.command,
            cwd: input.cwd ?? "/fixture",
            shell: "/bin/sh",
            file: "/fixture/capture",
            status: "running",
            metadata: input.metadata ?? {},
            time: { started: Date.now() },
          }
          if (admitted) yield* admitted({ ...info, shell: "/before/hooks/bash" })
          yield* fixture.beforeSpawn
          fixture.commands.push(input.command)
          return info
        }),
      result: (info) =>
        Effect.succeed({
          info: { ...info, status: "exited", exit: fixture.exit },
          capture: { output: "fixture shell output", truncated: false },
        }),
      output: () => Effect.succeed({ output: "fixture shell output", truncated: false, cursor: 20, size: 20 }),
    })
  }),
)
const fakeShellNode = Node.makeLocationNode({ service: Shell.Service, layer: fakeShell, deps: [shellFixtureNode] })

const providerID = Provider.ID.make("queue-fixture")
const ref = { providerID, id: Model.ID.make("captured"), variant: Model.VariantID.make("low") }
const llm = TestLLM.testLayer({ fallback: TestLLM.text("complete", "answer") })
// Exercise the compact endpoint, not the in-band Responses trigger.
const nativeCompaction = azure({ apiKey: "fixture", baseURL: "https://compaction.fixture" }).model("fixture")
class CompactionHTTP extends Context.Service<
  CompactionHTTP,
  {
    readonly requests: string[]
    readonly responses: Response[]
    inputTokens: number
    beforeRequest: Effect.Effect<void>
  }
>()("test/CompactionHTTP") {}
const compactionHTTP = Layer.sync(CompactionHTTP, () => ({
  requests: [],
  responses: [],
  inputTokens: 100,
  beforeRequest: Effect.void,
}))
const compactionClient = AI.layer.pipe(
  Layer.provide(
        Layer.effect(
          HttpClient.HttpClient,
          Effect.gen(function* () {
            const fixture = yield* CompactionHTTP
            return HttpClient.make((request) =>
              Effect.gen(function* () {
                fixture.requests.push(request.url)
                yield* fixture.beforeRequest
                return HttpClientResponse.fromWeb(
                  request,
                  fixture.responses.shift() ??
                    (request.url.endsWith("/compact")
                      ? Response.json({
                          id: "compact_fixture",
                          object: "response.compaction",
                          output: [{ type: "compaction", id: "cmp_fixture", encrypted_content: "opaque" }],
                          usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 },
                        })
                      : new Response(
                          `data: ${JSON.stringify({
                            id: "chat_fixture",
                            choices: [
                              {
                                index: 0,
                                delta: { role: "assistant", content: compactionSummary },
                                finish_reason: "stop",
                              },
                            ],
                            usage: {
                              prompt_tokens: fixture.inputTokens,
                              completion_tokens: 10,
                              total_tokens: fixture.inputTokens + 10,
                            },
                          })}\n\ndata: [DONE]\n\n`,
                          { headers: { "content-type": "text/event-stream" } },
                        )),
                )
              }),
            )
          }),
        ),
  ),
  Layer.provide(compactionHTTP),
)
const layer = (client: Layer.Layer<AI.Service> = llm) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Session.node,
      Schedule.node,
      SessionQueueRuntime.node,
      SessionExecution.node,
      SessionRetirement.node,
      SessionInbox.node,
      SessionStore.node,
      Job.node,
      Database.node,
      Bus.node,
      Instance.node,
      SubagentJob.node,
      FSUtil.node,
      AppProcess.node,
      shellFixtureNode,
      queueBusNode,
    ]),
    [
      offlineModels,
      Bus.node.replace(observedBus),
      ModelResolver.node.replace(
        Node.makeLocationNode({
          service: ModelResolver.Service,
          deps: [queueBusNode],
          layer: Layer.unwrap(
            Effect.gen(function* () {
              const probe = yield* QueueBusFixture
              return Layer.mock(ModelResolver.Service, {
                fallback: () => probe.beforeResolve.pipe(Effect.as(Model.Info.default(providerID, ref.id))),
              })
            }),
          ),
        }),
      ),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      Database.node.replace(
        Database.node.mapLayer((layer) =>
          Layer.effect(
            Database.Service,
            Effect.gen(function* () {
              const database = yield* Database.Service
              const fixture = yield* QueueBusFixture
              return {
                db: new Proxy(database.db, {
                  get(target, key, receiver) {
                    if (key === "get")
                      return <A>(query: Parameters<typeof target.get>[0]) => fixture.read(target.get<A>(query))
                    // eslint-disable-next-line no-restricted-globals -- Preserve the real Drizzle handle's accessors and symbol properties.
                    if (key !== "transaction") return Reflect.get(target, key, receiver)
                    return (...args: Parameters<typeof target.transaction>) =>
                      target.transaction(...args).pipe(Effect.tap(() => fixture.afterTransaction))
                  },
                }),
              }
            }),
          ).pipe(Layer.provide(layer), Layer.provide(queueBusLayer)),
        ),
      ),
      LayerNodePlatform.aiClient.replace(client),
      Config.node.replace(
        Config.testLayer([
          Schema.decodeUnknownSync(Document)({
            type: "document",
            info: {
              experimental: { schedules: true },
              commands: {
                plain: { template: "Plain $ARGUMENTS" },
                review: { agent: "reviewer", template: "Review $ARGUMENTS" },
                override: { agent: "reviewer", model: "queue-fixture/command-model", template: "Override $ARGUMENTS" },
                limited: { agent: "reviewer", model: "queue-fixture/limited", template: "Limited $ARGUMENTS" },
                task: { agent: "worker", subagent: true, template: "Task $ARGUMENTS", description: "Queued task" },
              },
            },
          }),
        ]),
      ),
      Shell.node.replace(fakeShellNode),
      Plugin.node.replace(
        Node.makeLocationNode({
          service: Plugin.Service,
          deps: [queueBusNode],
          layer: Layer.unwrap(
            Effect.gen(function* () {
              const probe = yield* QueueBusFixture
              return Layer.mock(Plugin.Service, { awaitActivation: Effect.suspend(() => probe.activate) })
            }),
          ),
        }),
      ),
      PluginSupervisor.node.replace(Layer.empty),
      Snapshot.node.replace(Snapshot.noopLayer),
      InstructionBuiltIns.node.replace(
        Node.makeLocationNode({
          service: InstructionBuiltIns.Service,
          deps: [queueBusNode],
          layer: Layer.effect(
            InstructionBuiltIns.Service,
            Effect.gen(function* () {
              const fixture = yield* QueueBusFixture
              return { load: () => fixture.beforeContext.pipe(Effect.as(Instructions.empty)) }
            }),
          ),
        }),
      ),
      InstructionDiscovery.node.replace(
        Layer.mock(InstructionDiscovery.Service, {
          project: false,
          global: false,
          claude: false,
          load: () => Effect.succeed(Instructions.empty),
        }),
      ),
      SkillInstructions.node.replace(
        Layer.mock(SkillInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      ReferenceInstructions.node.replace(
        Layer.mock(ReferenceInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      Model.node.replace(
        Layer.mock(Model.Service, { available: () => Effect.succeed([]), get: () => Effect.undefined }),
      ),
      SessionRunnerModel.node.replace(
        Node.makeLocationNode({
          service: SessionRunnerModel.Service,
          deps: [queueBusNode],
          layer: Layer.effect(
            SessionRunnerModel.Service,
            Effect.gen(function* () {
              const probe = yield* QueueBusFixture
              return {
                select: (session) =>
                  probe.unavailable
                    ? Effect.fail(new SessionRunnerModel.ModelUnavailableError({ providerID, modelID: ref.id }))
                    : !session.model && session.title === "No catalog"
                      ? Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id }))
                      : probe.beforeSelect.pipe(
                          Effect.as({
                            info: {
                              ...Model.Info.default(
                                session.model?.providerID ?? providerID,
                                session.model?.id ?? ref.id,
                              ),
                              variants: (session.model?.id === "limited" ? ["low"] : probe.variants).map((id) => ({
                                id: Model.VariantID.make(id),
                              })),
                            },
                            variant: session.model?.variant,
                          }),
                        ),
                resolve: (session) =>
                  probe.beforeResolve.pipe(
                    Effect.as(
                      SessionRunnerModel.resolved(
                        probe.nativeCompaction
                          ? LanguageModel.update(nativeCompaction, {
                              id: session.model?.id ?? ref.id,
                            })
                          : LanguageModel.make({
                              id: session.model?.id ?? ref.id,
                              provider: session.model?.providerID ?? providerID,
                              api: ChatCompletions.with({
                                baseURL: "https://api.openai.com/v1",
                                metadataKey: "openai",
                              }),
                              options: {
                                temperature:
                                  session.model?.variant === "low"
                                    ? 0.1
                                    : session.model?.variant === "high"
                                      ? 0.9
                                      : 0.5,
                              },
                            }),
                        {
                          capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
                          cost: [],
                          limit: { context: 200_000, output: 1000 },
                          variant: session.model?.variant,
                          ...(probe.nativeCompaction ? { compaction: { type: "native" as const } } : {}),
                        },
                      ),
                    ),
                  ),
              }
            }),
          ),
        }),
      ),
    ],
  )
const it = testEffect(layer().pipe(Layer.provideMerge(llm)))
const compactionSummary =
  "## Objective\n- Preserve input.\n\n## Requirements\n- Synthetic fixture.\n\n## Decisions\n- Keep pending steers.\n\n## Work State\n\n### Completed\n- Prior history.\n\n### Active\n- Pending input.\n\n### Blocked\n- None.\n\n## Next Move\n- Execute input.\n\n## Relevant Files\n- None.\n\n## Important Context\n- Disposable fixture."
const quotaResponse = () =>
  Response.json(
    { error: { type: "usage_limit_reached", message: "Quota exhausted", resets_in_seconds: 1436 } },
    {
      status: 429,
      headers: {
        "x-codex-secondary-used-percent": "100",
        "x-codex-secondary-reset-after-seconds": "604800",
        "retry-after": "604800",
        "x-should-retry": "false",
      },
    },
  )
const setup = Effect.gen(function* () {
  const directory = yield* tmpdirScoped()
  const sessions = yield* Session.Service
  const session = yield* sessions.create({
    location: { directory: AbsolutePath.make(directory.path) },
    agent: Agent.ID.make("build"),
    model: ref,
    title: "Queue fixture",
  })
  const instances = yield* Instance.Service
  yield* Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("build"), () => {})
      editor.update(Agent.ID.make("reviewer"), (agent) => {
        agent.model = { ...ref, id: Model.ID.make("agent-model"), variant: Model.VariantID.make("high") }
        agent.system = "Reviewer captured agent instructions"
      })
      editor.update(Agent.ID.make("worker"), (agent) => {
        agent.mode = "subagent"
        agent.model = { ...ref, id: Model.ID.make("child-model") }
      })
    })
    const commands = yield* Command.Service
    yield* ConfigCommandPlugin.Plugin.effect(
      host({
        command: {
          list: () => Effect.die("unused command list"),
          reload: commands.reload,
          transform: commands.transform,
        },
        event: { subscribe: () => Stream.empty },
      }),
    )
  }).pipe(instances.provide(session))
  const queue = yield* SessionQueueRuntime.Service
  return {
    sessions,
    session,
    queue,
    scope: { sessionID: session.id, projectID: session.projectID, ...session.location },
  }
})

it.live("F036 admits an unconfigured prompt without a model catalog or wake", () =>
  Effect.gen(function* () {
    const { sessions, session } = yield* setup
    const { id } = yield* sessions.create({ location: session.location, title: "No catalog" })
    const receipt = yield* sessions.prompt({ sessionID: id, text: "record", resume: false })
    expect(receipt.payload.selection).toBeUndefined()
    expect(yield* sessions.inbox(id)).toHaveLength(1)
  }),
)

const heldTool = Effect.gen(function* () {
  const fixture = yield* setup
  const { session, sessions } = fixture
  const sessionID = session.id
  const client = yield* TestLLM.Test
  const instances = yield* Instance.Service
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
  const calls: string[] = []
  yield* Tool.Service.use((tools) =>
    tools.transform((editor) => {
      editor.add({
        name: "held",
        description: "held",
        options: { codemode: false, permission: "fixture-tool-permission" },
        input: Schema.Struct({}),
        execute: () =>
          Effect.gen(function* () {
            calls.push("held")
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            return { content: [{ type: "text" as const, text: "result" }] }
          }),
      })
    }),
  ).pipe(instances.provide(session))
  yield* client.push(TestLLM.toolCall("held-call", "held", {}))
  const live = { ...ref, id: Model.ID.make("live"), variant: Model.VariantID.make("high") }
  yield* sessions.prompt({ sessionID, text: "start", selection: { model: live } })
  yield* Deferred.await(started)
  return { ...fixture, sessionID, client, calls, release, live }
})

it.live("F036 inherits a strict conversion during a held tool without taking delivery ownership", () =>
  Effect.gen(function* () {
    const { sessions, sessionID, queue, scope, release, client } = yield* heldTool
    const model = { ...ref, id: Model.ID.make("strict") }
    yield* queue.submit(
      scope,
      {
        id: "strict",
        payload: { kind: "prompt", agent: Agent.ID.make("build"), model, text: "strict" },
      },
      { wake: false },
    )
    yield* queue.update(scope, { revision: 1, mutation: { action: "convert", id: "strict", delivery: "steer" } })
    const follower = yield* sessions.prompt({ sessionID, text: "follow" })
    yield* Deferred.succeed(release, undefined)
    yield* sessions.wait(sessionID)
    expect(follower.payload.selection?.model).toEqual(model)
    expect((yield* client.requests()).map<string>((request) => request.model.id)).toEqual(["live", "strict"])
    expect((yield* queue.snapshot(scope)).items).toHaveLength(0)
  }),
)

it.live("F036 does not transfer steer eligibility to an admit-only reuse of a cancelled ID", () =>
  Effect.gen(function* () {
    const { sessions, sessionID, live, release } = yield* heldTool
    const { id } = yield* sessions.prompt({ sessionID, text: "cancel" })
    yield* sessions.cancelInbox({ sessionID, inboxID: id })
    yield* sessions.prompt({ sessionID, id, text: "parked", resume: false, selection: { model: ref } })
    const follower = yield* sessions.prompt({ sessionID, text: "follow" })
    yield* Deferred.succeed(release, undefined)
    yield* sessions.wait(sessionID)
    expect(follower.payload.selection?.model).toEqual(live)
  }),
)

it.live("F036 holds the live model through a tool, but captures saved and explicit Default separately", () =>
  Effect.gen(function* () {
    const { sessions, sessionID, client, calls, release, live } = yield* heldTool
    const queued = yield* sessions.prompt({ sessionID, text: "queued", delivery: "queue" })
    const parked = yield* sessions.prompt({ sessionID, text: "parked", resume: false })
    const converted = yield* sessions.prompt({
      sessionID,
      text: "convert",
      delivery: "queue",
      selection: { variant: null },
    })
    yield* sessions.steerInbox({ sessionID, inboxID: converted.id })
    const follower = yield* sessions.prompt({ sessionID, text: "follow conversion" })
    yield* sessions.cancelInbox({ sessionID, inboxID: follower.id })
    yield* sessions.queueInbox({ sessionID, inboxID: converted.id })
    yield* sessions.cancelInbox({ sessionID, inboxID: converted.id })
    const plain = yield* sessions.prompt({ sessionID, text: "plain" })
    const chosen = yield* sessions.prompt({ sessionID, text: "default", selection: { variant: null } })
    yield* Deferred.succeed(release, undefined)
    yield* sessions.wait(sessionID)
    expect(calls).toEqual(["held"])
    expect(follower.payload.selection?.model).toEqual({ providerID, id: ref.id })
    expect(plain.payload.selection?.model).toEqual(live)
    expect(parked.payload.selection?.model).toEqual(ref)
    expect(queued.payload.selection?.model).toEqual(ref)
    const retry = yield* sessions.prompt({
      sessionID,
      id: chosen.id,
      text: "changed",
      resume: false,
      selection: { variant: Model.VariantID.make("missing") },
    })
    expect(retry.payload).toEqual(chosen.payload)
    const requests = yield* client.requests()
    expect(requests.map((request) => String(request.model.id))).toEqual(["live", "live", "captured"])
    const compiled = yield* Effect.forEach(requests, (request) => compileRequest(request))
    expect(compiled.map((request) => request.body)).toMatchObject([
      { temperature: 0.9 },
      { temperature: 0.5 },
      { temperature: 0.1 },
    ])
    expect((yield* sessions.get(sessionID)).model).toEqual(ref)
  }),
)

it.live("F036 inherits a promoted selection before the first stream", () =>
  Effect.gen(function* () {
    const { sessions, session } = yield* setup
    const sessionID = session.id
    const probe = yield* QueueBusFixture
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    probe.beforeResolve = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
    const model = { ...ref, id: Model.ID.make("promoted") }
    yield* sessions.prompt({ sessionID, text: "starting", selection: { model } })
    yield* Deferred.await(entered)
    const next = yield* sessions.prompt({ sessionID, text: "follow" })
    const winner = { ...ref, id: Model.ID.make("winner") }
    yield* sessions.prompt({ sessionID, text: "replace", selection: { model: winner } })
    yield* Deferred.succeed(release, undefined)
    yield* sessions.wait(sessionID)
    const client = yield* TestLLM.Test
    expect((yield* client.requests()).map<string>((request) => request.model.id)).toEqual([winner.id])
    expect(next.payload.selection?.model).toEqual(model)
    expect((yield* sessions.get(sessionID)).model).toEqual(ref)
  }),
)

it.live("F036 uses Z when preview X Y becomes Y Z without changing batch size", () =>
  Effect.gen(function* () {
    const { sessions, session } = yield* setup
    const sessionID = session.id
    const probe = yield* QueueBusFixture
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    probe.beforeContext = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
    const { id } = yield* sessions.prompt({ sessionID, text: "X", resume: false })
    yield* sessions.prompt({ sessionID, text: "Y", selection: { model: { ...ref, id: Model.ID.make("Y") } } })
    yield* Deferred.await(entered)
    yield* sessions.cancelInbox({ sessionID, inboxID: id })
    yield* sessions.prompt({ sessionID, text: "Z", selection: { model: { ...ref, id: Model.ID.make("Z") } } })
    yield* Deferred.succeed(release, undefined)
    yield* sessions.wait(sessionID)
    const client = yield* TestLLM.Test
    expect((yield* client.requests()).map<string>((request) => request.model.id)).toEqual(["Z"])
  }),
)

it.live("F036 does not resurrect a cancelled preview when its ID is admitted again", () =>
  Effect.gen(function* () {
    const { sessions, session } = yield* setup
    const sessionID = session.id
    const probe = yield* QueueBusFixture
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    probe.beforeContext = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
    const { id } = yield* sessions.prompt({ sessionID, text: "cancel me" })
    yield* Deferred.await(entered)
    yield* sessions.cancelInbox({ sessionID, inboxID: id })
    const model = { ...ref, id: Model.ID.make("replacement") }
    yield* sessions.prompt({ sessionID, id, text: "replacement", selection: { model } })
    yield* Deferred.succeed(release, undefined)
    yield* sessions.wait(sessionID)
    const client = yield* TestLLM.Test
    expect((yield* client.requests()).map<string>((request) => request.model.id)).toEqual([model.id])
  }),
)

it.live("F036 rechecks saved selection after preparation without repeating hooks", () =>
  Effect.gen(function* () {
    const { sessions, session } = yield* setup
    const sessionID = session.id
    const instances = yield* Instance.Service
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    const calls: string[] = []
    yield* Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "prompt", (event) =>
        Effect.gen(function* () {
          calls.push(event.prompt.text)
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        }),
      )
    }).pipe(instances.provide(session))
    const changed = { ...ref, id: Model.ID.make("changed") }
    const work = yield* Effect.gen(function* () {
      yield* Deferred.await(entered)
      yield* sessions.switchModel({ sessionID, model: changed })
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.forkChild)
    const admitted = yield* sessions.prompt({ sessionID, text: "racing", resume: false })
    yield* Fiber.join(work)
    expect(admitted.payload.selection?.model).toEqual(changed)
    expect(calls).toEqual(["racing"])
    expect(yield* sessions.inbox(sessionID)).toEqual([admitted])
  }),
)

it.live("F036 rejects invalid explicit effort before admission", () =>
  Effect.gen(function* () {
    const { sessions, session } = yield* setup
    const result = yield* Effect.exit(
      sessions.prompt({
        sessionID: session.id,
        text: "invalid",
        resume: false,
        selection: { variant: Model.VariantID.make("missing") },
      }),
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* sessions.inbox(session.id)).toEqual([])
  }),
)

for (const timing of [
  "during the ownership read after Stop",
  "during the ownership read after Stop with a follow-up wake",
  "after the ownership claim commits",
] as const)
  it.effect(`explicit Resume forces an advisory execution ${timing}`, () =>
    Effect.gen(function* () {
      const { sessions, session, queue, scope } = yield* setup
      const { db } = yield* Database.Service
      const execution = yield* SessionExecution.Service
      const client = yield* TestLLM.Test
      const probe = yield* QueueBusFixture
      const id = session.id
      const ownership = db.select().from(SessionExecutionTable).where(eq(SessionExecutionTable.session_id, id)).get()
      const beforeClaim = timing !== "after the ownership claim commits"

      yield* sessions.prompt({ sessionID: id, text: "Deliver this before the advisory wake", resume: false })
      if (beforeClaim) {
        const model = yield* client.gate()
        const initial = yield* execution.resume(id).pipe(Effect.forkChild)
        yield* model.started
        expect(yield* execution.interrupt(id)).toBe(true)
        expect(Exit.isFailure(yield* Fiber.await(initial))).toBe(true)
        yield* model.release
      } else {
        yield* execution.resume(id)
      }
      yield* execution.awaitIdle(id)
      const previous = yield* ownership
      expect(previous).toMatchObject({ state: beforeClaim ? "cancelled" : "completed", desired_active: false })
      expect(yield* sessions.inbox(id)).toEqual([])
      expect((yield* queue.snapshot(scope)).items).toEqual([])
      expect(yield* client.requests()).toHaveLength(1)

      const paused = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const pause = Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(release)))
      const followUp =
        timing === "during the ownership read after Stop with a follow-up wake" ? yield* client.gate() : undefined
      const resuming = yield* Effect.gen(function* () {
        if (beforeClaim) {
          const preflight = yield* Deferred.make<void>()
          const join = yield* Deferred.make<void>()
          // Finish both retirement checks and the handoff check before the advisory writer takes SQLite.
          let reads = 0
          probe.read = (effect) =>
            ++reads === 3
              ? effect.pipe(
                  Effect.tap(() => Deferred.succeed(preflight, undefined).pipe(Effect.andThen(Deferred.await(join)))),
                )
              : effect
          const resume = yield* execution.resume(id).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.raceFirst(
            Deferred.await(preflight),
            Fiber.join(resume).pipe(Effect.andThen(Effect.die("Resume did not reach admission"))),
          )
          reads = 0
          // Wake runs the same preflight; pause the next read inside ownership.begin.
          probe.read = (effect) => (++reads === 4 ? pause.pipe(Effect.andThen(effect)) : effect)
          yield* execution.wake(id)
          yield* Effect.raceFirst(
            Deferred.await(paused),
            execution.awaitIdle(id).pipe(Effect.andThen(Effect.die("Advisory claim did not reach the read"))),
          )
          yield* Deferred.succeed(join, undefined)
          resume.currentDispatcher.flush()
          expect(resume.pollUnsafe()).toBeUndefined()
          return resume
        }

        probe.before = (type) => (type === SessionEvent.Execution.Started.type ? pause : Effect.void)
        yield* execution.wake(id)
        yield* Effect.raceFirst(
          Deferred.await(paused),
          execution.awaitIdle(id).pipe(Effect.andThen(Effect.die("Advisory claim did not reach publication"))),
        )
        expect(yield* ownership).toMatchObject({ state: "active", desired_active: true })
        const resume = yield* execution.resume(id).pipe(Effect.forkChild({ startImmediately: true }))
        resume.currentDispatcher.flush()
        expect(resume.pollUnsafe()).toBeUndefined()
        return resume
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))

      if (followUp) {
        yield* Effect.raceFirst(Fiber.join(resuming), followUp.started)
        // Ring the doorbell while the forced first drain is at the model. The next drain must stay unforced.
        expect(resuming.pollUnsafe()).toBeUndefined()
        yield* execution.wake(id).pipe(Effect.ensuring(followUp.release))
      }
      yield* Fiber.join(resuming)
      yield* execution.awaitIdle(id)
      expect(yield* ownership).toMatchObject({
        state: "completed",
        desired_active: false,
        fence: (previous?.fence ?? 0) + 1,
      })
      expect(yield* client.requests()).toHaveLength(2)

      probe.before = () => Effect.void
      yield* execution.wake(id)
      yield* execution.awaitIdle(id)
      expect(yield* client.requests()).toHaveLength(2)
    }),
  )

it.effect("a captured queue-to-steer prompt keeps its native admission creation clock after delivery", () =>
  Effect.gen(function* () {
    const { sessions, session, queue, scope } = yield* setup
    const bus = yield* Bus.Service
    yield* TestClock.setTime(1_000)
    yield* queue.submit(
      scope,
      {
        id: "captured-clock",
        payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "Captured prompt" },
      },
      { wake: false },
    )
    expect(yield* sessions.inbox(session.id)).toEqual([])

    yield* TestClock.setTime(2_000)
    const { revision } = yield* queue.snapshot(scope)
    yield* queue.update(
      scope,
      { revision, mutation: { action: "convert", id: "captured-clock", delivery: "steer" } },
      { wake: false },
    )
    const [pending] = yield* sessions.inbox(session.id)
    expect(pending).toMatchObject({ delivery: "steer", time: { created: DateTime.makeUnsafe(2_000) } })

    yield* TestClock.setTime(3_000)
    const intervening = yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: "While waiting" })
    yield* TestClock.setTime(4_000)
    yield* queue.begin(session.id)
    expect(yield* queue.boundary(session.id, "steer")).toEqual({ prompt: true, delivered: true })
    yield* queue.end(session.id, false)

    expect(yield* sessions.inbox(session.id)).toEqual([])
    const log = yield* Stream.runCollect(bus.log({ aggregateID: session.id, follow: false }))
    expect(log.filter((event) => event.type === SessionEvent.InboxDelivered.type)).toMatchObject([
      { created: 4_000, data: { sessionID: session.id, inboxID: pending.id } },
    ])
    expect(yield* sessions.messages({ sessionID: session.id, order: "asc" })).toMatchObject([
      { id: SessionMessage.ID.fromEvent(intervening.id), time: { created: DateTime.makeUnsafe(3_000) } },
      { id: pending.id, type: "user", text: "Captured prompt", time: { created: DateTime.makeUnsafe(2_000) } },
    ])
  }),
)

for (const barrier of ["disposed", "disposed-error", "draining", "retired"] as const)
  it.effect(`actual scheduled selection cannot admit after the native runtime is ${barrier}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const schedules = yield* Schedule.Service
      const execution = yield* SessionExecution.Service
      const probe = yield* QueueBusFixture
      const instances = yield* Instance.Service
      const client = yield* TestLLM.Test
      const database = yield* Database.Service
      // Without a saved model, selection must reach the provider fallback before admission.
      const session = yield* fixture.sessions.create({ location: fixture.session.location, agent: fixture.session.agent })
      const scheduled = yield* schedules.create({
        sessionID: session.id,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "lifecycle fence" },
      })
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      probe.beforeResolve = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(barrier === "disposed-error" ? Effect.die("selection failed after disposal") : Effect.void),
      )
      const firing = yield* schedules.tick.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      if (barrier.startsWith("disposed"))
        yield* LocationLifecycle.Service.use((lifecycle) => lifecycle.shutdown).pipe(instances.provide(fixture.session))
      if (barrier === "draining") {
        yield* execution.configureRuntime(false)
        yield* execution.requestRuntime("shutdown")
      }
      if (barrier === "retired") yield* execution.retire(session.id)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(firing)
      expect((yield* schedules.history({ scheduleID: scheduled.id, sessionID: session.id })).items).toEqual([])
      expect((yield* schedules.get(scheduled.id)).runCount).toBe(0)
      expect(yield* client.requests()).toHaveLength(0)
      if (barrier.startsWith("disposed"))
        expect(
          yield* database.db
            .select({ outcome: ScheduleTable.last_outcome, retry: ScheduleTable.retry_at })
            .from(ScheduleTable)
            .where(eq(ScheduleTable.id, scheduled.id))
            .get(),
        ).toEqual({ outcome: null, retry: null })
    }),
  )

it.effect("a Location already closed before selected-path acquisition cannot record a scheduled retry", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const schedules = yield* Schedule.Service
    const instances = yield* Instance.Service
    const database = yield* Database.Service
    const scheduled = yield* schedules.create({
      sessionID: fixture.session.id,
      when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
      action: { type: "prompt", prompt: "disposed before lifecycle acquisition" },
    })
    yield* LocationLifecycle.Service.use((lifecycle) => lifecycle.shutdown).pipe(instances.provide(fixture.session))
    yield* schedules.tick
    expect(
      yield* database.db
        .select({ outcome: ScheduleTable.last_outcome, retry: ScheduleTable.retry_at })
        .from(ScheduleTable)
        .where(eq(ScheduleTable.id, scheduled.id))
        .get(),
    ).toEqual({ outcome: null, retry: null })
    expect((yield* schedules.history({ scheduleID: scheduled.id, sessionID: fixture.session.id })).items).toEqual([])
  }),
)

for (const barrier of ["disposed", "draining", "retired"] as const)
  it.effect(`a pending native conditional check cannot admit after ${barrier}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const schedules = yield* Schedule.Service
      const instances = yield* Instance.Service
      const execution = yield* SessionExecution.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      let checking = false
      yield* Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(Agent.ID.make("build"), (agent) => {
            agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
          }),
        )
        const tools = yield* Tool.Service
        yield* tools.transform((editor) =>
          editor.add({
            name: "scheduled_check",
            description: "Private synthetic conditional barrier",
            input: Schema.Struct({}),
            output: Schema.Boolean,
            execute: () =>
              Effect.gen(function* () {
                if (checking) {
                  yield* Deferred.succeed(entered, undefined)
                  yield* Deferred.await(release)
                }
                return { output: true }
              }),
          }),
        )
      }).pipe(instances.provide(fixture.session))
      const schedule = yield* schedules.create({
        sessionID: fixture.session.id,
        when: { type: "every", every: "1 minute" },
        if: { type: "code", code: "return await tools.scheduled_check({})" },
        action: { type: "prompt", prompt: "conditional lifecycle" },
      })
      checking = true
      yield* TestClock.adjust("1 minute")
      const firing = yield* schedules.tick.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      if (barrier === "disposed")
        yield* LocationLifecycle.Service.use((lifecycle) => lifecycle.shutdown).pipe(instances.provide(fixture.session))
      if (barrier === "draining") {
        yield* execution.configureRuntime(false)
        yield* execution.requestRuntime("shutdown")
      }
      if (barrier === "retired") yield* execution.retire(fixture.session.id)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(firing)
      expect((yield* schedules.get(schedule.id)).runCount).toBe(0)
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID: fixture.session.id })).items).toEqual([])
      expect((yield* fixture.queue.snapshot(fixture.scope)).items).toEqual([])
    }),
  )

it.effect("a detached scheduled steer ID cannot credit an unrelated native user", () =>
  Effect.gen(function* () {
    const { queue, scope, sessions } = yield* setup
    const sessionID = scope.sessionID
    const schedules = yield* Schedule.Service
    const execution = yield* SessionExecution.Service
    yield* queue.update(scope, { revision: 0, mutation: { action: "pause", paused: true } })
    const schedule = yield* schedules.create({
      sessionID,
      when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
      action: { type: "prompt", prompt: "Scheduled" },
      limit: 1,
    })
    yield* schedules.tick
    yield* execution.awaitIdle(sessionID)
    const snapshot = yield* queue.snapshot(scope)
    const id = snapshot.items[0].id
    yield* queue.update(
      scope,
      { revision: snapshot.revision, mutation: { action: "convert", id, delivery: "steer" } },
      { wake: false },
    )
    const staged = yield* queue.snapshot(scope)
    const messageID = staged.items[0].messageID
    if (!messageID) return yield* Effect.die("Expected a staged steer")
    yield* queue.update(scope, { revision: staged.revision, mutation: { action: "delete", id } })
    yield* sessions.prompt({ sessionID, id: messageID, text: "Unrelated" })
    yield* execution.awaitIdle(sessionID)
    expect(yield* sessions.messages({ sessionID })).toContainEqual(
      expect.objectContaining({ type: "user", text: "Unrelated" }),
    )
    yield* schedules.tick
    expect((yield* schedules.get(schedule.id)).deliveredCount).toBe(0)
    expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items[0].status).toBe("discarded")
  }),
)

for (const delivery of ["queue", "steer"] as const)
  it.effect(`scheduled ${delivery} holds missing choices across flush and wake, then delivers once`, () =>
    Effect.gen(function* () {
      const { queue, scope } = yield* setup
      const sessionID = scope.sessionID
      const schedules = yield* Schedule.Service
      const execution = yield* SessionExecution.Service
      const client = yield* TestLLM.Test
      const probe = yield* QueueBusFixture
      yield* queue.update(scope, { revision: 0, mutation: { action: "pause", paused: true } })
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "Frozen" },
        limit: 1,
      })
      const history = schedules.history({ scheduleID: schedule.id, sessionID })
      yield* schedules.tick
      yield* execution.awaitIdle(sessionID)
      const snapshot = yield* queue.snapshot(scope)
      const id = snapshot.items[0].id
      if (delivery === "steer")
        yield* queue.update(
          scope,
          { revision: snapshot.revision, mutation: { action: "convert", id, delivery } },
          { wake: false },
        )
      probe.variants = ["high"]
      if (delivery === "queue") yield* queue.flush(scope)
      else yield* execution.wake(sessionID)
      yield* execution.awaitIdle(sessionID)
      expect(yield* client.requests()).toHaveLength(0)
      expect((yield* history).items[0]).toMatchObject({ status: "accepted", reason: expect.stringContaining("low") })
      probe.unavailable = true
      yield* queue.resume(scope)
      yield* execution.awaitIdle(sessionID)
      expect((yield* history).items[0].reason).toContain("captured")
      expect((yield* queue.snapshot(scope)).items).toMatchObject([{ id, state: "pending" }])
      expect((yield* schedules.get(schedule.id)).deliveredCount).toBe(0)
      probe.unavailable = false
      probe.variants = ["low"]
      yield* execution.wake(sessionID)
      yield* execution.awaitIdle(sessionID)
      yield* schedules.tick
      yield* execution.awaitIdle(sessionID)
      const requests = yield* client.requests()
      expect(requests).toHaveLength(1)
      expect((yield* compileRequest(requests[0])).body).toMatchObject({ temperature: 0.1 })
      expect((yield* history).items).toMatchObject([{ queueID: id, status: "delivered" }])
      expect((yield* schedules.get(schedule.id)).deliveredCount).toBe(1)
    }),
  )

for (const outcome of ["success", "model-error"] as const)
  it.effect(`scheduled captured selection reaches the native materializer after defaults change with ${outcome}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const schedules = yield* Schedule.Service
      const execution = yield* SessionExecution.Service
      const client = yield* TestLLM.Test
      const bus = yield* Bus.Service
      yield* fixture.queue.update(
        fixture.scope,
        {
          revision: 0,
          mutation: { action: "pause", paused: true },
        },
        { wake: false },
      )
      const scheduled = yield* schedules.create({
        sessionID: fixture.session.id,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "Original scheduled input" },
        limit: 1,
      })
      yield* schedules.tick
      yield* execution.awaitIdle(fixture.session.id)
      const accepted = (yield* schedules.history({ scheduleID: scheduled.id, sessionID: fixture.session.id })).items[0]
      expect(accepted).toMatchObject({ status: "accepted", selection: { agent: "build", model: ref } })
      expect(yield* client.requests()).toHaveLength(0)
      yield* bus.publish(SessionEvent.AgentSelected, {
        sessionID: fixture.session.id,
        agent: Agent.ID.make("reviewer"),
      })
      yield* bus.publish(SessionEvent.ModelSelected, {
        sessionID: fixture.session.id,
        model: { ...ref, id: Model.ID.make("changed-default"), variant: Model.VariantID.make("high") },
      })
      yield* client.push(
        outcome === "success"
          ? TestLLM.text("Scheduled answer", "scheduled-answer")
          : Stream.fail(
              RequestExecutor.httpFailure({
                message: "Synthetic model failure",
                url: "https://provider.test/chat",
                status: 400,
              }),
            ),
      )
      yield* fixture.queue.resume(fixture.scope)
      yield* execution.awaitIdle(fixture.session.id)
      const messages = yield* fixture.sessions.messages({ sessionID: fixture.session.id })
      expect(messages.filter((message) => message.type === "user")).toMatchObject([
        { text: "Original scheduled input" },
      ])
      const requests = yield* client.requests()
      expect(requests).toHaveLength(1)
      const request = requests[0]
      if (!request) return yield* Effect.die("No captured scheduled request")
      expect(String(request.model.id)).toBe(String(ref.id))
      expect((yield* compileRequest(request)).body).toMatchObject({ temperature: 0.1 })
      expect(yield* schedules.get(scheduled.id)).toMatchObject({ status: "done", deliveredCount: 1, runCount: 1 })
      expect(
        (yield* schedules.history({ scheduleID: scheduled.id, sessionID: fixture.session.id })).items[0],
      ).toMatchObject({ id: accepted.id, queueID: accepted.queueID, status: "delivered" })
    }),
  )

const compactionIt = testEffect(layer(compactionClient).pipe(Layer.provideMerge(compactionHTTP)))
for (const reason of ["manual", "queued", "queued-stop", "queued-steer", "auto", "overflow", "native"] as const)
  compactionIt.effect(`owned ${reason} compaction quota persists its deadline until drain or Stop`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const http = yield* CompactionHTTP
      const execution = yield* SessionExecution.Service
      const database = yield* Database.Service
      const instances = yield* Instance.Service
      const probe = yield* QueueBusFixture
      const ownership = yield* SessionExecutionStore.make(database.db)
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.transform((editor) => editor.configure({ background: false })),
      ).pipe(instances.provide(fixture.session))
      http.inputTokens = reason === "auto" ? 180_000 : 100
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "History to retain", resume: false })
      yield* execution.resume(fixture.session.id)
      expect(http.requests).toHaveLength(1)
      probe.nativeCompaction = reason === "native"
      if (reason === "overflow")
        http.responses.push(
          Response.json(
            { error: { code: "context_length_exceeded", message: "Context is too long" } },
            { status: 400 },
          ),
        )
      http.responses.push(quotaResponse())
      const selected = yield* Deferred.make<void>()
      const preparing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      if (reason === "queued-steer") {
        let first = true
        probe.beforeSelect = Effect.suspend(() => {
          if (!first) return Effect.void
          first = false
          return Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Deferred.await(release)))
        })
      }
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "retry", (event) =>
          Effect.gen(function* () {
            expect(event.error.status).toBe(429)
            expect(event.decision).toEqual({ retry: true, delay: 604_801_000 })
            yield* Deferred.succeed(selected, undefined)
          }),
        )
      }).pipe(instances.provide(fixture.session))
      yield* execution.configureRuntime(true)
      if (reason === "manual" || reason === "native") yield* fixture.sessions.compact({ sessionID: fixture.session.id })
      if (reason === "queued" || reason === "queued-stop")
        yield* fixture.queue.submit(
          fixture.scope,
          { id: "owned-quota-compact", payload: { kind: "compact", agent: Agent.ID.make("build"), model: ref } },
          { wake: false },
        )
      if (reason === "queued-steer")
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "queued-prompt-before-compact",
            payload: { kind: "prompt", text: "Queued prompt", agent: Agent.ID.make("build"), model: ref },
          },
          { wake: false },
        )
      if (reason === "auto" || reason === "overflow")
        yield* fixture.sessions.prompt({
          sessionID: fixture.session.id,
          text: "Continue after compaction",
          resume: false,
        })
      const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
      if (reason === "queued-steer") {
        yield* Deferred.await(preparing)
        // Seed the durable late steer without competing for the prompt's active preparation claim.
        yield* SessionQueueStore.make(database.db).submit(fixture.scope, {
          id: "compact-after-queued-prompt",
          delivery: "steer",
          payload: { kind: "compact", agent: Agent.ID.make("build"), model: ref },
        })
        yield* Deferred.succeed(release, undefined)
      }
      yield* Deferred.await(selected).pipe(
        Effect.raceFirst(
          Fiber.join(work).pipe(Effect.andThen(Effect.die("Compaction ended before selecting a quota retry"))),
        ),
      )
      yield* TestClock.adjust(0)
      const current = yield* ownership.read(fixture.session.id)
      expect(current).toMatchObject({ state: "retry_wait", retry_at: 604_801_000, desired_active: true })
      const requests = http.requests.length
      if (reason === "native") expect(http.requests.at(-1)).toEndWith("/responses/compact")
      if (reason === "queued-stop") {
        expect(yield* execution.interrupt(fixture.session.id)).toBe(true)
        yield* Fiber.await(work)
        yield* execution.awaitIdle(fixture.session.id)
        expect(yield* ownership.read(fixture.session.id)).toMatchObject({
          state: "cancelled",
          retry_at: null,
          desired_active: false,
        })
        expect(
          (yield* fixture.sessions.messages({ sessionID: fixture.session.id })).filter(
            (message) => message.type === "compaction",
          ),
        ).toMatchObject([{ reason: "manual", status: "failed", error: { type: "aborted" } }])
        expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({
          blocked: true,
          items: [{ id: "owned-quota-compact", state: "delivered", effect: "uncertain" }],
        })
        yield* TestClock.adjust(604_801_000)
        expect(http.requests).toHaveLength(requests)
        return
      }
      yield* execution.requestRuntime("restart")
      yield* execution.awaitRuntimeStop
      yield* Fiber.await(work)
      expect(yield* Clock.currentTimeMillis).toBe(0)
      expect(http.requests).toHaveLength(requests)
      expect(yield* ownership.read(fixture.session.id)).toMatchObject({
        id: current?.id,
        owner: current?.owner,
        fence: current?.fence,
        state: "parked",
        retry_at: 604_801_000,
        desired_active: true,
      })
      expect(
        (yield* fixture.sessions.messages({ sessionID: fixture.session.id })).some(
          (message) => message.type === "user" && message.text === "History to retain",
        ),
      ).toBe(true)
    }),
  )

for (const boundary of ["expiry", "scheduling", "successor", "recovery-future", "recovery-expired"] as const)
  compactionIt.effect(`owned compaction quota preserves exact wait semantics at ${boundary}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const http = yield* CompactionHTTP
      const execution = yield* SessionExecution.Service
      const database = yield* Database.Service
      const instances = yield* Instance.Service
      const ownership = yield* SessionExecutionStore.make(database.db)
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "History to retain", resume: false })
      yield* execution.resume(fixture.session.id)
      http.responses.push(quotaResponse())
      const selected = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "retry", (event) =>
          Effect.gen(function* () {
            expect(event.decision).toEqual({ retry: true, delay: 604_801_000 })
            yield* Deferred.succeed(selected, undefined)
            if (boundary === "scheduling") yield* Deferred.await(release)
          }),
        )
      }).pipe(instances.provide(fixture.session))
      yield* execution.configureRuntime(true)
      yield* fixture.sessions.compact({ sessionID: fixture.session.id })
      const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
      yield* Deferred.await(selected).pipe(
        Effect.raceFirst(Fiber.join(work).pipe(Effect.andThen(Effect.die("Compaction ended before quota decision")))),
      )
      if (boundary === "scheduling") {
        yield* execution.requestRuntime("restart")
        yield* Deferred.succeed(release, undefined)
      }
      yield* TestClock.adjust(0)
      const current = yield* ownership.read(fixture.session.id)
      if (!current) return yield* Effect.die("Missing compaction execution")
      expect(current.retry_at).toBe(604_801_000)
      expect(http.requests).toHaveLength(2)
      if (boundary === "successor") {
        yield* database.db
          .update(SessionExecutionTable)
          .set({ owner: "successor", fence: current.fence + 1, retry_at: 604_805_321 })
          .where(eq(SessionExecutionTable.session_id, fixture.session.id))
        yield* TestClock.adjust(604_801_000)
        yield* Fiber.await(work)
        expect(http.requests).toHaveLength(2)
        expect(yield* ownership.read(fixture.session.id)).toEqual({
          ...current,
          owner: "successor",
          fence: current.fence + 1,
          retry_at: 604_805_321,
        })
        return
      }
      http.beforeRequest = Effect.gen(function* () {
        expect(yield* ownership.read(fixture.session.id)).toMatchObject({ state: "active", retry_at: null })
      })
      if (boundary === "expiry") {
        yield* TestClock.adjust(604_800_999)
        expect(http.requests).toHaveLength(2)
        yield* TestClock.adjust(1)
        yield* Fiber.join(work)
        expect(yield* ownership.read(fixture.session.id)).toMatchObject({
          id: current.id,
          owner: current.owner,
          fence: current.fence,
          state: "completed",
          retry_at: null,
        })
        expect(http.requests).toHaveLength(3)
        return
      }
      if (boundary !== "scheduling") yield* execution.requestRuntime("restart")
      yield* execution.awaitRuntimeStop
      yield* Fiber.await(work)
      expect(yield* Clock.currentTimeMillis).toBe(0)
      expect(yield* ownership.read(fixture.session.id)).toMatchObject({
        id: current.id,
        owner: current.owner,
        fence: current.fence,
        state: "parked",
        retry_at: 604_801_000,
      })
      if (boundary === "scheduling") return
      yield* TestClock.adjust(boundary === "recovery-future" ? 604_800_000 : 604_801_001)
      const replacement = Context.get(yield* Layer.build(Layer.fresh(SessionExecution.layer)), SessionExecution.Service)
      const recovered = yield* replacement.recover(fixture.session.id).pipe(Effect.forkChild)
      yield* replacement.awaitPrepared(fixture.session.id)
      if (boundary === "recovery-future") {
        yield* TestClock.adjust(999)
        expect(http.requests).toHaveLength(2)
        expect((yield* ownership.read(fixture.session.id))?.retry_at).toBe(604_801_000)
        yield* TestClock.adjust(1)
      }
      yield* Fiber.join(recovered)
      expect(http.requests.length).toBeGreaterThan(2)
      expect(yield* ownership.read(fixture.session.id)).toMatchObject({
        state: "completed",
        retry_at: null,
        crash_attempts: 0,
        preparation_attempts: 0,
      })
    }),
  )

for (const background of [false, true])
  compactionIt.effect(
    `unowned compaction keeps ten bounded waits without an expired permit (background=${background})`,
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const http = yield* CompactionHTTP
        const execution = yield* SessionExecution.Service
        const database = yield* Database.Service
        const instances = yield* Instance.Service
        const ownership = yield* SessionExecutionStore.make(database.db)
        yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "History to retain", resume: false })
        yield* execution.resume(fixture.session.id)
        const prepared = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const retries = yield* Queue.make<number>()
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          const compaction = yield* SessionCompaction.Service
          yield* compaction.transform((editor) => editor.configure({ keep: 0, background }))
          yield* hooks.register("session", "model.request", (event) =>
            event.kind === "compaction"
              ? Deferred.succeed(prepared, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.asVoid)
              : Effect.void,
          )
          yield* hooks.register("session", "retry", (event) =>
            Effect.gen(function* () {
              expect(event.error.status).toBe(429)
              event.decision = { retry: true, delay: 604_801_000 }
              yield* Queue.offer(retries, event.attempt)
            }),
          )
        }).pipe(instances.provide(fixture.session))
        const foreground = background
          ? Effect.gen(function* () {
              http.inputTokens = 150_000
              yield* fixture.sessions.prompt({
                sessionID: fixture.session.id,
                text: "Approach the compaction threshold",
                resume: false,
              })
              yield* execution.resume(fixture.session.id)
            })
          : Effect.gen(function* () {
              const contexts = yield* SessionContext.Service
              const compaction = yield* SessionCompaction.Service
              const selected = yield* contexts.select(fixture.session.id)
              return yield* compaction.compact({ reason: "overflow", context: yield* contexts.load(selected) })
            }).pipe(instances.provide(fixture.session))
        const work = yield* foreground.pipe(Effect.forkChild)
        yield* Deferred.await(prepared)
        if (background) yield* Fiber.join(work)
        const completed = yield* ownership.read(fixture.session.id)
        expect(completed).toMatchObject({ state: "completed", retry_at: null })
        expect(yield* execution.runtimeStatus).toMatchObject({ active: 0 })
        const before = http.requests.length
        http.responses.push(...Array.from({ length: 11 }, quotaResponse))
        yield* Deferred.succeed(release, undefined)
        for (let attempt = 2; attempt <= 11; attempt++) {
          expect(yield* Queue.take(retries)).toBe(attempt)
          yield* TestClock.adjust(899_999)
          expect(http.requests).toHaveLength(before + attempt - 1)
          expect(yield* ownership.read(fixture.session.id)).toEqual(completed)
          yield* TestClock.adjust(1)
        }
        if (!background) expect(yield* Fiber.join(work)).toMatchObject({ status: "failed", error: { status: 429 } })
        yield* TestClock.adjust(900_000)
        expect(http.requests).toHaveLength(before + 11)
        expect(yield* ownership.read(fixture.session.id)).toEqual(completed)
        expect(yield* execution.runtimeStatus).toMatchObject({ phase: "running", active: 0 })
      }),
  )

for (const outcome of ["success", "terminal"] as const)
  it.effect(`manual retry wakes the existing quota chain through ${outcome}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const execution = yield* SessionExecution.Service
      const client = yield* TestLLM.Test
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const ownership = yield* SessionExecutionStore.make(database.db)
      const scheduled = yield* Queue.unbounded<{ attempt: number; at: number }>()
      yield* bus.subscribe(SessionEvent.RetryScheduled).pipe(
        Stream.filter((event) => event.data.sessionID === fixture.session.id),
        Stream.runForEach((event) => Queue.offer(scheduled, event.data)),
        Effect.forkScoped({ startImmediately: true }),
      )
      const quota = Stream.fail(
        RequestExecutor.httpFailure({
          message: "Quota exhausted",
          url: "https://provider.test/chat",
          status: 429,
          responseBody: '{"error":{"type":"usage_limit_reached","resets_in_seconds":604800}}',
        }),
      )
      yield* client.push(
        quota,
        quota,
        outcome === "success"
          ? TestLLM.text("Finished after manual retries", "manual-answer")
          : Stream.fail(
              RequestExecutor.httpFailure({
                message: "Invalid request",
                url: "https://provider.test/chat",
                status: 400,
              }),
            ),
      )
      expect(yield* execution.retryNow(fixture.session.id, { attempt: 2, at: 604_801_000 })).toBe(false)
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Keep this input", resume: false })
      const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
      const first = yield* Queue.take(scheduled)
      expect(first).toMatchObject({ attempt: 2, at: 604_801_000 })
      const active = yield* ownership.read(fixture.session.id)
      expect(yield* execution.retryNow(fixture.session.id, { ...first, attempt: 3 })).toBe(false)
      expect(yield* execution.retryNow(fixture.session.id, { ...first, at: first.at + 1 })).toBe(false)
      expect(yield* execution.retryNow(fixture.session.id, { attempt: -0.5, at: Number.MAX_VALUE })).toBe(false)
      expect(
        (yield* Effect.all(
          [execution.retryNow(fixture.session.id, first), execution.retryNow(fixture.session.id, first)],
          {
            concurrency: 2,
          },
        )).filter(Boolean),
      ).toEqual([true])
      const second = yield* Queue.take(scheduled)
      expect(second).toMatchObject({ attempt: 3, at: 604_801_000 })
      expect(yield* client.requests()).toHaveLength(2)
      expect(yield* ownership.read(fixture.session.id)).toMatchObject({
        id: active?.id,
        owner: active?.owner,
        fence: active?.fence,
        state: "retry_wait",
        retry_at: second.at,
      })
      expect(yield* execution.retryNow(fixture.session.id, first)).toBe(false)
      expect(yield* execution.retryNow(fixture.session.id, second)).toBe(true)
      expect(yield* execution.retryNow(fixture.session.id, second)).toBe(false)
      yield* Fiber.await(work)
      yield* execution.awaitIdle(fixture.session.id)
      expect(yield* client.requests()).toHaveLength(3)
      expect(yield* Clock.currentTimeMillis).toBe(0)
      expect(yield* ownership.read(fixture.session.id)).toMatchObject({
        id: active?.id,
        fence: active?.fence,
        state: outcome === "success" ? "completed" : "failed",
        retry_at: null,
      })
      const messages = yield* fixture.sessions.messages({ sessionID: fixture.session.id })
      expect(messages.filter((message) => message.type === "user")).toMatchObject([{ text: "Keep this input" }])
      expect(messages.flatMap((message) => (message.type === "assistant" ? message.content : []))).toMatchObject(
        outcome === "success" ? [{ type: "text", text: "Finished after manual retries" }] : [],
      )
      expect(yield* execution.retryNow(fixture.session.id, second)).toBe(false)
    }),
  )

for (const boundary of ["stop", "drain", "draining", "successor", "timer", "cancelled"] as const)
  it.effect(`manual retry preserves ${boundary} precedence`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const execution = yield* SessionExecution.Service
      const client = yield* TestLLM.Test
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const ownership = yield* SessionExecutionStore.make(database.db)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      // Hold after the durable commit, but before the runner can start waiting.
      const unsubscribe = yield* bus.listen((event) =>
        event.type === SessionEvent.RetryScheduled.type
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      yield* client.push(
        Stream.fail(
          RequestExecutor.httpFailure({
            message: "Quota exhausted",
            url: "https://provider.test/chat",
            status: 429,
            responseHeaders: { "retry-after": "604800" },
          }),
        ),
      )
      yield* execution.configureRuntime(true)
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "One execution only", resume: false })
      const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      const active = yield* ownership.read(fixture.session.id)
      if (!active) return yield* Effect.die("Missing manual retry execution")
      const tuple = { attempt: 2, at: 604_800_000 }
      expect(active).toMatchObject({ state: "retry_wait", retry_at: tuple.at })
      if (boundary === "cancelled")
        yield* database.db
          .update(SessionExecutionTable)
          .set({ desired_active: false, retry_at: null })
          .where(eq(SessionExecutionTable.session_id, fixture.session.id))
      if (boundary === "draining") yield* execution.requestRuntime("restart")
      expect(yield* execution.retryNow(fixture.session.id, tuple)).toBe(
        boundary !== "cancelled" && boundary !== "draining",
      )
      if (boundary === "stop") expect(yield* execution.interrupt(fixture.session.id)).toBe(true)
      if (boundary === "drain") {
        yield* execution.requestRuntime("restart")
        expect(yield* execution.retryNow(fixture.session.id, tuple)).toBe(false)
      }
      if (boundary === "successor")
        yield* database.db
          .update(SessionExecutionTable)
          .set({ owner: "manual-successor", fence: active.fence + 1, retry_at: tuple.at + 17 })
          .where(eq(SessionExecutionTable.session_id, fixture.session.id))
      if (boundary === "timer" || boundary === "cancelled") yield* TestClock.adjust(tuple.at)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.await(work)
      yield* execution.awaitIdle(fixture.session.id)
      if (boundary === "drain" || boundary === "draining") yield* execution.awaitRuntimeStop
      expect(yield* execution.retryNow(fixture.session.id, tuple)).toBe(false)
      expect(yield* client.requests()).toHaveLength(boundary === "timer" ? 2 : 1)
      expect(yield* ownership.read(fixture.session.id)).toMatchObject(
        boundary === "successor"
          ? { owner: "manual-successor", fence: active.fence + 1, retry_at: tuple.at + 17 }
          : {
              state:
                boundary === "timer"
                  ? "completed"
                  : boundary === "drain" || boundary === "draining"
                    ? "parked"
                    : "cancelled",
            },
      )
    }),
  )

for (const boundary of ["waiting", "scheduling", "preparation", "cancelled", "successor"] as const)
  it.effect(`quota retry retains its deadline and cannot dispatch after ${boundary}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const execution = yield* SessionExecution.Service
      const database = yield* Database.Service
      const client = yield* TestLLM.Test
      const instances = yield* Instance.Service
      const bus = yield* Bus.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const published = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const deadline = 604_801_000
      const ownership = yield* SessionExecutionStore.make(database.db)
      yield* bus.subscribe(SessionEvent.RetryScheduled).pipe(
        Stream.filter((event) => event.data.sessionID === fixture.session.id),
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            expect(event.data).toMatchObject({ attempt: 2, at: deadline, error: { status: 429 } })
            expect(yield* ownership.read(fixture.session.id)).toMatchObject({
              state: "retry_wait",
              desired_active: true,
              retry_at: event.data.at,
            })
            yield* Deferred.succeed(published, undefined)
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        if (boundary === "scheduling")
          yield* hooks.register("session", "retry", () =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
        if (boundary === "preparation") {
          let preparations = 0
          yield* hooks.register("session", "model.request", () =>
            Effect.gen(function* () {
              preparations++
              if (preparations !== 2) return
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }),
          )
        }
      }).pipe(instances.provide(fixture.session))
      yield* client.push(
        Stream.fail(
          RequestExecutor.httpFailure({
            message: "Quota exhausted",
            url: "https://provider.test/chat",
            status: 429,
            responseBody: '{"error":{"type":"usage_limit_reached","resets_in_seconds":1436}}',
            responseHeaders: {
              "x-should-retry": "false",
              "x-codex-secondary-used-percent": "100",
              "x-codex-secondary-reset-after-seconds": "604800",
            },
          }),
        ),
      )
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Wait through quota", resume: false })
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "quota-backlog",
          payload: { kind: "shell", agent: Agent.ID.make("build"), model: ref, command: "never-spawn" },
        },
        { wake: false },
      )
      yield* execution.configureRuntime(true)
      const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
      if (boundary === "scheduling") {
        yield* Deferred.await(entered)
        yield* execution.requestRuntime("restart")
        yield* Deferred.succeed(release, undefined)
      }
      yield* Deferred.await(published).pipe(
        Effect.raceFirst(Fiber.join(work).pipe(Effect.andThen(Effect.die("Execution ended before retry publication")))),
      )
      const active = yield* ownership.read(fixture.session.id)
      if (!active) return yield* Effect.die("Missing quota execution")
      if (boundary === "preparation") {
        yield* TestClock.adjust(deadline)
        yield* Deferred.await(entered)
        yield* execution.requestRuntime("restart")
        yield* Deferred.succeed(release, undefined)
      }
      if (boundary === "waiting") {
        yield* TestClock.adjust(60_000)
        expect(yield* client.requests()).toHaveLength(1)
        yield* execution.requestRuntime("restart")
      }
      if (boundary === "cancelled") {
        expect(yield* execution.interrupt(fixture.session.id)).toBe(true)
        yield* execution.awaitIdle(fixture.session.id)
      }
      if (boundary === "successor")
        yield* database.db
          .update(SessionExecutionTable)
          .set({ owner: "successor-owner", fence: active.fence + 1, retry_at: deadline + 4321 })
          .where(eq(SessionExecutionTable.session_id, fixture.session.id))
      if (boundary === "cancelled" || boundary === "successor") yield* TestClock.adjust(deadline)
      yield* Fiber.await(work)
      yield* execution.awaitIdle(fixture.session.id)
      if (boundary !== "cancelled" && boundary !== "successor") yield* execution.awaitRuntimeStop
      expect(yield* client.requests()).toHaveLength(1)
      expect((yield* ShellFixture).commands).toEqual([])
      expect((yield* fixture.queue.snapshot(fixture.scope)).items).toMatchObject([
        { id: "quota-backlog", state: "pending" },
      ])
      expect(yield* ownership.read(fixture.session.id)).toMatchObject(
        boundary === "successor"
          ? { ...active, owner: "successor-owner", fence: active.fence + 1, retry_at: deadline + 4321 }
          : {
              id: active.id,
              owner: active.owner,
              fence: active.fence,
              state: boundary === "cancelled" ? "cancelled" : "parked",
              desired_active: boundary !== "cancelled",
              retry_at: boundary === "cancelled" || boundary === "preparation" ? null : deadline,
            },
      )
    }),
  )

it.effect("runtime drain remains incomplete when protected queue deferral cannot persist", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const execution = yield* SessionExecution.Service
    const database = yield* Database.Service
    const probe = yield* QueueBusFixture
    const client = yield* TestLLM.Test
    const shells = yield* ShellFixture
    yield* fixture.queue.submit(
      fixture.scope,
      {
        id: "protected-control",
        payload: {
          kind: "shell",
          agent: Agent.ID.make("build"),
          model: ref,
          command: "never-spawn",
        },
      },
      { wake: false },
    )
    yield* database.db.run(sql`CREATE TRIGGER reject_queue_deferral BEFORE UPDATE ON session_queue_entry
    WHEN OLD.state = 'claimed' AND NEW.state = 'pending'
    BEGIN SELECT RAISE(ABORT, 'fixture refuses queue deferral'); END`)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    probe.beforeSelect = Effect.gen(function* () {
      probe.beforeSelect = Effect.void
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(release)
    })
    yield* execution.configureRuntime(true)
    const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
    yield* Deferred.await(entered)
    yield* execution.requestRuntime("shutdown")
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.await(work)
    yield* TestClock.adjust(0)
    expect(yield* client.requests()).toEqual([])
    expect(shells.commands).toEqual([])
    expect(yield* execution.runtimeStatus).toMatchObject({ phase: "draining", active: 1, settlementFailures: 1 })
    expect(
      yield* database.db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, fixture.session.id))
        .get(),
    ).toMatchObject({ state: "active", desired_active: true })
    expect(yield* SessionQueueStore.make(database.db).read(fixture.scope, "protected-control")).toMatchObject({
      state: "claimed",
      effect: null,
      prepared: undefined,
    })
  }),
)

for (const boundary of ["stream", "preparation", "initial-preparation"] as const) {
  it.effect(`runtime drain parks text-only output-limit continuation at ${boundary} admission`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      const execution = yield* SessionExecution.Service
      const database = yield* Database.Service
      const instances = yield* Instance.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const response = TestLLM.complete(
        { reason: "length" },
        StreamEvent.textStart({ id: "truncated" }),
        StreamEvent.textDelta({ id: "truncated", text: "Current response" }),
        StreamEvent.textEnd({ id: "truncated" }),
      )
      yield* client.push(
        boundary === "stream"
          ? Stream.fromIterable(response.slice(0, 3)).pipe(
              Stream.concat(
                Stream.unwrap(
                  Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(Stream.fromIterable(response.slice(3))),
                  ),
                ),
              ),
            )
          : response,
      )
      let preparations = 0
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "model.request", () =>
          Effect.gen(function* () {
            preparations++
            if (boundary === "stream" || preparations !== (boundary === "initial-preparation" ? 1 : 2)) return
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
          }),
        )
      }).pipe(instances.provide(fixture.session))
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "A long answer", resume: false })
      yield* execution.configureRuntime(true)
      const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      const active = yield* database.db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, fixture.session.id))
        .get()
      yield* execution.requestRuntime("shutdown")
      expect(yield* execution.runtimeStatus).toMatchObject({ phase: "draining", active: 1 })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.await(work)
      yield* execution.awaitRuntimeStop
      expect(yield* client.requests()).toHaveLength(boundary === "initial-preparation" ? 0 : 1)
      const messages = yield* fixture.sessions.messages({ sessionID: fixture.session.id })
      expect(messages.filter((message) => message.type === "assistant")).toMatchObject(
        boundary === "initial-preparation"
          ? []
          : [{ finish: "length", content: [{ type: "text", text: "Current response" }] }],
      )
      expect(
        yield* database.db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, fixture.session.id))
          .get(),
      ).toMatchObject({
        id: active?.id,
        owner: active?.owner,
        fence: active?.fence,
        retry_at: active?.retry_at,
        state: "parked",
        desired_active: true,
      })
      expect(yield* execution.runtimeStatus).toMatchObject({ phase: "stopping", active: 0, parked: 1 })
    }),
  )
}

for (const control of ["compact", "shell"] as const) {
  for (const delivery of ["queue", "steer"] as const) {
    for (const boundary of ["preparation", "aggregate", "sql"] as const) {
      if (delivery === "steer" && boundary === "preparation") continue
      it.effect(`runtime drain retains queued ${control} ${delivery} at ${boundary} admission`, () =>
        Effect.gen(function* () {
          const fixture = yield* setup
          const database = yield* Database.Service
          const client = yield* TestLLM.Test
          const execution = yield* SessionExecution.Service
          const probe = yield* QueueBusFixture
          const bus = yield* Bus.Service
          const shells = yield* ShellFixture
          yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Prior work", resume: false })
          yield* fixture.sessions.resume(fixture.session.id)
          const requests = (yield* client.requests()).length
          yield* client.push(TestLLM.text(compactionSummary, "should-not-summarize"))
          const receipt = yield* fixture.queue.submit(
            fixture.scope,
            {
              id: "retained-control",
              delivery,
              payload:
                control === "compact"
                  ? { kind: "compact", agent: Agent.ID.make("build"), model: ref }
                  : { kind: "shell", agent: Agent.ID.make("build"), model: ref, command: "must-not-spawn" },
            },
            { wake: false },
          )
          const store = SessionQueueStore.make(database.db)
          const before = yield* store.read(fixture.scope, receipt.id)
          const associations = yield* database.db
            .select()
            .from(SessionQueueMessageTable)
            .where(eq(SessionQueueMessageTable.session_id, fixture.session.id))
          const pending = yield* SessionInbox.list(database.db, fixture.session.id)
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const publish = yield* Deferred.make<void>()
          const publishing = yield* Deferred.make<void>()
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
          yield* Effect.addFinalizer(() => Deferred.succeed(publish, undefined))
          if (boundary === "preparation")
            probe.beforeSelect = Effect.gen(function* () {
              probe.beforeSelect = Effect.void
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            })
          const unsubscribe = yield* bus.listen((event) =>
            event.type === SessionEvent.Renamed.type
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          )
          const held = yield* Deferred.await(publishing).pipe(
            Effect.andThen(
              boundary === "sql"
                ? database.db.transaction(() =>
                    Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
                  )
                : boundary === "aggregate"
                  ? bus.publish(SessionEvent.Renamed, {
                      sessionID: fixture.session.id,
                      title: "held control admission",
                    })
                  : Effect.void,
            ),
            Effect.forkChild,
          )
          probe.before = (type) =>
            type ===
            (delivery === "steer"
              ? control === "shell"
                ? SessionEvent.InboxCancelled.type
                : SessionEvent.InboxDelivered.type
              : control === "shell"
                ? SessionEvent.Shell.Started.type
                : SessionEvent.InboxEnqueued.type)
              ? Deferred.succeed(publishing, undefined).pipe(
                  Effect.andThen(boundary === "preparation" ? Effect.void : Deferred.await(publish)),
                  Effect.asVoid,
                )
              : Effect.void
          yield* execution.configureRuntime(true)
          const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
          yield* Deferred.await(entered)
          yield* Deferred.succeed(publish, undefined)
          yield* TestClock.adjust(0)
          const stopping = yield* execution.requestRuntime("shutdown").pipe(Effect.forkChild)
          // Drain closes before the held SQL connection becomes available to either observer.
          yield* TestClock.adjust(0)
          yield* Deferred.succeed(release, undefined)
          if (boundary !== "preparation") yield* Fiber.join(held)
          yield* Fiber.join(stopping)
          yield* unsubscribe
          yield* Fiber.await(work)
          yield* execution.awaitRuntimeStop
          const row = yield* store.read(fixture.scope, receipt.id)
          expect(row).toMatchObject({
            id: before.id,
            identity: before.identity,
            created: before.created,
            payload: before.payload,
            delivery: before.delivery,
            position: before.position,
            attempt: before.attempt,
            message_id: before.message_id,
            state: "pending",
            owner: null,
            intent: null,
            effect: null,
          })
          expect(row.prepared).toMatchObject({
            kind: control,
            selection: { agent: Agent.ID.make("build"), model: ref },
          })
          if (before.prepared) expect(row.prepared).toEqual(before.prepared)
          expect(yield* SessionInbox.list(database.db, fixture.session.id)).toEqual(pending)
          expect(
            yield* database.db
              .select()
              .from(SessionQueueMessageTable)
              .where(eq(SessionQueueMessageTable.session_id, fixture.session.id)),
          ).toEqual(associations)
          expect((yield* client.requests()).length).toBe(requests)
          expect(shells.commands).toEqual([])
          const events = yield* database.db
            .select({ type: EventTable.type, data: EventTable.data })
            .from(EventTable)
            .where(eq(EventTable.aggregate_id, fixture.session.id))
          expect(
            events.filter(
              (event) =>
                event.type === Bus.versionedType(SessionEvent.Compaction.Started.type, 1) ||
                event.type === Bus.versionedType(SessionEvent.Shell.Started.type, 1),
            ),
          ).toEqual([])
          expect(
            events.filter(
              (event) =>
                event.data.inboxID ===
                  (before.message_id ?? SessionQueueRuntime.messageID(fixture.session.id, before.id, before.attempt)) &&
                (event.type === Bus.versionedType(SessionEvent.InboxDelivered.type, 1) ||
                  event.type === Bus.versionedType(SessionEvent.InboxCancelled.type, 1)),
            ),
          ).toEqual([])
          const parked = yield* database.db
            .select()
            .from(SessionExecutionTable)
            .where(eq(SessionExecutionTable.session_id, fixture.session.id))
            .get()
          expect(parked).toMatchObject({ state: "parked", desired_active: true, retry_at: null })
          if (!parked) return yield* Effect.die("Missing parked execution")
          const replacement = yield* SessionExecutionStore.make(database.db)
          expect(yield* replacement.begin(fixture.session.id, true)).toMatchObject({
            id: parked.id,
            fence: parked.fence + 1,
            retry_at: parked.retry_at,
            desired_active: true,
          })
          expect(yield* execution.runtimeStatus).toMatchObject({ phase: "stopping", active: 0, settlementFailures: 0 })
        }),
      )
    }
  }
}

for (const control of ["compact", "shell"] as const) {
  it.effect(`runtime drain lets already-admitted queued ${control} finish before parking`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      const execution = yield* SessionExecution.Service
      const shells = yield* ShellFixture
      const database = yield* Database.Service
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Prior work", resume: false })
      yield* fixture.sessions.resume(fixture.session.id)
      yield* client.push(TestLLM.text(compactionSummary, "current-summary"))
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const gate = yield* client.gate()
      if (control === "shell")
        shells.beforeSpawn = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "current-control",
          payload:
            control === "compact"
              ? { kind: "compact", agent: Agent.ID.make("build"), model: ref }
              : { kind: "shell", agent: Agent.ID.make("build"), model: ref, command: "current-shell" },
        },
        { wake: false },
      )
      yield* execution.configureRuntime(true)
      const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
      yield* control === "compact" ? gate.started : Deferred.await(entered)
      const store = SessionQueueStore.make(database.db)
      expect(yield* store.read(fixture.scope, "current-control")).toMatchObject({
        state: "delivered",
        effect: "unconfirmed",
      })
      yield* execution.requestRuntime("shutdown")
      expect(yield* execution.runtimeStatus).toMatchObject({ phase: "draining", active: 1 })
      yield* gate.release
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.await(work)
      yield* execution.awaitRuntimeStop
      expect(yield* store.read(fixture.scope, "current-control")).toMatchObject({
        state: "delivered",
        effect: "completed",
      })
      expect(shells.commands).toEqual(control === "shell" ? ["current-shell"] : [])
      expect(yield* client.requests()).toHaveLength(control === "compact" ? 2 : 1)
      expect(yield* execution.runtimeStatus).toMatchObject({
        phase: "stopping",
        active: 0,
        parked: 1,
        settlementFailures: 0,
      })
    }),
  )
}

for (const reason of ["auto", "overflow"] as const) {
  it.effect(`runtime drain rejects ${reason} compaction waiting for admission`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      const execution = yield* SessionExecution.Service
      const probe = yield* QueueBusFixture
      const database = yield* Database.Service
      const instances = yield* Instance.Service
      yield* SessionCompaction.Service.use((compaction) =>
        compaction.transform((editor) => editor.configure({ auto: true, background: false, buffer: "15%", keep: 0 })),
      ).pipe(instances.provide(fixture.session))
      yield* client.push(TestLLM.textWithUsage("Prior work", "prior", reason === "auto" ? 180_000 : 100))
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "History", resume: false })
      yield* fixture.sessions.resume(fixture.session.id)
      const requests = (yield* client.requests()).length
      if (reason === "overflow")
        yield* client.push(
          TestLLM.failAfter(
            new AIError({
              reason: new InvalidRequestError({ classification: "context-overflow", message: "Synthetic overflow" }),
            }),
          ),
        )
      yield* client.push(TestLLM.text(compactionSummary, "unadmitted-summary"))
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      probe.before = (type) =>
        type === SessionEvent.Compaction.Started.type
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.asVoid)
          : Effect.void
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Next work", resume: false })
      yield* execution.configureRuntime(true)
      const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      yield* execution.requestRuntime("shutdown")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.await(work)
      yield* execution.awaitRuntimeStop
      expect(yield* client.requests()).toHaveLength(requests + (reason === "overflow" ? 1 : 0))
      const events = yield* database.db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, fixture.session.id))
      expect(
        events.filter((event) => event.type === Bus.versionedType(SessionEvent.Compaction.Started.type, 1)),
      ).toEqual([])
      expect(yield* execution.runtimeStatus).toMatchObject({
        phase: "stopping",
        active: 0,
        parked: 1,
        settlementFailures: 0,
      })
    }),
  )
}

for (const draining of [false, true])
  it.effect(`runtime drain background admission after asynchronous preparation (draining=${draining})`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      const execution = yield* SessionExecution.Service
      const instances = yield* Instance.Service
      // Establish an earlier measured response so the later one enters the background lead window.
      yield* client.push(TestLLM.textWithUsage("Initial answer", "initial", 80_000))
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Initial history", resume: false })
      yield* fixture.sessions.resume(fixture.session.id)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const idle = yield* Deferred.make<void>()
      const releaseIdle = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      yield* Effect.addFinalizer(() => Deferred.succeed(releaseIdle, undefined))
      yield* Effect.gen(function* () {
        const compaction = yield* SessionCompaction.Service
        yield* compaction.transform((editor) => editor.configure({ auto: true, keep: 0, background: true }))
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "model.request", (event) =>
          event.kind === "compaction"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.asVoid)
            : Effect.void,
        )
        yield* hooks.register("session", "experimental.idle", () =>
          Deferred.succeed(idle, undefined).pipe(Effect.andThen(Deferred.await(releaseIdle)), Effect.asVoid),
        )
      }).pipe(instances.provide(fixture.session))
      yield* client.push(
        TestLLM.textWithUsage("Approaching threshold", "measured", 150_000),
        TestLLM.text(compactionSummary, "background"),
      )
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Next exchange", resume: false })
      yield* execution.configureRuntime(true)
      const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      yield* Deferred.await(idle)
      if (!draining) {
        yield* Deferred.succeed(releaseIdle, undefined)
        yield* Fiber.await(work)
        yield* Deferred.succeed(release, undefined)
        yield* client.wait(3)
        expect(yield* client.requests()).toHaveLength(3)
        expect(yield* execution.runtimeStatus).toMatchObject({ phase: "running", active: 0 })
        return
      }
      yield* execution.requestRuntime("shutdown")
      expect(yield* execution.runtimeStatus).toMatchObject({ phase: "draining", active: 1 })
      yield* Deferred.succeed(release, undefined)
      yield* TestClock.adjust(0)
      expect(yield* client.requests()).toHaveLength(2)
      yield* Deferred.succeed(releaseIdle, undefined)
      yield* Fiber.await(work)
      yield* execution.awaitRuntimeStop
    }),
  )

for (const item of ["compaction", "move", "prompt"] as const) {
  for (const lock of ["inbox", "aggregate"] as const) {
    it.effect(`runtime drain retains ${item} blocked on the native ${lock} lock`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const client = yield* TestLLM.Test
        const execution = yield* SessionExecution.Service
        const probe = yield* QueueBusFixture
        yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Completed work", resume: false })
        yield* fixture.sessions.resume(fixture.session.id)
        const requests = (yield* client.requests()).length
        const inboxID = SessionMessage.ID.create()
        const inbox = yield* SessionInbox.Service
        yield* inbox.admit({
          id: inboxID,
          sessionID: fixture.session.id,
          item:
            item === "compaction"
              ? { type: "compaction", delivery: "steer", payload: {} }
              : item === "prompt"
                ? { type: "user", delivery: "steer", payload: { text: "Not delivered" } }
                : {
                    type: "move",
                    delivery: "steer",
                    payload: {
                      location: { directory: AbsolutePath.make(`${fixture.session.location.directory}/not-admitted`) },
                      projectID: fixture.session.projectID,
                    },
                  },
        })
        const pending = yield* inbox.list(fixture.session.id)
        const locked = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        const delivering = yield* Deferred.make<void>()
        const publish = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(publish, undefined))
        const unsubscribe = yield* bus.listen((event) =>
          event.type === SessionEvent.Renamed.type
            ? Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
        )
        const held = yield* (
          lock === "inbox"
            ? inbox.serialized(
                fixture.session.id,
                Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
              )
            : Deferred.await(delivering).pipe(
                Effect.andThen(
                  bus.publish(SessionEvent.Renamed, { sessionID: fixture.session.id, title: "held aggregate" }),
                ),
              )
        ).pipe(Effect.forkChild)
        if (lock === "inbox") yield* Deferred.await(locked)
        probe.before = (type) =>
          type === SessionEvent.InboxDelivered.type
            ? Deferred.succeed(delivering, undefined).pipe(
                Effect.andThen(lock === "aggregate" ? Deferred.await(publish) : Effect.void),
                Effect.asVoid,
              )
            : Effect.void
        yield* execution.configureRuntime(true)
        const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
        if (lock === "aggregate") {
          yield* Deferred.await(locked)
          yield* Deferred.succeed(publish, undefined)
        }
        // Settle all fibers at their native mutex wait without advancing real or retry time.
        yield* TestClock.adjust(0)
        const active = yield* database.db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, fixture.session.id))
          .get()
        expect(active).toMatchObject({ state: "active", desired_active: true })
        yield* execution.requestRuntime("shutdown")
        expect(yield* execution.runtimeStatus).toMatchObject({ phase: "draining", active: 1 })
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(held)
        yield* unsubscribe
        expect(Exit.isFailure(yield* Fiber.await(work))).toBe(true)
        yield* execution.awaitRuntimeStop
        expect(yield* inbox.list(fixture.session.id)).toEqual(pending)
        expect((yield* client.requests()).length).toBe(requests)
        const events = yield* database.db
          .select({ type: EventTable.type, data: EventTable.data })
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, fixture.session.id))
        expect(
          events.filter(
            (event) =>
              event.data.inboxID === inboxID && event.type === Bus.versionedType(SessionEvent.InboxDelivered.type, 1),
          ),
        ).toEqual([])
        expect(
          events.filter((event) => event.type === Bus.versionedType(SessionEvent.Compaction.Started.type, 1)),
        ).toEqual([])
        expect(events.filter((event) => event.type === Bus.versionedType(SessionEvent.Moved.type, 1))).toEqual([])
        expect((yield* fixture.sessions.get(fixture.session.id)).location).toEqual(fixture.session.location)
        expect(
          yield* database.db
            .select()
            .from(SessionExecutionTable)
            .where(eq(SessionExecutionTable.session_id, fixture.session.id))
            .get(),
        ).toMatchObject({
          id: active?.id,
          fence: active?.fence,
          owner: active?.owner,
          retry_at: active?.retry_at,
          directory: fixture.session.location.directory,
          state: "parked",
          desired_active: true,
        })
        expect(yield* execution.runtimeStatus).toMatchObject({
          phase: "stopping",
          active: 0,
          parked: 1,
          settlementFailures: 0,
        })
      }),
    )
  }
}

it.effect("runtime drain lets an already-delivered manual compaction finish its current control", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const database = yield* Database.Service
    const client = yield* TestLLM.Test
    const execution = yield* SessionExecution.Service
    yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Completed work", resume: false })
    yield* fixture.sessions.resume(fixture.session.id)
    yield* client.push(TestLLM.text(compactionSummary, "held-summary"))
    const control = yield* fixture.sessions.compact({ sessionID: fixture.session.id })
    const gate = yield* client.gate()
    yield* execution.configureRuntime(true)
    const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild)
    yield* gate.started
    expect(yield* SessionInbox.find(database.db, control.id)).toBeUndefined()
    yield* execution.requestRuntime("shutdown")
    expect(yield* execution.runtimeStatus).toMatchObject({ phase: "draining", active: 1 })
    yield* gate.release
    expect(Exit.isFailure(yield* Fiber.await(work))).toBe(true)
    yield* execution.awaitRuntimeStop
    expect(yield* client.requests()).toHaveLength(2)
    expect(
      (yield* fixture.sessions.messages({ sessionID: fixture.session.id })).find(
        (message) => message.id === control.id,
      ),
    ).toMatchObject({ type: "compaction", status: "completed" })
    expect(yield* execution.runtimeStatus).toMatchObject({ phase: "stopping", active: 0, parked: 1 })
  }),
)

it.live("scheduled admission releases SQL and its gate with native queue operations and a Job finalizer held", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const schedules = yield* Schedule.Service
    const instances = yield* Instance.Service
    const execution = yield* SessionExecution.Service
    const database = yield* Database.Service
    const probe = yield* QueueBusFixture
    const jobs = yield* Job.Service
    const jobStarted = yield* Deferred.make<void>()
    const finalizing = yield* Deferred.make<void>()
    const releaseJob = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(releaseJob, undefined))
    yield* jobs.start({
      id: "scheduled-held-native-job",
      type: "private-synthetic",
      run: Deferred.succeed(jobStarted, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Deferred.succeed(finalizing, undefined).pipe(Effect.andThen(Deferred.await(releaseJob)))),
      ),
    })
    yield* Deferred.await(jobStarted)
    const cancellation = yield* jobs
      .cancel("scheduled-held-native-job")
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(finalizing)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "prompt", () =>
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
    }).pipe(instances.provide(fixture.session))
    const ordinary = yield* fixture.queue
      .submit(
        fixture.scope,
        {
          id: "held-native-queue-operation",
          delivery: "steer",
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "ordinary held hook" },
        },
        { wake: false },
      )
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(entered)
    const schedule = yield* schedules.create({
      sessionID: fixture.session.id,
      when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
      action: { type: "prompt", prompt: "scheduled alongside held operation" },
    })
    let observed = false
    probe.before = (type) =>
      type !== SessionQueue.Changed.type
        ? Effect.void
        : Effect.gen(function* () {
            probe.before = () => Effect.void
            // Re-entry would deadlock if notification still owned the admission gate or SQL writer.
            yield* execution
              .withAdmission(fixture.session.id, () =>
                database.db.transaction(
                  () =>
                    Effect.gen(function* () {
                      expect((yield* schedules.get(schedule.id)).runCount).toBe(1)
                      expect(yield* jobs.get("scheduled-held-native-job")).toMatchObject({ status: "cancelled" })
                      observed = true
                    }),
                  { behavior: "immediate" },
                ),
              )
              .pipe(Effect.orDie)
            yield* Deferred.succeed(release, undefined)
            yield* Deferred.succeed(releaseJob, undefined)
          })
    yield* schedules.tick
    yield* Fiber.join(ordinary)
    yield* Fiber.join(cancellation)
    yield* execution.awaitIdle(fixture.session.id)
    expect(observed).toBe(true)
    expect((yield* schedules.get(schedule.id)).runCount).toBe(1)
  }),
)

it.live("scheduled idle deferral observes real terminal settlement through successor wake and cleanup", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const schedules = yield* Schedule.Service
    const execution = yield* SessionExecution.Service
    const client = yield* TestLLM.Test
    const bus = yield* Bus.Service
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    let held = false
    const unsubscribe = yield* bus.listen((event) => {
      if (held || event.type !== SessionEvent.Execution.Succeeded.type) return Effect.void
      held = true
      return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
    })
    yield* client.push(TestLLM.text("first settled", "scheduled-first-settlement"))
    yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "initial", resume: false })
    const work = yield* execution.resume(fixture.session.id).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(entered)
    expect(yield* execution.isActive(fixture.session.id)).toBe(true)
    const schedule = yield* schedules.create({
      sessionID: fixture.session.id,
      when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
      sessionState: "idle",
      deferUntilIdle: true,
      limit: 1,
      action: { type: "prompt", prompt: "after terminal cleanup" },
    })
    yield* schedules.tick
    const deferred = (yield* schedules.history({ scheduleID: schedule.id, sessionID: fixture.session.id })).items
    expect(deferred).toMatchObject([{ status: "deferred" }])
    expect((yield* fixture.queue.snapshot(fixture.scope)).items).toEqual([])
    // This native wake coalesces on the settling execution; it must not expose an idle gap.
    yield* execution.wake(fixture.session.id)
    expect(yield* execution.isActive(fixture.session.id)).toBe(true)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(work)
    yield* execution.awaitIdle(fixture.session.id)
    yield* unsubscribe
    expect(yield* execution.isActive(fixture.session.id)).toBe(false)
    yield* client.push(TestLLM.text("scheduled delivered", "scheduled-after-settlement"))
    yield* schedules.tick
    yield* execution.awaitIdle(fixture.session.id)
    expect((yield* schedules.history({ scheduleID: schedule.id, sessionID: fixture.session.id })).items).toMatchObject([
      { id: deferred[0]?.id, status: "delivered" },
    ])
    expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "done", deliveredCount: 1 })
  }),
)

it.live("queue publication waits for the aggregate without holding SQL, so another Session remains operable", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const probe = yield* QueueBusFixture
    const other = yield* fixture.sessions.create({ location: fixture.session.location, title: "Independent Session" })
    const context = yield* Effect.context<never>()
    const locked = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const unsubscribe = yield* bus.listen((event) =>
      event.type === SessionEvent.Renamed.type
        ? Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : Effect.void,
    )
    const publication = yield* bus
      .publish(SessionEvent.Renamed, { sessionID: fixture.session.id, title: "held aggregate" })
      .pipe(Effect.forkChild)
    yield* Deferred.await(locked)
    probe.before = (type) =>
      type !== SessionEvent.InboxEnqueued.type
        ? Effect.void
        : Effect.gen(function* () {
            // A new fiber deliberately uses the pre-transaction context, not an inherited SQL connection.
            const query = Effect.runForkWith(context)(
              database.db.select().from(SessionTable).where(eq(SessionTable.id, other.id)).get().pipe(Effect.orDie),
            )
            const result = query.pollUnsafe()
            yield* Fiber.interrupt(query)
            expect(result?._tag).toBe("Success")
            if (result?._tag === "Success") expect(result.value?.id).toBe(other.id)
            yield* Deferred.succeed(release, undefined)
          })
    const result = yield* fixture.queue
      .submit(
        fixture.scope,
        {
          id: "aggregate-order",
          delivery: "steer",
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "atomic steer" },
        },
        { wake: false },
      )
      .pipe(Effect.exit, Effect.ensuring(Deferred.succeed(release, undefined)))
    yield* Fiber.join(publication)
    yield* unsubscribe
    yield* result
  }),
)
;["marker", "receipts"].forEach((kind) =>
  it.live(`retained V1 ${kind} quarantine the old file even after Resume and Flush`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const database = yield* Database.Service
      const directory = yield* tmpdirScoped()
      yield* database.db.run(sql`CREATE TABLE session_queue_import(session_id TEXT PRIMARY KEY,hidden TEXT NOT NULL)`)
      yield* database.db.run(
        sql`CREATE TABLE session_queue(id TEXT PRIMARY KEY,session_id TEXT,state TEXT,payload TEXT)`,
      )
      if (kind === "marker")
        yield* database.db.run(sql`INSERT INTO session_queue_import VALUES(${fixture.session.id},'[]')`)
      if (kind === "receipts") {
        yield* database.db.run(
          sql`INSERT INTO session_queue VALUES('old-delivered',${fixture.session.id},'delivered','{"kind":"shell","command":"old shell"}')`,
        )
        yield* database.db.run(
          sql`INSERT INTO session_queue VALUES('old-deleted',${fixture.session.id},'deleted','{"kind":"command","command":"review"}')`,
        )
      }
      const markers = yield* database.db.all(sql`SELECT * FROM session_queue_import`)
      const receipts = yield* database.db.all(sql`SELECT * FROM session_queue`)
      const file = SessionQueueMigration.storagePath(directory.path, fixture.session.projectID)
      const source =
        JSON.stringify({
          version: 1,
          projectID: fixture.session.projectID,
          sessions: {
            [fixture.session.id]: {
              stopped: false,
              hidden: [],
              items: [
                {
                  kind: "shell",
                  source: "old shell",
                  shell: "old shell",
                  info: { agent: "build", model: { providerID, modelID: ref.id } },
                },
                {
                  kind: "command",
                  source: "/review",
                  cmd: "review",
                  args: "old",
                  files: [],
                  info: { agent: "build", model: { providerID, modelID: ref.id } },
                },
              ],
            },
          },
        }) + "\n"
      yield* Effect.promise(() => Bun.write(file, source))
      const migrate = SessionQueueMigration.make(database.db, directory.path)
      yield* migrate(fixture.scope)
      const snapshot = yield* fixture.queue.snapshot(fixture.scope)
      expect(snapshot.items).toEqual([])
      expect(snapshot.legacyImport).toMatchObject({
        status: "partial",
        diagnostics: expect.arrayContaining([expect.stringContaining("Retained V1")]),
      })
      yield* fixture.queue.resume(fixture.scope)
      const execution = yield* SessionExecution.Service
      yield* execution.awaitIdle(fixture.session.id)
      yield* fixture.queue.flush(fixture.scope)
      yield* execution.awaitIdle(fixture.session.id)
      yield* migrate(fixture.scope)
      expect((yield* fixture.queue.snapshot(fixture.scope)).items).toEqual([])
      expect((yield* ShellFixture).commands).toEqual([])
      const client = yield* TestLLM.Test
      expect(yield* client.requests()).toEqual([])
      expect(yield* database.db.all(sql`SELECT * FROM session_queue_import`)).toEqual(markers)
      expect(yield* database.db.all(sql`SELECT * FROM session_queue`)).toEqual(receipts)
      expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(source)
    }),
  ),
)

it.live(
  "retry reconciliation cancels abandoned native steering before releasing its association and never dispatches itself",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const database = yield* Database.Service
      const store = SessionQueueStore.make(database.db)
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "abandoned-steer",
          delivery: "steer",
          payload: {
            kind: "prompt",
            agent: Agent.ID.make("build"),
            model: ref,
            text: "never promote abandoned input",
          },
        },
        { wake: false },
      )
      const row = yield* store.read(fixture.scope, "abandoned-steer")
      const fence = { owner: "synthetic-unknown-owner", intent: "abandoned-intent" }
      yield* store.claim(fixture.scope, { ...fence, id: row.id, delivery: "steer" })
      yield* store.settle(fixture.session.id, { ...fence, failed: true })
      expect(yield* SessionInbox.list(database.db, fixture.session.id)).toHaveLength(1)
      yield* fixture.queue.update(fixture.scope, {
        revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
        mutation: {
          action: "reconcile",
          id: row.id,
          decision: "retry",
          reason: "explicit synthetic duplicate-risk decision",
          acknowledgePossibleDuplicateEffects: true,
        },
      })
      const client = yield* TestLLM.Test
      expect(yield* client.requests()).toEqual([])
      const execution = yield* SessionExecution.Service
      yield* execution.wake(fixture.session.id)
      yield* execution.awaitIdle(fixture.session.id)
      expect(yield* client.requests()).toEqual([])
      expect(yield* SessionInbox.list(database.db, fixture.session.id)).toEqual([])
      expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({
        blocked: true,
        items: [{ id: row.id, state: "pending" }],
      })
      expect((yield* store.read(fixture.scope, row.id)).message_id).toBeNull()
    }),
)
;["delete", "convert"].forEach((action) =>
  it.live(`a steer-only boundary cannot fall back to queued input after concurrent ${action}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const probe = yield* QueueBusFixture
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "waiting-queue",
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "must wait for idle" },
        },
        { wake: false },
      )
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "changing-steer",
          delivery: "steer",
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "concurrent steer" },
        },
        { wake: false },
      )
      yield* fixture.queue.begin(fixture.session.id)
      const selected = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      probe.afterTransaction = Effect.gen(function* () {
        probe.afterTransaction = Effect.void
        yield* Deferred.succeed(selected, undefined)
        yield* Deferred.await(release)
      })
      const boundary = yield* fixture.queue.boundary(fixture.session.id, "steer").pipe(Effect.forkChild)
      yield* Deferred.await(selected)
      const snapshot = yield* fixture.queue.snapshot(fixture.scope)
      yield* fixture.queue.update(
        fixture.scope,
        {
          revision: snapshot.revision,
          mutation:
            action === "delete"
              ? { action: "delete", id: "changing-steer" }
              : { action: "convert", id: "changing-steer", delivery: "queue" },
        },
        { wake: false },
      )
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(boundary)).toEqual({ prompt: false, delivered: false })
      expect(
        (yield* fixture.queue.snapshot(fixture.scope)).items.find((entry) => entry.id === "waiting-queue")?.state,
      ).toBe("pending")
      yield* fixture.queue.end(fixture.session.id, false)
    }),
  ),
)

it.live(
  "a native queued prompt arriving during compatibility context preparation waits for the captured first response",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const probe = yield* QueueBusFixture
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "captured-A",
          payload: {
            kind: "prompt",
            agent: Agent.ID.make("reviewer"),
            model: { ...ref, id: Model.ID.make("A-captured-model") },
            text: "Compatibility A must execute first",
          },
        },
        { wake: false },
      )
      probe.beforeContext = Effect.gen(function* () {
        probe.beforeContext = Effect.void
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
      })
      yield* fixture.queue.resume(fixture.scope)
      yield* Deferred.await(entered)
      expect((yield* fixture.queue.snapshot(fixture.scope)).items).toEqual([])
      yield* fixture.sessions.prompt({
        sessionID: fixture.session.id,
        text: "Native queued B must wait",
        delivery: "queue",
        resume: false,
      })
      yield* Deferred.succeed(release, undefined)
      yield* fixture.sessions.wait(fixture.session.id)
      const client = yield* TestLLM.Test
      const requests = yield* client.requests()
      expect(requests).toHaveLength(2)
      expect(String(requests[0].model.id)).toBe("A-captured-model")
      const first = JSON.stringify(yield* compileRequest(requests[0]))
      expect(first).toContain("Compatibility A must execute first")
      expect(first).not.toContain("Native queued B must wait")
      expect(String(requests[1].model.id)).toBe(String(ref.id))
      expect(JSON.stringify(yield* compileRequest(requests[1]))).toContain("Native queued B must wait")
    }),
)
;["idle", "locally unowned"].forEach((kind) =>
  it.live(`interrupt of a known ${kind} Session is a queue no-op`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const database = yield* Database.Service
      const store = SessionQueueStore.make(database.db)
      const execution = yield* SessionExecution.Service
      if (kind === "locally unowned") {
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "foreign-claim",
            payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "foreign intent" },
          },
          { wake: false },
        )
        yield* store.claim(fixture.scope, {
          id: "foreign-claim",
          delivery: "queue",
          owner: "unverifiable-foreign-owner",
          intent: "foreign-intent",
        })
        yield* database.db
          .update(SessionTable)
          .set({ time_suspended: 1234 })
          .where(eq(SessionTable.id, fixture.session.id))
      }
      const before = yield* fixture.queue.snapshot(fixture.scope)
      expect(yield* execution.interrupt(fixture.session.id)).toBe(false)
      expect(yield* fixture.queue.snapshot(fixture.scope)).toEqual(before)
      if (kind === "locally unowned")
        expect(yield* store.read(fixture.scope, "foreign-claim")).toMatchObject({
          state: "claimed",
          owner: "unverifiable-foreign-owner",
          intent: "foreign-intent",
        })
      if (kind === "idle") {
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "future-input",
            payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "future unblocked input" },
          },
          { wake: false },
        )
        expect((yield* fixture.queue.snapshot(fixture.scope)).blocked).toBe(false)
      }
    }),
  ),
)
;["prompt", "command", "compact", "visible"].forEach((kind) =>
  it.live(`compatibility ${kind} commits staged revert before native admission and model history`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const keep = yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "RETAIN_THIS_HISTORY" })
      yield* fixture.sessions.wait(fixture.session.id)
      const client = yield* TestLLM.Test
      const prior = (yield* client.requests()).length
      const drop = yield* fixture.sessions.prompt({
        sessionID: fixture.session.id,
        text: "STAGED_AWAY_NEVER_SEND",
        resume: false,
      })
      yield* SessionInbox.promote(database.db, bus, fixture.session.id, "steer")
      yield* bus.publish(SessionEvent.RevertEvent.Staged, {
        sessionID: fixture.session.id,
        revert: { messageID: drop.id, files: [] },
      })
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "after-revert",
          payload:
            kind === "compact"
              ? { kind: "compact", agent: Agent.ID.make("build"), model: ref }
              : kind === "command"
                ? {
                    kind: "command",
                    agent: Agent.ID.make("build"),
                    model: ref,
                    command: "review",
                    arguments: "after revert",
                  }
                : { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "NEW_COMPATIBILITY_INPUT" },
        },
        { wake: false },
      )
      if (kind === "visible") {
        yield* fixture.queue.update(
          fixture.scope,
          {
            revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
            mutation: { action: "convert", id: "after-revert", delivery: "steer" },
          },
          { wake: false },
        )
        expect((yield* fixture.sessions.get(fixture.session.id)).revert).toBeUndefined()
        expect(yield* fixture.sessions.inbox(fixture.session.id)).toHaveLength(1)
      }
      if (kind === "compact")
        yield* client.push(
          TestLLM.text(
            "## Objective\n- Preserve retained history.\n\n## Requirements\n- Synthetic fixture only.\n\n## Decisions\n- Commit staged revert.\n\n## Work State\n\n### Completed\n- Retained prompt.\n\n### Active\n- Compaction.\n\n### Blocked\n- None.\n\n## Next Move\n- Continue.\n\n## Relevant Files\n- None.\n\n## Important Context\n- Disposable fixture.",
            "summary",
          ),
        )
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      const requests = (yield* client.requests()).slice(prior)
      expect(requests.length).toBeGreaterThan(0)
      expect(JSON.stringify(yield* compileRequest(requests[0]))).not.toContain("STAGED_AWAY_NEVER_SEND")
      expect((yield* fixture.sessions.get(fixture.session.id)).revert).toBeUndefined()
      expect((yield* fixture.sessions.context(fixture.session.id)).map((message) => message.id)).not.toContain(drop.id)
      expect(
        yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, keep.id)),
      ).toHaveLength(1)
      expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({ items: [], blocked: false })
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual([])
    }),
  ),
)
;(["cancel", "steer", "queue"] as const).forEach((action) =>
  ["Inbox", "Session"].forEach((owner) =>
    it.live(`native ${owner}.${action} rejects compatibility ownership atomically`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const database = yield* Database.Service
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "owned-steer",
            delivery: "steer",
            payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "OWNED_STEER_EXECUTES_ONCE" },
          },
          { wake: false },
        )
        const receipt = yield* SessionQueueStore.make(database.db).read(fixture.scope, "owned-steer")
        if (!receipt.message_id) return yield* Effect.die("Missing owned native association")
        const before = yield* fixture.queue.snapshot(fixture.scope)
        const pending = yield* fixture.sessions.inbox(fixture.session.id)
        const inbox = yield* SessionInbox.Service
        const result = yield* owner === "Inbox"
          ? inbox[action]({ sessionID: fixture.session.id, id: receipt.message_id }).pipe(Effect.exit)
          : action === "cancel"
            ? fixture.sessions
                .cancelInbox({ sessionID: fixture.session.id, inboxID: receipt.message_id })
                .pipe(Effect.exit)
            : action === "steer"
              ? fixture.sessions
                  .steerInbox({ sessionID: fixture.session.id, inboxID: receipt.message_id })
                  .pipe(Effect.exit)
              : fixture.sessions
                  .queueInbox({ sessionID: fixture.session.id, inboxID: receipt.message_id })
                  .pipe(Effect.exit)
        expect(result._tag).toBe("Failure")
        expect(yield* fixture.queue.snapshot(fixture.scope)).toEqual(before)
        expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual(pending)
        expect(yield* SessionQueueStore.make(database.db).read(fixture.scope, "owned-steer")).toEqual(receipt)
        yield* fixture.queue.update(
          fixture.scope,
          { revision: before.revision, mutation: { action: "convert", id: receipt.id, delivery: "queue" } },
          { wake: false },
        )
        yield* fixture.queue.resume(fixture.scope)
        yield* fixture.sessions.wait(fixture.session.id)
        const client = yield* TestLLM.Test
        expect(yield* client.requests()).toHaveLength(1)
        expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({ blocked: false, items: [] })
      }),
    ),
  ),
)
;["compatibility", "native prompt", "native compact", "explicit commit"].forEach((path) =>
  it.live(`all prepared steers survive canonical revert through ${path}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const client = yield* TestLLM.Test
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Retained history" })
      yield* fixture.sessions.wait(fixture.session.id)
      const prior = (yield* client.requests()).length
      const drop = yield* fixture.sessions.prompt({
        sessionID: fixture.session.id,
        text: "DROP_TWO_STEER_TAIL",
        resume: false,
      })
      yield* SessionInbox.promote(database.db, bus, fixture.session.id, "steer")
      const calls: string[] = []
      const instances = yield* Instance.Service
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "prompt", (event) =>
          Effect.sync(() => {
            calls.push(event.prompt.text)
          }),
        )
      }).pipe(instances.provide(fixture.session))
      yield* Effect.forEach(["A", "B"], (id) =>
        fixture.queue.submit(
          fixture.scope,
          {
            id: `two-${id}`,
            delivery: "steer",
            payload: {
              kind: "prompt",
              agent: Agent.ID.make("build"),
              model: ref,
              text: `TWO_STEER_${id}`,
              ...(id === "B" ? { files: [{ uri: "data:text/plain;base64,cHJlc2VydmVk", name: "preserved.txt" }] } : {}),
            },
          },
          { wake: false },
        ),
      )
      const pending = yield* fixture.sessions.inbox(fixture.session.id)
      yield* fixture.sessions.prompt({
        sessionID: fixture.session.id,
        text: "DROP_ORDINARY_PENDING",
        delivery: "queue",
        resume: false,
      })
      const allPending = yield* fixture.sessions.inbox(fixture.session.id)
      const before = yield* fixture.queue.snapshot(fixture.scope)
      yield* bus.publish(SessionEvent.RevertEvent.Staged, {
        sessionID: fixture.session.id,
        revert: { messageID: drop.id, files: [] },
      })
      if (path === "explicit commit") {
        const rolled = yield* bus
          .publish(
            SessionEvent.RevertEvent.Committed,
            { sessionID: fixture.session.id, to: drop.id },
            {
              commit: () => Effect.die(new Error("synthetic revert rollback")),
            },
          )
          .pipe(Effect.exit)
        expect(Exit.isFailure(rolled)).toBe(true)
        expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual(allPending)
        expect(yield* fixture.queue.snapshot(fixture.scope)).toEqual(before)
        expect((yield* fixture.sessions.get(fixture.session.id)).revert?.messageID).toBe(drop.id)
        yield* SessionRevert.commit(bus, yield* fixture.sessions.get(fixture.session.id))
      }
      if (path === "native prompt")
        yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "New native input", resume: false })
      if (path === "native compact") {
        yield* client.push(TestLLM.text(compactionSummary, "summary"))
        yield* fixture.sessions.compact({ sessionID: fixture.session.id })
        yield* fixture.sessions.wait(fixture.session.id)
      }
      if (path === "native prompt" || path === "explicit commit") {
        expect(
          (yield* fixture.sessions.inbox(fixture.session.id)).filter((item) =>
            pending.some((old) => old.id === item.id),
          ),
        ).toEqual(pending)
        expect(yield* fixture.queue.snapshot(fixture.scope)).toEqual(before)
      }
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      const requests = (yield* client.requests()).slice(prior)
      expect(requests).toHaveLength(path === "native compact" ? 2 : 1)
      const request = JSON.stringify(yield* compileRequest(requests[requests.length - 1]))
      expect(request).not.toContain("DROP_TWO_STEER_TAIL")
      expect(request).not.toContain("DROP_ORDINARY_PENDING")
      expect(request.match(/TWO_STEER_A/g)).toHaveLength(1)
      expect(request.match(/TWO_STEER_B/g)).toHaveLength(1)
      expect(request).toContain("Attached file: preserved.txt\\n\\npreserved")
      expect(calls.filter((text) => text.startsWith("TWO_STEER_"))).toEqual(["TWO_STEER_A", "TWO_STEER_B"])
      expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({ items: [], blocked: false })
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual([])
      const store = SessionQueueStore.make(database.db)
      expect(yield* store.read(fixture.scope, "two-A")).toMatchObject({ state: "delivered", message_id: pending[0].id })
      expect(yield* store.read(fixture.scope, "two-B")).toMatchObject({ state: "delivered", message_id: pending[1].id })
    }),
  ),
)
;[false, true].forEach((withB) =>
  it.live(
    `compaction arriving during captured input preparation cannot erase its promised first step (${withB ? "with" : "without"} queued successor)`,
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const probe = yield* QueueBusFixture
        const client = yield* TestLLM.Test
        yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Initial retained context" })
        yield* fixture.sessions.wait(fixture.session.id)
        const prior = (yield* client.requests()).length
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "promised-A",
            payload: {
              kind: "prompt",
              agent: Agent.ID.make("reviewer"),
              model: { ...ref, id: Model.ID.make("promised-model") },
              text: "PROMISED_A_FIRST_STEP",
            },
          },
          { wake: false },
        )
        probe.beforeContext = Effect.gen(function* () {
          probe.beforeContext = Effect.void
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
        })
        yield* fixture.queue.resume(fixture.scope)
        yield* Deferred.await(entered)
        yield* client.push(TestLLM.text(compactionSummary, "summary"))
        yield* fixture.sessions.compact({ sessionID: fixture.session.id })
        if (withB)
          yield* fixture.sessions.prompt({
            sessionID: fixture.session.id,
            text: "LATER_NATIVE_B",
            delivery: "queue",
            resume: false,
          })
        yield* Deferred.succeed(release, undefined)
        yield* fixture.sessions.wait(fixture.session.id)
        const requests = (yield* client.requests()).slice(prior)
        expect(requests).toHaveLength(withB ? 3 : 2)
        expect(String(requests[1].model.id)).toBe("promised-model")
        const first = JSON.stringify(yield* compileRequest(requests[1]))
        expect(first).toContain("PROMISED_A_FIRST_STEP")
        expect(first).not.toContain("LATER_NATIVE_B")
        if (withB) {
          expect(String(requests[2].model.id)).toBe(String(ref.id))
          expect(JSON.stringify(yield* compileRequest(requests[2]))).toContain("LATER_NATIVE_B")
        }
        expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({ items: [], blocked: false })
      }),
  ),
)

it.live("failed compatibility preparation preserves staged history until acknowledged retry succeeds", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const previous = yield* fixture.sessions.prompt({
      sessionID: fixture.session.id,
      text: "FAILED_PREPARATION_PRESERVES_THIS",
      resume: false,
    })
    yield* SessionInbox.promote(database.db, bus, fixture.session.id, "steer")
    yield* bus.publish(SessionEvent.RevertEvent.Staged, {
      sessionID: fixture.session.id,
      revert: { messageID: previous.id, files: [] },
    })
    const calls: number[] = []
    const instances = yield* Instance.Service
    yield* Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("session", "prompt", () =>
        Effect.suspend(() => {
          calls.push(1)
          return calls.length === 1 ? Effect.die(new Error("synthetic preparation failure")) : Effect.void
        }),
      )
    }).pipe(instances.provide(fixture.session))
    yield* fixture.queue.submit(
      fixture.scope,
      {
        id: "retry-revert",
        payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "RETRY_SUCCEEDS" },
      },
      { wake: false },
    )
    expect(
      Exit.isFailure(
        yield* fixture.queue
          .update(
            fixture.scope,
            { revision: 1, mutation: { action: "convert", id: "retry-revert", delivery: "steer" } },
            { wake: false },
          )
          .pipe(Effect.exit),
      ),
    ).toBe(true)
    expect((yield* fixture.sessions.get(fixture.session.id)).revert?.messageID).toBe(previous.id)
    expect(
      yield* database.db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, previous.id)),
    ).toHaveLength(1)
    expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual([])
    yield* fixture.queue.update(fixture.scope, {
      revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
      mutation: {
        action: "reconcile",
        id: "retry-revert",
        decision: "retry",
        reason: "Synthetic preparation failed before admission",
        acknowledgePossibleDuplicateEffects: true,
      },
    })
    const client = yield* TestLLM.Test
    expect(yield* client.requests()).toEqual([])
    yield* fixture.queue.resume(fixture.scope)
    yield* fixture.sessions.wait(fixture.session.id)
    expect(calls).toHaveLength(2)
    expect((yield* fixture.sessions.get(fixture.session.id)).revert).toBeUndefined()
    expect(JSON.stringify(yield* compileRequest((yield* client.requests())[0]))).not.toContain(
      "FAILED_PREPARATION_PRESERVES_THIS",
    )
  }),
)

it.live("reused visible preparation commits a newly staged revert once and reattaches atomically", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const previous = yield* fixture.sessions.prompt({
      sessionID: fixture.session.id,
      text: "LATE_STAGED_TAIL",
      resume: false,
    })
    yield* SessionInbox.promote(database.db, bus, fixture.session.id, "steer")
    const committed: string[] = []
    const unsubscribe = yield* bus.listen((event) =>
      Effect.sync(() => {
        if (event.type === SessionEvent.RevertEvent.Committed.type) committed.push(event.id)
      }),
    )
    yield* fixture.queue.submit(
      fixture.scope,
      {
        id: "prepared-before-revert",
        delivery: "steer",
        payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "CAPTURED_VISIBLE_INPUT" },
      },
      { wake: false },
    )
    const receipt = yield* SessionQueueStore.make(database.db).read(fixture.scope, "prepared-before-revert")
    yield* bus.publish(SessionEvent.RevertEvent.Staged, {
      sessionID: fixture.session.id,
      revert: { messageID: previous.id, files: [] },
    })
    yield* fixture.queue.resume(fixture.scope)
    yield* fixture.sessions.wait(fixture.session.id)
    expect(committed).toHaveLength(1)
    expect((yield* fixture.sessions.get(fixture.session.id)).revert).toBeUndefined()
    expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual([])
    expect((yield* SessionQueueStore.make(database.db).read(fixture.scope, receipt.id)).prepared).toEqual(
      receipt.prepared,
    )
    const client = yield* TestLLM.Test
    expect(yield* client.requests()).toHaveLength(1)
    const request = JSON.stringify(yield* compileRequest((yield* client.requests())[0]))
    expect(request).toContain("CAPTURED_VISIBLE_INPUT")
    expect(request).not.toContain("LATE_STAGED_TAIL")
    yield* unsubscribe
  }),
)

describe("native durable queue runtime", () => {
  for (const control of ["resume", "unpause", "flush"] as const)
    it.live(`paused queue ${control} remains available while its local empty execution publishes completion`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const db = (yield* Database.Service).db
        const execution = yield* SessionExecution.Service
        const client = yield* TestLLM.Test
        const probe = yield* QueueBusFixture
        const bus = yield* Bus.Service
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const events: string[] = []
        yield* Effect.acquireRelease(
          bus.listen((event) =>
            Effect.sync(() => {
              events.push(event.type)
            }),
          ),
          (unsubscribe) => unsubscribe,
        )
        probe.before = (type) =>
          type !== SessionEvent.Execution.Succeeded.type
            ? Effect.void
            : Effect.gen(function* () {
                probe.before = () => Effect.void
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
              })
        yield* Effect.gen(function* () {
          yield* fixture.queue.update(fixture.scope, {
            revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
            mutation: { action: "pause", paused: true },
          })
          yield* fixture.queue.submit(fixture.scope, {
            id: "paused-local-completion",
            payload: {
              kind: "prompt",
              text: "Run once after local completion",
              agent: Agent.ID.make("build"),
              model: ref,
            },
          })
          yield* Deferred.await(entered)
          const boundary = {
            localActive: yield* execution.isActive(fixture.session.id),
            queue: yield* fixture.queue.snapshot(fixture.scope),
            session: yield* db.select().from(SessionTable).where(eq(SessionTable.id, fixture.session.id)).get(),
            execution: yield* db
              .select()
              .from(SessionExecutionTable)
              .where(eq(SessionExecutionTable.session_id, fixture.session.id))
              .get(),
            requests: (yield* client.requests()).length,
            events: [...events],
          }
          expect(boundary).toMatchObject({
            localActive: true,
            queue: { paused: true, items: [{ state: "pending" }] },
            session: { time_suspended: expect.any(Number) },
            execution: { state: "active", desired_active: true },
            requests: 0,
          })
          expect(events).toContain(SessionEvent.Execution.Started.type)
          expect(events).not.toContain(SessionEvent.Execution.Succeeded.type)
          yield* control === "resume"
            ? fixture.queue.resume(fixture.scope)
            : control === "flush"
              ? fixture.queue.flush(fixture.scope)
              : fixture.queue.update(fixture.scope, {
                  revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
                  mutation: { action: "pause", paused: false },
                })
          yield* Deferred.succeed(release, undefined)
          yield* execution.awaitIdle(fixture.session.id)
          expect(yield* client.requests()).toHaveLength(1)
          expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({
            paused: control === "flush",
            items: [],
          })
          expect(yield* SessionQueueStore.make(db).read(fixture.scope, "paused-local-completion")).toMatchObject({
            state: "delivered",
          })
          expect(
            yield* db.select().from(SessionTable).where(eq(SessionTable.id, fixture.session.id)).get(),
          ).toMatchObject({
            time_suspended: null,
          })
          expect(
            yield* db
              .select()
              .from(SessionExecutionTable)
              .where(eq(SessionExecutionTable.session_id, fixture.session.id))
              .get(),
          ).toMatchObject({ state: "completed", desired_active: false })
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(release, undefined).pipe(Effect.andThen(execution.awaitIdle(fixture.session.id))),
          ),
        )
      }),
    )
  it.live("failed terminal history publication keeps queued work recovery-gated", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const db = (yield* Database.Service).db
      const execution = yield* SessionExecution.Service
      const client = yield* TestLLM.Test
      yield* fixture.queue.update(fixture.scope, {
        revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
        mutation: { action: "pause", paused: true },
      })
      yield* db.insert(SessionMessageTable).values({
        id: SessionMessage.ID.create(),
        session_id: fixture.session.id,
        type: "user",
        seq: (yield* Bus.latestSequence(db, fixture.session.id)) + 2,
        data: { text: "Deliberately collide with the next terminal projection", time: { created: 1 } },
      })
      yield* fixture.queue.submit(fixture.scope, {
        id: "terminal-publication-failure",
        payload: { kind: "prompt", text: "Must remain pending", agent: Agent.ID.make("build"), model: ref },
      })
      yield* execution.awaitIdle(fixture.session.id)
      expect(yield* execution.runtimeStatus).toMatchObject({ active: 1, settlementFailures: 1 })
      expect((yield* TestConsole.logLines).filter((line) => typeof line === "string").join("\n")).toContain(
        "UNIQUE constraint failed: session_message.session_id, session_message.seq",
      )
      expect(
        yield* db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, fixture.session.id))
          .get(),
      ).toMatchObject({
        state: "active",
        desired_active: true,
      })
      expect(yield* db.select().from(SessionTable).where(eq(SessionTable.id, fixture.session.id)).get()).toMatchObject({
        time_suspended: expect.any(Number),
      })
      for (const operation of [fixture.queue.resume(fixture.scope), fixture.queue.flush(fixture.scope)])
        expect(yield* operation.pipe(Effect.flip)).toMatchObject({
          code: "conflict",
          message: expect.stringContaining("recovery"),
        })
      expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({
        paused: true,
        items: [{ state: "pending" }],
      })
      expect(yield* client.requests()).toHaveLength(0)
      const cleanup = yield* execution.captureCleanup([fixture.session.id])
      expect(Exit.isFailure(yield* Effect.exit(cleanup))).toBe(true)
      yield* execution.configureRuntime(true)
      expect(yield* execution.requestRuntime("shutdown")).toMatchObject({ phase: "draining", settlementFailures: 1 })
    }),
  )
  it.live(
    "verified imported placeholders never enter a real runner/provider request, while ordinary lookalikes remain",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const db = (yield* Database.Service).db
        const directory = yield* tmpdirScoped()
        const hidden = SessionMessage.ID.make("msg_verified_legacy_placeholder")
        const mixedText = SessionMessage.ID.make("msg_legacy_mixed_text")
        const mixedFile = SessionMessage.ID.make("msg_legacy_mixed_file")
        yield* db.run(sql`CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, data TEXT)`)
        yield* db.run(sql`CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT)`)
        yield* db.run(sql`INSERT INTO message VALUES(${hidden},${fixture.session.id},'{"role":"user"}')`)
        yield* db.run(
          sql`INSERT INTO part VALUES('legacy-placeholder-part',${hidden},${fixture.session.id},'{"type":"text","text":"","synthetic":true,"ignored":true}')`,
        )
        yield* Effect.forEach([mixedText, mixedFile], (id) =>
          Effect.gen(function* () {
            yield* db.run(sql`INSERT INTO message VALUES(${id},${fixture.session.id},'{"role":"user"}')`)
            yield* db.run(
              sql`INSERT INTO part VALUES(${`${id}-sentinel`},${id},${fixture.session.id},'{"type":"text","text":"","synthetic":true,"ignored":true}')`,
            )
          }),
        )
        yield* db.run(
          sql`INSERT INTO part VALUES('mixed-text-content',${mixedText},${fixture.session.id},'{"type":"text","text":"MIXED_TEXT_MUST_REMAIN"}')`,
        )
        yield* db.run(
          sql`INSERT INTO part VALUES('mixed-file-content',${mixedFile},${fixture.session.id},'{"type":"file","url":"data:text/plain;base64,SGVsbG8=","mime":"text/plain"}')`,
        )
        yield* db.insert(SessionMessageTable).values([
          {
            id: hidden,
            session_id: fixture.session.id,
            type: "user",
            seq: 1,
            data: { text: "FORENSIC_PLACEHOLDER_NOT_MODEL_CONTEXT", time: { created: 1 } },
          },
          {
            id: mixedText,
            session_id: fixture.session.id,
            type: "user",
            seq: -2,
            data: { text: "MIXED_TEXT_MUST_REMAIN", time: { created: 3 } },
          },
          {
            id: mixedFile,
            session_id: fixture.session.id,
            type: "user",
            seq: -1,
            data: {
              text: "MIXED_FILE_MUST_REMAIN",
              files: [{ data: "SGVsbG8=", mime: "text/plain", source: { type: "inline" }, name: "mixed.txt" }],
              time: { created: 4 },
            },
          },
          {
            id: SessionMessage.ID.make("msg_ordinary_queue_lookalike"),
            session_id: fixture.session.id,
            type: "user",
            seq: 2,
            data: { text: "[Queued message] ordinary user text", time: { created: 2 } },
          },
        ])
        // Seeded historical messages reserve their prefix before live aggregate events append.
        yield* Bus.reserveSequence(db, fixture.session.id, 2)
        yield* Effect.promise(() =>
          Bun.write(
            SessionQueueMigration.storagePath(directory.path, fixture.scope.projectID),
            JSON.stringify({
              version: 1,
              projectID: fixture.scope.projectID,
              sessions: { [fixture.session.id]: { stopped: true, items: [], hidden: [hidden, mixedText, mixedFile] } },
            }),
          ),
        )
        yield* SessionQueueMigration.make(db, directory.path)(fixture.scope)
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "after-legacy-import",
            payload: { kind: "prompt", text: "Continue from real history", agent: Agent.ID.make("build"), model: ref },
          },
          { wake: false },
        )
        expect(yield* (yield* TestLLM.Test).requests()).toHaveLength(0)
        yield* fixture.queue.resume(fixture.scope)
        yield* fixture.sessions.wait(fixture.session.id)
        const requests = yield* (yield* TestLLM.Test).requests()
        const execution = yield* SessionExecution.Service
        expect(yield* execution.runtimeStatus).toMatchObject({ active: 0, settlementFailures: 0 })
        expect(requests).toHaveLength(1)
        const request = JSON.stringify(yield* compileRequest(requests[0]))
        expect(request).not.toContain("FORENSIC_PLACEHOLDER_NOT_MODEL_CONTEXT")
        expect(request).toContain("[Queued message] ordinary user text")
        expect(request).toContain("MIXED_TEXT_MUST_REMAIN")
        expect(request).toContain("MIXED_FILE_MUST_REMAIN")
        expect(request).toContain("Attached file: mixed.txt\\n\\nHello")
        expect(
          yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, hidden)).get(),
        ).toBeDefined()
      }),
  )
  it.live("prepared steering converted back to queue executes once and admission wins over later deletion", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const instances = yield* Instance.Service
      const preparations: string[] = []
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "prompt", (event) =>
          Effect.sync(() => {
            preparations.push(event.prompt.text)
          }),
        )
      }).pipe(instances.provide(fixture.session))
      const submission = {
        id: "prepared-cycle",
        delivery: "steer" as const,
        payload: { kind: "prompt" as const, agent: Agent.ID.make("build"), model: ref, text: "prepared exactly once" },
      }
      yield* fixture.queue.submit(fixture.scope, submission, { wake: false })
      yield* fixture.queue.update(
        fixture.scope,
        {
          revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
          mutation: { action: "convert", id: submission.id, delivery: "queue" },
        },
        { wake: false },
      )
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      const snapshot = yield* fixture.queue.snapshot(fixture.scope)
      expect(
        yield* fixture.queue
          .update(fixture.scope, { revision: snapshot.revision, mutation: { action: "delete", id: submission.id } })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "conflict" })
      expect(yield* fixture.queue.submit(fixture.scope, submission)).toMatchObject({ state: "delivered" })
      expect(preparations).toEqual(["prepared exactly once"])
      expect(
        (yield* fixture.sessions.context(fixture.session.id))
          .filter((message) => message.type === "user")
          .map((message) => message.text),
      ).toEqual(["prepared exactly once"])
      expect(yield* (yield* TestLLM.Test).requests()).toHaveLength(1)
    }),
  )

  it.live("steers enter native history in durable group order and the final selected input supplies context", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      const gate = yield* client.gate()
      yield* fixture.queue.submit(fixture.scope, {
        id: "batch-running",
        payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "running" },
      })
      yield* gate.started
      yield* fixture.queue.submit(fixture.scope, {
        id: "batch-tail",
        delivery: "steer",
        payload: {
          kind: "prompt",
          agent: Agent.ID.make("reviewer"),
          model: { ...ref, id: Model.ID.make("final-steer") },
          text: "tail context",
        },
      })
      yield* fixture.queue.submit(fixture.scope, {
        id: "batch-front",
        delivery: "steer",
        front: true,
        payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "front context" },
      })
      yield* gate.release
      yield* fixture.sessions.wait(fixture.session.id)
      expect(
        (yield* fixture.sessions.context(fixture.session.id))
          .filter((message) => message.type === "user")
          .map((message) => message.text),
      ).toEqual(["running", "front context", "tail context"])
      expect((yield* client.requests()).map((request) => String(request.model.id))).toEqual(["captured", "final-steer"])
    }),
  )

  it.live("already admitted native input keeps its boundary ahead of a queued compatibility prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "native first", resume: false })
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "compatibility-second",
          payload: { kind: "prompt", agent: Agent.ID.make("reviewer"), model: ref, text: "compatibility second" },
        },
        { wake: false },
      )
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      expect(
        (yield* fixture.sessions.context(fixture.session.id))
          .filter((message) => message.type === "user")
          .map((message) => message.text),
      ).toEqual(["native first", "compatibility second"])
      expect(yield* (yield* TestLLM.Test).requests()).toHaveLength(2)
    }),
  )

  it.live("omitted variants inherit agent defaults while explicit default stays provider-default", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      for (const variant of [undefined, Model.VariantID.make("default")])
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: variant ?? "omitted",
            payload: {
              kind: "prompt",
              agent: Agent.ID.make("reviewer"),
              model: { providerID, id: Model.ID.make("agent-model"), variant },
              text: variant ?? "omitted",
            },
          },
          { wake: false },
        )
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      expect(yield* Effect.forEach(yield* client.requests(), compileRequest)).toMatchObject([
        { body: { temperature: 0.9 } },
        { body: { temperature: 0.5 } },
      ])
    }),
  )

  it.live("a deterministic collision is rejected before command or prompt preparation", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const instances = yield* Instance.Service
      const prepared: string[] = []
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "prompt", (event) =>
          Effect.sync(() => {
            prepared.push(event.prompt.text)
          }),
        )
      }).pipe(instances.provide(fixture.session))
      const id = SessionQueueRuntime.messageID(fixture.session.id, "collision")
      yield* fixture.sessions.prompt({
        sessionID: fixture.session.id,
        id,
        text: "ordinary native input",
        resume: false,
      })
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "collision",
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "must not prepare" },
        },
        { wake: false },
      )
      expect(
        Exit.isFailure(
          yield* fixture.queue
            .update(
              fixture.scope,
              { revision: 1, mutation: { action: "convert", id: "collision", delivery: "steer" } },
              { wake: false },
            )
            .pipe(Effect.exit),
        ),
      ).toBe(true)
      expect(prepared).toHaveLength(1)
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toMatchObject([
        { id, payload: { text: "ordinary native input" } },
      ])
      expect((yield* fixture.queue.snapshot(fixture.scope)).items).toMatchObject([
        { id: "collision", state: "uncertain" },
      ])
    }),
  )

  it.live("queue consent cannot clear native recovery claims or prepare delayed commands", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const database = yield* Database.Service
      yield* database.db
        .update(SessionTable)
        .set({ time_suspended: 1234 })
        .where(eq(SessionTable.id, fixture.session.id))
        .run()
        .pipe(Effect.orDie)
      yield* fixture.queue.submit(fixture.scope, {
        id: "recovery",
        payload: { kind: "shell", agent: Agent.ID.make("build"), model: ref, command: "must stay pending" },
      })
      for (const operation of [fixture.queue.resume(fixture.scope), fixture.queue.flush(fixture.scope)]) {
        expect(yield* operation.pipe(Effect.flip)).toMatchObject({
          code: "conflict",
          message: expect.stringContaining("recovery"),
        })
      }
      const snapshot = yield* fixture.queue.snapshot(fixture.scope)
      expect(snapshot.blocked).toBe(true)
      expect(
        yield* fixture.queue
          .update(fixture.scope, { revision: snapshot.revision, mutation: { action: "pause", paused: false } })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "conflict" })
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "delayed-recovery-command",
          payload: {
            kind: "command",
            agent: Agent.ID.make("build"),
            model: ref,
            command: "review",
            arguments: "deferred",
          },
        },
        { wake: false },
      )
      expect(
        yield* fixture.queue
          .update(fixture.scope, {
            revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
            mutation: { action: "convert", id: "delayed-recovery-command", delivery: "steer" },
          })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "conflict", message: expect.stringContaining("recovery") })
      expect(
        yield* database.db
          .select({ suspended: SessionTable.time_suspended })
          .from(SessionTable)
          .where(eq(SessionTable.id, fixture.session.id))
          .get()
          .pipe(Effect.orDie),
      ).toEqual({ suspended: 1234 })
      expect((yield* ShellFixture).commands).toEqual([])
      expect(yield* (yield* TestLLM.Test).requests()).toEqual([])
    }),
  )

  it.live("historical delivered intent survives an explicit operator retry with a new attempt identity", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "historical",
          delivery: "steer",
          payload: {
            kind: "prompt",
            agent: Agent.ID.make("reviewer"),
            model: { ...ref, id: Model.ID.make("historical-choice") },
            text: "historical choices",
            system: "historical system",
          },
        },
        { wake: false },
      )
      const database = yield* Database.Service
      const store = SessionQueueStore.make(database.db)
      const row = yield* store.read(fixture.scope, "historical")
      if (!row.message_id || !row.prepared) return yield* Effect.die("Missing prepared native association")
      const fence = { owner: "controlled-unverifiable-owner", intent: "controlled-intent" }
      yield* store.claim(fixture.scope, { ...fence, delivery: "steer", id: row.id })
      const bus = yield* Bus.Service
      yield* database.db
        .transaction(() =>
          bus.publish(SessionEvent.InboxDelivered, { sessionID: fixture.session.id, inboxID: row.message_id! }).pipe(
            Effect.andThen(
              store.deliver(fixture.scope, {
                ...fence,
                id: row.id,
                messageID: row.message_id!,
                prepared: row.prepared!,
                effect: true,
              }),
            ),
          ),
        )
        .pipe(Effect.orDie)
      yield* store.settle(fixture.session.id, { ...fence, failed: true })
      yield* fixture.queue.update(
        fixture.scope,
        {
          revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
          mutation: {
            action: "reconcile",
            id: row.id,
            decision: "retry",
            reason: "Disposable fixture operator accepts duplicate effects",
            acknowledgePossibleDuplicateEffects: true,
          },
        },
        { wake: false },
      )
      const instances = yield* Instance.Service
      const selected = yield* SessionContext.Service.use((context) => context.select(fixture.session.id)).pipe(
        instances.provide(fixture.session),
      )
      expect(selected.intent).toMatchObject({
        agent: "reviewer",
        model: { id: "historical-choice" },
        system: "historical system",
      })
      expect(SessionQueueRuntime.messageID(fixture.session.id, row.id, 1)).not.toBe(row.message_id)
      yield* fixture.sessions.resume(fixture.session.id)
      expect((yield* (yield* TestLLM.Test).requests()).map((request) => String(request.model.id))).toEqual([
        "historical-choice",
      ])
      expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({
        blocked: true,
        items: [{ id: row.id, state: "pending" }],
      })
    }),
  )

  for (const reason of ["content-filter", "unknown"] as const)
    it.live(`${reason} completion does not drain queued backlog or an older steering doorbell`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const client = yield* TestLLM.Test
        const instances = yield* Instance.Service
        yield* Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("session", "retry", (event) =>
            Effect.sync(() => {
              event.decision = { retry: false }
            }),
          )
        }).pipe(instances.provide(fixture.session))
        yield* client.push(TestLLM.complete({ reason }))
        const gate = yield* client.gate()
        yield* fixture.queue.submit(fixture.scope, {
          id: "failing",
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "failing request" },
        })
        yield* gate.started
        yield* fixture.queue.submit(fixture.scope, {
          id: "held-steer",
          delivery: "steer",
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "not after failure" },
        })
        yield* fixture.queue.submit(fixture.scope, {
          id: "held-shell",
          payload: { kind: "shell", agent: Agent.ID.make("build"), model: ref, command: "not after failure" },
        })
        yield* gate.release
        yield* fixture.sessions.wait(fixture.session.id)
        expect(yield* client.requests()).toHaveLength(1)
        expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({
          blocked: true,
          items: expect.arrayContaining([
            {
              id: "held-steer",
              sessionID: fixture.session.id,
              payload: expect.anything(),
              delivery: "steer",
              state: "pending",
              position: expect.any(Number),
              created: expect.any(Number),
              messageID: expect.any(String),
            },
          ]),
        })
        expect((yield* ShellFixture).commands).toEqual([])
      }),
    )

  it.live("a gated Session does not prevent another Session's queue from completing", () =>
    Effect.gen(function* () {
      const first = yield* setup
      const second = yield* setup
      const client = yield* TestLLM.Test
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const instances = yield* Instance.Service
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "prompt", () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
      }).pipe(instances.provide(first.session))
      yield* first.queue.submit(first.scope, {
        id: "independent-first",
        payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "gated first" },
      })
      yield* Deferred.await(entered)
      yield* second.queue.submit(second.scope, {
        id: "independent-second",
        payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "second completes" },
      })
      yield* second.sessions.wait(second.session.id)
      expect((yield* second.queue.snapshot(second.scope)).items).toEqual([])
      expect(yield* client.requests()).toHaveLength(1)
      expect((yield* first.queue.snapshot(first.scope)).items).toMatchObject([
        { id: "independent-first", state: "claimed" },
      ])
      yield* Deferred.succeed(release, undefined)
      yield* first.sessions.wait(first.session.id)
    }),
  )

  it.live("visible conversion is native pending input; cycles prepare once and rollback removes all facts", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const instances = yield* Instance.Service
      const prepared: string[] = []
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "prompt", (event) =>
          Effect.sync(() => {
            if (event.messageID) prepared.push(event.messageID)
          }),
        )
      }).pipe(instances.provide(fixture.session))
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "visible",
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "visible pending" },
        },
        { wake: false },
      )
      yield* fixture.queue.update(
        fixture.scope,
        { revision: 1, mutation: { action: "convert", id: "visible", delivery: "steer" } },
        { wake: false },
      )
      const snapshot = yield* fixture.queue.snapshot(fixture.scope)
      const inbox = yield* fixture.sessions.inbox(fixture.session.id)
      expect(inbox).toHaveLength(1)
      expect(String(inbox[0]?.id)).toBe(String(snapshot.items[0]?.messageID))
      expect(prepared).toHaveLength(1)
      yield* fixture.queue.update(
        fixture.scope,
        { revision: snapshot.revision, mutation: { action: "convert", id: "visible", delivery: "queue" } },
        { wake: false },
      )
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual([])
      const queued = yield* fixture.queue.snapshot(fixture.scope)
      const database = yield* Database.Service
      yield* database.db
        .transaction(() =>
          fixture.queue
            .update(
              fixture.scope,
              { revision: queued.revision, mutation: { action: "convert", id: "visible", delivery: "steer" } },
              { wake: false },
            )
            .pipe(Effect.andThen(Effect.fail("rollback"))),
        )
        .pipe(Effect.ignore)
      expect(yield* fixture.queue.snapshot(fixture.scope)).toEqual(queued)
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual([])
      yield* fixture.queue.update(
        fixture.scope,
        { revision: queued.revision, mutation: { action: "convert", id: "visible", delivery: "steer" } },
        { wake: false },
      )
      expect(prepared).toHaveLength(1)
      const visible = yield* fixture.queue.snapshot(fixture.scope)
      yield* fixture.queue.update(
        fixture.scope,
        { revision: visible.revision, mutation: { action: "delete", id: "visible" } },
        { wake: false },
      )
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual([])
    }),
  )

  it.live("claim precedes hooks and cancellation invalidates delayed preparation without replay", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const instances = yield* Instance.Service
      yield* Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "prompt", () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
      }).pipe(instances.provide(fixture.session))
      yield* fixture.queue.submit(
        fixture.scope,
        { id: "delayed", payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "delayed" } },
        { wake: false },
      )
      const converting = yield* fixture.queue
        .update(
          fixture.scope,
          { revision: 1, mutation: { action: "convert", id: "delayed", delivery: "steer" } },
          { wake: false },
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      expect((yield* fixture.queue.snapshot(fixture.scope)).items[0]?.state).toBe("claimed")
      yield* fixture.sessions.interrupt(fixture.session.id)
      yield* Deferred.succeed(release, undefined)
      expect(Exit.isFailure(yield* Fiber.await(converting))).toBe(true)
      const snapshot = yield* fixture.queue.snapshot(fixture.scope)
      expect(snapshot.blocked).toBe(true)
      expect(snapshot.items[0]?.state).toBe("uncertain")
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toEqual([])
    }),
  )

  it.live("captured agent, model, system, attachments and tool mask reach the real native step", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      const instances = yield* Instance.Service
      const calls: string[] = []
      yield* Effect.gen(function* () {
        const tools = yield* Tool.Service
        yield* tools.transform((editor) => {
          for (const name of ["chosen", "disabled"])
            editor.add({
              name,
              description: name,
              options: { codemode: false, permission: "fixture-tool-permission" },
              input: Schema.Struct({}),
              execute: () =>
                Effect.sync(() => {
                  calls.push(name)
                  return { content: [{ type: "text" as const, text: "tool result" }] }
                }),
            })
        })
      }).pipe(instances.provide(fixture.session))
      yield* client.push(TestLLM.toolCall("selected-tool", "chosen", {}), TestLLM.text("finished", "finished"))
      yield* fixture.queue.submit(fixture.scope, {
        id: "choices",
        payload: {
          kind: "prompt",
          agent: Agent.ID.make("reviewer"),
          model: { ...ref, id: Model.ID.make("captured-choice") },
          text: "",
          system: "captured system instructions",
          tools: { disabled: false },
          files: [{ uri: "data:text/plain;base64,ZmlsZSBvbmx5", name: "note.txt" }],
        },
      })
      yield* fixture.sessions.wait(fixture.session.id)
      const requests = yield* client.requests()
      expect(requests).toHaveLength(2)
      expect(String(requests[0]?.model.id)).toBe("captured-choice")
      expect(String(requests[0]?.model.provider)).toBe(String(providerID))
      const request = requests[0]
      if (!request) return yield* Effect.die("No captured native request")
      expect((yield* compileRequest(request)).body).toMatchObject({ temperature: 0.1 })
      expect(requests[0]?.system.some((part) => part.text.includes("Reviewer captured agent instructions"))).toBe(true)
      expect(requests[0]?.system.some((part) => part.text.includes("captured system instructions"))).toBe(true)
      expect(requests[0]?.tools.map((tool) => tool.name)).toContain("chosen")
      expect(requests[0]?.tools.map((tool) => tool.name)).not.toContain("disabled")
      expect(calls).toEqual(["chosen"])
      expect(
        (yield* fixture.sessions.context(fixture.session.id)).filter((message) => message.type === "user"),
      ).toMatchObject([{ text: "", files: [{ name: "note.txt" }] }])
      expect(yield* fixture.sessions.get(fixture.session.id)).toMatchObject({ agent: "build", model: ref })
      expect((yield* fixture.queue.snapshot(fixture.scope)).items).toEqual([])
    }),
  )

  it.live("F036 waits for cold command targets and respects explicit model over agent over saved", () =>
    Effect.gen(function* () {
      const { queue, scope, session } = yield* setup
      const probe = yield* QueueBusFixture
      const instances = yield* Instance.Service
      const commands = yield* Command.Service.pipe(instances.provide(session))
      const limited = { ...ref, id: Model.ID.make("limited") }
      let active = false
      yield* commands.transform((editor) => {
        if (active)
          editor.add({
            name: "cold",
            target: { agent: Agent.ID.make("reviewer") },
            execute: () => Effect.die("unexpected execution"),
          })
      })
      probe.activate = Effect.gen(function* () {
        active = true
        yield* commands.reload()
      })
      const submit = (id: string, model?: Model.Ref) =>
        queue.submit(
          scope,
          {
            id,
            selection: { model, variant: Model.VariantID.make("high") },
            payload: { kind: "command", agent: Agent.ID.make("build"), model: limited, command: "cold", arguments: "" },
          },
          { wake: false },
        )
      yield* submit("agent")
      probe.activate = Effect.void
      expect(yield* submit("explicit", limited).pipe(Effect.flip)).toMatchObject({
        message: "Invalid queued variant: high",
      })
      yield* submit("agent", limited)
      expect((yield* queue.snapshot(scope)).items).toMatchObject([{ id: "agent" }])
    }),
  )

  it.live("F036 rejects invalid direct and stale queued selections before MCP prompt calls", () =>
    Effect.gen(function* () {
      const { sessions, session, queue, scope } = yield* setup
      const probe = yield* QueueBusFixture
      const instances = yield* Instance.Service
      const calls: string[] = []
      const mcp = Mcp.Service.of({
        ...emptyMcp,
        prompts: () => Effect.succeed([{ server: Mcp.ServerName.make("docs"), name: "explain" }]),
        prompt: (input) =>
          Effect.sync(() => {
            calls.push(input.name)
            return { messages: [] }
          }),
      })
      yield* Effect.gen(function* () {
        const commands = yield* Command.Service
        yield* CommandPlugin.Plugin.effect(
          host({ command: { list: commands.list, reload: commands.reload, transform: commands.transform } }),
        ).pipe(Effect.provideService(Mcp.Service, mcp))
      }).pipe(instances.provide(session))
      const command = "docs:explain"
      const selection = { variant: Model.VariantID.make("high") }
      const request = {
        id: "catalogue",
        selection,
        payload: { kind: "command" as const, agent: Agent.ID.make("build"), model: ref, command, arguments: "" },
      }
      yield* queue.submit(scope, request, { wake: false })
      probe.variants = ["low"]
      yield* queue.submit(scope, request, { wake: false })
      const input = { sessionID: session.id, command, text: "", selection }
      expect(yield* sessions.command(input).pipe(Effect.flip)).toMatchObject({ message: expect.stringContaining("high") })
      expect(
        yield* sessions.commandPrompt({ ...input, name: command, id: SessionMessage.ID.create() }).pipe(Effect.flip),
      ).toMatchObject({ message: expect.stringContaining("high") })
      const revision = (yield* queue.snapshot(scope)).revision
      expect(
        yield* queue
          .update(scope, { revision, mutation: { action: "convert", id: request.id, delivery: "steer" } })
          .pipe(Effect.flip),
      ).toMatchObject({ message: expect.stringContaining("high") })
      expect(calls).toEqual([])
      expect(yield* sessions.inbox(session.id)).toEqual([])
    }),
  )

  it.live("F036 checks variant-only queue admission against the command model before its agent or saved model", () =>
    Effect.gen(function* () {
      const { queue, scope } = yield* setup
      const submit = (command: string) =>
        queue.submit(
          scope,
          {
            id: command,
            selection: { variant: Model.VariantID.make("high") },
            payload: { kind: "command", agent: Agent.ID.make("build"), model: ref, command, arguments: "changes" },
          },
          { wake: false },
        )
      expect(yield* submit("limited").pipe(Effect.flip)).toMatchObject({
        code: "bad-request",
        message: "Invalid queued variant: high",
      })
      expect((yield* queue.snapshot(scope)).items).toEqual([])
      yield* submit("review")
      expect((yield* queue.snapshot(scope)).items).toMatchObject([{ id: "review" }])
    }),
  )

  it.live("queued commands use the captured parent before later preference edits, including Default", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      for (const command of ["plain", "review"]) {
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: command,
            selection: command === "review" ? { variant: null } : undefined,
            payload: { kind: "command", agent: Agent.ID.make("build"), model: ref, command, arguments: "changes" },
          },
          { wake: false },
        )
      }
      const saved = { ...ref, id: Model.ID.make("later"), variant: Model.VariantID.make("high") }
      yield* fixture.sessions.switchModel({ sessionID: fixture.session.id, model: saved })
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      expect(yield* Effect.forEach(yield* client.requests(), compileRequest)).toMatchObject([
        { body: { model: "captured", temperature: 0.1 } },
        { body: { model: "agent-model", temperature: 0.5 } },
      ])
      expect(yield* fixture.sessions.get(fixture.session.id)).toMatchObject({ agent: "build", model: saved })
    }),
  )

  it.live("command-defined agent/model precedence executes through native command preparation", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "agent-command",
          payload: {
            kind: "command",
            agent: Agent.ID.make("build"),
            model: ref,
            command: "review",
            arguments: "the queue",
          },
        },
        { wake: false },
      )
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "model-command",
          payload: {
            kind: "command",
            agent: Agent.ID.make("build"),
            model: ref,
            command: "override",
            arguments: "the model",
          },
        },
        { wake: false },
      )
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      expect(yield* Effect.forEach(yield* client.requests(), compileRequest)).toMatchObject([
        { body: { model: "agent-model", temperature: 0.9 } },
        { body: { model: "command-model", temperature: 0.5 } },
      ])
      expect(
        (yield* fixture.sessions.context(fixture.session.id))
          .filter((message) => message.type === "user")
          .map((message) => message.text),
      ).toEqual(["Review the queue", "Override the model"])
      expect(yield* fixture.sessions.get(fixture.session.id)).toMatchObject({ agent: "build", model: ref })
    }),
  )

  for (const sample of [
    { name: "empty", command: "override", selection: {}, expected: "command-model", temperature: 0.5 },
    {
      name: "same model",
      command: "override",
      selection: { model: { providerID, id: ref.id } },
      expected: ref.id,
      temperature: 0.1,
    },
    {
      name: "explicit Default",
      command: "review",
      selection: { variant: Model.VariantID.make("default") },
      expected: "agent-model",
      temperature: 0.5,
    },
    { name: "command variant", command: "review", selection: {}, expected: "agent-model", temperature: 0.9 },
    {
      name: "different explicit model",
      command: "review",
      selection: { model: { providerID, id: Model.ID.make("command-model") } },
      expected: "command-model",
      temperature: 0.5,
    },
  ])
    it.live(`PASS1 command selection ${sample.name} respects effective model identity`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const client = yield* TestLLM.Test
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "variant-identity",
            payload: {
              kind: "command",
              agent: Agent.ID.make("build"),
              model: { ...ref, variant: Model.VariantID.make("low") },
              command: sample.command,
              arguments: "captured",
              selection: sample.selection,
            },
          },
          { wake: false },
        )
        yield* fixture.queue.resume(fixture.scope)
        yield* fixture.sessions.wait(fixture.session.id)
        expect(yield* Effect.forEach(yield* client.requests(), compileRequest)).toMatchObject([
          { body: { model: sample.expected, temperature: sample.temperature } },
        ])
      }),
    )

  it.live("PASS1 explicit prompt Default defeats matching agent nondefault variant", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "default-prompt",
          payload: {
            kind: "prompt",
            agent: Agent.ID.make("reviewer"),
            model: { ...ref, id: Model.ID.make("agent-model"), variant: Model.VariantID.make("default") },
            text: "Default input",
          },
        },
        { wake: false },
      )
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      expect(yield* Effect.forEach(yield* client.requests(), compileRequest)).toMatchObject([
        { body: { model: "agent-model", temperature: 0.5 } },
      ])
    }),
  )

  it.live("PASS1 command references reach native preparation and provider without changing command agent", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const instances = yield* Instance.Service
      yield* Effect.gen(function* () {
        const skills = yield* Skill.Service
        yield* skills.transform((editor) =>
          editor.add(
            Skill.Info.make({
              id: Skill.ID.make("research"),
              name: Skill.Name.make("research"),
              path: AbsolutePath.make("/fixture/SKILL.md"),
              content: "Use selected research",
            }),
          ),
        )
      }).pipe(instances.provide(fixture.session))
      const payload = {
        kind: "command" as const,
        agent: Agent.ID.make("build"),
        model: ref,
        command: "review",
        arguments: "@worker $research",
        agents: [{ name: "worker", mention: { start: 0, end: 7, text: "@worker" } }],
        skills: [{ id: Skill.ID.make("research"), mention: { start: 8, end: 17, text: "$research" } }],
      }
      yield* fixture.queue.submit(
        fixture.scope,
        { id: "command-references", delivery: "steer", payload },
        { wake: false },
      )
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toMatchObject([
        {
          payload: {
            text: "Review @worker $research",
            agents: [{ name: "worker", mention: { start: 7, end: 14, text: "@worker" } }],
            skills: [{ id: "research", mention: { start: 15, end: 24, text: "$research" } }],
          },
        },
      ])
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      const client = yield* TestLLM.Test
      expect(JSON.stringify(yield* client.requests())).toContain("Use selected research")
      expect(
        (yield* fixture.sessions.messages({ sessionID: fixture.session.id })).find(
          (message) => message.type === "assistant",
        ),
      ).toMatchObject({ agent: "reviewer" })
    }),
  )

  it.live(
    "explicit legacy command model and default variant override configured defaults without switching its agent",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const client = yield* TestLLM.Test
        const payload = {
          kind: "command" as const,
          agent: Agent.ID.make("build"),
          model: ref,
          command: "override",
          arguments: "captured override",
          selection: { model: ref, variant: Model.VariantID.make("default") },
        }
        yield* fixture.queue.submit(fixture.scope, { id: "explicit-command", payload }, { wake: false })
        yield* fixture.queue.resume(fixture.scope)
        yield* fixture.sessions.wait(fixture.session.id)
        expect(yield* Effect.forEach(yield* client.requests(), compileRequest)).toMatchObject([
          { body: { model: ref.id, temperature: 0.5 } },
        ])
        const history = yield* fixture.sessions.messages({ sessionID: fixture.session.id })
        expect(history.find((message) => message.type === "assistant")).toMatchObject({
          agent: "reviewer",
          model: { ...ref, variant: "default" },
        })
      }),
  )

  it.live(
    "PASS2 converted command subtasks preserve structured references through durable preparation and child provider execution",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const instances = yield* Instance.Service
        yield* Effect.gen(function* () {
          const skills = yield* Skill.Service
          yield* skills.transform((editor) =>
            editor.add(
              Skill.Info.make({
                id: Skill.ID.make("research"),
                name: Skill.Name.make("research"),
                path: AbsolutePath.make("/fixture/CHILD-SKILL.md"),
                content: "Use selected child research",
              }),
            ),
          )
        }).pipe(instances.provide(fixture.session))
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "child-references",
            delivery: "steer",
            payload: {
              kind: "command",
              agent: Agent.ID.make("build"),
              model: ref,
              command: "task",
              arguments: "@worker $research",
              selection: { variant: Model.VariantID.make("default") },
              agents: [{ name: "worker", mention: { start: 0, end: 7, text: "@worker" } }],
              skills: [{ id: Skill.ID.make("research"), mention: { start: 8, end: 17, text: "$research" } }],
            },
          },
          { wake: false },
        )
        const database = yield* Database.Service
        const receipt = yield* SessionQueueStore.make(database.db).read(fixture.scope, "child-references")
        if (!receipt?.prepared) return yield* Effect.die("Missing prepared command subtask")
        const prepared = Schema.decodeUnknownSync(SessionQueuePrepared.Info)(
          JSON.parse(JSON.stringify(Schema.encodeSync(SessionQueuePrepared.Info)(receipt.prepared))),
        )
        yield* fixture.queue.update(
          fixture.scope,
          {
            revision: (yield* fixture.queue.snapshot(fixture.scope)).revision,
            mutation: { action: "convert", id: "child-references", delivery: "queue" },
          },
          { wake: false },
        )
        const client = yield* TestLLM.Test
        const gate = yield* client.gate()
        yield* fixture.queue.resume(fixture.scope)
        yield* gate.started
        const children = (yield* fixture.sessions.list({ parentID: fixture.session.id })).data
        const child = children[0]
        if (!child) return yield* Effect.die("Missing queued reference child")
        const requests = yield* Effect.forEach(yield* client.requests(), compileRequest)
        yield* gate.release
        yield* fixture.sessions.wait(child.id)
        yield* fixture.sessions.wait(fixture.session.id)
        expect(JSON.stringify(requests)).toContain("Use selected child research")
        expect(prepared.tasks).toMatchObject([
          {
            agents: [{ name: "worker", mention: { start: 5, end: 12, text: "@worker" } }],
            skills: [{ id: "research", mention: { start: 13, end: 22, text: "$research" } }],
          },
        ])
        const text = "You are a subagent spawned by another session.\nTask @worker $research"
        expect((yield* fixture.sessions.context(child.id)).find((message) => message.type === "user")).toMatchObject({
          text,
          agents: [
            {
              name: "worker",
              mention: { start: text.indexOf("@worker"), end: text.indexOf("@worker") + 7, text: "@worker" },
            },
          ],
          skills: [
            {
              id: "research",
              text: expect.stringContaining("Use selected child research"),
              mention: { start: text.indexOf("$research"), end: text.indexOf("$research") + 9, text: "$research" },
            },
          ],
        })
        expect(child).toMatchObject({ agent: "worker", model: { id: "child-model", variant: "default" } })
        expect(requests[0]).toMatchObject({ body: { model: "child-model", temperature: 0.5 } })
        expect(yield* fixture.sessions.get(fixture.session.id)).toMatchObject({ agent: "build", model: ref })
      }),
  )

  it.live("subtask commands run native child jobs with child selections without switching the parent", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      const gate = yield* client.gate()
      yield* fixture.queue.submit(fixture.scope, {
        id: "child",
        payload: { kind: "command", agent: Agent.ID.make("build"), model: ref, command: "task", arguments: "inspect" },
      })
      yield* gate.started
      const children = (yield* fixture.sessions.list({ parentID: fixture.session.id })).data
      expect(children).toHaveLength(1)
      const child = children[0]
      if (!child) return yield* Effect.die("Missing queued command child")
      expect(child).toMatchObject({ agent: "worker", model: { id: "child-model" } })
      expect(String((yield* client.requests())[0]?.model.id)).toBe("child-model")
      expect(yield* fixture.sessions.get(fixture.session.id)).toMatchObject({ agent: "build", model: ref })
      yield* gate.release
      yield* fixture.sessions.wait(child.id)
      yield* fixture.sessions.wait(fixture.session.id)
      expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({ blocked: false, items: [] })
    }),
  )

  it.live("finite flush coalesces and drains captured IDs ahead of later front inserts without changing flags", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      yield* fixture.queue.update(fixture.scope, { revision: 0, mutation: { action: "pause", paused: true } })
      for (const id of ["first", "second"])
        yield* fixture.queue.submit(
          fixture.scope,
          { id, payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: id } },
          { wake: false },
        )
      const gate = yield* client.gate()
      yield* Effect.all([fixture.queue.flush(fixture.scope), fixture.queue.flush(fixture.scope)], {
        concurrency: "unbounded",
      })
      yield* gate.started
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "front",
          front: true,
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "later front" },
        },
        { wake: false },
      )
      yield* fixture.queue.flush(fixture.scope)
      yield* gate.release
      yield* fixture.sessions.wait(fixture.session.id)
      expect(
        (yield* fixture.sessions.context(fixture.session.id))
          .filter((message) => message.type === "user")
          .map((message) => message.text),
      ).toEqual(["first", "second"])
      const snapshot = yield* fixture.queue.snapshot(fixture.scope)
      expect(snapshot.paused).toBe(true)
      expect(snapshot.blocked).toBe(false)
      expect(snapshot.items.map((item) => item.id)).toEqual(["front"])
      expect(yield* client.requests()).toHaveLength(2)
    }),
  )

  it.live("steering waits for the in-flight step and pause does not hold an attached file-only steer", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      const gate = yield* client.gate()
      yield* fixture.queue.submit(fixture.scope, {
        id: "running",
        payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "running" },
      })
      yield* gate.started
      const before = yield* fixture.queue.snapshot(fixture.scope)
      yield* fixture.queue.update(fixture.scope, {
        revision: before.revision,
        mutation: { action: "pause", paused: true },
      })
      yield* fixture.queue.submit(fixture.scope, {
        id: "steer",
        delivery: "steer",
        payload: {
          kind: "prompt",
          agent: Agent.ID.make("build"),
          model: ref,
          text: "",
          files: [{ uri: "data:text/plain;base64,c3RlZXI=", name: "steer.txt" }],
        },
      })
      expect(yield* client.requests()).toHaveLength(1)
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toHaveLength(1)
      yield* gate.release
      yield* fixture.sessions.wait(fixture.session.id)
      expect(yield* client.requests()).toHaveLength(2)
      expect(
        (yield* fixture.sessions.context(fixture.session.id)).filter((message) => message.type === "user"),
      ).toMatchObject([{ text: "running" }, { text: "", files: [{ name: "steer.txt" }] }])
      expect((yield* fixture.queue.snapshot(fixture.scope)).paused).toBe(true)
    }),
  )

  it.live("direct and paged reads decode stored user formats without rewriting rows", () =>
    Effect.gen(function* () {
      const { session } = yield* setup
      const store = yield* SessionStore.Service
      const database = yield* Database.Service
      const json = { type: "json_schema", schema: { type: "object" } }
      const formats = [undefined, { type: "text" }, json, { ...json, retryCount: 0 }]
      const rows = formats.map((format, index) => ({
        id: SessionMessage.ID.create(),
        session_id: session.id,
        type: "user" as const,
        seq: index + 1,
        data: { text: "historic", time: { created: 1 }, ...(format && { format }) },
      }))
      yield* database.db.insert(SessionMessageTable).values(rows)
      const direct = yield* Effect.forEach(rows, (row) =>
        store.message(row.id).pipe(Effect.map((entry) => entry?.message)),
      )
      const page = yield* store.messages({ sessionID: session.id, order: "asc", limit: rows.length })
      for (const messages of [direct, page]) {
        expect(messages[0]).not.toHaveProperty("format")
        expect(messages[1]).toHaveProperty("format", { type: "text" })
        expect(messages[2]).toHaveProperty("format", { ...json, retryCount: 2 })
        expect(messages[3]).toHaveProperty("format", { ...json, retryCount: 0 })
      }
      const stored = yield* database.db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, session.id))
        .orderBy(SessionMessageTable.seq)
      expect(stored.map((row) => row.data)).toEqual(rows.map((row) => row.data))
    }),
  )

  it.live("direct and paged reads reject malformed stored user formats", () =>
    Effect.gen(function* () {
      const { session } = yield* setup
      const store = yield* SessionStore.Service
      const database = yield* Database.Service
      const id = SessionMessage.ID.create()
      yield* database.db.insert(SessionMessageTable).values({
        id,
        session_id: session.id,
        type: "user",
        seq: 1,
        data: { text: "historic", time: { created: 1 }, format: { type: "json_schema" } },
      })
      const direct = yield* Effect.exit(store.message(id))
      const page = yield* Effect.exit(store.messages({ sessionID: session.id, limit: 1 }))
      expect([direct._tag, page._tag]).toEqual(["Failure", "Failure"])
    }),
  )

  it.effect("stored user formats preserve explicit retries and default only omitted JSON retries", () =>
    Effect.sync(() => {
      const decode = Schema.decodeUnknownSync(SessionStored.User)
      const row = { id: SessionMessage.ID.create(), type: "user", text: "historic", time: { created: 1 } }
      const format = { type: "json_schema", schema: { type: "object" } }
      expect(decode(row)).not.toHaveProperty("format")
      expect(decode({ ...row, format: { type: "text" } })).toHaveProperty("format", { type: "text" })
      expect(decode({ ...row, format })).toHaveProperty("format", { ...format, retryCount: 2 })
      expect(format).not.toHaveProperty("retryCount")
      expect(decode({ ...row, format: { ...format, retryCount: 0 } })).toHaveProperty("format.retryCount", 0)
      for (const invalid of [null, { type: "json_schema" }, { ...format, retryCount: -1 }])
        expect(() => decode({ ...row, format: invalid })).toThrow()
    }),
  )

  for (const reason of ["stop", "tool-calls"] as const)
    it.live(`structured ${reason} drains concurrent steer before backlog exactly once`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const client = yield* TestLLM.Test
        const gate = yield* client.gate()
        yield* client.push(
          TestLLM.complete(
            { reason },
            StreamEvent.toolCall({ id: "answer", name: "StructuredOutput", input: { ok: true } }),
          ),
          TestLLM.text("steered", "second"),
          TestLLM.text("queued", "third"),
        )
        const prompt = { kind: "prompt", agent: Agent.ID.make("build"), model: ref } as const
        yield* fixture.queue.submit(fixture.scope, {
          id: "first",
          payload: { ...prompt, text: "first", format: { type: "json_schema", schema: { type: "object" } } },
        })
        yield* gate.started
        yield* fixture.queue.submit(fixture.scope, { id: "later", payload: { ...prompt, text: "later" } })
        yield* fixture.queue.submit(fixture.scope, {
          id: "now",
          delivery: "steer",
          payload: { ...prompt, text: "now" },
        })
        expect(yield* client.requests()).toHaveLength(1)
        yield* gate.release
        yield* fixture.sessions.wait(fixture.session.id)
        const history = yield* fixture.sessions.context(fixture.session.id)
        expect(history.filter((message) => message.type === "user").map((message) => message.text)).toEqual([
          "first",
          "now",
          "later",
        ])
        expect(history.filter((message) => message.type === "assistant")).toMatchObject([
          {
            finish: reason,
            content: [
              { name: "StructuredOutput", state: { status: "completed", metadata: { structuredOutput: { ok: true } } } },
            ],
          },
          { finish: "stop" },
          { finish: "stop" },
        ])
        expect(yield* client.requests()).toHaveLength(3)
        expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({ blocked: false, items: [] })
      }),
    )

  it.live("successful structured terminal output still drains the next queued prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      yield* client.push(
        TestLLM.toolCall("structured", "StructuredOutput", { ok: true }),
        TestLLM.text("next complete", "next"),
      )
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "structured",
          payload: {
            kind: "prompt",
            agent: Agent.ID.make("build"),
            model: ref,
            text: "structured",
            format: {
              type: "json_schema",
              schema: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
                additionalProperties: false,
              },
            },
          },
        },
        { wake: false },
      )
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "after-structured",
          payload: { kind: "prompt", agent: Agent.ID.make("build"), model: ref, text: "after structured" },
        },
        { wake: false },
      )
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      expect(yield* client.requests()).toHaveLength(2)
      const history = yield* fixture.sessions.context(fixture.session.id)
      expect(history.filter((message) => message.type === "user").map((message) => message.text)).toEqual([
        "structured",
        "after structured",
      ])
      expect(
        history.flatMap((message) =>
          message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
        ),
      ).toMatchObject([
        { name: "StructuredOutput", state: { status: "completed", metadata: { structuredOutput: { ok: true } } } },
      ])
      expect((yield* fixture.queue.snapshot(fixture.scope)).blocked).toBe(false)
    }),
  )

  for (const invalid of ["missing", "invalid"] as const)
    it.live(`${invalid} structured output blocks backlog rather than reporting successful idle`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const client = yield* TestLLM.Test
        yield* client.push(
          invalid === "missing"
            ? TestLLM.text("not structured", "missing")
            : TestLLM.toolCall("invalid", "StructuredOutput", { ok: "wrong type" }),
        )
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "invalid-format",
            payload: {
              kind: "prompt",
              agent: Agent.ID.make("build"),
              model: ref,
              text: "format required",
              format: {
                type: "json_schema",
                retryCount: 0,
                schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
              },
            },
          },
          { wake: false },
        )
        yield* fixture.queue.submit(
          fixture.scope,
          {
            id: "parked",
            payload: { kind: "shell", agent: Agent.ID.make("build"), model: ref, command: "must not run" },
          },
          { wake: false },
        )
        yield* fixture.queue.resume(fixture.scope)
        yield* fixture.sessions.wait(fixture.session.id)
        expect(yield* client.requests()).toHaveLength(1)
        expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({
          blocked: true,
          items: [{ id: "parked", state: "pending" }],
        })
        expect((yield* ShellFixture).commands).toEqual([])
      }),
    )

  it.live(
    "shell receipt and native start precede external effects; interrupted dispatch is uncertain and never replayed",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const shells = yield* ShellFixture
        const entered = yield* Deferred.make<void>()
        shells.beforeSpawn = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
        yield* fixture.queue.submit(fixture.scope, {
          id: "shell",
          payload: { kind: "shell", agent: Agent.ID.make("build"), model: ref, command: "controlled shell" },
        })
        yield* Deferred.await(entered)
        expect(shells.commands).toEqual([])
        expect((yield* fixture.queue.snapshot(fixture.scope)).items).toMatchObject([
          { id: "shell", state: "delivered", effect: "unconfirmed" },
        ])
        expect(
          (yield* fixture.sessions.context(fixture.session.id)).filter((message) => message.type === "shell"),
        ).toMatchObject([{ command: "controlled shell", status: "running" }])
        expect(
          (yield* fixture.sessions.context(fixture.session.id)).find((message) => message.type === "shell")
            ?.experimental,
        ).toBeUndefined()
        yield* fixture.sessions.interrupt(fixture.session.id)
        yield* fixture.sessions.wait(fixture.session.id)
        expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({
          blocked: true,
          items: [{ id: "shell", state: "delivered", effect: "uncertain" }],
        })
        yield* fixture.queue.resume(fixture.scope)
        yield* fixture.sessions.wait(fixture.session.id)
        expect(shells.commands).toEqual([])
        expect((yield* fixture.queue.snapshot(fixture.scope)).items[0]?.effect).toBe("uncertain")
      }),
  )

  it.live("cancelling an admitted captured compaction settles its native checkpoint and fences its receipt", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "history to compact", resume: false })
      yield* fixture.sessions.resume(fixture.session.id)
      yield* client.push(TestLLM.text(compactionSummary, "queued-summary"))
      const gate = yield* client.gate()
      yield* fixture.queue.submit(fixture.scope, {
        id: "compact-cancelled",
        payload: { kind: "compact", agent: Agent.ID.make("build"), model: ref },
      })
      yield* gate.started
      yield* fixture.sessions.interrupt(fixture.session.id)
      yield* fixture.sessions.wait(fixture.session.id)
      expect(
        (yield* fixture.sessions.messages({ sessionID: fixture.session.id })).filter(
          (message) => message.type === "compaction",
        ),
      ).toMatchObject([{ reason: "manual", status: "failed", error: { type: "aborted" } }])
      expect(yield* fixture.queue.snapshot(fixture.scope)).toMatchObject({
        blocked: true,
        items: [{ id: "compact-cancelled", state: "delivered", effect: "uncertain" }],
      })
    }),
  )

  it.live("shell and compact operations execute their native services rather than conversation text", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const client = yield* TestLLM.Test
      const instances = yield* Instance.Service
      yield* Agent.Service.use((agents) =>
        agents.transform((editor) =>
          editor.update(Agent.ID.make("compaction"), (agent) => {
            agent.model = { ...ref, id: Model.ID.make("unrelated-compaction-default") }
          }),
        ),
      ).pipe(instances.provide(fixture.session))
      yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "history to compact", resume: false })
      yield* fixture.sessions.resume(fixture.session.id)
      yield* client.push(
        TestLLM.text("Shell notification acknowledged", "notification"),
        TestLLM.text(
          "## Objective\n- Preserve the history.\n\n## Requirements\n- Synthetic fixture only.\n\n## Decisions\n- Keep queue order.\n\n## Work State\n\n### Completed\n- First prompt.\n\n### Active\n- Queue operation.\n\n### Blocked\n- None.\n\n## Next Move\n- Continue.\n\n## Relevant Files\n- None.\n\n## Important Context\n- Disposable fixture.",
          "summary",
        ),
      )
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "shell-complete",
          payload: { kind: "shell", agent: Agent.ID.make("build"), model: ref, command: "synthetic success" },
        },
        { wake: false },
      )
      yield* fixture.queue.submit(
        fixture.scope,
        {
          id: "compact",
          payload: {
            kind: "compact",
            agent: Agent.ID.make("build"),
            model: { ...ref, id: Model.ID.make("captured-compaction") },
          },
        },
        { wake: false },
      )
      yield* fixture.queue.resume(fixture.scope)
      yield* fixture.sessions.wait(fixture.session.id)
      expect((yield* ShellFixture).commands).toEqual(["synthetic success"])
      const transcript = yield* fixture.sessions.messages({ sessionID: fixture.session.id })
      expect(transcript.filter((message) => message.type === "shell")).toMatchObject([
        { command: "synthetic success", status: "exited", exit: 0, experimental: { interpreter: "sh" } },
      ])
      expect(transcript.filter((message) => message.type === "compaction")).toMatchObject([
        { reason: "manual", status: "completed" },
      ])
      expect(yield* client.requests()).toHaveLength(3)
      expect(String((yield* client.requests())[2]?.model.id)).toBe("captured-compaction")
      expect((yield* fixture.queue.snapshot(fixture.scope)).items).toEqual([])
    }),
  )
})
