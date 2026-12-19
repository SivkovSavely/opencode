import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect, Layer, Scope } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { SessionPrompt } from "@/session/prompt"
import { SessionQueue } from "@/session/queue"
import { Session } from "@/session/session"
import { makeGoals } from "@/session/goal"
import { SessionID } from "@/session/schema"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"

const runtime = Layer.effect(RuntimeLifecycle.Service, Effect.gen(function* () {
  const database = yield* Database.Service
  const scope = yield* Scope.Scope
  const previous = RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable()
  const service = RuntimeLifecycle.make({ lineage: crypto.randomUUID() }, scope, database)
  RuntimeLifecycle.setCurrent(service)
  yield* Effect.addFinalizer(() => Effect.sync(() => RuntimeLifecycle.setCurrent(previous)))
  return service
})).pipe(Layer.provide(LayerNode.compile(Database.node)))

const controls = testEffect(LayerNode.compile(LayerNode.group([
  SessionPrompt.node, Session.node, SessionQueue.node, Database.node, SessionProjector.node,
]), [[InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })],
  [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true })]]).pipe(Layer.provideMerge(runtime), Layer.provideMerge(TestLLMServer.layer)))

for (const action of ["pause", "edit replacement", "cancel", "blocked", "pending", "resume with recovery_needed"]) {
  controls.instance(`in-flight goal: ${action}`, () => Effect.gen(function* () {
    const instance = yield* TestInstance
    const llm = yield* TestLLMServer
    yield* Effect.promise(() => Bun.write(`${instance.directory}/opencode.json`, JSON.stringify({
      provider: { test: { npm: "@ai-sdk/openai-compatible", options: { apiKey: "test", baseURL: llm.url },
        models: { model: { name: "Test", limit: { context: 100000, output: 10000 } } } } },
    })))
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const queue = yield* SessionQueue.Service
    const chat = yield* sessions.create()
    const command = (args: string) => prompt.command({sessionID: chat.id, command: "goal", model: "test/model", arguments: args})
    yield* llm.hang
    yield* command("objective")
    yield* llm.wait(1)
    const goals = yield* makeGoals()
    const child = SessionID.create()
    if (action === "edit replacement") {
      yield* goals.change(chat.id, old => {
        if (!old) return
        const row = {sessionID: child, stage: "first" as const, model: old.model, variant: old.variant, verdict: "complete"}
        return {...old, stale: true, history: [row, {...row, sessionID: SessionID.create(), verdict: "pending"},
          {...row, sessionID: SessionID.create(), verdict: "stale"}], votes: [row]}
      })
    }
    if (action === "pending") yield* queue.enqueue(chat.id, {id: "pending", payload: {
      kind: "prompt", agent: "build", model: {providerID: "test", modelID: "model"}, parts: [{type: "text", text: "later"}],
    }})
    if (action === "blocked") yield* queue.block(chat.id)
    yield* llm.hang
    const held = action === "blocked" || action === "pending"
    yield* command(action === "edit replacement" || action === "cancel" ? action : "pause")
    const snapshot = yield* queue.list(chat.id)
    expect(snapshot.blocked).toBe(held)
    if (action === "pending") expect(snapshot.items[0]?.state).toBe("pending")
    if (held) return
    if (action === "resume with recovery_needed") {
      const lifecycle = yield* RuntimeLifecycle.Service
      yield* lifecycle.waitForIdle(chat.id)
      const database = yield* Database.Service
      yield* database.db.run(sql`UPDATE runtime_execution SET state='recovery_needed' WHERE session_id=${chat.id}`)
      expect(yield* goals.unsettled(chat.id)).toBe(true)
      yield* command("resume")
      const paused = yield* pollWithTimeout(Effect.gen(function* () {
        const goal = yield* goals.read(chat.id)
        if (goal?.status === "paused") return goal
      }), "Resumed goal did not pause for recovery")
      expect(paused.reason).toMatch(/recover.*\/goal resume/i)
      expect(yield* goals.unsettled(chat.id)).toBe(true)
      expect(yield* llm.hits).toHaveLength(1)
      return
    }
    if (action === "edit replacement") {
      const goal = yield* goals.read(chat.id)
      expect(goal?.history[0]?.sessionID).toBe(child)
      expect(goal?.history[1]?.verdict).toBe("superseded")
      expect(goal?.history[2]?.verdict).toBe("stale")
      expect(goal).toMatchObject({ stale: false })
      expect(goal?.votes ?? []).toHaveLength(0)
    }
    if (action === "pause") yield* command("resume")
    if (action === "cancel") yield* command("next objective")
    yield* llm.wait(2)
    expect(yield* llm.hits).toHaveLength(2)
    yield* prompt.cancel(chat.id)
    expect((yield* queue.list(chat.id)).blocked).toBe(true)
    expect((yield* goals.read(chat.id))?.stopped).toBe(true)
  }))
}
