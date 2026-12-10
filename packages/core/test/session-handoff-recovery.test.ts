import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { sql } from "drizzle-orm"
import { EffectCache } from "drizzle-orm/cache/core/cache-effect"
import { EffectLogger } from "drizzle-orm/effect-core"
import { Effect, Schema } from "effect"
import { DatabaseMigration } from "../src/database/migration"
import { layer } from "../src/database/sqlite.bun"
import { SessionHandoffRecovery } from "../src/session/handoff-recovery"
import { SessionHandoffStore } from "../src/session/handoff-store"
import { SessionV1 } from "../src/v1/session"
import { tmpdir } from "./fixture/tmpdir"

test("selected sealed notice projection preserves the retained closure and unrelated resources", () => {
  const link: SessionHandoffRecovery.TaskLink = {
    parentSessionID: "root",
    parentAssistantMessageID: "assistant",
    parentCallID: "task-call",
    childSessionID: "child",
    childUserMessageID: "child-user",
    mode: "foreground",
  }
  const resource: SessionHandoffRecovery.InterruptedResource = {
    assistantMessageID: "child-assistant",
    partID: "interrupted-part",
    callID: "tool-call",
    tool: "bash",
    resourceKind: "process",
    resourceRef: null,
    liveness: "unknown",
    effect: "uncertain",
    evidence: null,
  }
  const child: SessionHandoffRecovery.TaskDescendant = {
    link,
    childSessionID: "child",
    parentSessionID: "root",
    proof: "verified",
    state: "terminal",
    selection: null,
    agent: "general",
    inputDigest: "input",
    ownerLineage: "lineage",
    ownerInstance: "instance",
    fence: 1,
    recoveryRevision: 0,
    ownerLiveness: "dead",
    resultAssistantMessageID: "result",
    resultState: "uncertain",
    interruptedResources: [resource],
  }
  const unknown: SessionHandoffRecovery.TaskDescendant = {
    ...child,
    link: { ...link, childSessionID: "unknown-child", childUserMessageID: "unknown-user" },
    childSessionID: "unknown-child",
    inputDigest: "unknown-input",
    interruptedResources: [{ ...resource, partID: "unknown-part" }],
  }
  const retained: SessionHandoffRecovery.Evidence = {
    sealed: true,
    descendants: [child, unknown],
    descendantDigest: "retained-digest",
    interruptedResources: [{ ...resource, partID: "root-part" }],
  }
  const observed = { ...retained, descendantDigest: "fresh-digest" }
  const projected = {
    ...observed,
    descendants: [
      { ...child, interruptedResources: [] },
      unknown,
    ],
  }
  const result = SessionHandoffRecovery.projectHistoricalNotice(retained, observed, projected)
  expect(result).toEqual({
    ...retained,
    descendants: [{ ...child, interruptedResources: [] }, unknown],
  })
  expect(retained.descendants).toEqual([child, unknown])
})

test("selected successor projection reconciles only a legacy ambiguous proof before removing its noticed resource", () => {
  const link: SessionHandoffRecovery.TaskLink = {
    parentSessionID: "root",
    parentAssistantMessageID: "assistant",
    parentCallID: "task-call",
    childSessionID: "child",
    childUserMessageID: "child-user",
    mode: "foreground",
  }
  const resource: SessionHandoffRecovery.InterruptedResource = {
    assistantMessageID: "child-assistant",
    partID: "noticed-part",
    callID: "tool-call",
    tool: "batch_read",
    resourceKind: "unknown",
    resourceRef: null,
    liveness: "unknown",
    effect: "uncertain",
    evidence: null,
  }
  const current: SessionHandoffRecovery.TaskDescendant = {
    link,
    childSessionID: "child",
    parentSessionID: "root",
    proof: "verified",
    state: "terminal",
    selection: null,
    agent: "general",
    inputDigest: "same-input",
    ownerLineage: "lineage",
    ownerInstance: "instance",
    fence: 1,
    recoveryRevision: 0,
    ownerLiveness: "dead",
    resultAssistantMessageID: "result",
    resultState: "uncertain",
    interruptedResources: [resource],
  }
  const retained: SessionHandoffRecovery.Evidence = {
    sealed: false,
    descendants: [{ ...current, proof: "ambiguous_lineage" }],
    descendantDigest: "old-action-digest",
    interruptedResources: [],
  }
  const observed: SessionHandoffRecovery.Evidence = {
    sealed: false,
    descendants: [current],
    descendantDigest: "successor-action-digest",
    interruptedResources: [],
  }
  const projected = {
    ...observed,
    descendants: [{ ...current, interruptedResources: [] }],
  }
  expect(SessionHandoffRecovery.projectHistoricalNotice(retained, observed, projected)).toEqual({
    ...retained,
    descendants: [{ ...current, interruptedResources: [] }],
  })
  expect(
    SessionHandoffRecovery.projectHistoricalNotice(retained, observed, observed),
  ).toEqual(retained)
})

function run<A, E>(
  filename: string,
  body: (db: Effect.Success<ReturnType<typeof EffectDrizzleSqlite.makeWithDefaults>>) => Effect.Effect<A, E>,
  logger?: Parameters<typeof EffectLogger.fromDrizzle>[0],
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* logger
        ? EffectDrizzleSqlite.make().pipe(
            Effect.provide(EffectCache.Default),
            Effect.provide(EffectLogger.layerFromDrizzle(logger)),
          )
        : EffectDrizzleSqlite.makeWithDefaults()
      yield* DatabaseMigration.apply(db)
      return yield* body(db)
    }).pipe(Effect.provide(layer({ filename })), Effect.scoped),
  )
}

test("hold and admission checks use indexed Task lookups without loading historical transcripts on misses", async () => {
  await using tmp = await tmpdir()
  const queries = new Map<string, unknown[]>()
  await run(
    `${tmp.path}/membership.db`,
    (db) =>
      Effect.gen(function* () {
        yield* seedLinked(db, tmp.path)
        yield* db.run(sql`INSERT INTO session (id,project_id,slug,directory,title,version,time_created,time_updated)
          VALUES ('unrelated','project','unrelated',${tmp.path},'unrelated','1',1,1)`)
        yield* db.run(sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
          INSERT INTO message (id,session_id,time_created,time_updated,data)
          SELECT 'history-' || i, CASE WHEN i <= 2000 THEN 'root' ELSE 'unrelated' END, i, i,
            json_object('role','assistant','parentID','user','summary',hex(zeroblob(512))) FROM n`)
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
          SELECT id,id,session_id,time_created,time_updated,json_object('type','tool','tool','bash',
            'state',json_object('status','completed','output',char(27) || '[32m' || hex(zeroblob(2048)),
            'metadata',json_object('exit',0)))
          FROM message WHERE id LIKE 'history-%'`)
        yield* db.run(sql`DELETE FROM session_handoff_recovery_hold WHERE session_id = 'child'`)
        yield* db.run(
          sql`INSERT INTO session_handoff_root VALUES ('root','later','terminal','later-queue','later-user',NULL,'later-enrollment')`,
        )
        queries.clear()
        for (let i = 0; i < 12; i++) {
          expect(yield* SessionHandoffRecovery.held({ db }, "unrelated")).toBe(false)
          expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
          expect(
            yield* db.transaction((tx) => SessionHandoffRecovery.mayMatchAdmission({ db: tx }, ["unrelated"]), {
              behavior: "immediate",
            }),
          ).toBe(false)
        }
        const plans: string[] = []
        const recursivePlans: string[] = []
        for (const [query, params] of [...queries]) {
          const recursive = /\bWITH RECURSIVE\b/.test(query)
          if (!recursive && !/\bFROM part\b/.test(query)) continue
          const statement = sql.join(
            query
              .split("?")
              .flatMap((chunk, i) => (i === 0 ? [sql.raw(chunk)] : [sql`${params[i - 1]}`, sql.raw(chunk)])),
          )
          if (/^\s*SELECT data FROM part\b/.test(query)) {
            expect(yield* db.get(sql`SELECT count(*) AS count FROM (${statement})`)).toEqual({ count: 1 })
          }
          if (!recursive && /\bmessage_id\b/.test(query)) {
            expect(
              yield* db.get(sql`SELECT count(*) AS count FROM (${statement}) WHERE message_id LIKE 'history-%'`),
            ).toEqual({ count: 0 })
          }
          const target = recursive ? recursivePlans : plans
          target.push(
            ...(yield* db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${statement}`)).map((row) => row.detail),
          )
        }
        expect(plans.some((detail) => /SEARCH .*part_session_idx/.test(detail))).toBe(true)
        expect(plans.some((detail) => /\bSCAN (?:part|p)\b/.test(detail))).toBe(false)
        expect(
          recursivePlans.some((detail) => /SEARCH p USING INDEX part_session_idx \(session_id=\?\)/.test(detail)),
        ).toBe(true)
        expect(recursivePlans.some((detail) => /\bSCAN (?:part|p)\b/.test(detail))).toBe(false)
        expect([...queries.keys()].some((query) => /FROM message WHERE session_id IN/.test(query))).toBe(false)
      }),
    { logQuery: (query, params) => queries.set(query, params) },
  )
})

test("startup holds the enrolled root and ambiguous projected, runtime and metadata descendants without changing owners", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* db.run(
        sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('project', ${tmp.path}, 1, 1, '[]')`,
      )
      for (const id of ["root", "projected", "runtime", "metadata", "unrelated"]) {
        yield* db.run(
          sql`INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (${id}, 'project', ${id === "projected" ? "root" : null}, ${id}, ${tmp.path}, 'test', '1', 1, 1)`,
        )
        yield* db.run(
          sql`INSERT INTO runtime_execution (id, session_id, directory, owner_lineage, owner_instance, fence, state, desired_active, parent_session_id, time_created, time_updated) VALUES (${id}, ${id}, ${tmp.path}, 'lineage', 'prior', 3, 'active', 1, ${id === "runtime" ? "root" : null}, 1, 1)`,
        )
      }
      yield* db.run(
        sql`INSERT INTO session_handoff_root (session_id, reservation, state, queue_id, user_message_id, enrolled_request_id) VALUES ('root', 'reservation', 'active', 'queue', 'user', 'enrollment')`,
      )
      yield* db.run(
        sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('assistant', 'root', 1, 1, '{"role":"assistant"}')`,
      )
      yield* db.run(
        sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('task', 'assistant', 'root', 1, 1, '{"type":"tool","tool":"task","callID":"call","state":{"status":"running","metadata":{"sessionId":"metadata"}}}')`,
      )
      const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
      yield* SessionHandoffRecovery.installStartupHolds({ db }, "current")
      for (const id of ["root", "projected", "runtime", "metadata"])
        expect(yield* SessionHandoffRecovery.held({ db }, id)).toBe(true)
      expect(yield* SessionHandoffRecovery.held({ db }, "unrelated")).toBe(false)
      expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
      const view = yield* SessionHandoffRecovery.inspect({ db }, "root", () => Effect.succeed("unknown" as const))
      expect(view.descendants.map((child) => child.childSessionID).sort()).toEqual(["metadata", "projected", "runtime"])
      expect(view.descendants.every((child) => child.proof !== "verified")).toBe(true)
      yield* db.run(
        sql`UPDATE session SET permission = '[{"permission":"bash","pattern":"*","action":"deny"}]' WHERE id = 'projected'`,
      )
      expect(
        (yield* SessionHandoffRecovery.inspect({ db }, "root", () => Effect.succeed("unknown" as const)))
          .descendantDigest,
      ).not.toBe(view.descendantDigest)
    }),
  )
})

const seedLinked = Effect.fnUntraced(function* (
  db: SessionHandoffRecovery.Connection["db"],
  directory: string,
  variant = "max",
) {
  const model = { providerID: "synthetic", modelID: "reviewer", variant }
  const task = {
    parentSessionId: "root",
    parentMessageID: "assistant",
    parentCallID: "call",
    messageID: "child-user",
    model,
    variant,
  }
  yield* db.run(
    sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('project', ${directory}, 1, 1, '[]')`,
  )
  for (const id of ["root", "child"]) {
    yield* db.run(
      sql`INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, agent, metadata, permission, time_created, time_updated) VALUES (${id}, 'project', ${id === "child" ? "root" : null}, ${id}, ${directory}, 'test', '1', 'reviewer', ${JSON.stringify(id === "child" ? { task } : {})}, '[]', 1, 1)`,
    )
    yield* db.run(
      sql`INSERT INTO runtime_execution (id, session_id, directory, owner_lineage, owner_instance, fence, state, desired_active, parent_session_id, parent_message_id, parent_call_id, parent_mode, time_created, time_updated) VALUES (${id}, ${id}, ${directory}, 'lineage', ${`${id}-prior`}, 3, 'active', 1, ${id === "child" ? "root" : null}, ${id === "child" ? "assistant" : null}, ${id === "child" ? "call" : null}, ${id === "child" ? "foreground" : null}, 1, 1)`,
    )
  }
  yield* db.run(
    sql`INSERT INTO session_handoff_root (session_id, reservation, state, queue_id, user_message_id, enrolled_request_id) VALUES ('root', 'reservation', 'active', 'queue', 'user', 'enrollment')`,
  )
  yield* db.run(
    sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('assistant', 'root', 1, 1, '{"role":"assistant","parentID":"user"}')`,
  )
  yield* db.run(
    sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('task', 'assistant', 'root', 1, 1, ${JSON.stringify({ type: "tool", tool: "task", callID: "call", state: { status: "running", input: { prompt: "review", subagent_type: "reviewer" }, metadata: { ...task, sessionId: "child" }, time: { start: 1 } } })})`,
  )
  yield* db.run(
    sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('child-user', 'child', 2, 2, ${JSON.stringify({ role: "user", agent: "reviewer", model, variant, time: { created: 2 } })})`,
  )
  yield* db.run(
    sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('child-text', 'child-user', 'child', 2, 2, '{"type":"text","text":"review"}')`,
  )
  const key = { sessionID: "root", queueID: "queue", userMessageID: "user" }
  yield* SessionHandoffStore.persistAction(
    { db },
    {
      ...key,
      directory,
      baselineSelection: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
      createdAt: 1,
    },
  )
  yield* SessionHandoffStore.appendAssistant({ db }, key, {
    kind: "ordinary",
    messageID: "assistant",
    parentUserMessageID: "user",
    authorizationUserMessageID: "user",
    epochSequence: 0,
    controlRequestID: null,
    selection: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
    selectionEvidence: "persisted_message",
    dispatch: "unknown",
  })
  yield* SessionHandoffRecovery.installStartupHolds({ db }, "current")
})

const seedReused = Effect.fnUntraced(function* (db: SessionHandoffRecovery.Connection["db"], directory: string) {
  yield* seedLinked(db, directory, "")
  yield* db.run(
    sql`UPDATE part SET data=json_set(data,'$.state.status','error','$.state.error','initial SchemaError') WHERE id='task'`,
  )
  yield* db.run(sql`INSERT INTO message VALUES ('child-result-0','child',3,3,
    '{"role":"assistant","parentID":"child-user","error":{"name":"SchemaError"},"time":{"completed":3}}')`)
  for (let i = 1; i < 10; i++) {
    const metadata = {
      parentSessionId: "root",
      parentMessageID: `assistant-${i}`,
      parentCallID: `call-${i}`,
      messageID: `child-user-${i}`,
      model: { providerID: "synthetic", modelID: "reviewer", variant: "" },
      variant: "",
      sessionId: "child",
    }
    yield* db.run(sql`INSERT INTO message VALUES
      (${`assistant-${i}`},'root',${i * 3 + 1},${i * 3 + 1},'{"role":"assistant","parentID":"user"}'),
      (${`child-user-${i}`},'child',${i * 3 + 2},${i * 3 + 2},${JSON.stringify({ role: "user", agent: "reviewer", model: metadata.model })}),
      (${`child-result-${i}`},'child',${i * 3 + 3},${i * 3 + 3},${JSON.stringify({ role: "assistant", parentID: metadata.messageID, finish: "stop", time: { completed: i * 3 + 3 } })})`)
    yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
      (${`task-${i}`},${metadata.parentMessageID},'root',${i * 3 + 1},${i * 3 + 1},${JSON.stringify({ type: "tool", tool: "task", callID: metadata.parentCallID, state: { status: "completed", input: { prompt: `review ${i}`, subagent_type: "reviewer", task_id: "child" }, metadata, output: `returned ${i}` } })}),
      (${`child-text-${i}`},${metadata.messageID},'child',${i * 3 + 2},${i * 3 + 2},${JSON.stringify({ type: "text", text: `review ${i}` })})`)
    yield* SessionHandoffStore.appendAssistant(
      { db },
      { sessionID: "root", queueID: "queue", userMessageID: "user" },
      {
        kind: "ordinary",
        messageID: metadata.parentMessageID,
        parentUserMessageID: "user",
        authorizationUserMessageID: "user",
        epochSequence: 0,
        controlRequestID: null,
        selection: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
        selectionEvidence: "persisted_message",
        dispatch: "unknown",
      },
    )
  }
  yield* db.run(
    sql`UPDATE runtime_execution SET state='recovery_needed',parent_message_id='assistant-9',parent_call_id='call-9' WHERE session_id='child'`,
  )
})

for (const [name, mutation, proof] of [
  [
    "missing current membership",
    sql`DELETE FROM session_handoff_assistant WHERE message_id='assistant-9'`,
    "ambiguous_lineage",
  ],
  [
    "missing earlier membership",
    sql`DELETE FROM session_handoff_assistant WHERE message_id='assistant-1'`,
    "ambiguous_lineage",
  ],
  [
    "conflicting authorization",
    sql`UPDATE session_handoff_assistant SET data=json_set(data,'$.authorizationUserMessageID','other-user') WHERE message_id='assistant-9'`,
    "ambiguous_lineage",
  ],
  [
    "outside runtime tuple",
    sql`UPDATE runtime_execution SET parent_call_id='outside-call' WHERE session_id='child'`,
    "ambiguous_lineage",
  ],
] as const)
  test(`exact action reused-child proof rejects ${name}`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/action-proof.db`, (db) =>
      Effect.gen(function* () {
        yield* seedReused(db, tmp.path)
        const dead = () => Effect.succeed("dead" as const)
        const key = { queueID: "queue", userMessageID: "user" }
        const original = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, key)
        // Disposable corruption fixture: production evidence remains immutable.
        yield* db.run(sql`DROP TRIGGER session_handoff_assistant_retain_delete`)
        yield* db.run(sql`DROP TRIGGER session_handoff_assistant_retain_update`)
        yield* db.run(mutation)
        const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, key)
        expect(snapshot.descendants[0]?.proof).toBe(proof)
        expect(snapshot.descendantDigest).not.toBe(original.descendantDigest)
        const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
        expect(
          yield* SessionHandoffRecovery.claim(
            { db },
            {
              sessionID: "root",
              expectedDescendantDigest: snapshot.descendantDigest,
              children: [],
              owner: { lineage: "lineage", instance: "current" },
            },
            dead,
            () => Effect.die("unproven membership cannot claim"),
          ).pipe(Effect.flip),
        ).toMatchObject({ code: "ambiguous_lineage" })
        expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
      }),
    )
  })

test("exact action proof corroborates a stale returned runtime tuple without timestamp authority", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/stale-returned.db`, (db) =>
    Effect.gen(function* () {
      yield* seedReused(db, tmp.path)
      yield* db.run(
        sql`UPDATE runtime_execution SET parent_message_id='assistant',parent_call_id='call' WHERE session_id='child'`,
      )
      yield* db.run(sql`UPDATE message SET time_created=100000 WHERE id IN ('child-user','assistant')`)
      const dead = () => Effect.succeed("dead" as const)
      const before = yield* db.get(sql`SELECT * FROM runtime_execution WHERE session_id='child'`)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: "queue",
        userMessageID: "user",
      })
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        state: "terminal",
        link: { parentCallID: "call-9", childUserMessageID: "child-user-9" },
        resultAssistantMessageID: "child-result-9",
        resultState: "completed",
      })
      const claim = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
        },
        dead,
        () => Effect.void,
      )
      expect(claim.records.map((record) => record.sessionID)).toEqual(["root"])
      expect(yield* db.get(sql`SELECT * FROM runtime_execution WHERE session_id='child'`)).toEqual(before)
    }),
  )
})

for (const [name, mutation] of [
  ["missing latest result", sql`DELETE FROM message WHERE id='child-result-9'`],
  ["pending earlier invocation", sql`UPDATE part SET data=json_set(data,'$.state.status','running') WHERE id='task'`],
  [
    "recovery-normalized earlier error",
    sql`UPDATE part SET data=json_set(data,'$.state.metadata.handoffRecovery',json('true')) WHERE id='task'`,
  ],
] as const)
  test(`stale runtime corroboration rejects ${name}`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/stale-ambiguous.db`, (db) =>
      Effect.gen(function* () {
        yield* seedReused(db, tmp.path)
        yield* db.run(
          sql`UPDATE runtime_execution SET parent_message_id='assistant',parent_call_id='call' WHERE session_id='child'`,
        )
        yield* db.run(mutation)
        const snapshot = yield* SessionHandoffRecovery.inspect(
          { db },
          "root",
          () => Effect.succeed("dead" as const),
          undefined,
          { queueID: "queue", userMessageID: "user" },
        )
        expect(snapshot.descendants[0]?.proof).toBe("ambiguous_lineage")
      }),
    )
  })

for (const mode of [
  "historical",
  "historical-pending",
  "missing",
  "conflict",
  "foreign-latest",
  "unknown-effect",
] as const)
  test(`cross-action child invocation membership: ${mode}`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/cross-action.db`, (db) =>
      Effect.gen(function* () {
        yield* seedReused(db, tmp.path)
        yield* db.run(sql`INSERT INTO message VALUES
          ('older-user','root',0,0,'{"role":"user","agent":"reviewer"}'),
          ('user','root',100,100,'{"role":"user","agent":"reviewer"}')`)
        // Reclassify the seeded origin as an originally unenrolled invocation.
        yield* db.run(sql`DROP TRIGGER session_handoff_assistant_retain_delete`)
        yield* db.run(
          sql`INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,message_id,time_created) VALUES ('older-queue','root','queue','delivered',0,'{"kind":"prompt"}','{}','older-user',0)`,
        )
        if (mode === "historical" || mode === "historical-pending") {
          yield* db.run(sql`UPDATE message SET data=json_set(data,'$.parentID','older-user')
            WHERE session_id='root' AND (id='assistant' OR id LIKE 'assistant-%')`)
          yield* db.run(sql`DELETE FROM session_handoff_assistant WHERE session_id='root'
            AND (message_id='assistant' OR message_id LIKE 'assistant-%')`)
          yield* db.run(sql`UPDATE message SET data=json_set(data,'$.agent','alternate') WHERE id='child-user-1'`)
          yield* db.run(
            sql`UPDATE part SET data=json_set(data,'$.state.input.subagent_type','alternate') WHERE id='task-1'`,
          )
          yield* db.run(
            sql`UPDATE runtime_execution SET parent_message_id='assistant-9',parent_call_id='call-9' WHERE session_id='child'`,
          )
          if (mode === "historical-pending") {
            yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.status','running') WHERE id='task-9'`)
            yield* db.run(sql`DELETE FROM message WHERE id='child-result-9'`)
            yield* db.run(sql`UPDATE runtime_execution SET state='recovery_needed' WHERE session_id='child'`)
          }
        } else {
          const assistant = mode === "foreign-latest" ? "assistant-9" : "assistant"
          yield* db.run(sql`UPDATE message SET data=json_set(data,'$.parentID','older-user') WHERE id=${assistant}`)
          if (mode !== "conflict")
            yield* db.run(sql`DELETE FROM session_handoff_assistant WHERE message_id=${assistant}`)
        }
        if (mode === "missing") yield* db.run(sql`DELETE FROM session_queue WHERE id='older-queue'`)
        if (mode === "unknown-effect")
          yield* db.run(
            sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES ('older-effect','child-result-0','child',0,0,'{"type":"tool","tool":"bash","callID":"older-effect","state":{"status":"error","error":"unknown","metadata":{"interrupted":true}}}')`,
          )
        const dead = () => Effect.succeed("dead" as const)
        const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
          queueID: "queue",
          userMessageID: "user",
        })
        const valid = mode === "historical" || mode === "unknown-effect"
        expect(snapshot.descendants[0]?.proof).toBe(valid ? "verified" : "ambiguous_lineage")
        if (mode === "historical") expect(snapshot.descendants[0]?.state).toBe("terminal")
        if (valid)
          expect(snapshot.descendants[0]?.link).toMatchObject({
            parentCallID: "call-9",
            childUserMessageID: "child-user-9",
          })
        if (mode === "unknown-effect")
          expect(snapshot.descendants[0]?.interruptedResources).toMatchObject([
            { partID: "older-effect", liveness: "unknown", effect: "uncertain" },
          ])
        const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
        const pendingTask =
          mode === "historical-pending" ? yield* db.get(sql`SELECT data FROM part WHERE id='task-9'`) : undefined
        const claimed = yield* SessionHandoffRecovery.claim(
          { db },
          {
            sessionID: "root",
            expectedDescendantDigest: snapshot.descendantDigest,
            children: [],
            owner: { lineage: "lineage", instance: "current" },
          },
          dead,
          () => Effect.void,
        ).pipe(Effect.result)
        if (mode === "historical") {
          expect(claimed._tag).toBe("Success")
          yield* db.run(
            sql`UPDATE part SET data=json_set(data,'$.state.error','changed historical error') WHERE id='task'`,
          )
          expect(
            (yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
              queueID: "queue",
              userMessageID: "user",
            })).descendantDigest,
          ).not.toBe(snapshot.descendantDigest)
          return
        }
        expect(claimed).toMatchObject({
          _tag: "Failure",
          failure: { code: mode === "unknown-effect" ? "unresolved_resource" : "ambiguous_lineage" },
        })
        expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
        if (mode === "historical-pending")
          expect(yield* db.get(sql`SELECT data FROM part WHERE id='task-9'`)).toEqual(pendingTask)
      }),
    )
  })

for (const mode of [
  "compaction",
  "notification",
  "foreign-compaction-queue",
  "foreign-compaction-user",
  "changed-compaction",
  "foreign-notification",
] as const)
  test(`retained invocation requires exact synthetic-input provenance: ${mode}`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/synthetic-parent.db`, (db) =>
      Effect.gen(function* () {
        yield* seedReused(db, tmp.path)
        const input = JSON.stringify({ role: "user", agent: "reviewer", time: { created: 40 } })
        yield* db.run(sql`INSERT INTO message VALUES ('synthetic-parent','root',40,40,${input})`)
        yield* db.run(
          sql`UPDATE message SET data=json_set(data,'$.parentID','synthetic-parent') WHERE id='assistant-9'`,
        )
        // Seed the retained shape of an assistant originally parented to this synthetic input.
        yield* db.run(sql`DROP TRIGGER session_handoff_assistant_retain_update`)
        yield* db.run(
          sql`UPDATE session_handoff_assistant SET data=json_set(data,'$.parentUserMessageID','synthetic-parent') WHERE message_id='assistant-9'`,
        )
        if (mode.endsWith("notification")) {
          yield* db.run(
            sql`INSERT INTO session_handoff_notification (message_id,session_id,reservation,classification,user_message_id,data) VALUES ('synthetic-parent','root',${mode === "foreign-notification" ? "other-reservation" : "reservation"},'in_action','user','{}')`,
          )
        } else {
          yield* db.run(
            sql`INSERT INTO session_handoff_compaction (message_id,session_id,reservation,queue_id,user_message_id,parent_user_message_id,kind,epoch_sequence,data) VALUES ('synthetic-parent','root','reservation',${mode === "foreign-compaction-queue" ? "other-queue" : "queue"},${mode === "foreign-compaction-user" ? "other-user" : "user"},'user','continuation',0,${JSON.stringify({ messageData: input })})`,
          )
          if (mode === "changed-compaction")
            yield* db.run(sql`UPDATE message SET data=json_set(data,'$.agent','changed') WHERE id='synthetic-parent'`)
        }
        const snapshot = yield* SessionHandoffRecovery.inspect(
          { db },
          "root",
          () => Effect.succeed("dead" as const),
          undefined,
          { queueID: "queue", userMessageID: "user" },
        )
        expect(snapshot.descendants[0]?.proof).toBe(
          mode === "compaction" || mode === "notification" ? "verified" : "ambiguous_lineage",
        )
      }),
    )
  })

test("ten returned Task invocations select the current child result without claiming or rewriting earlier calls", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/reused.db`, (db) =>
    Effect.gen(function* () {
      yield* seedReused(db, tmp.path)
      const dead = () => Effect.succeed("dead" as const)
      const before = yield* db.all(sql`SELECT * FROM part WHERE session_id='root' ORDER BY id`)
      const runtime = yield* db.get(sql`SELECT * FROM runtime_execution WHERE session_id='child'`)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(snapshot.descendants).toHaveLength(1)
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        state: "terminal",
        link: {
          parentSessionID: "root",
          parentAssistantMessageID: "assistant-9",
          parentCallID: "call-9",
          childSessionID: "child",
          childUserMessageID: "child-user-9",
          mode: "foreground",
        },
        selection: { providerID: "synthetic", modelID: "reviewer", variant: "default" },
        resultAssistantMessageID: "child-result-9",
        resultState: "completed",
        interruptedResources: [],
      })
      const claimed = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
        },
        dead,
        () => Effect.void,
      )
      expect(claimed.records.map((record) => record.sessionID)).toEqual(["root"])
      expect(claimed.children).toEqual([])
      expect(yield* db.all(sql`SELECT * FROM part WHERE session_id='root' ORDER BY id`)).toEqual(before)
      expect(yield* db.get(sql`SELECT * FROM runtime_execution WHERE session_id='child'`)).toEqual(runtime)
      yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.error','changed initial error') WHERE id='task'`)
      expect((yield* SessionHandoffRecovery.inspect({ db }, "root", dead)).descendantDigest).not.toBe(
        snapshot.descendantDigest,
      )
    }),
  )
})

for (const [name, mutation, proof] of [
  [
    "current tuple",
    sql`UPDATE runtime_execution SET parent_call_id='wrong' WHERE session_id='child'`,
    "ambiguous_lineage",
  ],
  [
    "earlier frozen caller",
    sql`UPDATE part SET data=json_set(data,'$.state.metadata.parentCallID','wrong') WHERE id='task-1'`,
    "ambiguous_lineage",
  ],
  [
    "earlier prompt",
    sql`UPDATE part SET data=json_set(data,'$.state.input.prompt','changed') WHERE id='task-1'`,
    "ambiguous_input",
  ],
  [
    "current model",
    sql`UPDATE part SET data=json_set(data,'$.state.metadata.model.modelID','wrong') WHERE id='task-9'`,
    "ambiguous_input",
  ],
  [
    "current variant",
    sql`UPDATE part SET data=json_set(data,'$.state.metadata.variant','high') WHERE id='task-9'`,
    "ambiguous_input",
  ],
  [
    "wrong task_id",
    sql`UPDATE part SET data=json_set(data,'$.state.input.task_id','another-child') WHERE id='task-9'`,
    "ambiguous_input",
  ],
  [
    "embedded model variant",
    sql`UPDATE part SET data=json_set(data,'$.state.metadata.model.variant','high') WHERE id='task-9'`,
    "ambiguous_input",
  ],
  [
    "origin identity",
    sql`UPDATE session SET metadata=json_set(metadata,'$.task.parentCallID','wrong') WHERE id='child'`,
    "ambiguous_input",
  ],
  [
    "reused input",
    sql`UPDATE part SET data=json_set(data,'$.state.metadata.messageID','child-user-8') WHERE id='task-9'`,
    "ambiguous_lineage",
  ],
  [
    "unreturned earlier call",
    sql`UPDATE part SET data=json_set(data,'$.state.status','running') WHERE id='task-1'`,
    "ambiguous_lineage",
  ],
  [
    "duplicate call",
    sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) SELECT 'duplicate',message_id,session_id,time_created,time_updated,data FROM part WHERE id='task-9'`,
    "ambiguous_lineage",
  ],
  ["unlinked user", sql`INSERT INTO message VALUES ('unlinked','child',40,40,'{"role":"user"}')`, "ambiguous_lineage"],
  ["returned call without result", sql`DELETE FROM message WHERE id='child-result-9'`, "ambiguous_input"],
  [
    "queued child work",
    sql`INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,time_created) VALUES ('queued','child','queue','pending',1,'{}','{}',40)`,
    "ambiguous_input",
  ],
] as const) {
  test(`reused child rejects ${name} without a partial claim`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/conflict.db`, (db) =>
      Effect.gen(function* () {
        yield* seedReused(db, tmp.path)
        const dead = () => Effect.succeed("dead" as const)
        const original = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
        yield* db.run(mutation)
        const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
        expect(snapshot.descendantDigest).not.toBe(original.descendantDigest)
        expect(snapshot.descendants[0]?.proof).toBe(proof)
        const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
        expect(
          yield* SessionHandoffRecovery.claim(
            { db },
            {
              sessionID: "root",
              expectedDescendantDigest: snapshot.descendantDigest,
              children: [],
              owner: { lineage: "lineage", instance: "current" },
            },
            dead,
            () => Effect.die("invalid invocation must not transition the root"),
          ).pipe(Effect.flip),
        ).toMatchObject({ code: proof })
        expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
      }),
    )
  })
}

test("a returned child error is terminal evidence, not a reason to replay its invocation", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/returned-error.db`, (db) =>
    Effect.gen(function* () {
      yield* seedReused(db, tmp.path)
      yield* db.run(
        sql`UPDATE message SET data=json_set(data,'$.error',json('{"name":"SyntheticError"}')) WHERE id='child-result-9'`,
      )
      yield* db.run(
        sql`UPDATE part SET data=json_set(data,'$.state.status','error','$.state.error','latest child error') WHERE id='task-9'`,
      )
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        state: "terminal",
        resultState: "error",
        resultAssistantMessageID: "child-result-9",
      })
      const before = yield* db.all(sql`SELECT * FROM part WHERE session_id='root' ORDER BY id`)
      const claim = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
        },
        dead,
        () => Effect.void,
      )
      expect(claim.records.map((record) => record.sessionID)).toEqual(["root"])
      expect(yield* db.all(sql`SELECT * FROM part WHERE session_id='root' ORDER BY id`)).toEqual(before)
    }),
  )
})

test("a genuinely pending latest reused invocation is claimed once and retains all returned calls", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/pending.db`, (db) =>
    Effect.gen(function* () {
      yield* seedReused(db, tmp.path)
      yield* db.run(sql`DELETE FROM message WHERE id='child-result-9'`)
      yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.status','running') WHERE id='task-9'`)
      const before = yield* db.all(sql`SELECT * FROM part WHERE session_id='root' AND id!='task-9' ORDER BY id`)
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        state: "held",
        resultState: "none",
        link: { childUserMessageID: "child-user-9" },
      })
      const claimed = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: snapshot.descendants.map(expectation),
          owner: { lineage: "lineage", instance: "current" },
        },
        dead,
        () => Effect.void,
      )
      expect(claimed.records.map((record) => record.sessionID)).toEqual(["root", "child"])
      expect(claimed.children).toHaveLength(1)
      expect(claimed.children[0]).toMatchObject({
        link: { parentCallID: "call-9", childUserMessageID: "child-user-9" },
        priorFence: 3,
        recoveryFence: 4,
      })
      expect(yield* db.all(sql`SELECT * FROM part WHERE session_id='root' AND id!='task-9' ORDER BY id`)).toEqual(
        before,
      )
      expect(
        yield* db.get(sql`SELECT json_extract(data,'$.state.status') AS status FROM part WHERE id='task-9'`),
      ).toEqual({ status: "error" })
    }),
  )
})

test("external closed-unit claims cannot resolve current or historical unknown shell effects", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/unknown-unit.db`, (db) =>
    Effect.gen(function* () {
      yield* seedReused(db, tmp.path)
      yield* db.run(
        sql`INSERT INTO message VALUES ('prior-assistant','root',0,0,'{"role":"assistant","parentID":"prior-user"}')`,
      )
      for (const [id, assistant, status, unit] of [
        ["older-shell", "prior-assistant", "error", "synthetic-older.scope"],
        ["current-shell", "assistant-9", "running", "synthetic-current.scope"],
      ]) {
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        (${id},${assistant},'root',1,1,${JSON.stringify({ type: "tool", tool: "bash", callID: id, state: { status, input: { command: `systemd-run --user --scope --unit=${unit} -- true` }, error: "outcome unknown", metadata: { interrupted: true, outputPath: "synthetic-output", unit, inactive: true, closed: true, result: 0, journalRecords: 3, commandDigest: "caller-asserted-hash" } } })})`)
      }
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, () => "dead")
      expect(
        snapshot.interruptedResources.map((resource) => [resource.partID, resource.liveness, resource.effect]),
      ).toEqual([
        ["current-shell", "unknown", "uncertain"],
        ["older-shell", "unknown", "uncertain"],
      ])
      const before = yield* db.all(sql`SELECT * FROM part WHERE id IN ('older-shell','current-shell') ORDER BY id`)
      expect(
        yield* SessionHandoffRecovery.claim(
          { db },
          {
            sessionID: "root",
            expectedDescendantDigest: snapshot.descendantDigest,
            children: [],
            owner: { lineage: "lineage", instance: "current" },
          },
          dead,
          () => Effect.die("unverified units cannot authorize recovery"),
          () => "dead",
        ).pipe(Effect.flip),
      ).toMatchObject({ code: "unresolved_resource" })
      expect(yield* db.all(sql`SELECT * FROM part WHERE id IN ('older-shell','current-shell') ORDER BY id`)).toEqual(
        before,
      )
    }),
  )
})

for (const status of ["pending", "running", "error"] as const)
  for (const command of [
    "while test -e synthetic-gate; do sleep 1; done",
    "until test ! -e synthetic-gate; do sleep 0.2; done",
  ])
    test(`explicit same-action investigation claims ${status} without command grammar or journal proof: ${command}`, async () => {
      await using tmp = await tmpdir()
      await run(`${tmp.path}/agent-reconciliation.db`, (db) =>
        Effect.gen(function* () {
          yield* seedReused(db, tmp.path)
          yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
            ('unknown-shell','assistant-9','root',30,30,${JSON.stringify({
              type: "tool",
              tool: "bash",
              callID: "unknown-shell",
              state: {
                status,
                input: status === "pending" ? undefined : { command },
                raw: '{"command":"fragment',
                error: status === "error" ? "interrupted" : undefined,
                metadata: { interrupted: status === "error", output: "partial output, not a result" },
                time: { start: 30 },
              },
            })})`)
          const before = yield* db.all(sql`SELECT * FROM part WHERE id!='unknown-shell' ORDER BY id`)
          const dead = () => Effect.succeed("dead" as const)
          const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
          const input = {
            sessionID: "root",
            expectedDescendantDigest: snapshot.descendantDigest,
            children: [],
            owner: { lineage: "lineage", instance: "current" },
            requestID: "investigate",
            recoveryRevision: 0,
          }
          expect(
            yield* SessionHandoffRecovery.claim({ db }, input, dead, () => Effect.void).pipe(Effect.flip),
          ).toMatchObject({ code: "unresolved_resource" })
          const claimed = yield* SessionHandoffRecovery.claim(
            { db },
            { ...input, agentReconciliation: true },
            dead,
            () => Effect.void,
          )
          expect(claimed.records.map((record) => record.sessionID)).toEqual(["root"])
          const part = yield* db.get<{ data: string }>(sql`SELECT data FROM part WHERE id='unknown-shell'`)
          const value = JSON.parse(part!.data)
          expect(value.state).toMatchObject({
            status: "error",
            metadata: {
              interrupted: true,
              crashInterrupted: true,
              handoffRecovery: true,
              agentReconciliationRequestID: "investigate",
              output: "partial output, not a result",
            },
          })
          expect(value.state.error).toContain("No result is known")
          expect(value.state.error).toContain("Do not replay")
          expect(value.state.error).toContain("recovery_disposition")
          if (status === "pending") {
            expect(value.state.input).toEqual({})
            expect(value.state.metadata.crashRawInput).toBe('{"command":"fragment')
          }
          expect(yield* db.all(sql`SELECT * FROM part WHERE id!='unknown-shell' ORDER BY id`)).toEqual(before)
          expect((yield* SessionHandoffRecovery.inspect({ db }, "root", dead)).interruptedResources).toMatchObject([
            { partID: "unknown-shell", liveness: "unknown", effect: "uncertain" },
          ])
        }),
      )
    })

for (const guard of [
  "live_owner",
  "unknown_owner",
  "live_resource",
  "active_child",
  "error_child",
  "foreign_action",
  "missing_request",
  "missing_revision",
] as const)
  test(`same-action investigation refuses ${guard} atomically`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/agent-guard.db`, (db) =>
      Effect.gen(function* () {
        yield* seedReused(db, tmp.path)
        if (guard === "active_child") {
          yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.status','running') WHERE id='task-9'`)
          yield* db.run(sql`DELETE FROM message WHERE id='child-result-9'`)
        }
        if (guard === "error_child")
          yield* db.run(
            sql`UPDATE message SET data=json_set(data,'$.error',json('{"name":"UnknownError","data":{"message":"failed"}}')) WHERE id='child-result-9'`,
          )
        if (guard === "foreign_action")
          yield* db.run(
            sql`INSERT INTO message VALUES ('foreign-assistant','root',0,0,'{"role":"assistant","parentID":"foreign-user"}')`,
          )
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('shell',${guard === "foreign_action" ? "foreign-assistant" : "assistant-9"},'root',30,30,${JSON.stringify({
          type: "tool",
          tool: "bash",
          callID: "shell",
          state: {
            status: "running",
            input: { command: "synthetic wait" },
            metadata:
              guard === "live_resource"
                ? {
                    processIdentity: {
                      host: "host",
                      machineID: "machine",
                      bootID: "boot",
                      pidNamespace: "ns",
                      pid: 1,
                      startTime: "1",
                    },
                  }
                : {},
          },
        })})`)
        const liveness = () =>
          Effect.succeed(
            guard === "live_owner"
              ? ("live" as const)
              : guard === "unknown_owner"
                ? ("unknown" as const)
                : ("dead" as const),
          )
        const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", liveness, () => "live")
        const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
        const parts = yield* db.all(sql`SELECT * FROM part ORDER BY id`)
        const result = yield* SessionHandoffRecovery.claim(
          { db },
          {
            sessionID: "root",
            expectedDescendantDigest: snapshot.descendantDigest,
            children: snapshot.descendants.filter((child) => child.state !== "terminal").map(expectation),
            owner: { lineage: "lineage", instance: "current" },
            requestID: guard === "missing_request" ? undefined : "investigate",
            recoveryRevision: guard === "missing_revision" ? undefined : 0,
            agentReconciliation: true,
          },
          liveness,
          () => Effect.die("a refused investigation cannot transition the root"),
          () => "live",
        ).pipe(Effect.result)
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            code:
              guard === "live_owner"
                ? "owner_live"
                : guard === "unknown_owner"
                  ? "owner_unknown"
                  : "unresolved_resource",
          },
        })
        expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
        expect(yield* db.all(sql`SELECT * FROM part ORDER BY id`)).toEqual(parts)
      }),
    )
  })

test("interruption notice recovery claims unknown generic tools and terminal children without rewriting their evidence", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/interruption-notice.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=0 WHERE session_id='child'`)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
        ('child-result','child',3,3,'{"role":"assistant","parentID":"child-user","finish":"stop","time":{"completed":3}}')`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('root-bash','assistant','root',4,4,'{"type":"tool","tool":"bash","callID":"bash-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true},"time":{"start":4,"end":4}}}'),
        ('root-read','assistant','root',5,5,'{"type":"tool","tool":"read","callID":"read-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true,"output":"partial output"},"time":{"start":5,"end":5}}}'),
        ('child-read','child-result','child',3,3,'{"type":"tool","tool":"batch_read","callID":"child-read-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true},"time":{"start":3,"end":3}}}')`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('root-pending','assistant','root',6,6,'{"type":"tool","tool":"batch_read","callID":"pending-call","state":{"status":"pending","input":{},"raw":"{\\"files\\":[","metadata":{"interrupted":true,"output":"partial output"}}}')`)
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(snapshot.descendants).toMatchObject([
        { childSessionID: "child", proof: "verified", state: "terminal", resultState: "uncertain" },
      ])
      const before = yield* db.all<{ id: string; data: string }>(sql`SELECT id,data FROM part
        WHERE id IN ('root-bash','root-read','child-read') ORDER BY id`)
      const claimed = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
          requestID: "notice",
          recoveryRevision: 0,
          interruptedToolRecovery: true,
        },
        dead,
        () => Effect.void,
      )
      expect(claimed.records.map((record) => record.sessionID)).toEqual(["root"])
      const after = yield* db.all<{ id: string; data: string }>(
        sql`SELECT id,data FROM part WHERE id IN ('root-bash','root-read','child-read') ORDER BY id`,
      )
      expect(
        after.map((row) => {
          const previous = JSON.parse(before.find((item) => item.id === row.id)!.data).state
          const current = JSON.parse(row.data).state
          return {
            id: row.id,
            status: current.status,
            input: current.input,
            error: current.error,
            time: current.time,
            output: current.metadata.output,
            previous: {
              status: previous.status,
              input: previous.input,
              error: previous.error,
              time: previous.time,
              output: previous.metadata.output,
            },
            notice: current.metadata.interruptionNoticeRequestID,
          }
        }),
      ).toEqual([
        {
          id: "child-read",
          status: "error",
          input: {},
          error: "Tool execution aborted",
          time: { start: 3, end: 3 },
          output: undefined,
          previous: {
            status: "error",
            input: {},
            error: "Tool execution aborted",
            time: { start: 3, end: 3 },
            output: undefined,
          },
          notice: "notice",
        },
        {
          id: "root-bash",
          status: "error",
          input: {},
          error: "Tool execution aborted",
          time: { start: 4, end: 4 },
          output: undefined,
          previous: {
            status: "error",
            input: {},
            error: "Tool execution aborted",
            time: { start: 4, end: 4 },
            output: undefined,
          },
          notice: "notice",
        },
        {
          id: "root-read",
          status: "error",
          input: {},
          error: "Tool execution aborted",
          time: { start: 5, end: 5 },
          output: "partial output",
          previous: {
            status: "error",
            input: {},
            error: "Tool execution aborted",
            time: { start: 5, end: 5 },
            output: "partial output",
          },
          notice: "notice",
        },
      ])
      const pending = yield* db.get<{ data: string }>(sql`SELECT data FROM part WHERE id='root-pending'`)
      const pendingState = Schema.decodeUnknownSync(SessionV1.ToolStateError)(JSON.parse(pending!.data).state)
      expect(pendingState).toMatchObject({
        status: "error",
        error:
          "Interrupted tool call; it may not have executed, may have partially executed, or may have executed. Do not replay.",
        metadata: {
          interrupted: true,
          handoffRecovery: true,
          crashInterrupted: true,
          interruptionNoticeRequestID: "notice",
          crashRawInput: '{"files":[',
          output: "partial output",
        },
        time: { start: 6, end: expect.any(Number) },
      })
      expect(yield* db.get(sql`SELECT state,fence FROM runtime_execution WHERE session_id='child'`)).toEqual({
        state: "completed",
        fence: 3,
      })
    }),
  )
})

test("an interrupted tool does not mask a terminal child assistant failure", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/interruption-notice-error-child.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(
        sql`UPDATE part SET data=json_set(data,'$.state.status','completed','$.state.output','child returned') WHERE id='task'`,
      )
      yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=0 WHERE session_id='child'`)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
        ('child-result','child',3,3,'{"role":"assistant","parentID":"child-user","finish":"stop","error":{"name":"UnknownError","data":{"message":"failed"}},"time":{"completed":3}}')`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('child-read','child-result','child',3,3,'{"type":"tool","tool":"batch_read","callID":"child-read-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true},"time":{"start":3,"end":3}}}'),
        ('root-read','assistant','root',4,4,'{"type":"tool","tool":"read","callID":"root-read-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true},"time":{"start":4,"end":4}}}')`)
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        state: "terminal",
        resultState: "error",
        interruptedResources: [{ partID: "child-read", liveness: "unknown" }],
      })
      const result = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
          requestID: "notice",
          recoveryRevision: 0,
          interruptedToolRecovery: true,
        },
        dead,
        () => Effect.die("a failed child cannot be treated as an interrupted-only dependency"),
      ).pipe(Effect.flip)
      expect(result).toMatchObject({ code: "unresolved_resource" })
    }),
  )
})

test("interruption notice recovery refuses an unfinished terminal child result", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/interruption-notice-incomplete-child.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=0 WHERE session_id='child'`)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
        ('child-result','child',3,3,'{"role":"assistant","parentID":"child-user","finish":"tool-calls","time":{"completed":3}}')`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('child-read','child-result','child',3,3,'{"type":"tool","tool":"batch_read","callID":"child-read-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true},"time":{"start":3,"end":3}}}'),
        ('root-read','assistant','root',4,4,'{"type":"tool","tool":"read","callID":"root-read-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true},"time":{"start":4,"end":4}}}')`)
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        state: "terminal",
        resultState: "uncertain",
        interruptedResources: [{ partID: "child-read", liveness: "unknown" }],
      })
      const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
      const result = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
          requestID: "notice",
          recoveryRevision: 0,
          interruptedToolRecovery: true,
        },
        dead,
        () => Effect.die("an unfinished child cannot be claimed"),
      ).pipe(Effect.flip)
      expect(result).toMatchObject({ code: "unresolved_resource" })
      expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
    }),
  )
})

test("interruption notice recovery refuses a terminal child result with a non-interrupted tool error", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/interruption-notice-error-tool.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(
        sql`UPDATE part SET data=json_set(data,'$.state.status','completed','$.state.output','child returned') WHERE id='task'`,
      )
      yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=0 WHERE session_id='child'`)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
        ('child-result','child',3,3,'{"role":"assistant","parentID":"child-user","finish":"stop","time":{"completed":3}}')`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('child-failed-read','child-result','child',3,3,'{"type":"tool","tool":"read","callID":"failed-read-call","state":{"status":"error","input":{"filePath":"missing"},"error":"File not found","metadata":{},"time":{"start":3,"end":3}}}'),
        ('root-read','assistant','root',4,4,'{"type":"tool","tool":"read","callID":"root-read-call","state":{"status":"error","input":{},"error":"Tool execution aborted","metadata":{"interrupted":true},"time":{"start":4,"end":4}}}')`)
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        state: "terminal",
        resultState: "completed",
      })
      const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
      const result = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
          requestID: "notice",
          recoveryRevision: 0,
          interruptedToolRecovery: true,
        },
        dead,
        () => Effect.die("a tool-failed child result cannot be claimed as clean"),
      ).pipe(Effect.flip)
      expect(result).toMatchObject({ code: "unresolved_resource" })
      expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
    }),
  )
})

for (const guard of ["active_child", "live_resource"] as const)
  test(`interruption notice recovery still refuses ${guard}`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/interruption-notice-${guard}.db`, (db) =>
      Effect.gen(function* () {
        yield* seedLinked(db, tmp.path)
        if (guard === "live_resource") {
          yield* db.run(
            sql`UPDATE part SET data=json_set(data,'$.state.status','completed','$.state.output','child returned') WHERE id='task'`,
          )
          yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=0 WHERE session_id='child'`)
          yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
            ('child-result','child',3,3,'{"role":"assistant","parentID":"child-user","finish":"stop","time":{"completed":3}}')`)
        }
        const identity = {
          host: "host",
          machineID: "machine",
          bootID: "boot",
          pidNamespace: "ns",
          pid: 1,
          startTime: "1",
        }
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
          ('interrupted','assistant','root',4,4,${JSON.stringify({
            type: "tool",
            tool: "bash",
            callID: "interrupted-call",
            state: {
              status: "error",
              input: { command: "uncertain" },
              error: "Tool execution aborted",
              metadata: { interrupted: true, ...(guard === "live_resource" ? { processIdentity: identity } : {}) },
              time: { start: 4, end: 4 },
            },
          })})`)
        const dead = () => Effect.succeed("dead" as const)
        const snapshot = yield* SessionHandoffRecovery.inspect(
          { db },
          "root",
          dead,
          guard === "live_resource" ? () => "live" : undefined,
        )
        const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
        const result = yield* SessionHandoffRecovery.claim(
          { db },
          {
            sessionID: "root",
            expectedDescendantDigest: snapshot.descendantDigest,
            children: snapshot.descendants.filter((child) => child.state !== "terminal").map(expectation),
            owner: { lineage: "lineage", instance: "current" },
            requestID: "notice",
            recoveryRevision: 0,
            interruptedToolRecovery: true,
          },
          dead,
          () => Effect.die("a rejected notice cannot claim the root"),
          guard === "live_resource" ? () => "live" : undefined,
        ).pipe(Effect.flip)
        expect(result).toMatchObject({ code: "unresolved_resource" })
        expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
      }),
    )
  })

test("a per-resource approval unblocks only the exact unknown shell while preserving its running part", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/approved-unit.db`, (db) =>
    Effect.gen(function* () {
      yield* seedReused(db, tmp.path)
      const command = "systemd-run --user --scope --unit=synthetic-current.scope -- true"
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('current-shell','assistant-9','root',30,30,${JSON.stringify({
          type: "tool",
          tool: "bash",
          callID: "current-shell",
          state: {
            status: "running",
            input: { command },
            metadata: { interrupted: true, outputPath: "/private/tool-output" },
          },
        })})`)
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      const resource = snapshot.interruptedResources.find((item) => item.partID === "current-shell")
      expect(resource).toMatchObject({
        liveness: "unknown",
        effect: "uncertain",
        resourceRef: "/private/tool-output",
      })
      const before = yield* db.get(sql`SELECT data FROM part WHERE id='current-shell'`)
      const reconciliations = [
        {
          requestID: "approved-request",
          recoveryRevision: 0,
          descendantDigest: snapshot.descendantDigest,
          sessionID: "root",
          assistantMessageID: "assistant-9",
          partID: "current-shell",
          resourceRef: "/private/tool-output",
          callID: "current-shell",
          tool: "bash",
          commandSHA256: createHash("sha256").update(command).digest("hex"),
          unit: "synthetic-current.scope",
          invocationID: "invocation",
          host: "host",
          bootID: "boot",
          unitStarted: true,
          unitClosed: true,
          workConfinedToUnit: true,
          residualWrapperReadOnlyGit: true,
          historicalSourceUnproven: true,
          pidDeathUnproven: true,
          evidenceSHA256: ["a".repeat(64)],
        },
      ] as const
      const mismatchedReference = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
          requestID: "approved-request",
          recoveryRevision: 0,
          legacyResourceReconciliations: reconciliations.map((item) => ({
            ...item,
            resourceRef: "/private/another-output",
          })),
        },
        dead,
        () => Effect.die("a resource approval cannot change its output reference"),
      ).pipe(Effect.flip)
      expect(mismatchedReference).toMatchObject({ code: "unresolved_resource" })
      const missingReference = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
          requestID: "approved-request",
          recoveryRevision: 0,
          legacyResourceReconciliations: reconciliations.map((item) => ({ ...item, resourceRef: undefined })),
        },
        dead,
        () => Effect.die("a non-null resource reference cannot be omitted"),
      ).pipe(Effect.flip)
      expect(missingReference).toMatchObject({ code: "unresolved_resource" })
      const claimed = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
          requestID: "approved-request",
          recoveryRevision: 0,
          legacyResourceReconciliations: reconciliations,
        },
        dead,
        () => Effect.void,
      )
      expect(claimed.records.map((record) => record.sessionID)).toEqual(["root"])
      expect(yield* db.get(sql`SELECT data FROM part WHERE id='current-shell'`)).toEqual(before)
      const retargeted = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: [],
          owner: { lineage: "lineage", instance: "current" },
          requestID: "different-request",
          recoveryRevision: 0,
          legacyResourceReconciliations: reconciliations,
        },
        dead,
        () => Effect.die("an approval cannot be retargeted"),
      ).pipe(Effect.result)
      expect(retargeted._tag).toBe("Failure")
    }),
  )
})

test("a returned invocation with an unknown child effect stays blocked instead of becoming replayable", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/returned-unknown.db`, (db) =>
    Effect.gen(function* () {
      yield* seedReused(db, tmp.path)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
      ('child-shell','child-result-9','child',30,30,'{"type":"tool","tool":"bash","callID":"child-shell","state":{"status":"error","error":"interrupted","metadata":{"interrupted":true}}}')`)
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        state: "terminal",
        resultState: "uncertain",
        interruptedResources: [{ partID: "child-shell", liveness: "unknown", effect: "uncertain" }],
      })
      const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
      expect(
        yield* SessionHandoffRecovery.claim(
          { db },
          {
            sessionID: "root",
            expectedDescendantDigest: snapshot.descendantDigest,
            children: [],
            owner: { lineage: "lineage", instance: "current" },
          },
          dead,
          () => Effect.die("unknown effect must block recovery"),
        ).pipe(Effect.flip),
      ).toMatchObject({ code: "unresolved_resource" })
      expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
    }),
  )
})

test("current recovery does not adopt a terminal ambiguous Task from the prior root input", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/prior-input.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(
        sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
          ('prior-user','root',0,0,'{"role":"user"}'),
          ('user','root',1,1,'{"role":"user"}'),
          ('prior-assistant','root',0,0,'{"role":"assistant","parentID":"prior-user"}')`,
      )
      const task = {
        parentSessionId: "root",
        parentMessageID: "prior-assistant",
        parentCallID: "prior-call",
        messageID: "prior-child-user",
        model: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
        variant: "max",
      }
      yield* db.run(sql`INSERT INTO session (id,project_id,parent_id,slug,directory,title,version,agent,metadata,permission,time_created,time_updated)
        VALUES ('prior-child','project','root','prior-child',${tmp.path},'prior','1','reviewer',${JSON.stringify({ task })},'[]',0,0)`)
      yield* db.run(sql`INSERT INTO runtime_execution
        (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,parent_session_id,parent_message_id,parent_call_id,parent_mode,time_created,time_updated)
        VALUES ('prior-child','prior-child',${tmp.path},'lineage','prior-child-owner',3,'completed',0,'root','prior-assistant','prior-call','foreground',0,0)`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prior-task','prior-assistant','root',0,0,${JSON.stringify({
          type: "tool",
          tool: "task",
          callID: "prior-call",
          state: {
            status: "completed",
            input: { prompt: "prior work", subagent_type: "reviewer" },
            metadata: { ...task, sessionId: "prior-child" },
          },
        })})`)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES ('prior-child-user','prior-child',0,0,${JSON.stringify({
          role: "user",
          agent: "reviewer",
          model: { providerID: "synthetic", modelID: "different-model", variant: "max" },
          variant: "max",
        })})`)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES ('prior-child-result','prior-child',1,1,'{"role":"assistant","parentID":"prior-child-user","finish":"stop","time":{"completed":1}}')`)
      yield* SessionHandoffStore.persistAction(
        { db },
        {
          sessionID: "root",
          queueID: "queue",
          userMessageID: "user",
          directory: tmp.path,
          baselineSelection: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
          createdAt: 1,
        },
      )
      const dead: (id: string) => Effect.Effect<SessionHandoffRecovery.Liveness> = () => Effect.succeed("dead")
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: "queue",
        userMessageID: "user",
      })
      expect(snapshot.descendants.map((child) => [child.childSessionID, child.proof, child.state])).toContainEqual([
        "prior-child",
        "ambiguous_lineage",
        "terminal",
      ])
      const recover = (view: typeof snapshot, probe: typeof dead = dead) =>
        SessionHandoffRecovery.claim(
          { db },
          {
            sessionID: "root",
            expectedDescendantDigest: view.descendantDigest,
            children: view.descendants.filter((child) => child.state !== "terminal").map(expectation),
            owner: { lineage: "lineage", instance: "current" },
          },
          probe,
          () => Effect.void,
        )
      for (const state of ["live", "unknown"] as const) {
        const probe = (id: string): Effect.Effect<SessionHandoffRecovery.Liveness> =>
          Effect.succeed(id === "prior-child" ? state : "dead")
        const uncertain = yield* SessionHandoffRecovery.inspect({ db }, "root", probe, undefined, {
          queueID: "queue",
          userMessageID: "user",
        })
        expect(yield* recover(uncertain, probe).pipe(Effect.flip)).toMatchObject({ code: "ambiguous_lineage" })
      }
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES ('prior-child-assistant','prior-child',2,2,'{"role":"assistant","parentID":"prior-child-user"}')`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prior-running-bash','prior-child-assistant','prior-child',2,2,
          '{"type":"tool","tool":"bash","callID":"prior-bash","state":{"status":"running","metadata":{"shell":"bash","outputPath":"private"}}}')`)
      const withUnknownResource = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: "queue",
        userMessageID: "user",
      })
      expect(yield* recover(withUnknownResource).pipe(Effect.flip)).toMatchObject({ code: "ambiguous_lineage" })
      yield* db.run(sql`DELETE FROM part WHERE id='prior-running-bash'`)
      yield* db.run(sql`DELETE FROM message WHERE id='prior-child-assistant'`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prior-root-bash','prior-assistant','root',0,0,
          '{"type":"tool","tool":"bash","callID":"prior-root-bash","state":{"status":"running","metadata":{"shell":"bash","outputPath":"private"}}}')`)
      const withPriorRootResource = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: "queue",
        userMessageID: "user",
      })
      expect(withPriorRootResource.interruptedResources).toContainEqual(
        expect.objectContaining({ partID: "prior-root-bash", liveness: "unknown", effect: "uncertain" }),
      )
      expect(yield* recover(withPriorRootResource).pipe(Effect.flip)).toMatchObject({ code: "ambiguous_lineage" })
      yield* db.run(sql`DELETE FROM part WHERE id='prior-root-bash'`)
      yield* db.run(sql`UPDATE message SET data='{"role":"assistant","summary":true}' WHERE id='prior-assistant'`)
      const compacted = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: "queue",
        userMessageID: "user",
      })
      expect(yield* recover(compacted).pipe(Effect.flip)).toMatchObject({
        _tag: "SessionHandoffRecoveryError",
        code: "ambiguous_lineage",
      })
      yield* db.run(
        sql`UPDATE message SET data='{"role":"assistant","parentID":"prior-user"}' WHERE id='prior-assistant'`,
      )
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prior-notification','assistant','root',2,2,
          '{"type":"tool","tool":"question","state":{"metadata":{"sessionId":"prior-child"}}}')`)
      const notificationLink = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: "queue",
        userMessageID: "user",
      })
      expect(yield* recover(notificationLink).pipe(Effect.flip)).toMatchObject({ code: "ambiguous_lineage" })
      yield* db.run(sql`DELETE FROM part WHERE id='prior-notification'`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('conflicting-prior-link','assistant','root',2,2,${JSON.stringify({
          type: "tool",
          tool: "task",
          callID: "conflicting-call",
          state: { status: "completed", metadata: { sessionId: "prior-child" } },
        })})`)
      const conflict = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: "queue",
        userMessageID: "user",
      })
      expect(yield* recover(conflict).pipe(Effect.flip)).toMatchObject({ code: "ambiguous_lineage" })
      yield* db.run(sql`DELETE FROM part WHERE id='conflicting-prior-link'`)
      const current = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: "queue",
        userMessageID: "user",
      })
      expect(yield* recover(current).pipe(Effect.flip)).toMatchObject({ code: "ambiguous_lineage" })
      expect(
        yield* db.get(sql`SELECT fence,owner_instance FROM runtime_execution WHERE session_id='prior-child'`),
      ).toEqual({
        fence: 3,
        owner_instance: "prior-child-owner",
      })
    }),
  )
})

test("a uniquely proven returned Task from a delivered prior root input remains historical terminal evidence", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/historical-terminal.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
        ('prior-user','root',0,0,'{"role":"user","agent":"reviewer"}'),
        ('prior-assistant','root',1,1,'{"role":"assistant","parentID":"prior-user"}'),
        ('user','root',10,10,'{"role":"user","agent":"reviewer"}')`)
      yield* db.run(sql`INSERT INTO session_queue
        (id,session_id,delivery,state,position,payload,submission,message_id,time_created)
        VALUES ('prior-queue','root','queue','delivered',0,'{"kind":"prompt"}','{}','prior-user',0)`)
      const task = {
        parentSessionId: "root",
        parentMessageID: "prior-assistant",
        parentCallID: "prior-call",
        messageID: "prior-child-user",
        model: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
        variant: "max",
      }
      yield* db.run(sql`INSERT INTO session (id,project_id,parent_id,slug,directory,title,version,agent,metadata,permission,time_created,time_updated)
        VALUES ('prior-child','project','root','prior-child',${tmp.path},'prior','1','reviewer',${JSON.stringify({ task })},'[]',0,0)`)
      yield* db.run(sql`INSERT INTO runtime_execution
        (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,parent_session_id,parent_message_id,parent_call_id,parent_mode,time_created,time_updated)
        VALUES ('prior-child','prior-child',${tmp.path},'lineage','prior-child-owner',3,'completed',0,'root','prior-assistant','prior-call','foreground',0,0)`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prior-task','prior-assistant','root',1,1,${JSON.stringify({
          type: "tool",
          tool: "task",
          callID: "prior-call",
          state: {
            status: "completed",
            input: { prompt: "prior work", subagent_type: "reviewer", task_id: "prior-child" },
            metadata: { ...task, sessionId: "prior-child" },
          },
        })})`)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
        ('prior-child-user','prior-child',0,0,${JSON.stringify({
          role: "user",
          agent: "reviewer",
          model: task.model,
          variant: "max",
        })}),
        ('prior-child-result','prior-child',1,1,'{"role":"assistant","parentID":"prior-child-user","finish":"stop","time":{"completed":1}}')`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prior-child-text','prior-child-user','prior-child',0,0,'{"type":"text","text":"prior work"}')`)
      const key = { sessionID: "root", queueID: "queue", userMessageID: "user" }
      yield* SessionHandoffStore.persistAction(
        { db },
        {
          ...key,
          directory: tmp.path,
          baselineSelection: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
          createdAt: 1,
        },
      )
      const dead = () => Effect.succeed("dead" as const)
      yield* db.run(sql`DELETE FROM session_queue WHERE id='prior-queue'`)
      const missingDelivery = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: key.queueID,
        userMessageID: key.userMessageID,
      })
      expect(missingDelivery.descendants.find((child) => child.childSessionID === "prior-child")?.proof).toBe(
        "ambiguous_lineage",
      )
      yield* db.run(sql`INSERT INTO session_queue
        (id,session_id,delivery,state,position,payload,submission,message_id,time_created)
        VALUES ('prior-queue','root','queue','delivered',0,'{"kind":"prompt"}','{}','prior-user',0)`)
      yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.status','running') WHERE id='prior-task'`)
      yield* db.run(
        sql`UPDATE runtime_execution SET state='recovery_needed',desired_active=1 WHERE session_id='prior-child'`,
      )
      yield* db.run(sql`DELETE FROM message WHERE id='prior-child-result'`)
      const pending = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: key.queueID,
        userMessageID: key.userMessageID,
      })
      expect(pending.descendants.find((child) => child.childSessionID === "prior-child")).toMatchObject({
        proof: "ambiguous_lineage",
        ownerLiveness: "dead",
      })
      const beforePendingClaim = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
      expect(
        yield* SessionHandoffRecovery.claim(
          { db },
          {
            sessionID: "root",
            expectedDescendantDigest: pending.descendantDigest,
            children: pending.descendants
              .filter((child) => child.proof === "verified" && child.state !== "terminal")
              .map(expectation),
            owner: { lineage: "lineage", instance: "current" },
          },
          dead,
          () => Effect.void,
        ).pipe(Effect.flip),
      ).toMatchObject({ code: "ambiguous_lineage" })
      expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(beforePendingClaim)
      yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.status','completed') WHERE id='prior-task'`)
      yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=0 WHERE session_id='prior-child'`)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES ('prior-child-result','prior-child',1,1,'{"role":"assistant","parentID":"prior-child-user","finish":"stop","time":{"completed":1}}')`)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, undefined, {
        queueID: key.queueID,
        userMessageID: key.userMessageID,
      })
      const historical = snapshot.descendants.find((child) => child.childSessionID === "prior-child")
      expect(historical).toMatchObject({
        proof: "verified",
        state: "terminal",
        link: {
          parentAssistantMessageID: "prior-assistant",
          parentCallID: "prior-call",
          childUserMessageID: "prior-child-user",
        },
        resultAssistantMessageID: "prior-child-result",
        resultState: "completed",
      })
      const before = yield* db.get(
        sql`SELECT fence,owner_instance FROM runtime_execution WHERE session_id='prior-child'`,
      )
      const claim = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: snapshot.descendants.filter((child) => child.state !== "terminal").map(expectation),
          owner: { lineage: "lineage", instance: "current" },
        },
        dead,
        () => Effect.void,
      )
      expect(claim.records.map((record) => record.sessionID)).not.toContain("prior-child")
      expect(
        yield* db.get(sql`SELECT fence,owner_instance FROM runtime_execution WHERE session_id='prior-child'`),
      ).toEqual(before)
    }),
  )
})

for (const childTool of ["batch_read", "bash"] as const)
  test(`an empty-children parent receipt validates only its exact terminal historical Task resource: ${childTool}`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/parent-historical-notice-${childTool}.db`, (db) =>
      Effect.gen(function* () {
        yield* db.run(sql`INSERT INTO project (id,worktree,time_created,time_updated,sandboxes)
          VALUES ('project',${tmp.path},0,0,'[]')`)
        yield* db.run(sql`INSERT INTO session (id,project_id,slug,directory,title,version,agent,metadata,permission,time_created,time_updated)
          VALUES ('root','project','root',${tmp.path},'root','1','reviewer','{}','[]',0,0)`)
        yield* db.run(sql`INSERT INTO runtime_execution
          (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,time_created,time_updated)
          VALUES ('root','root',${tmp.path},'lineage','prior-root-owner',8,'active',1,0,0)`)
        const priorKey = { sessionID: "root", queueID: "prior-queue", userMessageID: "prior-user" }
        const currentKey = { queueID: "queue", userMessageID: "user" }
        const laterKey = { sessionID: "root", ...currentKey }
        const childSessionID = "prior-child"
        const childUserMessageID = "prior-child-user"
        const requestID = "prior-root-notice"
        const selection = { providerID: "synthetic", modelID: "reviewer", variant: "max" }
        const processIdentity = {
          host: "synthetic-host",
          machineID: "synthetic-machine",
          bootID: "synthetic-boot",
          pidNamespace: "synthetic-pidns",
          pid: 73,
          startTime: "synthetic-start",
        }
        const task = {
          parentSessionId: priorKey.sessionID,
          parentMessageID: "prior-assistant",
          parentCallID: "prior-call",
          messageID: childUserMessageID,
          model: selection,
          variant: "max",
        }
        const link = {
          parentSessionID: priorKey.sessionID,
          parentAssistantMessageID: "prior-assistant",
          parentCallID: "prior-call",
          childSessionID,
          childUserMessageID,
          mode: "foreground" as const,
        }
        const childInput = childTool === "bash" ? { command: "printf child" } : { filePath: "/tmp/disposable-evidence" }
        const childMetadata = {
          interrupted: true,
          interruptionNoticeRequestID: requestID,
          ...(childTool === "bash" ? { processIdentity: { ...processIdentity, pid: processIdentity.pid + 1 } } : {}),
        }
        yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
        ('prior-user','root',0,0,'{"role":"user","agent":"reviewer"}'),
        ('prior-assistant','root',1,1,'{"role":"assistant","parentID":"prior-user","finish":"tool-calls"}'),
        ('prior-child-user','prior-child',2,2,${JSON.stringify({ role: "user", agent: "reviewer", model: selection, variant: "max" })}),
        ('prior-child-interrupt-assistant','prior-child',3,3,'{"role":"assistant","parentID":"prior-child-user"}'),
        ('prior-child-result','prior-child',4,4,'{"role":"assistant","parentID":"prior-child-user","finish":"stop","time":{"completed":4}}')`)
        yield* db.run(sql`INSERT INTO session (id,project_id,parent_id,slug,directory,title,version,agent,metadata,permission,time_created,time_updated)
        VALUES (${childSessionID},'project','root',${childSessionID},${tmp.path},'prior','1','reviewer',${JSON.stringify({ task })},'[]',0,0)`)
        yield* db.run(sql`INSERT INTO runtime_execution
        (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,parent_session_id,parent_message_id,parent_call_id,parent_mode,time_created,time_updated)
        VALUES (${childSessionID},${childSessionID},${tmp.path},'lineage','prior-child-owner',3,'completed',0,'root','prior-assistant','prior-call','foreground',0,0)`)
        yield* db.run(sql`INSERT INTO session_queue
        (id,session_id,delivery,state,position,payload,submission,message_id,time_created)
        VALUES ('prior-queue','root','queue','delivered',0,'{"kind":"prompt"}','{}','prior-user',0)`)
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('prior-task','prior-assistant','root',1,1,${JSON.stringify({
          type: "tool",
          tool: "task",
          callID: "prior-call",
          state: {
            status: "completed",
            input: { prompt: "prior work", subagent_type: "reviewer", task_id: childSessionID },
            output: "Child returned; prior interrupted effect remains uncertain.",
            title: "reviewer",
            metadata: { ...task, sessionId: childSessionID },
            time: { start: 1, end: 4 },
          },
        })}),
        ('prior-root-bash','prior-assistant','root',1,1,${JSON.stringify({
          type: "tool",
          tool: "bash",
          callID: "prior-root-bash-call",
          state: {
            status: "error",
            input: { command: "printf historical" },
            error: "Interrupted call outcome is unknown. Do not replay this call.",
            metadata: {
              interrupted: true,
              processIdentity,
              interruptionNoticeRequestID: requestID,
            },
            time: { start: 1, end: 1 },
          },
        })}),
        ('prior-child-text','prior-child-user','prior-child',2,2,'{"type":"text","text":"prior work"}'),
        ('prior-child-interrupted','prior-child-interrupt-assistant','prior-child',3,3,${JSON.stringify({
          type: "tool",
          tool: childTool,
          callID: "prior-read-call",
          state: {
            status: "error",
            input: childInput,
            error: "Interrupted call outcome is unknown. Do not replay this call.",
            metadata: childMetadata,
            time: { start: 3, end: 3 },
          },
        })})`)
        yield* SessionHandoffStore.persistAction(
          { db },
          { ...priorKey, directory: tmp.path, baselineSelection: selection, createdAt: 0 },
        )
        yield* SessionHandoffStore.appendAssistant({ db }, priorKey, {
          kind: "ordinary",
          messageID: "prior-assistant",
          parentUserMessageID: priorKey.userMessageID,
          authorizationUserMessageID: priorKey.userMessageID,
          epochSequence: 0,
          controlRequestID: null,
          selection,
          selectionEvidence: "persisted_message",
          dispatch: "completed",
        })
        const dead = () => Effect.succeed("dead" as const)
        const noticeProbe: SessionHandoffRecovery.ResourceProbe = (identity) =>
          identity.pid === processIdentity.pid ? "dead" : "unknown"
        const currentProbe: SessionHandoffRecovery.ResourceProbe = () => "dead"
        const old = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, noticeProbe)
        const terminal = old.descendants.find((child) => child.childSessionID === childSessionID)
        if (!terminal?.link || !terminal.resultAssistantMessageID) throw new Error("Missing terminal historical child")
        expect(terminal).toMatchObject({
          proof: "verified",
          state: "terminal",
          resultState: "uncertain",
          ownerLiveness: "dead",
          fence: 3,
          link,
        })
        const rootBash = old.interruptedResources.find((resource) => resource.partID === "prior-root-bash")
        if (!rootBash) throw new Error("Missing prior root Bash notice resource")
        expect(rootBash).toMatchObject({ liveness: "dead", effect: "uncertain" })
        expect(terminal.interruptedResources).toMatchObject([
          { partID: "prior-child-interrupted", liveness: "unknown", effect: "uncertain" },
        ])
        const expected = {
          revision: 0,
          contextDigest: old.descendantDigest,
          queueID: priorKey.queueID,
          userMessageID: priorKey.userMessageID,
          ownerLineage: "lineage",
          ownerInstance: "prior-root-owner",
          fence: 8,
        }
        const request = {
          ...priorKey,
          requestID,
          directory: tmp.path,
          kind: "recovery" as const,
          payload: {
            requestID,
            expected,
            expectedRecoveryRevision: 0,
            target: selection,
            expectedDescendantDigest: old.descendantDigest,
            children: [],
            interruptedToolRecovery: "notice-and-continue/1",
          },
        }
        const pendingReceipt = {
          kind: "recovery",
          requestID,
          sessionID: priorKey.sessionID,
          directory: tmp.path,
          expected,
          target: selection,
          state: "pending",
          reason: null,
          boundary: null,
          dispatch: "none",
          recoveryFence: null,
          interruptedResources: old.interruptedResources,
          createdAt: 2,
          updatedAt: 2,
          children: [],
        }
        const recorded = yield* SessionHandoffStore.recordRequest({ db }, request, pendingReceipt)
        const appliedReceipt = {
          ...pendingReceipt,
          state: "applied",
          recoveryFence: 9,
          children: [],
          interruptedToolNotice: {
            version: "notice-and-continue/1",
            resources: [
              ...old.interruptedResources.map((resource) => ({ sessionID: priorKey.sessionID, resource })),
              ...old.descendants.flatMap((child) =>
                child.interruptedResources.map((resource) => ({ sessionID: child.childSessionID, resource })),
              ),
            ],
          },
        }
        expect(appliedReceipt.children).toEqual([])
        yield* SessionHandoffStore.appendReceipt({ db }, request, recorded, appliedReceipt)
        yield* db.run(sql`INSERT INTO session_handoff_root
        (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
        VALUES ('root','prior-reservation','terminal','prior-queue','prior-user','prior-enrollment')`)
        yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES ('prior-root-result','root',6,6,'{"role":"assistant","parentID":"prior-user","finish":"stop","time":{"completed":6}}')`)
        yield* SessionHandoffStore.appendAssistant({ db }, priorKey, {
          kind: "ordinary",
          messageID: "prior-root-result",
          parentUserMessageID: priorKey.userMessageID,
          authorizationUserMessageID: priorKey.userMessageID,
          epochSequence: 0,
          controlRequestID: null,
          selection,
          selectionEvidence: "persisted_message",
          dispatch: "completed",
        })
        expect(yield* SessionHandoffStore.receipt({ db }, priorKey.sessionID, requestID)).toMatchObject({
          state: "applied",
          recoveryFence: 9,
          children: [],
          interruptedToolNotice: { version: "notice-and-continue/1" },
        })
        yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=0 WHERE session_id='root'`)
        expect(
          yield* db.get(sql`SELECT fence,owner_instance FROM runtime_execution WHERE session_id=${childSessionID}`),
        ).toEqual({ fence: 3, owner_instance: "prior-child-owner" })
        expect(
          yield* db.get(sql`SELECT count(*) AS count FROM session_handoff_root WHERE session_id=${childSessionID}`),
        ).toEqual({ count: 0 })
        expect(
          yield* db.get(sql`SELECT count(*) AS count FROM session_handoff_action WHERE session_id=${childSessionID}`),
        ).toEqual({ count: 0 })
        expect(
          yield* db.get(
            sql`SELECT count(*) AS count FROM session_handoff_recovery_child WHERE session_id=${childSessionID}`,
          ),
        ).toEqual({ count: 0 })
        expect(
          yield* db.get(sql`SELECT count(*) AS count FROM session_handoff_request WHERE session_id=${childSessionID}`),
        ).toEqual({ count: 0 })
        expect(yield* SessionHandoffStore.receipt({ db }, childSessionID, requestID)).toBeUndefined()

        yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data)
        VALUES ('user','root',10,10,'{"role":"user","agent":"reviewer","model":{"providerID":"synthetic","modelID":"reviewer","variant":"max"}}')`)
        yield* db.run(sql`INSERT INTO session_queue
        (id,session_id,delivery,state,position,payload,submission,message_id,time_created)
        VALUES ('queue','root','queue','delivered',1,'{"kind":"prompt"}','{}','user',10)`)
        yield* db.run(
          sql`UPDATE runtime_execution SET owner_instance='later-root-owner',fence=10,state='active',desired_active=1 WHERE session_id='root'`,
        )
        yield* SessionHandoffStore.persistAction(
          { db },
          { ...laterKey, directory: tmp.path, baselineSelection: selection, createdAt: 10 },
        )
        yield* db.run(sql`INSERT INTO session_handoff_root
        (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
        VALUES ('root','later-reservation','active','queue','user','later-enrollment')`)
        expect(
          yield* db.get(sql`SELECT session_id,reservation,state,queue_id,user_message_id,enrolled_request_id FROM session_handoff_root
          WHERE session_id='root' ORDER BY rowid DESC LIMIT 1`),
        ).toEqual({
          session_id: "root",
          reservation: "later-reservation",
          state: "active",
          queue_id: "queue",
          user_message_id: "user",
          enrolled_request_id: "later-enrollment",
        })
        const later = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, currentProbe, currentKey)
        expect(later.descendants.find((child) => child.childSessionID === childSessionID)).toBeUndefined()
        expect(later.interruptedResources).toEqual([])
        const prior = yield* SessionHandoffRecovery.inspect({ db }, "root", dead, currentProbe, priorKey)
        const priorChild = prior.descendants.find((child) => child.childSessionID === childSessionID)
        if (!priorChild) throw new Error("Missing prior-generation historical child projection")
        expect(priorChild).toMatchObject({
          proof: "verified",
          state: "terminal",
          resultAssistantMessageID: "prior-child-result",
          resultState: childTool === "bash" ? "completed" : "uncertain",
          fence: 3,
          interruptedResources: [
            {
              partID: "prior-child-interrupted",
              liveness: childTool === "bash" ? "dead" : "unknown",
              effect: "uncertain",
            },
          ],
        })
        const execution = yield* SessionHandoffRecovery.inspect(
          { db },
          "root",
          dead,
          currentProbe,
          currentKey,
          undefined,
          "execution",
        )
        expect(execution.descendantDigest).toBe(later.descendantDigest)
        expect(execution.descendants).toEqual([])
        expect(execution.interruptedResources).toEqual([])
        const continued = yield* SessionHandoffRecovery.claim(
          { db },
          {
            sessionID: "root",
            expectedDescendantDigest: later.descendantDigest,
            children: [],
            owner: { lineage: "lineage", instance: "later-recovery" },
          },
          dead,
          () => Effect.void,
          currentProbe,
        )
        expect(continued.records.map((record) => record.sessionID)).toEqual(["root"])
        expect(continued.children).toEqual([])
        expect(
          yield* db.get(sql`SELECT fence,owner_instance FROM runtime_execution WHERE session_id=${childSessionID}`),
        ).toEqual({ fence: 3, owner_instance: "prior-child-owner" })
        const project = (owner: (sessionID: string) => Effect.Effect<SessionHandoffRecovery.Liveness> = dead) =>
          SessionHandoffRecovery.inspect({ db }, "root", owner, currentProbe, priorKey)
        const live = (id: string) => Effect.succeed(id === childSessionID ? ("live" as const) : ("dead" as const))
        expect(
          (yield* project(live)).descendants.find((child) => child.childSessionID === childSessionID),
        ).toMatchObject({
          proof: "verified",
          ownerLiveness: "live",
          interruptedResources: priorChild.interruptedResources,
        })
        yield* db.run(sql`INSERT INTO session_handoff_control
        (session_id,queue_id,user_message_id,reservation,state,pending_request_id,data)
        VALUES ('root','queue','user','later-reservation','active','pending-later-control',
          '{"recoveryRevision":1,"identity":{"revision":0,"contextDigest":"pending","ownerLineage":"lineage","ownerInstance":"later-root-owner","fence":10}}')`)
        expect((yield* project()).descendants.find((child) => child.childSessionID === childSessionID)).toMatchObject({
          proof: "verified",
          interruptedResources: priorChild.interruptedResources,
        })
        yield* db.run(sql`DELETE FROM session_handoff_control WHERE session_id='root' AND queue_id='queue'`)
        yield* db.run(sql`INSERT INTO session_queue
        (id,session_id,delivery,state,position,payload,submission,time_created)
        VALUES ('pending-child-queue',${childSessionID},'queue','pending',0,'{"kind":"prompt"}','{}',5)`)
        expect((yield* project()).descendants.find((child) => child.childSessionID === childSessionID)).toMatchObject({
          proof: "ambiguous_input",
          interruptedResources: priorChild.interruptedResources,
        })
        yield* db.run(sql`DELETE FROM session_queue WHERE id='pending-child-queue'`)
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('prior-child-unlisted','prior-child-interrupt-assistant',${childSessionID},5,5,${JSON.stringify({
          type: "tool",
          tool: "read",
          callID: "prior-read-unlisted",
          state: {
            status: "error",
            input: {},
            error: "Interrupted call outcome is unknown. Do not replay this call.",
            metadata: { interrupted: true, interruptionNoticeRequestID: requestID },
            time: { start: 5, end: 5 },
          },
        })})`)
        expect((yield* project()).descendants.find((child) => child.childSessionID === childSessionID)).toMatchObject({
          proof: "verified",
          resultState: "uncertain",
          interruptedResources: [
            {
              partID: "prior-child-interrupted",
              liveness: childTool === "bash" ? "dead" : "unknown",
              effect: "uncertain",
            },
            { partID: "prior-child-unlisted", liveness: "unknown", effect: "uncertain" },
          ],
        })
        yield* db.run(sql`DELETE FROM part WHERE id='prior-child-unlisted'`)
        yield* db.run(
          sql`UPDATE part SET data=json_set(data,'$.callID','changed-read-call') WHERE id='prior-child-interrupted'`,
        )
        expect((yield* project()).descendants.find((child) => child.childSessionID === childSessionID)).toMatchObject({
          proof: "verified",
          interruptedResources: [
            {
              partID: "prior-child-interrupted",
              callID: "changed-read-call",
              liveness: childTool === "bash" ? "dead" : "unknown",
              effect: "uncertain",
            },
          ],
        })
        expect(
          yield* db.get<{ status: string; error: string; requestID: string }>(sql`SELECT
          json_extract(data,'$.state.status') AS status,
          json_extract(data,'$.state.error') AS error,
          json_extract(data,'$.state.metadata.interruptionNoticeRequestID') AS requestID
          FROM part WHERE id='prior-child-interrupted'`),
        ).toEqual({
          status: "error",
          error: "Interrupted call outcome is unknown. Do not replay this call.",
          requestID,
        })
        yield* db.run(sql`UPDATE part SET data=json_set(data,'$.callID','prior-read-call') WHERE id='prior-child-interrupted'`)
        yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=0 WHERE session_id='root'`)
        yield* db.run(sql`UPDATE session_handoff_root SET state='terminal' WHERE session_id='root'`)
        yield* db.run(sql`INSERT INTO session_queue
        (id,session_id,delivery,state,position,payload,submission,time_created)
        VALUES ('successor-pending','root','queue','pending',0,'{"kind":"prompt"}','immutable-successor-input',7)`)
        yield* db.run(sql`INSERT INTO session_handoff_recovery_hold (root_session_id,reservation,session_id) VALUES
        ('root','later-reservation','root'),('root','later-reservation',${childSessionID})`)
        expect(yield* SessionHandoffRecovery.installStartupHolds({ db }, "later", dead)).toEqual([])
        expect(yield* SessionHandoffRecovery.held({ db }, "root")).toBe(false)
        expect(yield* SessionHandoffRecovery.held({ db }, childSessionID)).toBe(false)
        expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toEqual([])
        expect(yield* db.all(sql`SELECT id,state,position,message_id,submission FROM session_queue WHERE id='successor-pending'`))
        .toEqual([
            {
              id: "successor-pending",
              state: "pending",
              position: 0,
              message_id: null,
              submission: "immutable-successor-input",
            },
        ])
        yield* db.run(sql`INSERT INTO session_handoff_recovery_hold (root_session_id,reservation,session_id) VALUES
        ('root','prior-reservation','root'),('root','prior-reservation',${childSessionID})`)
        expect(
          yield* SessionHandoffRecovery.installStartupHolds({ db }, "later", () => Effect.succeed("unknown" as const)),
        ).toEqual([childSessionID, "root"])
        expect(yield* SessionHandoffRecovery.held({ db }, childSessionID)).toBe(true)
        expect(yield* SessionHandoffRecovery.installStartupHolds({ db }, "later", dead)).toEqual([])
        expect(yield* db.all(sql`SELECT root_session_id,reservation,session_id FROM session_handoff_recovery_hold`)).toEqual([])
        expect(yield* SessionHandoffRecovery.held({ db }, childSessionID)).toBe(false)
        yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.metadata.interruptionNoticeRequestID','missing-notice')
        WHERE id IN ('prior-root-bash','prior-child-interrupted')`)
        yield* db.run(sql`INSERT INTO session_handoff_recovery_hold (root_session_id,reservation,session_id) VALUES
        ('root','prior-reservation','root'),('root','prior-reservation',${childSessionID})`)
        expect(yield* SessionHandoffRecovery.installStartupHolds({ db }, "later", dead)).toEqual([childSessionID, "root"])
        expect(yield* SessionHandoffRecovery.held({ db }, childSessionID)).toBe(true)
      }),
    )
  })

test("successor startup scope excludes a prior child with multiple old Task links but retains cross-generation reuse", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/successor-generation-scope.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`UPDATE runtime_execution SET state='completed'`)
      yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.status','completed','$.state.output','prior returned') WHERE id='task'`)
      const reused = "reused-child"
      const reusedUser = "reused-child-user"
      const model = { providerID: "synthetic", modelID: "reviewer", variant: "max" }
      yield* db.run(sql`INSERT INTO session (id,project_id,parent_id,slug,directory,title,version,agent,metadata,permission,time_created,time_updated)
        VALUES (${reused},'project','root',${reused},${tmp.path},'reused','1','reviewer',${JSON.stringify({ task: {
          parentSessionId: "root",
          parentMessageID: "assistant",
          parentCallID: "reused-old-call",
          messageID: reusedUser,
          model,
          variant: "max",
        } })},'[]',1,1)`)
      yield* db.run(sql`INSERT INTO runtime_execution
        (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,parent_session_id,parent_message_id,parent_call_id,parent_mode,time_created,time_updated)
        VALUES (${reused},${reused},${tmp.path},'lineage','reused-owner',3,'completed',0,'root','assistant','reused-old-call','foreground',1,1)`)
      yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
        ('prior-assistant-second','root',3,3,'{"role":"assistant","parentID":"user"}'),
        (${reusedUser},${reused},3,3,${JSON.stringify({ role: "user", agent: "reviewer", model, variant: "max" })}),
        ('later-user','root',10,10,'{"role":"user","agent":"build"}'),
        ('later-assistant','root',11,11,'{"role":"assistant","parentID":"later-user"}')`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
        ('prior-task-second','prior-assistant-second','root',3,3,${JSON.stringify({
          type: "tool",
          tool: "task",
          callID: "prior-second-call",
          state: {
            status: "completed",
            input: { prompt: "review", subagent_type: "reviewer", task_id: "child" },
            metadata: {
              parentSessionId: "root",
              parentMessageID: "prior-assistant-second",
              parentCallID: "prior-second-call",
              messageID: "child-user",
              model,
              variant: "max",
              sessionId: "child",
            },
            output: "prior child reused",
          },
        })}),
        ('reused-task-old','assistant','root',4,4,${JSON.stringify({
          type: "tool",
          tool: "task",
          callID: "reused-old-call",
          state: {
            status: "completed",
            input: { prompt: "reused review", subagent_type: "reviewer", task_id: reused },
            metadata: {
              parentSessionId: "root",
              parentMessageID: "assistant",
              parentCallID: "reused-old-call",
              messageID: reusedUser,
              model,
              variant: "max",
              sessionId: reused,
            },
            output: "reused in prior generation",
          },
        })}),
        ('reused-task-later','later-assistant','root',11,11,${JSON.stringify({
          type: "tool",
          tool: "task",
          callID: "reused-later-call",
          state: {
            status: "completed",
            input: { prompt: "reused review again", subagent_type: "reviewer", task_id: reused },
            metadata: {
              parentSessionId: "root",
              parentMessageID: "later-assistant",
              parentCallID: "reused-later-call",
              messageID: reusedUser,
              model,
              variant: "max",
              sessionId: reused,
            },
            output: "reused in successor generation",
          },
        })})`)
      const later = { sessionID: "root", queueID: "later-queue", userMessageID: "later-user" }
      yield* SessionHandoffStore.persistAction({ db }, {
        ...later,
        directory: tmp.path,
        baselineSelection: { ...model, variant: "default" },
        createdAt: 10,
      })
      yield* SessionHandoffStore.appendAssistant({ db }, later, {
        kind: "ordinary",
        messageID: "later-assistant",
        parentUserMessageID: later.userMessageID,
        authorizationUserMessageID: later.userMessageID,
        epochSequence: 0,
        controlRequestID: null,
        selection: { ...model, variant: "default" },
        selectionEvidence: "persisted_message",
        dispatch: "completed",
      })
      yield* db.run(sql`INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
        VALUES ('root','successor-reservation','terminal','later-queue','later-user','later-enrollment')`)
      const view = yield* SessionHandoffRecovery.inspect(
        { db },
        "root",
        () => Effect.succeed("dead" as const),
        undefined,
        { queueID: later.queueID, userMessageID: later.userMessageID },
      )
      expect(view.descendants.map((child) => child.childSessionID)).toContain(reused)
      expect(view.descendants.map((child) => child.childSessionID)).not.toContain("child")
    }),
  )
})

function seedQuietHistoricalSuccessor(
  db: SessionHandoffRecovery.Connection["db"],
  directory: string,
  resultFinish: "stop" | "tool-calls",
) {
  return Effect.gen(function* () {
    yield* seedLinked(db, directory)
    const model = { providerID: "synthetic", modelID: "reviewer", variant: "max" }
    const secondTask = {
      parentSessionId: "root",
      parentMessageID: "assistant-second",
      parentCallID: "call-second",
      messageID: "child-user-second",
      model,
      variant: "max",
      sessionId: "child",
    }
    yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=1 WHERE session_id='root'`)
    yield* db.run(sql`UPDATE runtime_execution SET state='completed',desired_active=0,
      parent_message_id='assistant-second',parent_call_id='call-second' WHERE session_id='child'`)
    yield* db.run(sql`UPDATE session_handoff_root SET state='terminal' WHERE session_id='root'`)
    yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.status','completed','$.state.output','prior returned') WHERE id='task'`)
    yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
      ('user','root',0,0,${JSON.stringify({ role: "user", agent: "reviewer", model, variant: "max", time: { created: 0 } })}),
      ('assistant-second','root',1,1,'{"role":"assistant","parentID":"user","finish":"tool-calls","time":{"created":1}}'),
      ('child-result-first','child',3,3,'{"role":"assistant","parentID":"child-user","agent":"reviewer","providerID":"synthetic","modelID":"reviewer","finish":"stop","cost":0,"time":{"created":3,"completed":3}}'),
      ('child-user-second','child',4,4,${JSON.stringify({ role: "user", agent: "reviewer", model, variant: "max", time: { created: 4 } })}),
      ('child-result','child',5,5,${JSON.stringify({
        role: "assistant",
        parentID: "child-user-second",
        agent: "reviewer",
        providerID: "synthetic",
        modelID: "reviewer",
        finish: resultFinish,
        cost: 0,
        time: { created: 5, completed: 5 },
      })}),
      ('later-user','root',10,10,'{"role":"user","agent":"reviewer","model":{"providerID":"synthetic","modelID":"reviewer","variant":"max"},"time":{"created":10}}'),
      ('later-assistant','root',11,11,'{"role":"assistant","parentID":"later-user","agent":"reviewer","providerID":"synthetic","modelID":"reviewer","finish":"stop","cost":0,"time":{"created":11,"completed":11}}')`)
    yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
      ('task-second','assistant-second','root',1,1,${JSON.stringify({
        type: "tool",
        tool: "task",
        callID: "call-second",
        state: {
          status: "completed",
          input: { prompt: "review second", subagent_type: "reviewer", task_id: "child" },
          output: "second invocation returned",
          metadata: secondTask,
        },
      })}),
      ('child-first-result-part','child-result-first','child',3,3,'{"type":"step-finish","reason":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}}'),
      ('child-text-second','child-user-second','child',4,4,'{"type":"text","text":"review second"}'),
      ('child-result-part','child-result','child',5,5,${JSON.stringify({
        type: "step-finish",
        reason: resultFinish,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })}),
      ('later-result-part','later-assistant','root',11,11,'{"type":"step-finish","reason":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}}')`)
    yield* SessionHandoffStore.appendAssistant({ db }, { sessionID: "root", queueID: "queue", userMessageID: "user" }, {
      kind: "ordinary",
      messageID: "assistant-second",
      parentUserMessageID: "user",
      authorizationUserMessageID: "user",
      epochSequence: 0,
      controlRequestID: null,
      selection: model,
      selectionEvidence: "persisted_message",
      dispatch: "completed",
    })
    const later = { sessionID: "root", queueID: "later-queue", userMessageID: "later-user" }
    const selection = { providerID: "synthetic", modelID: "reviewer", variant: "max" }
    yield* SessionHandoffStore.persistAction({ db }, {
      ...later,
      directory,
      baselineSelection: selection,
      createdAt: 10,
    })
    yield* SessionHandoffStore.appendAssistant({ db }, later, {
      kind: "ordinary",
      messageID: "later-assistant",
      parentUserMessageID: later.userMessageID,
      authorizationUserMessageID: later.userMessageID,
      epochSequence: 0,
      controlRequestID: null,
      selection,
      selectionEvidence: "persisted_message",
      dispatch: "completed",
    })
    yield* db.run(sql`INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
      VALUES ('root','successor-reservation','terminal','later-queue','later-user','later-enrollment')`)
    yield* db.run(sql`INSERT INTO session_queue_state (session_id,revision,paused,blocked)
      VALUES ('root',1,0,1)`)
    yield* db.run(sql`DELETE FROM session_handoff_recovery_hold WHERE root_session_id='root'`)
    yield* db.run(sql`INSERT INTO session_handoff_recovery_hold (root_session_id,reservation,session_id) VALUES
      ('root','successor-reservation','root'),('root','successor-reservation','child')`)
  })
}

test("successor startup clears holds for a verified terminal quiet historical child", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/successor-quiet-cleanup.db`, (db) =>
    Effect.gen(function* () {
      yield* seedQuietHistoricalSuccessor(db, tmp.path, "stop")
      const previous = yield* SessionHandoffRecovery.inspect(
        { db },
        "root",
        () => Effect.succeed("dead" as const),
        undefined,
        { queueID: "queue", userMessageID: "user" },
      )
      expect(previous.descendants.find((child) => child.childSessionID === "child")).toMatchObject({
        proof: "verified",
        state: "terminal",
        ownerLiveness: "dead",
        resultState: "completed",
        recoveryRevision: 0,
        link: {
          parentSessionID: "root",
          parentAssistantMessageID: "assistant-second",
          parentCallID: "call-second",
          childUserMessageID: "child-user-second",
          mode: "foreground",
        },
        interruptedResources: [],
      })
      expect(yield* SessionHandoffRecovery.installStartupHolds({ db }, "restarted", () => Effect.succeed("dead" as const)))
        .toEqual([])
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toEqual([])
      expect(yield* SessionHandoffRecovery.held({ db }, "root")).toBe(false)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(false)
    }),
  )
})

test("successor startup retains a quiet historical hold when its terminal result is uncertain", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/successor-quiet-hold.db`, (db) =>
    Effect.gen(function* () {
      yield* seedQuietHistoricalSuccessor(db, tmp.path, "tool-calls")
      const previous = yield* SessionHandoffRecovery.inspect(
        { db },
        "root",
        () => Effect.succeed("dead" as const),
        undefined,
        { queueID: "queue", userMessageID: "user" },
      )
      expect(previous.descendants.find((child) => child.childSessionID === "child")).toMatchObject({
        proof: "ambiguous_input",
        state: "terminal",
        ownerLiveness: "dead",
        resultState: "uncertain",
        interruptedResources: [],
      })
      expect(yield* SessionHandoffRecovery.installStartupHolds({ db }, "restarted", () => Effect.succeed("dead" as const)))
        .toEqual([])
      expect(yield* db.all(sql`SELECT root_session_id,reservation,session_id FROM session_handoff_recovery_hold ORDER BY session_id`))
        .toEqual([
          { root_session_id: "root", reservation: "successor-reservation", session_id: "child" },
          { root_session_id: "root", reservation: "successor-reservation", session_id: "root" },
        ])
      expect(yield* SessionHandoffRecovery.held({ db }, "root")).toBe(true)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
    }),
  )
})

test("recovery inspection bounds candidate-part visits on a large closure", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/inspection-visits.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      const childCount = 64
      const partCount = 512
      yield* db.run(sql`WITH RECURSIVE n(i) AS (
        VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < ${childCount}
      ) INSERT INTO session (id,project_id,parent_id,slug,directory,title,version,time_created,time_updated)
        SELECT 'bulk-child-' || i,'project','root','bulk-child-' || i,${tmp.path},'bulk','1',i,i FROM n`)
      yield* db.run(sql`WITH RECURSIVE n(i) AS (
        VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < ${partCount}
      ) INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        SELECT 'bulk-part-' || i,'assistant','root',${40}+i,${40}+i,
          '{"type":"tool","tool":"read","state":{"status":"completed"}}' FROM n`)
      const chainCount = 32
      for (let i = 1; i <= chainCount; i++) {
        const childSessionID = `chain-child-${i}`
        const parentSessionID = i === 1 ? "root" : `chain-child-${i - 1}`
        const parentAssistantMessageID = i === 1 ? "assistant" : `chain-assistant-${i - 1}`
        const parentCallID = `chain-call-${i}`
        const childUserMessageID = `chain-user-${i}`
        const childAssistantMessageID = `chain-assistant-${i}`
        yield* db.run(sql`INSERT INTO session (id,project_id,parent_id,slug,directory,title,version,time_created,time_updated)
          VALUES (${childSessionID},'project',${parentSessionID},${childSessionID},${tmp.path},'chain','1',${i},${i})`)
        yield* db.run(sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
          (${childUserMessageID},${childSessionID},${100 + i},${100 + i},'{"role":"user"}'),
          (${childAssistantMessageID},${childSessionID},${10_000 - i},${10_000 - i},${JSON.stringify({
            role: "assistant",
            parentID: childUserMessageID,
          })})`)
        yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
          VALUES (${`chain-task-${i}`},${parentAssistantMessageID},${parentSessionID},${500 + i},${500 + i},${JSON.stringify(
            {
              type: "tool",
              tool: "task",
              callID: parentCallID,
              state: {
                status: "completed",
                metadata: {
                  sessionId: childSessionID,
                  messageID: childUserMessageID,
                  parentSessionId: parentSessionID,
                  parentMessageID: parentAssistantMessageID,
                  parentCallID,
                  background: false,
                },
              },
            },
          )})`)
      }
      const metrics = {
        candidatePartVisits: 0,
        lineageMessageVisits: 0,
        messageDecodeVisits: 0,
        partDecodeVisits: 0,
      }
      const snapshot = yield* SessionHandoffRecovery.inspect(
        { db },
        "root",
        () => Effect.succeed("dead" as const),
        undefined,
        {
          queueID: "queue",
          userMessageID: "user",
        },
        metrics,
      )
      expect(snapshot.descendants.filter((child) => child.childSessionID.startsWith("bulk-child-")).length).toBe(
        childCount,
      )
      expect(metrics.messageDecodeVisits).toBe(2 + chainCount * 2)
      expect(metrics.partDecodeVisits).toBe(partCount + chainCount + 2)
      expect(metrics.candidatePartVisits).toBeLessThanOrEqual(chainCount + 1)
      expect(metrics.lineageMessageVisits).toBeLessThanOrEqual(metrics.messageDecodeVisits * 2)
    }),
  )
})

test("held keeps a snapshot when a concurrent commit replaces a Task link with a direct hold", async () => {
  await using tmp = await tmpdir()
  const filename = `${tmp.path}/membership.db`
  let commit: (() => void) | undefined
  await run(
    filename,
    (db) =>
      Effect.gen(function* () {
        yield* seedLinked(db, tmp.path)
        yield* db.run(sql`DELETE FROM session_handoff_recovery_hold WHERE session_id = 'child'`)
        yield* db.run(sql`UPDATE session SET parent_id = NULL, metadata = NULL WHERE id = 'child'`)
        yield* db.run(sql`UPDATE runtime_execution SET parent_session_id = NULL WHERE session_id = 'child'`)
        using writer = new Database(filename, { create: false })
        commit = writer.transaction(() => {
          writer.run("INSERT INTO session_handoff_recovery_hold VALUES ('root','reservation','child')")
          writer.run("DELETE FROM part WHERE id = 'task'")
        })
        // The child is held in both committed states, for different reasons.
        expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
        expect(commit).toBeUndefined()
        expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
      }),
    {
      logQuery(query) {
        // Run the writer after the direct lookup misses but before reading the held roots.
        if (query !== "SELECT DISTINCT root_session_id, reservation FROM session_handoff_recovery_hold") return
        commit?.()
        commit = undefined
      },
    },
  )
})

test("held sees new descendants and current links and holds, without a startup rescan", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/membership.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(false)
      yield* db.run(sql`INSERT INTO session_handoff_recovery_hold VALUES ('root','reservation','root')`)
      expect(yield* SessionHandoffRecovery.held({ db }, "root")).toBe(true)
      for (const id of ["projected", "runtime", "metadata", "part-only", "bad-metadata"])
        yield* db.run(sql`INSERT INTO session (id,project_id,slug,directory,title,version,time_created,time_updated)
          VALUES (${id}, 'project', ${id}, ${tmp.path}, 'test', '1', 1, 1)`)
      expect(yield* SessionHandoffRecovery.held({ db }, "metadata")).toBe(false)
      yield* db.run(sql`UPDATE session SET parent_id = 'child' WHERE id = 'projected'`)
      yield* db.run(sql`UPDATE session SET metadata = '{"task":{"parentSessionId":"projected"}}' WHERE id = 'metadata'`)
      yield* db.run(sql`UPDATE session SET metadata = '{"task":{"parentSessionId":"root"}' WHERE id = 'bad-metadata'`)
      yield* db.run(sql`INSERT INTO runtime_execution
        (id,session_id,directory,owner_lineage,owner_instance,fence,state,desired_active,parent_session_id,time_created,time_updated)
        VALUES ('runtime','runtime',${tmp.path},'lineage','prior',2,'completed',0,'metadata',1,1)`)
      yield* db.run(sql`INSERT INTO message VALUES ('late-task','runtime',1,1,'{"role":"assistant"}')`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('late-task','late-task','runtime',1,1,${String.raw`{"type":"tool","tool":"task","state":{"metadata":{"\u0073essionId":"part-only"}}}`})`)
      for (const id of ["child", "projected", "runtime", "metadata", "part-only"])
        expect(yield* SessionHandoffRecovery.held({ db }, id)).toBe(true)
      expect(yield* SessionHandoffRecovery.held({ db }, "bad-metadata")).toBe(false)
      yield* db.run(
        sql`UPDATE part SET data = '{"type":"tool","tool":"task","state":{"metadata":"broken"}}' WHERE id = 'late-task'`,
      )
      expect(yield* SessionHandoffRecovery.held({ db }, "part-only")).toBe(false)
      yield* db.run(sql`UPDATE session SET parent_id = NULL WHERE id = 'projected'`)
      expect(yield* SessionHandoffRecovery.held({ db }, "runtime")).toBe(false)
      yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
      expect(yield* SessionHandoffRecovery.held({ db }, "root")).toBe(false)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(false)
    }),
  )
})

test("held excludes only proven other-generation links and rechecks message and part changes", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/membership.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`DELETE FROM session_handoff_recovery_hold WHERE session_id = 'child'`)
      yield* db.run(
        sql`INSERT INTO session_handoff_root VALUES ('root','later','terminal','later-queue','later-user',NULL,'later-enrollment')`,
      )
      yield* db.run(
        sql`UPDATE message SET data = '{"role":"assistant","parentID":"later-user"}' WHERE id = 'assistant'`,
      )
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(false)
      yield* db.run(sql`INSERT INTO message VALUES ('conflicting','root',3,3,'{"role":"assistant","parentID":"user"}')`)
      // A non-Task part is still contradictory evidence for exclusion, even
      // though it cannot establish reachability on its own.
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('conflicting','conflicting','root',3,3,${String.raw`{"type":"tool","tool":"other","state":{"metadata":{"session\u0049d":"elsewhere","session\u0049d":"child"}}}`})`)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
      yield* db.run(sql`UPDATE part SET data = json_set(data, '$.tool', 'task') WHERE id = 'conflicting'`)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
      yield* db.run(sql`DELETE FROM part WHERE id = 'conflicting'`)
      yield* db.run(sql`UPDATE runtime_execution SET parent_message_id = NULL WHERE session_id = 'child'`)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
      yield* db.run(sql`UPDATE runtime_execution SET parent_message_id = 'assistant' WHERE session_id = 'child'`)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(false)
      yield* db.run(
        sql`UPDATE message SET data = '{"role":"assistant","parentID":["later-user"]}' WHERE id = 'assistant'`,
      )
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
      yield* db.run(
        sql`UPDATE message SET data = '{"role":"assistant","parentID":"later-user"}' WHERE id = 'assistant'`,
      )
      yield* db.run(sql`INSERT INTO session_handoff_recovery_hold VALUES ('root','later','root')`)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
    }),
  )
})

test("recovery scopes descendants through ambiguous duplicate Task metadata keys", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/membership.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`INSERT INTO session (id,project_id,parent_id,slug,directory,title,version,time_created,time_updated)
        VALUES ('[]','project',NULL,'ambiguous',${tmp.path},'test','1',1,1),
               ('leaf','project','[]','leaf',${tmp.path},'test','1',1,1)`)
      // SQLite reads the first key (an array extracted as SQL text), while
      // JSON.parse reads the last key. Both can reach the ambiguous session.
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('ambiguous','assistant','root',3,3,'{"type":"tool","tool":"task","state":{"metadata":{"sessionId":[],"sessionId":"[]"}}}')`)
      expect(yield* SessionHandoffRecovery.held({ db }, "leaf")).toBe(true)
      const evidence = yield* SessionHandoffRecovery.inspect({ db }, "root", () => Effect.succeed("unknown" as const))
      expect(evidence.descendants.map((child) => child.childSessionID)).toContain("leaf")
      expect(yield* SessionHandoffRecovery.installStartupHolds({ db }, "current")).toContain("leaf")
    }),
  )
})

test("verified model-only descendant retains schema-valid evidence without changing its input", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/empty-variant.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path, "")
      // V1 persists the sentinel inside model, not as a top-level user variant.
      yield* db.run(sql`UPDATE message SET data=json_remove(data,'$.variant') WHERE id='child-user'`)
      const original = yield* db.get(sql`SELECT * FROM message WHERE id='child-user'`)
      const key = { sessionID: "root", queueID: "queue", userMessageID: "user" }
      yield* SessionHandoffStore.persistAction(
        { db },
        {
          ...key,
          directory: tmp.path,
          baselineSelection: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
          createdAt: 1,
        },
      )
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      Schema.decodeUnknownSync(SessionHandoffRecovery.Evidence)(snapshot)
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        selection: { providerID: "synthetic", modelID: "reviewer", variant: "default" },
      })
      yield* SessionHandoffRecovery.retain({ db }, key, snapshot)
      expect(yield* SessionHandoffRecovery.retained({ db }, key)).toEqual(snapshot)
      yield* SessionHandoffRecovery.captureCurrent({ db }, "child", dead)
      expect(yield* db.get(sql`SELECT * FROM message WHERE id='child-user'`)).toEqual(original)
    }),
  )
})

for (const [name, mutation] of [
  ["call variant", sql`UPDATE part SET data=json_set(data,'$.state.metadata.variant','default') WHERE id='task'`],
  ["session variant", sql`UPDATE session SET metadata=json_set(metadata,'$.task.variant','default') WHERE id='child'`],
  ["call model", sql`UPDATE part SET data=json_set(data,'$.state.metadata.model.modelID','other') WHERE id='task'`],
  [
    "session model",
    sql`UPDATE session SET metadata=json_set(metadata,'$.task.model.providerID','other') WHERE id='child'`,
  ],
  [
    "persisted variant",
    sql`UPDATE message SET data=json_set(data,'$.model.variant','high','$.variant','high') WHERE id='child-user'`,
  ],
  ["prompt text", sql`UPDATE part SET data=json_set(data,'$.text','changed') WHERE id='child-text'`],
] as const) {
  test(`model-only descendant rejects changed ${name}`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/mismatch.db`, (db) =>
      Effect.gen(function* () {
        yield* seedLinked(db, tmp.path, "")
        const dead = () => Effect.succeed("dead" as const)
        const original = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
        yield* db.run(mutation)
        const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
        expect(snapshot.descendants[0]?.proof).toBe("ambiguous_input")
        expect(snapshot.descendantDigest).not.toBe(original.descendantDigest)
        const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
        expect(
          yield* SessionHandoffRecovery.claim(
            { db },
            {
              sessionID: "root",
              expectedDescendantDigest: snapshot.descendantDigest,
              children: snapshot.descendants.map(expectation),
              owner: { lineage: "lineage", instance: "current" },
            },
            dead,
            () => Effect.die("ambiguous input must not transition the root"),
          ).pipe(Effect.flip),
        ).toMatchObject({ code: "ambiguous_input" })
        expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
      }),
    )
  })
}

function expectation(child: SessionHandoffRecovery.TaskDescendant): SessionHandoffRecovery.ChildExpectation {
  if (
    !child.link ||
    !child.inputDigest ||
    !child.ownerLineage ||
    !child.ownerInstance ||
    child.fence === null ||
    child.recoveryRevision === null
  )
    throw new Error("Missing verified child identity")
  return {
    link: child.link,
    inputDigest: child.inputDigest,
    ownerLineage: child.ownerLineage,
    ownerInstance: child.ownerInstance,
    fence: child.fence,
    recoveryRevision: child.recoveryRevision,
  }
}

for (const blocked of [
  "root-live",
  "root-unknown",
  "child-live",
  "child-unknown",
  "closure",
  "permissions",
  "history",
  "missing-child",
  "extra-child",
  "resource",
  "orphan-task",
  "rollback",
] as const) {
  test(`guarded claim rejects ${blocked} without partial runtime claims or root transition`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/recovery.db`, (db) =>
      Effect.gen(function* () {
        yield* seedLinked(db, tmp.path, "")
        if (blocked === "orphan-task")
          yield* db.run(
            sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('orphan', 'assistant', 'root', 3, 3, '{"type":"tool","tool":"task","callID":"orphan","state":{"status":"running"}}')`,
          )
        if (blocked === "resource") {
          yield* db.run(
            sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('child-assistant', 'child', 3, 3, '{"role":"assistant","parentID":"child-user","time":{"created":3}}')`,
          )
          yield* db.run(
            sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('process', 'child-assistant', 'child', 3, 3, '{"type":"tool","tool":"bash","callID":"process","state":{"status":"running","metadata":{"outputPath":"/tmp/output-is-not-death-proof"}}}')`,
          )
        }
        const liveness = (id: string) =>
          Effect.succeed(
            blocked === `${id}-live`
              ? ("live" as const)
              : blocked === `${id}-unknown`
                ? ("unknown" as const)
                : ("dead" as const),
          )
        const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", liveness)
        expect(snapshot.descendants[0]?.proof).toBe("verified")
        const children = snapshot.descendants.map(expectation)
        if (blocked === "closure")
          yield* db.run(
            sql`INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES ('racing', 'project', 'root', 'racing', ${tmp.path}, 'test', '1', 3, 3)`,
          )
        if (blocked === "permissions")
          yield* db.run(
            sql`UPDATE session SET permission = '[{"permission":"bash","action":"deny","pattern":"*"}]' WHERE id = 'child'`,
          )
        if (blocked === "history")
          yield* db.run(sql`UPDATE part SET data = '{"type":"text","text":"changed"}' WHERE id = 'child-text'`)
        const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
        const result = yield* Effect.flip(
          SessionHandoffRecovery.claim(
            { db },
            {
              sessionID: "root",
              expectedDescendantDigest: snapshot.descendantDigest,
              children:
                blocked === "missing-child" ? [] : blocked === "extra-child" ? [...children, ...children] : children,
              owner: { lineage: "lineage", instance: "current" },
            },
            liveness,
            (tx) =>
              Effect.gen(function* () {
                yield* tx.db.run(sql`UPDATE session_handoff_root SET source = 'transitioned' WHERE session_id = 'root'`)
                if (blocked === "rollback")
                  return yield* new SessionHandoffRecovery.RecoveryError({ code: "stale_fence" })
              }),
          ),
        )
        expect(result).toMatchObject({
          code: blocked.endsWith("live")
            ? "owner_live"
            : blocked.endsWith("unknown")
              ? "owner_unknown"
              : blocked === "resource"
                ? "unresolved_resource"
                : blocked === "orphan-task"
                  ? "ambiguous_lineage"
                  : blocked === "rollback"
                    ? "stale_fence"
                    : "stale_context",
        })
        expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
        expect(yield* db.get(sql`SELECT source FROM session_handoff_root WHERE session_id = 'root'`)).toEqual({
          source: null,
        })
        expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_child`)).toEqual([])
      }),
    )
  })
}

test("same-input provider-inflight child and root are fenced atomically; parent Task stays interrupted after real child result", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(
        sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('older-assistant', 'child', 2, 2, '{"role":"assistant","parentID":"child-user","finish":"stop","time":{"created":2,"completed":2}}')`,
      )
      yield* db.run(
        sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('child-assistant', 'child', 3, 3, '{"role":"assistant","parentID":"child-user","time":{"created":3}}')`,
      )
      const beforeInput = yield* db.get(sql`SELECT * FROM message WHERE id = 'child-user'`)
      const beforeParts = yield* db.all(sql`SELECT * FROM part WHERE session_id = 'child'`)
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(snapshot.descendants[0]).toMatchObject({
        proof: "verified",
        selection: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
        interruptedResources: [],
        resultAssistantMessageID: null,
        resultState: "none",
      })
      const claimed = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: snapshot.descendants.map(expectation),
          owner: { lineage: "lineage", instance: "current" },
        },
        dead,
        (tx) => tx.db.run(sql`UPDATE session_handoff_root SET source = 'transitioned' WHERE session_id = 'root'`),
      )
      expect(claimed.records.map((record) => [record.sessionID, record.fence, record.ownerInstance])).toEqual([
        ["root", 4, "current"],
        ["child", 4, "current"],
      ])
      expect(claimed.children).toMatchObject([
        { link: { childUserMessageID: "child-user" }, priorFence: 3, recoveryFence: 4, state: "claimed" },
      ])
      const interrupted = yield* db.get<{ data: string }>(sql`SELECT data FROM part WHERE id = 'task'`)
      expect(JSON.parse(interrupted?.data ?? "null")).toMatchObject({
        state: { status: "error", metadata: { interrupted: true, handoffRecovery: true } },
      })
      yield* db.run(
        sql`UPDATE message SET data = '{"role":"assistant","parentID":"child-user","finish":"stop","time":{"created":3,"completed":4}}' WHERE id = 'child-assistant'`,
      )
      yield* db.run(sql`UPDATE runtime_execution SET state = 'completed' WHERE session_id = 'child'`)
      const result = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(result.descendants[0]).toMatchObject({
        proof: "verified",
        state: "terminal",
        resultAssistantMessageID: "child-assistant",
        resultState: "completed",
      })
      expect(yield* db.get(sql`SELECT data FROM part WHERE id = 'task'`)).toEqual(interrupted)
      expect(yield* db.get(sql`SELECT * FROM message WHERE id = 'child-user'`)).toEqual(beforeInput)
      expect(yield* db.all(sql`SELECT * FROM part WHERE session_id = 'child'`)).toEqual(beforeParts)
    }),
  )
})

test("independent SQLite connections racing one observed tree can commit only one whole-tree recovery", async () => {
  await using tmp = await tmpdir()
  const filename = `${tmp.path}/recovery.db`
  const dead = () => Effect.succeed("dead" as const)
  const snapshot = await run(filename, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      return yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
    }),
  )
  const attempts = await Promise.all(
    ["recovery-A", "recovery-B"].map((instance) =>
      run(filename, (db) =>
        SessionHandoffRecovery.claim(
          { db },
          {
            sessionID: "root",
            expectedDescendantDigest: snapshot.descendantDigest,
            children: snapshot.descendants.map(expectation),
            owner: { lineage: "lineage", instance },
          },
          dead,
          (tx) =>
            tx.db.run(
              sql`UPDATE session_handoff_root SET state = 'active', source = ${instance} WHERE session_id = 'root'`,
            ),
        ).pipe(Effect.result),
      ),
    ),
  )
  expect(attempts.filter((attempt) => attempt._tag === "Success")).toHaveLength(1)
  expect(attempts.filter((attempt) => attempt._tag === "Failure")).toMatchObject([
    { failure: { code: "stale_context" } },
  ])
  await run(filename, (db) =>
    Effect.gen(function* () {
      const rows = yield* db.all<{ owner_instance: string; fence: number }>(
        sql`SELECT owner_instance, fence FROM runtime_execution ORDER BY session_id`,
      )
      expect(rows).toHaveLength(2)
      expect(rows[0]?.fence).toBe(4)
      expect(rows[1]).toEqual(rows[0])
      expect(yield* db.get(sql`SELECT source FROM session_handoff_root WHERE session_id = 'root'`)).toEqual({
        source: rows[0]?.owner_instance,
      })
      expect(yield* db.all(sql`SELECT recovery_revision FROM session_handoff_recovery_child`)).toEqual([
        { recovery_revision: 1 },
      ])
    }),
  )
})

test("terminal reconciliation records evidence but cannot release unowned startup protection", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`UPDATE runtime_execution SET state = 'completed' WHERE session_id = 'root'`)
      const dead = () => Effect.succeed("dead" as const)
      const active = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(
        yield* Effect.flip(
          SessionHandoffRecovery.reconcileTerminal(
            { db },
            {
              sessionID: "root",
              queueID: "queue",
              userMessageID: "user",
              expectedDescendantDigest: active.descendantDigest,
            },
            dead,
            () => Effect.void,
          ),
        ),
      ).toMatchObject({ code: "unresolved_resource" })
      expect(yield* SessionHandoffRecovery.held({ db }, "root")).toBe(true)
      yield* db.run(sql`UPDATE runtime_execution SET state = 'completed' WHERE session_id = 'child'`)
      const terminal = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
      yield* SessionHandoffRecovery.reconcileTerminal(
        { db },
        {
          sessionID: "root",
          queueID: "queue",
          userMessageID: "user",
          expectedDescendantDigest: terminal.descendantDigest,
        },
        dead,
        () => Effect.succeed("expired-receipt"),
      )
      expect(yield* SessionHandoffRecovery.held({ db }, "root")).toBe(true)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
      expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
    }),
  )
})

test("startup protects terminal enrolled background descendants without reconstructing their input", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
      yield* db.run(sql`UPDATE runtime_execution SET parent_mode = 'background' WHERE session_id = 'child'`)
      yield* db.run(sql`UPDATE runtime_execution SET state = 'completed' WHERE session_id = 'root'`)
      const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
      yield* SessionHandoffRecovery.installStartupHolds({ db }, "restarted")
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
      expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
    }),
  )
})

test("startup does not install admission holds on a proven-live enrolled owner or child", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
      const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
      const protectedIDs = yield* SessionHandoffRecovery.installStartupHolds({ db }, "second", () =>
        Effect.succeed("live" as const),
      )
      expect(protectedIDs).toEqual(["child", "root"])
      expect(yield* SessionHandoffRecovery.held({ db }, "root")).toBe(false)
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(false)
      expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
    }),
  )
})

test("terminal-root guarded recovery claims only existing children and preserves the terminal root forever", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`UPDATE runtime_execution SET state = 'completed' WHERE session_id = 'root'`)
      const dead = () => Effect.succeed("dead" as const)
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      const root = yield* db.get(sql`SELECT * FROM runtime_execution WHERE session_id = 'root'`)
      const result = yield* SessionHandoffRecovery.claim(
        { db },
        {
          sessionID: "root",
          expectedDescendantDigest: snapshot.descendantDigest,
          children: snapshot.descendants.map(expectation),
          owner: { lineage: "lineage", instance: "restarted" },
        },
        dead,
        () => Effect.succeed("expired-root-receipt"),
      )
      expect(result.root).toBe("expired-root-receipt")
      expect(result.records.map((record) => record.sessionID)).toEqual(["child"])
      expect(result.children).toMatchObject([{ state: "claimed", priorFence: 3, recoveryFence: 4 }])
      expect(yield* db.get(sql`SELECT * FROM runtime_execution WHERE session_id = 'root'`)).toEqual(root)
      expect(
        yield* db.get(sql`SELECT json_extract(data,'$.state.status') AS status FROM part WHERE id = 'task'`),
      ).toEqual({ status: "error" })
    }),
  )
})

for (const state of ["competing", "invalidated"]) {
  test(`startup holds an enrolled ${state} generation with an active Task child`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/recovery.db`, (db) =>
      Effect.gen(function* () {
        yield* seedLinked(db, tmp.path)
        yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
        yield* db.run(sql`UPDATE session_handoff_root SET state = ${state}`)
        const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
        expect(
          yield* SessionHandoffRecovery.installStartupHolds({ db }, "restarted", () => Effect.succeed("dead" as const)),
        ).toEqual(["child", "root"])
        expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
        expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
        yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
        expect(
          yield* SessionHandoffRecovery.installStartupHolds({ db }, "second", () => Effect.succeed("live" as const)),
        ).toEqual(["child", "root"])
        expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toEqual([])
      }),
    )
  })
}

for (const notification of [null, "pending", "delivering", "delivered"]) {
  test(`startup distinguishes terminal completed background children with ${notification} delivery state`, async () => {
    await using tmp = await tmpdir()
    await run(`${tmp.path}/recovery.db`, (db) =>
      Effect.gen(function* () {
        yield* seedLinked(db, tmp.path)
        yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
        yield* db.run(sql`UPDATE runtime_execution SET state = 'completed'`)
        yield* db.run(
          sql`UPDATE runtime_execution SET parent_mode = 'background', parent_notification_state = ${notification} WHERE session_id = 'child'`,
        )
        yield* db.run(sql`UPDATE part SET data = json_set(data,'$.state.status','completed') WHERE id = 'task'`)
        const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
        expect(
          yield* SessionHandoffRecovery.installStartupHolds({ db }, "restarted", () => Effect.succeed("dead" as const)),
        ).toEqual(notification === "delivered" ? [] : ["child", "root"])
        expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(notification !== "delivered")
        expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
        yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
        expect(
          yield* SessionHandoffRecovery.installStartupHolds({ db }, "second", () => Effect.succeed("live" as const)),
        ).toEqual(notification === "delivered" ? [] : ["child", "root"])
        expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toEqual([])
      }),
    )
  })
}

test("startup scopes closed generation holds to its Task links and terminal reconciliation preserves all generation protection", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
      yield* db.run(sql`UPDATE runtime_execution SET state = 'completed' WHERE session_id = 'root'`)
      yield* db.run(sql`UPDATE session_handoff_root SET state = 'competing'`)
      yield* db.run(
        sql`INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id) VALUES ('root','later','terminal','later-queue','later-user','later-enrollment')`,
      )
      yield* db.run(
        sql`INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES ('later-user','root',4,4,'{"role":"user"}')`,
      )
      const dead = () => Effect.succeed("dead" as const)
      yield* SessionHandoffRecovery.installStartupHolds({ db }, "restarted", dead)
      expect(
        yield* db.all(sql`SELECT DISTINCT reservation FROM session_handoff_recovery_hold ORDER BY reservation`),
      ).toEqual([{ reservation: "reservation" }])
      const unresolved = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      expect(
        yield* Effect.flip(
          SessionHandoffRecovery.claim(
            { db },
            {
              sessionID: "root",
              expectedDescendantDigest: unresolved.descendantDigest,
              children: unresolved.descendants.map(expectation),
              owner: { lineage: "lineage", instance: "restarted" },
            },
            dead,
            () => Effect.void,
          ),
        ),
      ).toMatchObject({ code: "stale_context" })
      yield* db.run(sql`UPDATE runtime_execution SET state = 'completed' WHERE session_id = 'child'`)
      yield* db.run(sql`UPDATE session_handoff_root SET state = 'terminal' WHERE reservation = 'reservation'`)
      yield* db.run(
        sql`INSERT INTO session_handoff_recovery_hold (root_session_id,reservation,session_id) VALUES ('root','later','root')`,
      )
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", dead)
      yield* SessionHandoffRecovery.reconcileTerminal(
        { db },
        {
          sessionID: "root",
          queueID: "queue",
          userMessageID: "user",
          expectedDescendantDigest: snapshot.descendantDigest,
        },
        dead,
        () => Effect.void,
      )
      expect(yield* db.all(sql`SELECT reservation,session_id FROM session_handoff_recovery_hold`)).toEqual([
        { reservation: "reservation", session_id: "child" },
        { reservation: "reservation", session_id: "root" },
        { reservation: "later", session_id: "root" },
      ])
    }),
  )
})

test("a live child from an older generation prevents disruptive holds on their shared root", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
      yield* db.run(sql`UPDATE session_handoff_root SET state = 'competing'`)
      yield* db.run(
        sql`INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id) VALUES ('root','later','active','later-queue','later-user','later-enrollment')`,
      )
      const before = yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)
      expect(
        yield* SessionHandoffRecovery.installStartupHolds({ db }, "second", (id) =>
          Effect.succeed(id === "child" ? ("live" as const) : ("dead" as const)),
        ),
      ).toEqual(["child", "root"])
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toEqual([])
      expect(yield* db.all(sql`SELECT * FROM runtime_execution ORDER BY session_id`)).toEqual(before)
    }),
  )
})

test("startup probes shared owners once before installing generation holds, but rechecks on the next pass", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
      yield* db.run(sql`INSERT INTO session_handoff_root
        (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
        VALUES ('root','later','active','later-queue','later-user','later-enrollment')`)
      const verified: string[] = []
      const install = (child: "live" | "dead") =>
        SessionHandoffRecovery.installStartupHolds({ db }, "second", (id) =>
          Effect.sync(() => {
            verified.push(id)
            return id === "child" ? child : "dead"
          }),
        )

      expect(yield* install("live")).toEqual(["child", "root"])
      expect(yield* db.all(sql`SELECT * FROM session_handoff_recovery_hold`)).toEqual([])
      expect(verified).toEqual(["child", "root"])

      verified.length = 0
      expect(yield* install("dead")).toEqual(["child", "root"])
      expect(
        yield* db.all(sql`SELECT reservation, session_id FROM session_handoff_recovery_hold ORDER BY 1, 2`),
      ).toEqual([
        { reservation: "later", session_id: "root" },
        { reservation: "reservation", session_id: "child" },
        { reservation: "reservation", session_id: "root" },
      ])
      expect(verified).toEqual(["child", "root"])
    }),
  )
})

test("startup holds a terminal tree for interrupted tools spelled with escaped JSON", async () => {
  await using tmp = await tmpdir()
  await run(`${tmp.path}/recovery.db`, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path)
      yield* db.run(sql`DELETE FROM session_handoff_recovery_hold`)
      yield* db.run(sql`UPDATE runtime_execution SET state='completed'`)
      yield* db.run(sql`UPDATE session_handoff_root SET state='terminal'`)
      yield* db.run(sql`UPDATE part SET data=json_set(data,'$.state.status','completed') WHERE id='task'`)
      yield* db.run(sql`INSERT INTO part (id,message_id,session_id,time_created,time_updated,data)
        VALUES ('escaped','assistant','root',3,3,${String.raw`{"type":"\u0074ool","state":{"status":"running"}}`})`)

      expect(yield* SessionHandoffRecovery.installStartupHolds({ db }, "second")).toEqual(["child", "root"])
      expect(yield* SessionHandoffRecovery.held({ db }, "child")).toBe(true)
    }),
  )
})

test("retained action closure survives reopened SQLite and later reused child metadata without live inference", async () => {
  await using tmp = await tmpdir()
  const filename = `${tmp.path}/history.db`
  const key = { sessionID: "root", queueID: "queue", userMessageID: "user" }
  const saved = await run(filename, (db) =>
    Effect.gen(function* () {
      yield* seedLinked(db, tmp.path, "")
      yield* SessionHandoffStore.persistAction(
        { db },
        {
          ...key,
          directory: tmp.path,
          baselineSelection: { providerID: "synthetic", modelID: "reviewer", variant: "max" },
          createdAt: 1,
        },
      )
      const snapshot = yield* SessionHandoffRecovery.inspect({ db }, "root", () => Effect.succeed("dead" as const))
      yield* SessionHandoffRecovery.captureCurrent({ db }, "child", () => Effect.succeed("dead" as const))
      expect(yield* SessionHandoffRecovery.retained({ db }, key)).toEqual(snapshot)
      yield* SessionHandoffRecovery.retain({ db }, key, snapshot)
      expect(yield* db.all(sql`SELECT revision FROM session_handoff_recovery_history`)).toEqual([{ revision: 0 }])
      return snapshot
    }),
  )
  await run(filename, (db) =>
    Effect.gen(function* () {
      yield* db.run(sql`UPDATE session SET metadata='{}',agent='different',permission='[]' WHERE id='child'`)
      yield* db.run(
        sql`UPDATE runtime_execution SET fence=fence+10,parent_call_id='later-call' WHERE session_id='child'`,
      )
      yield* db.run(sql`UPDATE part SET data='{"type":"text","text":"later content"}' WHERE id='child-text'`)
      expect(yield* SessionHandoffRecovery.retained({ db }, key)).toEqual(saved)
      expect(yield* SessionHandoffRecovery.retained({ db }, { ...key, userMessageID: "other" })).toBeUndefined()
      expect(yield* SessionHandoffRecovery.retained({ db }, { ...key, queueID: "other" })).toBeUndefined()
      yield* db.run(
        sql`INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id) VALUES ('root','next','active','future-queue','future-user')`,
      )
      yield* SessionHandoffRecovery.captureCurrent({ db }, "child", () => Effect.succeed("dead" as const))
      expect(yield* SessionHandoffRecovery.retained({ db }, key)).toEqual(saved)
      expect(yield* SessionHandoffRecovery.retain({ db }, key, saved).pipe(Effect.flip)).toMatchObject({
        code: "stale_context",
      })
      for (const query of [
        sql`DELETE FROM session_handoff_recovery_history`,
        sql`UPDATE session_handoff_recovery_history SET data='{}'`,
        sql`INSERT OR REPLACE INTO session_handoff_recovery_history SELECT * FROM session_handoff_recovery_history`,
      ])
        expect(yield* db.run(query).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
    }),
  )
})
