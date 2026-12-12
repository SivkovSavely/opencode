import { describe, expect } from "bun:test"
import path from "path"
import { Context, Deferred, Effect, Fiber, Layer, Queue, Schema } from "effect"
import { Instance } from "@opencode/core/instance/service"
import { Tool } from "@opencode/core/tool"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LanguageModel } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { Database } from "@opencode/core/database/database"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Review complete", "review") })
class CommandPreparation extends Context.Service<CommandPreparation, { events: Queue.Queue<Session.ID> }>()(
  "test/CommandPreparation",
) {}
const preparationLayer = Layer.effect(
  CommandPreparation,
  Queue.unbounded<Session.ID>().pipe(Effect.map((events) => ({ events }))),
)
const preparationNode = makeGlobalNode({ service: CommandPreparation, layer: preparationLayer, deps: [] })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(
      LayerNode.group([
        Session.node,
        Instance.node,
        LocationServiceMap.node,
        SessionExecution.node,
        Database.node,
        preparationNode,
      ]),
      [
        SessionExecution.node.replace(
          SessionExecution.node.mapLayer((layer) =>
            Layer.effect(
              SessionExecution.Service,
              Effect.gen(function* () {
                const execution = yield* SessionExecution.Service
                const observed = yield* CommandPreparation
                return SessionExecution.Service.of({
                  ...execution,
                  awaitPrepared: (id) =>
                    Queue.offer(observed.events, id).pipe(Effect.andThen(execution.awaitPrepared(id))),
                })
              }),
            ).pipe(Layer.provide(layer), Layer.provide(preparationLayer)),
          ),
        ),
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        Model.node.replace(
          Model.node.mapLayer((layer) =>
            Layer.effect(
              Model.Service,
              Effect.gen(function* () {
                const models = yield* Model.Service
                return Model.Service.of({
                  ...models,
                  available: () =>
                    Effect.succeed(
                      ["parent", "override", "child"].map((id) => ({
                        ...Model.Info.default(Provider.ID.make("test"), Model.ID.make(id)),
                        variants: [{ id: Model.VariantID.make("high") }, { id: Model.VariantID.make("low") }],
                      })),
                    ),
                })
              }),
            ).pipe(Layer.provide(layer)),
          ),
        ),
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        LayerNodePlatform.aiClient.replace(llmLayer),
        SessionRunnerModel.node.replace(
          SessionRunnerModel.node.mapLayer((layer) =>
            Layer.effect(
              SessionRunnerModel.Service,
              Effect.gen(function* () {
                const runner = yield* SessionRunnerModel.Service
                return SessionRunnerModel.Service.of({
                  select: runner.select,
                  resolve: (session) =>
                    Effect.succeed(
                      SessionRunnerModel.resolved(
                        LanguageModel.make({
                          id: session.model?.id ?? "parent",
                          provider: "test",
                          api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                        }),
                        {
                          capabilities: { tools: true, input: ["text"], output: ["text"] },
                          cost: [],
                          limit: { context: 200_000, output: 32_000 },
                        },
                      ),
                    ),
                })
              }),
            ).pipe(Layer.provide(layer)),
          ),
        ),
      ],
    ),
  ),
)

const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })

describe("command subagents", () => {
  for (const sample of [
    { name: "configured", model: "test/override", expected: "override" },
    { name: "unconfigured", expected: "child" },
    { name: "explicit", model: "test/override", selection: { model: parentModel }, expected: "parent" },
  ]) {
    it.live(`runs the ${sample.name} non-child command on the first step after a held tool`, () =>
      Effect.gen(function* () {
        const session = yield* project({ model: sample.model }, "json", "ready")
        const sessionID = session.id
        const sessions = yield* Session.Service
        const instances = yield* Instance.Service
        const llm = yield* TestLLM.Test
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* Tool.Service.use((tools) =>
          tools.transform((editor) => {
            editor.add({
              name: "held",
              description: "held",
              options: { codemode: false, permission: "fixture-tool-permission" },
              input: Schema.Struct({}),
              execute: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined)
                  yield* Deferred.await(release)
                  return { content: [{ type: "text" as const, text: "result" }] }
                }),
            })
          }),
        ).pipe(instances.provide(session))
        yield* llm.push(TestLLM.toolCall("held-call", "held", {}))
        yield* sessions.prompt({ sessionID, text: "start", selection: { model: Model.Ref.parse("test/child") } })
        yield* Deferred.await(started)
        yield* sessions.command({ sessionID, command: "review", text: "", selection: sample.selection })
        yield* Deferred.succeed(release, undefined)
        yield* sessions.wait(sessionID)
        expect((yield* llm.requests()).map((request) => request.model.id)).toEqual(["child", sample.expected])
      }),
    )
  }
  it.live("uses explicit model and Default only on the child and expands once", () =>
    Effect.gen(function* () {
      const parent = yield* project(
        { agent: "reviewer", model: "test/override#high" },
        "json",
        "!`printf x >> marker; printf ready`",
      )
      const sessions = yield* Session.Service
      yield* sessions.command({
        sessionID: parent.id,
        command: "review",
        text: "",
        selection: { model: Model.Ref.parse("test/child#high"), variant: null },
      })
      const children = (yield* sessions.list({ parentID: parent.id })).data
      expect(children.map((child) => child.model)).toEqual([Model.Ref.parse("test/child#default")])
      expect((yield* sessions.get(parent.id)).model).toEqual(parent.model)
      expect(yield* Effect.promise(() => Bun.file(path.join(parent.location.directory, "marker")).text())).toBe("x")
    }),
  )

  it.live("applies named effort to the non-child command model without saving it", () =>
    Effect.gen(function* () {
      const parent = yield* project(
        { agent: "reviewer", subagent: false, model: "test/override#high" },
        "json",
        "ready",
      )
      const sessions = yield* Session.Service
      yield* sessions.command({
        sessionID: parent.id,
        command: "review",
        text: "",
        selection: { variant: Model.VariantID.make("low") },
      })
      yield* sessions.wait(parent.id)
      expect((yield* sessions.context(parent.id)).find((item) => item.type === "user")?.selection?.model).toEqual(
        Model.Ref.parse("test/override#low"),
      )
      expect((yield* sessions.get(parent.id)).model).toEqual(parent.model)
    }),
  )

  it.live("rejects invalid command selection before template, switches or child creation", () =>
    Effect.gen(function* () {
      const parent = yield* project({ agent: "reviewer" }, "json", "!`printf x >> marker`")
      const sessions = yield* Session.Service
      for (const selection of [
        { model: Model.Ref.parse("test/missing") },
        { variant: Model.VariantID.make("missing") },
      ]) {
        const error = yield* sessions
          .command({ sessionID: parent.id, command: "review", text: "", selection })
          .pipe(Effect.flip)
        expect(error.message).toContain("missing")
      }
      expect(yield* Effect.promise(() => Bun.file(path.join(parent.location.directory, "marker")).exists())).toBe(false)
      expect((yield* sessions.list({ parentID: parent.id })).data).toEqual([])
      expect(yield* sessions.context(parent.id)).toEqual([])
    }),
  )
  it.live("rejects an unavailable command model before template expansion", () =>
    Effect.gen(function* () {
      const parent = yield* project({ model: "test/missing" }, "json", "!`printf x >> marker`")
      const sessions = yield* Session.Service
      yield* sessions.command({ sessionID: parent.id, command: "review", text: "" }).pipe(Effect.flip)
      expect(yield* Effect.promise(() => Bun.file(path.join(parent.location.directory, "marker")).exists())).toBe(false)
      expect((yield* sessions.get(parent.id)).model).toEqual(parent.model)
    }),
  )
  it.live("PASS1 direct command waits for parent recovery before template or child effects", () =>
    Effect.gen(function* () {
      const parent = yield* project(
        { subagent: true, agent: "reviewer" },
        "json",
        "!`printf ready > command-effect; printf ready`",
      )
      const execution = yield* SessionExecution.Service
      const owner = yield* SessionExecutionStore.make((yield* Database.Service).db)
      const permit = yield* owner.begin(parent.id)
      if (!permit) return yield* Effect.die("Missing parent owner")
      yield* owner.settle(permit, "parked")
      yield* execution.prepareRecovery
      const sessions = yield* Session.Service
      const llm = yield* TestLLM.Test
      const launched = yield* sessions
        .command({ sessionID: parent.id, command: "review", text: "changes" })
        .pipe(Effect.forkScoped({ startImmediately: true }))
      expect(yield* Queue.take((yield* CommandPreparation).events)).toBe(parent.id)
      expect((yield* sessions.list({ parentID: parent.id })).data).toEqual([])
      expect(yield* sessions.context(parent.id)).toEqual([])
      expect(yield* llm.requests()).toHaveLength(0)
      expect(
        yield* Effect.promise(() => Bun.file(path.join(parent.location.directory, "command-effect")).exists()),
      ).toBe(false)
      yield* execution.deferRecovery()
      yield* Fiber.join(launched)
      expect(yield* Effect.promise(() => Bun.file(path.join(parent.location.directory, "command-effect")).text())).toBe(
        "ready",
      )
      expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(1)
    }),
  )
  for (const fixture of [
    {
      name: "native JSON",
      format: "json",
      command: { subagent: true, agent: "build", model: "test/override" },
      agent: "build",
      model: "override",
    },
    {
      name: "legacy Markdown",
      format: "markdown",
      command: { subtask: true, agent: "build" },
      agent: "build",
      model: "parent",
    },
    {
      name: "subagent mode by default",
      format: "json",
      command: { agent: "reviewer" },
      agent: "reviewer",
      model: "child",
    },
  ] as const) {
    it.live(`runs ${fixture.name} in the background without switching the parent`, () =>
      Effect.gen(function* () {
        const parent = yield* project(fixture.command, fixture.format)
        const sessions = yield* Session.Service
        const llm = yield* TestLLM.Test
        const gate = yield* llm.gate()

        // This must return while the child's model is still blocked.
        yield* sessions.command({ sessionID: parent.id, command: "review", text: "changes" })
        yield* gate.started
        const children = (yield* sessions.list({ parentID: parent.id })).data
        expect(children).toHaveLength(1)
        const child = children[0]
        if (!child) return yield* Effect.die("Expected a child session")
        expect(child).toMatchObject({ agent: fixture.agent, model: { id: fixture.model }, title: "Review code" })
        expect(yield* sessions.get(parent.id)).toMatchObject({ agent: "build", model: parentModel })
        expect(yield* sessions.context(parent.id)).toMatchObject([
          { type: "synthetic", text: "Started subagent: Review code" },
        ])
        expect(yield* llm.requests()).toHaveLength(1)
        expect((yield* sessions.context(child.id)).filter((message) => message.type === "user")).toMatchObject([
          { text: "You are a subagent spawned by another session.\nReview changes: ready" },
        ])
        yield* gate.release
        yield* llm.wait(2)
        yield* sessions.wait(parent.id)
        const notices = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
        expect(notices.filter((message) => message.metadata?.source === "subagent")).toMatchObject([
          { metadata: { source: "subagent", childID: child.id, state: "completed" } },
        ])
        expect(notices.at(-1)?.text).toContain("Review complete")
      }),
    )
  }

  it.live("subagent: false overrides subagent mode and the legacy alias", () =>
    Effect.gen(function* () {
      const parent = yield* project({ subagent: false, subtask: true, agent: "reviewer" }, "json")
      const sessions = yield* Session.Service
      yield* sessions.command({ sessionID: parent.id, command: "review", text: "changes" })
      yield* sessions.wait(parent.id)
      expect((yield* sessions.list({ parentID: parent.id })).data).toEqual([])
      expect(yield* sessions.get(parent.id)).toMatchObject({
        agent: "reviewer",
        model: { id: "child" },
      })
      expect((yield* sessions.context(parent.id)).filter((message) => message.type === "user")).toMatchObject([
        { text: "Review changes: ready" },
      ])
    }),
  )
})

function project(
  command: { agent?: string; model?: string; subagent?: boolean; subtask?: boolean },
  format: "json" | "markdown",
  template = "Review $ARGUMENTS: !`printf ready`",
) {
  return Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const definition = { description: "Review code", template, ...command }
    yield* Effect.promise(() =>
      Bun.write(
        path.join(tmp.path, "opencode.json"),
        JSON.stringify({
          agents: { reviewer: { mode: "subagent", model: "test/child" } },
          ...(format === "markdown" ? {} : { commands: { review: definition } }),
        }),
      ),
    )
    if (format === "markdown")
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tmp.path, ".opencode/commands/review.md"),
          [
            "---",
            "description: Review code",
            ...Object.entries(command).map(([key, value]) => `${key}: ${value}`),
            "---",
            definition.template,
          ].join("\n"),
        ),
      )
    const sessions = yield* Session.Service
    return yield* sessions.create({
      location: { directory: AbsolutePath.make(tmp.path) },
      title: "Parent session",
      agent: Agent.ID.make("build"),
      model: parentModel,
    })
  })
}
