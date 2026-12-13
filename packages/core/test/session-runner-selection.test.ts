import { expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { CurrentDispatch, type DispatchSelection } from "@opencode/ai/internal"
import { Database } from "@opencode/core/database/database"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionHandoff } from "@opencode/core/session/handoff"
import { HandoffAction, HandoffMember } from "@opencode/core/session/handoff.sql"
import { SessionChildTable, SessionExecutionTable } from "@opencode/core/session/execution/sql"
import { Bus } from "@opencode/core/bus"
import { SessionStore } from "@opencode/core/session/store"
import { SessionChild } from "@opencode/core/session/child"
import { SessionMessage } from "@opencode/core/session/message"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionInboxTable, SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { and, desc, eq } from "drizzle-orm"
import { Tool } from "@opencode/core/tool"
import { TestLLM, compileRequest } from "@opencode/ai/testing"
import { AIError, InvalidRequestError, StreamEvent } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance/service"
import { Model } from "@opencode/core/model"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { PluginHooks } from "@opencode/core/plugin/hooks"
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
const nodes = LayerNode.group([
  Session.node,
  Instance.node,
  Database.node,
  SessionExecution.node,
  Bus.node,
  SessionStore.node,
])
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

const enrolled = Effect.fnUntraced(function* (
  baseURL?: string,
  override?: Partial<SessionHandoff.Selection>,
  structured = false,
) {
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
      payload: {
        kind: "prompt",
        text: "hold",
        agent: Agent.ID.make("build"),
        model: session.model,
        format: structured
          ? {
              type: "json_schema",
              schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
            }
          : undefined,
      },
    },
  )
  const run = yield* sessions.resume(sessionID).pipe(Effect.forkScoped)
  yield* Effect.raceFirst(Deferred.await(started), Fiber.join(run))
  const { candidate } = yield* SessionHandoff.inspect(sessionID)
  if (!candidate) return yield* Effect.die("missing held tool")
  const { identity } = yield* SessionHandoff.enroll(sessionID, { ...candidate, requestID: "enroll" })
  return { sessions, session, sessionID, run, release, second, identity }
})

const held = Effect.fnUntraced(function* (baseURL?: string, override?: Partial<SessionHandoff.Selection>) {
  const { sessions, session, sessionID, run, release, second, identity } = yield* enrolled(baseURL, override)
  const target = { providerID: model.providerID, modelID: model.id, variant: high, ...override }
  const receipt = yield* SessionHandoff.control(sessionID, { requestID: "change", expected: identity, target })
  expect(receipt.state).toBe("pending")
  return { sessions, session, sessionID, run, release, target, second }
})

for (const timing of ["tool", "preparation", "notification", "auto", "overflow"] as const)
  it.live(`F042 pause during ${timing} stops before the next subscription`, () =>
    Effect.gen(function* () {
      const client = yield* TestLLM.Test
      yield* client.push(
        timing === "auto"
          ? TestLLM.complete(
              { reason: "tool-calls", usage: { inputTokens: 2_000_000, nonCachedInputTokens: 2_000_000 } },
              StreamEvent.toolCall({ id: "held", name: "hold", input: {} }),
            )
          : TestLLM.toolCall("held", "hold", {}),
      )
      if (timing === "overflow")
        yield* client.push(
          TestLLM.failAfter(
            new AIError({
              reason: new InvalidRequestError({ message: "Too long", classification: "context-overflow" }),
            }),
          ),
        )
      const { session, sessionID, run, release, sessions } = yield* timing === "preparation" ? held() : enrolled()
      const started = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      const instances = yield* Instance.Service
      if (timing === "tool")
        yield* Agent.Service.use((agents) =>
          agents.transform((editor) =>
            editor.update(Agent.ID.make("build"), (agent) => {
              agent.steps = 2
            }),
          ),
        ).pipe(instances.provide(session))
      if (timing !== "tool" && timing !== "notification") {
        yield* PluginHooks.Service.use((hooks) =>
          hooks.register("session", timing === "preparation" ? "context" : "compaction", () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
          ),
        ).pipe(instances.provide(session))
        yield* Deferred.succeed(release, undefined)
        yield* Effect.raceFirst(Deferred.await(started), Fiber.join(run))
      }
      if (timing === "preparation" || timing === "notification") {
        const { db } = yield* Database.Service
        const children = yield* SessionChild.make(db, yield* SessionStore.Service, yield* Bus.Service)
        const child = yield* sessions.create({
          location: session.location,
          parentID: sessionID,
          agent: Agent.ID.make("build"),
          model,
        })
        const part = yield* db.select().from(SessionPartTable).where(eq(SessionPartTable.call_id, "held")).get()
        if (!part) return yield* Effect.die("missing held call")
        const link = yield* children.register({
          prompt_id: SessionMessage.ID.create(),
          child_id: child.id,
          parent_id: sessionID,
          parent_message_id: part.message_id,
          parent_call_id: "held",
          directory: session.location.directory,
          agent: Agent.ID.make("build"),
          model,
          description: "test",
          source: "tool",
          input: {},
          mode: "background",
        })
        if (!link) return yield* Effect.die("missing background child")
        const store = yield* SessionExecutionStore.make(db)
        yield* store.begin(child.id)
        yield* db
          .update(SessionExecutionTable)
          .set({ state: "completed", desired_active: false })
          .where(eq(SessionExecutionTable.session_id, child.id))
        yield* db.update(SessionChildTable).set({ notification_state: "delivered" })
        yield* db.update(HandoffMember).set({ classification: "in_action" })
        yield* db
          .insert(SessionInboxTable)
          .values({
            session_id: sessionID,
            id: link.notification_id,
            type: "synthetic",
            delivery: "steer",
            enqueued_seq: 3,
            payload: SubagentCompletion.linkedPayload(link, { status: "completed", output: "CHILD_RESULT_42" }),
          })
      }
      const view = yield* SessionHandoff.inspect(sessionID)
      if (!view.recoveryRevision || !view.identity) return yield* Effect.die("missing revision")
      const execution = yield* SessionExecution.Service
      const key = { expectedDirectory: session.location.directory, expected: view.identity }
      const request = { ...key, requestID: "pause", expectedRecoveryRevision: view.recoveryRevision }
      const first = yield* execution.pauseHandoff(sessionID, request)
      const accepted =
        first.reason === "stale_action"
          ? yield* execution.pauseHandoff(sessionID, {
              ...request,
              requestID: "refresh",
              expectedRecoveryRevision: (yield* SessionHandoff.inspect(sessionID)).recoveryRevision!,
            })
          : first
      expect(accepted).toMatchObject({ state: "accepted", reason: null })
      yield* Deferred.succeed(timing === "tool" || timing === "notification" ? release : proceed, undefined)
      yield* Fiber.join(run)
      if (timing === "notification") {
        const { db } = yield* Database.Service
        expect(yield* db.select().from(SessionInboxTable)).toHaveLength(1)
      }
      expect((yield* client.requests()).length).toBe(timing === "overflow" ? 2 : 1)
      expect((yield* sessions.context(sessionID)).some((m) => m.type === "compaction")).toBe(false)
      expect(yield* SessionHandoff.receipt(sessionID, accepted.requestID)).toMatchObject({
        state: "paused",
        boundaryAssistantMessageID: view.assistants[0].messageID,
      })
      const resume = {
        ...key,
        requestID: "resume",
        pauseRequestID: accepted.requestID,
        expectedPauseRevision: accepted.pauseRevision,
      }
      if (timing === "auto") yield* client.push(TestLLM.text("## Objective\n- Continue", "summary"))
      expect((yield* execution.resumeHandoff(sessionID, resume)).state).toBe("resumed")
      yield* sessions.wait(sessionID)
      expect((yield* execution.resumeHandoff(sessionID, resume)).state).toBe("resumed")
      expect(yield* client.requests()).toHaveLength(timing === "overflow" || timing === "auto" ? 3 : 2)
      if (timing === "tool") expect((yield* client.requests())[1].toolChoice).toEqual({ type: "none" })
      if (timing === "preparation" || timing === "notification")
        expect(JSON.stringify((yield* client.requests())[1].messages).match(/CHILD_RESULT_42/g)).toEqual([
          "CHILD_RESULT_42",
        ])
      expect((yield* SessionHandoff.inspect(sessionID)).assistants[1].selection).toEqual(view.effectiveSelection)
    }),
  )

for (const mode of ["same-action/1", "notice-and-continue/1", "strict"] as const) {
  for (const scenario of mode === "strict" ? ["controlled"] : ["plain", "controlled", "structured"]) {
    const controlled = scenario === "controlled"
    const structured = scenario === "structured"
    it.live(`F041 runner isolates ${mode} from later input (${scenario})`, () =>
      Effect.gen(function* () {
        const client = yield* TestLLM.Test
        yield* client.push(TestLLM.toolCall("held", "hold", {}))
        const output = (id: string) => TestLLM.toolCall(id, "StructuredOutput", { ok: true })
        if (structured) yield* client.push(output("original"))
        const { session, sessionID, run, release, sessions } = yield* controlled
          ? held()
          : enrolled(undefined, undefined, structured)
        const { db } = yield* Database.Service
        const permit = yield* db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, sessionID))
          .get()
        const action = yield* db.select().from(HandoffAction).get()
        const part = yield* db.select().from(SessionPartTable).where(eq(SessionPartTable.call_id, "held")).get()
        if (!permit || !action || !part) return yield* Effect.die("missing fixture")
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(run)
        // Reconstruct an interrupted action, before the fixture's normal idle transition.
        yield* db
          .delete(SessionMessageTable)
          .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "idle")))
        const last = yield* db.select().from(SessionMessageTable).orderBy(desc(SessionMessageTable.seq)).get()
        if (!last) return yield* Effect.die("missing history")
        yield* db.insert(SessionPartTable).values({
          session_id: sessionID,
          message_id: last.id,
          ordinal: 99,
          call_id: "inspection",
          type: "tool",
          data: {
            type: "tool",
            name: "read",
            id: "inspection",
            time: { created: 1, completed: 2 },
            state: { status: "completed", input: {}, content: [{ type: "text", text: "old inspection" }] },
          },
        })
        yield* db.update(SessionExecutionTable).set(permit).where(eq(SessionExecutionTable.session_id, sessionID))
        yield* db.update(HandoffAction).set({
          finished: false,
          generation: {
            owner: permit.owner,
            fence: permit.fence,
            evidence: action.evidence,
            reconciliation:
              mode === "strict"
                ? undefined
                : {
                    mode,
                    requestID: "recover",
                    recoveryRevision: "fixture",
                    afterSeq: last.seq,
                    resources: [
                      {
                        sessionID,
                        assistantMessageID: part.message_id,
                        callID: "held",
                        tool: "shell",
                        inputDigest: "fixture",
                      },
                    ],
                  },
          },
        })
        const instances = yield* Instance.Service
        yield* Tool.Service.use((tools) =>
          tools.transform((editor) =>
            editor.add({
              name: "read",
              description: "Inspect fixture",
              options: { codemode: false },
              input: Schema.Struct({}),
              output: Schema.String,
              execute: () => Effect.succeed({ output: "inspected" }),
            }),
          ),
        ).pipe(instances.provide(session))
        const drain = SessionRunner.Service.use((runner) =>
          runner.drain({
            sessionID,
            execution: {
              managed: permit,
              recovery: true,
              valid: SessionExecutionStore.valid(db, permit),
              guard: Effect.void,
              ready: Effect.void,
              prepare: (e) => e,
              retain: () => Effect.void,
              retry: () => Effect.void,
              progress: Effect.void,
            },
          }),
        ).pipe(instances.provide(session))
        const laterInput = sessions.prompt({ sessionID, text: "unrelated later input", resume: false })
        if (!controlled) yield* laterInput
        const disposition = {
          recoveryRequestID: "recover",
          requestID: "record",
          partID: `${part.message_id}:held`,
          disposition: "no_remaining_effect",
          reason: "inspected",
          evidenceCallIDs: ["inspection"],
        }
        const observed: (DispatchSelection | undefined)[] = []
        const observe = (events: ReturnType<typeof TestLLM.text>) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const dispatch = yield* CurrentDispatch
              observed.push(dispatch)
              if (dispatch?.beforeSend) yield* dispatch.beforeSend
              return Stream.fromIterable(events)
            }),
          )
        yield* client.push(
          observe(TestLLM.toolCall("replay", mode === "strict" ? "unavailable" : "hold", {})),
          TestLLM.toolCall("premature", "recovery_disposition", disposition),
          ...(structured
            ? [TestLLM.toolCall("invalid", "StructuredOutput", { ok: "wrong" }), output("valid")]
            : [observe(TestLLM.text("no remaining effect", "prose"))]),
        )
        if (mode === "same-action/1") {
          expect(yield* Effect.flip(drain)).toMatchObject({ error: { type: "handoff.unresolved" } })
          yield* client.push(
            TestLLM.toolCall("inspection", "read", {}),
            TestLLM.toolCall("verified", "recovery_disposition", disposition),
            structured ? output("done") : TestLLM.text("done", "done"),
          )
        }
        expect(yield* drain).toMatchObject({ _tag: "Complete" })
        if (controlled) {
          expect(observed).toMatchObject([1, 2].map(() => ({ effort: "high", beforeSend: expect.anything() })))
          const view = yield* SessionHandoff.inspect(sessionID)
          expect(view.assistants.slice(2).map((a) => a.selection.variant)).toEqual(
            Array(mode === "same-action/1" ? 6 : 3).fill(high),
          )
        }
        const calls = yield* db.select().from(SessionPartTable)
        if (structured) {
          expect(calls.find((c) => c.call_id === "invalid")?.data).toMatchObject({ state: { status: "error" } })
          expect(calls.find((c) => c.call_id === "valid")?.data).toMatchObject({
            state: { status: "completed", metadata: { structuredOutput: { ok: true } } },
          })
        }
        for (const id of ["replay", "premature"])
          expect(calls.find((c) => c.call_id === id)?.data).toMatchObject({ state: { status: "error" } })
        const requests = (yield* client.requests()).slice(2)
        expect(requests[0].tools.some((t) => t.name === "StructuredOutput")).toBe(structured)
        expect(JSON.stringify(requests)).not.toContain("unrelated later input")
        expect(requests[0].tools.some((t) => t.name === "recovery_disposition")).toBe(mode === "same-action/1")
        yield* db.update(HandoffAction).set({ finished: true })
        if (controlled) yield* laterInput
        yield* SessionRunner.Service.use((runner) =>
          runner.drain({ sessionID, at: { _tag: "Fresh", forced: true } }),
        ).pipe(instances.provide(session))
        const later = (yield* client.requests()).slice(2 + requests.length)
        expect(later).toHaveLength(1)
        expect(JSON.stringify(later[0].messages)).toContain("unrelated later input")
        expect(later[0].tools.map((t) => t.name)).toContain("hold")
        expect(later[0].tools.map((t) => t.name)).not.toContain("recovery_disposition")
        expect(later[0].tools.map((t) => t.name)).not.toContain("StructuredOutput")
      }),
    )
  }
}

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
