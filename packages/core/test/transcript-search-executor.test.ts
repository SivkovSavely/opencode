import { expect, test } from "bun:test"
import { Database as SQLite } from "bun:sqlite"
import { Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import path from "node:path"
import { Database } from "../src/database/database"
import { executor, JobError } from "../src/session/transcript-search-executor"
import { TranscriptSearchService } from "../src/session/transcript-search-service"
import { TranscriptSearch } from "../src/session/transcript-search"
import { tmpdir } from "./fixture/tmpdir"

const query = { kind: "search", input: { query: "executor needle" } } as const

test("executor cancels queued and running reads without exceeding its reader slots", async () => {
  await using tmp = await tmpdir()
  const filename = path.join(tmp.path, "transcript.sqlite")
  await prepare(filename)
  using db = new SQLite(filename)
  installGate(db)
  const reports: Array<{ id: number; executionMs: number; outcome: string }> = []
  const pool = executor(filename, (event) => reports.push(event))
  const first = new AbortController()
  const second = new AbortController()
  const a = pool.run(query, first.signal)
  const b = pool.run(query, second.signal)
  const isSettled = settled(a, b)
  const pinned = await waitForPinnedReader(db, isSettled)
  expect(pinned.log).toBeGreaterThan(pinned.checkpointed)

  const queued = new AbortController()
  const c = pool.run(query, queued.signal)
  queued.abort()
  await expect(c).rejects.toMatchObject({ reason: "cancelled" })

  db.run("UPDATE project SET time_updated = time_updated + 1 WHERE id = 'project'")
  expect(
    db.query<{ time_updated: number }, []>("SELECT time_updated FROM project WHERE id = 'project'").get()!.time_updated,
  ).toBe(2)
  db.run("UPDATE executor_probe SET marker = marker + 1")
  expect(
    db.query<{ busy: number; log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(PASSIVE)").get()!.log,
  ).toBeGreaterThan(0)
  first.abort()
  first.abort()
  await expect(a).rejects.toMatchObject({ reason: "cancelled" })
  second.abort()
  await expect(b).rejects.toMatchObject({ reason: "cancelled" })
  await pool.close()
  expect(reports.filter((event) => event.outcome === "cancelled")).toHaveLength(3)
  expect(reports.find((event) => event.id === 3)).toMatchObject({ executionMs: 0, outcome: "cancelled" })
  expect(reports.find((event) => event.id === 1)!.executionMs).toBeGreaterThan(0)
  expect(reports.find((event) => event.id === 2)!.executionMs).toBeGreaterThan(0)
  db.run("UPDATE executor_probe SET steps = 0")
  await expect(search(filename)).resolves.toMatchObject({
    data: { hits: [expect.objectContaining({ excerpt: "executor needle" })] },
  })
}, 15_000)

test("executor times out a pinned SQLite reader, releases its slot, and serves the next request", async () => {
  await using tmp = await tmpdir()
  const filename = path.join(tmp.path, "transcript.sqlite")
  await prepare(filename)
  using db = new SQLite(filename)
  installGate(db)
  const outcomes: string[] = []
  const pool = executor(filename, (event) => outcomes.push(event.outcome))
  const pending = pool.run(query, new AbortController().signal)
  const isSettled = settled(pending)
  const pinned = await waitForPinnedReader(db, isSettled)
  expect(pinned.log).toBeGreaterThan(pinned.checkpointed)
  await expect(pending).rejects.toMatchObject({ reason: "timeout" })
  expect(outcomes).toEqual(["timeout"])
  await truncateWal(db)
  db.run("UPDATE executor_probe SET steps = 0")
  await expect(pool.run(query, new AbortController().signal)).resolves.toMatchObject({
    data: { hits: [expect.objectContaining({ excerpt: "executor needle" })] },
  })
  await pool.close()
}, 15_000)

test("executor recovers on the same pool after a missing database is created", async () => {
  await using tmp = await tmpdir()
  const filename = path.join(tmp.path, "created-later.sqlite")
  const pool = executor(filename, () => {})
  await expect(pool.run(query, new AbortController().signal)).rejects.toMatchObject({ reason: "failed" })
  await prepare(filename)
  await expect(pool.run(query, new AbortController().signal)).resolves.toMatchObject({
    data: { hits: [expect.objectContaining({ excerpt: "executor needle" })] },
  })
  await pool.close()
})

test("executor shutdown reaps active readers and a separate client remains usable", async () => {
  await using tmp = await tmpdir()
  const filename = path.join(tmp.path, "transcript.sqlite")
  await prepare(filename)
  using db = new SQLite(filename)
  installGate(db)
  const pool = executor(filename, () => {})
  const a = pool.run(query, new AbortController().signal)
  const b = pool.run(query, new AbortController().signal)
  await waitForPinnedReader(db, settled(a, b))

  const otherFilename = path.join(tmp.path, "independent.sqlite")
  await prepare(otherFilename)
  await expect(search(otherFilename)).resolves.toMatchObject({
    data: { hits: [expect.objectContaining({ excerpt: "executor needle" })] },
  })
  await pool.close()
  await expect(a).rejects.toMatchObject({ reason: "cancelled" })
  await expect(b).rejects.toMatchObject({ reason: "cancelled" })
  await truncateWal(db)
}, 15_000)

test("executor resumes bounded indexing of large documents without missing concurrent writes", async () => {
  await using tmp = await tmpdir()
  const filename = path.join(tmp.path, "large-transcript.sqlite")
  await prepareLargeBackfill(filename)
  const pool = executor(filename, () => {})

  const first = (await pool.run({ kind: "index", rows: 1 }, new AbortController().signal)) as {
    data: { ready: boolean; backfillCursor: string }
  }
  expect(first.data.ready).toBe(false)
  expect(first.data.backfillCursor).toBeTruthy()

  using db = new SQLite(filename)
  db.query(
    `INSERT INTO part (id, message_id, session_id, data, time_created, time_updated)
    VALUES (?, 'message', 'session', ?, 2, 2)`,
  ).run("a-concurrent", JSON.stringify({ type: "text", text: "concurrent-write-marker" }))
  db.run("UPDATE project SET time_updated = time_updated + 1 WHERE id = 'project'")
  expect(
    db.query<{ time_updated: number }, []>("SELECT time_updated FROM project WHERE id = 'project'").get()!.time_updated,
  ).toBe(2)

  let state = first.data
  for (let attempt = 0; attempt < 8 && !state.ready; attempt++) {
    const result = (await pool.run({ kind: "index", rows: 1 }, new AbortController().signal)) as {
      data: { ready: boolean; backfillCursor: string }
    }
    expect(result.data.backfillCursor === "" || result.data.backfillCursor > state.backfillCursor).toBe(true)
    state = result.data
  }
  expect(state).toEqual({ ready: true, backfillCursor: "" })

  const large = (await pool.run(
    { kind: "search", input: { query: "bulkmarker", limit: 100 } },
    new AbortController().signal,
  )) as {
    data: { hits: Array<{ messageID: string; truncated: boolean }> }
  }
  expect(large.data.hits).toHaveLength(28)
  expect(large.data.hits.every((hit) => hit.truncated)).toBe(true)
  const concurrent = (await pool.run(
    { kind: "search", input: { query: "concurrent-write-marker" } },
    new AbortController().signal,
  )) as {
    data: { hits: Array<{ partID: string }> }
  }
  expect(concurrent.data.hits.map((hit) => hit.partID)).toEqual(["a-concurrent"])
  await pool.close()
}, 45_000)

for (const source of ["legacy", "durable"] as const) {
  test(`executor advances past a 48 MiB excluded ${source} attachment`, async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "attachment.sqlite")
    await prepare(filename)
    using db = new SQLite(filename)
    db.exec(`
      DROP TRIGGER transcript_search_insert;
      DROP TRIGGER transcript_search_durable_insert;
      DELETE FROM part;
      DELETE FROM transcript_search;
      UPDATE transcript_search_state SET ready = 0, cursor = '';
    `)
    const bytes = "private-payload!".repeat(3 * 1024 * 1024)
    if (source === "legacy") {
      db.query(
        `INSERT INTO part (id,message_id,session_id,data,time_created,time_updated)
        VALUES ('a-file','message','session',?,1,1),
          ('z-text','message','session','{"type":"text","text":"after-attachment-marker"}',2,2)`,
      ).run(JSON.stringify({ type: "file", filename: "public-attachment.pdf", url: `data:image/png;base64,${bytes}` }))
    }
    if (source === "durable") {
      db.query(
        `INSERT INTO session_message (id,session_id,type,seq,data,time_created,time_updated)
        VALUES ('a-file','session','user',1,?,1,1),
          ('z-text','session','user',2,'{"text":"after-attachment-marker"}',2,2)`,
      ).run(JSON.stringify({ text: "", files: [{ name: "public-attachment.pdf", data: bytes }] }))
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* TranscriptSearch.initialize(db)
      }).pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped),
    )
    const pool = executor(filename, () => {})
    try {
      await expect(pool.run({ kind: "index", rows: 1 }, new AbortController().signal)).resolves.toMatchObject({
        data: { ready: expect.any(Boolean), backfillCursor: expect.any(String) },
      })
      expect(
        db.query<{ cursor: string; ready: number }, []>("SELECT cursor, ready FROM transcript_search_state").get(),
      ).not.toEqual({ cursor: "", ready: 0 })
      for (let attempt = 0; attempt < 8; attempt++) {
        const result = (await pool.run({ kind: "index", rows: 1 }, new AbortController().signal)) as {
          data: { ready: boolean }
        }
        if (result.data.ready) break
      }
      expect(db.query("SELECT ready FROM transcript_search_state").get()).toEqual({ ready: 1 })
      await expect(
        pool.run({ kind: "search", input: { query: "after-attachment-marker" } }, new AbortController().signal),
      ).resolves.toMatchObject({ data: { hits: [expect.objectContaining({ excerpt: "after-attachment-marker" })] } })
      await expect(
        pool.run({ kind: "search", input: { query: "public-attachment.pdf" } }, new AbortController().signal),
      ).resolves.toMatchObject({ data: { hits: [expect.objectContaining({ category: "file" })] } })
      const table = source === "legacy" ? "transcript_search" : "transcript_search_v2"
      expect(db.query(`SELECT 1 FROM ${table} WHERE body LIKE '%private-payload!%'`).all()).toEqual([])
    } finally {
      await pool.close()
    }
  }, 15_000)
}

for (const size of [24, 48]) {
  for (const kind of ["text", "tool-input"] as const) {
    test(`executor backfills ${size} MiB durable ${kind} without stalling its cursor`, async () => {
      await using tmp = await tmpdir()
      const filename = path.join(tmp.path, "durable-text.sqlite")
      await prepare(filename)
      using db = new SQLite(filename)
      db.exec(`DROP TRIGGER transcript_search_durable_insert;
      UPDATE transcript_search_state SET ready = 0, cursor = 'durable:';`)
      db.query(
        `INSERT INTO session_message(id,session_id,type,seq,data,time_created,time_updated)
      VALUES ('a-large','session',?,1,?,1,1),
        ('z-small','session','user',2,'{"text":"following-durable-marker"}',2,2)`,
      ).run(
        kind === "text" ? "user" : "assistant",
        JSON.stringify(
          kind === "text"
            ? { text: `durable-prefix-marker ${"x".repeat(size * 1024 * 1024)} durable-tail-marker` }
            : {
                content: [
                  {
                    type: "tool",
                    id: "large-call",
                    name: "read",
                    state: {
                      status: "completed",
                      input: { payload: `durable-prefix-marker ${"x".repeat(size * 1024 * 1024)} durable-tail-marker` },
                      content: [],
                    },
                    time: { completed: 3 },
                  },
                  { type: "text", text: "same-message-marker" },
                ],
              },
        ),
      )
      await Effect.runPromise(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          yield* TranscriptSearch.initialize(db)
        }).pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped),
      )
      const pool = executor(filename, () => {})
      try {
        const result = (await pool.run({ kind: "index", rows: 1 }, new AbortController().signal)) as {
          data: { ready: boolean; backfillCursor: string }
        }
        expect(result.data.ready || result.data.backfillCursor > "durable:").toBe(true)
        if (!result.data.ready) {
          await expect(pool.run({ kind: "index", rows: 1 }, new AbortController().signal)).resolves.toMatchObject({
            data: { ready: true },
          })
        }
        await expect(
          pool.run({ kind: "search", input: { query: "durable-prefix-marker" } }, new AbortController().signal),
        ).resolves.toMatchObject({
          data: {
            hits: [
              expect.objectContaining({
                messageID: "a-large",
                truncated: true,
                offset: kind === "text" ? 0 : "$.state.input.payload: ".length,
              }),
            ],
          },
        })
        await expect(
          pool.run({ kind: "search", input: { query: "following-durable-marker" } }, new AbortController().signal),
        ).resolves.toMatchObject({
          data: { hits: [expect.objectContaining({ messageID: "z-small", truncated: false })] },
        })
        await expect(
          pool.run({ kind: "search", input: { query: "durable-tail-marker" } }, new AbortController().signal),
        ).resolves.toMatchObject({ data: { hits: [] } })
        if (kind === "tool-input") {
          await expect(
            pool.run({ kind: "search", input: { query: "same-message-marker" } }, new AbortController().signal),
          ).resolves.toMatchObject({
            data: { hits: [expect.objectContaining({ partID: "a-large:text:0", truncated: false })] },
          })
        }
        expect(
          db
            .query<
              { bytes: number },
              []
            >("SELECT length(data) AS bytes FROM transcript_search_v2 WHERE message_id = 'a-large'")
            .get()!.bytes,
        ).toBeLessThan(400_000)
      } finally {
        await pool.close()
      }
    }, 15_000)
  }
}

test("index writer deadline releases the lock even while an ordinary write blocks the server timer", async () => {
  await using tmp = await tmpdir()
  const filename = path.join(tmp.path, "writer.sqlite")
  await prepare(filename)
  using db = new SQLite(filename)
  db.exec(`
    UPDATE transcript_search_state SET ready = 0, cursor = '';
    DELETE FROM transcript_search;
    CREATE TRIGGER executor_slow_index BEFORE INSERT ON transcript_search BEGIN
      SELECT count(*) FROM (WITH RECURSIVE ticks(n) AS (
        VALUES (0) UNION ALL SELECT n + 1 FROM ticks WHERE n < 1000000000
      ) SELECT n FROM ticks);
    END;
  `)
  const pool = executor(filename, () => {})
  const pending = pool.run({ kind: "index", rows: 1 }, new AbortController().signal)
  const isSettled = settled(pending)
  try {
    db.exec("PRAGMA busy_timeout = 0")
    const deadline = performance.now() + 2_000
    while (true) {
      try {
        db.run("BEGIN IMMEDIATE")
      } catch (error) {
        if (!(error instanceof Error) || !/database is locked/i.test(error.message)) throw error
        break
      }
      db.run("ROLLBACK")
      if (isSettled() || performance.now() >= deadline) throw new Error("Index child did not acquire the writer lock")
      await Bun.sleep(5)
    }
    db.exec("PRAGMA busy_timeout = 2000")
    const start = performance.now()
    db.exec("UPDATE project SET time_updated = time_updated + 1 WHERE id = 'project'")
    const writeMs = performance.now() - start
    expect(writeMs).toBeLessThan(1_200)
    console.info(`[transcript index] concurrent write released in ${Math.round(writeMs)} ms`)
    await expect(pending).rejects.toMatchObject({ reason: "timeout" })
    expect(db.query("SELECT cursor, ready FROM transcript_search_state").get()).toEqual({ cursor: "", ready: 0 })
    db.exec("DROP TRIGGER executor_slow_index")
    await expect(pool.run({ kind: "index", rows: 1 }, new AbortController().signal)).resolves.toMatchObject({
      data: { ready: true },
    })
  } finally {
    await pool.close()
  }
}, 10_000)

test("transcript search service rejects in-memory execution as unsupported", async () => {
  const program = Effect.gen(function* () {
    const service = yield* TranscriptSearchService.Service
    return yield* service.search({ query: "executor needle" }).pipe(Effect.flip)
  }).pipe(
    Effect.provide(Layer.provide(TranscriptSearchService.layer, Database.layerFromPath(":memory:"))),
    Effect.scoped,
  )
  expect(await Effect.runPromise(program)).toMatchObject(new JobError("unsupported"))
})

async function prepare(filename: string) {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* TranscriptSearch.initialize(db)
      yield* db.run(sql`INSERT INTO project (id, worktree, sandboxes, time_created, time_updated)
        VALUES ('project', '/repo', '[]', 1, 1)`)
      yield* db.run(sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
        VALUES ('session', 'project', 'test', '/repo', 'Executor fixture', '1', 1, 1)`)
      yield* db.run(sql`INSERT INTO message (id, session_id, data, time_created, time_updated)
        VALUES ('message', 'session', '{"role":"assistant","agent":"fixture"}', 1, 1)`)
      yield* db.run(sql`INSERT INTO part (id, message_id, session_id, data, time_created, time_updated)
        VALUES ('part', 'message', 'session', '{"type":"tool","tool":"fixture-tool","state":{"status":"completed","output":"executor needle"}}', 1, 1)`)
      yield* TranscriptSearch.backfill(db, 24)
    }).pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped),
  )
}

async function prepareLargeBackfill(filename: string) {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* db.run(sql`INSERT INTO project (id, worktree, sandboxes, time_created, time_updated)
        VALUES ('project', '/repo', '[]', 1, 1)`)
      yield* db.run(sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
        VALUES ('session', 'project', 'test', '/repo', 'Large executor fixture', '1', 1, 1)`)
      yield* db.run(sql`INSERT INTO message (id, session_id, data, time_created, time_updated)
        VALUES ('message', 'session', '{"role":"assistant","agent":"fixture"}', 1, 1)`)
    }).pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped),
  )
  using db = new SQLite(filename)
  const data = JSON.stringify({ type: "text", text: `bulkmarker ${"x".repeat(400_000)}` })
  const insert = db.query(`INSERT INTO part (id, message_id, session_id, data, time_created, time_updated)
    VALUES (?, 'message', 'session', ?, 1, 1)`)
  db.exec("BEGIN")
  for (let index = 0; index < 28; index++) insert.run(`bulk-${String(index).padStart(3, "0")}`, data)
  db.exec("COMMIT")
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      yield* TranscriptSearch.initialize(db)
    }).pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped),
  )
}

function installGate(db: SQLite) {
  db.exec(`
    CREATE TABLE executor_probe (steps INTEGER NOT NULL, marker INTEGER NOT NULL);
    INSERT INTO executor_probe VALUES (1000000000, 0);
    ALTER TABLE part RENAME TO executor_part;
    CREATE VIEW part AS
      SELECT rowid, id, message_id, session_id, time_created, time_updated,
        CASE WHEN (WITH RECURSIVE ticks(n) AS (
          VALUES (0) UNION ALL SELECT n + 1 FROM ticks WHERE n < (SELECT steps FROM executor_probe)
        ) SELECT count(*) FROM ticks) > 0 THEN data ELSE '{}' END AS data
      FROM executor_part;
  `)
}

async function waitForPinnedReader(
  db: SQLite,
  isSettled: () => boolean,
): Promise<{ busy: number; log: number; checkpointed: number }> {
  const deadline = performance.now() + 5_000
  const checkpoint = db.query<{ busy: number; log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(PASSIVE)")
  while (performance.now() < deadline) {
    if (isSettled()) throw new Error("SQLite child settled before pinning the WAL")
    db.run("UPDATE executor_probe SET marker = marker + 1")
    const state = checkpoint.get()!
    if (state.busy === 0 && state.log > state.checkpointed) return state
    await Bun.sleep(10)
  }
  throw new Error("SQLite reader did not pin the WAL")
}

async function truncateWal(db: SQLite) {
  const checkpoint = db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)")
  const deadline = performance.now() + 2_000
  while (performance.now() < deadline) {
    if (checkpoint.get()?.busy === 0) return
    await Bun.sleep(10)
  }
  throw new Error("SQLite reader still pins WAL after child exit")
}

function settled(...promises: Promise<unknown>[]) {
  const pending = new Set(promises)
  for (const promise of promises)
    promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    )
  return () => pending.size !== promises.length
}

async function search(filename: string) {
  const pool = executor(filename, () => {})
  try {
    return await pool.run(query, new AbortController().signal)
  } finally {
    await pool.close()
  }
}
