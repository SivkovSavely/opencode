import { describe, expect } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Scheduler, Schema, Scope, Stream } from "effect"
import { AIError, InvalidRequestError, LanguageModel, LLMClient, LLMEvent } from "@opencode/ai/effect"
import { eq } from "drizzle-orm"
import { OpenAIChat } from "@opencode/ai/protocols"
import { TestLLM } from "@opencode/ai/testing"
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
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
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
import { SessionExecutionTable } from "@opencode/core/session/execution/sql"
import { SessionChild } from "@opencode/core/session/child"
import { SessionInboxTable, SessionTable } from "@opencode/core/session/sql"
import { createLLMEventPublisher } from "@opencode/core/session/runner/publish-llm-event"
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
import { Tool } from "@opencode/core/tool"
import { tmpdir, tmpdirScoped } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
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
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Model.node,
    Permission.node,
    Session.node,
    Job.node,
    SubagentJob.node,
    Tool.node,
    PluginHooks.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  SessionStore.node,
  SessionInbox.node,
  Bus.node,
  Job.node,
  SubagentJob.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  SessionStore.node,
])
const replacements = [
  SessionExecution.node.replace(executionNode),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
] satisfies LayerNode.Replacements
const productionIt = testEffect(AppNodeBuilder.build(nodes, replacements))
const it = testEffect(
  AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(subagentPluginSupervisor)]),
)
class CompletionRequests extends Context.Service<
  CompletionRequests,
  {
    items: Array<Parameters<TestLLM.Responder>[0]>
    barrier?: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> }
    settlement?: { parent: Session.ID; entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> }
    preparation?: { sessionID: Session.ID; reached: Queue.Queue<void> }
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
    Effect.flatMap(CompletionRequests, (requests) => TestLLM.Test.pipe(Effect.provide(completionLLMLayer(requests)))),
  ),
  deps: [requestNode],
})
const completionClient = makeGlobalNode({
  service: LLMClient.Service,
  layer: Layer.effect(
    LLMClient.Service,
    Effect.gen(function* () {
      return yield* TestLLM.Test
    }),
  ),
  deps: [completionLLM],
})
const completionLayer = (filename?: string, scheduler?: Scheduler.Scheduler) =>
  AppNodeBuilder.build(LayerNode.group([nodes, SessionRestart.node, KV.node, requestNode, completionLLM]), [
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
                bus.publish(definition, data, options).pipe(
                  Effect.tap(() => {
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
    LayerNodePlatform.llmClient.replace(completionClient),
    SessionRunnerModel.node.replace(
      Layer.succeed(SessionRunnerModel.Service, {
        select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
        resolve: () =>
          Effect.succeed(
            SessionRunnerModel.resolved(
              LanguageModel.make({ id: "child", provider: "test", route: OpenAIChat.route }),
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

const withSubagent = (location: Location.Ref) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
    yield* Provider.Service.use((providers) =>
      providers.transform((editor) => {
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
      const publisher = createLLMEventPublisher(bus, {
        sessionID: parent.id,
        assistantMessageID: messageID,
        agent: parent.agent ?? toolIdentity.agent,
        model: parent.model ?? parentModel,
        providerMetadataKey: "fake",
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

function executePreparedBackground(registry: Tool.Interface, input: Parameters<Tool.Snapshot["execute"]>[0]) {
  return Effect.gen(function* () {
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
      input: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(input.call.input),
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
      const bus = yield* Bus.Service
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
      const publisher = createLLMEventPublisher(bus, {
        sessionID: child.id,
        assistantMessageID: SessionMessage.ID.create(),
        agent: Agent.ID.make("reviewer"),
        model: childModel,
        providerMetadataKey: "fake",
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
            input: { agent: "reviewer", description: "background review", prompt: "review" },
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
              input: { agent: "reviewer", description: "background review", prompt: "review" },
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

  it.live("allows nested subagents up to the configured depth", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify({ experimental: { subagent_depth: 2 } })),
          )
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
              input: { agent: "reviewer", description: "nested", prompt: "should run" },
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
              input: { agent: "reviewer", description: "review", prompt: "review this", model: "", sessionID: "" },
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

          const fallback = yield* executeTool(registry, {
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
              input: { agent: "reviewer", description: "review", prompt: "review this" },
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
            executeTool(registry, {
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
          // Switching to an agent without a configured model keeps the child's current model.
          expect(yield* call(switched.id, "call-modelless-switch", "fallback")).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: switched.id, status: "running" },
          })
          expect(yield* sessions.get(switched.id)).toMatchObject({
            agent: "fallback",
            model: childModel,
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
                input: { agent: "reviewer", description: "review", prompt: "review this", ...input },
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
            variant: Model.VariantID.make("default"),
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
          LLMEvent.textStart({ id: "failed" }),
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
