import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:net"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { RuntimeLifecycle } from "../../src/server/runtime-lifecycle"
import { tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const binary = process.env.OPENCODE_STARTUP_WAKE_BINARY
const digest = "584f6d611f83c0cee9cf00d6c4b164c0aa72628f9f9c3b5a907f16e545634421"
const it = testEffect(Layer.mergeAll(TestLLMServer.layer, LayerNode.compile(CrossSpawnSpawner.node)))
const startupWake = binary ? it.live : it.live.skip

startupWake(
  "compiled Serve restarts and delivers the same queued input after authenticated notice hold cleanup",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const directory = yield* tmpdirScoped({
        config: {
          ...testProviderConfig(llm.url),
          model: "test/test-model",
          snapshot: false,
          agent: { title: { disable: true } },
        },
      })
      if (!binary) throw new Error("Set OPENCODE_STARTUP_WAKE_BINARY to the compiled Native executable")
      const bytes = yield* Effect.promise(() => Bun.file(binary).arrayBuffer())
      expect(createHash("sha256").update(new Uint8Array(bytes)).digest("hex")).toBe(digest)
      const version = Bun.spawnSync([binary, "--version"])
      expect(version.exitCode).toBe(0)
      expect(version.stdout.toString().trim()).toMatch(/^1\.18\.29\b/)
      const database = path.join(directory, "handoff.sqlite")
      const lineage = randomUUID()
      const serves: Awaited<ReturnType<typeof startServer>>[] = []
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          for (const serve of serves.toReversed()) await stopServe(serve)
        }),
      )
      const start = () =>
        Effect.promise(async () => {
          const serve = await startServer(binary, directory, database, lineage)
          serves.push(serve)
          return serve
        })
      const first = yield* start()
      const root = (yield* Effect.promise(() =>
        first.client.session.create({ title: "restart notice queue root", agent: "build" }),
      )).data!
      const child = (yield* Effect.promise(() =>
        first.client.session.create({ title: "terminal prior reviewer", parentID: root.id, agent: "general" }),
      )).data!
      const paused = (yield* Effect.promise(() => first.client.session.queueList({ sessionID: root.id }))).data!
      yield* Effect.promise(() => first.client.session.queueUpdate({
        sessionID: root.id,
        revision: paused.revision,
        mutation: { action: "pause", paused: true },
      }))
      const process = RuntimeLifecycle.processIdentity()
      if (!process) throw new Error("Missing disposable process identity")
      const old = {
        sessionID: root.id,
        queueID: "prior-queue",
      userMessageID: "msg_prior_user",
      }
      const childUserMessageID = "msg_prior_child_user"
      const requestID = "prior-interruption-notice"
      const task = {
        parentSessionId: root.id,
      parentMessageID: "msg_prior_assistant",
        parentCallID: "prior-task-call",
        messageID: childUserMessageID,
        model: { providerID: "test", modelID: "test-model", variant: "default" },
        variant: "default",
      }
      const selection = { providerID: "test", modelID: "test-model", variant: "default" }
      {
        using db = new Database(database)
        db.run("PRAGMA busy_timeout=1000")
        db.run("UPDATE session SET metadata=? WHERE id=?", [JSON.stringify({ task }), child.id])
        db.run(
        `INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
          ('msg_prior_user',?,1,1,'{"role":"user","agent":"build","model":{"providerID":"test","modelID":"test-model","variant":"default"},"time":{"created":1}}'),
          ('msg_prior_assistant',?,2,2,'{"role":"assistant","parentID":"msg_prior_user","agent":"build","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":2,"completed":2}}'),
          ('msg_prior_child_user',?,3,3,'{"role":"user","agent":"general","model":{"providerID":"test","modelID":"test-model","variant":"default"},"variant":"default","time":{"created":3}}'),
          ('msg_prior_child_result',?,4,4,'{"role":"assistant","parentID":"msg_prior_child_user","agent":"general","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":4,"completed":4}}')`,
        [root.id, root.id, child.id, child.id],
        )
        db.run(
        `INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
          ('prt_prior_task','msg_prior_assistant',?,2,2,?),
          ('prt_prior_child_text','msg_prior_child_user',?,3,3,'{"type":"text","text":"Prior review"}'),
          ('prt_prior_child_interrupted','msg_prior_child_result',?,4,4,?)`,
        [
          root.id,
          JSON.stringify({
            type: "tool",
            tool: "task",
            callID: "prior-task-call",
            state: {
              status: "completed",
              input: { prompt: "Prior review", subagent_type: "general", task_id: child.id },
              output: "Review returned with an interrupted tool notice.",
              title: "Prior reviewer",
              metadata: { ...task, sessionId: child.id },
              time: { start: 2, end: 4 },
            },
          }),
          child.id,
          child.id,
          JSON.stringify({
            type: "tool",
            tool: "batch_read",
            callID: "prior-child-read-call",
            state: {
            status: "error",
            input: {},
            error: "Interrupted call outcome is unknown. Do not replay this call.",
            title: "batch_read",
            metadata: { interrupted: true, interruptionNoticeRequestID: requestID },
              time: { start: 4, end: 4 },
            },
          }),
        ],
        )
      }
      const priorProcess = { ...process, pid: first.child.pid!, startTime: processStartTime(first.child.pid!) }
      const action = {
        sessionID: root.id,
        queueID: old.queueID,
        userMessageID: old.userMessageID,
        directory,
        baselineSelection: selection,
        createdAt: 1,
      }
      const expected = {
        queueID: action.queueID,
        userMessageID: action.userMessageID,
        ownerLineage: lineage,
        ownerInstance: "prior-root",
        fence: 9,
        revision: 0,
        contextDigest: "sha256:v1:startup-wake-fixture",
      }
      const identity = {
        ...action,
        requestID,
        kind: "recovery",
        payload: {
          requestID,
          expected,
          expectedRecoveryRevision: 0,
          target: selection,
          expectedDescendantDigest: expected.contextDigest,
          children: [],
          interruptedToolRecovery: "notice-and-continue/1",
        },
      }
      const initial = {
        kind: "recovery",
        requestID,
        sessionID: root.id,
        directory,
        expected,
        target: selection,
        state: "pending",
        reason: null,
        boundary: null,
        dispatch: "none",
        recoveryFence: null,
        interruptedResources: [],
        children: [],
        createdAt: 5,
        updatedAt: 5,
      }
      const resource = {
          assistantMessageID: "msg_prior_child_result",
        partID: "prt_prior_child_interrupted",
        callID: "prior-child-read-call",
        tool: "batch_read",
        resourceKind: "unknown",
        resourceRef: null,
        liveness: "unknown",
        effect: "uncertain",
        evidence: null,
      }
      const appliedReceipt = {
        ...initial,
        state: "applied",
        recoveryFence: 10,
        interruptedToolNotice: { version: "notice-and-continue/1", resources: [{ sessionID: child.id, resource }] },
      }
      {
        using db = new Database(database)
        db.run("PRAGMA busy_timeout=1000")
        for (const [sessionID, ownerInstance, fence, state, active, parent] of [
          [root.id, "prior-root", 9, "completed", 1, null],
          [child.id, "prior-child", 3, "completed", 0, root.id],
        ] as const)
          db.run(
            `INSERT INTO runtime_execution
              (id,session_id,directory,owner_lineage,owner_instance,owner_host,owner_machine_id,owner_boot_id,
               owner_pid_namespace,owner_pid,owner_start_time,fence,state,desired_active,
               parent_session_id,parent_message_id,parent_call_id,parent_mode,time_created,time_updated)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1)`,
            [
              sessionID,
              sessionID,
              directory,
              lineage,
              ownerInstance,
              priorProcess.host,
              priorProcess.machineID,
              priorProcess.bootID,
              priorProcess.pidNamespace,
              priorProcess.pid,
              priorProcess.startTime,
              fence,
              state,
              active,
              parent,
              parent ? "msg_prior_assistant" : null,
              parent ? "prior-task-call" : null,
              parent ? "foreground" : null,
            ],
          )
        db.run(
          `INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,message_id,time_created)
           VALUES ('prior-queue',?,'queue','delivered',0,'{"kind":"prompt"}','{}','msg_prior_user',1)`,
          [root.id],
        )
        db.run(
          "INSERT INTO session_handoff_action (session_id,queue_id,user_message_id,data) VALUES (?,?,?,?)",
          [root.id, action.queueID, action.userMessageID, JSON.stringify(action)],
        )
        db.run(
          "INSERT INTO session_handoff_assistant (message_id,session_id,queue_id,user_message_id,data) VALUES (?,?,?,?,?)",
          ["msg_prior_assistant", root.id, action.queueID, action.userMessageID, JSON.stringify({
            kind: "ordinary",
            messageID: "msg_prior_assistant",
            parentUserMessageID: action.userMessageID,
            authorizationUserMessageID: action.userMessageID,
            epochSequence: 0,
            controlRequestID: null,
            selection,
            selectionEvidence: "persisted_message",
            dispatch: "completed",
          })],
        )
        db.run(
          `INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
           VALUES (?,'prior-reservation','terminal',?,?,'prior-enrollment')`,
          [root.id, action.queueID, action.userMessageID],
        )
        db.run(
          "INSERT INTO session_handoff_request (request_id,session_id,queue_id,user_message_id,identity,data) VALUES (?,?,?,?,?,?)",
          [requestID, root.id, action.queueID, action.userMessageID, JSON.stringify(identity), JSON.stringify(initial)],
        )
        db.run("INSERT INTO session_handoff_receipt (request_id,revision,data) VALUES (?,?,?)", [
          requestID,
          1,
          JSON.stringify(appliedReceipt),
        ])
        db.run(
          `INSERT INTO session_handoff_recovery_hold (root_session_id,reservation,session_id)
           VALUES (?,'prior-reservation',?),(?,'prior-reservation',?)`,
          [root.id, root.id, root.id, child.id],
        )
        db.run("UPDATE session_queue_state SET blocked=1,revision=revision+1 WHERE session_id=?", [root.id])
      }
      const successor = {
        id: "startup-wake-successor",
        payload: {
          kind: "prompt" as const,
          agent: "build",
          model: { providerID: "test", modelID: "test-model" },
          variant: "default",
          parts: [{ type: "text" as const, text: "Complete this already accepted successor once." }],
        },
      }
      const accepted = yield* Effect.promise(() => first.client.session.queueSubmit({ sessionID: root.id, ...successor }))
      expect(accepted.data?.items).toMatchObject([{ id: successor.id, state: "pending" }])
      const acceptedRow = yield* Effect.sync(() => {
        using db = new Database(database, { readonly: true })
        return db.query("SELECT * FROM session_queue WHERE id=?").get(successor.id)
      })
      const oldEvidence = yield* Effect.sync(() => {
        using db = new Database(database, { readonly: true })
        return {
          receipt: db
            .query<{ data: string }, [string]>(
              "SELECT data FROM session_handoff_receipt WHERE request_id=? AND revision=1",
            )
            .get(requestID),
          part: db
            .query<{ data: string }, []>("SELECT data FROM part WHERE id='prt_prior_child_interrupted'")
            .get(),
          task: db.query<{ data: string }, []>("SELECT data FROM part WHERE id='prt_prior_task'").get(),
          action: db
            .query<{ state: string; queue_id: string; user_message_id: string; enrolled_request_id: string | null }, [string, string]>(
              "SELECT state,queue_id,user_message_id,enrolled_request_id FROM session_handoff_root WHERE session_id=? AND reservation=?",
            )
            .get(root.id, "prior-reservation"),
        }
      })
      {
        using db = new Database(database, { readonly: true })
        const row = db.query("SELECT id,state,position,payload,submission,message_id FROM session_queue WHERE id=?").get(successor.id)
        expect(row).toMatchObject({ id: successor.id, state: "pending", position: 0, message_id: null })
      }
      first.child.kill("SIGKILL")
      yield* Effect.promise(() => first.child.exited)
      const second = yield* start()
      const client = second.client
      {
        using db = new Database(database, { readonly: true })
        expect(db.query("SELECT * FROM session_handoff_recovery_hold").all()).toEqual([])
        expect(db.query("SELECT * FROM session_queue WHERE id=?").get(successor.id)).toEqual(acceptedRow)
        expect(db.query("SELECT COUNT(*) AS count FROM message WHERE session_id=? AND id=?").get(root.id, `msg_queue_${successor.id}`))
          .toEqual({ count: 0 })
      }
      const snapshot = (yield* Effect.promise(() => client.session.queueList({ sessionID: root.id }))).data!
      expect(snapshot).toMatchObject({ blocked: true, paused: true, items: [{ id: successor.id, state: "pending" }] })
      yield* llm.push(reply().text("same accepted successor completed").stop())
      const unpaused = yield* Effect.promise(() => client.session.queueUpdate({
        sessionID: root.id,
        revision: snapshot.revision,
        mutation: { action: "pause", paused: false },
      }))
      expect(unpaused.data).toMatchObject({ blocked: false, paused: false })
      yield* Effect.promise(() =>
        poll("same accepted successor was delivered", async () => {
          using db = new Database(database, { readonly: true })
          const row = db
            .query<{ id: string; state: string; message_id: string | null }, [string]>(
              "SELECT id,state,message_id FROM session_queue WHERE id=?",
            )
            .get(successor.id)
          return row?.state === "delivered" ? row : undefined
        }).catch((error) => {
          using db = new Database(database, { readonly: true })
          console.error("disposable successor delivery state", {
            queue: db.query("SELECT id,state,owner,message_id FROM session_queue WHERE session_id=?").all(root.id),
            queueState: db.query("SELECT blocked,paused,revision FROM session_queue_state WHERE session_id=?").get(root.id),
            runtime: db.query("SELECT owner_instance,fence,state,desired_active FROM runtime_execution WHERE session_id=?").get(root.id),
            handoffRoots: db.query("SELECT reservation,state,queue_id,user_message_id FROM session_handoff_root WHERE session_id=?").all(root.id),
            recoveryHolds: db.query("SELECT * FROM session_handoff_recovery_hold WHERE root_session_id=?").all(root.id),
            userMessages: db.query("SELECT id FROM message WHERE session_id=? AND json_extract(data,'$.role')='user'").all(root.id),
          })
          throw error
        }),
      )
      using deliveryDB = new Database(database, { readonly: true })
      const delivered = deliveryDB
        .query<{ message_id: string | null }, [string]>("SELECT message_id FROM session_queue WHERE id=?")
        .get(successor.id)
      expect(delivered?.message_id).toBe(`msg_queue_${successor.id}`)
      yield* awaitWithTimeout(llm.wait(1), "accepted successor provider request did not start", "20 seconds")
      const messages = (yield* Effect.promise(() => client.session.messages({ sessionID: root.id }))).data!
      expect(messages.filter((message) => message.info.role === "user" && message.info.id === delivered?.message_id))
        .toHaveLength(1)
      expect(messages.findLast((message) => message.info.role === "assistant")?.info).toMatchObject({
        role: "assistant",
        parentID: delivered?.message_id,
        finish: "stop",
      })
      expect((yield* Effect.promise(() => client.session.messages({ sessionID: child.id }))).data).toContainEqual(
        expect.objectContaining({ info: expect.objectContaining({ id: childUserMessageID }) }),
      )
      expect(yield* llm.calls).toBe(1)
      {
        using db = new Database(database, { readonly: true })
        expect(db.query<{ data: string }, [string]>(
          "SELECT data FROM session_handoff_receipt WHERE request_id=? AND revision=1",
        ).get(requestID)).toEqual(oldEvidence.receipt)
        expect(db.query<{ data: string }, []>("SELECT data FROM part WHERE id='prt_prior_child_interrupted'").get())
          .toEqual(oldEvidence.part)
        expect(db.query<{ data: string }, []>("SELECT data FROM part WHERE id='prt_prior_task'").get()).toEqual(oldEvidence.task)
        expect(
          db.query<{ state: string; queue_id: string; user_message_id: string; enrolled_request_id: string | null }, [string, string]>(
            "SELECT state,queue_id,user_message_id,enrolled_request_id FROM session_handoff_root WHERE session_id=? AND reservation=?",
          ).get(root.id, "prior-reservation"),
        ).toEqual(oldEvidence.action)
      }
    }),
  120_000,
)

async function startServer(binary: string, directory: string, database: string, lineage: string) {
  const port = await unusedPort()
  const child = Bun.spawn([binary, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: directory,
    env: {
      PATH: process.env.PATH,
      HOME: directory,
      TMPDIR: directory,
      OPENCODE_TEST_HOME: directory,
      XDG_CONFIG_HOME: `${directory}/config`,
      XDG_DATA_HOME: `${directory}/data`,
      XDG_CACHE_HOME: `${directory}/cache`,
      XDG_STATE_HOME: `${directory}/state`,
      OPENCODE_TEST_MANAGED_CONFIG_DIR: `${directory}/managed`,
      OPENCODE_DB: database,
      OPENCODE_MODELS_PATH: path.resolve(import.meta.dir, "../tool/fixtures/models-api.json"),
      OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_AUTH_CONTENT: "{}",
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_CONFIG: "",
      OPENCODE_CONFIG_DIR: `${directory}/config`,
      OPENCODE_RUNTIME_LINEAGE: lineage,
      OPENCODE_PURE: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const stdout = new Response(child.stdout).text()
  const stderr = new Response(child.stderr).text()
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    await poll("compiled Serve health", async () => {
      if (child.exitCode !== null) throw new Error(`Serve exited: ${await stderr}`)
      const response = await fetch(`${baseUrl}/global/health`, { signal: AbortSignal.timeout(1000) }).catch(
        () => undefined,
      )
      return response?.status === 200 ? true : undefined
    })
    return {
      child,
      stdout,
      stderr,
      baseUrl,
      client: createOpencodeClient({ baseUrl, directory, throwOnError: true }),
    }
  } catch (error) {
    child.kill("SIGKILL")
    await child.exited
    throw error
  }
}

async function stopServe(serve: Awaited<ReturnType<typeof startServer>>) {
  if (serve.child.exitCode === null) serve.child.kill("SIGKILL")
  await serve.child.exited
  await Promise.all([serve.stdout, serve.stderr])
}

async function poll<T>(name: string, read: () => Promise<T | undefined>, duration = 30_000) {
  const deadline = Date.now() + duration
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await setTimeout(25)
  }
  throw new Error(`Timed out: ${name}`)
}

async function unusedPort() {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing disposable Serve port")
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  return address.port
}

function processStartTime(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
  return stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19]!
}
