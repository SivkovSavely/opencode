import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import { SessionHandoffV1 } from "@opencode-ai/schema/v1/session-handoff"
import { SessionHandoffRecovery } from "@opencode-ai/core/session/handoff-recovery"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { Effect, Exit, Layer, Schema } from "effect"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(Layer.mergeAll(TestLLMServer.layer, LayerNode.compile(CrossSpawnSpawner.node)))

async function poll<T>(name: string, read: () => Promise<T | undefined>, duration = 40_000) {
  const deadline = Date.now() + duration
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await setTimeout(25)
  }
  throw new Error(`Timed out: ${name}`)
}

for (const syntax of ["while", "until", "single"] as const)
  it.live(
    `agent-led same-action investigation survives an actual crash without journal or shell matching: ${syntax}`,
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        const directory = yield* tmpdirScoped({
          git: true,
          config: {
            ...testProviderConfig(llm.url),
            snapshot: false,
            model: "test/test-model",
            permission: { "*": "allow" },
            agent: { title: { disable: true } },
            plugin: [pathToFileURL(path.resolve(import.meta.dir, "fixtures/handoff-agent-gate-plugin.ts")).href],
          },
        })
        const database = path.join(directory, "handoff.sqlite")
        const gate = path.join(directory, "gate")
        const launches = path.join(directory, "launches")
        const dispatchGate = path.join(directory, "dispatch-gate")
        const initialGate = Promise.withResolvers<void>()
        const inspectGate = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            initialGate.resolve()
            inspectGate.resolve()
            await rm(gate, { force: true })
          }),
        )
        yield* Effect.promise(() => Bun.write(gate, "held"))
        const lineage = randomUUID()
        const launch = (enabled: boolean, beforeDispatch = false) =>
          Effect.acquireRelease(
            Effect.promise(async () => {
              const ready = path.join(directory, `${randomUUID()}.ready`)
              const child = Bun.spawn([process.execPath, "run", "./test/server/fixtures/handoff-server.ts"], {
                cwd: path.resolve(import.meta.dir, "../.."),
                stdout: "pipe",
                stderr: "pipe",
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
                  OPENCODE_AUTH_CONTENT: "{}",
                  OPENCODE_CONFIG_CONTENT: "{}",
                  OPENCODE_CONFIG: "",
                  OPENCODE_CONFIG_DIR: `${directory}/config`,
                  OPENCODE_RUNTIME_LINEAGE: lineage,
                  OPENCODE_AGENT_RECONCILIATION: enabled ? "1" : "0",
                  ...(beforeDispatch ? { HANDOFF_DISPATCH_GATE: dispatchGate } : {}),
                  HANDOFF_DIRECTORY: directory,
                  HANDOFF_PORT: "0",
                  HANDOFF_READY: ready,
                },
              })
              const stdout = new Response(child.stdout).text()
              const stderr = new Response(child.stderr).text()
              try {
                const state = await poll(
                  "disposable Native listener",
                  async () => {
                    if (child.exitCode !== null) throw new Error(`Serve exited: ${await stderr}`)
                    if (!(await Bun.file(ready).exists())) return
                    return Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Number }))(
                      await Bun.file(ready).json(),
                    )
                  },
                  60_000,
                )
                return { child, stdout, stderr, url: `http://127.0.0.1:${state.port}` }
              } catch (error) {
                child.kill("SIGKILL")
                await child.exited
                throw error
              }
            }),
            (owned, exit) =>
              Effect.promise(async () => {
                if (owned.child.exitCode === null) owned.child.kill("SIGKILL")
                await owned.child.exited
                if (Exit.isFailure(exit))
                  console.error((await owned.stdout).slice(-18_000), (await owned.stderr).slice(-14_000))
              }),
          )
        const first = yield* launch(false)
        yield* Effect.addFinalizer((exit) =>
          Exit.isFailure(exit)
            ? Effect.gen(function* () {
                console.error("provider inputs", JSON.stringify(yield* llm.inputs).slice(-20_000))
                using db = new Database(database, { readonly: true })
                console.error(
                  "fixture state",
                  db.query("SELECT id,data FROM part ORDER BY time_created DESC LIMIT 6").all(),
                )
                console.error("queue authority", db.query("SELECT * FROM session_handoff_recovery_queue_block").all())
                console.error("runtime state", db.query("SELECT session_id,state,fence FROM runtime_execution").all())
              })
            : Effect.void,
        )
        const request = (url: string, route: string, body?: unknown) => {
          const target = new URL(route, url)
          target.searchParams.set("directory", directory)
          return fetch(target, {
            ...(body === undefined
              ? {}
              : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(15_000),
          })
        }
        const view = async (url: string, id: string) => {
          const response = await request(url, `/session/${id}/execution`)
          expect(response.status).toBe(200)
          return Schema.decodeUnknownSync(SessionHandoffV1.ExecutionView)(await response.json())
        }
        const selectedView = async (url: string, id: string, queueID: string, userMessageID: string) => {
          const response = await request(
            url,
            `/session/${id}/execution?queueID=${encodeURIComponent(queueID)}&userMessageID=${encodeURIComponent(userMessageID)}`,
          )
          expect(response.status).toBe(200)
          return Schema.decodeUnknownSync(SessionHandoffV1.ExecutionView)(await response.json())
        }
        const command = `printf x >> '${launches}'; ${syntax === "while" ? `while test -e '${gate}'` : `until test ! -e '${gate}'`}; do sleep 0.05; done`
        yield* llm.push(
          reply().wait(initialGate.promise).tool("task", {
            description: "terminal evidence 0",
            subagent_type: "general",
            prompt: "Return benchmark evidence 0 without tools.",
          }),
        )
        for (let index = 0; index < 9; index++) {
          yield* llm.push(
            reply()
              .text(`Completed benchmark evidence ${index}; measurements retained, not required-validation adoption.`)
              .stop(),
          )
          yield* llm.push(
            index === 8
              ? reply().tool("bash", { command, description: "Benign disposable wait", timeout: 90_000 })
              : reply().tool("task", {
                  description: `terminal evidence ${index + 1}`,
                  subagent_type: "general",
                  prompt: `Return benchmark evidence ${index + 1} without tools.`,
                }),
          )
        }
        const sdk = createOpencodeClient({ baseUrl: first.url, directory, throwOnError: true })
        const session = yield* Effect.promise(
          async () => (await sdk.session.create({ title: "prepare same-operation recovery", agent: "build" })).data!,
        )
        yield* Effect.promise(() =>
          sdk.session.queueSubmit({
            sessionID: session.id,
            id: "prepare",
            payload: {
              kind: "prompt",
              agent: "build",
              model: { providerID: "test", modelID: "test-model" },
              variant: "default",
              parts: [
                {
                  type: "text",
                  text: "Prepare the original action; preserve benchmark evidence. Required validation has not been adopted. Do not accept or start another operation.",
                },
              ],
            },
          }),
        )
        yield* awaitWithTimeout(llm.wait(1), "initial provider turn", "30 seconds")
        yield* Effect.promise(() =>
          poll("enrollment", async () => {
            const candidate = (await view(first.url, session.id)).candidate
            if (!candidate) return
            const response = await request(first.url, `/session/${session.id}/enrollment`, {
              ...candidate,
              requestID: randomUUID(),
            })
            if (response.status === 409) {
              expect(await response.json()).toMatchObject({ code: "stale_context" })
              return
            }
            expect(response.status).toBe(200)
            return true
          }),
        )
        initialGate.resolve()
        yield* Effect.promise(() =>
          poll(
            "nine terminal children and running wait",
            async () => {
              if (!(await Bun.file(launches).exists())) return
              const state = await view(first.url, session.id)
              if (state.descendants.length !== 9 || state.descendants.some((child) => child.state !== "terminal"))
                return
              expect(
                state.descendants.every((child) => child.proof === "verified" && child.resultState === "completed"),
              ).toBe(true)
              return true
            },
            180_000,
          ),
        )
        for (const index of [0, 1, 2]) {
          const source = yield* Effect.promise(
            async () => (await sdk.session.create({ title: `disposable watch source ${index}`, agent: "build" })).data!,
          )
          // Register only in this fixture-owned database; real source execution journals the event,
          // and the production watch worker admits the notification through its normal queue path.
          yield* Effect.sync(() => {
            using db = new Database(database)
            const scopes = [session, source, session].map((item) => ({
              sessionID: item.id,
              projectID: item.projectID,
              directory,
            }))
            const watch = {
              id: `ordinary-watch-${index}`,
              owner: session.id,
              source: source.id,
              destination: session.id,
              events: ["completed"],
              mode: "once",
              delivery: "auto",
              limit: 1,
            }
            db.run(
              `INSERT INTO session_watch
              (id,owner_id,source_id,destination_id,scopes,submission,events,mode,delivery,status,after_sequence,accepted,maximum,time_created)
              VALUES (?,?,?,?,?,?,?,'once','auto','active',0,0,1,?)`,
              [
                watch.id,
                session.id,
                source.id,
                session.id,
                JSON.stringify(scopes),
                JSON.stringify(watch),
                '["completed"]',
                Date.now(),
              ],
            )
          })
          yield* llm.push(reply().text(`Disposable source ${index} completed`).stop())
          yield* Effect.promise(() =>
            sdk.session.prompt({
              sessionID: source.id,
              agent: "build",
              model: { providerID: "test", modelID: "test-model" },
              parts: [{ type: "text", text: "Complete this disposable watch source without tools." }],
            }),
          )
        }
        yield* Effect.promise(() =>
          poll("three actual ordinary watches accepted behind original worker", async () => {
            using db = new Database(database, { readonly: true })
            const rows = db
              .query(
                `SELECT q.id FROM session_queue q JOIN session_watch_delivery d ON d.queue_id=q.id
            JOIN session_watch w ON w.id=d.watch_id JOIN session_watch_event e ON e.id=d.event_id
            JOIN session_watch_execution x ON x.id=e.execution_id
            WHERE q.session_id=? AND q.state='pending' AND d.state='accepted' AND w.delivery='auto'
              AND e.source_id=d.source_id AND x.session_id=d.source_id`,
              )
              .all(session.id)
            return rows.length === 3 ? true : undefined
          }),
        )
        const beforeRecoveryCalls = (yield* llm.inputs).length
        expect(beforeRecoveryCalls).toBe(22)
        yield* Effect.promise(async () => {
          first.child.kill("SIGKILL")
          await first.child.exited
        })
        // Model a historical Bash row without a durable process identity, only in this fixture-owned DB.
        const before = yield* Effect.sync(() => {
          using db = new Database(database)
          db.run(
            `UPDATE part SET data=json_remove(data,'$.state.metadata.processIdentity','$.state.metadata.pid','$.state.metadata.processID') WHERE session_id=? AND json_extract(data,'$.tool')='bash'`,
            [session.id],
          )
          return {
            completed: db
              .query("SELECT id,data FROM part WHERE json_extract(data,'$.state.status')='completed' ORDER BY id")
              .all(),
            pending: db
              .query("SELECT id,payload,position,state FROM session_queue WHERE state='pending' ORDER BY position")
              .all(),
            watches: db.query("SELECT * FROM session_watch_delivery ORDER BY id").all(),
          }
        })
        const injected = yield* Effect.sync(() => {
          if (syntax !== "single") return undefined
          using db = new Database(database)
          const action = db
            .query<
              { queue_id: string; user_message_id: string },
              [string]
            >("SELECT queue_id,user_message_id FROM session_handoff_root WHERE session_id=? ORDER BY rowid DESC LIMIT 1")
            .get(session.id)
          const rootBash = db
            .query<{ message_id: string }, [string]>(
              `SELECT message_id FROM part WHERE session_id=? AND json_extract(data,'$.tool')='bash'
                ORDER BY time_created DESC,id DESC LIMIT 1`,
            )
            .get(session.id)
          if (!action || !rootBash) throw new Error("Missing disposable action evidence")
          const now = Date.now()
          db.run(
            `INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
              VALUES ('interrupted-root-read',?,?,?, ?,?)`,
            [
              rootBash.message_id,
              session.id,
              now,
              now,
              JSON.stringify({
                type: "tool",
                tool: "read",
                callID: "interrupted-root-read-call",
                state: {
                  status: "error",
                  input: {},
                  error: "Tool execution aborted",
                  metadata: { interrupted: true, output: "partial output is diagnostic, not a result" },
                  time: { start: now, end: now },
                },
              }),
            ],
          )
          db.run("UPDATE message SET data=json_set(data,'$.error',json(?)) WHERE id=?", [
            JSON.stringify({ name: "UnknownError", data: { message: "provider interrupted assistant" } }),
            rootBash.message_id,
          ])
          const siblingCallIDs = Array.from(
            { length: 21 },
            (_, index) => `completed-sibling-call-${index.toString().padStart(2, "0")}`,
          )
          for (const [index, callID] of siblingCallIDs.entries())
            db.run(
              `INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
                VALUES (?,?,?,?,?,?)`,
              [
                `completed-sibling-${index.toString().padStart(2, "0")}`,
                rootBash.message_id,
                session.id,
                now,
                now,
                JSON.stringify({
                  type: "tool",
                  tool: "read",
                  callID,
                  state: {
                    status: "completed",
                    input: { filePath: `completed-evidence-${index}.txt` },
                    output: `completed sibling result retained ${index}`,
                    title: "completed evidence",
                    metadata: {},
                    time: { start: now, end: now },
                  },
                }),
              ],
            )
          return {
            rootPartID: "interrupted-root-read",
            rootAssistantMessageID: rootBash.message_id,
            queueID: action.queue_id,
            userMessageID: action.user_message_id,
            siblingCallIDs,
            rootData: db
              .query<{ data: string }, [string]>("SELECT data FROM part WHERE id=?")
              .get("interrupted-root-read")?.data,
          }
        })
        const disabled = yield* launch(false)
        const disabledView = yield* Effect.promise(() => view(disabled.url, session.id))
        let noticeFixture:
          | {
              rootPartID: string
              rootAssistantMessageID: string
              queueID: string
              userMessageID: string
              rootData: string | undefined
              childPartID: string
              childSessionID: string
              childData: string | undefined
              siblingCallIDs: string[]
            }
          | undefined
        if (injected && syntax === "single")
          noticeFixture = yield* Effect.gen(function* () {
            const child = disabledView.descendants[0]
            if (!child?.resultAssistantMessageID) throw new Error("Missing disposable terminal child result")
            const rootResource = disabledView.interruptedResources.find((resource) => resource.tool === "bash")
            if (!rootResource) throw new Error("Missing disposable interrupted Bash evidence")
            const childPartID = "interrupted-child-batch-read"
            const childData = yield* Effect.sync(() => {
              using db = new Database(database)
              db.run("UPDATE part SET message_id=? WHERE id=?", [rootResource.assistantMessageID, injected.rootPartID])
              const now = Date.now()
              db.run(
                `INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
                      VALUES (?,?,?,?,?,?)`,
                [
                  childPartID,
                  child.resultAssistantMessageID,
                  child.childSessionID,
                  now,
                  now,
                  JSON.stringify({
                    type: "tool",
                    tool: "batch_read",
                    callID: "interrupted-child-batch-read-call",
                    state: {
                      status: "error",
                      input: {},
                      error: "Tool execution aborted",
                      metadata: { interrupted: true },
                      time: { start: now, end: now },
                    },
                  }),
                ],
              )
              return db.query<{ data: string }, [string]>("SELECT data FROM part WHERE id=?").get(childPartID)?.data
            })
            const databaseModule = yield* Effect.promise(() => import("@opencode-ai/core/database/database"))
            return yield* Effect.gen(function* () {
              const db = yield* databaseModule.Database.Service
              const key = {
                sessionID: session.id,
                queueID: injected.queueID,
                userMessageID: injected.userMessageID,
              }
              const snapshot = yield* SessionHandoffRecovery.inspect(
                db,
                session.id,
                () => Effect.succeed("dead" as const),
                undefined,
                key,
              )
              expect(
                snapshot.descendants.find((item) => item.childSessionID === child.childSessionID)?.interruptedResources,
              ).toMatchObject([{ partID: childPartID, tool: "batch_read", liveness: "unknown" }])
              yield* SessionHandoffRecovery.retain(db, key, snapshot)
              return { ...injected, childPartID, childSessionID: child.childSessionID, childData }
            }).pipe(Effect.provide(databaseModule.Database.layerFromPath(database)), Effect.scoped)
          })
        const makeRequest = (state: SessionHandoffV1.ExecutionView, notice = false) => ({
          requestID: randomUUID(),
          expected: state.identity,
          expectedRecoveryRevision: state.recoveryRevision,
          expectedDescendantDigest: state.descendantDigest,
          target: state.effectiveSelection,
          children: [],
          ...(notice
            ? { interruptedToolRecovery: "notice-and-continue/1" as const }
            : { agentReconciliation: "same-action/1" as const }),
        })
        yield* Effect.promise(async () => {
          const denied = await request(disabled.url, `/session/${session.id}/recovery`, makeRequest(disabledView))
          expect(denied.status).toBe(409)
          expect(await denied.json()).toMatchObject({ code: "unresolved_resource" })
          disabled.child.kill("SIGKILL")
          await disabled.child.exited
        })
        if (syntax === "while") yield* Effect.promise(() => Bun.write(dispatchGate, "held"))
        let recovered = yield* launch(true, syntax === "while")
        const state = yield* Effect.promise(() => view(recovered.url, session.id))
        expect(state.state).not.toBe("terminal")
        expect(state.descendants).toHaveLength(9)
        expect(state.descendants.every((child) => child.proof === "verified" && child.state === "terminal")).toBe(true)
        if (syntax === "single") {
          if (!noticeFixture) throw new Error("Missing disposable interrupted-call fixture")
          expect(state.descendants.map((child) => child.childSessionID)).toContain(noticeFixture.childSessionID)
          expect(
            state.descendants.find((child) => child.childSessionID === noticeFixture.childSessionID)
              ?.interruptedResources,
          ).toMatchObject([{ partID: noticeFixture.childPartID, tool: "batch_read", liveness: "unknown" }])
        }
        expect(state.descendants.filter((child) => child.resultState === "uncertain")).toHaveLength(
          syntax === "single" ? 1 : 0,
        )
        if (syntax === "single") {
          if (!noticeFixture) throw new Error("Missing disposable interrupted-call fixture")
          expect(
            state.descendants.flatMap((child) => child.interruptedResources).map((resource) => resource.partID),
          ).toEqual([noticeFixture.childPartID])
          yield* Effect.promise(async () => {
            const legacy = await request(recovered.url, `/session/${session.id}/recovery`, makeRequest(state))
            expect(legacy.status).toBe(409)
            expect(await legacy.json()).toMatchObject({ code: "unresolved_resource" })
          })
        }
        let recovery = makeRequest(state, syntax === "single")
        const resource = state.interruptedResources.find((resource) => resource.tool === "bash")
        expect(resource).toMatchObject({ liveness: "unknown", effect: "uncertain" })
        if (!resource) throw new Error("missing historical wait")
        yield* llm.push(
          syntax === "until"
            ? reply().text("Inspection is incomplete. No disposition has been recorded.").stop()
            : reply().wait(inspectGate.promise).tool("read", { filePath: launches }),
        )
        yield* Effect.promise(async () => {
          const capabilities = await (await request(recovered.url, "/experimental/capabilities")).json()
          expect(capabilities).toMatchObject({
            legacyQueuePromptHandoffRecovery: { version: "legacy-queue-prompt-handoff-recovery/4" },
            agentReconciliationRecovery: { version: "same-action/1" },
            interruptedToolRecovery: { version: "notice-and-continue/1" },
          })
          const response = await request(recovered.url, `/session/${session.id}/recovery`, recovery)
          expect(response.status).toBe(200)
          const receipt = Schema.decodeUnknownSync(SessionHandoffV1.ControlReceipt)(await response.json())
          expect(receipt.state).toBe("applied")
          if (syntax === "single") {
            if (!noticeFixture) throw new Error("Missing disposable interrupted-call fixture")
            expect(receipt.interruptedToolNotice?.version).toBe("notice-and-continue/1")
            expect(
              receipt.interruptedToolNotice?.resources.map((item) => [item.sessionID, item.resource.partID]),
            ).toContainEqual([session.id, noticeFixture.rootPartID])
            expect(
              receipt.interruptedToolNotice?.resources.map((item) => [item.sessionID, item.resource.partID]),
            ).toContainEqual([noticeFixture.childSessionID, noticeFixture.childPartID])
          } else {
            expect(receipt.agentReconciliation).toMatchObject({ profile: "same-action/1" })
          }
        })
        if (syntax === "while") {
          yield* Effect.promise(() =>
            poll("claimed notice before provider dispatch", async () => {
              if (!(await Bun.file(`${dispatchGate}.entered`).exists())) return
              using db = new Database(database, { readonly: true })
              const part = db.query<{ data: string }, [string]>("SELECT data FROM part WHERE id=?").get(resource.partID)
              expect(part?.data).toContain("No result is known")
              expect(part?.data).toContain("Do not replay")
              return true
            }),
          )
          expect((yield* llm.inputs).length).toBe(beforeRecoveryCalls)
          yield* Effect.promise(async () => {
            recovered.child.kill("SIGKILL")
            await recovered.child.exited
          })
          recovered = yield* launch(true)
          const retry = yield* Effect.promise(() => request(recovered.url, `/session/${session.id}/recovery`, recovery))
          expect(retry.status).toBe(200)
          expect((yield* llm.inputs).length).toBe(beforeRecoveryCalls)
          recovery = makeRequest(yield* Effect.promise(() => view(recovered.url, session.id)))
          const response = yield* Effect.promise(() =>
            request(recovered.url, `/session/${session.id}/recovery`, recovery),
          )
          expect(response.status).toBe(200)
        }
        yield* awaitWithTimeout(llm.wait(beforeRecoveryCalls + 1), "trusted inspection dispatch", "30 seconds")
        if (syntax === "until") {
          yield* Effect.promise(() =>
            poll("missing disposition remains recovery-needed", async () => {
              const response = await request(recovered.url, `/session/${session.id}/handoff/${recovery.requestID}`)
              const receipt = Schema.decodeUnknownSync(SessionHandoffV1.ControlReceipt)(await response.json())
              if (receipt.reason !== "continuation_failed") return
              expect(receipt.agentReconciliation?.dispositions).toEqual([])
              expect((await view(recovered.url, session.id)).state).not.toBe("terminal")
              return true
            }),
          )
          yield* Effect.promise(async () => {
            recovered.child.kill("SIGKILL")
            await recovered.child.exited
          })
          recovered = yield* launch(true)
          recovery = makeRequest(yield* Effect.promise(() => view(recovered.url, session.id)))
          yield* llm.push(reply().wait(inspectGate.promise).tool("read", { filePath: launches }))
          yield* Effect.promise(async () => {
            const response = await request(recovered.url, `/session/${session.id}/recovery`, recovery)
            expect({ status: response.status, body: await response.json() }).toMatchObject({
              status: 200,
              body: { state: "applied" },
            })
          })
          yield* awaitWithTimeout(
            llm.wait(beforeRecoveryCalls + 2),
            "explicit recovery after missing disposition",
            "10 seconds",
          )
        }
        const inputs = yield* llm.inputs
        yield* Effect.promise(async () => {
          const history = JSON.stringify(inputs.at(-1))
          if (syntax === "single") {
            if (!noticeFixture) throw new Error("Missing disposable interrupted-call fixture")
            expect(history).toContain("Recovery notice: the following tool calls were interrupted")
            expect(history).toContain(noticeFixture.rootPartID)
            expect(history).toContain(noticeFixture.childPartID)
            expect(history).toContain("Do not replay these interrupted calls")
            expect(history).toContain("partialOutputDiagnostic")
            expect(history.split("partial output is diagnostic, not a result")).toHaveLength(2)
            if (!noticeFixture.siblingCallIDs.length) throw new Error("Missing disposable completed sibling evidence")
            expect(history).toContain(noticeFixture.siblingCallIDs[0])
            expect(history).toContain(noticeFixture.siblingCallIDs[19])
            expect(history).toContain("Completed sibling calls omitted from this bounded history projection: 1.")
            expect(history).toContain(`/session/${session.id}/message/${noticeFixture.rootAssistantMessageID}`)
            expect(history).toContain("Prepare the original action; preserve benchmark evidence")
          } else {
            expect(history).toContain("No result is known")
            expect(history).toContain("Do not replay")
          }
          expect(history).toContain("Completed benchmark evidence 8")
          expect(inputs.at(-1)?.model).toBe("test-model")
          const replay = await request(recovered.url, `/session/${session.id}/recovery`, recovery)
          expect(replay.status).toBe(200)
          const conflict = await request(recovered.url, `/session/${session.id}/recovery`, {
            ...recovery,
            ...(syntax === "single" ? { interruptedToolRecovery: undefined } : { agentReconciliation: undefined }),
          })
          expect(conflict.status).toBe(409)
        })
        if (syntax === "single") {
          yield* llm.push(
            reply()
              .text(
                "Interrupted calls remain uncertain. Continue the original action without replaying them; required validation is not adopted.",
              )
              .stop(),
          )
          inspectGate.resolve()
        } else {
          yield* llm.push(
            reply().tool("recovery_disposition", {
              recoveryRequestID: recovery.requestID,
              requestID: "settle-wait",
              partID: resource.partID,
              disposition: "no_remaining_effect",
              evidenceCallIDs: ["call_1"],
              reason:
                "Fixture-owned wait is benign; one launch observed; original operation evidence retained. This is not process-death or benchmark success proof.",
            }),
          )
          yield* llm.push(
            reply()
              .text(
                "Same operation inspected. Benchmark evidence retained. Required validation has not been adopted; pending watches remain pending.",
              )
              .stop(),
          )
          inspectGate.resolve()
          yield* Effect.promise(() =>
            poll("typed disposition durable", async () => {
              const response = await request(recovered.url, `/session/${session.id}/handoff/${recovery.requestID}`)
              const receipt = Schema.decodeUnknownSync(SessionHandoffV1.ControlReceipt)(await response.json())
              if (!receipt.agentReconciliation?.dispositions.length) return
              expect(receipt.agentReconciliation.dispositions.at(-1)).toMatchObject({
                disposition: "no_remaining_effect",
                partID: resource.partID,
              })
              return true
            }),
          )
        }
        yield* Effect.promise(() =>
          poll("quiet settlement remains held by pending watches", async () => {
            using db = new Database(database, { readonly: true })
            const execution = db
              .query<{ state: string }, [string]>("SELECT state FROM runtime_execution WHERE session_id=?")
              .get(session.id)
            if (execution?.state !== "completed") return
            const result = db
              .query<{ id: string; finish: string; error: string | null; completed: number | null }, [string]>(
                `SELECT id,json_extract(data,'$.finish') AS finish,json_extract(data,'$.error') AS error,
                json_extract(data,'$.time.completed') AS completed FROM message
                WHERE session_id=? AND json_extract(data,'$.role')='assistant' AND COALESCE(json_extract(data,'$.summary'),0)=0
                ORDER BY time_created DESC,id DESC LIMIT 1`,
              )
              .get(session.id)
            expect(result).toMatchObject({ finish: "stop", error: null, completed: expect.any(Number) })
            if (!result) throw new Error("Missing completed recovery result")
            expect(
              db
                .query<
                  { text: string },
                  [string]
                >("SELECT json_extract(data,'$.text') AS text FROM part WHERE message_id=? AND json_extract(data,'$.type')='text'")
                .all(result.id),
            ).toContainEqual({
              text:
                syntax === "single"
                  ? "Interrupted calls remain uncertain. Continue the original action without replaying them; required validation is not adopted."
                  : "Same operation inspected. Benchmark evidence retained. Required validation has not been adopted; pending watches remain pending.",
            })
            if (syntax === "single") {
              const block = db
                .query<
                  { state: string; reason: string },
                  [string]
                >("SELECT state,reason FROM session_handoff_recovery_queue_block WHERE recovery_request_id=?")
                .get(recovery.requestID)
              if (!block) return
              expect(block.state).toBe("owned")
              expect(["queue_not_empty_or_paused", "unresolved_descendant"]).toContain(block.reason)
            }
            expect(
              db
                .query<{ blocked: number }, [string]>("SELECT blocked FROM session_queue_state WHERE session_id=?")
                .get(session.id),
            ).toEqual({ blocked: 1 })
            expect(
              db
                .query("SELECT id,payload,position,state FROM session_queue WHERE state='pending' ORDER BY position")
                .all(),
            ).toEqual(before.pending)
            expect(db.query("SELECT * FROM session_watch_delivery ORDER BY id").all()).toEqual(before.watches)
            expect(
              db
                .query(
                  "SELECT id,data FROM part WHERE json_extract(data,'$.state.status')='completed' AND json_extract(data,'$.tool') NOT IN ('read','recovery_disposition') ORDER BY id",
                )
                .all(),
            ).toEqual(before.completed)
            expect(
              db
                .query<
                  { status: string },
                  [string]
                >("SELECT json_extract(data,'$.state.status') AS status FROM part WHERE id=?")
                .get(resource.partID),
            ).toEqual({ status: "error" })
            if (syntax === "single") {
              if (!noticeFixture) throw new Error("Missing disposable interrupted-call fixture")
              const priorRoot = JSON.parse(noticeFixture.rootData!).state
              const priorChild = JSON.parse(noticeFixture.childData!).state
              const currentRoot = JSON.parse(
                db.query<{ data: string }, [string]>("SELECT data FROM part WHERE id=?").get(noticeFixture.rootPartID)!
                  .data,
              ).state
              const currentChild = JSON.parse(
                db.query<{ data: string }, [string]>("SELECT data FROM part WHERE id=?").get(noticeFixture.childPartID)!
                  .data,
              ).state
              expect(currentRoot).toMatchObject({
                status: priorRoot.status,
                input: priorRoot.input,
                error: priorRoot.error,
                time: priorRoot.time,
                metadata: { ...priorRoot.metadata, interruptionNoticeRequestID: recovery.requestID },
              })
              expect(currentChild).toMatchObject({
                status: priorChild.status,
                input: priorChild.input,
                error: priorChild.error,
                time: priorChild.time,
                metadata: { ...priorChild.metadata, interruptionNoticeRequestID: recovery.requestID },
              })
            }
            return true
          }),
        )
        expect(yield* Effect.promise(() => Bun.file(launches).text())).toBe("x")
        expect((yield* Effect.promise(() => view(recovered.url, session.id))).interruptedResources).toContainEqual(
          expect.objectContaining({ partID: resource.partID, liveness: "unknown", effect: "uncertain" }),
        )
        if (syntax === "single") {
          if (!noticeFixture) throw new Error("Missing disposable interrupted-call fixture")
          const expected = recovery.expected
          if (!expected) throw new Error("Missing selected recovery identity")
          for (const selected of [false, true]) {
            const result = yield* Effect.promise(() =>
              selected
                ? selectedView(
                    recovered.url,
                    session.id,
                    expected.queueID,
                    expected.userMessageID,
                  )
                : view(recovered.url, session.id),
            )
            expect(result.interruptedResources).toContainEqual(
              expect.objectContaining({ partID: noticeFixture.rootPartID, liveness: "unknown" }),
            )
            expect(
              result.descendants.find((child) => child.childSessionID === noticeFixture.childSessionID)
                ?.interruptedResources,
            ).toContainEqual(expect.objectContaining({ partID: noticeFixture.childPartID, liveness: "unknown" }))
          }
        }
        const calls = (yield* llm.inputs).length
        yield* Effect.promise(async () => {
          using db = new Database(database, { readonly: true })
          const completed = db
            .query(
              "SELECT state,fence,owner_lineage,owner_instance,desired_active FROM runtime_execution WHERE session_id=?",
            )
            .get(session.id)
          const retry = await request(recovered.url, `/session/${session.id}/recovery`, recovery)
          expect(retry.status).toBe(200)
          expect(await retry.json()).toMatchObject({
            state: "applied",
            recoveryFence: expect.any(Number),
            ...(syntax === "single"
              ? { interruptedToolNotice: { version: "notice-and-continue/1" } }
              : {
                  agentReconciliation: {
                    dispositions: [expect.objectContaining({ disposition: "no_remaining_effect" })],
                  },
                }),
          })
          // Observe the completed owner across two watch-worker ticks, including any forked retry work.
          for (let index = 0; index < 80; index++) {
            await setTimeout(25)
            expect(
              db
                .query(
                  "SELECT state,fence,owner_lineage,owner_instance,desired_active FROM runtime_execution WHERE session_id=?",
                )
                .get(session.id),
            ).toEqual(completed)
          }
          expect(await Bun.file(launches).text()).toBe("x")
          expect(
            db
              .query("SELECT id,payload,position,state FROM session_queue WHERE state='pending' ORDER BY position")
              .all(),
          ).toEqual(before.pending)
          expect(db.query("SELECT COUNT(*) AS count FROM session_handoff_recovery_hold").get()).toMatchObject({
            count: 10,
          })
        })
        expect((yield* llm.inputs).length).toBe(calls)
      }),
    { timeout: 300_000 },
  )
