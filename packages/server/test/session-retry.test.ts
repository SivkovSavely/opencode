import { expect, test } from "bun:test"
import { Effect, Layer, Queue, Stream } from "effect"
import { TestAI, TestLLM } from "../../ai/src/testing"
import { LanguageModel } from "../../ai/src/effect"
import { OpenAIChat } from "../../ai/src/protocols/openai-chat"
import { RequestExecutor } from "../../ai/src/internal"
import { Bus } from "@opencode/core/bus"
import { Agent } from "@opencode/core/agent"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Snapshot } from "@opencode/core/snapshot"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Database } from "@opencode/core/database/database"
import { SessionTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { AbsolutePath } from "@opencode/schema/schema"
import { OpenCode } from "@opencode/client/promise"
import { Global } from "@opencode/util/global"
import { Node } from "@opencode/util/effect/app-node"
import { tmpdir, tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { testEffect } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

test("manual retry requires authentication and never starts an idle session", async () => {
  await using temporary = await tmpdir("f012-http-")
  const filename = `${temporary.path}/retry.db`
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db.insert(ProjectTable).values({
          id: Project.ID.global,
          worktree: AbsolutePath.make(temporary.path),
          sandboxes: [],
        })
        yield* db.insert(SessionTable).values({
          id: Session.ID.make("ses_retry_http"),
          project_id: Project.ID.global,
          directory: temporary.path,
          slug: "retry",
          version: "fixture",
        })
      }).pipe(
        Effect.provide(Database.layer({ path: filename })),
        Effect.provideService(Global.Service, Global.make({ data: temporary.path })),
      ),
    ),
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handler = yield* ServerFetch.make({
          app: { version: "fixture" },
          database: { path: filename },
          config: { directory: temporary.path, project: false },
          models: { fetch: false },
          fs: { filewatcher: false },
          password: "synthetic-f012",
        })
        const request = (id: string, auth = true, payload = { attempt: 3, at: 123456789.5 }) =>
          Effect.promise(() =>
            handler(
              new Request(`http://fixture/api/experimental/session/${id}/retry`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  ...(auth ? { authorization: `Basic ${btoa("opencode:synthetic-f012")}` } : {}),
                },
                body: JSON.stringify(payload),
              }),
            ),
          )
        expect((yield* request("ses_retry_http", false)).status).toBe(401)
        const response = yield* request("ses_retry_http")
        expect(response.status).toBe(200)
        expect(yield* Effect.promise(() => response.json())).toEqual({ accepted: false })
        expect((yield* request("ses_missing_retry")).status).toBe(404)
        const unusual = yield* request("ses_retry_http", true, { attempt: -0.5, at: Number.MAX_VALUE })
        expect(unusual.status).toBe(200)
        expect(yield* Effect.promise(() => unusual.json())).toEqual({ accepted: false })
        const directory = `${temporary.path}/space # & encoded`
        const api = OpenCode.make({
          baseUrl: "http://fixture/reverse-proxy",
          headers: { authorization: `Basic ${btoa("opencode:synthetic-f012")}` },
          fetch: Object.assign(
            (input: RequestInfo | URL, init?: RequestInit) => {
              const request = new Request(input, init)
              const url = new URL(request.url)
              expect(url.origin).toBe("http://fixture")
              expect(url.pathname).toBe("/reverse-proxy/api/experimental/session/ses_retry_http/retry")
              expect(url.searchParams.get("location[directory]")).toBe(directory)
              url.pathname = url.pathname.slice("/reverse-proxy".length)
              return handler(new Request(url, request))
            },
            { preconnect: fetch.preconnect },
          ),
        })
        expect(
          yield* Effect.promise(() =>
            api.experimental.session.retry({
              sessionID: "ses_retry_http",
              location: { directory },
              attempt: 3,
              at: 123456789.5,
            }),
          ),
        ).toEqual({ accepted: false })
      }),
    ),
  )
})

const llm = TestLLM.testLayer()
testEffect(llm).effect("manual retry advances the native provider through authenticated generated HTTP clients", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const client = yield* TestLLM.Test
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({
        provider: "manual-http-fixture",
        id: "fixture",
        api: OpenAIChat.api.with({ baseURL: "https://fixture.invalid", metadataKey: "openai" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 1000 },
      },
    )
    const scheduled = yield* Queue.unbounded<{ sessionID: string; attempt: number; at: number }>()
    const observedBus = Node.makeGlobalNode({
      service: Bus.Service,
      deps: [Bus.configured({ persist: true })],
      layer: Layer.effect(
        Bus.Service,
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          yield* bus.subscribe(SessionEvent.RetryScheduled).pipe(
            Stream.runForEach((event) => Queue.offer(scheduled, event.data)),
            Effect.forkScoped({ startImmediately: true }),
          )
          return bus
        }),
      ),
    })
    const handler = yield* ServerFetch.make(
      {
        app: { version: "fixture" },
        database: { path: ":memory:" },
        config: { directory: temporary.path, project: false, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
        password: "synthetic-provider-retry",
      },
      {
        overrides: [
          Bus.node.replace(observedBus),
          LayerNodePlatform.aiClient.replace(TestAI.layer(client)),
          Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
          PluginSupervisor.node.replace(Layer.empty),
          Snapshot.node.replace(Snapshot.noopLayer),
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
          SessionRunnerModel.node.replace(
            Layer.succeed(SessionRunnerModel.Service, {
              select: () =>
                Effect.succeed({ info: Model.Info.default(model.ref.providerID, model.ref.id), variant: undefined }),
              resolve: () => Effect.succeed(model),
            }),
          ),
        ],
      },
    )
    const api = OpenCode.make({
      baseUrl: "http://fixture",
      headers: { authorization: `Basic ${btoa("opencode:synthetic-provider-retry")}` },
      fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    const quota = Stream.fail(
      RequestExecutor.httpFailure({
        message: "Quota exhausted",
        url: "https://provider.fixture/chat",
        status: 429,
        responseHeaders: { "retry-after": "604800" },
      }),
    )
    yield* client.push(quota, quota, TestLLM.text("Continued through HTTP", "http-answer"))
    const session = yield* Effect.promise(() =>
      api.session.create({ location: { directory: temporary.path }, title: "Manual HTTP retry", agent: "build" }),
    )
    yield* Effect.promise(() => api.session.prompt({ sessionID: session.id, text: "One original prompt" }))
    const first = yield* Queue.take(scheduled)
    expect(first).toMatchObject({ sessionID: session.id, attempt: 2 })
    expect(yield* Effect.promise(() => api.experimental.session.retry({ ...first, at: first.at + 1 }))).toEqual({
      accepted: false,
    })
    expect(yield* Effect.promise(() => api.experimental.session.retry(first))).toEqual({ accepted: true })
    const second = yield* Queue.take(scheduled)
    expect(second).toMatchObject({ sessionID: session.id, attempt: 3 })
    expect(yield* Effect.promise(() => api.experimental.session.retry(first))).toEqual({ accepted: false })
    expect(yield* Effect.promise(() => api.experimental.session.retry(second))).toEqual({ accepted: true })
    yield* Effect.promise(() => api.experimental.session.wait({ sessionID: session.id }))
    expect(yield* client.requests()).toHaveLength(3)
    const messages = yield* Effect.promise(() => api.message.list({ sessionID: session.id }))
    expect(messages.data.filter((message) => message.type === "user")).toMatchObject([{ text: "One original prompt" }])
    expect(messages.data.flatMap((message) => (message.type === "assistant" ? message.content : []))).toMatchObject([
      { type: "text", text: "Continued through HTTP" },
    ])
    expect(yield* Effect.promise(() => api.experimental.session.retry(second))).toEqual({ accepted: false })
  }),
)
