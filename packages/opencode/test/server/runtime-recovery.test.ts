import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { describe, expect } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { MessageTable } from "@opencode-ai/core/session/sql"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { sql } from "drizzle-orm"
import { Context, Deferred, Effect, Layer, Logger, References } from "effect"
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { AppNodeBuilderV1 } from "../../src/effect/app-node-builder-v1"
import { AppRuntime } from "../../src/effect/app-runtime"
import { InstanceStore } from "../../src/project/instance-store"
import { Project } from "../../src/project/project"
import { ServerRecovery } from "../../src/server/recovery"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { RuntimeLifecycle } from "../../src/server/runtime-lifecycle"
import { MessageID, PartID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { SessionRunState } from "../../src/session/run-state"
import { SessionPrompt } from "../../src/session/prompt"
import { tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(Layer.mergeAll(TestLLMServer.layer, LayerNode.compile(CrossSpawnSpawner.node)))
const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }

describe("startup recovery workload", () => {
  it.live(
    "does not repeatedly traverse held trees for settled history",
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped({ git: true })
        const benchmark = process.env.OPENCODE_STARTUP_RECOVERY_BENCHMARK === "1"
        const settled = benchmark ? 400 : 40
        const descendants = benchmark ? 400 : 80
        const history = benchmark ? 4_000 : 400
        const lineage = randomUUID()
        const runtime = RuntimeLifecycle.make({ lineage, startupRecovery: true }, yield* Effect.scope)
        const app = AppNodeBuilderV1.build(
          LayerNode.group([
            Session.node,
            Database.node,
            InstanceStore.node,
            Project.node,
            SessionProjector.node,
            SessionPrompt.node,
          ]),
        ).pipe(Layer.provide(Layer.succeed(RuntimeLifecycle.Service)(runtime)))
        const context = yield* Layer.build(app)
        const database = Context.get(context, Database.Service)
        const sessions = Context.get(context, Session.Service)
        const store = Context.get(context, InstanceStore.Service)
        const fresh = yield* store.provide(
          { directory },
          Effect.gen(function* () {
            const root = yield* sessions.create({ title: "held root" })
            yield* database.db.run(sql`
            INSERT INTO session_handoff_root (session_id, reservation, state, user_message_id, enrolled_request_id)
            VALUES (${root.id}, 'generation-1', 'terminal', 'user-1', 'request-1'),
                   (${root.id}, 'generation-2', 'active', 'user-2', 'request-2')
          `)
            yield* database.db.run(sql`
            WITH RECURSIVE numbers(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < ${descendants})
            INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
            SELECT 'ses_held_' || n, project_id, CASE WHEN n <= ${descendants / 2} THEN ${root.id}
                   ELSE 'ses_held_' || (n - ${descendants / 2}) END,
                   'held', directory, 'held', version, time_created, time_updated
            FROM session, numbers WHERE id = ${root.id}
          `)
            yield* database.db.run(sql`
            WITH RECURSIVE numbers(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < ${history})
            INSERT INTO message (id, session_id, time_created, time_updated, data)
            SELECT 'msg_history_' || n, ${root.id}, n, n,
                   json_object('role', 'assistant', 'parentID', 'user-1') FROM numbers
          `)
            yield* database.db.run(sql`
            INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
            SELECT id, id, session_id, time_created, time_updated,
              json_object('type','tool','tool','bash','state',json_object('status','completed','output',hex(zeroblob(1024))))
            FROM message WHERE session_id = ${root.id}
          `)
            for (let i = 0; i < settled; i++) {
              const parent = yield* sessions.create({ title: `settled parent ${i}` })
              const child = yield* sessions.create({ title: `settled child ${i}`, parentID: parent.id })
              const user = yield* sessions.updateMessage({
                id: MessageID.ascending(),
                sessionID: parent.id,
                role: "user",
                agent: "general",
                model,
                time: { created: Date.now() },
              })
              const assistant = yield* sessions.updateMessage({
                id: MessageID.ascending(),
                sessionID: parent.id,
                role: "assistant",
                parentID: user.id,
                mode: "general",
                agent: "general",
                path: { cwd: directory, root: directory },
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                modelID: model.modelID,
                providerID: model.providerID,
                finish: "tool-calls",
                time: { created: Date.now(), completed: Date.now() },
              })
              const callID = `settled-${i}`
              yield* sessions.updatePart({
                id: PartID.ascending(),
                messageID: assistant.id,
                sessionID: parent.id,
                type: "tool",
                tool: "task",
                callID,
                state: {
                  status: "completed",
                  input: { prompt: "task" },
                  output: "done",
                  title: "task",
                  metadata: { sessionId: child.id },
                  time: { start: 1, end: 2 },
                },
              })
              yield* database.db.run(sql`
              INSERT INTO runtime_execution (id, session_id, directory, owner_lineage, owner_instance, fence, state,
                desired_active, parent_session_id, parent_message_id, parent_call_id, parent_mode, time_created, time_updated)
              VALUES (${child.id}, ${child.id}, ${directory}, ${lineage}, 'dead', 1, 'completed', 1,
                ${parent.id}, ${assistant.id}, ${callID}, 'foreground', 1, 1)
            `)
            }
            return yield* sessions.create({ title: "waiting for startup" })
          }),
        )
        let scopes = 0
        let completedScanStarted = false
        let hostServiced = false
        let hostServicedDuringScan = false
        let settlementReads = 0
        const counted = new Proxy(database.db, {
          get(target, property, receiver) {
            if (property === "all")
              return (query: Parameters<typeof target.all>[0]) => {
                if (JSON.stringify(query).includes("AND parent_mode =")) {
                  completedScanStarted = true
                  setImmediate(() => {
                    hostServiced = true
                  })
                }
                return target.all(query)
              }
            if (property === "select")
              return (fields?: Parameters<typeof target.select>[0]) => {
                if (completedScanStarted && scopes === 1 && fields?.id === MessageTable.id) {
                  settlementReads++
                  if (settlementReads > 1 && hostServiced) hostServicedDuringScan = true
                }
                return fields ? target.select(fields) : target.select()
              }
            if (property !== "transaction") return Reflect.get(target, property, receiver)
            return (
              callback: Parameters<typeof target.transaction>[0],
              options: Parameters<typeof target.transaction>[1],
            ) =>
              target.transaction(
                (tx) =>
                  callback(
                    new Proxy(tx, {
                      get(txTarget, key, txReceiver) {
                        if (key !== "all") return Reflect.get(txTarget, key, txReceiver)
                        return (query: Parameters<typeof txTarget.all>[0]) => {
                          if (JSON.stringify(query).includes("metadata_edges(parent, child)")) scopes++
                          return txTarget.all(query)
                        }
                      },
                    }),
                  ),
                options,
              )
          },
        })
        const recoveryContext = Context.add(
          Context.add(context, Database.Service, { db: counted }),
          RuntimeLifecycle.Service,
          runtime,
        )
        const recovery = Context.get(
          yield* Layer.build(ServerRecovery.layer).pipe(Effect.provide(recoveryContext)),
          ServerRecovery.Service,
        )
        const requested = yield* Deferred.make<void>()
        const admitted = yield* Deferred.make<void>()
        yield* Effect.gen(function* () {
          yield* Deferred.succeed(requested, undefined)
          const lease = yield* runtime.admit({ sessionID: fresh.id, directory })
          yield* runtime.release(fresh.id, lease.fence)
          yield* Deferred.succeed(admitted, undefined)
        }).pipe(Effect.forkChild)
        yield* Deferred.await(requested)
        const start = performance.now()
        if (benchmark) {
          let last = start
          let gap = 0
          const timer = setInterval(() => {
            const now = performance.now()
            gap = Math.max(gap, now - last)
            last = now
          }, 10)
          yield* recovery.initialize.pipe(
            Effect.provideService(
              References.CurrentLoggers,
              new Set([Logger.make((entry) => console.log(entry.message))]),
            ),
            Effect.provideService(References.MinimumLogLevel, "Info"),
            Effect.ensuring(Effect.sync(() => clearInterval(timer))),
          )
          gap = Math.max(gap, performance.now() - last)
          console.log(
            `startup recovery workload: ${(performance.now() - start).toFixed(1)}ms, ${scopes} graph-scope queries, ${gap.toFixed(1)}ms max timer gap, host serviced during scan: ${hostServicedDuringScan}`,
          )
        } else yield* recovery.initialize
        expect({ scopes, hostServicedDuringScan }).toEqual({ scopes: 2, hostServicedDuringScan: true })
        expect(settlementReads).toBe(settled)
        expect(
          yield* database.db.get<{ count: number }>(
            sql`SELECT count(*) AS count FROM runtime_execution WHERE state = 'completed'`,
          ),
        ).toEqual({ count: settled })
        expect(
          yield* database.db.all<{ reservation: string; count: number }>(sql`
            SELECT reservation, count(*) AS count FROM session_handoff_recovery_hold
            WHERE reservation IN ('generation-1', 'generation-2') GROUP BY reservation ORDER BY reservation
          `),
        ).toEqual([
          { reservation: "generation-1", count: descendants + 1 },
          { reservation: "generation-2", count: descendants + 1 },
        ])
        expect(yield* Deferred.isDone(admitted)).toBe(false)
        yield* runtime.finishStartupRecovery()
        yield* Deferred.await(admitted)
      }),
    120_000,
  )
})

describe("foreground Task settlement linkage", () => {
  for (const scenario of [
    "repair",
    "success",
    "historical-result",
    "ambiguous-result",
    "terminal",
    "missing",
    "tuple",
    "parent-tuple",
    "message-tuple",
    "child-parent",
    "background",
    "input-background",
    "no-task-id",
    "task-id",
    "metadata",
    "metadata-id",
    "metadata-message",
    "empty-id",
    "null-id",
    "placement",
    "result",
    "cancelled",
  ] as const) {
    it.live(scenario, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped({ git: true })
        const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope)
        const context = yield* Layer.build(
          AppNodeBuilderV1.build(
            LayerNode.group([Session.node, Database.node, InstanceStore.node, SessionProjector.node]),
          ).pipe(Layer.provide(Layer.succeed(RuntimeLifecycle.Service)(runtime))),
        )
        const database = Context.get(context, Database.Service)
        const sessions = Context.get(context, Session.Service)
        const store = Context.get(context, InstanceStore.Service)
        yield* store.provide(
          { directory },
          Effect.gen(function* () {
            const parent = yield* sessions.create({ title: "parent" })
            const child = yield* sessions.create({
              title: "child",
              parentID: parent.id,
              metadata: { task: { parentCallID: "historical" } },
            })
            const user = yield* sessions.updateMessage({
              id: MessageID.ascending(),
              sessionID: parent.id,
              role: "user",
              agent: "general",
              model,
              time: { created: Date.now() },
            })
            const assistant = yield* sessions.updateMessage({
              id: MessageID.ascending(),
              sessionID: parent.id,
              role: "assistant",
              parentID: user.id,
              mode: "general",
              agent: "general",
              path: { cwd: directory, root: directory },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.modelID,
              providerID: model.providerID,
              time: { created: Date.now() },
            })
            const callID = "current-call"
            const partID = PartID.ascending()
            const taskInput = {
              task_id: scenario === "task-id" ? "other" : scenario === "no-task-id" ? undefined : child.id,
              prompt: "current task",
              command: "review",
              ...(scenario === "input-background" ? { background: true } : {}),
            }
            const metadata =
              scenario === "metadata"
                ? { parentCallID: "wrong" }
                : scenario === "metadata-id"
                  ? { sessionId: parent.id }
                  : scenario === "metadata-message"
                    ? { parentMessageID: user.id }
                    : scenario === "empty-id"
                      ? { sessionId: "" }
                      : scenario === "null-id"
                        ? { sessionId: null }
                        : undefined
            yield* sessions.updatePart({
              id: partID,
              messageID: assistant.id,
              sessionID: parent.id,
              type: "tool",
              tool: "task",
              callID,
              state:
                scenario === "terminal"
                  ? {
                      status: "completed",
                      input: taskInput,
                      output: "existing",
                      title: "task",
                      metadata: metadata ?? {},
                      time: { start: 1, end: 2 },
                    }
                  : { status: "running", input: taskInput, metadata, time: { start: 1 } },
            })
            const now = Date.now()
            const childPrompt = yield* sessions.updateMessage({
              id: MessageID.ascending(),
              sessionID: child.id,
              role: "user",
              agent: "general",
              model,
              time: { created: scenario === "historical-result" ? 0 : scenario === "ambiguous-result" ? 1 : now },
            })
            yield* sessions.updatePart({
              id: PartID.ascending(),
              sessionID: child.id,
              messageID: childPrompt.id,
              type: "text",
              text: "current task",
            })
            if (scenario !== "missing")
              yield* database.db.run(sql`
            INSERT INTO runtime_execution (id, session_id, directory, owner_lineage, owner_instance, fence, state,
              desired_active, parent_session_id, parent_message_id, parent_call_id, parent_mode, time_created, time_updated)
            VALUES (${child.id}, ${child.id}, ${scenario === "placement" ? "/wrong" : directory}, ${"test"}, ${"test"}, 1,
              ${"completed"}, 1, ${scenario === "parent-tuple" ? child.id : parent.id},
              ${scenario === "message-tuple" ? user.id : assistant.id}, ${scenario === "tuple" ? "wrong" : callID},
              ${scenario === "background" ? "background" : "foreground"}, ${now}, ${now})
           `)
            if (scenario === "child-parent")
              yield* database.db.run(sql`UPDATE session SET parent_id = NULL WHERE id = ${child.id}`)
            if (scenario === "cancelled")
              yield* database.db.run(sql`
            INSERT INTO runtime_execution (id, session_id, directory, owner_lineage, owner_instance, fence, state,
              desired_active, time_created, time_updated)
            VALUES (${parent.id}, ${parent.id}, ${directory}, ${"test"}, ${"test"}, 1, ${"cancelled"}, 0, ${now}, ${now})
          `)
            const record = {
              sessionID: child.id,
              parentSessionID: parent.id,
              parentMessageID: assistant.id,
              parentCallID: callID,
            }
            const result =
              scenario === "result"
                ? { info: assistant, parts: [] }
                : scenario === "success" || scenario === "historical-result" || scenario === "ambiguous-result"
                  ? {
                      info: {
                        ...assistant,
                        sessionID: child.id,
                        parentID: childPrompt.id,
                        finish: "stop",
                        time: { created: now, completed: now },
                      },
                      parts: [],
                    }
                  : undefined
            expect(yield* ServerRecovery.foregroundSettlementComplete({ database, record })).toBe(false)
            yield* ServerRecovery.settleForeground({ database, sessions, record, result })
            const once = yield* sessions.messages({ sessionID: parent.id })
            yield* ServerRecovery.settleForeground({ database, sessions, record, result })
            const messages = yield* sessions.messages({ sessionID: parent.id })
            expect(messages).toEqual(once)
            expect((yield* sessions.get(child.id)).metadata?.task?.parentCallID).toBe("historical")
            const part = messages
              .find((message) => message.info.id === assistant.id)
              ?.parts.find((item) => item.id === partID)
            if (!part || part.type !== "tool") throw new Error("missing task")
            if (
              scenario === "repair" ||
              scenario === "terminal" ||
              scenario === "success" ||
              scenario === "historical-result" ||
              scenario === "ambiguous-result"
            ) {
              expect(part.state.status).toBe(scenario === "terminal" || scenario === "success" ? "completed" : "error")
              if (part.state.status !== "error" && part.state.status !== "completed")
                throw new Error("task not settled")
              expect(part.state.metadata).toMatchObject({
                sessionId: child.id,
                parentSessionId: parent.id,
                parentMessageID: assistant.id,
                parentCallID: callID,
              })
              expect(yield* ServerRecovery.foregroundSettlementComplete({ database, record })).toBe(true)
              expect(messages.filter((message) => message.info.id === `msg_task_summary_${callID}`)).toHaveLength(1)
            } else {
              expect(part.state.status).toBe("running")
              expect(yield* ServerRecovery.foregroundSettlementComplete({ database, record })).toBe(false)
            }
          }),
        )
      }),
    )
  }
})

describe("HTTP startup recovery", () => {
  for (const scenario of [
    "recovered",
    "foreground",
    "cancel",
    "task",
    "task-resume",
    "task-resume-unsaved",
    "task-cancel",
    "task-reuse-cancel",
  ] as const) {
    const cancelledTask = scenario === "task-cancel" || scenario === "task-reuse-cancel"
    const resumedTask = scenario === "task-resume" || scenario === "task-resume-unsaved"
    it.live(
      scenario === "task-cancel"
        ? "settles a reconstructed foreground Task when its empty child is stopped during prompt preparation"
        : scenario === "task-reuse-cancel"
          ? "does not deliver a reused child's previous answer when reconstructed prompt preparation is stopped"
          : scenario === "task-resume-unsaved"
            ? "does not deliver a reused child's previous answer when its newly admitted prompt was never saved"
            : `${scenario} nested no-reply notification`,
      () =>
        Effect.gen(function* () {
          const previous = RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable()
          yield* Effect.addFinalizer(() => Effect.sync(() => RuntimeLifecycle.setCurrent(previous)))
          RuntimeLifecycle.setCurrent(RuntimeLifecycle.unavailable())
          // Reproduce CLI prewarming, but never use this unrelated graph for the test server.
          yield* Effect.promise(() => AppRuntime.runPromise(SessionPrompt.Service.use(() => Effect.void)))
          const llm = yield* TestLLMServer
          const directory = yield* tmpdirScoped({
            git: true,
            config: { ...testProviderConfig(llm.url), model: "test/test-model" },
          })
          const entered = yield* Deferred.make<void>()
          const nestedFinished = yield* Deferred.make<void>()
          const releaseGate = yield* Deferred.make<void>()
          const releaseTurn = Promise.withResolvers<void>()
          const releaseChild = Promise.withResolvers<void>()
          yield* Effect.addFinalizer(() => Deferred.succeed(releaseGate, undefined).pipe(Effect.asVoid))
          yield* Effect.addFinalizer(() => Effect.sync(() => releaseTurn.resolve()))
          yield* Effect.addFinalizer(() => Effect.sync(() => releaseChild.resolve()))
          const gateContext = yield* Layer.build(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 }))
          const gate = Context.get(gateContext, HttpServer.HttpServer)
          yield* gate.serve(
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest
              if (request.url === "/finished") {
                yield* Deferred.succeed(nestedFinished, undefined)
                return HttpServerResponse.empty()
              }
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(releaseGate)
              return HttpServerResponse.empty()
            }),
          )
          const lineage = randomUUID()
          const runtime = RuntimeLifecycle.make({ lineage, startupRecovery: true }, yield* Effect.scope)
          const app = AppNodeBuilderV1.build(
            LayerNode.group([
              Session.node,
              Database.node,
              InstanceStore.node,
              SessionRunState.node,
              SessionPrompt.node,
            ]),
          ).pipe(Layer.provide(Layer.succeed(RuntimeLifecycle.Service)(runtime)))
          const routes = HttpApiApp.createRoutes(undefined, runtime)
          // All listener services, including recovery and HTTP handlers, share one fresh memo map.
          const serverContext = yield* Layer.build(
            HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
              Layer.provideMerge(app),
              Layer.provide(layerWebSocketConstructorGlobal),
              Layer.provideMerge(NodeHttpServer.layerTest),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Effect.provide(HttpApiApp.context))
          yield* Effect.addFinalizer(() => Deferred.succeed(releaseGate, undefined).pipe(Effect.asVoid))
          yield* Effect.addFinalizer(() => Effect.sync(() => releaseTurn.resolve()))
          yield* Effect.addFinalizer(() => Effect.sync(() => releaseChild.resolve()))
          const database = Context.get(serverContext, Database.Service)
          const sessions = Context.get(serverContext, Session.Service)
          const store = Context.get(serverContext, InstanceStore.Service)
          const recovery = Context.get(serverContext, ServerRecovery.Service)
          const server = Context.get(serverContext, HttpServer.HttpServer)
          const baseUrl = HttpServer.formatAddress(server.address)
          const sdk = createOpencodeClient({ baseUrl, directory })
          yield* Effect.promise(async () => {
            const plugins = path.join(directory, ".opencode", "plugin")
            await mkdir(plugins, { recursive: true })
            await Bun.write(
              path.join(plugins, "nested.js"),
              `
import { createOpencodeClient } from ${JSON.stringify(import.meta.resolve("@opencode-ai/sdk"))}
export default async ({ directory }) => {
  const client = createOpencodeClient({ baseUrl: ${JSON.stringify(baseUrl)}, directory })
  return {
    "chat.message": async (_input, output) => {
      if (output.parts.some(part => part.type === "text" && ((${scenario === "cancel"} && part.text === "nested notification") || (${cancelledTask} && part.text === "perform child task"))))
        await fetch(${JSON.stringify(HttpServer.formatAddress(gate.address))})
    },
    tool: { nested: {
      description: "Send a notification to the current session",
      args: {},
      async execute(_args, context) {
        try {
          const result = await client.session.prompt({
            path: { id: context.sessionID },
            body: { noReply: true, agent: "build", parts: [{ type: "text", text: "nested notification" }] },
            throwOnError: true,
          })
          if (result.error) throw new Error(JSON.stringify(result.error))
          return "notification delivered"
        } finally {
          await fetch(${JSON.stringify(HttpServer.formatAddress(gate.address) + "/finished")})
        }
      },
    } },
  }
}
`,
            )
          })
          const session = yield* store.provide(
            { directory },
            sessions.create({
              title: "Recovery fixture",
              permission: [{ permission: "*", pattern: "*", action: "allow" }],
            }),
          )
          const child =
            scenario === "task" || resumedTask || cancelledTask
              ? yield* store.provide(
                  { directory },
                  sessions.create({
                    title: "Task child",
                    parentID: session.id,
                    agent: "general",
                    ...(resumedTask ? { metadata: { task: { parentCallID: "historical-call" } } } : {}),
                  }),
                )
              : undefined
          if (child && (scenario === "task-reuse-cancel" || scenario === "task-resume-unsaved"))
            yield* store.provide(
              { directory },
              Effect.gen(function* () {
                const user = yield* sessions.updateMessage({
                  id: MessageID.ascending(),
                  sessionID: child.id,
                  role: "user",
                  agent: "general",
                  model,
                  time: { created: Date.now() },
                })
                const assistant = yield* sessions.updateMessage({
                  id: MessageID.ascending(),
                  sessionID: child.id,
                  role: "assistant",
                  parentID: user.id,
                  mode: "general",
                  agent: "general",
                  path: { cwd: directory, root: directory },
                  cost: 0,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                  modelID: model.modelID,
                  providerID: model.providerID,
                  time: { created: Date.now(), completed: Date.now() },
                  finish: "stop",
                })
                yield* sessions.updatePart({
                  id: PartID.ascending(),
                  messageID: assistant.id,
                  sessionID: child.id,
                  type: "text",
                  text: "previous task answer",
                })
              }),
            )
          const childMessageID = MessageID.ascending()
          const parentMessageID = MessageID.ascending()
          const taskPartID = PartID.ascending()
          const callID = "call_reconstructed_task"
          if (scenario !== "foreground") {
            yield* store.provide(
              { directory },
              Effect.gen(function* () {
                const message = yield* sessions.updateMessage({
                  id: MessageID.ascending(),
                  sessionID: session.id,
                  role: "user",
                  agent: "build",
                  model,
                  time: { created: Date.now() },
                })
                yield* sessions.updatePart({
                  id: PartID.ascending(),
                  messageID: message.id,
                  sessionID: session.id,
                  type: "text",
                  text: "initial request",
                })
                if (child) {
                  yield* sessions.updateMessage({
                    id: parentMessageID,
                    sessionID: session.id,
                    role: "assistant",
                    parentID: message.id,
                    mode: "build",
                    agent: "build",
                    path: { cwd: directory, root: directory },
                    cost: 0,
                    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                    modelID: model.modelID,
                    providerID: model.providerID,
                    time: { created: Date.now() },
                  })
                  yield* sessions.updatePart({
                    id: taskPartID,
                    messageID: parentMessageID,
                    sessionID: session.id,
                    type: "tool",
                    tool: "task",
                    callID,
                    state: {
                      status: "running",
                      input: {
                        prompt: "perform child task",
                        description: "review",
                        subagent_type: "general",
                        command: "review",
                        ...(resumedTask ? { task_id: child.id } : {}),
                      },
                      metadata: resumedTask
                        ? undefined
                        : {
                            sessionId: child.id,
                            parentSessionId: session.id,
                            parentMessageID,
                            parentCallID: callID,
                            messageID: childMessageID,
                            model,
                            inheritVariant: true,
                          },
                      time: { start: Date.now() },
                    },
                  })
                }
              }),
            )
            const abandoned = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, yield* Effect.scope, database)
            yield* abandoned.admit({ sessionID: session.id, directory })
            if (child && resumedTask) {
              // The resumed child was already admitted before the crash, but its parent lost SDK metadata.
              if (scenario === "task-resume")
                yield* store.provide(
                  { directory },
                  Effect.gen(function* () {
                    yield* sessions.updateMessage({
                      id: childMessageID,
                      sessionID: child.id,
                      role: "user",
                      agent: "general",
                      model,
                      time: { created: Date.now() },
                    })
                    yield* sessions.updatePart({
                      id: PartID.ascending(`prt_task_recovery_${childMessageID}_0`),
                      messageID: childMessageID,
                      sessionID: child.id,
                      type: "text",
                      text: "perform child task",
                    })
                  }),
                )
              yield* abandoned.admit({
                sessionID: child.id,
                directory,
                parentSessionID: session.id,
                parentMessageID,
                parentCallID: callID,
                parentMode: "foreground",
              })
              yield* database.db.run(
                sql`UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${child.id}`,
              )
            }
            yield* database.db.run(
              sql`UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${session.id}`,
            )
          }
          if (child) {
            if (!resumedTask)
              expect(
                yield* database.db.get(sql`SELECT session_id FROM runtime_execution WHERE session_id = ${child.id}`),
              ).toBeUndefined()
            if (cancelledTask || scenario === "task-resume-unsaved")
              yield* llm.push(reply().text("parent continued").wait(releaseTurn.promise).stop())
            else
              yield* llm.push(
                reply().text("child completed").wait(releaseChild.promise).stop(),
                reply().text("parent continued").wait(releaseTurn.promise).stop(),
              )
          } else {
            yield* llm.push(reply().tool("nested", {}), reply().text("continued").wait(releaseTurn.promise).stop())
          }
          yield* recovery.initialize
          yield* runtime.finishStartupRecovery()
          const visible = yield* Effect.promise(() => sdk.session.get({ sessionID: session.id }))
          expect(visible.response.status).toBe(200)
          if (child && (cancelledTask || scenario === "task-resume-unsaved")) {
            if (cancelledTask)
              yield* awaitWithTimeout(
                Deferred.await(entered),
                "child prompt preparation did not reach the plugin gate",
                "10 seconds",
              )
            const history = yield* Effect.promise(() => sdk.session.messages({ sessionID: child.id }))
            expect(history.response.status).toBe(200)
            expect(history.data).toHaveLength(scenario === "task-cancel" ? 0 : 2)
            expect(history.data?.some((message) => message.info.id === childMessageID)).toBe(false)
            if (cancelledTask) {
              expect(yield* llm.calls).toBe(0)
              const beforeStop = yield* Effect.promise(() => sdk.session.messages({ sessionID: session.id }))
              const running = beforeStop.data
                ?.flatMap((message) => message.parts)
                .find((part) => part.id === taskPartID)
              expect(running?.type === "tool" && running.state.status).toBe("running")
              const stopped = yield* awaitWithTimeout(
                Effect.promise(() => sdk.session.abort({ sessionID: child.id })),
                "child abort blocked on prompt preparation",
                "10 seconds",
              )
              expect(stopped.response.status).toBe(200)
              expect(
                yield* database.db.get(
                  sql`SELECT state, desired_active FROM runtime_execution WHERE session_id = ${child.id}`,
                ),
              ).toEqual({ state: "cancelled", desired_active: 0 })
            }
            const childMessages = yield* Effect.promise(() => sdk.session.messages({ sessionID: child.id }))
            expect(childMessages.data).toEqual(history.data)
            yield* awaitWithTimeout(llm.wait(1), "parent did not continue after child cancellation", "10 seconds")
            const parentMessages = yield* Effect.promise(() => sdk.session.messages({ sessionID: session.id }))
            expect(parentMessages.response.status).toBe(200)
            expect(parentMessages.data?.filter((message) => message.info.id === parentMessageID)).toHaveLength(1)
            const original = parentMessages.data?.find((message) => message.info.id === parentMessageID)
            expect(original?.info.role === "assistant" && original.info.finish).toBe("tool-calls")
            expect(original?.info.role === "assistant" && original.info.time.completed).toBeNumber()
            const task = original?.parts.filter((part) => part.type === "tool" && part.id === taskPartID)
            expect(task).toHaveLength(1)
            expect(task?.[0]?.type === "tool" && task[0].state).toMatchObject({
              status: "error",
              metadata: { sessionId: child.id },
            })
            if (task?.[0]?.type !== "tool" || task[0].state.status !== "error")
              return yield* Effect.die("Cancelled Task did not settle")
            expect(task[0].state.error.toLowerCase()).toContain(cancelledTask ? "cancel" : "current task prompt")
            expect(task[0].state.error).not.toContain("previous task answer")
            expect(
              parentMessages.data?.filter(
                (message) => message.info.id === MessageID.ascending(`msg_task_summary_${callID}`),
              ),
            ).toHaveLength(1)
            expect(
              parentMessages.data
                ?.flatMap((message) => message.parts)
                .filter((part) => part.id === PartID.ascending(`prt_task_summary_${callID}`)),
            ).toHaveLength(1)
            expect(JSON.stringify((yield* llm.inputs)[0])).toContain(task[0].state.error)
            expect(JSON.stringify((yield* llm.inputs)[0])).not.toContain("previous task answer")
            expect(yield* llm.calls).toBe(1)
            yield* Deferred.succeed(releaseGate, undefined)
            releaseTurn.resolve()
            yield* pollWithTimeout(
              Effect.promise(() => sdk.session.status()).pipe(
                Effect.map((result) => (!result.data?.[session.id] ? true : undefined)),
              ),
              "parent did not finish after child cancellation",
            )
            expect((yield* Effect.promise(() => sdk.session.messages({ sessionID: child.id }))).data).toEqual(
              history.data,
            )
            expect(yield* llm.calls).toBe(1)
            return
          }
          if (child) {
            yield* awaitWithTimeout(llm.wait(1), "reconstructed child did not start", "10 seconds")
            const childRow = yield* database.db.get<{
              parent_session_id: string
              parent_call_id: string
              parent_mode: string
            }>(
              sql`SELECT parent_session_id, parent_call_id, parent_mode FROM runtime_execution WHERE session_id = ${child.id}`,
            )
            expect(childRow).toEqual({
              parent_session_id: session.id,
              parent_call_id: callID,
              parent_mode: "foreground",
            })
            const pending = yield* Effect.promise(() => sdk.session.messages({ sessionID: session.id }))
            const pendingTask = pending.data?.flatMap((message) => message.parts).find((part) => part.id === taskPartID)
            expect(pendingTask?.type === "tool" && pendingTask.state.status).toBe("running")
            expect(yield* llm.calls).toBe(1)
            releaseChild.resolve()
            yield* awaitWithTimeout(llm.wait(2), "parent did not continue after child settlement", "10 seconds")
            const parentMessages = yield* Effect.promise(() => sdk.session.messages({ sessionID: session.id }))
            expect(parentMessages.data?.filter((message) => message.info.id === parentMessageID)).toHaveLength(1)
            const original = parentMessages.data?.find((message) => message.info.id === parentMessageID)
            const settled = original?.parts.filter((part) => part.type === "tool" && part.id === taskPartID)
            expect(settled).toHaveLength(1)
            expect(settled?.[0]?.type === "tool" && settled[0].state).toMatchObject({
              status: "completed",
              metadata: { sessionId: child.id },
            })
            if (settled?.[0]?.type !== "tool" || settled[0].state.status !== "completed")
              return yield* Effect.die("Task did not settle")
            expect(settled[0].state.output).toContain("child completed")
            expect(original?.info.role === "assistant" && original.info.finish).toBe("tool-calls")
            const summaryID = MessageID.ascending(`msg_task_summary_${callID}`)
            const summaryPartID = PartID.ascending(`prt_task_summary_${callID}`)
            expect(parentMessages.data?.filter((message) => message.info.id === summaryID)).toHaveLength(1)
            expect(
              parentMessages.data?.flatMap((message) => message.parts).filter((part) => part.id === summaryPartID),
            ).toHaveLength(1)
            const childMessages = yield* Effect.promise(() => sdk.session.messages({ sessionID: child.id }))
            expect(childMessages.data?.filter((message) => message.info.id === childMessageID)).toHaveLength(1)
            expect(
              childMessages.data
                ?.flatMap((message) => message.parts)
                .filter((part) => part.id === PartID.ascending(`prt_task_recovery_${childMessageID}_0`)),
            ).toHaveLength(1)
            expect(JSON.stringify((yield* llm.inputs)[0])).toContain("perform child task")
            expect(JSON.stringify((yield* llm.inputs)[1])).toContain("child completed")
            expect(yield* llm.calls).toBe(2)
            if (scenario === "task-resume") {
              expect(settled[0].state.metadata).toMatchObject({
                sessionId: child.id,
                parentSessionId: session.id,
                parentMessageID,
                parentCallID: callID,
              })
              const unchanged = yield* Effect.promise(() => sdk.session.get({ sessionID: child.id }))
              expect(unchanged.data?.metadata?.task).toMatchObject({ parentCallID: "historical-call" })
            }
            releaseTurn.resolve()
            yield* pollWithTimeout(
              Effect.promise(() => sdk.session.status()).pipe(
                Effect.map((result) => (!result.data?.[session.id] ? true : undefined)),
              ),
              "parent did not finish",
            )
            return
          }
          if (scenario === "foreground") {
            const result = yield* Effect.promise(() =>
              sdk.session.promptAsync({
                sessionID: session.id,
                agent: "build",
                model,
                parts: [{ type: "text", text: "initial request" }],
              }),
            )
            expect(result.response.status).toBe(204)
          }
          if (scenario === "cancel") {
            yield* awaitWithTimeout(
              Deferred.await(entered),
              "nested admission never reached the plugin gate",
              "10 seconds",
            )
            const stopped = yield* awaitWithTimeout(
              Effect.promise(() => sdk.session.abort({ sessionID: session.id })),
              "abort blocked on nested admission",
              "10 seconds",
            )
            expect(stopped.response.status).toBe(200)
            yield* Deferred.succeed(releaseGate, undefined)
            yield* awaitWithTimeout(
              Deferred.await(nestedFinished),
              "nested request did not settle after stop",
              "10 seconds",
            )
            yield* pollWithTimeout(
              database.db
                .get<{
                  state: string
                  desired_active: number
                }>(sql`SELECT state, desired_active FROM runtime_execution WHERE session_id = ${session.id}`)
                .pipe(Effect.map((row) => (row?.state === "cancelled" && row.desired_active === 0 ? true : undefined))),
              "cancelled execution did not settle",
            )
            const before = yield* llm.calls
            expect(before).toBe(1)
            const messages = yield* Effect.promise(() => sdk.session.messages({ sessionID: session.id }))
            expect(messages.response.status).toBe(200)
            expect(
              messages.data
                ?.flatMap((message) => message.parts)
                .filter((part) => part.type === "text" && part.text === "nested notification"),
            ).toHaveLength(1)
            const tools = messages.data
              ?.flatMap((message) => message.parts)
              .filter((part) => part.type === "tool")
              .filter((part) => part.tool === "nested")
            expect(tools).toHaveLength(1)
            expect(tools?.[0]?.state).toMatchObject({ status: "error", metadata: { interrupted: true } })
            expect(yield* runtime.beforeTurn(session.id)).toBe(false)
            const late = yield* Effect.promise(() =>
              sdk.session.prompt({
                sessionID: session.id,
                agent: "build",
                model,
                noReply: true,
                parts: [{ type: "text", text: "late notification" }],
              }),
            )
            expect(late.response.status).toBe(409)
            expect(
              yield* database.db.get(
                sql`SELECT state, desired_active FROM runtime_execution WHERE session_id = ${session.id}`,
              ),
            ).toEqual({ state: "cancelled", desired_active: 0 })
            const afterLate = yield* Effect.promise(() => sdk.session.messages({ sessionID: session.id }))
            expect(
              afterLate.data
                ?.flatMap((message) => message.parts)
                .filter((part) => part.type === "text" && part.text === "late notification"),
            ).toHaveLength(0)
            expect(
              afterLate.data
                ?.flatMap((message) => message.parts)
                .filter((part) => part.type === "text" && part.text === "nested notification"),
            ).toHaveLength(1)
            expect(yield* llm.calls).toBe(1)
            releaseTurn.resolve()
            const next = yield* Effect.promise(() =>
              sdk.session.prompt({
                sessionID: session.id,
                agent: "build",
                model,
                parts: [{ type: "text", text: "fresh request" }],
              }),
            )
            expect(next.response.status).toBe(200)
            expect(next.data?.parts.some((part) => part.type === "text" && part.text === "continued")).toBe(true)
            expect(yield* llm.calls).toBe(2)
            const final = yield* Effect.promise(() => sdk.session.messages({ sessionID: session.id }))
            expect(
              final.data
                ?.flatMap((message) => message.parts)
                .filter((part) => part.type === "tool" && part.tool === "nested"),
            ).toHaveLength(1)
            expect(
              final.data
                ?.flatMap((message) => message.parts)
                .filter((part) => part.type === "text" && part.text === "nested notification"),
            ).toHaveLength(1)
            return
          }
          yield* awaitWithTimeout(llm.wait(2), "nested notification did not reach the next provider turn", "10 seconds")
          const row = yield* database.db.get<{ state: string; desired_active: number; owner_instance: string }>(
            sql`SELECT state, desired_active, owner_instance FROM runtime_execution WHERE session_id = ${session.id}`,
          )
          expect(row).toEqual({ state: "active", desired_active: 1, owner_instance: runtime.identity.instance })
          const messages = yield* Effect.promise(() => sdk.session.messages({ sessionID: session.id }))
          expect(messages.response.status).toBe(200)
          expect(
            messages.data
              ?.flatMap((message) => message.parts)
              .filter((part) => part.type === "text" && part.text === "nested notification"),
          ).toHaveLength(1)
          const tools = messages.data
            ?.flatMap((message) => message.parts)
            .filter((part) => part.type === "tool")
            .filter((part) => part.tool === "nested")
          expect(tools).toHaveLength(1)
          expect(tools?.[0]?.state).toMatchObject({ status: "completed", output: "notification delivered" })
          releaseTurn.resolve()
          yield* pollWithTimeout(
            Effect.promise(() => sdk.session.status()).pipe(
              Effect.map((result) => (!result.data?.[session.id] ? true : undefined)),
            ),
            "session did not finish",
          )
        }),
      30_000,
    )
  }
})
