import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { DatabaseMigration } from "../src/database/migration"
import { layer } from "../src/database/sqlite.bun"
import { SessionHandoffRecoveryQueue } from "../src/session/handoff-recovery-queue"
import { SessionHandoffRecovery } from "../src/session/handoff-recovery"
import { SessionHandoffStore } from "../src/session/handoff-store"
import { tmpdir } from "./fixture/tmpdir"

function run<A, E>(
  filename: string,
  body: (db: Effect.Success<ReturnType<typeof EffectDrizzleSqlite.makeWithDefaults>>) => Effect.Effect<A, E>,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* db.run("PRAGMA foreign_keys = ON")
      yield* DatabaseMigration.apply(db)
      return yield* body(db)
    }).pipe(Effect.provide(layer({ filename })), Effect.scoped),
  )
}

function payloadSHA256(value: unknown) {
  const canonical = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(canonical).join(",")}]`
    if (item !== null && typeof item === "object")
      return `{${Object.entries(item)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
        .join(",")}}`
    return JSON.stringify(item) ?? "null"
  }
  return createHash("sha256").update(canonical(value)).digest("hex")
}

const key = { sessionID: "root", queueID: "queue", userMessageID: "user" }
const seed = Effect.fnUntraced(function* (
  db: SessionHandoffRecoveryQueue.Connection["db"],
  directory: string,
  agentReconciliation = false,
  interruptedToolRecovery = false,
) {
  yield* db.run(
    sql`INSERT INTO project (id,worktree,time_created,time_updated,sandboxes) VALUES ('project',${directory},1,1,'[]')`,
  )
  yield* db.run(sql`INSERT INTO session (id,project_id,slug,directory,title,version,agent,time_created,time_updated)
    VALUES ('root','project','root',${directory},'test','1','build',1,1)`)
  yield* db.run(sql`INSERT INTO runtime_execution (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,time_created,time_updated)
    VALUES ('execution','root',${directory},'lineage','current',4,'active',1,1,1)`)
  yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
    ('user','root',1,1,'{"role":"user","agent":"build","model":{"providerID":"synthetic","modelID":"test"}}')`)
  yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
    ('text','user','root',1,1,'{"type":"text","text":"original"}')`)
  if (interruptedToolRecovery) {
    yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
      ('interrupted-assistant','root',2,2,'{"role":"assistant","parentID":"user"}')`)
    yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
      ('interrupted-read','interrupted-assistant','root',2,2,'{"type":"tool","tool":"read","callID":"read-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true},"time":{"start":2,"end":2}}}')`)
  }
  yield* db.run(sql`INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
    VALUES ('root','reservation','active','queue','user','enroll')`)
  yield* db.run(
    sql`INSERT INTO session_handoff_action (session_id,queue_id,user_message_id,data) VALUES ('root','queue','user',${JSON.stringify(
      {
        ...key,
        directory,
        baselineSelection: { providerID: "synthetic", modelID: "test", variant: "max" },
        createdAt: 1,
      },
    )})`,
  )
  yield* db.run(sql`INSERT INTO session_handoff_control (session_id,queue_id,user_message_id,reservation,state,data)
    VALUES ('root','queue','user','reservation','active','{"recoveryRevision":1,"identity":{"revision":0,"contextDigest":"context","ownerLineage":"lineage","ownerInstance":"current","fence":4}}')`)
  const notice = interruptedToolRecovery
    ? yield* SessionHandoffRecovery.inspect({ db }, "root", () => Effect.succeed("dead" as const))
    : undefined
  yield* db.run(sql`INSERT INTO session_handoff_request (request_id,session_id,queue_id,user_message_id,identity,data)
    VALUES ('recover','root','queue','user',${JSON.stringify({ sessionID: "root", queueID: "queue", userMessageID: "user", requestID: "recover", directory, kind: "recovery", payload: { ...(agentReconciliation ? { agentReconciliation: "same-action/1" } : {}), ...(interruptedToolRecovery ? { interruptedToolRecovery: "notice-and-continue/1" } : {}), target: { providerID: "synthetic", modelID: "test", variant: "max" } } })},${JSON.stringify({ kind: "recovery", state: "applied", recoveryFence: 4, children: [], ...(agentReconciliation ? { agentReconciliation: { profile: "same-action/1", resources: [], dispositions: [] } } : {}), ...(notice ? { interruptedToolNotice: { version: "notice-and-continue/1", resources: notice.interruptedResources.map((resource) => ({ sessionID: "root", resource })) } } : {}) })})`)
  yield* db.run(sql`INSERT INTO session_handoff_recovery_hold VALUES ('root','reservation','root')`)
  yield* db.run(sql`INSERT INTO session_queue_state (session_id) VALUES ('root')`)
  return yield* SessionHandoffRecoveryQueue.frame({ db }, key, "recover", "root")
})

const successful = Effect.fnUntraced(function* (db: SessionHandoffRecoveryQueue.Connection["db"]) {
  yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
    ('result','root',2,2,'{"role":"assistant","parentID":"user","finish":"stop","time":{"completed":2}}')`)
  yield* db.run(sql`UPDATE runtime_execution SET state='completed' WHERE session_id='root'`)
})

test("notice-recovered unknown tools do not keep an otherwise complete empty queue blocked", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/notice-queue-finish.db`, (db) =>
    Effect.gen(function* () {
      const frame = yield* seed(db, tmp.path, false, true)
      expect(frame.interruptedToolRecovery).toBe(true)
      expect(yield* SessionHandoffRecoveryQueue.block({ db }, frame)).toBe("owned")
      yield* successful(db)
      expect(
        yield* SessionHandoffRecoveryQueue.finish(
          { db },
          [frame],
          () => Effect.void,
          () => Effect.succeed("dead" as const),
        ),
      ).toEqual({ state: "restored" })
      expect(yield* db.get(sql`SELECT blocked FROM session_queue_state WHERE session_id='root'`)).toEqual({
        blocked: 0,
      })
      expect(yield* db.get(sql`SELECT COUNT(*) AS count FROM session_handoff_recovery_hold`)).toEqual({ count: 0 })
      expect(
        (yield* SessionHandoffRecovery.inspect({ db }, "root", () => Effect.succeed("dead" as const)))
          .interruptedResources,
      ).toMatchObject([{ partID: "interrupted-read", liveness: "unknown", effect: "uncertain" }])
    }),
  )
})

test("notice-recovered queues stay blocked for an interruption not captured in the durable notice", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/notice-queue-unlisted.db`, (db) =>
    Effect.gen(function* () {
      const frame = yield* seed(db, tmp.path, false, true)
      yield* SessionHandoffRecoveryQueue.block({ db }, frame)
      yield* successful(db)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('unlisted','interrupted-assistant','root',3,3,'{"type":"tool","tool":"read","callID":"unlisted-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true},"time":{"start":3,"end":3}}}')`)
      expect(
        yield* SessionHandoffRecoveryQueue.finish(
          { db },
          [frame],
          () => Effect.void,
          () => Effect.succeed("dead" as const),
        ),
      ).toEqual({ state: "held", reason: "unresolved_resource" })
      expect(yield* db.get(sql`SELECT blocked FROM session_queue_state WHERE session_id='root'`)).toEqual({
        blocked: 1,
      })
      expect(yield* db.get(sql`SELECT COUNT(*) AS count FROM session_handoff_recovery_hold`)).toEqual({ count: 1 })
    }),
  )
})

for (const profile of ["same-action", "notice-and-continue"] as const)
  test(`exact-input settlement durably cancels only the authorized completed-action queue: ${profile}`, async () => {
    await using tmp = await tmpdir()
    const filename = `${tmp.path}/settlement-${profile}.db`
    const saved = await run(filename, (db) =>
      Effect.gen(function* () {
        const frame = yield* seed(db, tmp.path, profile === "same-action", profile === "notice-and-continue")
        const payload = {
          agent: "build",
          kind: "prompt",
          model: { modelID: "test", providerID: "synthetic" },
          parts: [{ text: "ordinary", type: "text" }],
        }
        yield* db.run(sql`INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,time_created)
        VALUES ('pending-one','root','queue','pending',0,${JSON.stringify(payload)},'original-one',3)`)
        yield* SessionHandoffRecoveryQueue.block({ db }, frame)
        yield* successful(db)
        const selection = { providerID: "synthetic", modelID: "test", variant: "max" }
        yield* SessionHandoffStore.appendBoundary({ db }, key, {
          sequence: 1,
          requestID: "recover",
          kind: "recovery",
          priorSelection: selection,
          selection,
          afterAssistantMessageID: null,
          appliedAt: 2,
        })
        yield* SessionHandoffStore.appendAssistant({ db }, key, {
          kind: "ordinary",
          messageID: "result",
          parentUserMessageID: "user",
          authorizationUserMessageID: "user",
          epochSequence: 1,
          controlRequestID: "recover",
          selection,
          selectionEvidence: "normalized_dispatch",
          dispatch: "completed",
        })
        const evidence = yield* SessionHandoffRecovery.inspect(
          { db },
          "root",
          () => Effect.succeed("dead" as const),
          undefined,
          key,
        )
        yield* SessionHandoffRecovery.retain({ db }, key, { ...evidence, sealed: true })
        const sealed = yield* db.get(
          sql`SELECT revision,data FROM session_handoff_recovery_history WHERE session_id='root' AND queue_id='queue' AND user_message_id='user'`,
        )
        expect(
          yield* db.get(
            sql`SELECT state,reservation,queue_id,user_message_id FROM session_handoff_root WHERE session_id='root'`,
          ),
        ).toEqual({
          state: "terminal",
          reservation: "reservation",
          queue_id: "queue",
          user_message_id: "user",
        })
        expect(
          yield* db.get(
            sql`SELECT state,desired_active,owner_lineage,owner_instance,fence FROM runtime_execution WHERE session_id='root'`,
          ),
        ).toEqual({
          state: "completed",
          desired_active: 1,
          owner_lineage: "lineage",
          owner_instance: "current",
          fence: 4,
        })
        const current = yield* db.get<{
          revision: number
          contextDigest: string
          ownerLineage: string
          ownerInstance: string
          fence: number
        }>(sql`SELECT
        json_extract(data,'$.identity.revision') AS revision,json_extract(data,'$.identity.contextDigest') AS contextDigest,
        json_extract(data,'$.identity.ownerLineage') AS ownerLineage,json_extract(data,'$.identity.ownerInstance') AS ownerInstance,
        json_extract(data,'$.identity.fence') AS fence FROM session_handoff_control WHERE session_id='root'`)
        expect(
          yield* db.get(
            sql`SELECT json_extract(data,'$.recoveryRevision') AS revision,json_extract(data,'$.identity.revision') AS identity_revision FROM session_handoff_control WHERE session_id='root'`,
          ),
        ).toEqual({ revision: 1, identity_revision: 1 })
        expect(
          yield* db.get(sql`SELECT revision,blocked,paused FROM session_queue_state WHERE session_id='root'`),
        ).toEqual({ revision: 1, blocked: 1, paused: 0 })
        expect(
          yield* db.get(
            sql`SELECT state,queue_revision,input_proof,owner_lineage,owner_instance,recovery_fence,recovery_revision FROM session_handoff_recovery_queue_block WHERE session_id='root'`,
          ),
        ).toMatchObject({
          state: "owned",
          queue_revision: 1,
          owner_lineage: "lineage",
          owner_instance: "current",
          recovery_fence: 4,
          recovery_revision: 1,
        })
        const request = {
          sessionID: "root",
          recoveryRequestID: "recover",
          requestID: "operator-settlement",
          expected: { queueID: "queue", userMessageID: "user", ...current! },
          expectedRecoveryRevision: 1,
          expectedDescendantDigest: (yield* SessionHandoffRecovery.inspect(
            { db },
            "root",
            () => Effect.succeed("dead" as const),
            undefined,
            key,
          )).descendantDigest,
          resultAssistantMessageID: "result",
          queues: [
            {
              sessionID: "root",
              revision: 1,
              items: [{ id: "pending-one", payloadSHA256: payloadSHA256(payload) }],
            },
          ],
          authorizeCancellation: true,
          reason: "operator reviewed exact pending input",
        } as const
        expect(
          yield* Effect.exit(
            SessionHandoffRecoveryQueue.settle(
              { db },
              { ...request, resultAssistantMessageID: "unrelated-result" },
              () => Effect.succeed("dead" as const),
            ),
          ),
        ).toMatchObject({ _tag: "Failure" })
        expect(yield* db.get(sql`SELECT state FROM session_queue WHERE id='pending-one'`)).toEqual({ state: "pending" })
        expect(yield* db.get(sql`SELECT state FROM session_handoff_recovery_queue_block`)).toEqual({ state: "owned" })
        yield* db.run(sql`CREATE TRIGGER settlement_refusal AFTER UPDATE OF state ON session_queue WHEN NEW.id='pending-one'
        BEGIN INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,time_created)
          VALUES ('unexpected','root','queue','pending',1,'{}','unexpected',4); END`)
        expect(
          yield* Effect.exit(
            SessionHandoffRecoveryQueue.settle({ db }, request, () => Effect.succeed("dead" as const)),
          ),
        ).toMatchObject({ _tag: "Failure" })
        expect(yield* db.get(sql`SELECT state FROM session_queue WHERE id='pending-one'`)).toEqual({ state: "pending" })
        expect(yield* db.get(sql`SELECT id FROM session_queue WHERE id='unexpected'`)).toBeUndefined()
        expect(yield* db.get(sql`SELECT state FROM session_handoff_recovery_queue_block`)).toEqual({ state: "owned" })
        yield* db.run(sql`DROP TRIGGER settlement_refusal`)
        const settled = yield* SessionHandoffRecoveryQueue.settle({ db }, request, () =>
          Effect.succeed("dead" as const),
        )
        expect(settled).toMatchObject({
          requestID: "operator-settlement",
          recoveryRequestID: "recover",
          sessionID: "root",
          state: "settled",
          queues: [{ sessionID: "root", priorRevision: 1, revision: 3, cancelled: ["pending-one"] }],
        })
        expect(yield* db.get(sql`SELECT state FROM session_queue WHERE id='pending-one'`)).toEqual({ state: "deleted" })
        expect(yield* db.get(sql`SELECT state FROM session_handoff_recovery_queue_block`)).toEqual({
          state: "restored",
        })
        const audit = yield* db.get<{
          request_data: string
          audit_data: string
          response_data: string
        }>(sql`SELECT request_data,audit_data,response_data
        FROM session_handoff_recovery_settlement WHERE request_id='operator-settlement'`)
        expect(JSON.parse(audit!.audit_data)).toMatchObject({
          cancelledRows: [
            {
              id: "pending-one",
              payload: JSON.stringify(payload),
              state: "pending",
              delivery: "queue",
              submission: "original-one",
            },
          ],
          authority: [{ state: "owned", queue_revision: 1, input_proof: expect.any(String) }],
          recoveryReceiptSHA256: expect.stringMatching(/^sha256:/),
          persistedReceiptSHA256: expect.stringMatching(/^sha256:/),
        })
        expect(JSON.parse(audit!.response_data)).toEqual(settled)
        expect(yield* SessionHandoffRecoveryQueue.settledEvidence({ db }, key, "recover")).toMatchObject({
          descendantDigest: JSON.parse(audit!.audit_data).evidenceAfterDigest,
        })
        expect((yield* SessionHandoffRecovery.retained({ db }, key))?.sealed).toBe(true)
        expect(
          yield* db.get(
            sql`SELECT revision,data FROM session_handoff_recovery_history WHERE session_id='root' AND queue_id='queue' AND user_message_id='user'`,
          ),
        ).toEqual(sealed)
        expect(
          yield* SessionHandoffRecoveryQueue.settle({ db }, request, () => Effect.die("retry must not re-evaluate")),
        ).toEqual(settled)
        expect(
          yield* Effect.flip(
            SessionHandoffRecoveryQueue.settle({ db }, { ...request, reason: "different authorization" }, () =>
              Effect.succeed("dead" as const),
            ),
          ),
        ).toMatchObject({ code: "request_id_conflict" })
        expect(yield* db.get(sql`SELECT revision FROM session_queue_state WHERE session_id='root'`)).toEqual({
          revision: 3,
        })
        return { request, settled }
      }),
    )
    await run(filename, (db) =>
      Effect.gen(function* () {
        expect(
          yield* SessionHandoffRecoveryQueue.settle({ db }, saved.request, () =>
            Effect.die("reopened retry must not re-evaluate"),
          ),
        ).toEqual(saved.settled)
        expect(yield* db.get(sql`SELECT revision FROM session_queue_state WHERE session_id='root'`)).toEqual({
          revision: 3,
        })
        expect(yield* db.all(sql`SELECT request_id FROM session_handoff_recovery_settlement`)).toEqual([
          { request_id: "operator-settlement" },
        ])
        yield* db.run(sql`DELETE FROM session WHERE id='root'`)
        expect(yield* db.all(sql`SELECT request_id FROM session_handoff_recovery_settlement`)).toEqual([
          { request_id: "operator-settlement" },
        ])
      }),
    )
  })

for (const binding of ["exact", "missing_prior_delivery"] as const) {
  test(`five exact inputs settle only with verified historical Task ancestry: ${binding}`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/historical.db`, (db) =>
      Effect.gen(function* () {
        yield* seed(db, tmp.path, true)
        const children = [
          "review-one",
          "review-two",
          "review-three",
          "review-four",
          "review-five",
          "review-six",
          "review-seven",
          "review-eight",
          "review-nine",
        ]
        yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
          ('prior-user','root',0,0,'{"role":"user","agent":"build"}'),
          ('prior-assistant','root',0,0,'{"role":"assistant","parentID":"prior-user"}')`)
        if (binding === "exact")
          yield* db.run(sql`INSERT INTO session_queue
            (id,session_id,delivery,state,position,payload,submission,message_id,time_created)
            VALUES ('prior-queue','root','queue','delivered',0,'{"kind":"prompt"}','{}','prior-user',0)`)
        for (const id of children) {
          const task = {
            parentSessionId: "root",
            parentMessageID: "prior-assistant",
            parentCallID: `${id}-call`,
            messageID: `${id}-user`,
            model: { providerID: "synthetic", modelID: "test", variant: "max" },
            variant: "max",
          }
          yield* db.run(sql`INSERT INTO session
            (id,project_id,parent_id,slug,directory,title,version,agent,metadata,permission,time_created,time_updated)
            VALUES (${id},'project','root',${id},${tmp.path},'review','1','build',${JSON.stringify({ task })},'[]',0,0)`)
          yield* db.run(sql`INSERT INTO runtime_execution
            (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,
              parent_session_id,parent_message_id,parent_call_id,parent_mode,time_created,time_updated)
            VALUES (${id},${id},${tmp.path},'old-lineage','old-owner',3,'completed',0,
              'root','prior-assistant',${task.parentCallID},'foreground',0,0)`)
          yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
            VALUES (${`${id}-task`},'prior-assistant','root',0,0,${JSON.stringify({
              type: "tool",
              tool: "task",
              callID: task.parentCallID,
              state: {
                status: "completed",
                input: { prompt: "review", subagent_type: "build", task_id: id },
                metadata: { ...task, sessionId: id },
              },
            })})`)
          yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
            (${task.messageID},${id},0,0,${JSON.stringify({ role: "user", agent: "build", model: task.model, variant: "max" })}),
            (${`${id}-result`},${id},0,0,${JSON.stringify({ role: "assistant", parentID: task.messageID, finish: "stop", time: { completed: 0 } })})`)
          yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
            VALUES (${`${id}-text`},${task.messageID},${id},0,0,'{"type":"text","text":"review"}')`)
          yield* db.run(sql`INSERT INTO session_queue_state (session_id,revision) VALUES (${id},3)`)
          yield* db.run(sql`INSERT INTO session_handoff_recovery_hold VALUES ('root','reservation',${id})`)
        }
        for (const [position, id] of ["watch-one", "watch-two", "watch-three", "review-one", "review-two"].entries()) {
          const sessionID = position < 3 ? "root" : id
          yield* db.run(sql`INSERT INTO session_queue
            (id,session_id,delivery,state,position,payload,submission,time_created)
            VALUES (${`pending-${id}`},${sessionID},'queue','pending',${position},
              '{"kind":"prompt","agent":"build","model":{"providerID":"synthetic","modelID":"test"},"parts":[{"type":"text","text":"ordinary caller input"}]}',${`original-${id}`},3)`)
        }
        const frame = yield* SessionHandoffRecoveryQueue.frame({ db }, key, "recover", "root")
        expect(yield* SessionHandoffRecoveryQueue.block({ db }, frame)).toBe("owned")
        yield* successful(db)
        const selection = { providerID: "synthetic", modelID: "test", variant: "max" }
        yield* SessionHandoffStore.appendBoundary({ db }, key, {
          sequence: 1,
          requestID: "recover",
          kind: "recovery",
          priorSelection: selection,
          selection,
          afterAssistantMessageID: null,
          appliedAt: 2,
        })
        yield* SessionHandoffStore.appendAssistant({ db }, key, {
          kind: "ordinary",
          messageID: "result",
          parentUserMessageID: "user",
          authorizationUserMessageID: "user",
          epochSequence: 1,
          controlRequestID: "recover",
          selection,
          selectionEvidence: "normalized_dispatch",
          dispatch: "completed",
        })
        const dead = () => Effect.succeed("dead" as const)
        const before = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, key)
        if (binding === "exact") yield* SessionHandoffRecovery.retain({ db }, key, { ...before, sealed: true })
        const sealedHistory =
          binding === "exact"
            ? yield* db.get(sql`SELECT revision,data FROM session_handoff_recovery_history
                WHERE session_id='root' AND queue_id='queue' AND user_message_id='user'`)
            : undefined
        expect(before.descendants).toHaveLength(9)
        expect(before.descendants.every((child) => child.state === "terminal")).toBe(true)
        expect(before.descendants.filter((child) => child.proof === "verified")).toHaveLength(
          binding === "exact" ? 7 : 0,
        )
        expect(before.descendants.filter((child) => child.proof === "ambiguous_lineage")).toHaveLength(
          binding === "exact" ? 2 : 9,
        )
        expect(
          before.descendants.every(
            (child) => child.resultState === "completed" && child.interruptedResources.length === 0,
          ),
        ).toBe(true)
        const rows = yield* db.all(sql`SELECT * FROM session_queue ORDER BY id`)
        const queues = yield* db.all(sql`SELECT * FROM session_queue_state ORDER BY session_id`)
        const authority = yield* db.all(sql`SELECT * FROM session_handoff_recovery_queue_block`)
        const holds = yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold ORDER BY session_id`)
        const outcome = yield* db
          .transaction(
            (tx) =>
              Effect.gen(function* () {
                // Counterfactual only: deleted is an existing terminal state, not the requested archival API.
                for (const row of ["watch-one", "watch-two", "watch-three", "review-one", "review-two"])
                  yield* tx.run(
                    sql`UPDATE session_queue SET state='deleted' WHERE id=${`pending-${row}`} AND state='pending'`,
                  )
                const inspected = yield* SessionHandoffRecovery.inspect({ db: tx }, "root", dead, undefined, key)
                expect(inspected.descendants.map((child) => child.childSessionID).sort()).toEqual([...children].sort())
                expect(
                  inspected.descendants.every(
                    (child) => child.proof === (binding === "exact" ? "verified" : "ambiguous_lineage"),
                  ),
                ).toBe(true)
                expect(inspected.descendantDigest).not.toBe(before.descendantDigest)
                expect(yield* tx.get(sql`SELECT state FROM session_handoff_recovery_queue_block`)).toEqual({
                  state: "invalidated",
                })
                const decision = yield* SessionHandoffRecoveryQueue.finish({ db: tx }, [frame], () => Effect.void, dead)
                expect(decision).toEqual({
                  state: "held",
                  reason: binding === "exact" ? "unowned_block" : "unresolved_descendant",
                })
                return yield* Effect.fail(decision)
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.flip)
        expect(outcome).toMatchObject({ state: "held" })
        expect(yield* db.all(sql`SELECT * FROM session_queue ORDER BY id`)).toEqual(rows)
        expect(yield* db.all(sql`SELECT * FROM session_queue_state ORDER BY session_id`)).toEqual(queues)
        expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_queue_block`)).toEqual(authority)
        expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold ORDER BY session_id`)).toEqual(holds)
        const identity = yield* db.get<{
          revision: number
          contextDigest: string
          ownerLineage: string
          ownerInstance: string
          fence: number
        }>(sql`SELECT json_extract(data,'$.identity.revision') AS revision,json_extract(data,'$.identity.contextDigest') AS contextDigest,
          json_extract(data,'$.identity.ownerLineage') AS ownerLineage,json_extract(data,'$.identity.ownerInstance') AS ownerInstance,
          json_extract(data,'$.identity.fence') AS fence FROM session_handoff_control WHERE session_id='root'`)
        const payload = {
          agent: "build",
          kind: "prompt",
          model: { modelID: "test", providerID: "synthetic" },
          parts: [{ text: "ordinary caller input", type: "text" }],
        }
        const request = {
          sessionID: "root",
          recoveryRequestID: "recover",
          requestID: `settlement-${binding}`,
          expected: { queueID: "queue", userMessageID: "user", ...identity! },
          expectedRecoveryRevision: 1,
          expectedDescendantDigest: before.descendantDigest,
          resultAssistantMessageID: "result",
          queues: [
            {
              sessionID: "root",
              revision: 1,
              items: ["watch-one", "watch-two", "watch-three"].map((id) => ({
                id: `pending-${id}`,
                payloadSHA256: payloadSHA256(payload),
              })),
            },
            ...["review-one", "review-two"].map((sessionID) => ({
              sessionID,
              revision: 3,
              items: [{ id: `pending-${sessionID}`, payloadSHA256: payloadSHA256(payload) }],
            })),
          ],
          authorizeCancellation: true as const,
          reason: "operator reviewed these exact five pending inputs",
        }
        expect(
          yield* Effect.result(
            SessionHandoffRecoveryQueue.settle(
              { db },
              { ...request, queues: request.queues.map((queue) => ({ ...queue, revision: queue.revision + 1 })) },
              dead,
            ),
          ),
        ).toMatchObject({ _tag: "Failure" })
        expect(
          yield* Effect.result(
            SessionHandoffRecoveryQueue.settle(
              {
                db,
              },
              {
                ...request,
                queues: [
                  ...request.queues,
                  {
                    sessionID: "foreign",
                    revision: 0,
                    items: [{ id: "foreign", payloadSHA256: payloadSHA256(payload) }],
                  },
                ],
              },
              dead,
            ),
          ),
        ).toMatchObject({ _tag: "Failure" })
        expect(
          yield* Effect.result(
            SessionHandoffRecoveryQueue.settle(
              { db },
              { ...request, expected: { ...request.expected, fence: 5 } },
              dead,
            ),
          ),
        ).toMatchObject({ _tag: "Failure" })
        expect(
          yield* Effect.result(
            SessionHandoffRecoveryQueue.settle(
              { db },
              { ...request, expectedDescendantDigest: "sha256:v1:wrong" },
              dead,
            ),
          ),
        ).toMatchObject({ _tag: "Failure" })
        expect(
          yield* Effect.result(
            SessionHandoffRecoveryQueue.settle(
              { db },
              {
                ...request,
                queues: request.queues.map((queue) =>
                  queue.sessionID === "root"
                    ? {
                        ...queue,
                        items: [...queue.items, { id: "foreign-input", payloadSHA256: payloadSHA256(payload) }],
                      }
                    : queue,
                ),
              },
              dead,
            ),
          ),
        ).toMatchObject({ _tag: "Failure" })
        if (binding === "exact") {
          const task = yield* db.get<{ data: string }>(sql`SELECT data FROM part WHERE id='review-one-task'`)
          if (!task) throw new Error("Missing retained Task invocation")
          yield* db.run(
            sql`UPDATE part SET data=json_set(data,'$.state.metadata.parentCallID','changed-call') WHERE id='review-one-task'`,
          )
          expect(
            (yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, key)).descendantDigest,
          ).not.toBe(before.descendantDigest)
          expect(yield* Effect.result(SessionHandoffRecoveryQueue.settle({ db }, request, dead))).toMatchObject({
            _tag: "Failure",
          })
          expect(yield* db.all(sql`SELECT * FROM session_queue ORDER BY id`)).toEqual(rows)
          yield* db.run(sql`UPDATE part SET data=${task.data} WHERE id='review-one-task'`)
          expect((yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, key)).descendantDigest).toBe(
            before.descendantDigest,
          )
        }
        const settlement = yield* Effect.result(SessionHandoffRecoveryQueue.settle({ db }, request, dead))
        if (binding === "exact") {
          expect(settlement).toMatchObject({
            _tag: "Success",
            success: {
              state: "settled",
              queues: [
                { sessionID: "root", priorRevision: 1, revision: 3 },
                { sessionID: "review-one", priorRevision: 3, revision: 4 },
                { sessionID: "review-two", priorRevision: 3, revision: 4 },
              ],
            },
          })
          expect(yield* db.all(sql`SELECT id,state FROM session_queue ORDER BY id`)).toEqual([
            { id: "pending-review-one", state: "deleted" },
            { id: "pending-review-two", state: "deleted" },
            { id: "pending-watch-one", state: "deleted" },
            { id: "pending-watch-three", state: "deleted" },
            { id: "pending-watch-two", state: "deleted" },
            { id: "prior-queue", state: "delivered" },
          ])
          expect(
            yield* db.all(sql`SELECT session_id,revision,blocked FROM session_queue_state
              WHERE session_id IN ('review-three','review-four','review-five','review-six','review-seven','review-eight','review-nine')
              ORDER BY session_id`),
          ).toEqual(
            ["review-three", "review-four", "review-five", "review-six", "review-seven", "review-eight", "review-nine"]
              .sort()
              .map((session_id) => ({ session_id, revision: 3, blocked: 0 })),
          )
          expect(
            yield* db.get(sql`SELECT state FROM session_handoff_recovery_queue_block WHERE session_id='root'`),
          ).toEqual({ state: "restored" })
          expect(
            yield* db.get(sql`SELECT revision,data FROM session_handoff_recovery_history
              WHERE session_id='root' AND queue_id='queue' AND user_message_id='user'`),
          ).toEqual(sealedHistory)
          const audited = yield* SessionHandoffRecoveryQueue.settledEvidence({ db }, key, "recover")
          expect(audited?.descendantDigest).toBe(
            JSON.parse(
              (yield* db.get<{ audit_data: string }>(sql`SELECT audit_data FROM session_handoff_recovery_settlement
              WHERE request_id='settlement-exact'`))!.audit_data,
            ).evidenceAfterDigest,
          )
          yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
            VALUES ('later-user','review-one',5,5,'{"role":"user","agent":"build"}')`)
          yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
            VALUES ('later-text','later-user','review-one',5,5,'{"type":"text","text":"later work"}')`)
          const live = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, key)
          expect(live.descendantDigest).not.toBe(audited?.descendantDigest)
          expect((yield* SessionHandoffRecoveryQueue.settledEvidence({ db }, key, "recover"))?.descendantDigest).toBe(
            audited?.descendantDigest,
          )
        } else {
          expect(settlement._tag).toBe("Failure")
          expect(yield* db.all(sql`SELECT * FROM session_queue ORDER BY id`)).toEqual(rows)
          expect(yield* db.all(sql`SELECT * FROM session_queue_state ORDER BY session_id`)).toEqual(queues)
          expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_queue_block`)).toEqual(authority)
          expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold ORDER BY session_id`)).toEqual(holds)
        }
      }),
    )
  })
}

for (const owner of ["retained", "changed"] as const) {
  test(`completed recovery authority after reopening storage requires the persisted owner: ${owner}`, async () => {
    await using tmp = await tmpdir()
    const filename = `${tmp.path}/completed.db`
    const frame = await run(filename, (db) =>
      Effect.gen(function* () {
        const frame = yield* seed(db, tmp.path)
        yield* SessionHandoffRecoveryQueue.block({ db }, frame)
        yield* successful(db)
        return frame
      }),
    )
    await run(filename, (db) =>
      Effect.gen(function* () {
        expect(
          yield* SessionHandoffRecoveryQueue.frame({ db }, key, "recover", "root").pipe(Effect.flip),
        ).toMatchObject({ code: "stale_context" })
        expect(
          yield* db.get(sql`SELECT owner_lineage,owner_instance,recovery_fence,input_proof
        FROM session_handoff_recovery_queue_block WHERE session_id='root' AND recovery_request_id='recover'`),
        ).toEqual({
          owner_lineage: frame.ownerLineage,
          owner_instance: frame.ownerInstance,
          recovery_fence: frame.fence,
          input_proof: frame.inputProof,
        })
        if (owner === "changed")
          yield* db.run(sql`UPDATE runtime_execution SET owner_instance='replacement' WHERE session_id='root'`)
        const decision = yield* db.transaction(
          (tx) =>
            SessionHandoffRecoveryQueue.finish(
              { db: tx },
              [frame],
              () => Effect.void,
              () => Effect.succeed("dead" as const),
            ),
          { behavior: "immediate" },
        )
        expect(decision).toEqual(
          owner === "retained" ? { state: "restored" } : { state: "held", reason: "stale_context" },
        )
        expect(yield* db.get(sql`SELECT blocked FROM session_queue_state`)).toEqual({
          blocked: owner === "retained" ? 0 : 1,
        })
        expect(yield* db.get(sql`SELECT state FROM session_handoff_recovery_queue_block`)).toEqual({
          state: owner === "retained" ? "restored" : "invalidated",
        })
        expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toHaveLength(
          owner === "retained" ? 0 : 1,
        )
      }),
    )
  })
}

test("only an authenticated false-to-true recovery block is restored, without dispatch", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/queue.db`, (db) =>
    Effect.gen(function* () {
      const frame = yield* seed(db, tmp.path)
      expect(frame.agentReconciliation).toBeUndefined()
      expect(yield* SessionHandoffRecoveryQueue.block({ db }, frame)).toBe("owned")
      const owned = yield* db.get(sql`SELECT * FROM session_handoff_recovery_queue_block`)
      for (let i = 0; i < 2; i++) expect(yield* SessionHandoffRecoveryQueue.block({ db }, frame)).toBe("owned")
      expect(yield* db.get(sql`SELECT * FROM session_handoff_recovery_queue_block`)).toEqual(owned)
      const early = yield* SessionHandoffRecoveryQueue.finish(
        { db },
        [frame],
        () => Effect.die("too early"),
        () => Effect.succeed("live" as const),
      )
      expect(early).toEqual({ state: "held", reason: "not_ready" })
      expect(yield* db.get(sql`SELECT state FROM session_handoff_recovery_queue_block`)).toEqual({ state: "owned" })
      yield* successful(db)
      const result = yield* db.transaction(
        (tx) =>
          SessionHandoffRecoveryQueue.finish(
            { db: tx },
            [frame],
            () => Effect.void,
            () => Effect.succeed("live" as const),
          ),
        { behavior: "immediate" },
      )
      expect(result).toEqual({ state: "restored" })
      expect(yield* db.get(sql`SELECT revision,blocked,paused FROM session_queue_state`)).toEqual({
        revision: 2,
        blocked: 0,
        paused: 0,
      })
      expect(yield* db.get(sql`SELECT state FROM session_handoff_recovery_queue_block`)).toEqual({ state: "restored" })
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toEqual([])
      expect(yield* db.all(sql`SELECT * FROM session_queue`)).toEqual([])
      expect(yield* db.all(sql`SELECT id FROM message ORDER BY id`)).toEqual([{ id: "result" }, { id: "user" }])
      yield* db.run(sql`DELETE FROM session WHERE id='root'`)
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_queue_block`)).toEqual([])
    }),
  )
})

for (const mutation of [
  "noop_block",
  "noop_pause",
  "input_aba",
  "permission_aba",
  "owner_aba",
  "control_aba",
  "runtime_delete",
  "queue_delete",
  "direct_user",
  "pending_steer",
  "paused",
  "managed",
] as const) {
  test(`recovery queue ownership refuses ${mutation} without clearing holds`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/queue.db`, (db) =>
      Effect.gen(function* () {
        const frame = yield* seed(db, tmp.path)
        yield* SessionHandoffRecoveryQueue.block({ db }, frame)
        if (mutation === "noop_block")
          yield* db.run(sql`UPDATE session_queue_state SET blocked=1 WHERE session_id='root'`)
        if (mutation === "noop_pause")
          yield* db.run(sql`UPDATE session_queue_state SET paused=0 WHERE session_id='root'`)
        if (mutation === "input_aba") {
          yield* db.run(sql`UPDATE part SET data='{"type":"text","text":"changed"}' WHERE id='text'`)
          yield* db.run(sql`UPDATE part SET data='{"type":"text","text":"original"}' WHERE id='text'`)
        }
        if (mutation === "permission_aba") {
          yield* db.run(sql`UPDATE session SET permission='[]' WHERE id='root'`)
          yield* db.run(sql`UPDATE session SET permission=NULL WHERE id='root'`)
        }
        if (mutation === "owner_aba") {
          yield* db.run(sql`UPDATE runtime_execution SET fence=5 WHERE session_id='root'`)
          yield* db.run(sql`UPDATE runtime_execution SET fence=4 WHERE session_id='root'`)
        }
        if (mutation === "control_aba") {
          const prior = yield* db.get<{ data: string }>(
            sql`SELECT data FROM session_handoff_control WHERE session_id='root'`,
          )
          if (!prior) throw new Error("Missing control")
          yield* db.run(sql`UPDATE session_handoff_control SET data='{"recoveryRevision":2}' WHERE session_id='root'`)
          yield* db.run(sql`UPDATE session_handoff_control SET data=${prior.data} WHERE session_id='root'`)
        }
        if (mutation === "runtime_delete") {
          yield* db.run(sql`DELETE FROM runtime_execution WHERE session_id='root'`)
          yield* db.run(sql`INSERT INTO runtime_execution (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,time_created,time_updated)
          VALUES ('execution','root',${tmp.path},'lineage','current',4,'active',1,1,1)`)
        }
        if (mutation === "queue_delete") {
          yield* db.run(sql`DELETE FROM session_queue_state WHERE session_id='root'`)
          yield* db.run(sql`INSERT INTO session_queue_state (session_id,revision,blocked) VALUES ('root',1,1)`)
        }
        if (mutation === "direct_user")
          yield* db.run(
            sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES ('direct','root',3,3,'{"role":"user"}')`,
          )
        if (mutation === "pending_steer")
          yield* db.run(
            sql`INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,message_id,time_created) VALUES ('steer','root','steer','pending',1,'{}','{}','user',3)`,
          )
        if (mutation === "paused") yield* db.run(sql`UPDATE session_queue_state SET paused=1 WHERE session_id='root'`)
        if (mutation === "managed")
          yield* db.run(sql`UPDATE managed_command_coverage SET state='managed' WHERE root_session_id='root'`)
        yield* successful(db)
        const result = yield* SessionHandoffRecoveryQueue.finish(
          { db },
          [frame],
          () => Effect.void,
          () => Effect.succeed("live" as const),
        )
        expect(result.state).toBe("held")
        if (mutation === "managed") expect(result).toEqual({ state: "held", reason: "unsupported_managed" })
        expect(yield* db.get(sql`SELECT blocked FROM session_queue_state`)).toEqual({ blocked: 1 })
        expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toHaveLength(1)
        if (mutation.endsWith("aba") || mutation.endsWith("delete"))
          expect(yield* db.get(sql`SELECT state FROM session_handoff_recovery_queue_block`)).toEqual({
            state: "invalidated",
          })
      }),
    )
  })
}

test("a distinct authorized recovery retains old invalidated authority but cannot rearm its request", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/queue.db`, (db) =>
    Effect.gen(function* () {
      const first = yield* seed(db, tmp.path)
      yield* SessionHandoffRecoveryQueue.block({ db }, first)
      yield* db.run(sql`UPDATE session_queue_state SET blocked=0,revision=revision+1 WHERE session_id='root'`)
      expect(yield* SessionHandoffRecoveryQueue.block({ db }, first)).toBe("unowned")
      expect(yield* db.get(sql`SELECT blocked FROM session_queue_state`)).toEqual({ blocked: 0 })
      yield* db.run(sql`UPDATE runtime_execution SET fence=5 WHERE session_id='root'`)
      yield* db.run(sql`UPDATE session_handoff_control SET data='{"recoveryRevision":2}' WHERE session_id='root'`)
      yield* db.run(sql`UPDATE session_handoff_root SET state='active' WHERE session_id='root'`)
      yield* db.run(sql`INSERT INTO session_handoff_request (request_id,session_id,queue_id,user_message_id,identity,data)
      VALUES ('recover2','root','queue','user','{}','{"kind":"recovery","state":"applied","recoveryFence":5,"children":[]}')`)
      const second = yield* SessionHandoffRecoveryQueue.frame({ db }, key, "recover2", "root")
      expect(yield* SessionHandoffRecoveryQueue.block({ db }, second)).toBe("owned")
      expect(
        yield* db.all(
          sql`SELECT recovery_request_id,state FROM session_handoff_recovery_queue_block ORDER BY recovery_request_id`,
        ),
      ).toEqual([
        { recovery_request_id: "recover", state: "invalidated" },
        { recovery_request_id: "recover2", state: "owned" },
      ])
    }),
  )
})

for (const permit of ["proven", "proven_tail", "fabricated", "dangling", "different_id"] as const) {
  test(`automatic root compaction authority requires exact consumed action membership: ${permit}`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/queue.db`, (db) =>
      Effect.gen(function* () {
        const frame = yield* seed(db, tmp.path)
        yield* SessionHandoffRecoveryQueue.block({ db }, frame)
        yield* db.transaction(
          (tx) =>
            Effect.gen(function* () {
              if (permit !== "fabricated")
                yield* SessionHandoffRecoveryQueue.preauthorizeCompaction({ db: tx }, "root", "internal")
              const id = permit === "different_id" ? "unrelated" : "internal"
              yield* tx.run(
                sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES (${id},'root',2,2,'{"role":"user","agent":"build","model":{"providerID":"synthetic","modelID":"test"}}')`,
              )
              yield* tx.run(
                sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES ('internal-part',${id},'root',2,2,${permit === "proven_tail" ? '{"type":"compaction","auto":true}' : '{"type":"text","synthetic":true,"metadata":{"compaction_continue":true},"text":"Continue"}'})`,
              )
              if (permit === "proven" || permit === "proven_tail") {
                yield* tx.run(
                  sql`INSERT INTO session_handoff_compaction (message_id,session_id,reservation,queue_id,user_message_id,parent_user_message_id,kind,epoch_sequence,data) VALUES ('internal','root','reservation','queue','user','user',${permit === "proven_tail" ? "request" : "continuation"},1,'{}')`,
                )
                yield* SessionHandoffRecoveryQueue.compacted({ db: tx }, "root", "internal")
              }
            }).pipe(Effect.provideService(SessionHandoffRecoveryQueue.CurrentFrame, frame)),
          { behavior: "immediate" },
        )
        if (permit === "proven_tail")
          yield* db.run(sql`UPDATE part SET data=json_set(data,'$.tail_start_id','user') WHERE id='internal-part'`)
        yield* successful(db)
        yield* db.run(
          sql`UPDATE message SET data=json_set(data,'$.parentID',${permit === "different_id" ? "unrelated" : "internal"}) WHERE id='result'`,
        )
        const decision = yield* SessionHandoffRecoveryQueue.finish(
          { db },
          [frame],
          () => Effect.void,
          () => Effect.succeed("live" as const),
        )
        expect(decision.state).toBe(permit === "proven" || permit === "proven_tail" ? "restored" : "held")
        expect(yield* db.get(sql`SELECT blocked FROM session_queue_state`)).toEqual({
          blocked: permit === "proven" || permit === "proven_tail" ? 0 : 1,
        })
        expect(yield* db.get(sql`SELECT state,internal_user_id FROM session_handoff_recovery_queue_block`)).toEqual({
          state:
            permit === "proven" || permit === "proven_tail"
              ? "restored"
              : permit === "dangling"
                ? "owned"
                : "invalidated",
          internal_user_id:
            permit === "fabricated" || permit === "proven" || permit === "proven_tail" ? null : "internal",
        })
      }),
    )
  })
}

test("an already blocked unowned queue is never backfilled or adopted", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/queue.db`, (db) =>
    Effect.gen(function* () {
      const frame = yield* seed(db, tmp.path)
      yield* db.run(sql`UPDATE session_queue_state SET blocked=1 WHERE session_id='root'`)
      expect(yield* SessionHandoffRecoveryQueue.block({ db }, frame)).toBe("unowned")
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_queue_block`)).toEqual([])
      yield* successful(db)
      expect(
        (yield* SessionHandoffRecoveryQueue.finish(
          { db },
          [frame],
          () => Effect.void,
          () => Effect.succeed("live" as const),
        )).state,
      ).toBe("held")
    }),
  )
})

test("live-session authority cannot be deleted, replaced or rearmed to erase invalidation", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/queue.db`, (db) =>
    Effect.gen(function* () {
      const frame = yield* seed(db, tmp.path)
      yield* SessionHandoffRecoveryQueue.block({ db }, frame)
      yield* db.run(sql`UPDATE session_queue_state SET blocked=1 WHERE session_id='root'`)
      expect((yield* Effect.exit(db.run(sql`DELETE FROM session_handoff_recovery_queue_block`)))._tag).toBe("Failure")
      expect(
        (yield* Effect.exit(
          db.run(
            sql`INSERT OR REPLACE INTO session_handoff_recovery_queue_block SELECT * FROM session_handoff_recovery_queue_block`,
          ),
        ))._tag,
      ).toBe("Failure")
      expect(
        (yield* Effect.exit(db.run(sql`UPDATE session_handoff_recovery_queue_block SET state='owned'`)))._tag,
      ).toBe("Failure")
      expect(
        (yield* Effect.exit(
          db.run(sql`UPDATE session_handoff_recovery_queue_block SET recovery_request_id='different'`),
        ))._tag,
      ).toBe("Failure")
      expect(yield* db.get(sql`SELECT recovery_request_id,state FROM session_handoff_recovery_queue_block`)).toEqual({
        recovery_request_id: "recover",
        state: "invalidated",
      })
    }),
  )
})

test("ownership insert failure rolls back its false-to-true block and revision", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/queue.db`, (db) =>
    Effect.gen(function* () {
      const frame = yield* seed(db, tmp.path)
      yield* db.run(
        sql`CREATE TRIGGER fail_authority BEFORE INSERT ON session_handoff_recovery_queue_block BEGIN SELECT RAISE(ABORT,'ownership insert fault'); END`,
      )
      expect(
        (yield* Effect.exit(
          db.transaction((tx) => SessionHandoffRecoveryQueue.block({ db: tx }, frame), { behavior: "immediate" }),
        ))._tag,
      ).toBe("Failure")
      expect(yield* db.get(sql`SELECT revision,blocked FROM session_queue_state`)).toEqual({ revision: 0, blocked: 0 })
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_queue_block`)).toEqual([])
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toHaveLength(1)
    }),
  )
})

test("an ignored restored-marker CAS cannot clear any owned queue or release protection", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/queue.db`, (db) =>
    Effect.gen(function* () {
      const frame = yield* seed(db, tmp.path)
      yield* SessionHandoffRecoveryQueue.block({ db }, frame)
      yield* successful(db)
      yield* db.run(
        sql`CREATE TRIGGER ignore_restored BEFORE UPDATE OF state ON session_handoff_recovery_queue_block WHEN NEW.state='restored' BEGIN SELECT RAISE(IGNORE); END`,
      )
      const result = yield* Effect.exit(
        db.transaction(
          (tx) =>
            SessionHandoffRecoveryQueue.finish(
              { db: tx },
              [frame],
              () => Effect.void,
              () => Effect.succeed("live" as const),
            ),
          { behavior: "immediate" },
        ),
      )
      expect(result._tag).toBe("Failure")
      expect(yield* db.get(sql`SELECT blocked,revision FROM session_queue_state`)).toEqual({ blocked: 1, revision: 1 })
      expect(yield* db.get(sql`SELECT state FROM session_handoff_recovery_queue_block`)).toEqual({ state: "owned" })
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toHaveLength(1)
    }),
  )
})

test("an ignored ownership insert cannot commit a block without durable authority", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/queue.db`, (db) =>
    Effect.gen(function* () {
      const frame = yield* seed(db, tmp.path)
      yield* db.run(
        sql`CREATE TRIGGER ignore_authority BEFORE INSERT ON session_handoff_recovery_queue_block BEGIN SELECT RAISE(IGNORE); END`,
      )
      expect(
        (yield* Effect.exit(
          db.transaction((tx) => SessionHandoffRecoveryQueue.block({ db: tx }, frame), { behavior: "immediate" }),
        ))._tag,
      ).toBe("Failure")
      expect(yield* db.get(sql`SELECT revision,blocked FROM session_queue_state`)).toEqual({ revision: 0, blocked: 0 })
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_queue_block`)).toEqual([])
    }),
  )
})

test("restoration fault rolls back completion, receipt callback, history and holds together", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/queue.db`, (db) =>
    Effect.gen(function* () {
      const frame = yield* seed(db, tmp.path)
      yield* SessionHandoffRecoveryQueue.block({ db }, frame)
      yield* db.run(
        sql`CREATE TRIGGER fail_restore BEFORE UPDATE OF blocked ON session_queue_state WHEN NEW.blocked=0 BEGIN SELECT RAISE(ABORT,'test restoration fault'); END`,
      )
      const before = yield* db.all(sql`SELECT * FROM session_handoff_recovery_queue_block`)
      const result = yield* Effect.exit(
        db.transaction(
          (tx) =>
            Effect.gen(function* () {
              yield* successful(tx)
              yield* tx.run(sql`INSERT INTO session_handoff_recovery_history VALUES ('root','queue','user',0,'{}')`)
              return yield* SessionHandoffRecoveryQueue.finish(
                { db: tx },
                [frame],
                (connection) =>
                  connection.db
                    .run(sql`INSERT INTO session_handoff_receipt VALUES ('recover',1,'{"final":true}')`)
                    .pipe(Effect.asVoid, Effect.orDie),
                () => Effect.succeed("live" as const),
              )
            }),
          { behavior: "immediate" },
        ),
      )
      expect(result._tag).toBe("Failure")
      expect(yield* db.get(sql`SELECT state FROM runtime_execution`)).toEqual({ state: "active" })
      expect(yield* db.all(sql`SELECT * FROM session_handoff_receipt`)).toEqual([])
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_history`)).toEqual([])
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_queue_block`)).toEqual(before)
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toHaveLength(1)
    }),
  )
})

for (const order of ["enqueue_first", "finish_first"] as const) {
  test(`independent SQLite writers serialize queue admission and completion: ${order}`, async () => {
    await using tmp = await tmpdir()
    const filename = `${tmp.path}/queue.db`
    await run(filename, (db) =>
      Effect.gen(function* () {
        const frame = yield* seed(db, tmp.path)
        yield* SessionHandoffRecoveryQueue.block({ db }, frame)
        yield* successful(db)
        const enqueue = Effect.promise(() =>
          run(filename, (other) =>
            other.transaction(
              (tx) =>
                Effect.gen(function* () {
                  yield* tx.run(sql`INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,time_created)
          VALUES ('next','root','queue','pending',1,'{}','{}',3)`)
                  yield* tx.run(sql`UPDATE session_queue_state SET revision=revision+1 WHERE session_id='root'`)
                }),
              { behavior: "immediate" },
            ),
          ),
        )
        if (order === "enqueue_first") yield* enqueue
        const decision = yield* db.transaction(
          (tx) =>
            SessionHandoffRecoveryQueue.finish(
              { db: tx },
              [frame],
              () => Effect.void,
              () => Effect.succeed("live" as const),
            ),
          { behavior: "immediate" },
        )
        if (order === "finish_first") yield* enqueue
        expect(decision.state).toBe(order === "finish_first" ? "restored" : "held")
        expect(yield* db.get(sql`SELECT blocked FROM session_queue_state`)).toEqual({
          blocked: order === "finish_first" ? 0 : 1,
        })
        expect(yield* db.all(sql`SELECT id,state FROM session_queue`)).toEqual([{ id: "next", state: "pending" }])
        expect(yield* db.all(sql`SELECT id FROM message ORDER BY id`)).toEqual([{ id: "result" }, { id: "user" }])
        expect(yield* db.get(sql`SELECT fence,state FROM runtime_execution`)).toEqual({ fence: 4, state: "completed" })
        expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toHaveLength(
          order === "finish_first" ? 0 : 1,
        )
      }),
    )
  })
}
