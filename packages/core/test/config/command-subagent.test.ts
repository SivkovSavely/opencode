import { describe, expect } from "bun:test"
import path from "path"
import { Context, Effect, Fiber, Layer, Queue } from "effect"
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
      LayerNode.group([Session.node, LocationServiceMap.node, SessionExecution.node, Database.node, preparationNode]),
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
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        LayerNodePlatform.aiClient.replace(llmLayer),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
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
          }),
        ),
      ],
    ),
  ),
)

const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })

describe("command subagents", () => {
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
