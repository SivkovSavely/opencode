import { expect } from "bun:test"
import { Deferred, Effect, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { OpenCode, Session } from "@opencode/client/effect"
import { Agent } from "@opencode/core/agent"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { LanguageModel } from "../../ai/src/effect"
import { OpenAIChat } from "../../ai/src/protocols/openai-chat"
import { compileRequest, TestAI, TestLLM } from "../../ai/src/testing"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { testEffect } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const saved = {
  providerID: Provider.ID.make("fixture"),
  id: Model.ID.make("saved"),
  variant: Model.VariantID.make("low"),
}
const models = Layer.succeed(SessionRunnerModel.Service, {
  select: ({ model = saved }) =>
    Effect.succeed({
      info: {
        ...Model.Info.default(model.providerID, model.id),
        variants: ["high", "low"].map((id) => ({ id: Model.VariantID.make(id) })),
      },
      variant: model.variant,
    }),
  resolve: ({ model = saved }) =>
    Effect.succeed(
      SessionRunnerModel.resolved(
        LanguageModel.make({
          provider: model.providerID,
          id: model.id,
          api: OpenAIChat.api.with({ baseURL: "https://fixture.invalid", metadataKey: "openai" }),
          options: { temperature: model.variant === "high" ? 0.9 : model.variant === "low" ? 0.1 : 0.5 },
        }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 1000 },
          variant: model.variant,
        },
      ),
    ),
})

testEffect(TestLLM.testLayer()).live(
  "F036: Promise and Effect share live selection through a tool but not after idle",
  () =>
    Effect.gen(function* () {
      const temporary = yield* tmpdirScoped()
      const llm = yield* TestLLM.Test
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const handler = yield* ServerFetch.make(
        {
          app: { version: "fixture" },
          database: { path: ":memory:" },
          config: { directory: temporary.path, project: false, claude: false },
          models: { fetch: false },
          fs: { filewatcher: false },
        },
        {
          overrides: [
            LayerNodePlatform.aiClient.replace(TestAI.layer(llm)),
            Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
            PluginSupervisor.node.replace(Layer.empty),
            Snapshot.node.replace(Snapshot.noopLayer),
            SessionRunnerModel.node.replace(models),
            Agent.node.replace(
              Agent.node.mapLayer((layer) =>
                Layer.effect(
                  Agent.Service,
                  Effect.gen(function* () {
                    const agents = yield* Agent.Service
                    yield* agents.transform((editor) => editor.update(Agent.ID.make("build"), () => {}))
                    return agents
                  }),
                ).pipe(Layer.provide(layer)),
              ),
            ),
            Tool.node.replace(
              Tool.node.mapLayer((layer) =>
                Layer.effect(
                  Tool.Service,
                  Effect.gen(function* () {
                    const tools = yield* Tool.Service
                    yield* tools.transform((editor) => {
                      editor.add({
                        name: "held",
                        description: "Wait for a steer",
                        options: { codemode: false, permission: "fixture-tool-permission" },
                        input: Schema.Struct({}),
                        execute: () =>
                          Effect.gen(function* () {
                            yield* Deferred.succeed(started, undefined)
                            yield* Deferred.await(release)
                            return { content: [{ type: "text" as const, text: "released" }] }
                          }),
                      })
                    })
                    return tools
                  }),
                ).pipe(Layer.provide(layer)),
              ),
            ),
          ],
        },
      )
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const baseUrl = "http://fixture.invalid"
      const transport = Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)),
        {
          preconnect: fetch.preconnect,
        },
      )
      const client = yield* Effect.promise(() => import("@opencode/client/promise"))
      const promise = client.OpenCode.make({ baseUrl, fetch: transport })
      const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))
      const api = yield* OpenCode.make({ baseUrl }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.transformResponse(http, Effect.provideService(FetchHttpClient.Fetch, transport)),
        ),
      )
      yield* llm.push(
        TestLLM.toolCall("held-call", "held", {}),
        TestLLM.text("continued", "one"),
        TestLLM.text("default", "two"),
        TestLLM.text("saved", "three"),
      )
      const session = yield* Effect.promise(() =>
        promise.session.create({
          location: { directory: temporary.path },
          title: "Selection",
          agent: "build",
          model: saved,
        }),
      )
      const sessionID = Session.ID.make(session.id)
      const live = { providerID: saved.providerID, id: Model.ID.make("live"), variant: Model.VariantID.make("high") }
      yield* Effect.promise(() => promise.session.prompt({ sessionID, text: "start", selection: { model: live } }))
      yield* Deferred.await(started).pipe(Effect.timeout("5 seconds"))
      const plain = yield* api.session.prompt({ sessionID, text: "plain" })
      yield* Deferred.succeed(release, undefined)
      yield* api.experimental.session.wait({ sessionID })
      yield* api.session.prompt({ sessionID, text: "default", selection: { variant: null } })
      yield* api.experimental.session.wait({ sessionID })
      yield* Effect.promise(() => promise.session.prompt({ sessionID, text: "after idle" }))
      yield* api.experimental.session.wait({ sessionID })

      const requests = yield* llm.requests()
      const compiled = yield* Effect.forEach(requests, (request) => compileRequest(request))
      expect(compiled.map((request) => ({ model: request.body.model, temperature: request.body.temperature }))).toEqual(
        [
          { model: "live", temperature: 0.9 },
          { model: "live", temperature: 0.9 },
          { model: "saved", temperature: 0.5 },
          { model: "saved", temperature: 0.1 },
        ],
      )
      expect(plain.payload.selection?.model).toEqual(live)
      expect(compiled[1].body.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: "tool", tool_call_id: "held-call", content: "released" }),
          expect.objectContaining({ role: "user", content: "plain" }),
        ]),
      )
      expect((yield* api.session.get({ sessionID })).model).toEqual(saved)
    }),
)
