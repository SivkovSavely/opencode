import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { TestLLM, compileRequest } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance/service"
import { Model } from "@opencode/core/model"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Snapshot } from "@opencode/core/snapshot"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { withEnv } from "./fixture/env"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"

const llm = TestLLM.testLayer({ fallback: TestLLM.text("complete", "answer") })
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Session.node, Instance.node]), [
    offlineModels,
    TestDatabase.replacement,
    LayerNodePlatform.aiClient.replace(llm),
    Watcher.node.replace(Watcher.configured({ enabled: false })),
    PluginSupervisor.node.replace(Layer.empty),
    Snapshot.node.replace(Snapshot.noopLayer),
  ]).pipe(Layer.provideMerge(llm)),
)
const model = { providerID: Provider.ID.make("fixture"), id: Model.ID.make("nested/chat") }
const high = Model.VariantID.make("high")
const setup = Effect.gen(function* () {
  const directory = yield* tmpdirScoped()
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  const client = yield* TestLLM.Test
  const create = (agent: string, saved?: Model.Ref) =>
    sessions.create({
      location: { directory: AbsolutePath.make(directory.path) },
      title: "Launch",
      agent: Agent.ID.make(agent),
      model: saved,
    })
  const session = yield* create("build")
  yield* Effect.gen(function* () {
    const agents = yield* Agent.Service
    const providers = yield* Provider.Service
    yield* providers.transform((editor) => {
      editor.update(model.providerID, (provider) => {
        provider.package = "@opencode/ai/providers/openai"
      })
      editor.models.update(model.providerID, model.id, (info) => {
        info.settings = { reasoningEffort: "low" }
        info.variants = [{ id: high, settings: { reasoningEffort: "high" } }]
      })
    })
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.model = { ...model, variant: high }
      })
      editor.update(Agent.ID.make("missing"), (agent) => {
        agent.model = { ...model, providerID: Provider.ID.make("absent") }
      })
      editor.update(Agent.ID.make("invalid"), (agent) => {
        agent.model = { ...model, variant: Model.VariantID.make("unsupported") }
      })
    })
    expect((yield* agents.list()).map((agent) => agent.id)).toContain("missing")
  }).pipe(instances.provide(session))
  return { sessions, client, create, sessionID: session.id }
})

for (const [agent, reason] of [
  ["missing", "absent/nested/chat"],
  ["invalid", "unsupported"],
] as const)
  it.live(`F045 refuses ${agent} agent selection before admission or provider work`, () =>
    Effect.gen(function* () {
      const { sessions, create, client } = yield* setup
      const sessionID = (yield* create(agent)).id
      const failure = yield* sessions.prompt({ sessionID, text: "reject" }).pipe(Effect.flip)
      expect(failure.message).toContain(reason)
      expect(yield* sessions.inbox(sessionID)).toEqual([])
      expect(yield* sessions.context(sessionID)).toEqual([])
      expect(yield* client.requests()).toEqual([])
    }),
  )

it.live("F045 launches the matching agent variant unless overridden by Default or a separate variant", () =>
  Effect.gen(function* () {
    const { sessions, create, client, sessionID } = yield* setup
    yield* sessions.prompt({ sessionID, text: "agent" })
    yield* sessions.wait(sessionID)
    for (const variant of [null, Model.VariantID.make("default")]) {
      yield* sessions.prompt({ sessionID, text: "default", selection: { variant } })
      yield* sessions.wait(sessionID)
    }
    yield* sessions.prompt({ sessionID, text: "matching", selection: { model } })
    yield* sessions.wait(sessionID)
    const saved = yield* create("build", model)
    expect((yield* sessions.get(saved.id)).model?.variant).toBe("default")
    yield* sessions.prompt({ sessionID: saved.id, text: "saved default" })
    yield* sessions.wait(saved.id)
    const invalid = yield* create("invalid")
    yield* sessions.prompt({ sessionID: invalid.id, text: "override", selection: { variant: high } })
    yield* sessions.wait(invalid.id)
    const sent = yield* client.requests()
    const requests = yield* withEnv({ OPENAI_API_KEY: "fixture" }, () => Effect.forEach(sent, compileRequest))
    expect(requests.map((request) => request.body)).toMatchObject([
      { reasoning: { effort: "high" } },
      { reasoning: { effort: "low" } },
      { reasoning: { effort: "low" } },
      { reasoning: { effort: "high" } },
      { reasoning: { effort: "low" } },
      { reasoning: { effort: "high" } },
    ])
  }),
)
