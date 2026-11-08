import { expect } from "bun:test"
import { Effect, Exit } from "effect"
import { eq, sql } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "@opencode/core/database/database"
import { ProjectTable } from "@opencode/core/project/sql"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionStore } from "@opencode/core/session/store"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionQueueMigration } from "@opencode/core/session/queue-migration"
import { SessionQueueImportTable } from "@opencode/core/session/queue.sql"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, SessionStore.node])))
const scope = {
  sessionID: SessionSchema.ID.make("ses_legacy_queue"),
  projectID: Project.ID.global,
  directory: "/synthetic-queue",
}
const item = {
  kind: "prompt",
  body: "fixture",
  info: { agent: "build", model: { providerID: "fixture", modelID: "fixture" }, variant: "default" },
  parts: [{ type: "text", text: "fixture", id: "old-part", sessionID: "old-session", messageID: "old-message" }],
}
const setup = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: scope.projectID, worktree: AbsolutePath.make(scope.directory), sandboxes: [] })
  yield* db.insert(SessionTable).values({
    id: scope.sessionID,
    project_id: scope.projectID,
    directory: scope.directory,
    slug: "fixture",
    version: "fixture",
  })
  const directory = yield* tmpdirScoped()
  const file = SessionQueueMigration.storagePath(directory.path, scope.projectID)
  return {
    db,
    directory,
    file,
    migrate: SessionQueueMigration.make(db, directory.path),
    queue: SessionQueueStore.make(db),
  }
})

it.live("queue invalidations follow the outer commit only, never rolled-back changes or exact retries", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const notifications: number[] = []
    const queue = SessionQueueStore.make(fixture.db, (_sessionID, revision) =>
      Effect.sync(() => {
        notifications.push(revision)
      }),
    )
    const payload = SessionQueueMigration.payload(item)
    if (!payload) return yield* Effect.die("Fixture payload invalid")
    const failed = yield* fixture.db
      .transaction(() =>
        Effect.gen(function* () {
          yield* queue.submit(scope, { id: "rolled-back", payload })
          expect(notifications).toEqual([])
          return yield* Effect.fail("synthetic rollback")
        }),
      )
      .pipe(Effect.exit)
    expect(Exit.isFailure(failed)).toBe(true)
    expect(notifications).toEqual([])
    expect((yield* queue.snapshot(scope)).items).toEqual([])
    yield* queue.submit(scope, { id: "committed", payload })
    expect(notifications).toEqual([1])
    yield* queue.submit(scope, { id: "committed", payload })
    yield* queue.update(scope, { revision: 1, mutation: { action: "pause", paused: false } })
    expect(notifications).toEqual([1])
  }),
)

it.live("imports distinct ordered entries once, blocks dispatch, preserves bytes and tombstones across reruns", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const source = JSON.stringify({
      version: 1,
      projectID: scope.projectID,
      sessions: { [scope.sessionID]: { stopped: true, items: [item, item], hidden: [] } },
    })
    yield* Effect.promise(() => Bun.write(fixture.file, source))
    yield* Effect.all(
      Array.from({ length: 8 }, () => fixture.migrate(scope)),
      { concurrency: "unbounded" },
    )
    const snapshot = yield* fixture.queue.snapshot(scope)
    expect(snapshot.items).toHaveLength(2)
    expect(new Set(snapshot.items.map((entry) => entry.id)).size).toBe(2)
    expect(snapshot.items.map((entry) => entry.position)).toEqual([0, 1])
    expect(snapshot).toMatchObject({
      paused: true,
      blocked: true,
      legacyImport: { status: "completed", diagnostics: [] },
    })
    expect(snapshot.items[0].payload).toMatchObject({ text: "fixture", model: { id: "fixture", variant: "default" } })
    yield* fixture.queue.update(scope, { revision: snapshot.revision, mutation: { action: "clear" } })
    yield* fixture.migrate(scope)
    expect((yield* fixture.queue.snapshot(scope)).items).toEqual([])
    expect(yield* Effect.promise(() => Bun.file(fixture.file).text())).toBe(source)
  }),
)

it.live(
  "translates all plugin operation kinds and captured prompt parts without retaining old identities or replaying a failed transaction",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const prompt = {
        ...item,
        system: "captured system",
        format: { type: "json_schema", schema: { type: "object" } },
        tools: { read: false },
        parts: [
          ...item.parts,
          { type: "file", url: "file:///synthetic.txt", filename: "attachment.txt", id: "old-file" },
          { type: "agent", name: "explore" },
          {
            type: "subtask",
            agent: "explore",
            prompt: "inspect",
            description: "fixture",
            model: { providerID: "fixture", modelID: "child" },
          },
        ],
      }
      const source = JSON.stringify({
        version: 1,
        projectID: scope.projectID,
        sessions: {
          [scope.sessionID]: {
            stopped: false,
            items: [
              prompt,
              {
                kind: "command",
                source: "/review arg",
                cmd: "review",
                args: "arg",
                files: [{ type: "file", url: "file:///command.txt" }],
                info: item.info,
              },
              { kind: "shell", source: "!fixture", shell: "fixture", info: item.info },
              { kind: "compact", source: "/compact", info: item.info },
            ],
            hidden: [],
          },
        },
      })
      yield* Effect.promise(() => Bun.write(fixture.file, source))
      const failed = yield* fixture.db
        .transaction(() => fixture.migrate(scope).pipe(Effect.andThen(Effect.fail("rollback import"))))
        .pipe(Effect.exit)
      expect(Exit.isFailure(failed)).toBe(true)
      expect((yield* fixture.queue.snapshot(scope)).items).toEqual([])
      expect(yield* fixture.db.select().from(SessionQueueImportTable)).toEqual([])
      yield* fixture.migrate(scope)
      const snapshot = yield* fixture.queue.snapshot(scope)
      expect(snapshot).toMatchObject({ paused: false, blocked: true, legacyImport: { status: "completed" } })
      expect(snapshot.items.map((entry) => entry.payload.kind)).toEqual(["prompt", "command", "shell", "compact"])
      expect(snapshot.items[0].payload).toMatchObject({
        text: "fixture",
        system: "captured system",
        format: prompt.format,
        tools: prompt.tools,
        files: [{ uri: "file:///synthetic.txt", name: "attachment.txt" }],
        agents: [{ name: "explore" }],
        subtasks: [{ agent: "explore", prompt: "inspect", model: { providerID: "fixture", id: "child" } }],
      })
      expect(snapshot.items[1].payload).toMatchObject({
        command: "review",
        arguments: "arg",
        files: [{ uri: "file:///command.txt" }],
      })
      expect(JSON.stringify(snapshot.items.map((entry) => entry.payload))).not.toContain("old-")
      expect(yield* Effect.promise(() => Bun.file(fixture.file).text())).toBe(source)
    }),
)

it.live(
  "invalid and unresolved imports retain durable diagnostics without pretending completion; archived backlog is inert",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* Effect.promise(() => Bun.write(fixture.file, "{invalid"))
      yield* fixture.migrate(scope)
      expect((yield* fixture.queue.snapshot(scope)).legacyImport?.status).toBe("invalid")
      yield* Effect.promise(() =>
        Bun.write(
          fixture.file,
          JSON.stringify({
            version: 1,
            projectID: scope.projectID,
            sessions: {
              [scope.sessionID]: {
                stopped: false,
                items: [
                  item,
                  { ...item, parts: [{ type: "unrecognized" }] },
                  { ...item, parts: [{ type: "file", url: "blob:expired" }] },
                ],
                hidden: [],
              },
            },
          }),
        ),
      )
      yield* fixture.migrate(scope)
      const partial = yield* fixture.queue.snapshot(scope)
      expect(partial.items).toHaveLength(1)
      expect(partial.legacyImport?.status).toBe("partial")
      expect(partial.legacyImport?.diagnostics[0]).toContain("Unresolved item 1")
      yield* fixture.migrate(scope)
      expect((yield* fixture.queue.snapshot(scope)).revision).toBe(partial.revision)
      yield* fixture.db.update(SessionTable).set({ time_archived: 1 }).where(eq(SessionTable.id, scope.sessionID))
      yield* fixture.db.delete(SessionQueueImportTable)
      yield* fixture.migrate(scope)
      const archived = yield* fixture.db.select().from(SessionQueueImportTable).get()
      expect(archived?.diagnostics.join(" ")).toContain("Archived backlog skipped")
    }),
)

it.live(
  "verifies legacy identities before pagination and model/retained-tail history, preserving ordinary lookalikes and source rows",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const ids = ["msg_real_before", "msg_placeholder", "msg_real_after"].map((id) => SessionMessage.ID.make(id))
      yield* fixture.db.run(sql`CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT)`)
      yield* fixture.db.run(sql`CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,data TEXT)`)
      yield* Effect.forEach(ids, (id, index) =>
        Effect.gen(function* () {
          yield* fixture.db.run(
            sql`INSERT INTO message VALUES(${id},${scope.sessionID},${JSON.stringify({ role: "user" })})`,
          )
          yield* fixture.db.run(
            sql`INSERT INTO part VALUES(${`part-${index}`},${id},${scope.sessionID},${JSON.stringify({ type: "text", text: index === 1 ? "" : "[Queued message]", synthetic: index === 1, ignored: index === 1 })})`,
          )
          yield* fixture.db.insert(SessionMessageTable).values({
            id,
            session_id: scope.sessionID,
            type: "user",
            seq: index,
            data: { text: index === 1 ? "" : "[Queued message]", time: { created: index } },
          })
        }),
      )
      yield* Effect.promise(() =>
        Bun.write(
          fixture.file,
          JSON.stringify({
            version: 1,
            projectID: scope.projectID,
            sessions: {
              [scope.sessionID]: { stopped: false, items: [], hidden: [...ids, "msg_foreign", "msg_missing"] },
            },
          }),
        ),
      )
      yield* fixture.migrate(scope)
      const sessions = yield* SessionStore.Service
      expect(
        (yield* sessions.messages({ sessionID: scope.sessionID, order: "asc", limit: 2 })).map((message) => message.id),
      ).toEqual([ids[0], ids[2]])
      expect(
        (yield* sessions.messages({
          sessionID: scope.sessionID,
          order: "asc",
          cursor: { id: ids[0], direction: "next" },
          limit: 1,
        })).map((message) => message.id),
      ).toEqual([ids[2]])
      expect((yield* SessionHistory.load(fixture.db, scope.sessionID, "local")).map((message) => message.id)).toEqual([
        ids[0],
        ids[2],
      ])
      const compactID = SessionMessage.ID.make("msg_legacy_compact")
      yield* fixture.db.insert(SessionMessageTable).values({
        id: compactID,
        session_id: scope.sessionID,
        seq: 3,
        type: "compaction",
        data: {
          status: "completed",
          reason: "manual",
          summary: "summary",
          metadata: { keepID: ids[0] },
          time: { created: 3 },
        },
      })
      const history = yield* SessionHistory.load(fixture.db, scope.sessionID, "latest")
      expect(history[0]).toMatchObject({
        id: compactID,
        metadata: { keepID: ids[0], recent: "[User]: [Queued message]\n\n[User]: [Queued message]" },
      })
      expect(yield* fixture.db.all(sql`SELECT id FROM message`)).toHaveLength(3)
      expect(yield* fixture.db.select().from(SessionMessageTable)).toHaveLength(4)
    }),
)

it.live("only complete legacy placeholder part sets are excluded before native pagination and model history", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const sentinel = JSON.stringify({ type: "text", text: "", synthetic: true, ignored: true })
    const cases = [
      { id: "msg_zero_parts", hidden: true, parts: [] },
      { id: "msg_exact_sentinel", hidden: true, parts: [sentinel] },
      { id: "msg_all_sentinels", hidden: true, parts: [sentinel, sentinel] },
      { id: "msg_mixed_text", hidden: false, parts: [sentinel, JSON.stringify({ type: "text", text: "Real text" })] },
      {
        id: "msg_mixed_file",
        hidden: false,
        parts: [sentinel, JSON.stringify({ type: "file", url: "file:///kept.txt", mime: "text/plain" })],
      },
      {
        id: "msg_nonempty_sentinel",
        hidden: false,
        parts: [JSON.stringify({ type: "text", text: "Real text", synthetic: true, ignored: true })],
      },
      {
        id: "msg_flag_lookalike",
        hidden: false,
        parts: [JSON.stringify({ type: "text", text: "", synthetic: true, ignored: false })],
      },
      {
        id: "msg_numeric_flags",
        hidden: false,
        parts: [JSON.stringify({ type: "text", text: "", synthetic: 1, ignored: 1 })],
      },
      {
        id: "msg_missing_flag",
        hidden: false,
        parts: [sentinel, JSON.stringify({ type: "text", text: "", synthetic: true })],
      },
      {
        id: "msg_unknown_part",
        hidden: false,
        parts: [sentinel, JSON.stringify({ type: "future-part", content: "Keep unknown content" })],
      },
      { id: "msg_null_part", hidden: false, parts: [sentinel, "null"] },
      { id: "msg_invalid_part", hidden: false, parts: [sentinel, "{invalid-json"] },
      { id: "msg_invalid_only", hidden: false, parts: ["{invalid-json"] },
      { id: "msg_foreign_part", hidden: false, parts: [sentinel] },
    ].map((entry) => ({ ...entry, id: SessionMessage.ID.make(entry.id) }))
    yield* fixture.db.run(sql`CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT)`)
    yield* fixture.db.run(sql`CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,data TEXT)`)
    yield* Effect.forEach(cases, (entry, seq) =>
      Effect.gen(function* () {
        yield* fixture.db.run(sql`INSERT INTO message VALUES(${entry.id},${scope.sessionID},'{"role":"user"}')`)
        yield* Effect.forEach(entry.parts, (data, index) =>
          fixture.db.run(
            sql`INSERT INTO part VALUES(${`${entry.id}-${index}`},${entry.id},${entry.id === "msg_foreign_part" ? "ses_other" : scope.sessionID},${data})`,
          ),
        )
        yield* fixture.db.insert(SessionMessageTable).values({
          id: entry.id,
          session_id: scope.sessionID,
          seq,
          type: "user",
          data: { text: entry.hidden ? "" : `Preserve ${entry.id}`, time: { created: seq } },
        })
      }),
    )
    const source =
      JSON.stringify(
        {
          version: 1,
          projectID: scope.projectID,
          sessions: {
            [scope.sessionID]: { stopped: false, items: [], hidden: cases.map((entry) => entry.id) },
          },
        },
        null,
        2,
      ) + "\n"
    yield* Effect.promise(() => Bun.write(fixture.file, source))
    const messages = yield* fixture.db.all(sql`SELECT * FROM message ORDER BY id`)
    const parts = yield* fixture.db.all(sql`SELECT * FROM part ORDER BY id`)
    const native = yield* fixture.db.select().from(SessionMessageTable).orderBy(SessionMessageTable.seq)
    yield* fixture.migrate(scope)
    const kept = cases.filter((entry) => !entry.hidden).map((entry) => entry.id)
    expect((yield* fixture.db.select().from(SessionQueueImportTable).get())?.hidden).toEqual(
      cases.filter((entry) => entry.hidden).map((entry) => entry.id),
    )
    const sessions = yield* SessionStore.Service
    expect(
      (yield* sessions.messages({ sessionID: scope.sessionID, order: "asc", limit: 2 })).map((message) => message.id),
    ).toEqual(kept.slice(0, 2))
    expect(
      (yield* sessions.messages({
        sessionID: scope.sessionID,
        order: "asc",
        limit: 2,
        cursor: { id: kept[0], direction: "next" },
      })).map((message) => message.id),
    ).toEqual(kept.slice(1, 3))
    expect((yield* SessionHistory.load(fixture.db, scope.sessionID, "local")).map((message) => message.id)).toEqual(
      kept,
    )
    expect(yield* fixture.db.all(sql`SELECT * FROM message ORDER BY id`)).toEqual(messages)
    expect(yield* fixture.db.all(sql`SELECT * FROM part ORDER BY id`)).toEqual(parts)
    expect(yield* fixture.db.select().from(SessionMessageTable).orderBy(SessionMessageTable.seq)).toEqual(native)
    expect(yield* Effect.promise(() => Bun.file(fixture.file).text())).toBe(source)
  }),
)

it.live("firstUserMessage as the first history reader imports verified placeholders before choosing title input", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const hidden = SessionMessage.ID.make("msg_title_placeholder")
    const real = SessionMessage.ID.make("msg_title_real")
    yield* fixture.db.run(sql`CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,data TEXT)`)
    yield* fixture.db.run(sql`CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,data TEXT)`)
    yield* fixture.db.run(sql`INSERT INTO message VALUES(${hidden},${scope.sessionID},'{"role":"user"}')`)
    yield* fixture.db.run(
      sql`INSERT INTO part VALUES('title-sentinel',${hidden},${scope.sessionID},'{"type":"text","text":"","synthetic":true,"ignored":true}')`,
    )
    yield* fixture.db.insert(SessionMessageTable).values([
      { id: hidden, session_id: scope.sessionID, seq: 0, type: "user", data: { text: "", time: { created: 0 } } },
      {
        id: real,
        session_id: scope.sessionID,
        seq: 1,
        type: "user",
        data: { text: "Actual first request", time: { created: 1 } },
      },
    ])
    const source = JSON.stringify({
      version: 1,
      projectID: scope.projectID,
      sessions: {
        [scope.sessionID]: { stopped: false, items: [], hidden: [hidden] },
      },
    })
    yield* Effect.promise(() => Bun.write(fixture.file, source))
    const sessions = yield* SessionStore.Service
    expect(yield* sessions.get(scope.sessionID)).toBeDefined()
    expect(yield* fixture.db.select().from(SessionQueueImportTable)).toEqual([])
    expect(
      yield* SessionHistory.firstUserMessage(fixture.db, scope.sessionID).pipe(
        Effect.provideService(Global.Service, Global.make({ data: fixture.directory.path })),
      ),
    ).toEqual({ id: real, text: "Actual first request" })
    expect((yield* fixture.db.select().from(SessionQueueImportTable).get())?.hidden).toEqual([hidden])
    expect(yield* fixture.db.select().from(SessionMessageTable)).toHaveLength(2)
    expect(yield* fixture.db.all(sql`SELECT * FROM message`)).toHaveLength(1)
    expect(yield* fixture.db.all(sql`SELECT * FROM part`)).toHaveLength(1)
    expect(yield* Effect.promise(() => Bun.file(fixture.file).text())).toBe(source)
  }),
)
