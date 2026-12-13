import { expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { CurrentDispatch, type DispatchSelection } from "@opencode/ai/internal"
import { Database } from "@opencode/core/database/database"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionHandoff } from "@opencode/core/session/handoff"
import { Tool } from "@opencode/core/tool"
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
const nodes = LayerNode.group([Session.node, Instance.node, Database.node])
const replacements = [
  offlineModels,
  TestDatabase.replacement,
  Watcher.node.replace(Watcher.configured({ enabled: false })),
  PluginSupervisor.node.replace(Layer.empty),
  Snapshot.node.replace(Snapshot.noopLayer),
]
const http = testEffect(AppNodeBuilder.build(nodes, replacements))
const it = testEffect(
  AppNodeBuilder.build(nodes, [...replacements, LayerNodePlatform.aiClient.replace(llm)]).pipe(Layer.provideMerge(llm)),
)
const model = { providerID: Provider.ID.make("fixture"), id: Model.ID.make("nested/chat") }
const high = Model.VariantID.make("high")
const fixture = Effect.fnUntraced(function* (baseURL?: string) {
  const directory = yield* tmpdirScoped()
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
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
        if (baseURL) {
          info.settings = { ...info.settings, baseURL, apiKey: "fixture" }
          info.modelID = Model.ID.make("wire-model")
        }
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
    expect((yield* agents.list()).map((agent) => agent.id)).toContain(Agent.ID.make("missing"))
  }).pipe(instances.provide(session))
  return { sessions, create, sessionID: session.id }
})
const setup = Effect.gen(function* () {
  return { ...(yield* fixture()), client: yield* TestLLM.Test }
})

const held = Effect.fnUntraced(function* (baseURL?: string, override?: Partial<SessionHandoff.Selection>) {
  const { sessions, create } = yield* fixture(baseURL)
  const session = yield* create("build", model)
  if (!session.model) return yield* Effect.die("missing saved model")
  const sessionID = session.id
  const instances = yield* Instance.Service
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const second = { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
  const gates = [{ started, release }, second]
  yield* Effect.gen(function* () {
    if (override?.modelID === "messages") {
      const providers = yield* Provider.Service
      yield* providers.transform((editor) => {
        editor.models.update(model.providerID, Model.ID.make("messages"), (info) => {
          info.package = "@opencode/ai/providers/anthropic"
        })
      })
    }
    const tools = yield* Tool.Service
    yield* tools.transform((editor) =>
      editor.add({
        name: "hold",
        description: "Hold",
        options: { codemode: false },
        input: Schema.Struct({}),
        output: Schema.String,
        execute: () =>
          Effect.gen(function* () {
            const gate = gates.shift()
            if (!gate) return yield* Effect.die("Unexpected tool call")
            yield* Deferred.succeed(gate.started, undefined)
            yield* Deferred.await(gate.release)
            return { output: "ok" }
          }),
      }),
    )
  }).pipe(instances.provide(session))
  const { db } = yield* Database.Service
  yield* SessionQueueStore.make(db).submit(
    { sessionID, projectID: session.projectID, directory: session.location.directory },
    {
      id: "queued",
      payload: { kind: "prompt", text: "hold", agent: Agent.ID.make("build"), model: session.model },
    },
  )
  const run = yield* sessions.resume(sessionID).pipe(Effect.forkScoped)
  yield* Effect.raceFirst(Deferred.await(started), Fiber.join(run))
  const { candidate } = yield* SessionHandoff.inspect(sessionID)
  if (!candidate) return yield* Effect.die("missing held tool")
  const { identity } = yield* SessionHandoff.enroll(sessionID, { ...candidate, requestID: "enroll" })
  const target = { providerID: model.providerID, modelID: model.id, variant: high, ...override }
  const receipt = yield* SessionHandoff.control(sessionID, { requestID: "change", expected: identity, target })
  expect(receipt.state).toBe("pending")
  return { sessions, session, sessionID, run, release, target, second }
})

for (const [reason, override] of [
  ["missing provider", { providerID: "absent" }],
  ["missing model", { modelID: "absent" }],
  ["unsupported variant", { variant: "absent" }],
  ["unsupported transport", { modelID: "messages", variant: "default" }],
] as const)
  it.live(`F041 expires controls for ${reason} without consuming the boundary or failing continuation`, () =>
    Effect.gen(function* () {
      const client = yield* TestLLM.Test
      yield* client.push(TestLLM.toolCall("held", "hold", {}))
      const { sessionID, run, release } = yield* held(undefined, override)
      yield* Deferred.succeed(release, undefined)
      const result = yield* Fiber.await(run)
      expect(yield* SessionHandoff.receipt(sessionID, "change")).toMatchObject({
        state: "expired",
        boundary: null,
        dispatch: "none",
      })
      expect(result._tag).toBe("Success")
      const view = yield* SessionHandoff.inspect(sessionID)
      expect(view.boundaries).toEqual([])
      const baseline = { providerID: model.providerID, modelID: model.id, variant: "default" }
      expect(view.assistants.map((a) => a.selection)).toEqual([baseline, baseline])
      expect(yield* client.requests()).toHaveLength(2)
    }),
  )

it.live("F041 switches only the continuing assistant after a held queue tool", () =>
  Effect.gen(function* () {
    const client = yield* TestLLM.Test
    const observed: (DispatchSelection | undefined)[] = []
    const answer = Stream.unwrap(
      Effect.gen(function* () {
        observed.push(yield* CurrentDispatch)
        return Stream.fromIterable(TestLLM.text("complete", "answer"))
      }),
    )
    yield* client.push(TestLLM.toolCall("held", "hold", {}), answer, answer)
    const { sessions, session, sessionID, run, release, target } = yield* held()
    expect(yield* client.requests()).toHaveLength(1)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(run)
    const view = yield* SessionHandoff.inspect(sessionID)
    expect(view.assistants.map((a) => a.selection)).toEqual([{ ...target, variant: "default" }, target])
    expect(yield* SessionHandoff.receipt(sessionID, "change")).toMatchObject({
      state: "applied",
      dispatch: "prepared",
      boundary: { firstOrdinaryAssistantMessageID: view.assistants[1].messageID },
    })
    expect((yield* sessions.get(sessionID)).model).toEqual(session.model)
    expect((yield* sessions.context(sessionID)).find((m) => m.type === "user")?.selection?.model).toEqual(session.model)
    yield* sessions.prompt({ sessionID, text: "later" })
    yield* sessions.wait(sessionID)
    expect(observed).toMatchObject([
      {
        api: "responses",
        model: model.id,
        effort: "high",
        url: "https://api.openai.com/v1/responses",
        beforeSend: expect.anything(),
      },
      undefined,
    ])
    const sent = yield* client.requests()
    const requests = yield* withEnv({ OPENAI_API_KEY: "fixture" }, () => Effect.forEach(sent, compileRequest))
    expect(requests.map((r) => r.body)).toMatchObject(
      ["low", "high", "low"].map((effort) => ({ reasoning: { effort } })),
    )
  }),
)

const loopback = Effect.fnUntraced(function* (toolCalls: number) {
  const decode = Schema.decodeUnknownSync(
    Schema.Struct({ model: Schema.String, reasoning: Schema.Struct({ effort: Schema.String }) }),
  )
  const received = yield* Deferred.make<void>()
  const reply = Promise.withResolvers<void>()
  const requests: unknown[] = []
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          requests.push({
            method: request.method,
            path: new URL(request.url).pathname,
            body: decode(await request.json()),
          })
          const index = requests.length
          if (index === 2) {
            Deferred.doneUnsafe(received, Effect.void)
            await reply.promise
          }
          const item = {
            type: "function_call",
            id: `fc_${index}`,
            call_id: `call_${index}`,
            name: "hold",
            arguments: "{}",
          }
          const events: unknown[] =
            index <= toolCalls
              ? [
                  { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
                  { type: "response.output_item.done", output_index: 0, item },
                ]
              : []
          events.push({
            type: "response.completed",
            response: { id: `resp_${index}`, status: "completed", output: index <= toolCalls ? [item] : [] },
          })
          return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
            headers: { "content-type": "text/event-stream" },
          })
        },
      }),
    ),
    (server) =>
      Effect.promise(() => {
        reply.resolve()
        return server.stop(true)
      }),
  )
  return { requests, received, reply, ...(yield* held(`${server.url.origin}/v1`)) }
})

http.live("F041 keeps applied B on the wire when unsupported C expires during the second tool", () =>
  Effect.gen(function* () {
    const { sessionID, requests, run, release, reply, second, target } = yield* loopback(2)
    reply.resolve()
    yield* Deferred.succeed(release, undefined)
    yield* Effect.raceFirst(Deferred.await(second.started), Fiber.join(run))
    expect(requests).toHaveLength(2)
    const view = yield* SessionHandoff.inspect(sessionID)
    if (!view.identity) return yield* Effect.die("Missing enrolled action")
    expect(view.effectiveSelection).toEqual(target)
    const control = yield* SessionHandoff.control(sessionID, {
      requestID: "unsupported",
      expected: view.identity,
      target: { ...target, variant: "absent" },
    })
    expect(control.state).toBe("pending")
    yield* Deferred.succeed(second.release, undefined)
    yield* Fiber.join(run)
    expect(yield* SessionHandoff.receipt(sessionID, control.requestID)).toMatchObject({
      state: "expired",
      boundary: null,
      dispatch: "none",
    })
    expect(requests).toMatchObject(
      ["low", "high", "high"].map((effort) => ({ body: { model: "wire-model", reasoning: { effort } } })),
    )
    const final = yield* SessionHandoff.inspect(sessionID)
    expect(final.boundaries).toHaveLength(1)
    expect(final.assistants[2]).toMatchObject({ selection: target, controlRequestID: "change" })
  }),
)

http.live("F041 records the controlled HTTP send before its response and completes the same assistant", () =>
  Effect.gen(function* () {
    const { sessionID, run, release, target, received, reply, requests } = yield* loopback(1)
    expect(requests).toHaveLength(1)
    yield* Deferred.succeed(release, undefined)
    yield* Effect.raceFirst(Deferred.await(received), Fiber.join(run))
    expect(requests).toMatchObject(
      ["low", "high"].map((effort) => ({
        method: "POST",
        path: "/v1/responses",
        body: { model: "wire-model", reasoning: { effort } },
      })),
    )
    const view = yield* SessionHandoff.inspect(sessionID)
    expect(view.assistants[1]).toMatchObject({ selection: target, dispatch: "started_or_unknown" })
    const boundary = { firstOrdinaryAssistantMessageID: view.assistants[1].messageID }
    expect(yield* SessionHandoff.receipt(sessionID, "change")).toMatchObject({
      state: "applied",
      dispatch: "started_or_unknown",
      boundary,
    })
    reply.resolve()
    yield* Fiber.join(run)
    expect(yield* SessionHandoff.receipt(sessionID, "change")).toMatchObject({
      state: "applied",
      dispatch: "completed",
      boundary,
    })
    expect(requests).toHaveLength(2)
  }),
)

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
    expect((yield* sessions.get(saved.id)).model?.variant).toBe(Model.VariantID.make("default"))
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
