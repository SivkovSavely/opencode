import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { sqliteLayer } from "#sqlite"
import { DatabaseDiagnostics } from "../../src/database/diagnostics.js"
import { makeWithDefaults } from "../../src/database/drizzle/effect-sqlite/driver.js"

const log = join(process.argv[2], "opencode", "log")
const captures = () =>
  existsSync(log) ? readdirSync(log).filter((name) => name.startsWith(`sqlite-execution-${process.pid}-`)) : []
const probe = Effect.fn("probe")(function* () {
  const client = yield* SqlClient.SqlClient
  const db = yield* makeWithDefaults()
  const query = "SELECT $secret AS secret_alias /* secret-comment */"
  let during = ""
  const rows = yield* client.unsafe<{ secret_alias: string }>(query, [
    {
      get $secret() {
        const capture = captures()[0]
        if (capture)
          during =
            readFileSync(join(log, capture, "queries.jsonl"), "utf8")
              .trim()
              .split("\n")
              .at(-1) ?? ""
        return "secret-value"
      },
    },
  ])
  assert.equal(rows[0].secret_alias, "secret-value")
  yield* client.unsafe(query, [{ $secret: "secret-other" }]).values
  yield* db.transaction((tx) => tx.all(`SELECT 'secret-inline', 12345678, X'cafebabe' AS "secret-name"`))
  yield* db.transaction(() => db.transaction(() => Effect.fail("rollback"))).pipe(Effect.flip)
  yield* client.unsafe("SELECT * FROM secret_missing").pipe(Effect.flip)
  yield* client.unsafe("SELECT abs(-9223372036854775808)").values.pipe(Effect.flip)
  const snapshot = DatabaseDiagnostics.diagnostics.snapshot()
  assert.equal(snapshot.clients.length, process.env.OPENCODE_HANG_DIAGNOSTICS === "1" ? 1 : 0)
  if (process.env.OPENCODE_SQLITE_EXECUTION_DIAGNOSTICS !== "1" || process.platform === "win32") {
    assert.deepEqual(captures(), [])
    return
  }
  assert.equal(captures().length, 1)
  const dir = join(log, captures()[0])
  const file = join(dir, "queries.jsonl")
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  const text = readFileSync(file, "utf8")
  assert.doesNotMatch(text, /secret|12345678|cafebabe|overflow|no such table|\/home\/|\/tmp\//i)
  const records = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const starts = records.filter((row) => row.marker === "sqlite_query_start")
  assert.deepEqual(JSON.parse(during), starts[0])
  assert.equal(starts[0].shape, "SELECT ? AS ?")
  assert.match(starts[0].statementID, /^[a-f0-9]{32}$/)
  assert.equal(starts[0].statementID, starts[1].statementID)
  assert.equal(starts[1].mode, "values")
  assert.equal(records.length, starts.length * 2)
  assert.equal(new Set(starts.map((row) => row.queryID)).size, starts.length)
  for (const [i, start] of starts.entries()) {
    const end = records[i * 2 + 1]
    assert.equal(end.marker, "sqlite_query_end")
    assert.equal(end.queryID, start.queryID)
    assert.equal(end.status, i >= starts.length - 2 ? "failure" : "success")
    assert.ok(end.durationMs >= 0)
    if (snapshot.clients.length) assert.equal(start.databaseID, snapshot.clients[0].id)
  }
  for (const keyword of ["BEGIN", "COMMIT", "SAVEPOINT", "ROLLBACK"])
    assert.ok(starts.some((row) => row.shape.startsWith(keyword)))
  assert.match(starts.find((row) => row.shape === "SELECT ? , ? , ? AS ?").origin.join(" "), /sqlite-execution.ts:\d+/)

  if (process.argv[3] === "volume") {
    const repeated = client.unsafe(`SELECT ${"1,".repeat(100)}1`)
    for (let i = 0; i < 11000; i++) yield* repeated
    assert.deepEqual(readdirSync(dir).sort(), ["queries.jsonl", "queries.previous.jsonl"])
  }
  for (const name of readdirSync(dir)) {
    const stat = statSync(join(dir, name))
    assert.equal(stat.mode & 0o777, 0o600)
    assert.ok(stat.size <= 4 * 1024 * 1024)
  }
  rmSync(file)
  mkdirSync(file)
  assert.equal((yield* client.unsafe<{ n: number }>("SELECT 7 AS n"))[0].n, 7)
  rmSync(file, { recursive: true })
  yield* client.unsafe("SELECT * FROM secret_missing").pipe(Effect.flip)
  assert.equal(existsSync(file), false)
})

await Effect.runPromise(probe().pipe(Effect.provide(sqliteLayer({ filename: ":memory:" }))))
