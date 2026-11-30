import { expect, test } from "bun:test"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { DatabaseMigration } from "../src/database/migration"
import { layer } from "../src/database/sqlite.bun"
import { SessionHandoffStore } from "../src/session/handoff-store"
import { SessionHandoffControl } from "../src/session/handoff-control"
import { SessionHandoffRecovery } from "../src/session/handoff-recovery"
import { SessionHandoffRecoveryQueue } from "../src/session/handoff-recovery-queue"
import { tmpdir } from "./fixture/tmpdir"

const key = { sessionID: "root", queueID: "queue", userMessageID: "user" }
const selection = { providerID: "synthetic", modelID: "original", variant: "default" }
const live = () => Effect.succeed("live" as const)
const request = {
  recoveryRequestID: "recover",
  requestID: "effect-1",
  partID: "unknown",
  disposition: "no_remaining_effect" as const,
  evidenceCallIDs: ["inspection-call"],
  reason: "Exact effect inspected under the original action; no remaining effect, not process death or success.",
}

function fixture<A, E>(
  body: (db: SessionHandoffRecovery.Connection["db"], frame: SessionHandoffRecoveryQueue.Frame) => Effect.Effect<A, E>,
) {
  return (async () => {
    await using tmp = await tmpdir()
    return Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* EffectDrizzleSqlite.makeWithDefaults()
        yield* DatabaseMigration.apply(db)
        yield* db.run(
          sql`INSERT INTO project (id,worktree,time_created,time_updated,sandboxes) VALUES ('project',${tmp.path},1,1,'[]')`,
        )
        yield* db.run(sql`INSERT INTO session (id,project_id,slug,directory,title,version,agent,time_created,time_updated)
        VALUES ('root','project','root',${tmp.path},'prepare','1','build',1,1)`)
        yield* db.run(sql`INSERT INTO runtime_execution (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,time_created,time_updated)
        VALUES ('runtime','root',${tmp.path},'lineage','current',4,'active',1,1,1)`)
        yield* db.run(sql`INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
        VALUES ('root','reservation','active','queue','user','enroll')`)
        yield* db.run(sql`INSERT INTO session_handoff_recovery_hold VALUES ('root','reservation','root')`)
        yield* db.run(sql`INSERT INTO session_queue_state (session_id) VALUES ('root')`)
        yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
        ('user','root',1,1,'{"role":"user","agent":"build","model":{"providerID":"synthetic","modelID":"original"}}'),
        ('original','root',2,2,'{"role":"assistant","parentID":"user"}'),
        ('inspection','root',3,3,'{"role":"assistant","parentID":"user"}'),
        ('caller','root',4,4,'{"role":"assistant","parentID":"user"}')`)
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('unknown','original','root',2,2,'{"type":"tool","tool":"bash","callID":"lost-call","state":{"status":"error","input":{},"error":"No result is known. Do not replay.","metadata":{"interrupted":true,"crashInterrupted":true,"agentReconciliationRequestID":"recover"}}}'),
        ('evidence','inspection','root',3,3,'{"type":"tool","tool":"read","callID":"inspection-call","state":{"status":"completed","input":{},"output":"one launch; existing evidence"}}')`)
        yield* SessionHandoffStore.persistAction(
          { db },
          { ...key, directory: tmp.path, baselineSelection: selection, createdAt: 1 },
        )
        yield* SessionHandoffControl.initialize(
          { db },
          key,
          "reservation",
          tmp.path,
          {
            queueID: "queue",
            userMessageID: "user",
            ownerLineage: "lineage",
            ownerInstance: "current",
            fence: 4,
            revision: 0,
            contextDigest: "context",
          },
          selection,
        )
        const append = (id: string) =>
          SessionHandoffStore.appendAssistant({ db }, key, {
            kind: "ordinary",
            messageID: id,
            parentUserMessageID: "user",
            authorizationUserMessageID: "user",
            epochSequence: id === "original" ? 0 : 1,
            controlRequestID: id === "original" ? null : "recover",
            selection,
            selectionEvidence: id === "original" ? "persisted_message" : "normalized_dispatch",
            dispatch: "started_or_unknown",
          })
        yield* append("original")
        const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", live)
        yield* SessionHandoffStore.recordRequest(
          { db },
          {
            ...key,
            requestID: "recover",
            directory: tmp.path,
            kind: "recovery",
            payload: { agentReconciliation: "same-action/1", target: selection },
          },
          {
            kind: "recovery",
            state: "applied",
            recoveryFence: 4,
            children: [],
            agentReconciliation: {
              profile: "same-action/1",
              resources: snapshot.interruptedResources,
              dispositions: [],
            },
          },
        )
        yield* SessionHandoffStore.appendBoundary({ db }, key, {
          sequence: 1,
          requestID: "recover",
          kind: "recovery",
          priorSelection: selection,
          selection,
          afterAssistantMessageID: "original",
          appliedAt: 3,
        })
        yield* append("inspection")
        yield* append("caller")
        const frame = yield* SessionHandoffRecoveryQueue.frame({ db }, key, "recover", "root")
        yield* SessionHandoffRecoveryQueue.block({ db }, frame)
        return yield* body(db, frame)
      }).pipe(Effect.provide(layer({ filename: `${tmp.path}/disposition.db` })), Effect.scoped),
    )
  })()
}

test("a typed disposition is idempotent, effect-specific, and never rewrites historical uncertainty", () =>
  fixture((db, frame) =>
    Effect.gen(function* () {
    const before = yield* db.get(sql`SELECT data FROM part WHERE id='unknown'`)
    expect(frame.agentReconciliation).toBe(true)
      expect(yield* SessionHandoffRecoveryQueue.unresolved({ db }, frame)).toBe(true)
      const first = yield* SessionHandoffRecoveryQueue.recordDisposition({ db }, frame, "caller", request, live)
      expect(first.evidencePartIDs).toEqual(["evidence"])
      expect(yield* SessionHandoffRecoveryQueue.recordDisposition({ db }, frame, "caller", request, live)).toEqual(
        first,
      )
      expect(
        yield* SessionHandoffRecoveryQueue.recordDisposition(
          { db },
          frame,
          "caller",
          { ...request, disposition: "unresolved" },
          live,
        ).pipe(Effect.flip),
      ).toMatchObject({ code: "request_id_conflict" })
      expect(yield* SessionHandoffRecoveryQueue.unresolved({ db }, frame)).toBe(false)
      expect(yield* db.get(sql`SELECT data FROM part WHERE id='unknown'`)).toEqual(before)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", live)
      expect(snapshot.interruptedResources).toMatchObject([{ liveness: "unknown", effect: "uncertain" }])
      yield* SessionHandoffRecoveryQueue.recordDisposition(
        { db },
        frame,
        "caller",
        { ...request, requestID: "effect-unresolved", disposition: "unresolved" },
        live,
      )
      expect(yield* SessionHandoffRecoveryQueue.unresolved({ db }, frame)).toBe(true)
    }),
  ))

for (const guard of [
  "fence",
  "request",
  "part",
  "caller",
  "missing_evidence",
  "error_evidence",
  "pending_control",
  "queue_paused",
  "cooperative_pause",
  "cancelled",
  "live_resource",
] as const)
  test(`disposition refuses ${guard} without changing its receipt`, () =>
    fixture((db, frame) =>
      Effect.gen(function* () {
        const before = yield* SessionHandoffStore.receipt({ db }, "root", "recover")
        if (guard === "pending_control")
          yield* db.run(sql`UPDATE session_handoff_control SET pending_request_id='competing' WHERE session_id='root'`)
        if (guard === "queue_paused")
          yield* db.run(sql`UPDATE session_queue_state SET paused=1 WHERE session_id='root'`)
        if (guard === "cooperative_pause")
          yield* db.run(
            sql`INSERT INTO session_cooperative_pause (session_id,queue_id,user_message_id,request_id,revision,state) VALUES ('root','queue','user','pause',1,'accepted')`,
          )
        if (guard === "cancelled")
          yield* db.run(sql`UPDATE runtime_execution SET desired_active=0,state='cancelled' WHERE session_id='root'`)
        if (guard === "error_evidence")
          yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.status','error') WHERE id='evidence'`)
        if (guard === "live_resource")
          yield* db.run(
            sql`UPDATE part SET data=json_set(data,'$.state.metadata.processIdentity',json('{"host":"host","machineID":"machine","bootID":"boot","pidNamespace":"ns","pid":1,"startTime":"1"}')) WHERE id='unknown'`,
          )
        const result = yield* SessionHandoffRecoveryQueue.recordDisposition(
          { db },
          guard === "fence" ? { ...frame, fence: frame.fence - 1 } : frame,
          guard === "caller" ? "original" : "caller",
          {
            ...request,
            recoveryRequestID: guard === "request" ? "foreign" : request.recoveryRequestID,
            partID: guard === "part" ? "foreign" : request.partID,
            evidenceCallIDs: guard === "missing_evidence" ? ["foreign"] : request.evidenceCallIDs,
          },
          live,
          () => "live",
        ).pipe(Effect.result)
        expect(result._tag).toBe("Failure")
        expect(yield* SessionHandoffStore.receipt({ db }, "root", "recover")).toEqual(before)
      }),
    ))

test("a scoped disposition permits quiet settlement but arbitrary output cannot", () =>
  fixture((db, frame) =>
    Effect.gen(function* () {
      yield* SessionHandoffRecoveryQueue.recordDisposition({ db }, frame, "caller", request, live)
      yield* db.run(
        sql`UPDATE message SET data=json_set(data,'$.finish','stop','$.time.completed',4) WHERE id='caller'`,
      )
      yield* db.run(sql`UPDATE runtime_execution SET state='completed' WHERE session_id='root'`)
      expect(yield* SessionHandoffRecoveryQueue.finish({ db }, [frame], () => Effect.void, live)).toEqual({
        state: "restored",
      })
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toEqual([])
      expect(yield* db.get(sql`SELECT blocked FROM session_queue_state WHERE session_id='root'`)).toEqual({
        blocked: 0,
      })
    }),
  ))
