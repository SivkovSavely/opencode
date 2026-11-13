import assert from "node:assert/strict"
import { Cause, Deferred, Effect, Exit, Fiber, References, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { DatabaseDiagnostics } from "@opencode/core/database/diagnostics"
import { sqliteLayer } from "@opencode/core/database/sqlite.node"
import { SqliteClient } from "@effect/sql-sqlite-node"

assert.equal(process.versions.bun, undefined)
await Effect.runPromise(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    let enteredCallback = false
    const beginFailure = yield* sql
      .withTransaction(
        Effect.sync(() => {
          enteredCallback = true
        }),
      )
      .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN INVALID PRIVATE_BEGIN"), Effect.exit)
    assert.equal(Exit.isFailure(beginFailure) && Cause.hasFails(beginFailure.cause), true)
    if (Exit.isFailure(beginFailure)) assert.match(Cause.pretty(beginFailure.cause), /syntax error/)
    assert.equal(enteredCallback, false)
    assert.deepEqual(yield* sql.withTransaction(sql`SELECT 1`.values), [[1]])
    for (const budget of [32, 2048]) {
      for (const kind of ["query", "values", "reservation"] as const) {
        for (let padding = Math.max(0, budget - 48); padding < budget + 48; padding++) {
          yield* Effect.yieldNow
          const owner = yield* Effect.gen(function* () {
            for (let i = 0; i < padding; i++) yield* Effect.sync(() => undefined)
            yield* kind === "query" ? sql`SELECT 1` : kind === "values" ? sql`SELECT 1`.values : sql.reserve
            yield* Effect.never
          }).pipe(
            Effect.scoped,
            Effect.provideService(References.MaxOpsBeforeYield, budget),
            Effect.forkChild({ startImmediately: true }),
          )
          yield* Fiber.interrupt(owner)
          assert.equal(
            (yield* sql.withTransaction(sql`SELECT 1`).pipe(Effect.timeoutOption("2 seconds")))._tag,
            "Some",
            `${kind} leaked at budget ${budget}, padding ${padding}`,
          )
        }
      }
    }
    const holder = yield* Scope.make()
    yield* Scope.provide(sql.reserve, holder)
    const entered = yield* Deferred.make<void>()
    const waiter = yield* Deferred.succeed(entered, undefined).pipe(
      Effect.andThen(db.transaction(() => db.all("SELECT 1"))),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* Deferred.await(entered)
    const snapshot = DatabaseDiagnostics.diagnostics.snapshot
    const queued = snapshot()
    if (queued.enabled) {
      assert.equal(queued.clients[0]?.backend, "sqlite-node")
      assert.equal(queued.clients[0]?.owner?.mode, "reservation")
      assert.equal(queued.clients[0]?.waiting, 1)
    } else {
      assert.deepEqual(queued.clients, [])
    }
    const cancellation = yield* Fiber.interrupt(waiter).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.addFinalizer(() => Scope.close(holder, Exit.void))
    yield* Effect.yieldNow
    assert.notEqual(cancellation.pollUnsafe(), undefined)
    if (queued.enabled) assert.equal(snapshot().clients[0]?.waiting, 0)
    yield* Scope.close(holder, Exit.void)

    const held = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(held, Exit.void))
    yield* Scope.provide(sql.reserve, held)
    const acquired: string[] = []
    const waiters = yield* Effect.forEach(["query", "values", "reservation", "drizzle"] as const, (kind) =>
      Effect.gen(function* () {
        yield* kind === "query"
          ? sql`SELECT 1`
          : kind === "values"
            ? sql`SELECT 1`.values
            : kind === "reservation"
              ? sql.reserve
              : db.transaction(() =>
                  Effect.sync(() => acquired.push("callback")).pipe(Effect.andThen(db.all("SELECT 1"))),
                )
        acquired.push(kind)
      }).pipe(Effect.scoped, Effect.forkChild({ startImmediately: true })),
    )
    const before = DatabaseDiagnostics.diagnostics.snapshot()
    if (before.enabled) {
      assert.equal(before.clients[0]?.waiting, 4)
      assert.equal(before.clients[0]?.owner?.mode, "reservation")
    }
    const cancellations = yield* Effect.forEach(waiters, (fiber) =>
      Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true })),
    )
    yield* Effect.yieldNow
    assert.equal(
      cancellations.every((fiber) => fiber.pollUnsafe() !== undefined),
      true,
    )
    assert.equal(
      waiters.every((fiber) => fiber.pollUnsafe() !== undefined),
      true,
    )
    assert.deepEqual(acquired, [])
    if (before.enabled) {
      const after = DatabaseDiagnostics.diagnostics.snapshot().clients[0]
      assert.equal(after?.waiting, 0)
      assert.equal(after?.owner?.fiber, before.clients[0]?.owner?.fiber)
      assert.equal(after?.owner?.mode, "reservation")
      assert.equal(after?.acquired, before.clients[0]?.acquired)
      assert.equal(after?.completed, before.clients[0]?.completed)
    }
    yield* Scope.close(held, Exit.void)
    assert.deepEqual(yield* sql.withTransaction(sql`SELECT 1 AS value`.values), [[1]])
    assert.deepEqual(acquired, [])
    const clean = DatabaseDiagnostics.diagnostics.snapshot()
    if (clean.enabled) {
      assert.equal(clean.clients[0]?.waiting, 0)
      assert.equal(clean.clients[0]?.owner, undefined)
      assert.equal(clean.clients[0]?.acquired, clean.clients[0]?.completed)
    }

    yield* sql`PRAGMA foreign_keys = ON`
    yield* sql`CREATE TABLE parent (id INTEGER PRIMARY KEY)`
    yield* sql`CREATE TABLE child (parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)`
    const failed = yield* sql.withTransaction(sql`INSERT INTO child VALUES (1)`).pipe(Effect.exit)
    assert.equal(Exit.isFailure(failed), true)
    if (Exit.isFailure(failed)) assert.match(Cause.pretty(failed.cause), /FOREIGN KEY constraint failed/)
    assert.deepEqual(yield* sql`SELECT * FROM child`, [])
    const drizzleFailed = yield* db.transaction(() => db.run("INSERT INTO child VALUES (1)")).pipe(Effect.exit)
    assert.equal(Exit.isFailure(drizzleFailed), true)
    if (Exit.isFailure(drizzleFailed)) assert.match(Cause.pretty(drizzleFailed.cause), /FOREIGN KEY constraint failed/)
    assert.deepEqual(yield* sql`SELECT * FROM child`, [])
    yield* db.transaction(() => db.run("INSERT INTO parent VALUES (1)"))
    assert.deepEqual(yield* sql`SELECT id FROM parent`.values, [[1]])

    yield* db.run("CREATE TABLE writes (id INTEGER)")
    const written = yield* Deferred.make<void>()
    const interrupted = yield* db
      .transaction(() =>
        db
          .run("INSERT INTO writes VALUES (1)")
          .pipe(Effect.andThen(Deferred.succeed(written, undefined)), Effect.andThen(Effect.never)),
      )
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(written)
    yield* Fiber.interrupt(interrupted)
    const defective = yield* db
      .transaction(() =>
        db.run("INSERT INTO writes VALUES (5)").pipe(Effect.andThen(Effect.die("node callback defect"))),
      )
      .pipe(Effect.exit)
    assert.equal(Exit.isFailure(defective) && Cause.hasDies(defective.cause), true)
    if (Exit.isFailure(defective)) assert.match(Cause.pretty(defective.cause), /node callback defect/)
    assert.deepEqual(yield* sql`SELECT id FROM writes`.values, [])
    yield* db.transaction(() =>
      Effect.gen(function* () {
        assert.equal(yield* References.PreventSchedulerYield, false)
        yield* db.run("INSERT INTO writes VALUES (2)")
        yield* db
          .transaction(() => db.run("INSERT INTO writes VALUES (3)").pipe(Effect.andThen(Effect.fail("nested"))))
          .pipe(Effect.ignore)
        const child = yield* db.run("INSERT INTO writes VALUES (4)").pipe(Effect.forkChild())
        yield* Fiber.join(child)
      }),
    )
    assert.deepEqual(yield* sql`SELECT id FROM writes ORDER BY id`.values, [[2], [4]])
    yield* Effect.all(
      [
        Effect.forEach(
          Array.from({ length: 20 }, (_, i) => i + 10),
          (i) => db.run(`INSERT INTO writes VALUES (${i})`),
          { concurrency: "unbounded" },
        ),
        Effect.forEach(
          Array.from({ length: 10 }, (_, i) => i + 100),
          (i) =>
            db
              .transaction(() =>
                db
                  .run(`INSERT INTO writes VALUES (${i})`)
                  .pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.fail("rollback"))),
              )
              .pipe(Effect.ignore),
          { concurrency: "unbounded" },
        ),
      ],
      { concurrency: "unbounded" },
    )
    assert.deepEqual(yield* sql`SELECT COUNT(*) AS count FROM writes WHERE id >= 10 AND id < 100`.values, [[20]])
    assert.deepEqual(yield* sql`SELECT COUNT(*) AS count FROM writes WHERE id >= 100`.values, [[0]])

    assert.deepEqual(yield* sql`SELECT 1 AS value`.values.pipe(Effect.timeout("2 seconds")), [[1]])
  }).pipe(Effect.provide(sqliteLayer({ filename: ":memory:", disableWAL: true })), Effect.scoped),
)
assert.equal(DatabaseDiagnostics.diagnostics.snapshot().active, 0)
await Effect.runPromise(
  Effect.gen(function* () {
    const sql = yield* SqliteClient.SqliteClient
    for (const budget of [32, 2048]) {
      for (let padding = Math.max(0, budget - 48); padding < budget + 48; padding++) {
        yield* Effect.yieldNow
        const owner = yield* Effect.gen(function* () {
          for (let i = 0; i < padding; i++) yield* Effect.sync(() => undefined)
          yield* sql.loadExtension(`${import.meta.dirname}/missing-extension.so`).pipe(Effect.ignore)
          yield* Effect.never
        }).pipe(
          Effect.scoped,
          Effect.provideService(References.MaxOpsBeforeYield, budget),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Fiber.interrupt(owner)
        assert.equal((yield* sql.withTransaction(sql`SELECT 1`).pipe(Effect.timeoutOption("2 seconds")))._tag, "Some")
      }
    }
    assert.equal(
      Exit.isFailure(yield* sql.loadExtension(`${import.meta.dirname}/missing-extension.so`).pipe(Effect.exit)),
      true,
    )
    assert.deepEqual(yield* sql`SELECT 1 AS value`.values.pipe(Effect.timeout("2 seconds")), [[1]])
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:", disableWAL: true })), Effect.scoped),
)
console.log("Node SQLite contention checks passed")
