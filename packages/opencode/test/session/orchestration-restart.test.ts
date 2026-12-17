import { expect } from "bun:test"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { Context, Effect, Fiber, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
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
import { markPluginDependenciesReady } from "../fixture/plugin"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(Layer.mergeAll(TestLLMServer.layer, LayerNode.compile(CrossSpawnSpawner.node)))

for (const state of ["empty", "paused", "blocked"]) {
  it.live(
    `ordinary prompt after SQLite reopen ${state === "empty" ? "clears an empty queue's cancellation block" : `holds ${state} backlog until explicit resume`}`,
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        const directory = yield* tmpdirScoped({
          git: true,
          config: { ...testProviderConfig(llm.url), model: "test/test-model", snapshot: false },
        })
        const filename = path.join(yield* tmpdirScoped(), "restart.db")
        const open = <A, E, R>(run: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const runtime = RuntimeLifecycle.make({ lineage: "queue-restart" }, yield* Effect.scope)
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
                [[Database.node, Database.layerFromPath(filename)]],
              ).pipe(Layer.provide(Layer.succeed(RuntimeLifecycle.Service)(runtime))),
            )
            runtime.bindDatabase(Context.get(context, Database.Service))
            const store = Context.get(context, InstanceStore.Service)
            return yield* store.provide(
              { directory },
              run.pipe(Effect.provide(context), Effect.provideService(RuntimeLifecycle.Service, runtime)),
            )
          }).pipe(Effect.scoped)

        const held = {
          paused: state === "paused",
          blocked: state !== "paused",
          items: state === "empty" ? [] : [{ id: "backlog", state: "pending" }],
        }
        const watchID = randomUUID()
        const { sessionID, source } = yield* open(
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const prompt = yield* SessionPrompt.Service
            const queue = yield* SessionQueue.Service
            const chat = yield* sessions.create({ title: "before restart", agent: "build" })
            const source = state === "empty" ? yield* sessions.create({ title: "worker", agent: "build" }) : undefined
            if (source) {
              const database = yield* Database.Service
              yield* SessionWatchStore.create(database, {
                id: watchID,
                owner: chat.id,
                source: source.id,
                destination: chat.id,
                events: ["completed"],
                mode: "once",
                delivery: "auto",
                limit: 8,
              })
            }
            const gate = Promise.withResolvers<void>()
            yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
            yield* llm.hold("unfinished", gate.promise)
            const run = yield* prompt
              .prompt({ sessionID: chat.id, parts: [{ type: "text", text: "before restart" }] })
              .pipe(Effect.forkScoped)
            yield* awaitWithTimeout(llm.wait(1), "initial prompt never reached provider", "10 seconds")
            if (state !== "empty") {
              const queued = yield* queue.enqueue(chat.id, {
                id: "backlog",
                payload: {
                  kind: "prompt",
                  agent: "build",
                  model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
                  parts: [{ type: "text", text: "queued before restart" }],
                },
              })
              if (state === "paused")
                yield* prompt.queueUpdate(chat.id, {
                  revision: queued.revision,
                  mutation: { action: "pause", paused: true },
                })
            }
            yield* prompt.cancel(chat.id)
            gate.resolve()
            yield* Fiber.await(run)
            if (state === "paused") yield* queue.unblock(chat.id)
            expect(yield* queue.list(chat.id)).toMatchObject(held)
            return { sessionID: chat.id, source: source?.id }
          }),
        )

        yield* open(
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const prompt = yield* SessionPrompt.Service
            const queue = yield* SessionQueue.Service
            const runtime = yield* RuntimeLifecycle.Service
            expect(yield* queue.list(sessionID)).toMatchObject(held)
            const history = yield* sessions.messages({ sessionID })
            expect(history.some((m) => m.info.role === "user")).toBe(true)
            yield* llm.text("ordinary reply")
            const reply = yield* prompt.prompt({ sessionID, parts: [{ type: "text", text: "after restart" }] })
            expect(reply.parts).toContainEqual(expect.objectContaining({ type: "text", text: "ordinary reply" }))
            yield* runtime.waitForIdle(sessionID)
            expect(yield* llm.calls).toBe(2)
            if (state !== "empty") {
              const snapshot = yield* queue.list(sessionID)
              expect(snapshot).toMatchObject(held)
              yield* llm.text("queued reply")
              yield* prompt.queueUpdate(sessionID, {
                revision: snapshot.revision,
                mutation: { action: "pause", paused: false },
              })
              yield* awaitWithTimeout(llm.wait(3), "resume did not drain backlog", "10 seconds")
              yield* runtime.waitForIdle(sessionID)
              expect(yield* llm.calls).toBe(3)
            } else {
              if (!source) throw new Error("missing watch source")
              expect(yield* queue.list(sessionID)).toMatchObject({ paused: false, blocked: false, items: [] })
              const database = yield* Database.Service
              const store = yield* InstanceStore.Service
              const agents = yield* Agent.Service
              const worker = SessionWatch.engine({ database, store, agents, runtime, prompt, queue })
              expect((yield* SessionWatchStore.get(database, sessionID, watchID)).accepted).toBe(0)
              yield* llm.text("worker finished")
              yield* prompt.prompt({ sessionID: source, parts: [{ type: "text", text: "finish the task" }] })
              yield* runtime.waitForIdle(source)
              expect((yield* SessionWatchStore.get(database, sessionID, watchID)).accepted).toBe(1)
              yield* llm.text("watch handled")
              yield* pollWithTimeout(
                Effect.gen(function* () {
                  yield* worker.tick
                  const rows = yield* SessionWatchStore.deliveries(database, sessionID, watchID)
                  return rows[0]?.state === "delivered" ? true : undefined
                }),
                "persisted watch did not wake the reopened session",
              )
              yield* runtime.waitForIdle(sessionID)
              expect(yield* llm.calls).toBe(4)

              const registry = yield* ToolRegistry.Service
              const tool = (yield* registry.all()).find((item) => item.id === "session_control")
              if (!tool) throw new Error("session_control is not registered")
              const caller = yield* sessions.create({ title: "controller" })
              const control = "summarize the results"
              yield* llm.text("control answered")
              const result = yield* tool.execute(
                { action: "prompt", sessionID, prompt: control, requestID: randomUUID() },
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
              yield* awaitWithTimeout(llm.wait(5), "control prompt did not wake the reopened session", "10 seconds")
              yield* runtime.waitForIdle(sessionID)
              yield* worker.tick
              yield* runtime.waitForIdle(sessionID)
              const rows = yield* SessionWatchStore.deliveries(database, sessionID, watchID)
              expect(rows).toHaveLength(1)
              expect(rows[0].state).toBe("delivered")
              const messages = yield* sessions.messages({ sessionID })
              for (const turn of [
                { input: `watch: ${watchID}`, reply: "watch handled" },
                { input: control, reply: "control answered" },
              ]) {
                const inputs = messages.filter(
                  (m) => m.info.role === "user" && m.parts.some((p) => p.type === "text" && p.text.includes(turn.input)),
                )
                expect(inputs).toHaveLength(1)
                const responses = messages.filter(
                  (m) => m.info.role === "assistant" && m.info.parentID === inputs[0].info.id,
                )
                expect(responses).toHaveLength(1)
                expect(responses[0].parts).toContainEqual(expect.objectContaining({ type: "text", text: turn.reply }))
              }
              expect(yield* llm.calls).toBe(5)
            }
            expect(yield* queue.list(sessionID)).toMatchObject({ paused: false, blocked: false, items: [] })
          }),
        )
      }),
    30_000,
  )
}

it.live(
  "pending watch events and accepted control input survive real process restarts without duplicate execution",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const home = yield* tmpdirScoped()
      const directory = yield* tmpdirScoped({
        git: true,
        config: { ...testProviderConfig(llm.url), model: "test/test-model", snapshot: false },
      })
      yield* llm.text("control recovered")
      yield* llm.text("watch recovered")
      for (const phase of ["seed", "replay", "replay"]) {
        const result = yield* child(directory, home, phase)
        expect(result).toMatchObject({ code: 0 })
      }
      expect(yield* llm.calls).toBe(2)
    }),
  30_000,
)

it.live(
  "managed profiles hide orchestration tools and reject direct execution before any session mutation",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ git: true })
      const home = yield* tmpdirScoped()
      expect(yield* child(directory, home, "managed")).toMatchObject({ code: 0 })
    }),
  30_000,
)

it.live(
  "restart fixtures finish dependencies without background catalog or package-registry requests",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const requests: string[] = []
      const network = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
              requests.push(new URL(request.url).pathname)
              return Response.json({})
            },
          }),
        ),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const home = yield* tmpdirScoped()
      const directory = yield* tmpdirScoped({
        git: true,
        config: { ...testProviderConfig(llm.url), model: "test/test-model", snapshot: false },
      })
      expect(yield* child(directory, home, "seed", network.url.toString())).toMatchObject({ code: 0 })
      expect(requests).toEqual([])
      expect(yield* llm.calls).toBe(0)
    }),
  30_000,
)

const child = (directory: string, home: string, phase: string, networkURL?: string) =>
  Effect.promise(async () => {
    await markPluginDependenciesReady(path.join(home, "config", "opencode"))
    const child = Bun.spawn(["bun", "run", "./test/session/fixtures/session-orchestration.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: home,
        OPENCODE_TEST_HOME: home,
        XDG_DATA_HOME: path.join(home, "data"),
        XDG_CONFIG_HOME: path.join(home, "config"),
        XDG_CACHE_HOME: path.join(home, "cache"),
        XDG_STATE_HOME: path.join(home, "state"),
        OPENCODE_DISABLE_FFF: "1",
        OPENCODE_DB: path.join(home, "restart.db"),
        OPENCODE_MODELS_URL: networkURL ?? process.env.OPENCODE_MODELS_URL,
        npm_config_registry: networkURL ?? process.env.npm_config_registry,
        // The explicit model snapshot needs no network refresh during restart probes.
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        TEST_DIRECTORY: directory,
        TEST_PHASE: phase,
        OPENCODE_MANAGED_PROFILE: phase === "managed" ? "1" : undefined,
        OPENCODE_MANAGED_WORKSPACE: phase === "managed" ? directory : undefined,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(stdout, stderr).toContain(`orchestration-fixture-closed ${phase}`)
    return { code, stdout, stderr }
  })
