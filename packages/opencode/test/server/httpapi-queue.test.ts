import { describe, expect } from "bun:test"
import { ConfigProvider, Effect, Deferred, Layer, Scope } from "effect"
import { sql } from "drizzle-orm"
import { randomUUID } from "node:crypto"
import { HttpServer } from "effect/unstable/http"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { ModelV2 } from "@opencode-ai/core/model"
import { ManagedCommand } from "@opencode-ai/core/managed-command"
import { ProviderV2 } from "@opencode-ai/core/provider"
import {
  createOpencodeClient,
  type EventSessionQueueChanged,
  type SessionQueueV1Mutation,
  type SessionQueueV1Payload,
} from "@opencode-ai/sdk/v2"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { InstanceStore } from "../../src/project/instance-store"
import { Session } from "../../src/session/session"
import { SessionQueue } from "../../src/session/queue"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { httpError, reply, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"
import { httpApiLayerWithRuntime, requestInDirectory } from "./httpapi-layer"
import { RuntimeLifecycle } from "../../src/server/runtime-lifecycle"

const appLayer = AppNodeBuilder.build(
  LayerNode.group([
    FSUtil.node,
    CrossSpawnSpawner.node,
    InstanceStore.node,
    Database.node,
    Session.node,
    SessionQueue.node,
  ]),
  [
    [
      InstanceStore.bootstrapNode,
      Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void })),
    ],
  ],
)
const authorization = `Basic ${Buffer.from("queue-user:queue-secret").toString("base64")}`
const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, Scope.makeUnsafe())
const it = testEffect(
  Layer.mergeAll(
    appLayer,
    Layer.unwrap(
      Effect.gen(function* () {
        const previous = RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable()
        yield* Effect.addFinalizer(() => Effect.sync(() => RuntimeLifecycle.setCurrent(previous)))
        return httpApiLayerWithRuntime(runtime)
      }),
    ).pipe(
      Layer.provide(appLayer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            OPENCODE_SERVER_PASSWORD: "queue-secret",
            OPENCODE_SERVER_USERNAME: "queue-user",
          }),
        ),
      ),
    ),
    TestLLMServer.layer,
  ).pipe(
    Layer.provide(
      Layer.effectDiscard(
        Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await disposeAllInstances()
            await resetDatabase()
          }),
        ),
      ),
    ),
  ),
)
const model = { providerID: "test", modelID: "test-model" }
type Sdk = ReturnType<typeof createOpencodeClient>

function client(directory: string, headers: Record<string, string> = { authorization }) {
  return HttpServer.HttpServer.use((server) =>
    Effect.sync(() => createOpencodeClient({ baseUrl: HttpServer.formatAddress(server.address), directory, headers })),
  )
}

function ok<T>(request: () => Promise<{ response: Response; data?: T; error?: unknown }>) {
  return Effect.promise(request).pipe(
    Effect.map((result) => {
      expect({ status: result.response.status, error: result.error }).toEqual({ status: 200, error: undefined })
      if (result.data === undefined) throw new Error("Missing SDK response body")
      return result.data
    }),
  )
}

function update(sdk: Sdk, sessionID: string, mutation: SessionQueueV1Mutation) {
  return Effect.gen(function* () {
    const current = yield* ok(() => sdk.session.queueList({ sessionID }))
    return yield* ok(() => sdk.session.queueUpdate({ sessionID, revision: current.revision, mutation }))
  })
}

function prompt(text: string): SessionQueueV1Payload {
  return { kind: "prompt", agent: "build", model, parts: [{ type: "text", text }] }
}

const fixture = Effect.gen(function* () {
  const llm = yield* TestLLMServer
  const directory = yield* tmpdirScoped({ git: true, config: testProviderConfig(llm.url) })
  const sdk = yield* client(directory)
  const session = yield* ok(() => sdk.session.create({ title: "Native queue integration" }))
  return { sdk, directory, llm, sessionID: session.id }
})

function idle(sdk: Sdk, sessionID: string, extended = false) {
  return pollWithTimeout(
    ok(() => sdk.session.status()).pipe(
      Effect.map((statuses) => (!statuses[sessionID] || statuses[sessionID].type === "idle" ? true : undefined)),
    ),
    "queued execution did not become idle",
    extended ? "10 seconds" : "2 seconds",
  )
}

describe("native queue HttpApi SDK", () => {
  for (const phase of ["stream", "retry"] as const) {
    it.live(`worker stop tracks a pending title ${phase} after assistant completion`, () =>
      Effect.gen(function* () {
        const { sdk, llm } = yield* fixture
        const chat = yield* ok(() => sdk.session.create({}))
        const sessionID = chat.id
        const release = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
        yield* llm.title(
          phase === "stream"
            ? reply().wait(release.promise).text("Late automatic title").stop()
            : { ...httpError(503, { error: { message: "retry title" } }), wait: release.promise },
        )
        yield* llm.text("done")
        const send = () => ok(() => sdk.session.prompt({ sessionID, model, parts: [{ type: "text", text: "Run task" }] }))
        const result = yield* awaitWithTimeout(send(), "title blocked the prompt")
        expect(result.info).toMatchObject({ role: "assistant", finish: "stop" })
        yield* awaitWithTimeout(llm.wait(2), "missing title request")
        if (phase === "stream") {
          yield* llm.text("done again")
          yield* awaitWithTimeout(send(), "title blocked the next prompt")
          yield* ok(() => sdk.session.update({ sessionID, title: "Manual title" }))
        }
        const worker = () => ok(() => sdk.session.worker({ sessionID }))
        expect(yield* worker()).toMatchObject({ active: null, held: false, stopping: false })
        expect(yield* ok(() => sdk.session.workerControl({ sessionID, body: { action: "stop", version: 1 } }))).toEqual({
          status: "stopping",
        })
        expect(yield* worker()).toMatchObject({ active: null, held: true, stopping: true })
        release.resolve()
        yield* pollWithTimeout(
          worker().pipe(Effect.map((state) => (state.held && !state.stopping ? true : undefined))),
          "worker did not settle after title work",
        )
        expect(yield* llm.calls).toBe(phase === "stream" ? 3 : 2)
        expect((yield* ok(() => sdk.session.get({ sessionID }))).title).toBe(phase === "stream" ? "Manual title" : chat.title)
      }),
    )
  }

  it.live("worker hold is distinct from a native input-queue pause", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const url = `/session/${sessionID}/worker`
      const get = () =>
        requestInDirectory(url, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        )
      const post = (body: unknown) =>
        requestInDirectory(url, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })

      expect(yield* get()).toEqual({ active: null, promptID: null, head: null, held: false, stopping: false, version: 0 })
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      const refused = yield* Effect.promise(() =>
        sdk.session.prompt({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "must not persist while held" }],
        }),
      )
      expect(refused.response.status).toBe(409)
      expect(yield* sessions.messages({ sessionID: SessionID.make(sessionID) })).toHaveLength(0)
      expect(yield* llm.calls).toBe(0)
      const shell = yield* requestInDirectory(`/session/${sessionID}/shell`, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ agent: "build", command: "touch worker-held-shell" }),
      })
      expect(shell.status).toBe(409)
      expect(yield* get()).toMatchObject({ held: true, stopping: false })
      expect(yield* get()).toMatchObject({ version: 1 })
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      expect((yield* post({ action: "resume", version: 1 })).status).toBe(409)
      expect((yield* post({ action: "resume", version: 2 })).status).toBe(200)
      expect((yield* post({ action: "resume", version: 2 })).status).toBe(200)
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(409)
      expect(yield* get()).toMatchObject({ held: false, stopping: false })

      const competing = yield* Effect.all(
        [post({ action: "stop", version: 5 }), post({ action: "resume", version: 5 })],
        { concurrency: 2 },
      )
      expect(competing.map((response) => response.status).sort()).toEqual([200, 409])
      const afterRace = (yield* get()) as { held: boolean; version: number }
      expect(afterRace.version).toBe(5)
      if (afterRace.held) expect((yield* post({ action: "resume", version: 6 })).status).toBe(200)

      yield* update(sdk, sessionID, { action: "pause", paused: true })
      const version = afterRace.held ? 7 : 6
      expect((yield* post({ action: "stop", version })).status).toBe(200)
      expect(yield* get()).toMatchObject({ held: true, stopping: false, version })
      expect((yield* post({ action: "resume", version: version + 1 })).status).toBe(200)
      expect((yield* ok(() => sdk.session.queueList({ sessionID }))).paused).toBe(true)
      expect(yield* get()).toMatchObject({ held: false, stopping: false, version: version + 1 })
    }),
  )

  it.live("held queue conversion refuses before resolving attachment tools", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory } = yield* fixture
      const database = yield* Database.Service
      yield* ok(() => sdk.session.queueList({ sessionID }))
      yield* database.db.run(sql`UPDATE session_queue_state SET blocked = 1 WHERE session_id = ${sessionID}`)
      yield* ok(() => sdk.session.queueSubmit({
        id: "held-attachment",
        payload: {
          kind: "prompt",
          agent: "build",
          model,
          parts: [{ type: "file", url: "file:///definitely-not-readable", mime: "text/plain", filename: "missing.txt" }],
        },
        sessionID,
      }))
      const workerURL = `/session/${sessionID}/worker`
      const stopped = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "stop", version: 1 }),
      })
      expect(stopped.status).toBe(200)
      const snapshot = yield* ok(() => sdk.session.queueList({ sessionID }))
      const response = yield* Effect.promise(() =>
        sdk.session.queueUpdate({
          sessionID,
          revision: snapshot.revision,
          mutation: { action: "convert", id: "held-attachment", delivery: "steer" },
        }),
      )
      expect(response.response.status).toBe(409)
      expect((yield* ok(() => sdk.session.queueList({ sessionID }))).items[0]).toMatchObject({ state: "pending" })
    }),
  )

  it.live("worker resume wakes a queued input in an empty root", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      const workerURL = `/session/${sessionID}/worker`
      const control = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      expect((yield* control({ action: "stop", version: 1 })).status).toBe(200)
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "held-root", payload: prompt("wake empty root") }))
      expect(yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )).toMatchObject({ held: true, stopping: true })
      yield* llm.text("empty root resumed")
      expect((yield* control({ action: "resume", version: 2 })).status).toBe(200)
      yield* awaitWithTimeout(llm.wait(1), "queued input in empty root was not dispatched", "10 seconds")
      yield* idle(sdk, sessionID, true)
      expect(
        yield* database.db.get<{ state: string }>(sql`SELECT state FROM session_queue WHERE id = 'held-root'`),
      ).toMatchObject({ state: "delivered" })
    }),
  )

  it.live("worker resume clears an idle cancelled hold without restarting it", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      const workerURL = `/session/${sessionID}/worker`
      const control = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      yield* llm.text("completed before cancellation")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({ sessionID, agent: "build", model, parts: [{ type: "text", text: "completed" }] }),
      )
      yield* awaitWithTimeout(llm.wait(1), "root did not complete before cancellation")
      yield* idle(sdk, sessionID)
      yield* database.db.run(sql`
        UPDATE runtime_execution SET state = 'cancelled', desired_active = 0 WHERE session_id = ${sessionID}`)
      expect((yield* control({ action: "stop", version: 1 })).status).toBe(200)
      expect((yield* control({ action: "resume", version: 2 })).status).toBe(200)
      expect(yield* llm.calls).toBe(1)
      expect(
        yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        ),
      ).toMatchObject({ held: false, stopping: false })

      yield* llm.text("new explicitly nudged execution")
      const current = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { head: string | null }
      expect(
        (
          yield* control({
            action: "nudge",
            head: current.head,
            expiresAt: Date.now() + 10_000,
            prompt: { agent: "build", model, parts: [{ type: "text", text: "explicitly restart" }] },
          })
        ).status,
      ).toBe(200)
      yield* awaitWithTimeout(llm.wait(2), "explicit nudge did not start new work")
      yield* idle(sdk, sessionID)
    }),
  )

  it.live("worker resume does not retry an assignment that failed before creating an assistant", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const workerURL = `/session/${sessionID}/worker`
      const failed = yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model: { providerID: model.providerID, modelID: "missing-model" },
          parts: [{ type: "text", text: "fail before assistant creation" }],
        }),
      )
      expect(failed.response.status).toBe(204)
      yield* idle(sdk, sessionID)
      yield* pollWithTimeout(
        ok(() => sdk.session.queueList({ sessionID })).pipe(Effect.map((snapshot) => snapshot.blocked || undefined)),
        "failed assignment did not block the native queue",
      )
      const control = (action: "stop" | "resume", version: number) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ action, version }),
        })
      expect((yield* control("stop", 1)).status).toBe(200)
      expect((yield* control("resume", 2)).status).toBe(200)
      expect(yield* llm.calls).toBe(0)
      const worker = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { head: string | null }
      yield* llm.text("explicit retry completed")
      const nudge = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          action: "nudge",
          head: worker.head,
          expiresAt: Date.now() + 10_000,
          prompt: { agent: "build", model, parts: [{ type: "text", text: "explicit retry" }] },
        }),
      })
      expect(nudge.status).toBe(200)
      const afterNudge = yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )
      if (!(afterNudge as { active: string | null }).active)
        throw new Error(JSON.stringify({ afterNudge, queue: yield* ok(() => sdk.session.queueList({ sessionID })) }))
      yield* awaitWithTimeout(llm.wait(1), "explicit nudge retry was not dispatched", "10 seconds")
      yield* idle(sdk, sessionID)
      expect(yield* llm.calls).toBe(1)
    }),
  )

  it.live("worker resume preserves a native queue recovery blocker on an empty root", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory } = yield* fixture
      const database = yield* Database.Service
      const workerURL = `/session/${sessionID}/worker`
      const control = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      expect((yield* control({ action: "stop", version: 1 })).status).toBe(200)
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "uncertain-head", payload: prompt("unknown input") }))
      yield* database.db.run(sql`
        UPDATE session_queue SET state='uncertain', owner=NULL WHERE id='uncertain-head'`)
      yield* database.db.run(sql`
        UPDATE session_queue_state SET blocked=1 WHERE session_id=${sessionID}`)
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "pending-tail", payload: prompt("later input") }))
      expect((yield* control({ action: "resume", version: 2 })).status).toBe(200)
      const state = yield* database.db.get<{ blocked: number }>(sql`
        SELECT blocked FROM session_queue_state WHERE session_id=${sessionID}`)
      const entries = yield* database.db.all<{ id: string; state: string }>(sql`
        SELECT id, state FROM session_queue WHERE session_id=${sessionID} ORDER BY position`)
      expect(state?.blocked).toBe(1)
      expect(entries.map((entry) => [entry.id, entry.state])).toEqual([
        ["uncertain-head", "uncertain"],
        ["pending-tail", "pending"],
      ])
    }),
  )

  it.live("worker-held prompt refusals preserve recovery-needed execution state", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      yield* llm.text("initial execution completed")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "create a durable execution" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "initial execution did not start")
      yield* idle(sdk, sessionID)
      yield* database.db.run(sql`UPDATE runtime_execution SET state = 'recovery_needed' WHERE session_id = ${sessionID}`)
      const workerURL = `/session/${sessionID}/worker`
      const stop = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "stop", version: 1 }),
      })
      expect(stop.status).toBe(200)
      expect(
        (yield* Effect.promise(() =>
          sdk.session.prompt({
            sessionID,
            agent: "build",
            model,
            parts: [{ type: "text", text: "must not recover a held worker" }],
          }),
        )).response.status,
      ).toBe(409)
      const state = yield* database.db.get<{ state: string }>(sql`
        SELECT state FROM runtime_execution WHERE session_id = ${sessionID}`)
      expect(state?.state).toBe("recovery_needed")
      yield* database.db.run(sql`UPDATE runtime_execution SET state = 'parked' WHERE session_id = ${sessionID}`)
      const resumed = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "resume", version: 2 }),
      })
      expect(resumed.status).toBe(200)
      yield* idle(sdk, sessionID, true)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const current = yield* database.db.get<{ state: string }>(sql`
            SELECT state FROM runtime_execution WHERE session_id = ${sessionID}`)
          return current?.state === "completed" ? true : undefined
        }),
        "parked recovery did not complete",
      )
      const recovered = yield* database.db.get<{ state: string }>(sql`
        SELECT state FROM runtime_execution WHERE session_id = ${sessionID}`)
      expect(recovered?.state).toBe("completed")
      expect(yield* llm.calls).toBe(1)
    }),
  )

  it.live("native queue wake discards worker steers from a dead execution", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, llm } = yield* fixture
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      yield* llm.text("initial root completed")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "original assignment" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "initial assignment did not run")
      yield* idle(sdk, sessionID)
      const orphanMessageID = MessageID.make("msg_orphan_worker_steer")
      yield* sessions.updateMessage({
        id: orphanMessageID,
        sessionID: SessionID.make(sessionID),
        role: "user",
        agent: "build",
        model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: SessionID.make(sessionID),
        messageID: orphanMessageID,
        type: "text",
        text: "must not survive restart",
      })
      const input = { id: "orphan-worker-steer", payload: prompt("must not survive restart"), delivery: "steer" }
      yield* database.db.run(sql`
        INSERT INTO session_queue (
          id, session_id, delivery, state, position, payload, submission, origin, message_id,
          worker_execution_id, owner, time_created
        ) VALUES (
          ${input.id}, ${sessionID}, 'steer', 'pending', 0, ${JSON.stringify(input.payload)},
          ${JSON.stringify(input)}, NULL, ${orphanMessageID}, 'dead-worker-execution', NULL, ${Date.now()}
        )`)
      yield* llm.text("queued root completed")
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "native-wake", payload: prompt("native wake") }))
      yield* awaitWithTimeout(llm.wait(2), "native queue wake did not run")
      yield* idle(sdk, sessionID)
      expect(
        yield* database.db.get<{ state: string }>(sql`
          SELECT state FROM session_queue WHERE id = 'orphan-worker-steer'`),
      ).toMatchObject({ state: "deleted" })
      expect(
        (yield* sessions.messages({ sessionID: SessionID.make(sessionID) })).some((message) =>
          message.parts.some((part) => part.type === "text" && part.text === "must not survive restart"),
        ),
      ).toBe(false)
    }),
  )

  it.live("worker status preserves broadcasts while another runtime owns the execution", () =>
    Effect.gen(function* () {
      const { sessionID, directory, sdk, llm } = yield* fixture
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      yield* llm.text("initial execution completed")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({ sessionID, agent: "build", model, parts: [{ type: "text", text: "seed" }] }),
      )
      yield* awaitWithTimeout(llm.wait(1), "seed execution did not start")
      yield* idle(sdk, sessionID)
      yield* database.db.run(sql`
        UPDATE runtime_execution
        SET state = 'active', desired_active = 1, owner_lineage = 'foreign-lineage', owner_instance = 'foreign-instance'
        WHERE session_id = ${sessionID}`)
      const messageID = MessageID.make("msg_foreign_worker_steer")
      yield* sessions.updateMessage({
        id: messageID,
        sessionID: SessionID.make(sessionID),
        role: "user",
        agent: "build",
        model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: SessionID.make(sessionID),
        messageID,
        type: "text",
        text: "foreign live broadcast",
      })
      yield* database.db.run(sql`
        INSERT INTO session_queue (
          id, session_id, delivery, state, position, payload, submission, origin, message_id,
          worker_execution_id, owner, time_created
        ) VALUES (
          'foreign-worker-steer', ${sessionID}, 'steer', 'pending', 0, ${JSON.stringify(prompt("foreign live broadcast"))},
          ${JSON.stringify({ id: "foreign-worker-steer", payload: prompt("foreign live broadcast"), delivery: "steer" })},
          NULL, ${messageID}, 'foreign-execution', NULL, ${Date.now()}
        )`)

      const response = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        headers: { authorization },
      }).pipe(Effect.flatMap((result) => result.json))
      expect(response).toMatchObject({ active: null, held: false })
      expect(
        yield* database.db.get<{ state: string }>(sql`
          SELECT state FROM session_queue WHERE id = 'foreign-worker-steer'`),
      ).toMatchObject({ state: "pending" })
      expect((yield* sessions.messages({ sessionID: SessionID.make(sessionID) })).some((message) =>
        message.parts.some((part) => part.type === "text" && part.text === "foreign live broadcast"),
      )).toBe(true)
    }),
  )

  it.live("resuming a completed standalone shell does not dispatch a model turn", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const session = yield* Session.Service
      const database = yield* Database.Service
      const shell = yield* Effect.promise(() =>
        sdk.session.shell({
          sessionID,
          agent: "build",
          command: "printf shell-finished",
          messageID: "msg_queue_manual",
        }),
      )
      expect(shell.response.status).toBe(200)
      const history = yield* session.messages({ sessionID: SessionID.make(sessionID) })
      const completed = history.findLast((message) => message.info.role === "assistant")
      expect(completed?.info).toMatchObject({ finish: "stop", time: { completed: expect.any(Number) } })
      if (completed?.info.role === "assistant")
        yield* database.db.run(sql`
          UPDATE message SET data = json_remove(data, '$.finish') WHERE id = ${completed.info.id}`)
      expect(yield* llm.calls).toBe(0)
      yield* update(sdk, sessionID, { action: "pause", paused: true })
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "paused-after-shell", payload: prompt("stay queued") }))
      const control = (action: "stop" | "resume", version: number) =>
        requestInDirectory(`/session/${sessionID}/worker`, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ action, version }),
        })
      expect((yield* control("stop", 1)).status).toBe(200)
      expect(
        yield* requestInDirectory(`/session/${sessionID}/worker`, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        ),
      ).toMatchObject({ held: true, stopping: true })
      expect((yield* control("resume", 2)).status).toBe(200)
      yield* idle(sdk, sessionID)
      expect(yield* llm.calls).toBe(0)
      expect((yield* ok(() => sdk.session.queueList({ sessionID }))).items[0]?.state).toBe("pending")
    }),
  )

  it.live("resuming while a standalone shell is still running does not queue a model turn", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      yield* sessions.setPermission({
        sessionID: SessionID.make(sessionID),
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const ready = `${directory}/resume-shell-ready`
      const release = `${directory}/resume-shell-release`
      const shell = sdk.session.shell({
        sessionID,
        agent: "build",
        command: `printf ready > '${ready}'; while [ ! -f '${release}' ]; do sleep 0.02; done; printf done`,
      })
      yield* pollWithTimeout(
        Effect.promise(async () => ((await Bun.file(ready).exists()) ? true : undefined)),
        "standalone shell did not start",
      )
      const control = (action: "stop" | "resume", version: number) =>
        requestInDirectory(`/session/${sessionID}/worker`, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ action, version }),
        })
      expect((yield* control("stop", 1)).status).toBe(200)
      expect((yield* control("resume", 2)).status).toBe(200)
      yield* Effect.promise(() => Bun.write(release, "go"))
      expect((yield* Effect.promise(() => shell)).response.status).toBe(200)
      yield* idle(sdk, sessionID)
      expect(yield* llm.calls).toBe(0)
    }),
  )

  it.live("worker stop waits for persisted tool work without an in-memory runner", () =>
    Effect.gen(function* () {
      const { sessionID, directory } = yield* fixture
      const sessions = yield* Session.Service
      const messageID = MessageID.ascending()
      yield* sessions.updateMessage({
        id: messageID,
        sessionID: SessionID.make(sessionID),
        role: "user",
        agent: "build",
        model: { providerID: ProviderV2.ID.make(model.providerID), modelID: ModelV2.ID.make(model.modelID) },
        time: { created: Date.now() },
      })
      const partID = PartID.ascending()
      yield* sessions.updatePart({
        id: partID,
        messageID,
        sessionID: SessionID.make(sessionID),
        type: "tool",
        tool: "bash",
        callID: "held-tool",
        state: { status: "running", time: { start: Date.now() }, input: { command: "sleep" }, title: "Running" },
      })
      const workerURL = `/session/${sessionID}/worker`
      const control = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const get = () =>
        requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        )
      expect((yield* control({ action: "stop", version: 1 })).status).toBe(200)
      expect(yield* get()).toMatchObject({ held: true, stopping: true, active: null })
      yield* sessions.updatePart({
        id: partID,
        messageID,
        sessionID: SessionID.make(sessionID),
        type: "tool",
        tool: "bash",
        callID: "held-tool",
        state: {
          status: "completed",
          time: { start: Date.now(), end: Date.now() },
          input: { command: "sleep" },
          output: "done",
          title: "Done",
          metadata: {},
        },
      })
      expect(yield* get()).toMatchObject({ held: true, stopping: false, active: null })
    }),
  )

  it.live("held worker settlement includes persisted running tools without a live runner", () =>
    Effect.gen(function* () {
      const { sessionID, directory } = yield* fixture
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const url = `/session/${sessionID}/worker`
      const get = () =>
        requestInDirectory(url, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        )
      const stop = yield* requestInDirectory(url, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "stop", version: 1 }),
      })
      expect(stop.status).toBe(200)
      expect(yield* get()).toMatchObject({ held: true, stopping: false })

      const assistantID = MessageID.ascending()
      yield* sessions.updateMessage({
        id: assistantID,
        sessionID: SessionID.make(sessionID),
        parentID: MessageID.make("msg_unfinished_tool_parent"),
        role: "assistant",
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: directory, root: directory },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make("test-model"),
        providerID: ProviderV2.ID.make("test"),
        time: { created: Date.now() },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantID,
        sessionID: SessionID.make(sessionID),
        type: "tool",
        tool: "bash",
        callID: "unfinished-tool",
        state: { status: "running", time: { start: Date.now() }, input: { command: "sleep" } },
      })
      expect(yield* get()).toMatchObject({ held: true, stopping: true })
      yield* database.db.run(sql`DELETE FROM part WHERE message_id = ${assistantID}`)
      expect(yield* get()).toMatchObject({ held: true, stopping: false })
    }),
  )

  it.live("stale worker resume does not take over a recovery-needed execution", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      yield* llm.text("initial worker turn")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "create a durable execution" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "initial worker turn did not dispatch")
      yield* idle(sdk, sessionID)
      const url = `/session/${sessionID}/worker`
      const post = (body: unknown) =>
        requestInDirectory(url, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      yield* database.db.run(sql`UPDATE runtime_execution SET state = 'recovery_needed' WHERE session_id = ${sessionID}`)
      const before = yield* database.db.get<{ state: string; fence: number }>(sql`
        SELECT state, fence FROM runtime_execution WHERE session_id = ${sessionID}`)
      expect((yield* post({ action: "resume", version: 1 })).status).toBe(409)
      expect(
        yield* database.db.get<{ state: string; fence: number }>(sql`
          SELECT state, fence FROM runtime_execution WHERE session_id = ${sessionID}`),
      ).toEqual(before)
    }),
  )

  it.live("nudge does not take over recovery when admission is rejected", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      yield* llm.text("completed root")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "root before recovery" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "root did not complete before recovery")
      yield* idle(sdk, sessionID)
      yield* database.db.run(sql`UPDATE runtime_execution SET state = 'recovery_needed' WHERE session_id = ${sessionID}`)
      const before = yield* database.db.get<{ state: string; fence: number }>(sql`
        SELECT state, fence FROM runtime_execution WHERE session_id = ${sessionID}`)
      const workerURL = `/session/${sessionID}/worker`
      const current = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { head: string | null }
      const response = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          action: "nudge",
          head: current.head,
          expiresAt: Date.now() + 10_000,
          prompt: { agent: "build", model, parts: [{ type: "text", text: "must not recover implicitly" }] },
        }),
      })
      expect(response.status).toBe(409)
      expect(
        yield* database.db.get<{ state: string; fence: number }>(sql`
          SELECT state, fence FROM runtime_execution WHERE session_id = ${sessionID}`),
      ).toEqual(before)
    }),
  )

  it.live("concurrent worker resumes validate each requested version", () =>
    Effect.gen(function* () {
      const { sessionID, directory } = yield* fixture
      const post = (body: unknown) =>
        requestInDirectory(`/session/${sessionID}/worker`, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      const resumes = yield* Effect.all(
        [post({ action: "resume", version: 2 }), post({ action: "resume", version: 3 })],
        { concurrency: 2 },
      )
      expect(resumes.map((response) => response.status).sort()).toEqual([200, 409])
      const current = (yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        headers: { authorization },
      }).pipe(Effect.flatMap((response) => response.json))) as { held: boolean; version: number }
      expect(current).toMatchObject({ held: false, version: resumes[0]?.status === 200 ? 2 : 3 })
    }),
  )

  it.live("worker resume preserves native pause after a completed standalone shell", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      yield* sessions.setPermission({
        sessionID: SessionID.make(sessionID),
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* Effect.promise(() => sdk.session.shell({ sessionID, agent: "build", command: "printf done" }))
      yield* update(sdk, sessionID, { action: "pause", paused: true })
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "paused-input", payload: prompt("must stay queued") }))
      const control = (action: "stop" | "resume", version: number) =>
        requestInDirectory(`/session/${sessionID}/worker`, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ action, version }),
        })
      expect((yield* control("stop", 1)).status).toBe(200)
      expect((yield* control("resume", 2)).status).toBe(200)
      expect(yield* llm.calls).toBe(0)
      expect((yield* ok(() => sdk.session.queueList({ sessionID }))).paused).toBe(true)
      expect((yield* ok(() => sdk.session.queueList({ sessionID }))).items[0]?.state).toBe("pending")
    }),
  )

  it.live("parked recovery cannot be resumed by a different runtime lineage", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      yield* llm.text("initial execution completed")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "create a durable execution" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "initial execution did not start")
      yield* idle(sdk, sessionID)
      yield* database.db.run(sql`
        UPDATE runtime_execution
        SET state = 'parked', owner_lineage = 'foreign-lineage', owner_instance = 'foreign-instance'
        WHERE session_id = ${sessionID}`)
      const before = yield* database.db.get<{ fence: number }>(sql`
        SELECT fence FROM runtime_execution WHERE session_id = ${sessionID}`)
      const workerURL = `/session/${sessionID}/worker`
      const post = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      expect((yield* post({ action: "resume", version: 2 })).status).toBe(409)
      const worker = yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )
      expect(worker).toMatchObject({ held: true, version: 2 })
      expect(
        yield* database.db.get<{ state: string; owner_lineage: string; fence: number }>(sql`
          SELECT state, owner_lineage, fence FROM runtime_execution WHERE session_id = ${sessionID}`),
      ).toMatchObject({ state: "parked", owner_lineage: "foreign-lineage", fence: before?.fence })
    }),
  )

  it.live("worker resume does not retry an already-failed idle assignment", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const workerURL = `/session/${sessionID}/worker`
      const post = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      yield* llm.error(400, { error: { message: "permanent provider failure" } })
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "failed assignment" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "failed assignment was not dispatched")
      yield* idle(sdk, sessionID)
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      expect((yield* post({ action: "resume", version: 2 })).status).toBe(200)
      expect(yield* llm.calls).toBe(1)

      const status = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { head: string | null }
      yield* llm.text("explicit retry")
      const nudge = yield* post({
        action: "nudge",
        head: status.head,
        expiresAt: Date.now() + 10_000,
        prompt: { agent: "build", model, parts: [{ type: "text", text: "retry explicitly" }] },
      })
      expect(nudge.status).toBe(200)
      yield* awaitWithTimeout(llm.wait(2), "explicit nudge retry did not dispatch")
      yield* idle(sdk, sessionID)
      expect(yield* llm.calls).toBe(2)
    }),
  )

  it.live("worker resume clears a hold without restarting independently cancelled work", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      const workerURL = `/session/${sessionID}/worker`
      const post = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      yield* llm.text("completed assignment")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "completed assignment" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "assignment was not dispatched")
      yield* idle(sdk, sessionID)
      yield* database.db.run(sql`
        UPDATE runtime_execution SET state = 'cancelled', desired_active = 0 WHERE session_id = ${sessionID}`)
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      expect((yield* post({ action: "resume", version: 2 })).status).toBe(200)
      expect(yield* llm.calls).toBe(1)
      expect(yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )).toMatchObject({ held: false, stopping: false })
    }),
  )

  it.live("worker resume clears the hold without restarting a cancelled assignment", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      yield* llm.text("completed before cancellation")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "completed assignment" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "assignment did not complete before cancellation")
      yield* idle(sdk, sessionID)
      const database = yield* Database.Service
      yield* database.db.run(sql`
        UPDATE runtime_execution SET state = 'cancelled', desired_active = 0 WHERE session_id = ${sessionID}`)
      const workerURL = `/session/${sessionID}/worker`
      const control = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      expect((yield* control({ action: "stop", version: 1 })).status).toBe(200)
      expect((yield* control({ action: "resume", version: 2 })).status).toBe(200)
      expect(yield* llm.calls).toBe(1)
      expect(
        yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        ),
      ).toMatchObject({ active: null, held: false, stopping: false, version: 2 })
    }),
  )

  it.live("resuming a completed idle assignment does not start a duplicate watch execution", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      yield* llm.text("completed assignment")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "completed assignment" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "assignment did not complete")
      yield* idle(sdk, sessionID)
      const before = yield* database.db.get<{ fence: number }>(sql`
        SELECT fence FROM runtime_execution WHERE session_id = ${sessionID}`)
      const url = `/session/${sessionID}/worker`
      const control = (body: unknown) =>
        requestInDirectory(url, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      expect((yield* control({ action: "stop", version: 1 })).status).toBe(200)
      expect((yield* control({ action: "resume", version: 2 })).status).toBe(200)
      yield* idle(sdk, sessionID)
      const after = yield* database.db.get<{ fence: number }>(sql`
        SELECT fence FROM runtime_execution WHERE session_id = ${sessionID}`)
      expect(after?.fence).toBe(before?.fence)
      expect(yield* llm.calls).toBe(1)
    }),
  )

  it.live("worker stop waits for an ordinary root tool before preventing the next model turn", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      yield* sessions.setPermission({
        sessionID: SessionID.make(sessionID),
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const ready = `${directory}/worker-tool-ready`
      const release = `${directory}/worker-tool-release`
      yield* llm.tool("bash", {
        command: `printf ready > '${ready}'; while [ ! -f '${release}' ]; do sleep 0.02; done; printf 'tool finished'`,
      })
      yield* llm.text("root continued after owner resume")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "Run the gated tool" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "ordinary root never dispatched its first turn")
      yield* pollWithTimeout(
        Effect.promise(async () => ((await Bun.file(ready).exists()) ? true : undefined)),
        "ordinary root tool never started",
      )
      const beforeStop = (yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        headers: { authorization },
      }).pipe(Effect.flatMap((response) => response.json))) as { promptID: string | null }
      if (!beforeStop.promptID) throw new Error("Missing original worker prompt")
      const control = (action: "stop" | "resume", version: number) =>
        requestInDirectory(`/session/${sessionID}/worker`, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ action, version }),
        })
      const stopped = yield* control("stop", 1)
      expect(stopped.status).toBe(200)
      expect(yield* stopped.json).toEqual({ status: "stopping" })
      yield* Effect.promise(() => Bun.write(release, "go"))
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const history = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
          return history.some((message) =>
            message.parts.some(
              (part) => part.type === "tool" && part.tool === "bash" && part.state.status === "completed",
            ),
          )
            ? true
            : undefined
        }),
        "ordinary root tool did not finish",
      )
      expect(yield* llm.calls).toBe(1)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const worker = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
            headers: { authorization },
          }).pipe(Effect.flatMap((response) => response.json))
          const statuses = yield* ok(() => sdk.session.status())
          return (worker as { active: string | null; stopping: boolean }).active === null &&
            !(worker as { stopping: boolean }).stopping &&
            (!statuses[sessionID] || statuses[sessionID].type === "idle")
            ? true
            : undefined
        }),
        "worker did not settle into a held idle state",
      )
      expect(yield* llm.calls).toBe(1)
      const resumes = yield* Effect.all([control("resume", 2), control("resume", 2)], { concurrency: 2 })
      expect(resumes.map((response) => response.status)).toEqual([200, 200])
      yield* awaitWithTimeout(llm.wait(2), "resumed root did not dispatch its next turn")
      const afterResume = (yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        headers: { authorization },
      }).pipe(Effect.flatMap((response) => response.json))) as { promptID: string | null }
      expect(afterResume.promptID).toBe(beforeStop.promptID)
      yield* idle(sdk, sessionID)
      expect(yield* llm.calls).toBe(2)
    }),
  )

  it.live("worker stop prevents a tool requested by an already-running provider call", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      yield* sessions.setPermission({
        sessionID: SessionID.make(sessionID),
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      const marker = `${directory}/tool-after-stop`
      yield* llm.push(reply().wait(gate.promise).tool("bash", { command: `touch '${marker}'` }))
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "Call the gated tool" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "provider call did not start")
      const stopped = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "stop", version: 1 }),
      })
      expect(yield* stopped.json).toEqual({ status: "stopping" })
      gate.resolve()
      yield* idle(sdk, sessionID)
      expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      expect(yield* llm.calls).toBe(1)
      expect(
        (yield* sessions.messages({ sessionID: SessionID.make(sessionID) })).some((message) =>
          message.parts.some(
            (part) =>
              part.type === "tool" &&
              part.tool === "bash" &&
              part.state.status === "completed" &&
              part.state.metadata?.deferred === true,
          ),
        ),
      ).toBe(true)
    }),
  )

  it.live("worker hold rejects ordinary prompt admission with a conflict", () =>
    Effect.gen(function* () {
      const { sessionID, directory, llm } = yield* fixture
      const url = `/session/${sessionID}/worker`
      const post = (body: unknown) =>
        requestInDirectory(url, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })

      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      const response = yield* requestInDirectory(`/session/${sessionID}/prompt_async`, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          agent: "build",
          model,
          parts: [{ type: "text", text: "ordinary prompt while held" }],
        }),
      })
      expect(response.status).toBe(409)
      expect(yield* llm.calls).toBe(0)
      const history = yield* (yield* Session.Service).messages({ sessionID: SessionID.make(sessionID) })
      expect(history).toHaveLength(0)
    }),
  )

  it.live("worker stop prevents a newly returned model tool from starting", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      yield* sessions.setPermission({
        sessionID: SessionID.make(sessionID),
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const marker = `${directory}/must-not-run-after-stop`
      yield* llm.push(reply().wait(gate.promise).tool("bash", { command: `touch '${marker}'` }))
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "Call the tool after the response is released" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "provider stream did not start")
      const stopped = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "stop", version: 1 }),
      })
      expect(yield* stopped.json).toEqual({ status: "stopping" })
      gate.resolve()
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const worker = (yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
            headers: { authorization },
          }).pipe(Effect.flatMap((response) => response.json))) as { held: boolean; stopping: boolean }
          return worker.held && !worker.stopping ? true : undefined
        }),
        "worker did not settle after deferring the tool",
      )
      expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      const history = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      expect(
        history.some(
          (message) =>
            message.info.role === "assistant" &&
            message.parts.some(
              (part) =>
                part.type === "tool" &&
                part.tool === "bash" &&
                part.state.status === "completed" &&
                part.state.metadata?.deferred === true,
            ),
        ),
      ).toBe(true)
      expect(yield* llm.calls).toBe(1)
    }),
  )

  it.live("worker resume during tool drainage continues a queued successor", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      yield* sessions.setPermission({
        sessionID: SessionID.make(sessionID),
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const ready = `${directory}/resume-drain-ready`
      const release = `${directory}/resume-drain-release`
      yield* llm.tool("bash", {
        command: `printf ready > '${ready}'; while [ ! -f '${release}' ]; do sleep 0.02; done; printf 'tool done'`,
      })
      yield* llm.text("first root finished")
      yield* llm.text("queued successor finished")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "first root with a gated tool" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "first root did not start")
      yield* pollWithTimeout(
        Effect.promise(async () => ((await Bun.file(ready).exists()) ? true : undefined)),
        "root tool did not start",
      )
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "resume-successor", payload: prompt("successor root") }))
      const workerURL = `/session/${sessionID}/worker`
      const control = (action: "stop" | "resume", version: number) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ action, version }),
        })
      expect(yield* control("stop", 1).pipe(Effect.flatMap((response) => response.json))).toEqual({
        status: "stopping",
      })
      expect(yield* control("resume", 2).pipe(Effect.flatMap((response) => response.json))).toEqual({
        status: "resumed",
      })
      yield* Effect.promise(() => Bun.write(release, "go"))
      yield* awaitWithTimeout(llm.wait(3), "resumed assignment or queued successor did not dispatch")
      yield* idle(sdk, sessionID)
      expect(
        yield* database.db.get<{ state: string }>(sql`SELECT state FROM session_queue WHERE id = 'resume-successor'`),
      ).toMatchObject({ state: "delivered" })
    }),
  )

  it.live("worker nudge accepts an empty blocked queue and rejects a stale deadline", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      yield* ok(() => sdk.session.queueList({ sessionID }))
      const database = yield* Database.Service
      yield* database.db.run(sql`UPDATE session_queue_state SET blocked=1 WHERE session_id=${sessionID}`)
      yield* llm.text("nudge completed")
      const url = `/session/${sessionID}/worker`
      const post = (body: unknown) =>
        requestInDirectory(url, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const accepted = yield* post({
        action: "nudge",
        head: null,
        expiresAt: Date.now() + 10_000,
        prompt: {
          messageID: "msg_worker_nudge",
          agent: "build",
          model,
          parts: [{ type: "text", id: "prt_nudge_collision", text: "wake this same root" }],
        },
      })
      expect(accepted.status).toBe(200)
      expect(yield* accepted.json).toEqual({ status: "delivered" })
      yield* awaitWithTimeout(llm.wait(1), "nudge was not dispatched")
      yield* idle(sdk, sessionID)
      expect(
        (yield* sessions.messages({ sessionID: SessionID.make(sessionID) })).some(
          (message) => message.info.id === "msg_worker_nudge",
        ),
      ).toBe(false)
      const firstNudge = (yield* sessions.messages({ sessionID: SessionID.make(sessionID) })).find(
        (message) => message.info.role === "user",
      )
      const firstText = firstNudge?.parts.find((part) => part.type === "text")
      if (!firstNudge || !firstText || firstText.type !== "text") throw new Error("Nudge text was not persisted")
      expect(firstText.id).not.toBe("prt_nudge_collision")
      yield* llm.text("second nudge completed")
      const beforeCollision = (yield* requestInDirectory(url, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { head: string | null }
      const collision = yield* post({
        action: "nudge",
        head: beforeCollision.head,
        expiresAt: Date.now() + 10_000,
        prompt: { agent: "build", model, parts: [{ type: "text", id: firstText.id, text: "second nudge" }] },
      })
      expect(collision.status).toBe(200)
      yield* awaitWithTimeout(llm.wait(2), "second nudge was not dispatched")
      yield* idle(sdk, sessionID)
      const afterCollision = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      expect(afterCollision.find((message) => message.info.id === firstNudge.info.id)?.parts).toContainEqual(firstText)
      const current = (yield* requestInDirectory(url, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { head: string | null }
      const stale = yield* post({
        action: "nudge",
        head: current.head,
        expiresAt: Date.now() - 1,
        prompt: { agent: "build", model, parts: [{ type: "text", text: "expired duplicate" }] },
      })
      expect(stale.status).toBe(409)
      const nonFinite = yield* post({
        action: "nudge",
        head: current.head,
        expiresAt: "Infinity",
        prompt: { agent: "build", model, parts: [{ type: "text", text: "non-finite expiry" }] },
      })
      expect(nonFinite.status).toBe(400)
      const oldHead = yield* post({
        action: "nudge",
        head: null,
        expiresAt: Date.now() + 10_000,
        prompt: { agent: "build", model, parts: [{ type: "text", text: "stale head" }] },
      })
      expect(oldHead.status).toBe(409)
      expect(yield* llm.calls).toBe(2)
    }),
  )

  it.live("worker nudge leaves active steering available while the native queue is paused", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      yield* llm.push(reply().wait(gate.promise).text("nudged turn completed"))
      yield* llm.push(reply().text("steered turn completed"))
      const workerURL = `/session/${sessionID}/worker`
      const request = (body?: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: body ? "POST" : "GET",
          headers: body
            ? { authorization, "content-type": "application/json" }
            : { authorization },
          body: body ? JSON.stringify(body) : undefined,
        })
      const nudged = yield* request({
        action: "nudge",
        head: null,
        expiresAt: Date.now() + 10_000,
        prompt: { agent: "build", model, parts: [{ type: "text", text: "Start the worker" }] },
      })
      expect(nudged.status).toBe(200)
      yield* awaitWithTimeout(llm.wait(1), "nudged worker did not start")
      yield* update(sdk, sessionID, { action: "pause", paused: true })
      const status = (yield* request().pipe(Effect.flatMap((response) => response.json))) as {
        active: string | null
      }
      if (!status.active) throw new Error("Missing nudged execution")
      const steered = yield* request({ action: "steer", active: status.active, text: "Steer while native queue is paused" })
      expect(steered.status).toBe(200)
      expect(yield* steered.json).toEqual({ status: "scheduled" })
      gate.resolve()
      yield* awaitWithTimeout(llm.wait(2), "steer was not dispatched")
      yield* idle(sdk, sessionID)
      expect((yield* ok(() => sdk.session.queueList({ sessionID }))).paused).toBe(true)
    }),
  )

  it.live("worker nudge cannot take over recovery-needed execution state", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      yield* llm.text("completed before recovery")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({ sessionID, agent: "build", model, parts: [{ type: "text", text: "root" }] }),
      )
      yield* awaitWithTimeout(llm.wait(1), "root prompt did not finish")
      yield* idle(sdk, sessionID)
      yield* database.db.run(sql`UPDATE runtime_execution SET state='recovery_needed' WHERE session_id=${sessionID}`)
      const before = yield* database.db.get<{ state: string; fence: number }>(sql`
        SELECT state, fence FROM runtime_execution WHERE session_id=${sessionID}`)
      const workerURL = `/session/${sessionID}/worker`
      const get = () =>
        requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        )
      const post = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      const head = (yield* get()) as { head: string | null }
      const nudge = yield* post({
        action: "nudge",
        head: head.head,
        expiresAt: Date.now() + 10_000,
        prompt: { agent: "build", model, parts: [{ type: "text", text: "must not recover automatically" }] },
      })
      expect(nudge.status).toBe(409)
      expect(
        yield* database.db.get<{ state: string; fence: number }>(sql`
          SELECT state, fence FROM runtime_execution WHERE session_id=${sessionID}`),
      ).toEqual(before)
      expect(yield* llm.calls).toBe(1)
    }),
  )

  it.live("worker status discards broadcasts from an ended execution", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory } = yield* fixture
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const brandedSessionID = SessionID.make(sessionID)
      const messageID = MessageID.ascending()
      yield* sessions.updateMessage({
        id: messageID,
        sessionID: brandedSessionID,
        role: "user",
        time: { created: Date.now() },
        agent: "build",
        model: { providerID: ProviderV2.ID.make(model.providerID), modelID: ModelV2.ID.make(model.modelID) },
        tools: {},
      } satisfies SessionV1.User)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: brandedSessionID,
        messageID,
        type: "text",
        text: "stale broadcast",
      } satisfies SessionV1.TextPart)
      yield* ok(() => sdk.session.queueList({ sessionID }))
      const payload = prompt("stale broadcast")
      yield* database.db.run(sql`
        INSERT INTO session_queue (
          id, session_id, delivery, state, position, payload, submission, origin, message_id,
          worker_execution_id, owner, time_created
        ) VALUES (
          'orphaned-worker-steer', ${sessionID}, 'steer', 'pending', 1, ${JSON.stringify(payload)},
          ${JSON.stringify({ id: "orphaned-worker-steer", payload, delivery: "steer" })}, NULL,
          ${messageID}, 'dead-runner', NULL, ${Date.now()}
        )
      `)

      const status = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        headers: { authorization },
      }).pipe(Effect.flatMap((response) => response.json))
      expect(status).toMatchObject({ active: null, promptID: null, held: false, stopping: false })
      expect(
        yield* database.db.get<{ state: string }>(sql`
          SELECT state FROM session_queue WHERE id='orphaned-worker-steer'`),
      ).toMatchObject({ state: "deleted" })
      expect(yield* sessions.messages({ sessionID: brandedSessionID })).toHaveLength(0)
    }),
  )

  it.live("worker steer remains available after a nudge starts the root execution", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      yield* llm.push(reply().wait(gate.promise).text("nudge root started"))
      yield* llm.push(reply().text("nudge steer completed"))
      const workerURL = `/session/${sessionID}/worker`
      const nudge = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          action: "nudge",
          head: null,
          expiresAt: Date.now() + 10_000,
          prompt: { agent: "build", model, parts: [{ type: "text", text: "start the root" }] },
        }),
      })
      expect(nudge.status).toBe(200)
      yield* awaitWithTimeout(llm.wait(1), "nudged root did not start")
      const worker = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { active: string | null }
      if (!worker.active) throw new Error("Nudge did not publish an active execution")
      const steer = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "steer", active: worker.active, text: "broadcast to nudged root" }),
      })
      expect(steer.status).toBe(200)
      expect(yield* steer.json).toEqual({ status: "scheduled" })
      gate.resolve()
      yield* awaitWithTimeout(llm.wait(2), "steer for nudged root was not dispatched")
      yield* idle(sdk, sessionID)
    }),
  )

  it.live("future-dated nudges compact and advance queued successor inputs", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const userID = MessageID.ascending()
      const future = Date.now() + 60_000
      yield* sessions.updateMessage({
        id: userID,
        sessionID: SessionID.make(sessionID),
        role: "user",
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make(model.providerID),
          modelID: ModelV2.ID.make(model.modelID),
        },
        time: { created: future },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: SessionID.make(sessionID),
        messageID: userID,
        type: "text",
        text: "imported future prompt",
      })
      const assistantID = MessageID.ascending()
      yield* sessions.updateMessage({
        id: assistantID,
        sessionID: SessionID.make(sessionID),
        role: "assistant",
        parentID: userID,
        mode: "build",
        agent: "build",
        path: { cwd: directory, root: directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make(model.modelID),
        providerID: ProviderV2.ID.make(model.providerID),
        finish: "stop",
        time: { created: future + 1, completed: future + 2 },
      } satisfies SessionV1.Assistant)
      yield* llm.push(reply().text("overflowing nudge response").stop().usage({ input: 90_000, output: 1 }))
      yield* llm.push(reply().text("compaction summary").stop().usage({ input: 1, output: 1 }))
      yield* llm.push(reply().text("nudge continuation").stop().usage({ input: 1, output: 1 }))
      yield* llm.push(reply().text("queued successor response").stop().usage({ input: 1, output: 1 }))
      const workerURL = `/session/${sessionID}/worker`
      const current = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { head: string | null }
      expect(current.head).toBe(assistantID)
      const response = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          action: "nudge",
          head: current.head,
          expiresAt: Date.now() + 10_000,
          prompt: { agent: "build", model, parts: [{ type: "text", text: "advance future head" }] },
        }),
      })
      expect(response.status).toBe(200)
      yield* ok(() =>
        sdk.session.queueSubmit({
          sessionID,
          id: "future-successor",
          payload: prompt("successor after future nudge"),
        }),
      )
      yield* awaitWithTimeout(llm.wait(4), "future-dated compaction or queued successor did not dispatch")
      yield* idle(sdk, sessionID)
      const messages = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      const nudge = messages.find(
        (message) => message.info.role === "user" && message.parts.some(
          (part) => part.type === "text" && part.text === "advance future head",
        ),
      )
      expect(nudge?.info.time.created).toBeGreaterThan(future)
      const status = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { head: string | null }
      expect(status.head).not.toBe(assistantID)
      expect(yield* llm.calls).toBe(4)
      expect(
        yield* database.db.get<{ count: number }>(sql`
          SELECT COUNT(*) AS count FROM part
          WHERE session_id = ${sessionID} AND json_extract(data, '$.type') = 'compaction'
        `),
      ).toMatchObject({ count: 1 })
      expect(
        yield* database.db.get<{ state: string }>(sql`SELECT state FROM session_queue WHERE id='future-successor'`),
      ).toMatchObject({ state: "delivered" })
      expect(messages.some((message) => message.parts.some(
        (part) => part.type === "text" && part.text === "successor after future nudge",
      ))).toBe(true)
    }),
  )

  it.live("native compaction is ordered after a future-dated transcript head", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const userID = MessageID.ascending()
      const future = Date.now() + 60_000
      yield* sessions.updateMessage({
        id: userID,
        sessionID: SessionID.make(sessionID),
        role: "user",
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make(model.providerID),
          modelID: ModelV2.ID.make(model.modelID),
        },
        time: { created: future },
      })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: SessionID.make(sessionID),
        messageID: userID,
        type: "text",
        text: "future prompt before native compaction",
      })
      yield* sessions.updateMessage({
        id: MessageID.ascending(),
        sessionID: SessionID.make(sessionID),
        role: "assistant",
        parentID: userID,
        mode: "build",
        agent: "build",
        path: { cwd: directory, root: directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ModelV2.ID.make(model.modelID),
        providerID: ProviderV2.ID.make(model.providerID),
        finish: "stop",
        time: { created: future + 1, completed: future + 2 },
      } satisfies SessionV1.Assistant)
      yield* llm.text("native compaction summary")
      yield* ok(() =>
        sdk.session.queueSubmit({
          sessionID,
          id: "future-compact",
          payload: { kind: "compact", agent: "build", model },
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "future-dated native compaction was not dispatched")
      yield* idle(sdk, sessionID)
      const messages = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      const compact = messages.find((message) => message.info.id === "msg_queue_future-compact")
      expect(compact?.info.time.created).toBeGreaterThan(future + 1)
      expect(compact?.parts.some((part) => part.type === "compaction")).toBe(true)
      expect(yield* llm.calls).toBe(1)
    }),
  )

  it.live("worker nudge advances a future-dated transcript head", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const head = MessageID.ascending()
      const created = Date.now() + 60_000
      yield* sessions.updateMessage({
        id: head,
        sessionID: SessionID.make(sessionID),
        role: "user",
        agent: "build",
        model: {
          providerID: ProviderV2.ID.make(model.providerID),
          modelID: ModelV2.ID.make(model.modelID),
        },
        time: { created },
      } satisfies SessionV1.User)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: SessionID.make(sessionID),
        messageID: head,
        type: "text",
        text: "future transcript head",
      })
      const workerURL = `/session/${sessionID}/worker`
      const response = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          action: "nudge",
          head,
          expiresAt: Date.now() + 10_000,
          prompt: { agent: "build", model, parts: [{ type: "text", text: "advance the head" }] },
        }),
      })
      expect(response.status).toBe(200)
      yield* llm.text("head advanced")
      yield* awaitWithTimeout(llm.wait(1), "future-dated nudge did not dispatch")
      yield* idle(sdk, sessionID)
      const status = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((result) => result.json),
      )) as { head: string | null }
      expect(status.head).not.toBe(head)
    }),
  )

  it.live("worker nudge rejects admission while a standalone shell owns the runner", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      yield* sessions.setPermission({
        sessionID: SessionID.make(sessionID),
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const ready = `${directory}/worker-shell-ready`
      const release = `${directory}/worker-shell-release`
      const shell = sdk.session.shell({
        sessionID,
        agent: "build",
        command: `printf ready > '${ready}'; while [ ! -f '${release}' ]; do sleep 0.02; done; printf done`,
      })
      yield* pollWithTimeout(
        Effect.promise(async () => ((await Bun.file(ready).exists()) ? true : undefined)),
        "standalone shell did not start",
      )
      yield* llm.text("queued prompt completed")
      const queuedPrompt = sdk.session.promptAsync({
        sessionID,
        agent: "build",
        model,
        parts: [{ type: "text", text: "prompt queued behind shell" }],
      })
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const history = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
          return history.some((message) =>
            message.parts.some((part) => part.type === "text" && part.text.includes("prompt queued behind shell")),
          )
            ? true
            : undefined
        }),
        "prompt was not queued behind shell",
      )
      const workerURL = `/session/${sessionID}/worker`
      const current = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { active: string | null; promptID: string | null; head: string | null }
      expect(current).toMatchObject({ active: null, promptID: null })
      const nudge = yield* requestInDirectory(workerURL, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          action: "nudge",
          head: current.head,
          expiresAt: Date.now() + 10_000,
          prompt: { agent: "build", model, parts: [{ type: "text", text: "must not queue behind shell" }] },
        }),
      })
      expect(nudge.status).toBe(409)
      yield* Effect.promise(() => Bun.write(release, "go"))
      yield* Effect.promise(() => shell)
      yield* awaitWithTimeout(Effect.promise(() => queuedPrompt), "queued prompt did not run after shell")
      expect(JSON.stringify(yield* sessions.messages({ sessionID: SessionID.make(sessionID) }))).not.toContain(
        "must not queue behind shell",
      )
    }),
  )

  it.live("worker nudge rejects an active runtime lease before the runner starts", () =>
    Effect.gen(function* () {
      const { sessionID, directory, llm, sdk } = yield* fixture
      const database = yield* Database.Service
      const sessions = yield* Session.Service
      yield* llm.text("seed complete")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({ sessionID, agent: "build", model, parts: [{ type: "text", text: "seed" }] }),
      )
      yield* awaitWithTimeout(llm.wait(1), "seed execution did not start")
      yield* idle(sdk, sessionID)
      const before = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      const head = before.at(-1)?.info.id ?? null
      yield* database.db.run(sql`
        UPDATE runtime_execution SET state = 'active', desired_active = 1 WHERE session_id = ${sessionID}`)
      const response = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          action: "nudge",
          head,
          expiresAt: Date.now() + 10_000,
          prompt: { agent: "build", model, parts: [{ type: "text", text: "must not overlap command preparation" }] },
        }),
      })
      expect(response.status).toBe(409)
      expect(yield* sessions.messages({ sessionID: SessionID.make(sessionID) })).toHaveLength(before.length)
      expect(yield* llm.calls).toBe(1)
      yield* database.db.run(sql`
        UPDATE runtime_execution SET state = 'completed', desired_active = 0 WHERE session_id = ${sessionID}`)
    }),
  )

  it.live("worker stop and nudge account for pending child queue input", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const child = yield* ok(() => sdk.session.create({ title: "Child with queued work", parentID: sessionID }))
      yield* update(sdk, child.id, { action: "pause", paused: true })
      yield* ok(() => sdk.session.queueSubmit({ sessionID: child.id, id: "child-pending", payload: prompt("child input") }))
      const database = yield* Database.Service
      expect(
        yield* database.db.get(sql`SELECT 1 FROM runtime_execution WHERE session_id = ${child.id}`),
      ).toBeUndefined()
      const workerURL = `/session/${sessionID}/worker`
      const control = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const nudge = (head: string | null) =>
        control({
          action: "nudge",
          head,
          expiresAt: Date.now() + 10_000,
          prompt: { agent: "build", model, parts: [{ type: "text", text: "wake after child input clears" }] },
        })
      expect((yield* nudge(null)).status).toBe(409)
      expect((yield* control({ action: "stop", version: 1 })).status).toBe(200)
      expect(
        yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        ),
      ).toMatchObject({ held: true, stopping: true })
      const childQueue = yield* ok(() => sdk.session.queueList({ sessionID: child.id }))
      yield* ok(() =>
        sdk.session.queueUpdate({
          sessionID: child.id,
          revision: childQueue.revision,
          mutation: { action: "delete", id: "child-pending" },
        }),
      )
      expect(
        yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        ),
      ).toMatchObject({ held: true, stopping: false })
      expect((yield* control({ action: "resume", version: 2 })).status).toBe(200)
      yield* llm.text("nudge after child input clears")
      expect((yield* nudge(null)).status).toBe(200)
      yield* awaitWithTimeout(llm.wait(1), "nudge after child input clearing was not dispatched")
      yield* idle(sdk, sessionID)
    }),
  )

  it.live("worker nudge waits for unresolved managed command cleanup", () =>
    Effect.gen(function* () {
      const { sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      const workerURL = `/session/${sessionID}/worker`
      const nudge = () =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({
            action: "nudge",
            head: null,
            expiresAt: Date.now() + 10_000,
            prompt: { agent: "build", model, parts: [{ type: "text", text: "wait for cleanup" }] },
          }),
        })
      const now = Date.now()
      yield* database.db.run(sql`
        INSERT INTO managed_command
          (id, session_id, root_session_id, owner_instance, execution_generation, state, time_created, time_updated)
        VALUES ('worker-unknown-command', ${sessionID}, ${sessionID}, 'unknown-owner', 'managed-execution', 'unknown', ${now}, ${now})
      `)
      expect((yield* nudge()).status).toBe(409)
      yield* database.db.run(sql`DELETE FROM managed_command WHERE id = 'worker-unknown-command'`)
      yield* llm.text("nudge after cleanup")
      expect((yield* nudge()).status).toBe(200)
      yield* awaitWithTimeout(llm.wait(1), "nudge did not start after managed cleanup")
    }),
  )

  it.live("worker resume clears an idle cancelled execution without restarting it", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const database = yield* Database.Service
      const workerURL = `/session/${sessionID}/worker`
      const control = (body: unknown) =>
        requestInDirectory(workerURL, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      yield* llm.text("completed before cancellation")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({ sessionID, agent: "build", model, parts: [{ type: "text", text: "completed" }] }),
      )
      yield* awaitWithTimeout(llm.wait(1), "root did not complete before cancellation")
      yield* idle(sdk, sessionID)
      yield* database.db.run(sql`
        UPDATE runtime_execution SET state = 'cancelled', desired_active = 0 WHERE session_id = ${sessionID}`)
      expect((yield* control({ action: "stop", version: 1 })).status).toBe(200)
      expect((yield* control({ action: "resume", version: 2 })).status).toBe(200)
      expect(yield* llm.calls).toBe(1)
      expect(
        yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        ),
      ).toMatchObject({ held: false, stopping: false })

      yield* llm.text("new explicitly nudged execution")
      const current = (yield* requestInDirectory(workerURL, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )) as { head: string | null }
      expect(
        (
          yield* control({
            action: "nudge",
            head: current.head,
            expiresAt: Date.now() + 10_000,
            prompt: { agent: "build", model, parts: [{ type: "text", text: "explicitly restart" }] },
          })
        ).status,
      ).toBe(200)
      yield* awaitWithTimeout(llm.wait(2), "explicit nudge did not start new work")
      yield* idle(sdk, sessionID)
    }),
  )

  it.live("worker execution identity changes before queued shell work takes over", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      yield* sessions.setPermission({
        sessionID: SessionID.make(sessionID),
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const gate = Promise.withResolvers<void>()
      const releaseShell = `${directory}/rollover-shell-release`
      const shellReady = `${directory}/rollover-shell-ready`
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      yield* Effect.addFinalizer(() => Effect.promise(() => Bun.write(releaseShell, "go")))
      yield* llm.push(reply().wait(gate.promise).text("first root completed").stop())
      yield* llm.push(reply().text("shell root completed"))
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "first root" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "first root did not start")
      const url = `/session/${sessionID}/worker`
      const get = () =>
        requestInDirectory(url, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        )
      const first = (yield* get()) as { active: string | null; promptID: string | null }
      if (!first.active || !first.promptID) throw new Error("Missing initial worker execution")
      yield* Effect.promise(() =>
        sdk.session.queueSubmit({
          sessionID,
          id: "rollover-shell",
          payload: {
            kind: "shell",
            agent: "build",
            model,
            command: `printf ready > '${shellReady}'; while [ ! -f '${releaseShell}' ]; do sleep 0.02; done; printf done`,
          },
        }),
      )
      gate.resolve()
      yield* pollWithTimeout(
        Effect.promise(async () => ((await Bun.file(shellReady).exists()) ? true : undefined)),
        "queued shell did not start",
      )
      const current = (yield* get()) as { active: string | null; promptID: string | null }
      expect(current.active).not.toBe(first.active)
      expect(current.active).not.toBeNull()
      expect(current.promptID).toBe("msg_queue_rollover-shell")
      const stale = yield* requestInDirectory(url, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "steer", active: first.active, text: "stale shell broadcast" }),
      })
      expect(stale.status).toBe(409)
      yield* Effect.promise(() => Bun.write(releaseShell, "go"))
      yield* idle(sdk, sessionID)
    }),
  )

  it.live("a pending ordinary prompt does not replace the active assignment prompt", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const queue = yield* SessionQueue.Service
      const sessions = yield* Session.Service
      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      yield* llm.push(reply().wait(gate.promise).text("first assignment complete").stop())
      yield* llm.push(reply().text("second assignment complete").stop())
      const url = `/session/${sessionID}/worker`
      const get = () =>
        requestInDirectory(url, directory, { headers: { authorization } }).pipe(
          Effect.flatMap((response) => response.json),
        )
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "first assignment" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "first assignment did not start")
      const first = (yield* get()) as { active: string | null; promptID: string | null }
      if (!first.active || !first.promptID) throw new Error("Missing initial worker assignment")
      expect(String((yield* queue.workerControl(SessionID.make(sessionID))).promptID)).toBe(first.promptID)
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "queued ordinary assignment" }],
        }),
      )
      expect(String((yield* queue.workerControl(SessionID.make(sessionID))).promptID)).toBe(first.promptID)
      const current = (yield* get()) as { active: string | null; promptID: string | null }
      expect(current).toMatchObject({ active: first.active, promptID: first.promptID })
      gate.resolve()
      yield* awaitWithTimeout(llm.wait(2), "queued ordinary prompt was not processed")
      yield* idle(sdk, sessionID)
      expect(
        JSON.stringify(yield* sessions.messages({ sessionID: SessionID.make(sessionID) })),
      ).toContain("queued ordinary assignment")
    }),
  )

  it.live("worker steer keeps the active agent and StructuredOutput format", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      const format = new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        retryCount: 0,
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
      })
      yield* llm.push(reply().wait(gate.promise).tool("StructuredOutput", { answer: "first response" }))
      yield* llm.push(reply().tool("StructuredOutput", { answer: "steer completed" }))
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          format,
          system: "Preserve the active run instructions",
          parts: [{ type: "text", text: "Run the first tool" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "structured root did not start")
      const status = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        headers: { authorization },
      }).pipe(Effect.flatMap((response) => response.json))
      const active = (status as { active: string | null }).active
      const promptID = (status as { promptID: string | null }).promptID
      if (!active) throw new Error("Missing active worker identity")
      if (!promptID) throw new Error("Missing active worker prompt")
      expect(active).not.toBe(promptID)
      const steer = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "steer", active, text: "Steer this active turn" }),
      })
      expect(steer.status).toBe(200)
      expect(yield* steer.json).toEqual({ status: "scheduled" })
      const secondSteer = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "steer", active, text: "A second broadcast for the same execution" }),
      })
      expect(secondSteer.status).toBe(200)
      expect(yield* secondSteer.json).toEqual({ status: "scheduled" })
      const before = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      const pendingSteer = before.find(
        (message) =>
          message.info.role === "user" &&
          message.info.id !== promptID &&
          message.parts.some((part) => part.type === "text" && part.text === "Steer this active turn"),
      )
      if (!pendingSteer) throw new Error("Missing unconsumed worker broadcast")
      const afterID = MessageID.ascending()
      const rootAssignment = before.find((message) => message.info.id === promptID)
      if (!rootAssignment || rootAssignment.info.role !== "user") throw new Error("Missing root assignment")
      yield* sessions.updateMessage({ ...rootAssignment.info, id: afterID, time: { created: Date.now() + 10_000 } })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: SessionID.make(sessionID),
        messageID: afterID,
        type: "text",
        text: "after the fork target",
      })
      const beforeTarget = yield* ok(() => sdk.session.fork({ sessionID, messageID: afterID }))
      expect(
        JSON.stringify(yield* sessions.messages({ sessionID: SessionID.make(beforeTarget.id) })),
      ).not.toContain("after the fork target")
      yield* sessions.removeMessage({ sessionID: SessionID.make(sessionID), messageID: afterID })
      const beforeDelivery = yield* ok(() => sdk.session.fork({ sessionID }))
      expect(JSON.stringify(yield* sessions.messages({ sessionID: SessionID.make(beforeDelivery.id) }))).not.toContain(
        "Steer this active turn",
      )
      gate.resolve()
      yield* awaitWithTimeout(llm.wait(2), "steered structured turn did not dispatch")
      yield* idle(sdk, sessionID)
      const history = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
       const root = history.find((message) => message.info.role === "user" && message.info.id === promptID)
      if (!root || root.info.role !== "user") throw new Error("Missing root worker prompt")
       const steered = history.filter((message) => message.info.role === "user" && message.info.id !== promptID)
      expect(steered).toHaveLength(2)
      expect(steered[0]?.info).toMatchObject({
        agent: "build",
        model: root.info.model,
        format,
        system: "Preserve the active run instructions",
      })
      expect(
        history.some(
          (message) => message.info.role === "assistant" && message.info.structured?.answer === "steer completed",
        ),
      ).toBe(true)
      const afterDelivery = yield* ok(() => sdk.session.fork({ sessionID }))
      expect(JSON.stringify(yield* sessions.messages({ sessionID: SessionID.make(afterDelivery.id) }))).toContain(
        "Steer this active turn",
      )
      expect(yield* llm.calls).toBe(2)
      expect(
        (yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ action: "stop", version: 1 }),
        })).status,
      ).toBe(200)
      expect(
        (yield* sessions.messages({ sessionID: SessionID.make(sessionID) })).some(
          (message) => message.info.id === steered[0]?.info.id,
        ),
      ).toBe(true)
    }),
  )

  it.live("worker stop refuses a StructuredOutput tool returned by an in-flight turn", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      const format = new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        retryCount: 0,
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
      })
      yield* llm.push(reply().wait(gate.promise).tool("StructuredOutput", { answer: "must not be accepted" }))
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          format,
          parts: [{ type: "text", text: "wait for a structured response" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "structured root did not start")
      const stopped = yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "stop", version: 1 }),
      })
      expect(stopped.status).toBe(200)
      gate.resolve()
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const worker = (yield* requestInDirectory(`/session/${sessionID}/worker`, directory, {
            headers: { authorization },
          }).pipe(Effect.flatMap((response) => response.json))) as { stopping: boolean }
          return worker.stopping ? undefined : true
        }),
        "structured root did not settle after stop",
      )
      const history = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      const assistant = history.findLast((message) => message.info.role === "assistant")
      expect(assistant?.info.role === "assistant" ? assistant.info.structured : undefined).toBeUndefined()
      expect(
        assistant?.parts.find((part) => part.type === "tool" && part.tool === "StructuredOutput"),
      ).toMatchObject({ state: { status: "completed", metadata: { stopped: true } } })
      expect(yield* llm.calls).toBe(1)
    }),
  )

  it.live("worker stop discards a scheduled steer before its next provider turn", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      yield* llm.push(reply().wait(gate.promise).text("root completed"))
      yield* llm.push(reply().text("must not dispatch"))
      yield* Effect.promise(() =>
        sdk.session.promptAsync({ sessionID, agent: "build", model, parts: [{ type: "text", text: "Start root" }] }),
      )
      yield* awaitWithTimeout(llm.wait(1), "root provider did not start")
      const url = `/session/${sessionID}/worker`
      const status = yield* requestInDirectory(url, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )
      const active = (status as { active: string | null }).active
      if (!active) throw new Error("Missing active worker identity")
      const post = (body: unknown) =>
        requestInDirectory(url, directory, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      expect((yield* post({ action: "steer", active, text: "discard me" })).status).toBe(200)
      expect((yield* post({ action: "stop", version: 1 })).status).toBe(200)
      gate.resolve()
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const history = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
          return history.some(
            (message) => message.info.role === "assistant" && message.info.time.completed !== undefined,
          )
            ? true
            : undefined
        }),
        "root turn did not settle at the worker hold",
      )
      expect(yield* llm.calls).toBe(1)
      const history = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      expect(history.filter((message) => message.info.role === "user")).toHaveLength(1)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const worker = yield* requestInDirectory(url, directory, { headers: { authorization } }).pipe(
            Effect.flatMap((response) => response.json),
          )
          const statuses = yield* ok(() => sdk.session.status())
          return (worker as { active: string | null; stopping: boolean }).active === null &&
            !(worker as { stopping: boolean }).stopping &&
            (!statuses[sessionID] || statuses[sessionID].type === "idle")
            ? true
            : undefined
        }),
        "held worker did not settle",
      )
      expect(yield* (yield* requestInDirectory(url, directory, { headers: { authorization } })).json).toMatchObject({
        held: true,
        stopping: false,
      })
      expect((yield* post({ action: "resume", version: 2 })).status).toBe(200)
      yield* idle(sdk, sessionID)
      expect(JSON.stringify(yield* llm.inputs)).not.toContain("discard me")
    }),
  )

  it.live("worker steers from an ended execution are removed before a later turn", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const gate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
      yield* llm.push(reply().wait(gate.promise).text("root completed"))
      yield* Effect.promise(() =>
        sdk.session.promptAsync({ sessionID, agent: "build", model, parts: [{ type: "text", text: "Start root" }] }),
      )
      yield* awaitWithTimeout(llm.wait(1), "root provider did not start")
      const url = `/session/${sessionID}/worker`
      const status = yield* requestInDirectory(url, directory, { headers: { authorization } }).pipe(
        Effect.flatMap((response) => response.json),
      )
      const active = (status as { active: string | null }).active
      if (!active) throw new Error("Missing active worker identity")
      const steer = yield* requestInDirectory(url, directory, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ action: "steer", active, text: "discard after execution rollover" }),
      })
      expect(steer.status).toBe(200)
      yield* database.db.run(sql`UPDATE session_queue SET worker_execution_id='old-execution'
        WHERE session_id=${sessionID} AND delivery='steer'`)
      gate.resolve()
      yield* idle(sdk, sessionID)
      const history = yield* sessions.messages({ sessionID: SessionID.make(sessionID) })
      expect(history.filter((message) => message.info.role === "user")).toHaveLength(1)
      expect(JSON.stringify(yield* llm.inputs)).not.toContain("discard after execution rollover")
    }),
  )

  for (const profile of ["managed", "plugins", "unmanaged"] as const) {
    it.live(`enrolls only fresh managed roots without untracked plugin authority (${profile})`, () =>
      Effect.gen(function* () {
        const previous = {
          profile: process.env.OPENCODE_MANAGED_PROFILE,
          plugins: process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST,
        }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previous.profile === undefined) delete process.env.OPENCODE_MANAGED_PROFILE
            else process.env.OPENCODE_MANAGED_PROFILE = previous.profile
            if (previous.plugins === undefined) delete process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST
            else process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST = previous.plugins
          }),
        )
        process.env.OPENCODE_MANAGED_PROFILE = profile === "unmanaged" ? "0" : "1"
        process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST = profile === "plugins" ? '["trusted-plugin"]' : "[]"
        const { sessionID } = yield* fixture
        expect(yield* runtime.commandStatus(sessionID)).toBe(profile === "managed" ? "drained" : "unknown")
        // Neither another server profile nor a later configuration change can upgrade this root.
        process.env.OPENCODE_MANAGED_PROFILE = "1"
        process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST = "[]"
        const database = yield* Database.Service
        yield* ManagedCommand.enrollCreatedRoot(database, sessionID)
        expect(yield* runtime.commandStatus(sessionID)).toBe(profile === "managed" ? "drained" : "unknown")
      }),
    )
  }

  it.live(
    "round-trips all payload contracts and deduplicates concurrent admissions without transcript or busy state",
    () =>
      Effect.gen(function* () {
        const { sdk, sessionID, llm } = yield* fixture
        const initial = yield* ok(() => sdk.session.queueList({ sessionID }))
        expect(initial).toEqual({ sessionID, revision: 0, paused: false, blocked: false, items: [] })
        const paused = yield* update(sdk, sessionID, { action: "pause", paused: true })
        const attachment = {
          type: "file" as const,
          mime: "text/plain",
          filename: "context.txt",
          url: "data:text/plain;base64,Y29udGV4dA==",
        }
        const payloads: SessionQueueV1Payload[] = [
          {
            kind: "prompt",
            agent: "build",
            model,
            variant: "careful",
            system: "Preserve the complete queued request",
            tools: { bash: false, read: true },
            format: {
              type: "json_schema",
              retryCount: 2,
              schema: { type: "object", properties: { answer: { type: "string" } } },
            },
            parts: [
              {
                type: "text",
                text: "queued request",
                metadata: { origin: "sdk", nested: { count: 2 } },
                ignored: false,
              },
              attachment,
              { type: "agent", name: "general", source: { value: "@general", start: 0, end: 8 } },
              { type: "subtask", agent: "general", prompt: "inspect context", description: "inspection", model },
            ],
          },
          {
            kind: "command",
            agent: "build",
            model,
            variant: "careful",
            command: "inspect",
            arguments: "a b",
            parts: [attachment],
          },
          // Admission only: pause prevents this shell payload from ever executing.
          { kind: "shell", agent: "build", model, variant: "careful", command: "printf queue-contract" },
          { kind: "compact", agent: "build", model, variant: "careful" },
        ]
        const submissions = payloads.map((payload, index) => ({ id: `contract-${index}`, payload }))
        const responses = yield* Effect.promise(() =>
          Promise.all(
            [...submissions, submissions[0]].map((submission) => sdk.session.queueSubmit({ sessionID, ...submission })),
          ),
        )
        expect(responses.map((result) => result.response.status)).toEqual([200, 200, 200, 200, 200])
        const listed = yield* ok(() => sdk.session.queueList({ sessionID }))
        expect(listed.paused).toBe(true)
        expect(listed.blocked).toBe(false)
        expect(listed.revision).toBe(paused.revision + submissions.length)
        expect(listed.items.filter((item) => item.delivery === "queue")).toHaveLength(4)
        for (const submission of submissions) {
          expect(listed.items.find((item) => item.id === submission.id)).toEqual({
            ...submission,
            sessionID,
            delivery: "queue",
            state: "pending",
            position: expect.any(Number),
            created: expect.any(Number),
          })
        }
        const retried = yield* ok(() => sdk.session.queueSubmit({ sessionID, ...submissions[0] }))
        expect(retried).toEqual(listed)
        const conflict = yield* Effect.promise(() =>
          sdk.session.queueSubmit({
            sessionID,
            ...submissions[0],
            payload: prompt("different request"),
          }),
        )
        expect(conflict.response.status).toBe(409)
        expect(conflict.error).toMatchObject({ _tag: "ConflictError", resource: sessionID })
        const changedPlacement = yield* Effect.promise(() =>
          sdk.session.queueSubmit({
            sessionID,
            ...submissions[0],
            front: true,
          }),
        )
        expect(changedPlacement.response.status).toBe(409)
        expect(yield* ok(() => sdk.session.queueList({ sessionID }))).toEqual(listed)
        expect(yield* ok(() => sdk.session.messages({ sessionID }))).toEqual([])
        expect((yield* ok(() => sdk.session.status()))[sessionID]?.type ?? "idle").toBe("idle")
        expect(yield* llm.calls).toBe(0)
      }),
  )

  it.live("treats async prompts as ordinary prompts after cancellation", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, llm } = yield* fixture
      yield* llm.text("initial result")
      yield* ok(() =>
        sdk.session.prompt({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "start session" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "initial session prompt did not run")
      yield* idle(sdk, sessionID)

      yield* llm.text("PTY completion result")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "<pty_exited>\nID: pty_test\n</pty_exited>" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(2), "PTY notification did not resume the completed session")
      yield* idle(sdk, sessionID)
      expect(yield* llm.calls).toBe(2)

      const cancelledSession = yield* ok(() => sdk.session.create({ title: "Cancelled PTY notification" }))
      const release = Promise.withResolvers<void>()
      yield* llm.hold("active result", release.promise)
      yield* llm.text("must not run")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID: cancelledSession.id,
          agent: "build",
          model,
          parts: [{ type: "text", text: "start cancellable session" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(3), "cancellable session prompt did not start")
      yield* ok(() => sdk.session.abort({ sessionID: cancelledSession.id }))
      const cancelledRuntime = yield* Database.Service.use(({ db }) =>
        db.get<{ state: string; fence: number }>(sql`
          SELECT state, fence FROM runtime_execution WHERE session_id = ${cancelledSession.id}
        `),
      )
      expect(cancelledRuntime?.state).toBe("cancelled")
      release.resolve()
      yield* idle(sdk, cancelledSession.id)

      yield* llm.text("must not run")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID: cancelledSession.id,
          agent: "build",
          model,
          parts: [{ type: "text", text: "late PTY completion" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(4), "ordinary async prompt did not resume after cancellation")
      expect(yield* llm.calls).toBe(4)
      yield* idle(sdk, cancelledSession.id)
    }),
  )

  it.live("retires roots and rejects subsequent prompt and queue admissions", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const server = yield* HttpServer.HttpServer
      const response = yield* Effect.promise(() =>
        fetch(
          `${HttpServer.formatAddress(server.address)}/session/${sessionID}/retire?directory=${encodeURIComponent(directory)}`,
          { method: "POST", headers: { authorization } },
        ),
      )
      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({
        rootSessionID: sessionID,
        sessionIDs: [sessionID],
        commandStatus: "unknown",
      })
      const payload = { sessionID, agent: "build", model, parts: [{ type: "text" as const, text: "after retirement" }] }
      expect((yield* Effect.promise(() => sdk.session.prompt(payload))).response.status).toBe(409)
      expect((yield* Effect.promise(() => sdk.session.promptAsync(payload))).response.status).toBe(409)
      expect((yield* Effect.promise(() => sdk.session.summarize({ sessionID, ...model }))).response.status).toBe(409)
      const shell = yield* Effect.promise(() =>
        sdk.session.shell({ sessionID, agent: "build", command: "echo forbidden" }),
      )
      expect(shell.response.status).toBe(409)
      expect(shell.error).toMatchObject({ _tag: "ConflictError", resource: sessionID })
      expect(
        (yield* Effect.promise(() => sdk.session.command({ sessionID, command: "missing", arguments: "" }))).response
          .status,
      ).toBe(409)
      expect(
        (yield* Effect.promise(() =>
          sdk.session.queueSubmit({ sessionID, id: randomUUID(), payload: prompt("queued") }),
        )).response.status,
      ).toBe(409)
      expect(yield* llm.calls).toBe(0)
    }),
  )

  it.live("returns bounded retirement status while an admitted local lease is held", () =>
    Effect.gen(function* () {
      const { sessionID, directory } = yield* fixture
      const admission = yield* runtime.admit({ sessionID, directory, manualRecovery: true })
      yield* Effect.addFinalizer(() => runtime.release(sessionID, admission.fence))
      const done = yield* Deferred.make<number>()
      const server = yield* HttpServer.HttpServer
      yield* Effect.promise(() =>
        fetch(
          `${HttpServer.formatAddress(server.address)}/session/${sessionID}/retire?directory=${encodeURIComponent(directory)}`,
          {
            method: "POST",
            headers: { authorization },
          },
        ),
      ).pipe(
        Effect.flatMap((response) => Deferred.succeed(done, response.status)),
        Effect.forkScoped,
      )
      yield* pollWithTimeout(
        Database.Service.use(({ db }) =>
          db.get<{ session_id: string }>(
            sql`SELECT session_id FROM runtime_retirement WHERE session_id = ${sessionID}`,
          ),
        ),
        "retirement barrier was not committed",
      )
      expect(yield* awaitWithTimeout(Deferred.await(done), "retirement waited for a held lease")).toBe(200)
      yield* runtime.release(sessionID, admission.fence)
    }),
  )

  it.live("interrupts descendants during retirement even when the root already has a cancellation owner", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const child = yield* ok(() => sdk.session.create({ parentID: sessionID }))
      const release = Promise.withResolvers<void>()
      yield* llm.hold("child", release.promise)
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID: child.id,
          agent: "build",
          model,
          parts: [{ type: "text", text: "start child" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "child prompt did not start")
      expect(yield* runtime.cancel(sessionID)).toBe(true)
      yield* Effect.addFinalizer(() => runtime.finishCancel(sessionID))
      const server = yield* HttpServer.HttpServer
      const response = yield* Effect.promise(() =>
        fetch(
          `${HttpServer.formatAddress(server.address)}/session/${sessionID}/retire?directory=${encodeURIComponent(directory)}`,
          { method: "POST", headers: { authorization } },
        ),
      )
      expect(response.status).toBe(200)
      yield* awaitWithTimeout(runtime.waitForIdle(child.id), "retirement skipped the descendant interruption")
      // The retire handler must not acknowledge the owner's cancellation marker.
      expect(yield* runtime.cancel(sessionID)).toBe(false)
    }),
  )

  it.live("keeps retirement durable when the caller abandons the request", () =>
    Effect.gen(function* () {
      const { sessionID, directory, sdk } = yield* fixture
      const admission = yield* runtime.admit({ sessionID, directory, manualRecovery: true })
      yield* Effect.addFinalizer(() => runtime.release(sessionID, admission.fence))
      const controller = new AbortController()
      const server = yield* HttpServer.HttpServer
      const url = `${HttpServer.formatAddress(server.address)}/session/${sessionID}/retire?directory=${encodeURIComponent(directory)}`
      const pending = fetch(url, { method: "POST", headers: { authorization }, signal: controller.signal }).catch(
        () => undefined,
      )
      yield* pollWithTimeout(
        Database.Service.use(({ db }) =>
          db.get<{ session_id: string }>(
            sql`SELECT session_id FROM runtime_retirement WHERE session_id = ${sessionID}`,
          ),
        ),
        "retirement barrier was not committed",
      )
      controller.abort()
      // A bounded retirement may already have returned before abort reaches the transport.
      yield* Effect.promise(() => pending)
      expect(
        (yield* Effect.promise(() =>
          sdk.session.promptAsync({ sessionID, agent: "build", model, parts: [{ type: "text", text: "after" }] }),
        )).response.status,
      ).toBe(409)
      yield* runtime.release(sessionID, admission.fence)
      const retry = yield* Effect.promise(() => fetch(url, { method: "POST", headers: { authorization } }))
      expect(retry.status).toBe(200)
      expect((yield* Effect.promise(() => retry.json())).commandStatus).toBe("unknown")
    }),
  )

  it.live("joins concurrent abort and retirement of an active session", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      const release = Promise.withResolvers<void>()
      yield* llm.hold("active", release.promise)
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
      yield* Effect.promise(() =>
        sdk.session.promptAsync({
          sessionID,
          agent: "build",
          model,
          parts: [{ type: "text", text: "start" }],
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "prompt did not start")
      const server = yield* HttpServer.HttpServer
      const [abort, retired] = yield* Effect.all(
        [
          Effect.promise(() => sdk.session.abort({ sessionID })),
          Effect.promise(() =>
            fetch(
              `${HttpServer.formatAddress(server.address)}/session/${sessionID}/retire?directory=${encodeURIComponent(directory)}`,
              {
                method: "POST",
                headers: { authorization },
              },
            ),
          ),
        ],
        { concurrency: "unbounded" },
      )
      expect(abort.response.status).toBe(200)
      expect(retired.status).toBe(200)
      expect(["draining", "unknown"]).toContain((yield* Effect.promise(() => retired.json())).commandStatus)
      expect(
        (yield* Effect.promise(() =>
          sdk.session.promptAsync({
            sessionID,
            agent: "build",
            model,
            parts: [{ type: "text", text: "after" }],
          }),
        )).response.status,
      ).toBe(409)
    }),
  )

  it.live("uses revisions and stable IDs for reorder, delete, conversion, and queue-only clear", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, llm } = yield* fixture
      yield* update(sdk, sessionID, { action: "pause", paused: true })
      for (const id of ["one", "two", "front"]) {
        yield* ok(() =>
          sdk.session.queueSubmit({
            sessionID,
            id,
            payload: prompt(id),
            front: id === "front",
          }),
        )
      }
      const before = yield* ok(() => sdk.session.queueList({ sessionID }))
      expect(before.items.map((item) => item.id)).toEqual(["front", "one", "two"])
      const reordered = yield* update(sdk, sessionID, {
        action: "reorder",
        delivery: "queue",
        ids: ["two", "front", "one"],
      })
      expect(reordered.items.map((item) => item.id)).toEqual(["two", "front", "one"])
      expect(reordered.items.map((item) => item.payload)).toEqual([
        before.items[2].payload,
        before.items[0].payload,
        before.items[1].payload,
      ])
      const stale = yield* Effect.promise(() =>
        sdk.session.queueUpdate({
          sessionID,
          revision: before.revision,
          mutation: { action: "clear" },
        }),
      )
      expect(stale.response.status).toBe(409)
      expect(stale.error).toMatchObject({ _tag: "ConflictError" })
      expect(yield* ok(() => sdk.session.queueList({ sessionID }))).toEqual(reordered)
      const deleted = yield* update(sdk, sessionID, { action: "delete", id: "front" })
      expect(deleted.items.map((item) => item.id)).toEqual(["two", "one"])

      const steer = yield* ok(() =>
        sdk.session.prompt({
          sessionID,
          agent: "build",
          model,
          noReply: true,
          parts: [{ type: "text", text: "convert me" }],
        }),
      )
      const converted = yield* update(sdk, sessionID, { action: "convert", id: steer.info.id, delivery: "queue" })
      expect(converted.items.find((item) => item.id === steer.info.id)).toMatchObject({
        delivery: "queue",
        state: "pending",
      })
      expect(converted.items.find((item) => item.id === steer.info.id)?.messageID).toBeUndefined()
      expect(yield* ok(() => sdk.session.messages({ sessionID }))).toEqual([])
      const preserved = yield* ok(() =>
        sdk.session.prompt({
          sessionID,
          agent: "build",
          model,
          noReply: true,
          parts: [{ type: "text", text: "keep this steer" }],
        }),
      )
      const cleared = yield* update(sdk, sessionID, { action: "clear" })
      expect(cleared.items).toHaveLength(1)
      expect(cleared.items[0]).toMatchObject({
        id: preserved.info.id,
        messageID: preserved.info.id,
        delivery: "steer",
        state: "pending",
      })
      expect((yield* ok(() => sdk.session.messages({ sessionID }))).map((message) => message.info.id)).toEqual([
        preserved.info.id,
      ])
      expect(yield* llm.calls).toBe(0)
    }),
  )

  for (const scope of ["directory", "project"]) {
    it.live(`rejects an out-of-${scope} session on every queue route`, () =>
      Effect.gen(function* () {
        const { sdk, sessionID, directory, llm } = yield* fixture
        yield* update(sdk, sessionID, { action: "pause", paused: true })
        const sameProject = `${directory}/nested`
        yield* FSUtil.Service.use((fs) => fs.ensureDir(sameProject))
        const target =
          scope === "directory" ? sameProject : yield* tmpdirScoped({ git: true, config: testProviderConfig(llm.url) })
        const local = yield* ok(() => sdk.project.current())
        const foreign = yield* client(target)
        const project = yield* ok(() => foreign.project.current())
        expect(project.id === local.id).toBe(scope === "directory")
        const results = yield* Effect.promise(() =>
          Promise.all([
            foreign.session.queueList({ sessionID, directory: target }),
            foreign.session.queueSubmit({
              sessionID,
              directory: target,
              id: "foreign",
              payload: prompt("foreign"),
            }),
            foreign.session.queueUpdate({
              sessionID,
              directory: target,
              revision: 1,
              mutation: { action: "clear" },
            }),
            foreign.session.queueFlush({ sessionID, directory: target }),
          ]),
        )
        expect(results.map((result) => result.response.status)).toEqual([403, 403, 403, 403])
        expect(results.every((result) => result.error?._tag === "ForbiddenError")).toBe(true)
        expect((yield* ok(() => sdk.session.queueList({ sessionID }))).items).toEqual([])
        expect(yield* llm.calls).toBe(0)
      }),
    )
  }

  it.live("rejects missing and archived sessions on every queue route", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, llm } = yield* fixture
      const missing = yield* Effect.promise(() =>
        Promise.all([
          sdk.session.queueList({ sessionID: "ses_missing" }),
          sdk.session.queueSubmit({
            sessionID: "ses_missing",
            id: "missing",
            payload: prompt("missing"),
          }),
          sdk.session.queueUpdate({
            sessionID: "ses_missing",
            revision: 0,
            mutation: { action: "clear" },
          }),
          sdk.session.queueFlush({ sessionID: "ses_missing" }),
        ]),
      )
      expect(missing.map((result) => result.response.status)).toEqual([404, 404, 404, 404])
      yield* ok(() => sdk.session.update({ sessionID, time: { archived: Date.now() } }))
      const archived = yield* Effect.promise(() =>
        Promise.all([
          sdk.session.queueList({ sessionID }),
          sdk.session.queueSubmit({ sessionID, id: "archived", payload: prompt("archived") }),
          sdk.session.queueUpdate({ sessionID, revision: 0, mutation: { action: "clear" } }),
          sdk.session.queueFlush({ sessionID }),
        ]),
      )
      expect(archived.map((result) => result.response.status)).toEqual([409, 409, 409, 409])
      expect(archived.every((result) => result.error?._tag === "ConflictError")).toBe(true)
      expect(yield* llm.calls).toBe(0)
    }),
  )

  it.live("applies existing basic authentication middleware to all queue operations", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, directory, llm } = yield* fixture
      yield* update(sdk, sessionID, { action: "pause", paused: true })
      for (const password of [undefined, "wrong", "queue-secret"]) {
        const authenticated = yield* client(
          directory,
          password
            ? {
                authorization: `Basic ${Buffer.from(`queue-user:${password}`).toString("base64")}`,
              }
            : {},
        )
        const results = yield* Effect.forEach(
          [
            () => authenticated.session.queueList({ sessionID }),
            () =>
              authenticated.session.queueUpdate({
                sessionID,
                revision: 1,
                mutation: { action: "pause", paused: true },
              }),
            () =>
              authenticated.session.queueSubmit({
                sessionID,
                id: "auth",
                payload: prompt("authorized"),
              }),
            () => authenticated.session.queueFlush({ sessionID: "ses_missing" }),
          ],
          (request) => Effect.promise(request),
        )
        if (password !== "queue-secret") {
          expect(results.map((result) => result.response.status)).toEqual([401, 401, 401, 401])
          continue
        }
        // The missing-session response proves an authenticated flush reached its handler without executing work.
        expect(results.map((result) => result.response.status)).toEqual([200, 200, 200, 404])
      }
      expect(yield* llm.calls).toBe(0)
    }),
  )

  it.live("delivers typed queue revision invalidations through the native SDK event stream", () =>
    Effect.gen(function* () {
      const { sdk, sessionID } = yield* fixture
      const controller = new AbortController()
      yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
      const events = yield* Effect.promise(() => sdk.event.subscribe(undefined, { signal: controller.signal }))
      const ready = yield* Deferred.make<void>()
      const received = yield* Deferred.make<EventSessionQueueChanged>()
      yield* Effect.promise(async () => {
        for await (const event of events.stream) {
          if (event.type === "server.connected") Deferred.doneUnsafe(ready, Effect.void)
          if (event.type !== "session.queue.changed" || event.properties.sessionID !== sessionID) continue
          Deferred.doneUnsafe(received, Effect.succeed(event))
          return
        }
      }).pipe(Effect.forkScoped)
      yield* awaitWithTimeout(Deferred.await(ready), "SDK event stream did not connect")
      const paused = yield* update(sdk, sessionID, { action: "pause", paused: true })
      const changed = yield* awaitWithTimeout(Deferred.await(received), "queue revision event was not delivered")
      expect(changed).toEqual({
        id: expect.any(String),
        type: "session.queue.changed",
        properties: { sessionID, revision: paused.revision },
      })
      expect(yield* ok(() => sdk.session.queueList({ sessionID }))).toEqual(paused)
    }),
  )

  it.live("converts a paused queued prompt into a visible steer at the next successful provider boundary", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, llm } = yield* fixture
      const release = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
      yield* llm.hold("initial result", release.promise)
      yield* llm.text("steer result")
      yield* Effect.promise(() =>
        sdk.session.promptAsync({ sessionID, agent: "build", model, parts: [{ type: "text", text: "initial input" }] }),
      )
      yield* awaitWithTimeout(llm.wait(1), "initial provider call did not start")
      yield* update(sdk, sessionID, { action: "pause", paused: true })
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "convert", payload: prompt("steer input") }))
      expect(
        (yield* ok(() => sdk.session.messages({ sessionID }))).filter((message) => message.info.role === "user"),
      ).toHaveLength(1)
      const converted = yield* update(sdk, sessionID, { action: "convert", id: "convert", delivery: "steer" })
      expect(converted.paused).toBe(true)
      expect(converted.items).toMatchObject([
        { id: "convert", messageID: "msg_queue_convert", delivery: "steer", state: "pending" },
      ])
      const bubble = (yield* ok(() => sdk.session.messages({ sessionID }))).find(
        (message) => message.info.id === "msg_queue_convert",
      )
      expect(bubble?.info.role).toBe("user")
      expect(bubble?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "steer input" }))
      expect(yield* llm.calls).toBe(1)
      release.resolve()
      yield* awaitWithTimeout(llm.wait(2), "converted steer did not execute")
      yield* idle(sdk, sessionID)
      expect(JSON.stringify((yield* llm.inputs)[1])).toContain("steer input")
      expect((yield* ok(() => sdk.session.queueList({ sessionID }))).items).toEqual([])
      const messages = yield* ok(() => sdk.session.messages({ sessionID }))
      expect(
        messages
          .filter((message) => message.info.role === "assistant")
          .map((message) => message.info.role === "assistant" && message.info.error),
      ).toEqual([undefined, undefined])
      expect(JSON.stringify(messages)).toContain("steer result")
      expect(yield* llm.calls).toBe(2)
    }),
  )

  it.live("coalesces concurrent flushes and runs immediate queued submissions serially through the real provider", () =>
    Effect.gen(function* () {
      const { sdk, sessionID, llm } = yield* fixture
      yield* update(sdk, sessionID, { action: "pause", paused: true })
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "first", payload: prompt("first input") }))
      yield* ok(() => sdk.session.queueSubmit({ sessionID, id: "second", payload: prompt("second input") }))
      const release = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
      yield* llm.hold("first result", release.promise)
      yield* llm.text("second result")
      const flushed = yield* Effect.promise(() =>
        Promise.all([sdk.session.queueFlush({ sessionID }), sdk.session.queueFlush({ sessionID })]),
      )
      expect(flushed.map((result) => result.response.status)).toEqual([200, 200])
      yield* awaitWithTimeout(llm.wait(1), "flushed provider call did not start")
      expect(yield* llm.calls).toBe(1)
      expect(JSON.stringify((yield* llm.inputs)[0])).toContain("first input")
      expect(JSON.stringify((yield* llm.inputs)[0])).not.toContain("second input")
      release.resolve()
      yield* idle(sdk, sessionID, true)
      expect(yield* llm.calls).toBe(2)
      const pending = yield* ok(() => sdk.session.queueList({ sessionID }))
      expect(pending.paused).toBe(true)
      expect(pending.items).toEqual([])
      yield* update(sdk, sessionID, { action: "pause", paused: false })
      yield* awaitWithTimeout(llm.wait(2), "unpaused provider call did not start")
      yield* idle(sdk, sessionID, true)
      yield* llm.text("immediate result")
      yield* ok(() =>
        sdk.session.queueSubmit({
          sessionID,
          id: "immediate",
          payload: prompt("immediate input"),
        }),
      )
      yield* awaitWithTimeout(llm.wait(3), "idle submission did not execute immediately")
      yield* idle(sdk, sessionID, true)
      const messages = yield* ok(() => sdk.session.messages({ sessionID }))
      expect(messages.filter((message) => message.info.role === "user").map((message) => message.info.id)).toEqual([
        "msg_queue_first",
        "msg_queue_second",
        "msg_queue_immediate",
      ])
      const assistants = messages.filter((message) => message.info.role === "assistant")
      expect(assistants).toHaveLength(3)
      expect(
        assistants.every(
          (message) => message.info.role === "assistant" && !message.info.error && message.info.finish === "stop",
        ),
      ).toBe(true)
      expect(
        assistants.flatMap((message) => message.parts.filter((part) => part.type === "text").map((part) => part.text)),
      ).toEqual(["first result", "second result", "immediate result"])
      expect(JSON.stringify((yield* llm.inputs)[1])).toContain("second input")
      expect((yield* ok(() => sdk.session.queueList({ sessionID }))).items).toEqual([])
      expect(yield* llm.calls).toBe(3)
    }),
  )
})
