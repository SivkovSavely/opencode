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
import { reply, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(Layer.mergeAll(TestLLMServer.layer, LayerNode.compile(CrossSpawnSpawner.node)))

function messages(body: Record<string, unknown>) {
  if (!Array.isArray(body.messages)) throw new Error("Expected provider chat messages")
  return body.messages.map((message) => ({
    role: String(message.role),
    content: JSON.stringify(message.content) ?? "",
  }))
}

function scenario(delivery: "steer" | "prompt" | "auto", idle = false, sweep = true) {
  return Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const config = testProviderConfig(llm.url)
    const provider = config.provider.test
    const model = { ...provider.models["test-model"], variants: { high: { reasoningEffort: "high" } } }
    const directory = yield* tmpdirScoped({
      git: true,
      config: {
        ...config,
        model: "test/test-model",
        provider: { test: { ...provider, models: { "test-model": model } } },
      },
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
    yield* store.provide(
      { directory },
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const queue = yield* SessionQueue.Service
        const agents = yield* Agent.Service
        const worker = SessionWatch.engine({ database, runtime, store, prompt, queue, agents })
        const destination = yield* sessions.create({ title: "Parent task" })
        const sessionID = destination.id
        const steering = delivery === "steer" && !idle
        const sources = yield* Effect.forEach(steering ? ["watch-alpha", "watch-beta"] : ["watch-alpha"], (summary) =>
          Effect.gen(function* () {
            const source = yield* sessions.create({ title: "Child task" })
            const watch = yield* SessionWatchStore.create(database, {
              id: randomUUID(),
              owner: sessionID,
              source: source.id,
              destination: sessionID,
              events: ["completed"],
              mode: "once",
              delivery,
              limit: 8,
            })
            return { source, watch, summary }
          }),
        )
        const gate = Promise.withResolvers<void>()
        const parentID = MessageID.ascending()
        if (!idle) {
          yield* llm.push(
            reply()
              .wait(gate.promise)
              .tool("read", { filePath: `${directory}/opencode.json` }),
          )
          yield* llm.tool("read", { filePath: `${directory}/opencode.json`, limit: 1 })
          yield* llm.text("parent-terminal")
        }
        if (!steering) yield* llm.text("notification handled")
        const parent = idle
          ? undefined
          : yield* prompt
              .prompt({
                sessionID,
                messageID: parentID,
                agent: "build",
                variant: "high",
                system: "parent-system-marker",
                parts: [{ type: "text", text: "Inspect the project configuration and finish the task." }],
              })
              .pipe(Effect.forkScoped)
        yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
        if (parent) yield* awaitWithTimeout(llm.wait(1), "parent provider request never started")
        for (const { source, summary } of sources) {
          const active = yield* runtime.admit({ sessionID: source.id, directory })
          yield* SessionWatchStore.result(database, source.id, {
            outcome: "completed",
            summary,
            ownerLineage: runtime.identity.lineage,
            ownerInstance: runtime.identity.instance,
            fence: active.fence,
          })
          yield* runtime.release(source.id, active.fence)
        }
        if (!sweep) {
          // Make beta eligible during alpha's admission, after the boundary read.
          yield* database.db.run(sql`UPDATE session_watch_delivery SET state = 'recorded' WHERE watch_id = ${sources[1].watch.id}`)
          yield* database.db.run(sql`CREATE TRIGGER release_beta AFTER UPDATE OF state ON session_watch_delivery
            WHEN NEW.state = 'accepted' AND NEW.summary = 'watch-alpha' BEGIN
              UPDATE session_watch_delivery SET state = 'pending' WHERE summary = 'watch-beta';
            END`)
        }
        if (sweep) yield* awaitWithTimeout(worker.tick, "watch worker waited for the blocked provider")
        if (parent) {
          expect(yield* llm.calls).toBe(1)
          gate.resolve()
          yield* awaitWithTimeout(Fiber.join(parent), "parent task did not finish")
          if (steering) {
            for (const { watch } of sources) {
              const rows = yield* SessionWatchStore.deliveries(database, sessionID, watch.id)
              expect(rows[0]?.state).toBe("delivered")
            }
          }
        }
        yield* pollWithTimeout(
          Effect.gen(function* () {
            yield* worker.tick
            for (const { watch } of sources) {
              const rows = yield* SessionWatchStore.deliveries(database, sessionID, watch.id)
              if (rows[0]?.state !== "delivered") return undefined
            }
            return true
          }),
          "watch notifications were not delivered",
        )
        yield* runtime.waitForIdle(sessionID)
        const hits = yield* llm.hits
        const history = hits.map((hit) => messages(hit.body))
        if (idle) {
          expect(history).toHaveLength(1)
          expect(history[0].some((m) => m.role === "user" && m.content.includes("watch-alpha"))).toBe(true)
          return
        }
        expect(history).toHaveLength(steering ? 3 : 4)
        for (const [index, turn] of history.slice(0, 3).entries()) {
          expect(hits[index].body.model).toBe("test-model")
          expect(turn.some((m) => m.content.includes("parent-system-marker"))).toBe(true)
          expect(turn.filter((m) => m.role === "tool")).toHaveLength(index)
          for (const { summary } of sources) {
            const notifications = turn.filter((m) => m.content.includes(summary))
            if (!steering || index === 0) {
              expect(notifications).toHaveLength(0)
              continue
            }
            expect(notifications).toHaveLength(1)
            expect(notifications[0].role).toBe("user")
            expect(turn.indexOf(notifications[0])).toBeGreaterThan(turn.findIndex((m) => m.role === "tool"))
          }
        }
        const assistants = (yield* sessions.messages({ sessionID }))
          .map((m) => m.info)
          .filter((m) => m.role === "assistant")
        expect(assistants.slice(0, 3)).toMatchObject(
          ["tool-calls", "tool-calls", "stop"].map((finish) => ({
            parentID,
            agent: "build",
            providerID: "test",
            modelID: "test-model",
            variant: "high",
            finish,
          })),
        )
        if (steering) {
          const users = (yield* sessions.messages({ sessionID })).filter((m) => m.info.role === "user")
          expect(users.map((m) => m.info.id)).toEqual([parentID])
          expect(assistants[1].watchNotifications?.map((notice) => notice.synthetic)).toEqual([true, true])
          return
        }
        const terminal = history[3].findIndex((m) => m.role === "assistant" && m.content.includes("parent-terminal"))
        expect(terminal).toBeGreaterThanOrEqual(0)
        expect(history[3].findIndex((m) => m.role === "user" && m.content.includes("watch-alpha"))).toBeGreaterThan(
          terminal,
        )
      }).pipe(Effect.provide(context)),
    )
  })
}

it.live("busy steer delivers both completions after the first tool result without replacing the parent", () =>
  scenario("steer"),
)
for (const delivery of ["prompt", "auto"] as const) {
  it.live(`busy ${delivery} waits through both tool iterations until the parent stops`, () => scenario(delivery))
}
it.live("idle steer wakes the destination once", () => scenario("steer", true))
it.live("busy steer admits completions before the background sweep", () => scenario("steer", false, false))
