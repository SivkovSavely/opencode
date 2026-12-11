import { describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer, type Scope } from "effect"
import { SqlClient } from "effect/sql"
import { SqlError } from "effect/sql/SqlError"
import { Database } from "@opencode/core/database/database"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { DatabaseMigration } from "@opencode/core/database/migration"
import workspaceNameMigration from "@opencode/core/database/migration/20260410174513_workspace-name"
import eventSourcedSessionInputMigration from "@opencode/core/database/migration/20260604172448_event_sourced_session_input"
import projectDirStrategyMigration from "@opencode/core/database/migration/20260612174303_project_dir_strategy"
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
    const result = await run(
      makeDurableObjectStorage(),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE blob (data BLOB NOT NULL)`
        yield* sql`INSERT INTO blob (data) VALUES (${new Uint8Array([1, 2, 3])})`
        return {
          rows: yield* sql<{ data: Uint8Array }>`SELECT data FROM blob`,
          values: yield* sql`SELECT data FROM blob`.values,
        }
      }),
    )
    expect(result.rows[0].data).toBeInstanceOf(Uint8Array)
    expect(Array.from(result.rows[0].data)).toEqual([1, 2, 3])
    expect(result.values[0][0]).toBeInstanceOf(Uint8Array)
    expect(Array.from(result.values[0][0] as Uint8Array)).toEqual([1, 2, 3])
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

  test("withTransaction propagates COMMIT errors instead of silently succeeding", async () => {
    const base = makeDurableObjectStorage()
    const storage: DurableObjectStorage = {
      ...base,
      transaction<T>(closure: (txn: { rollback(): void }) => Promise<T>): Promise<T> {
        return closure({ rollback: () => {} }).then(() => {
          throw new Error("commit failed: disk full")
        })
      },
    }
    const error = await run(
      storage,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE t (value TEXT NOT NULL)`
        return yield* sql.withTransaction(sql`INSERT INTO t (value) VALUES (${"lost"})`).pipe(Effect.flip)
      }),
    )
    expect(error).toBeInstanceOf(SqlError)
    expect(String(error.reason.cause)).toContain("commit failed: disk full")
  })

  test("withTransaction releases its semaphore when txn.rollback() throws after an inner failure", async () => {
    const base = makeDurableObjectStorage()
    let failRollback = true
    const storage: DurableObjectStorage = {
      ...base,
      transaction<T>(closure: (txn: { rollback(): void }) => Promise<T>): Promise<T> {
        if (!failRollback) return base.transaction(closure)
        return closure({
          rollback: () => {
            throw new Error("rollback threw")
          },
        })
      },
    }
    const result = await run(
      storage,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE t (value TEXT NOT NULL)`
        const failed = yield* sql.withTransaction(Effect.fail("inner-boom")).pipe(Effect.flip)
        expect(failed).toBe("inner-boom")
        // A subsequent transaction must still acquire the 1-permit DB semaphore without deadlocking.
        failRollback = false
        yield* sql.withTransaction(sql`INSERT INTO t (value) VALUES (${"recovered"})`)
        return yield* sql<{ value: string }>`SELECT value FROM t`
      }),
    )
    expect(result).toEqual([{ value: "recovered" }])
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

  test("applyOnly defers foreign key enforcement until commit when foreignKeys is false", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const db = yield* EffectDrizzleSqlite.makeWithDefaults()
        yield* sql`CREATE TABLE _parent (id TEXT PRIMARY KEY)`
        yield* sql`CREATE TABLE _child (parent_id TEXT NOT NULL REFERENCES _parent(id))`

        yield* DatabaseMigration.applyOnly(db, [
          {
            id: "deferred-ok",
            foreignKeys: false,
            statements: ["INSERT INTO _child (parent_id) VALUES ('p1')", "INSERT INTO _parent (id) VALUES ('p1')"],
          },
        ])

        const children = yield* sql<{ parent_id: string }>`SELECT parent_id FROM _child`
        const applied = yield* sql<{ id: string }>`SELECT id FROM migration`

        const dangling = yield* DatabaseMigration.applyOnly(db, [
          {
            id: "deferred-dangling",
            foreignKeys: false,
            statements: ["INSERT INTO _child (parent_id) VALUES ('missing')"],
          },
        ]).pipe(Effect.flip)

        return { children, applied, dangling }
      }).pipe(
        Effect.provide(sqliteLayer({ storage: makeDurableObjectStorage() })),
        Effect.provide(tempGlobalLayer),
        Effect.scoped,
      ),
    )

    expect(result.dangling).toBeInstanceOf(SqlError)
    if (result.dangling instanceof SqlError) {
      expect(result.dangling.reason.operation).toBe("transaction")
      expect(String(result.dangling.reason.cause)).toContain("FOREIGN KEY constraint failed")
    }
    expect(result.children).toEqual([{ parent_id: "p1" }])
    expect(result.applied).toEqual([{ id: "deferred-ok" }])
  })

  test("applies legacy table-rebuild migrations cleanly under Durable Object foreign_keys restrictions", async () => {
    const storage = makeDurableObjectStorage()
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const db = yield* EffectDrizzleSqlite.makeWithDefaults()
        yield* sql`CREATE TABLE project (id TEXT PRIMARY KEY)`
        yield* sql`INSERT INTO project (id) VALUES ('prj_1')`
        yield* sql`CREATE TABLE workspace (id TEXT PRIMARY KEY, type TEXT NOT NULL, branch TEXT, directory TEXT, extra TEXT, project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE)`
        yield* sql`INSERT INTO workspace (id, type, branch, directory, extra, project_id) VALUES ('wrk_1', 'remote', 'main', '/repo', '{}', 'prj_1')`
        yield* sql`CREATE TABLE session (id TEXT PRIMARY KEY, workspace_id TEXT)`
        yield* sql`CREATE TABLE session_input (id TEXT PRIMARY KEY, session_id TEXT NOT NULL)`
        yield* sql`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL)`
        yield* sql`CREATE TABLE event (id TEXT PRIMARY KEY, aggregate_id TEXT NOT NULL, seq INTEGER NOT NULL)`
        yield* sql`CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)`
        yield* sql`CREATE TABLE project_directory (project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE, directory TEXT NOT NULL, type TEXT, time_created INTEGER NOT NULL, PRIMARY KEY (project_id, directory))`
        yield* sql`INSERT INTO project_directory (project_id, directory, type, time_created) VALUES ('prj_1', '/repo', 'main', 1)`

        yield* DatabaseMigration.applyOnly(db, [workspaceNameMigration])
        const workspaces = yield* sql`SELECT id, type, name, branch, directory, extra, project_id FROM workspace`

        // 20260604172448_event_sourced_session_input intentionally resets pre-event-sourced workspace rows.
        yield* DatabaseMigration.applyOnly(db, [
          workspaceNameMigration,
          eventSourcedSessionInputMigration,
          projectDirStrategyMigration,
        ])

        return {
          applied: yield* sql<{ id: string }>`SELECT id FROM migration ORDER BY id`,
          workspaces,
          directories: yield* sql`SELECT project_id, directory, type, strategy, time_created FROM project_directory`,
        }
      }).pipe(Effect.provide(sqliteLayer({ storage })), Effect.provide(tempGlobalLayer), Effect.scoped),
    )

    expect(result.applied.map((row) => row.id)).toEqual([
      "20260410174513_workspace-name",
      "20260604172448_event_sourced_session_input",
      "20260612174303_project_dir_strategy",
    ])
    expect(result.workspaces).toEqual([
      { id: "wrk_1", type: "remote", name: "", branch: "main", directory: "/repo", extra: "{}", project_id: "prj_1" },
    ])
    expect(result.directories).toEqual([
      { project_id: "prj_1", directory: "/repo", type: "main", strategy: null, time_created: 1 },
    ])
  })

  for (const dropped of [true, false]) {
    test(
      dropped
        ? "refuses injected stock automation schedule loss without migration writes"
        : "upgrades injected automation lineage with an intact schedule",
      async () => {
        const storage = makeDurableObjectStorage()
        const pending = "20261211154827_deleted_child_report"
        await run(
          storage,
          Effect.gen(function* () {
            const db = yield* EffectDrizzleSqlite.makeWithDefaults()
            yield* DatabaseMigration.apply(db, { legacyCredentials: false })
            const sql = yield* SqlClient.SqlClient
            // Leave a real pending migration so opening the damaged lineage would be observable.
            yield* sql`DROP TABLE session_deleted_child_report`
            yield* sql`DELETE FROM migration WHERE id = ${pending}`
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
              expect(yield* sql`SELECT id FROM migration WHERE id = ${pending}`).toEqual([{ id: pending }])
              expect(yield* sql`SELECT id FROM session_deleted_child_report`).toEqual([])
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
