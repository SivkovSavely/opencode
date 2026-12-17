import { expect } from "bun:test"
import { randomUUID } from "node:crypto"
import { sql } from "drizzle-orm"
import { Context, Effect, Fiber, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionWatchStore } from "@opencode-ai/core/session/watch-store"
import { Agent } from "@/agent/agent"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1"
import { Permission } from "@/permission"
import { InstanceStore } from "@/project/instance-store"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { SessionPrompt } from "@/session/prompt"
import { SessionQueue } from "@/session/queue"
import { MessageID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionWatch } from "@/session/watch"
import { ToolRegistry } from "@/tool/registry"
import { tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(Layer.mergeAll(TestLLMServer.layer, LayerNode.compile(CrossSpawnSpawner.node)))

const fixture = Effect.gen(function* () {
  const llm = yield* TestLLMServer
  const directory = yield* tmpdirScoped({
    git: true,
    config: { ...testProviderConfig(llm.url), model: "test/test-model" },
  })
  const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope)
  const context = yield* Layer.build(
    AppNodeBuilderV1.build(
      LayerNode.group([
        Session.node,
        SessionPrompt.node,
        SessionQueue.node,
        ToolRegistry.node,
        Agent.node,
        Permission.node,
        InstanceStore.node,
        Database.node,
        SessionProjector.node,
      ]),
    ).pipe(Layer.provide(Layer.succeed(RuntimeLifecycle.Service)(runtime))),
  )
  const database = Context.get(context, Database.Service)
  runtime.bindDatabase(database)
  const store = Context.get(context, InstanceStore.Service)
  const agents = Context.get(context, Agent.Service)
  return { llm, directory, runtime, context, database, store, agents }
})

it.live("a child joining parent Stop blocks backlog even before runner startup", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const queue = yield* SessionQueue.Service
        const parent = yield* sessions.create({})
        const child = yield* sessions.create({ parentID: parent.id, agent: "build" })
        yield* f.runtime.admit({ sessionID: parent.id, directory: f.directory })
        yield* f.runtime.admit({
          sessionID: child.id,
          directory: f.directory,
          parentSessionID: parent.id,
          parentCallID: "task",
          parentMode: "foreground",
        })
        const payload = yield* prompt.textPayload(child.id, "held")
        yield* queue.enqueue(child.id, { id: "held", payload })
        expect(yield* f.runtime.cancel(parent.id)).toBe(true)
        expect(
          yield* f.runtime.cancel(child.id, undefined, queue.block(child.id).pipe(Effect.orDie, Effect.asVoid)),
        ).toBe(false)
        yield* f.runtime.release(child.id)
        yield* f.runtime.release(parent.id)
        yield* f.runtime.finishCancel(parent.id)
        expect(yield* queue.list(child.id)).toMatchObject({ blocked: true, items: [{ id: "held", state: "pending" }] })
      }).pipe(Effect.provide(f.context)),
    )
  }),
)

it.live("a fence revoked during admission cannot clear Stop", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const queue = yield* SessionQueue.Service
        const sessionID = (yield* sessions.create({ title: "destination", agent: "build" })).id
        yield* queue.block(sessionID)
        const db = f.database.db
        // Revoke after beforeTurn, at the exact boundary where the user message is saved.
        yield* db.run(sql`CREATE TEMP TRIGGER revoke_prompt AFTER INSERT ON message BEGIN
          UPDATE runtime_execution SET fence=fence+1, desired_active=0, state='cancelled' WHERE session_id=NEW.session_id;
        END`)
        yield* prompt.prompt({ sessionID, parts: [{ type: "text", text: "stale" }] }).pipe(Effect.exit)
        yield* db.run(sql`DROP TRIGGER revoke_prompt`)
        expect(yield* db.get(sql`SELECT state FROM runtime_execution WHERE session_id=${sessionID}`)).toEqual({
          state: "cancelled",
        })
        expect((yield* queue.list(sessionID)).blocked).toBe(true)
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context)),
    )
  }),
)

for (const state of ["claimed", "uncertain"] as const) {
  it.live(`ordinary restart preserves ${state} input`, () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const prompt = yield* SessionPrompt.Service
          const queue = yield* SessionQueue.Service
          const sessionID = (yield* sessions.create({ title: "destination", agent: "build" })).id
          const payload = yield* prompt.textPayload(sessionID, "held")
          yield* queue.enqueue(sessionID, { id: "held", payload })
          yield* queue.claimNext(sessionID)
          if (state === "uncertain") yield* queue.abandon(sessionID)
          const held = yield* queue.block(sessionID)
          expect((yield* prompt.queueResume(sessionID).pipe(Effect.exit))._tag).toBe("Failure")
          yield* f.llm.text("ordinary answer")
          yield* prompt.prompt({ sessionID, parts: [{ type: "text", text: "restart" }] })
          expect(yield* queue.list(sessionID)).toMatchObject({ blocked: true, items: held.items })
          expect(yield* f.llm.calls).toBe(1)
        }).pipe(Effect.provide(f.context)),
      )
    }),
  )
}

for (const scenario of [
  { name: "A: watches registered before active cancellation survive restart", active: 2, stopped: 0, after: 0 },
  { name: "B: watches registered while stopped wake after restart", active: 0, stopped: 2, after: 0 },
  { name: "C: watches registered after ordinary restart wake once", active: 0, stopped: 0, after: 2 },
  { name: "D: watches on both sides of restart wake independently", active: 2, stopped: 0, after: 2 },
  { name: "E: without restart completions stay queued", active: 1, stopped: 1, after: 0, stop: true },
  { name: "M: empty Resume restores future wakes", active: 1, stopped: 0, after: 1, resume: true },
  {
    name: "L: ordinary restart after provider failure restores automatic wakes",
    active: 2,
    stopped: 0,
    after: 2,
    fail: true,
  },
]) {
  it.live(scenario.name, () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const prompt = yield* SessionPrompt.Service
          const queue = yield* SessionQueue.Service
          const worker = SessionWatch.engine({ ...f, prompt, queue })
          const caller = yield* sessions.create({ title: "controller" })
          const registry = yield* ToolRegistry.Service
          const tool = (yield* registry.all()).find((item) => item.id === "session_control")
          if (!tool) throw new Error("session_control is not registered")
          const sessionID = (yield* sessions.create({ title: "destination", agent: "build" })).id
          const send = (text: string) => prompt.prompt({ sessionID, parts: [{ type: "text", text }] })
          const register = (count: number) =>
            Effect.forEach(Array.from({ length: count }), () =>
              Effect.gen(function* () {
                const source = yield* sessions.create({ title: "worker", agent: "build" })
                const watch = yield* SessionWatchStore.create(f.database, {
                  id: randomUUID(),
                  owner: sessionID,
                  source: source.id,
                  destination: sessionID,
                  events: ["completed"],
                  mode: "once",
                  delivery: "auto",
                  limit: 8,
                })
                return { source: source.id, id: watch.id }
              }),
            )

          const before = yield* register(scenario.active)
          if (scenario.fail) {
            yield* f.llm.error(400, { error: { message: "invalid request" } })
            const result = yield* send("review the plan")
            expect(result.info.role === "assistant" && result.info.error?.name).toBe("APIError")
          } else {
            const gate = Promise.withResolvers<void>()
            yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
            yield* f.llm.hold("unfinished review", gate.promise)
            const run = yield* send("review the plan").pipe(Effect.forkScoped)
            yield* awaitWithTimeout(f.llm.wait(1), "ordinary prompt never reached provider")
            expect((yield* queue.list(sessionID)).items).toHaveLength(0)
            yield* prompt.cancel(sessionID)
            yield* Fiber.await(run)
            gate.resolve()
          }
          yield* f.runtime.waitForIdle(sessionID)
          expect((yield* queue.list(sessionID)).items).toHaveLength(0)
          const stopped = yield* register(scenario.stopped)
          if (scenario.resume) {
            const stale = yield* queue.list(sessionID)
            yield* prompt.cancel(sessionID)
            expect(
              (yield* prompt
                .queueUpdate(sessionID, { revision: stale.revision, mutation: { action: "pause", paused: false } })
                .pipe(Effect.exit))._tag,
            ).toBe("Failure")
            expect((yield* queue.list(sessionID)).blocked).toBe(true)
            const resumed = yield* prompt.queueUpdate(sessionID, {
              revision: (yield* queue.list(sessionID)).revision,
              mutation: { action: "pause", paused: false },
            })
            expect(resumed.blocked).toBe(false)
            expect(yield* f.llm.calls).toBe(1)
          } else if (!scenario.stop) {
            yield* f.llm.text("review resumed")
            const result = yield* send("resume the review")
            expect(result.parts.some((part) => part.type === "text" && part.text === "review resumed")).toBe(true)
            yield* f.runtime.waitForIdle(sessionID)
          }
          const watches = [...before, ...stopped, ...(yield* register(scenario.after))]
          for (const watch of watches) {
            yield* f.llm.text(`finished ${watch.source}`)
            yield* prompt.prompt({ sessionID: watch.source, parts: [{ type: "text", text: "finish the task" }] })
            yield* f.runtime.waitForIdle(watch.source)
            expect((yield* SessionWatchStore.get(f.database, sessionID, watch.id)).accepted).toBe(1)
            if (scenario.stop) {
              yield* worker.tick
              continue
            }
            yield* f.llm.text(`handled ${watch.id}`)
            yield* pollWithTimeout(
              Effect.gen(function* () {
                yield* worker.tick
                const rows = yield* SessionWatchStore.deliveries(f.database, sessionID, watch.id)
                return rows[0]?.state === "delivered" ? true : undefined
              }),
              `automatic wake missing for ${watch.id}`,
            )
            yield* f.runtime.waitForIdle(sessionID)
          }

          const controls = ["summarize the results", "check for outstanding tasks"]
          for (const text of controls) {
            yield* worker.tick
            if (!scenario.stop) yield* f.llm.text(`answered ${text}`)
            const result = yield* tool.execute(
              { action: "prompt", sessionID, prompt: text, requestID: randomUUID() },
              {
                sessionID: caller.id,
                messageID: MessageID.ascending(),
                callID: randomUUID(),
                agent: "build",
                abort: new AbortController().signal,
                messages: [],
                metadata: () => Effect.void,
                ask: () => Effect.void,
                extra: { sessionControlOps: prompt },
              },
            )
            expect(result.metadata.sessionID).toBe(sessionID)
            if (scenario.stop) continue
            yield* pollWithTimeout(
              Effect.gen(function* () {
                const messages = yield* sessions.messages({ sessionID })
                return messages.find((m) => m.parts.some((p) => p.type === "text" && p.text === `answered ${text}`))
              }),
              `queued control did not wake destination: ${text}`,
            )
            yield* f.runtime.waitForIdle(sessionID)
          }
          yield* worker.tick
          yield* f.runtime.waitForIdle(sessionID)
          const snapshot = yield* queue.list(sessionID)
          expect(snapshot.blocked).toBe(Boolean(scenario.stop))
          expect(snapshot.items).toHaveLength(scenario.stop ? watches.length + controls.length : 0)
          const messages = yield* sessions.messages({ sessionID })
          for (const watch of watches) {
            const rows = yield* SessionWatchStore.deliveries(f.database, sessionID, watch.id)
            expect(rows).toHaveLength(1)
            expect(rows[0].state === "delivered").toBe(!scenario.stop)
          }
          const turns = [
            ...watches.map((watch) => ({ input: `watch: ${watch.id}`, reply: `handled ${watch.id}` })),
            ...controls.map((text) => ({ input: text, reply: `answered ${text}` })),
          ]
          for (const turn of turns) {
            const inputs = messages.filter(
              (m) => m.info.role === "user" && m.parts.some((p) => p.type === "text" && p.text.includes(turn.input)),
            )
            expect(inputs).toHaveLength(scenario.stop ? 0 : 1)
            if (scenario.stop) continue
            const responses = messages.filter(
              (m) => m.info.role === "assistant" && m.info.parentID === inputs[0].info.id,
            )
            expect(responses).toHaveLength(1)
            expect(responses[0].parts.some((p) => p.type === "text" && p.text === turn.reply)).toBe(true)
          }
          expect(yield* f.llm.calls).toBe(
            1 + watches.length + (scenario.stop ? 0 : Number(!scenario.resume) + turns.length),
          )
        }).pipe(Effect.provide(f.context)),
      )
    }),
  )
}
