import { expect, jest, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Cause, Deferred, Effect, Exit, Fiber, Scheduler, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { DatabaseDiagnostics } from "../src/database/diagnostics"
import { EffectDrizzleSqlite } from "../src/database/drizzle"
import { sqliteLayer } from "../src/database/sqlite.bun"
import { HangDiagnostics } from "../src/hang-diagnostics"
import { testEffect } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"

test.skipIf(!DatabaseDiagnostics.diagnostics.snapshot().enabled)(
  "closes native diagnostic registrations on scope exit and interrupted initialization",
  async () => {
    const before = DatabaseDiagnostics.diagnostics.snapshot()
    const layer = sqliteLayer({ filename: ":memory:", disableWAL: true })
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          yield* SqlClient.SqlClient
          expect(DatabaseDiagnostics.diagnostics.snapshot().active).toBe(before.active + 1)
        }).pipe(Effect.provide(layer), Effect.scoped)
        expect(DatabaseDiagnostics.diagnostics.snapshot()).toEqual(before)
        let yielded = false
        const dispatcher = new Scheduler.MixedScheduler("sync")
        const scheduler: Scheduler.Scheduler = {
          executionMode: "sync",
          makeDispatcher: () => dispatcher.makeDispatcher(),
          shouldYield: () => {
            if (yielded) return false
            yielded = DatabaseDiagnostics.diagnostics.snapshot().active > before.active
            return yielded
          },
        }
        const initializing = yield* Effect.gen(function* () {
          yield* SqlClient.SqlClient
          yield* Effect.never
        }).pipe(
          Effect.provide(layer),
          Effect.scoped,
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Fiber.interrupt(initializing)
        expect(yielded).toBe(true)
        expect(DatabaseDiagnostics.diagnostics.snapshot()).toEqual(before)
      }),
    )
  },
)

test("database diagnostics bound clients/waiters and keep only approximate keyword evidence", () => {
  let now = 10
  const diagnostics = DatabaseDiagnostics.make(true, () => now)
  const clients = Array.from({ length: 17 }, () => diagnostics.register("synthetic"))
  const client = clients[0]!
  const owner = client.wait(1, "reservation")
  client.acquired(owner)
  const waiters = Array.from({ length: 17 }, (_, i) => client.wait(i + 2, "query"))
  client.query("SAVEPOINT PRIVATE_SAVEPOINT_NAME")
  client.queryCompleted()
  now = 20
  const snapshot = diagnostics.snapshot()
  expect(snapshot).toMatchObject({ active: 17, omittedClients: 1 })
  expect(snapshot.clients).toHaveLength(16)
  expect(snapshot.clients[0]).toMatchObject({
    waiting: 17,
    omittedWaiters: 1,
    keyword: "SAVEPOINT",
    transactionDepth: { estimate: 1, approximate: true },
    owner: { fiber: 1, mode: "reservation", ageMs: 10 },
  })
  expect(snapshot.clients[0]?.waiters).toHaveLength(16)
  expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_SAVEPOINT_NAME")
  client.query("/* private */ SELECT secret FROM private_table")
  expect(diagnostics.snapshot().clients[0]?.keyword).toBe("unknown")
  waiters.forEach((waiter) => client.cancelled(waiter))
  client.released(owner)
  expect(diagnostics.snapshot().clients[0]).toMatchObject({ waiting: 0, owner: undefined })
  clients.forEach((client) => client?.close())
  expect(diagnostics.snapshot()).toMatchObject({ active: 0, clients: [] })
  expect(DatabaseDiagnostics.make(false).register("disabled")).toBeUndefined()
})

const it = testEffect(sqliteLayer({ filename: ":memory:", disableWAL: true }))
;(DatabaseDiagnostics.diagnostics.snapshot().enabled ? it.live : it.live.skip)(
  "samples a held native reservation and blocked waiter without SQL or secret content",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const directory = yield* tmpdirScoped()
      yield* sql`SELECT ${"PRIVATE_SAMPLE_PARAMETER"} AS value`
      const holder = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(holder, Exit.void))
      yield* Scope.provide(sql.reserve, holder)
      const waiter = yield* sql`SELECT 42`.pipe(Effect.forkChild({ startImmediately: true }))
      const before = DatabaseDiagnostics.diagnostics.snapshot()
      jest.useFakeTimers()
      const sink = HangDiagnostics.start({ log: directory.path, version: "f032-fixture" })
      try {
        if (!sink?.file) throw new Error("Missing diagnostic sink")
        jest.advanceTimersByTime(1000)
        const sample = readFileSync(sink.file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((row) => row.kind === "sample")
        expect(sample.database.clients[0]).toMatchObject({ waiting: 1, owner: { mode: "reservation" } })
        expect(sample.database.clients[0].queries).toBe(before.clients[0]?.queries)
        expect(sample.database.clients[0].acquired).toBe(before.clients[0]?.acquired)
        expect(JSON.stringify(sample)).not.toContain("PRIVATE_SAMPLE_PARAMETER")
      } finally {
        sink?.close()
        jest.useRealTimers()
      }
      yield* Fiber.interrupt(waiter)
      yield* Scope.close(holder, Exit.void)
    }),
)
;(DatabaseDiagnostics.diagnostics.snapshot().enabled ? it.live : it.live.skip)(
  "classifies explicit SQL transaction statements without retaining names or parameters",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const check = (keyword: string, estimate: number) => {
        const snapshot = DatabaseDiagnostics.diagnostics.snapshot()
        expect(snapshot.clients[0]).toMatchObject({ keyword, transactionDepth: { estimate, approximate: true } })
        expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_")
      }
      yield* sql.unsafe("BEGIN")
      check("BEGIN", 1)
      yield* sql.unsafe("SAVEPOINT PRIVATE_SAVEPOINT")
      check("SAVEPOINT", 2)
      yield* sql.unsafe("ROLLBACK TO PRIVATE_SAVEPOINT")
      check("ROLLBACK", 0)
      yield* sql.unsafe("COMMIT")
      check("COMMIT", 0)
      yield* sql.unsafe("/* PRIVATE_COMMENT */ SELECT ?", ["PRIVATE_PARAMETER"])
      check("unknown", 0)
      yield* sql.unsafe("WITH private_cte AS (SELECT 1) SELECT * FROM private_cte")
      check("unknown", 0)
    }),
)

for (const boundary of ["waiter", "owner"] as const) {
  ;(DatabaseDiagnostics.diagnostics.snapshot().enabled ? it.live : it.live.skip)(
    `cleans borrower diagnostics when cancelled at the automatic ${boundary} registration yield`,
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`SELECT 1 AS value`
        const holder = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(holder, Exit.void))
        if (boundary === "waiter") yield* Scope.provide(sql.reserve, holder)
        const before = DatabaseDiagnostics.diagnostics.snapshot().clients[0]
        if (!before) return yield* Effect.die("Missing SQLite diagnostic client")
        let yielded = false
        const dispatcher = new Scheduler.MixedScheduler("sync")
        const scheduler: Scheduler.Scheduler = {
          executionMode: "sync",
          makeDispatcher: () => dispatcher.makeDispatcher(),
          shouldYield: (fiber) => {
            if (yielded) return false
            const current = DatabaseDiagnostics.diagnostics.snapshot().clients[0]
            // Yield before the next primitive after the native diagnostic mutation.
            yielded = boundary === "waiter" ? current?.waiting === 1 : current?.owner?.fiber === fiber.id
            return yielded
          },
        }
        const query = yield* sql`SELECT 42 AS value`.pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Fiber.interrupt(query)
        const exit = yield* Fiber.await(query)
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        expect(yielded).toBe(true)
        const after = DatabaseDiagnostics.diagnostics.snapshot().clients[0]
        expect(after).toMatchObject({
          waiting: 0,
          waiters: [],
          acquired: before.acquired + (boundary === "owner" ? 1 : 0),
          completed: before.completed + (boundary === "owner" ? 1 : 0),
          queries: before.queries,
          queryCompleted: before.queryCompleted,
        })
        expect(after?.owner?.fiber).toBe(before.owner?.fiber)
        expect(after?.owner?.mode).toBe(before.owner?.mode)
        yield* Scope.close(holder, Exit.void)
        expect(yield* sql`SELECT 7 AS value`).toEqual([{ value: 7 }])
        const reused = DatabaseDiagnostics.diagnostics.snapshot().clients[0]
        expect(reused).toMatchObject({ waiting: 0, waiters: [], owner: undefined })
        expect(reused?.acquired).toBe(reused?.completed)
      }),
  )
}

it.live("settles borrower diagnostics exactly once after successful and failed native statements", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE borrowed (value INTEGER NOT NULL)`
    yield* sql`INSERT INTO borrowed VALUES (1)`
    const snapshot = DatabaseDiagnostics.diagnostics.snapshot()
    const before = snapshot.clients[0]
    const failed = yield* sql`INSERT INTO borrowed VALUES (NULL)`.pipe(Effect.exit)
    expect(Exit.isFailure(failed) && Cause.hasFails(failed.cause)).toBe(true)
    expect(yield* sql`SELECT value FROM borrowed`).toEqual([{ value: 1 }])
    if (!snapshot.enabled) {
      expect(DatabaseDiagnostics.diagnostics.snapshot()).toEqual({
        enabled: false,
        active: 0,
        omittedClients: 0,
        clients: [],
      })
      return
    }
    if (!before) throw new Error("Missing SQLite diagnostic client")
    const after = DatabaseDiagnostics.diagnostics.snapshot().clients[0]
    expect(after).toMatchObject({
      waiting: 0,
      waiters: [],
      owner: undefined,
      acquired: before.acquired + 2,
      completed: before.completed + 2,
      queries: before.queries + 2,
      queryCompleted: before.queryCompleted + 2,
    })
  }),
)

it.live("samples real SQLite held owners and cancelled waiters without acquiring or querying", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`SELECT ${"PRIVATE_SQL_PARAMETER"} AS value`
    const holder = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(holder, Exit.void))
    yield* Scope.provide(sql.reserve, holder)
    const waiter = yield* sql`SELECT 42`.pipe(Effect.forkChild({ startImmediately: true }))
    const before = DatabaseDiagnostics.diagnostics.snapshot()
    if (before.enabled) {
      expect(before.clients).toHaveLength(1)
      expect(before.clients[0]).toMatchObject({ waiting: 1, owner: { mode: "reservation" }, keyword: "SELECT" })
      expect(JSON.stringify(before)).not.toContain("PRIVATE_SQL_PARAMETER")
      expect(DatabaseDiagnostics.diagnostics.snapshot().clients[0]?.queries).toBe(before.clients[0]?.queries)
    }
    yield* Fiber.interrupt(waiter)
    const exit = yield* Fiber.await(waiter)
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    if (before.enabled)
      expect(DatabaseDiagnostics.diagnostics.snapshot().clients[0]).toMatchObject({
        waiting: 0,
        acquired: before.clients[0]?.acquired,
        completed: before.clients[0]?.completed,
        owner: { mode: "reservation" },
      })
    yield* Scope.close(holder, Exit.void)
    expect(yield* sql`SELECT 7 AS value`).toEqual([{ value: 7 }])
  }),
)

it.live("tracks Drizzle's native callback without holding a diagnostic owner during afterCommit", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    const snapshot = DatabaseDiagnostics.diagnostics.snapshot
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const observed: unknown[] = []
    const holder = yield* db
      .transaction(() =>
        sql
          .afterCommit(
            Effect.sync(() => observed.push(snapshot().clients[0]?.owner)).pipe(
              Effect.andThen(sql`SELECT 1`),
              Effect.orDie,
              Effect.asVoid,
            ),
          )
          .pipe(Effect.andThen(Deferred.succeed(started, undefined)), Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(started)
    const waiter = yield* sql`SELECT 2`.values.pipe(Effect.forkChild({ startImmediately: true }))
    if (snapshot().enabled) {
      expect(snapshot().clients[0]).toMatchObject({
        backend: "sqlite-bun",
        owner: { fiber: holder.id, mode: "reservation" },
        waiting: 1,
        transactionDepth: { estimate: 1, approximate: true },
      })
    }
    const interrupt = yield* Fiber.interrupt(waiter).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.yieldNow
    const cancelledWhileHeld = interrupt.pollUnsafe() !== undefined
    const held = snapshot().clients[0]
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(holder)
    yield* Fiber.join(interrupt)
    expect(cancelledWhileHeld).toBe(true)
    expect(observed).toEqual([undefined])
    if (snapshot().enabled) {
      expect(held).toMatchObject({ waiting: 0, owner: { mode: "reservation" } })
      const after = snapshot().clients[0]
      expect(after).toMatchObject({ waiting: 0, owner: undefined, transactionDepth: { estimate: 0 } })
      expect(after?.acquired).toBe(after?.completed)
    }
  }),
)
