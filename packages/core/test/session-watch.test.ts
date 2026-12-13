import { expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionInboxTable } from "@opencode/core/session/sql"
import { SessionWatch } from "@opencode/core/session/watch"
import { SessionWatchNoticeTable, type WatchEvent } from "@opencode/core/session/watch.sql"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"

const it = testEffect(TestDatabase.layer)
const ownerID = SessionSchema.ID.make("ses_owner")
const sessionID = SessionSchema.ID.make("ses_source")
const other = SessionSchema.ID.make("ses_other")
const input = { ownerID, sessionID, destinationID: ownerID, scope: "synthetic" }
const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db.run(sql`INSERT INTO project (id, worktree, time_created, time_updated, time_active, sandboxes)
    VALUES ('watch', '/watch', 1, 1, 1, '[]')`)
  for (const id of [ownerID, sessionID, other])
    yield* db.run(sql`INSERT INTO session_v2 (id, project_id, slug, directory, version, time_created, time_updated)
      VALUES (${id}, 'watch', 'watch', '/watch', 'test', 1, 1)`)
  const capture = (executionID: string, event: WatchEvent = "completed") =>
    db.transaction(() => SessionWatch.capture(db, { sessionID, executionID, event }))
  const inspect = (watchID: string, after?: string) =>
    SessionWatch.manage(db, { ownerID, action: "inspect", watchID, after })
  return { db, capture, inspect }
})

it.effect("excludes terminal history at registration, even on first replay after migration", () =>
  Effect.gen(function* () {
    const { db, capture, inspect } = yield* setup
    yield* db.run(sql`INSERT INTO session_execution (session_id, id, lineage, owner, fence, desired_active, state, directory)
    VALUES (${sessionID}, 'old', 'test', 'test', 1, 0, 'completed', '/watch')`)
    const watch = yield* SessionWatch.create(db, input)
    yield* capture("old")
    expect((yield* inspect(watch.id)).notices).toEqual([])
    yield* capture("new", "failed")
    expect((yield* inspect(watch.id)).notices).toMatchObject([
      { execution_id: "new", event: "failed", state: "pending" },
    ])
  }),
)

it.effect("pins once to a running execution rather than a replacement", () =>
  Effect.gen(function* () {
    const { db, capture, inspect } = yield* setup
    yield* db.run(sql`INSERT INTO session_execution (session_id, id, lineage, owner, fence, desired_active, state, directory)
    VALUES (${sessionID}, 'current', 'test', 'test', 1, 1, 'active', '/watch')`)
    const watch = yield* SessionWatch.create(db, input)
    yield* capture("replacement")
    yield* capture("current", "cancelled")
    expect((yield* inspect(watch.id)).notices).toMatchObject([{ execution_id: "current", event: "cancelled" }])
  }),
)

it.effect("rolls back with the writer and records each eligible phase once across two replays", () =>
  Effect.gen(function* () {
    const { db, capture, inspect } = yield* setup
    yield* capture("history")
    const watch = yield* SessionWatch.create(db, {
      ...input,
      events: ["completed", "idle"],
      mode: "persistent",
      delivery: "record",
      limit: 2,
    })
    const failed = yield* Effect.flip(
      db.transaction(() =>
        SessionWatch.capture(db, { sessionID, executionID: "run", event: "completed" }).pipe(
          Effect.andThen(Effect.fail("abort")),
        ),
      ),
    )
    expect(failed).toBe("abort")
    expect((yield* inspect(watch.id)).notices).toEqual([])
    for (let i = 0; i < 3; i++) {
      yield* capture("history")
      yield* capture("run")
      yield* capture("run", "idle")
    }
    yield* capture("later")
    const result = yield* inspect(watch.id)
    expect(result.watch).toMatchObject({ status: "exhausted", captured: 2 })
    expect(result.notices).toMatchObject([
      { source_id: sessionID, destination_id: ownerID, state: "recorded", execution_id: "run", event: "completed" },
      { state: "recorded", execution_id: "run", event: "idle" },
    ])
    expect((yield* inspect(watch.id, result.notices?.[0]?.id)).notices).toEqual(result.notices?.slice(1))
    expect(yield* db.select().from(SessionInboxTable)).toEqual([])
  }),
)

it.effect("only the owner can revoke pending work, not accepted work or its provenance", () =>
  Effect.gen(function* () {
    const { db, capture, inspect } = yield* setup
    const request = { ...input, mode: "persistent", requestID: "key" } as const
    const watch = yield* SessionWatch.create(db, request)
    expect((yield* SessionWatch.create(db, { ...request, events: ["failed", "completed", "cancelled"] })).id).toBe(
      watch.id,
    )
    expect(yield* Effect.flip(SessionWatch.create(db, { ...request, scope: "changed" }))).toHaveProperty(
      "message",
      expect.stringContaining("reused"),
    )
    yield* capture("first")
    yield* db.run(
      sql`UPDATE session_watch_notice SET state = 'accepted', message_id = 'msg_bound' WHERE watch_id = ${watch.id}`,
    )
    yield* capture("second")
    const cancel = { ownerID, action: "cancel", watchID: watch.id } as const
    for (const action of ["inspect", "cancel"] as const)
      expect(yield* Effect.flip(SessionWatch.manage(db, { ...cancel, action, ownerID: other }))).toHaveProperty(
        "message",
        "Watch not found for this owner",
      )
    yield* SessionWatch.manage(db, cancel)
    yield* capture("third")
    expect((yield* SessionWatch.create(db, request)).status).toBe("cancelled")
    expect((yield* inspect(watch.id)).notices).toMatchObject([
      { execution_id: "first", state: "accepted", message_id: "msg_bound" },
      { execution_id: "second", state: "cancelled", message_id: null },
    ])
  }),
)

it.effect("rejects self edges and transitive auto cycles but permits record edges", () =>
  Effect.gen(function* () {
    const { db } = yield* setup
    yield* SessionWatch.create(db, input)
    yield* SessionWatch.create(db, { ...input, sessionID: ownerID, destinationID: other })
    const reverse = { ...input, sessionID: other, destinationID: sessionID }
    expect(yield* Effect.flip(SessionWatch.create(db, reverse))).toHaveProperty(
      "message",
      expect.stringContaining("cycle"),
    )
    yield* SessionWatch.create(db, { ...reverse, delivery: "record" })
    expect(
      yield* Effect.flip(SessionWatch.create(db, { ...input, destinationID: sessionID, delivery: "record" })),
    ).toHaveProperty("message", expect.stringContaining("itself"))
  }),
)

it.effect("bounds retained watches and unresolved auto work independently", () =>
  Effect.gen(function* () {
    const { db, capture } = yield* setup
    for (let i = 0; i < 64; i++) yield* SessionWatch.create(db, input)
    expect(yield* Effect.flip(SessionWatch.create(db, input))).toHaveProperty(
      "message",
      expect.stringContaining("retention"),
    )
    const overflow = yield* SessionWatch.create(db, { ...input, ownerID: other })
    yield* capture("run")
    const result = yield* SessionWatch.manage(db, { ownerID: other, action: "inspect", watchID: overflow.id })
    expect(result.watch).toMatchObject({ status: "exhausted", captured: 0 })
    expect(
      yield* db.select().from(SessionWatchNoticeTable).where(eq(SessionWatchNoticeTable.state, "pending")),
    ).toHaveLength(64)
  }),
)
