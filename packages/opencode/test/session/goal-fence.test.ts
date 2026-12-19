import { expect, spyOn } from "bun:test"
import { SessionCooperativePause } from "@opencode-ai/core/session/cooperative-pause"
import { SessionHandoffRecovery } from "@opencode-ai/core/session/handoff-recovery"
import { Deferred, Effect, Layer, Scope } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { SessionQueue } from "@/session/queue"
import { SessionRunState } from "@/session/run-state"
import { makeGoals } from "@/session/goal"
import { Snapshot } from "@/snapshot"
import { BackgroundJob } from "@/background/job"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"

const runtime = Layer.effect(
  RuntimeLifecycle.Service,
  Effect.gen(function* () {
    const db = yield* Database.Service
    const scope = yield* Scope.Scope
    const previous = RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable()
    const service = RuntimeLifecycle.make({ lineage: crypto.randomUUID() }, scope, db)
    RuntimeLifecycle.setCurrent(service)
    yield* Effect.addFinalizer(() => Effect.sync(() => RuntimeLifecycle.setCurrent(previous)))
    return service
  }),
).pipe(Layer.provide(LayerNode.compile(Database.node)))
const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      SessionPrompt.node,
      Session.node,
      SessionQueue.node,
      SessionRunState.node,
      SessionProjector.node,
      Database.node,
      Snapshot.node,
      BackgroundJob.node,
      LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] }),
    ]),
    [
      [InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })],
      [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true, experimentalBackgroundSubagents: true })],
    ],
  ).pipe(Layer.provideMerge(runtime)),
)

const setup = Effect.fnUntraced(function* () {
  const llm = yield* TestLLMServer
  const dir = yield* TestInstance
  const model = { name: "Test", tool_call: true, limit: { context: 100000, output: 10000 }, variants: { high: {} } }
  const base = {
    name: "Test",
    env: [],
    npm: "@ai-sdk/openai-compatible",
    options: { apiKey: "test", baseURL: llm.url },
  }
  yield* Effect.promise(() =>
    Bun.write(
      `${dir.directory}/opencode.json`,
      JSON.stringify({
        provider: {
          test: { ...base, models: { candidate: model } },
          "opencode-go": { ...base, models: { "deepseek-v4.1-flash": model } },
        },
      }),
    ),
  )
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({ title: "Goal fence" })
  const prompt = yield* SessionPrompt.Service
  const goals = yield* makeGoals()
  const start = prompt.command({ sessionID: chat.id, command: "goal", arguments: "implement", model: "test/candidate" })
  return { llm, goals, prompt, start, id: chat.id }
})

it.instance("goal accepts owned automatic compaction continuation", () => Effect.gen(function* () {
  const { llm, goals, start, id } = yield* setup()
  const sessions = yield* Session.Service
  const release = Promise.withResolvers<void>()
  yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
  yield* llm.text("partial", { usage: { input: 99000, output: 100 } })
  yield* llm.text("summary")
  yield* llm.push(reply().wait(release.promise).text("implemented").stop())
  for (const reason of ["verified", "confirmed"]) yield* llm.text(JSON.stringify({ verdict: "complete", reason }))
  yield* start
  yield* llm.wait(3).pipe(Effect.timeout("8 seconds"))
  const continuation = yield* sessions.findMessage(id, m => m.parts.some(p => p.type === "text" && p.metadata?.compaction_continue === true))
  if (continuation._tag === "None") throw new Error("Missing continuation")
  expect((yield* goals.read(id))?.running).toBe(continuation.value.info.id)
  release.resolve()
  const result = yield* pollWithTimeout(Effect.gen(function* () {
    const row = yield* goals.read(id)
    if (row?.status !== "active") return row
  }), "goal never settled", "8 seconds")
  expect(JSON.stringify((yield* llm.hits)[2].body.tools)).toContain("update_goal")
  expect(result.status, result.reason).toBe("complete")
}), 15000)

for (const action of ["pause", "edit replacement"]) {
  it.instance(`goal ${action} after automatic compaction`, () => Effect.gen(function* () {
    const { llm, prompt, start, id } = yield* setup()
    const queue = yield* SessionQueue.Service
    const command = (args: string) => prompt.command({ sessionID: id, command: "goal", arguments: args, model: "test/candidate" })
    yield* llm.text("partial", { usage: { input: 99000, output: 100 } })
    yield* llm.text("summary")
    yield* llm.hang
    yield* llm.hang
    yield* start
    yield* llm.wait(3)
    yield* command(action)
    expect((yield* queue.list(id)).blocked).toBe(false)
    if (action === "pause") yield* command("resume")
    yield* llm.wait(4).pipe(Effect.timeout("4 seconds"))
    yield* prompt.cancel(id)
  }), 15000)
}

for (const mode of ["pending", "withdrawn", "recovery", "compaction"]) {
  const withdraw = mode === "withdrawn"
  it.instance(
    mode === "compaction" ? "recover blind verdict after automatic compaction" : `final snapshot fences ${mode} steer`,
    () =>
      Effect.gen(function* () {
        const { llm, goals, prompt, start, id } = yield* setup()
        const queue = yield* SessionQueue.Service
        const snapshot = yield* Snapshot.Service
        const entered = yield* Deferred.make<void>()
        const recovering = yield* Deferred.make<void>()
        const resumeRecovery = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const original = Snapshot.node.implementation
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            Object.assign(Snapshot.node, { implementation: original })
          }),
        )
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        // The runner compiles its own live snapshot layer, separate from processor snapshots.
        Object.assign(Snapshot.node, {
          implementation: Layer.succeed(Snapshot.Service, {
            ...snapshot,
            track: () =>
              Effect.gen(function* () {
                const tree = yield* snapshot.track()
                if ((yield* goals.read(id))?.stage === "blind") {
                  if (yield* Deferred.succeed(entered, undefined)) yield* Deferred.await(release)
                  else {
                    yield* Deferred.succeed(recovering, undefined)
                    yield* Deferred.await(resumeRecovery)
                  }
                }
                return tree
              }),
          }),
        })
        const hold = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => hold.resolve()))
        yield* llm.text("implemented")
        yield* llm.text(JSON.stringify({ verdict: "complete", reason: "verified" }))
        if (mode === "compaction") {
          yield* llm.text("partial", { usage: { input: 99000, output: 100 } })
          yield* llm.text("summary")
        }
        yield* llm.text(JSON.stringify({ verdict: "complete", reason: "confirmed" }))
        yield* llm.push(reply().wait(hold.promise).text("changed").stop())
        yield* start
        yield* Deferred.await(entered).pipe(Effect.timeout("8 seconds"))
        const before = yield* goals.read(id)
        expect(before?.history.at(-1)?.verdict).toBe("pending")
        if (mode === "pending") yield* goals.change(id, old => old && ({
          ...old, stale: true, history: [{ ...old.history[0], verdict: "stale" }, ...old.history],
        }))
        if (mode === "recovery" || mode === "compaction") {
          if (!before || !prompt.recoverGoal) throw new Error("Missing goal recovery")
          yield* prompt.recoverGoal(id, before.epoch).pipe(Effect.forkScoped)
          yield* Deferred.await(recovering).pipe(Effect.timeout("2 seconds"))
          if (mode === "compaction") {
            yield* Deferred.succeed(resumeRecovery, undefined)
            const recovered = yield* pollWithTimeout(Effect.gen(function* () {
              const row = yield* goals.read(id)
              if (row?.status !== "active" || row.epoch !== before.epoch) return row
            }), "recovery never settled", "4 seconds")
            yield* Deferred.succeed(release, undefined)
            expect(recovered.status, recovered.reason).toBe("complete")
            expect(recovered.votes).toHaveLength(2)
            expect(yield* llm.hits).toHaveLength(5)
            return
          }
        }
        const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("candidate") }
        // Drop only admission's advisory wake. The save fence must drive the real runner itself.
        const state = yield* SessionRunState.Service
        const startIfIdle = state.startIfIdle
        const wake = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            Object.assign(state, { startIfIdle })
          }),
        )
        Object.assign(state, { startIfIdle: () => Deferred.succeed(wake, undefined) })
        const admitted = yield* prompt.prompt({
          sessionID: id,
          noReply: true,
          model,
          parts: [{ type: "text", text: "change direction" }],
        })
        yield* Deferred.await(wake).pipe(Effect.timeout("2 seconds"))
        Object.assign(state, { startIfIdle })
        const pending = yield* queue.list(id)
        const steer = pending.items.find((item) => item.messageID === admitted.info.id)
        if (!steer || steer.delivery !== "steer" || steer.state !== "pending") throw new Error("Missing pending steer")
        if (withdraw)
          yield* prompt.queueUpdate(id, { revision: pending.revision, mutation: { action: "delete", id: steer.id } })
        // Keep the live runner suspended until recovery alone has made its decision.
        yield* Deferred.succeed(mode === "recovery" ? resumeRecovery : release, undefined)
        const result = yield* pollWithTimeout(
          Effect.gen(function* () {
            const row = yield* goals.read(id)
            if (row?.status !== "active" || row.steer) return row
          }),
          "goal never settled",
          "4 seconds",
        )
        if (mode === "recovery") {
          yield* Deferred.succeed(release, undefined)
          expect(result.status).toBe("paused")
          expect(result.reason).toContain(id)
          expect(result.votes).toEqual(before?.votes)
          expect(result.history.at(-1)?.verdict).toBe("pending")
          return
        }
        expect(result.status, result.reason).toBe(withdraw ? "complete" : "active")
        expect(result.steer).toBe(withdraw ? undefined : "change direction")
        expect(result.history.at(-1)?.verdict).toBe(withdraw ? "complete" : "superseded")
        if (!withdraw) {
          expect(result.history[0]?.verdict).toBe("stale")
          expect(result).toMatchObject({ stale: false })
          yield* llm.wait(4).pipe(Effect.timeout("4 seconds"))
          expect(JSON.stringify((yield* llm.hits)[3].body.tools)).toContain("update_goal")
          expect(JSON.stringify((yield* llm.hits)[3].body.messages)).toContain("change direction")
          yield* prompt.command({ sessionID: id, command: "goal", arguments: "pause", model: "test/candidate" })
          hold.resolve()
        }
        expect((yield* queue.list(id)).items.some((item) => item.state === "pending" || item.state === "claimed")).toBe(
          false,
        )
        expect(yield* llm.hits).toHaveLength(withdraw ? 3 : 4)
      }),
    { git: true },
    15000,
  )
}

for (const mode of ["background", "promoted", "steer", "pause", "held", "cooperative"] as const) {
  const background = mode !== "promoted"
  const blocked = mode === "held" || mode === "cooperative"
  it.instance(
    mode === "steer" ? "owner steer keeps independent work running and consumes the pending Task before verification" :
      blocked ? `goal pauses on ${mode} Task notification before runtime admission` :
      mode === "pause" ? "goal pause after Task notification" : `goal works alongside ${mode} Task and consumes its result before verification`,
    () =>
      Effect.gen(function* () {
        const { llm, goals, prompt, start, id } = yield* setup()
        const jobs = yield* BackgroundJob.Service
        const sessions = yield* Session.Service
        const settled = yield* Deferred.make<void>()
        const touch = sessions.touch
        yield* Effect.addFinalizer(() => Effect.sync(() => Object.assign(sessions, { touch })))
        Object.assign(sessions, { touch: Effect.fnUntraced(function* (sessionID: typeof id) {
          yield* touch(sessionID)
          if (sessionID === id && (yield* goals.read(id))?.status !== "active") yield* Deferred.succeed(settled, undefined)
        }) })
        const release = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
        const unrelated = yield* jobs.start({
          type: "task",
          metadata: { parentSessionId: id, parentMessageID: "unrelated", background: true },
          run: Effect.never,
        })
        yield* llm.tool("task", { description: "child", prompt: "inspect", subagent_type: "general", background })
        yield* llm.pushMatch(
          (hit) => !JSON.stringify(hit.body.tools).includes("update_goal"),
          reply().wait(release.promise).text("child finished").stop(),
        )
        const hold = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => hold.resolve()))
        if (mode === "steer") yield* llm.push(reply().wait(hold.promise).text("original work").stop())
        else yield* llm.tool("get_goal", {})
        yield* llm.text("independent work finished")
        if (mode === "pause") yield* llm.hang
        yield* llm.text("incorporated child findings")
        for (const reason of ["verified", "confirmed"]) yield* llm.text(JSON.stringify({ verdict: "complete", reason }))
        yield* start
        yield* llm.wait(2)
        const job = (yield* jobs.list()).find(
          (item) => item.metadata?.parentSessionId === id && item.metadata.parentMessageID !== "unrelated",
        )
        if (!job) throw new Error("Missing child job")
        if (!background) yield* jobs.promote(job.id)
        expect((yield* jobs.get(job.id))?.metadata?.background).toBe(true)
        if (mode === "steer") {
          yield* llm.wait(3).pipe(Effect.timeout("3 seconds"))
          yield* prompt.prompt({
            sessionID: id,
            noReply: true,
            model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("candidate") },
            parts: [{ type: "text", text: "change direction" }],
          })
          hold.resolve()
        }
        yield* llm.wait(4).pipe(Effect.timeout("3 seconds"))
        if (mode === "steer") {
          expect((yield* goals.read(id))?.steer).toBe("change direction")
          expect(JSON.stringify((yield* llm.hits)[3].body.tools)).toContain("update_goal")
          expect((yield* jobs.get(job.id))?.status).toBe("running")
        }
        yield* llm.wait(5).pipe(Effect.timeoutOption("400 millis"))
        expect(yield* llm.hits).toHaveLength(4)
        expect((yield* goals.read(id))?.stage).toBe("executor")
        if (blocked) {
          const active = SessionCooperativePause.active
          const barrier = spyOn(SessionCooperativePause, "active").mockImplementation((db, target) =>
            target === id ? Effect.succeed(true) : active(db, target),
          )
          yield* Effect.addFinalizer(() => Effect.sync(() => barrier.mockRestore()))
          if (mode === "held") {
            const held = SessionHandoffRecovery.held
            const hold = spyOn(SessionHandoffRecovery, "held").mockImplementation((db, target) =>
              target === id ? Effect.succeed(true) : held(db, target),
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => hold.mockRestore()))
          }
          release.resolve()
          yield* Deferred.await(settled).pipe(Effect.timeout("3 seconds"))
          const goal = yield* goals.read(id)
          expect(goal?.status).toBe("paused")
          expect(goal?.reason).toContain(job.id)
          expect(goal?.reason).toContain(mode === "held" ? "guarded recovery" : "cooperative pause")
          expect(yield* llm.hits).toHaveLength(4)
          expect((yield* jobs.get(unrelated.id))?.status).toBe("running")
          return
        }
        release.resolve()
        yield* llm.wait(5).pipe(Effect.timeout("3 seconds"))
        const delivered = (yield* llm.hits)[4].body
        expect(JSON.stringify(delivered.messages)).toContain("child finished")
        expect(JSON.stringify(delivered.tools)).toContain("update_goal")
        expect((yield* jobs.get(job.id))?.status).toBe("completed")
        if (mode === "pause") {
          const queue = yield* SessionQueue.Service
          yield* prompt.command({ sessionID: id, command: "goal", arguments: "pause" })
          expect((yield* queue.list(id)).blocked).toBe(false)
          yield* prompt.command({ sessionID: id, command: "goal", arguments: "resume" })
          yield* llm.wait(6).pipe(Effect.timeout("4 seconds"))
          return
        }
        yield* Deferred.await(settled).pipe(Effect.timeout("5 seconds"))
        expect((yield* goals.read(id))?.status).toBe("complete")
        expect(yield* llm.hits).toHaveLength(7)
        expect((yield* jobs.get(unrelated.id))?.status).toBe("running")
      }),
    15000,
  )
}
