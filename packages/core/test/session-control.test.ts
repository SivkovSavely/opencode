import { expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { TestLLM } from "@opencode/ai/testing"
import { Database } from "@opencode/core/database/database"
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
import { SessionControl } from "@opencode/core/session/control"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionExecutionTable } from "@opencode/core/session/execution/sql"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Snapshot } from "@opencode/core/snapshot"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"

const nodes = LayerNode.group([
  Session.node,
  Instance.node,
  Database.node,
  SessionStore.node,
  SessionExecution.node,
  SessionInbox.node,
])
const replacements = [
  offlineModels,
  TestDatabase.replacement,
  Watcher.node.replace(Watcher.configured({ enabled: false })),
  PluginSupervisor.node.replace(Layer.empty),
  Snapshot.node.replace(Snapshot.noopLayer),
]
const it = testEffect(
  AppNodeBuilder.build(nodes, [...replacements, SessionExecution.node.replace(SessionExecution.noopLayer)]),
)
const llm = TestLLM.testLayer({ fallback: TestLLM.text("complete", "answer") })
const integrated = testEffect(
  AppNodeBuilder.build(nodes, [...replacements, LayerNodePlatform.aiClient.replace(llm)]).pipe(Layer.provideMerge(llm)),
)
const setup = Effect.gen(function* () {
  const directory = yield* tmpdirScoped()
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  const execution = yield* SessionExecution.Service
  const caller = yield* sessions.create({
    location: { directory: AbsolutePath.make(directory.path) },
    title: "controller",
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
  })
  const wakes: Session.ID[] = []
  const mutate = (input: Omit<SessionControl.Input, "callerID">, overrides: Partial<SessionExecution.Interface> = {}) =>
    SessionControl.mutate({ ...input, callerID: caller.id }).pipe(
      instances.provide(caller),
      Effect.provideService(SessionExecution.Service, {
        ...execution,
        wake: (id) =>
          Effect.sync(() => {
            wakes.push(id)
          }),
        ...overrides,
      }),
    )
  yield* Effect.gen(function* () {
    const providers = yield* Provider.Service
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => {
      editor.update(Agent.defaultID, (agent) => {
        agent.model = { providerID: Provider.ID.make("fixture"), id: Model.ID.make("chat") }
      })
    })
    yield* providers.transform((editor) => {
      editor.update(Provider.ID.make("fixture"), (provider) => {
        provider.package = "@opencode/ai/providers/openai"
      })
      editor.models.update(Provider.ID.make("fixture"), Model.ID.make("chat"), (info) => {
        info.variants = [{ id: Model.VariantID.make("high"), settings: {} }]
      })
    })
  }).pipe(instances.provide(caller))
  return { sessions, caller, mutate, wakes }
})

integrated.live("lost cancellation ACK cannot retarget an exact journal retry to the replacement", () =>
  Effect.gen(function* () {
    const { sessions, mutate } = yield* setup
    const client = yield* TestLLM.Test
    const execution = yield* SessionExecution.Service
    const first = yield* client.gate()
    const { sessionID } = yield* mutate(
      { action: "create", requestID: "root", model: "fixture/chat", prompt: "first" },
      execution,
    )
    yield* Effect.raceFirst(
      first.started,
      execution.awaitIdle(sessionID).pipe(Effect.andThen(Effect.die("Execution ended before first request"))),
    )
    const generation = yield* execution.controlGeneration(sessionID)
    expect(generation).toBeDefined()
    const cancel = { action: "cancel", requestID: "stop", sessionID } as const
    const applied = yield* Deferred.make<void>()
    const lost = yield* mutate(cancel, {
      controlCancel: (id, captured) =>
        Effect.gen(function* () {
          expect(captured).toBe(generation)
          expect(yield* execution.controlCancel(id, captured)).toBeTrue()
          yield* Deferred.succeed(applied, undefined)
          return yield* Effect.never
        }),
    }).pipe(Effect.forkChild)
    yield* Effect.raceFirst(Deferred.await(applied), Fiber.join(lost))
    yield* Fiber.interrupt(lost)
    yield* first.release
    yield* execution.awaitIdle(sessionID)
    const second = yield* client.gate()
    yield* sessions.prompt({ sessionID, text: "replacement" })
    yield* second.started
    const replacement = yield* execution.controlGeneration(sessionID)
    expect(replacement).toBeDefined()
    expect(replacement).not.toBe(generation)
    expect(yield* mutate(cancel, execution)).toMatchObject({ cancellation: "stale" })
    expect(yield* execution.controlGeneration(sessionID)).toBe(replacement)
    expect(yield* mutate({ ...cancel, requestID: "stop-replacement" }, execution)).toMatchObject({
      cancellation: "applied",
    })
    yield* second.release
    yield* execution.awaitIdle(sessionID)
    expect(yield* client.requests()).toHaveLength(2)
  }),
)

it.live("a missing default agent refuses initial input before creating a root", () =>
  Effect.gen(function* () {
    const { mutate, caller } = yield* setup
    const instances = yield* Instance.Service
    const database = yield* Database.Service
    yield* Effect.gen(function* () {
      const agents = yield* Agent.Service
      yield* agents.transform((editor) => editor.remove(Agent.defaultID))
    }).pipe(instances.provide(caller))
    const request = { action: "create", requestID: "invalid", model: "fixture/chat", prompt: "first" } as const
    expect(yield* mutate(request).pipe(Effect.flip)).toMatchObject({ message: "Unknown agent: build" })
    expect(yield* database.db.select({ id: SessionTable.id }).from(SessionTable)).toEqual([{ id: caller.id }])
  }),
)

it.live("creates one independent root and retains the original ordered receipt after inbox removal", () =>
  Effect.gen(function* () {
    const { sessions, mutate, wakes } = yield* setup
    const input = {
      action: "create",
      requestID: "create",
      prompt: "first",
      model: "fixture/chat#bad",
      variant: "high",
      start: false,
    } as const
    const [a, b] = yield* Effect.all([mutate(input), mutate(input)], { concurrency: 2 })
    expect(a.sessionID).toBe(b.sessionID)
    const session = yield* sessions.get(a.sessionID)
    expect(session.parentID).toBeUndefined()
    expect(session.permissions ?? []).toEqual([])
    expect(session.model?.variant).toBe("high")
    expect(wakes).toEqual([])
    const pending = yield* sessions.inbox(session.id)
    expect(pending.map((item) => item.delivery)).toEqual(["queue"])
    yield* sessions.cancelInbox({ sessionID: session.id, inboxID: pending[0].id })
    expect(yield* mutate(input)).toMatchObject({ accepted: true, messageID: pending[0].id })
    expect(yield* sessions.inbox(session.id)).toEqual([])
    expect((yield* mutate({ ...input, start: true }).pipe(Effect.flip)).message).toContain("Conflicting")
    yield* sessions.archive(session.id)
    expect((yield* mutate(input).pipe(Effect.flip)).message).toContain("archived")
  }),
)

it.live(
  "rejects invalid selection before creation, distinguishes ordered prompt and steer and binds idle cancellation",
  () =>
    Effect.gen(function* () {
      const { sessions, mutate, wakes, caller } = yield* setup
      const input = { action: "create", requestID: "draft", model: "fixture/chat" } as const
      expect((yield* mutate({ ...input, variant: "missing" }).pipe(Effect.flip)).message).toContain("variant")
      const { sessionID } = yield* mutate(input)
      expect(yield* sessions.inbox(sessionID)).toEqual([])
      const ordered = { action: "prompt", sessionID, requestID: "next", prompt: "queued" } as const
      yield* mutate(ordered)
      yield* mutate({ ...ordered, action: "steer", requestID: "now", prompt: "now" })
      expect((yield* sessions.inbox(sessionID)).map((item) => item.delivery)).toEqual(["queue", "steer"])
      expect(wakes).toEqual([sessionID, sessionID])
      const cancel = { action: "cancel", sessionID, requestID: "stop" } as const
      expect(yield* mutate(cancel)).toMatchObject({ cancellation: "no-active" })
      expect(yield* mutate(cancel, { controlGeneration: () => Effect.die("replacement inspected") })).toMatchObject({
        cancellation: "no-active",
      })
      expect((yield* mutate({ ...cancel, sessionID: caller.id }).pipe(Effect.flip)).message).toContain("caller")
    }),
)

it.live("a blank draft never captures a default model, even when unavailable", () =>
  Effect.gen(function* () {
    const { sessions, mutate, caller, wakes } = yield* setup
    const instances = yield* Instance.Service
    for (const requestID of ["available", "unavailable"]) {
      if (requestID === "unavailable") {
        yield* Effect.gen(function* () {
          const agents = yield* Agent.Service
          yield* agents.transform((editor) => {
            editor.update(Agent.defaultID, (agent) => {
              agent.model = { providerID: Provider.ID.make("missing"), id: Model.ID.make("chat") }
            })
          })
        }).pipe(instances.provide(caller))
        const error = yield* mutate({ action: "create", requestID, prompt: "run" }).pipe(Effect.flip)
        expect(error.message).toContain("missing/chat")
      }
      const { sessionID } = yield* mutate({ action: "create", requestID, title: "Draft" })
      expect((yield* sessions.get(sessionID)).model).toBeUndefined()
      expect(yield* sessions.inbox(sessionID)).toEqual([])
    }
    expect(wakes).toEqual([])
  }),
)

for (const state of ["active", "recovery_needed"] as const)
  it.live(`${state === "active" ? "preparing" : state} refuses prompt and steer without changing the inbox`, () =>
    Effect.gen(function* () {
      const { sessions, mutate, caller, wakes } = yield* setup
      const database = yield* Database.Service
      const { sessionID } = yield* mutate({ action: "create", requestID: "draft", model: "fixture/chat" })
      yield* database.db.insert(SessionExecutionTable).values({
        session_id: sessionID,
        directory: caller.location.directory,
        id: "pending",
        lineage: "fixture",
        owner: "fixture",
        fence: 1,
        desired_active: true,
        state,
        prepared: false,
      })
      for (const action of ["steer", "prompt"] as const) {
        const error = yield* mutate({ action, sessionID, prompt: "later", requestID: action }).pipe(Effect.flip)
        expect(error.message).toContain(state === "active" ? "preparing" : state)
        expect(yield* sessions.inbox(sessionID)).toEqual([])
      }
      expect(wakes).toEqual([])
    }),
  )

it.effect("an interrupted wake reports the original committed steer and never recreates it", () =>
  Effect.gen(function* () {
    const { sessions, mutate } = yield* setup
    const { sessionID } = yield* mutate({ action: "create", requestID: "draft", model: "fixture/chat" })
    const input = { action: "steer", sessionID, prompt: "next", requestID: "steer" } as const
    const entered = yield* Deferred.make<void>()
    const fiber = yield* mutate(input, {
      wake: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    }).pipe(Effect.flip, Effect.forkChild)
    yield* Deferred.await(entered)
    const [item] = yield* sessions.inbox(sessionID)
    yield* sessions.cancelInbox({ sessionID, inboxID: item.id })
    yield* TestClock.adjust("20 seconds")
    expect((yield* Fiber.join(fiber)).message).toContain("durably accepted")
    expect((yield* mutate({ ...input, prompt: "different" }).pipe(Effect.flip)).message).toContain("Conflicting")
    expect((yield* mutate({ ...input, action: "prompt" }).pipe(Effect.flip)).message).toContain("Conflicting")
    expect(yield* mutate(input)).toMatchObject({ accepted: true, messageID: item.id })
    expect(yield* sessions.inbox(sessionID)).toEqual([])
  }),
)

it.effect("deadline reports cancel intent and retry only targets the captured generation", () =>
  Effect.gen(function* () {
    const { mutate } = yield* setup
    const { sessionID } = yield* mutate({ action: "create", requestID: "draft", model: "fixture/chat" })
    const cancel = { action: "cancel", sessionID, requestID: "stop" } as const
    const entered = yield* Deferred.make<void>()
    const fiber = yield* mutate(cancel, {
      controlGeneration: () => Effect.succeed("first"),
      controlCancel: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    }).pipe(Effect.flip, Effect.forkChild)
    yield* Deferred.await(entered)
    yield* TestClock.adjust("20 seconds")
    expect((yield* Fiber.join(fiber)).message).toContain("cancel intent")
    expect(
      yield* mutate(cancel, {
        controlGeneration: () => Effect.succeed("replacement"),
        controlCancel: (_, id) => Effect.succeed(id === "replacement"),
      }),
    ).toMatchObject({ cancellation: "stale" })
  }),
)
