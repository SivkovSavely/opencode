import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer, type Scope } from "effect"
import { SqlClient } from "effect/sql"
import { SqlError } from "effect/sql/SqlError"
import { Database } from "@opencode/core/database/database"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { sqliteLayer } from "@opencode/core/database/sqlite.workerd"
import type { DurableObjectStorage } from "@opencode/core/database/sqlite.workerd"
import { makeDurableObjectStorage } from "./fixture/durable-object-storage"
import { tempGlobalLayer } from "./fixture/global"

const run = <A, E>(storage: DurableObjectStorage, effect: Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.provide(sqliteLayer({ storage })), Effect.scoped))

const buildDatabase = Layer.build(Database.layerFromClient)

describe("sqlite.workerd", () => {
  test("executes statements with bindings and maps rows to records", async () => {
    const rows = await run(
      makeDurableObjectStorage(),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`
        yield* sql`INSERT INTO item (id, name) VALUES (${1}, ${"one"}), (${2}, ${"two"})`
        return yield* sql<{ id: number; name: string }>`SELECT id, name FROM item ORDER BY id`
      }),
    )
    expect(rows).toEqual([
      { id: 1, name: "one" },
      { id: 2, name: "two" },
    ])
  })

  test("normalizes ArrayBuffer blob values to Uint8Array", async () => {
    const rows = await run(
      makeDurableObjectStorage(),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE blob (data BLOB NOT NULL)`
        yield* sql`INSERT INTO blob (data) VALUES (${new Uint8Array([1, 2, 3])})`
        return yield* sql<{ data: Uint8Array }>`SELECT data FROM blob`
      }),
    )
    expect(rows[0].data).toBeInstanceOf(Uint8Array)
    expect(Array.from(rows[0].data)).toEqual([1, 2, 3])
  })

  test("withTransaction commits on success and rolls back on failure", async () => {
    const storage = makeDurableObjectStorage()
    const count = await run(
      storage,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE t (value TEXT NOT NULL)`
        yield* sql.withTransaction(sql`INSERT INTO t (value) VALUES (${"kept"})`)
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO t (value) VALUES (${"discarded"})`
              return yield* Effect.fail("rollback")
            }),
          )
          .pipe(Effect.ignore)
        return yield* sql<{ count: number }>`SELECT count(*) AS count FROM t`
      }),
    )
    expect(count[0].count).toBe(1)
  })

  test("nested withTransaction fails with SqlError", async () => {
    const error = await run(
      makeDurableObjectStorage(),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE t (value TEXT NOT NULL)`
        return yield* sql
          .withTransaction(sql.withTransaction(sql`INSERT INTO t (value) VALUES (${"nested"})`))
          .pipe(Effect.flip)
      }),
    )
    expect(error).toBeInstanceOf(SqlError)
  })

  test("boots the full database layer with migrations over injected storage", async () => {
    const storage = makeDurableObjectStorage()
    await run(
      storage,
      Effect.gen(function* () {
        yield* buildDatabase
        const sql = yield* SqlClient.SqlClient
        const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`
        expect(tables).toContainEqual({ name: "migration" })
        expect(tables).toContainEqual({ name: "session_v2" })
        expect(() => storage.sql.exec("PRAGMA foreign_keys = OFF")).toThrow("not authorized")
        yield* sql`CREATE TABLE _parent (id TEXT PRIMARY KEY)`
        yield* sql`CREATE TABLE _child (parent_id TEXT NOT NULL REFERENCES _parent(id) ON DELETE CASCADE)`
        yield* sql`INSERT INTO _parent (id) VALUES (${"p1"})`
        yield* sql`INSERT INTO _child (parent_id) VALUES (${"p1"})`
        yield* sql`DELETE FROM _parent WHERE id = ${"p1"}`
        expect(yield* sql`SELECT * FROM _child`).toEqual([])
      }).pipe(Effect.provide(tempGlobalLayer)),
    )
  })

  for (const dropped of [true, false]) {
    test(
      dropped
        ? "refuses injected stock automation schedule loss without migration writes"
        : "upgrades injected automation lineage with an intact schedule",
      async () => {
        const storage = makeDurableObjectStorage()
        const space = "20261123115523_space"
        await run(
          storage,
          Effect.gen(function* () {
            const db = yield* EffectDrizzleSqlite.makeWithDefaults()
            yield* DatabaseMigration.apply(db, { legacyCredentials: false })
            const sql = yield* SqlClient.SqlClient
            // Model the database just before space, with occurrence history and automation already journaled.
            yield* sql`DROP TABLE session_deleted_child_report`
            yield* sql`DROP TABLE space`
            yield* sql`DELETE FROM migration WHERE id >= ${space}`
            yield* sql`
              INSERT INTO schedule (id, name, action, "when", tz, time_created, time_updated)
              VALUES ('sch_fork', 'Fork schedule', '{}', '{"type":"manual"}', 'UTC', 1, 21)
            `
            yield* sql`
              INSERT INTO schedule_occurrence
                (id, schedule_id, session_id, scheduled_at, revision, status, directory, project_id, time_created, time_updated)
              VALUES ('occ_retained', 'sch_fork', 'ses_fork', 10, 2, 'delivered', '/synthetic', 'prj_fork', 1, 2)
            `
            yield* sql`
              INSERT INTO automation (id, project_id, directory, name, "trigger", tz, action, time_created, time_updated)
              VALUES ('aut_converted', 'prj_fork', '/synthetic', 'Fork schedule', '{"type":"manual"}', 'UTC', '{}', 1, 21)
            `
            if (!dropped) {
              yield* buildDatabase
              expect(yield* sql`SELECT id FROM migration WHERE id = ${space}`).toEqual([{ id: space }])
              expect(yield* sql`SELECT id FROM schedule`).toEqual([{ id: "sch_fork" }])
              expect(yield* sql`SELECT schedule_id FROM schedule_occurrence`).toEqual([{ schedule_id: "sch_fork" }])
              return
            }

            yield* sql`DROP TABLE schedule`
            const snapshot = () =>
              Effect.gen(function* () {
                return {
                  schema: yield* sql`SELECT * FROM sqlite_master ORDER BY type, name`,
                  journal: yield* sql`SELECT * FROM migration ORDER BY id`,
                  occurrences: yield* sql`SELECT * FROM schedule_occurrence`,
                  automation: yield* sql`SELECT * FROM automation`,
                  changes: yield* sql`SELECT total_changes()`,
                }
              })
            const before = yield* snapshot()
            const exit = yield* buildDatabase.pipe(Effect.exit)
            const reason = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "opened"
            expect(reason).toContain("stock automation migration may have converted and dropped fork schedules")
            expect(reason).toContain("Restore a backup from before the stock automation migration")
            expect(reason).toContain("Do not create an empty schedule table")
            expect(yield* snapshot()).toEqual(before)
          }).pipe(Effect.provide(tempGlobalLayer)),
        )
      },
    )
  }
})
