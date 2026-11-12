import { sqliteLayer } from "#sqlite"
import assert from "node:assert/strict"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Cause, Effect, Exit, Layer } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import { DatabaseCompatibility } from "../../src/database/compatibility"
import { Database } from "../../src/database/database"
import { migrations } from "../../src/database/migration.gen"
import { Global } from "@opencode/util/global"

// Shared by Bun's owner test and the actual Node provider bundle.
export function snapshotProbe(filename: string) {
  return Effect.gen(function* () {
    const writer = yield* SqlClient.SqlClient
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const connection = yield* sql.reserve
      const intercepted = yield* SqlClient.make({
        acquirer: Effect.succeed({
          ...connection,
          execute(query, params, transform) {
            return connection.execute(query, params, transform).pipe(
              Effect.tap(() => {
                if (!query.includes("SELECT name FROM sqlite_master")) return Effect.void
                return Effect.forEach(
                  [
                    "BEGIN IMMEDIATE",
                    "CREATE TABLE workspace (id TEXT PRIMARY KEY, branch TEXT, project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE, config TEXT NOT NULL)",
                    "INSERT INTO migration VALUES ('20260225215848_workspace', 1)",
                    "COMMIT",
                  ],
                  (statement) => writer.unsafe(statement),
                )
              }),
            )
          },
        }),
        compiler: Statement.makeCompilerSqlite(),
        driver: sql.driver,
        spanAttributes: [],
      })
      yield* DatabaseCompatibility.check.pipe(Effect.provideService(SqlClient.SqlClient, intercepted))
    }).pipe(
      Effect.provide(sqliteLayer({ filename, readonly: true, disableWAL: true })),
      Effect.provide(Reactivity.layer),
      Effect.scoped,
    )
    yield* DatabaseCompatibility.preflight(
      filename,
      sqliteLayer({ filename, readonly: true, create: false, disableWAL: true }),
    )
    yield* writer`INSERT INTO migration VALUES ('future_migration', 1)`
    const exit = yield* DatabaseCompatibility.preflight(
      filename,
      sqliteLayer({ filename, readonly: true, create: false, disableWAL: true }),
    ).pipe(Effect.exit)
    assert(Exit.isFailure(exit))
    assert.match(Cause.pretty(exit.cause), /future_migration/)
  }).pipe(Effect.provide(sqliteLayer({ filename })), Effect.scoped)
}

export function failedCleanupProbe(filename: string) {
  return Effect.gen(function* () {
    const primary = new Error("synthetic inspection failure")
    const rollback = new Error("secondary rollback failure")
    const closing = new Error("secondary probe close failure")
    const trace: string[] = []
    const faulty = Layer.effect(
      SqlClient.SqlClient,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const connection = yield* sql.reserve
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            trace.push("close")
            throw closing
          }),
        )
        return yield* SqlClient.make({
          acquirer: Effect.succeed({
            ...connection,
            execute(query, params, transform) {
              trace.push(query)
              if (query === "ROLLBACK") return Effect.die(rollback)
              return connection
                .execute(query, params, transform)
                .pipe(
                  Effect.flatMap((rows) =>
                    query.includes("sqlite_master") ? Effect.die(primary) : Effect.succeed(rows),
                  ),
                )
            },
          }),
          compiler: Statement.makeCompilerSqlite(),
          driver: sql.driver,
          spanAttributes: [],
        })
      }).pipe(Effect.orDie),
    ).pipe(
      Layer.provide(sqliteLayer({ filename, readonly: true, create: false, disableWAL: true })),
      Layer.provide(Reactivity.layer),
    )
    const exit = yield* DatabaseCompatibility.preflight(filename, faulty).pipe(Effect.exit)
    assert(Exit.isFailure(exit))
    assert(Cause.pretty(exit.cause).includes(filename))
    assert(Cause.pretty(exit.cause).includes(primary.message))
    assert(!Cause.pretty(exit.cause).includes(rollback.message))
    assert(!Cause.pretty(exit.cause).includes(closing.message))
    const error = exit.cause.reasons.find(Cause.isDieReason)?.defect
    assert(error instanceof Error)
    assert(Cause.isCause(error.cause))
    assert.equal(error.cause.reasons.length, 1)
    assert.equal(error.cause.reasons.find(Cause.isDieReason)?.defect, primary)
    assert.equal(trace[0], "BEGIN")
    assert.deepEqual(trace.slice(-2), ["ROLLBACK", "close"])
    assert(!trace.includes("COMMIT"))
    assert(!trace.some((query) => /journal_mode|wal_checkpoint/.test(query)))
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`BEGIN EXCLUSIVE`
      yield* sql`ROLLBACK`
    }).pipe(Effect.provide(sqliteLayer({ filename, disableWAL: true })), Effect.scoped)
  })
}

export function identifierProbe(filename: string, refused: boolean, extensionOnly = false) {
  return Effect.gen(function* () {
    const readonly = sqliteLayer({ filename, readonly: true, create: false, disableWAL: true })
    const rows = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      return yield* sql`SELECT owner_id, value FROM _extension`
    }).pipe(Effect.provide(readonly), Effect.scoped)
    const beforeRows = yield* rows
    assert.equal(beforeRows.length, 1)
    const before = [readFileSync(filename), readFileSync(`${filename}-wal`)]
    assert(before[1]?.length)
    const modes = () => [filename, `${filename}-wal`].map((file) => statSync(file).mode & 0o777)
    const beforeModes = process.platform === "win32" ? [] : modes()
    const tables = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      return (yield* sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).map(
        (row) => row.name,
      )
    }).pipe(Effect.provide(readonly), Effect.scoped)
    if (extensionOnly) assert.deepEqual(yield* tables, ["_extension"])
    const initialize = (file: string) =>
      Layer.build(Database.layer({ path: file })).pipe(
        Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) })),
        Effect.asVoid,
        Effect.scoped,
        Effect.exit,
      )
    const metadata = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      return yield* sql<{ table: string }>`SELECT "table" FROM pragma_foreign_key_list('_extension')`
    }).pipe(Effect.provide(readonly), Effect.scoped)
    yield* Effect.forEach([1, 2], () =>
      Effect.gen(function* () {
        const exits = yield* Effect.all([
          DatabaseCompatibility.preflight(filename, readonly).pipe(Effect.exit),
          Layer.build(sqliteLayer({ filename })).pipe(Effect.asVoid, Effect.scoped, Effect.exit),
          ...(extensionOnly ? [initialize(filename)] : []),
        ])
        assert.deepEqual(
          exits.map(Exit.isFailure),
          exits.map(() => refused),
          filename,
        )
        exits.forEach((exit, index) => {
          assert.equal(Exit.isFailure(exit), refused, `${index === 0 ? "readonly" : "writable"} ${filename}`)
          if (!refused || !Exit.isFailure(exit)) return
          assert(Cause.pretty(exit.cause).includes(filename))
          assert(Cause.pretty(exit.cause).includes("Unsupported"))
          assert(Cause.pretty(exit.cause).includes(JSON.stringify(metadata[0]?.table)))
        })
        assert.deepEqual(yield* rows, beforeRows)
        if (extensionOnly) {
          const names = yield* tables
          if (refused) assert.deepEqual(names, ["_extension"])
          if (!refused) {
            assert(names.includes("session_v2"))
            assert(names.includes("migration"))
            const completed = yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient
              return yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM migration`
            }).pipe(Effect.provide(readonly), Effect.scoped)
            assert.equal(completed[0]?.count, migrations.length)
          }
        }
        if (!refused) return
        assert(readFileSync(filename).equals(before[0]))
        assert(readFileSync(`${filename}-wal`).equals(before[1]))
        if (process.platform !== "win32") assert.deepEqual(modes(), beforeModes)
      }),
    )
    if (extensionOnly && !refused) {
      writeFileSync(`${filename}.empty`, "", { flag: "wx" })
      yield* Effect.forEach([":memory:", `${filename}.new`, `${filename}.empty`], (file) =>
        Effect.gen(function* () {
          const exit = yield* initialize(file)
          assert(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : file)
        }),
      )
    }
  })
}

export function resultNamesProbe(filename: string, invalid: string) {
  const transformResultNames = (name: string) =>
    name.replace(/_([a-z])/g, (_part, letter: string) => letter.toUpperCase())
  return Effect.gen(function* () {
    const exit = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      assert.deepEqual(yield* sql`SELECT 1 AS snake_name`, [{ snakeName: 1 }])
      assert.deepEqual(
        (yield* sql.withoutTransforms()`SELECT 2 AS snake_name`).map((row) => ({ ...row })),
        [{ snake_name: 2 }],
      )
      assert.deepEqual(yield* sql`SELECT 3 AS snake_name`, [{ snakeName: 3 }])
    }).pipe(Effect.provide(sqliteLayer({ filename, transformResultNames })), Effect.scoped, Effect.exit)
    assert(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "Expected admission")
    const before = [readFileSync(invalid), readFileSync(`${invalid}-wal`)]
    assert(before[1]?.length)
    yield* Effect.forEach([1, 2], () =>
      Effect.gen(function* () {
        const refused = yield* Layer.build(sqliteLayer({ filename: invalid, transformResultNames })).pipe(
          Effect.scoped,
          Effect.exit,
        )
        assert(Exit.isFailure(refused))
        assert(Cause.pretty(refused.cause).includes(invalid))
        assert(Cause.pretty(refused.cause).includes("Missing event table"))
        assert(readFileSync(invalid).equals(before[0]))
        assert(readFileSync(`${invalid}-wal`).equals(before[1]))
      }),
    )
  })
}
