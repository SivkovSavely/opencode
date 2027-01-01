import { describe, expect, test } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ManagedCommand } from "@opencode-ai/core/managed-command"
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Logger, Ref, References, Scope } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { randomUUID } from "node:crypto"
import { sql } from "drizzle-orm"
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import { Server } from "../../src/server/server"
import { RuntimeLifecycle } from "../../src/server/runtime-lifecycle"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Database.node])))

const seedSession = Effect.fnUntraced(function* (database: Database.Interface) {
  const projectID = randomUUID()
  const sessionID = randomUUID()
  const now = Date.now()
  yield* database.db.run(sql`
    INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
    VALUES (${projectID}, ${"/tmp"}, ${now}, ${now}, ${JSON.stringify([])})
  `)
  yield* database.db.run(sql`
    INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES (${sessionID}, ${projectID}, ${sessionID}, ${"/tmp"}, ${"test"}, ${"1"}, ${now}, ${now})
  `)
  return sessionID
})

const execution = (database: Database.Interface, sessionID: string) =>
  database.db.get<{ state: string; retry_at: number | null }>(sql`
    SELECT state, retry_at FROM runtime_execution WHERE session_id = ${sessionID}
  `)

const executionDetails = (database: Database.Interface, sessionID: string) =>
  database.db.get<{
    state: string
    desired_active: number
    owner_lineage: string
    owner_instance: string
    fence: number
    retry_at: number | null
    recovery_attempts: number
    owner_pid: number | null
    owner_start_time: string | null
    recovery_preparation_attempts: number
  }>(sql`
    SELECT state, desired_active, owner_lineage, owner_instance, fence, retry_at,
            recovery_attempts, owner_pid, owner_start_time, recovery_preparation_attempts
    FROM runtime_execution
    WHERE session_id = ${sessionID}
  `)

const seedExecution = Effect.fnUntraced(function* (
  database: Database.Interface,
  sessionID: string,
  input: {
    lineage: string
    instance: string
    fence?: number
    state: RuntimeLifecycle.ExecutionState
    retryAt?: number
  },
) {
  const now = Date.now()
  yield* database.db.run(sql`
    INSERT INTO runtime_execution
      (id, session_id, directory, owner_lineage, owner_instance, fence, state, desired_active, retry_at,
       parent_session_id, parent_message_id, parent_call_id, time_created, time_updated)
    VALUES
      (${sessionID}, ${sessionID}, ${"/tmp"}, ${input.lineage}, ${input.instance}, ${input.fence ?? 0},
       ${input.state}, 1, ${input.retryAt ?? null}, NULL, NULL, NULL, ${now}, ${now})
  `)
})

const replaceOwner = Effect.fnUntraced(function* (
  database: Database.Interface,
  sessionID: string,
  ownerInstance: string,
  fence: number,
) {
  yield* database.db.run(sql`
    UPDATE runtime_execution
    SET owner_instance = ${ownerInstance}, fence = ${fence}, time_updated = ${Date.now()}
    WHERE session_id = ${sessionID}
  `)
})

test("recovery diagnostics redact parse input, credentials and attached error payloads", () => {
  for (const message of [
    'JSON Parse error: Unexpected EOF "private-input"',
    "Unexpected token private-input in JSON at position 0",
    "Unexpected identifier private-input",
    "Failed request body: private-input",
    "Failed https://example.test/private-input?token=private-input",
    "Request failed: Authorization=private-input",
    "Request failed: Bearer private-input",
  ]) {
    const error = Object.assign(new SyntaxError(message), { request: { prompt: "private-input" } })
    error.cause = error
    const fields = RuntimeLifecycle.recoveryFailureFields(Cause.die(error), "model-history")
    expect(fields).toMatchObject({ operation: "model-history", phase: "model-history", errorType: "SyntaxError" })
    expect(JSON.stringify(fields)).not.toContain("private-input")
    expect(fields.errorMessage?.length).toBeLessThanOrEqual(512)
    expect(fields.errorStack?.split("\n").length).toBeLessThanOrEqual(8)
  }
})

test("recovery diagnostics omit non-Error values and survive throwing error accessors", () => {
  const payload = {
    message: "private-input",
    toString() {
      throw new Error("must not inspect private-input")
    },
  }
  expect(RuntimeLifecycle.recoveryFailureFields(Cause.fail(payload), "preparation")).toMatchObject({
    errorType: "object",
    errorMessage: "Non-Error failure (payload omitted)",
  })
  const error = Object.defineProperty(new Error(), "message", {
    get() {
      throw new Error("must not inspect private-input")
    },
  })
  expect(RuntimeLifecycle.recoveryFailureFields(Cause.die(error), "preparation")).toMatchObject({
    errorType: "Error",
    errorMessage: "Error message unavailable (accessor omitted)",
  })
  expect(RuntimeLifecycle.recoveryFailureFields(Cause.empty, "phase".repeat(1000))).toMatchObject({
    operation: "phase".repeat(16),
    phase: "phase".repeat(16),
  })
})

test("recovery diagnostics do not render query parameters or invoke error accessors", () => {
  let rendered = 0
  const error = new EffectDrizzleQueryError({
    query: "INSERT INTO message (data) VALUES (?)",
    params: [
      {
        toString() {
          rendered++
          return "private-input".repeat(100_000)
        },
      },
    ],
    cause: new Error("write failed"),
  })
  const fields = RuntimeLifecycle.recoveryFailureFields(Cause.fail(error), "assistant-finalization")
  expect(rendered).toBe(0)
  expect(fields).toMatchObject({ errorType: "EffectDrizzleQueryError" })
  expect(JSON.stringify(fields)).not.toContain("private-input")

  const accessed: string[] = []
  const guarded = new Error()
  for (const key of ["name", "message", "stack"]) {
    Object.defineProperty(guarded, key, {
      get() {
        accessed.push(key)
        return "private-input".repeat(100_000)
      },
    })
  }
  expect(JSON.stringify(RuntimeLifecycle.recoveryFailureFields(Cause.die(guarded), "preparation"))).not.toContain(
    "private-input",
  )
  expect(accessed).toEqual([])
})

describe("runtime lifecycle", () => {
  for (const state of ["active", "retry_wait", "parked"] as const) {
    it.live(`config reload rejects ${state} owners until every admission releases without mutating sessions`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
        const sessionID = yield* seedSession(database)
        const admission = yield* runtime.admit({ sessionID, directory: "/tmp" })
        yield* runtime.admit({ sessionID, directory: "/tmp" })
        if (state === "retry_wait") yield* runtime.retry(sessionID, Date.now() + 60_000)
        if (state === "parked") yield* runtime.park(sessionID)
        const invalidated = yield* Deferred.make<void>()
        const session = yield* database.db.get(sql`SELECT * FROM session WHERE id = ${sessionID}`)

        for (const release of [false, true]) {
          if (release) yield* runtime.release(sessionID, admission.fence)
          const row = yield* database.db.get(sql`SELECT * FROM runtime_execution WHERE session_id = ${sessionID}`)
          const status = yield* runtime.status()
          const error = yield* runtime.withConfigReload(Deferred.succeed(invalidated, undefined)).pipe(Effect.flip)
          expect(error).toBeInstanceOf(RuntimeLifecycle.ConfigReloadBusyError)
          expect(error.message).toBe("Configuration reload requires an idle runtime")
          expect(yield* Deferred.isDone(invalidated)).toBe(false)
          expect(yield* runtime.status()).toEqual(status)
          expect(yield* database.db.get(sql`SELECT * FROM session WHERE id = ${sessionID}`)).toEqual(session)
          expect(yield* database.db.get(sql`SELECT * FROM runtime_execution WHERE session_id = ${sessionID}`)).toEqual(
            row,
          )
        }

        yield* runtime.release(sessionID, admission.fence)
        const row = yield* database.db.get(sql`SELECT * FROM runtime_execution WHERE session_id = ${sessionID}`)
        const status = yield* runtime.status()
        expect(yield* runtime.withConfigReload(Effect.succeed("reloaded"))).toBe("reloaded")
        expect(yield* runtime.status()).toEqual(status)
        expect(yield* database.db.get(sql`SELECT * FROM session WHERE id = ${sessionID}`)).toEqual(session)
        expect(yield* database.db.get(sql`SELECT * FROM runtime_execution WHERE session_id = ${sessionID}`)).toEqual(
          row,
        )
      }),
    )
  }

  it.live("config reload rejects an outstanding cancellation owner after its execution releases", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
      const sessionID = yield* seedSession(database)
      const admission = yield* runtime.admit({ sessionID, directory: "/tmp" })
      expect(yield* runtime.cancel(sessionID)).toBe(true)
      yield* runtime.release(sessionID, admission.fence)
      expect((yield* runtime.status()).active).toBe(0)
      const row = yield* executionDetails(database, sessionID)
      expect(yield* runtime.withConfigReload(Effect.void).pipe(Effect.flip)).toBeInstanceOf(
        RuntimeLifecycle.ConfigReloadBusyError,
      )
      expect(yield* executionDetails(database, sessionID)).toEqual(row)
      yield* runtime.finishCancel(sessionID)
      expect(yield* runtime.withConfigReload(Effect.succeed("reloaded"))).toBe("reloaded")
    }),
  )

  it.live("config reload rejects unfinished startup recovery even with no execution slots", () =>
    Effect.gen(function* () {
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), startupRecovery: true }, yield* Effect.scope)
      expect(yield* runtime.withConfigReload(Effect.void).pipe(Effect.flip)).toBeInstanceOf(
        RuntimeLifecycle.ConfigReloadBusyError,
      )
      yield* runtime.finishStartupRecovery()
      expect(yield* runtime.withConfigReload(Effect.succeed("reloaded"))).toBe("reloaded")
    }),
  )

  it.live("config reload rejects a cancelled recovery continuation until it returns", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Effect.scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      yield* seedExecution(database, sessionID, { lineage, instance: randomUUID(), state: "parked" })
      const runtime = RuntimeLifecycle.make({ lineage, startupRecovery: true }, scope, database)
      const started = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      yield* runtime.recover(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))))
      yield* runtime.finishStartupRecovery()
      yield* awaitWithTimeout(Deferred.await(started), "recovery did not start")
      expect(yield* runtime.withConfigReload(Effect.void).pipe(Effect.flip)).toBeInstanceOf(
        RuntimeLifecycle.ConfigReloadBusyError,
      )
      expect(yield* runtime.cancel(sessionID)).toBe(true)
      yield* runtime.finishCancel(sessionID)
      expect(yield* runtime.withConfigReload(Effect.void).pipe(Effect.flip)).toBeInstanceOf(
        RuntimeLifecycle.ConfigReloadBusyError,
      )
      yield* Deferred.succeed(finish, undefined)
      yield* awaitWithTimeout(runtime.waitForIdle(sessionID), "recovery owner did not release")
      expect(yield* runtime.withConfigReload(Effect.succeed("reloaded"))).toBe("reloaded")
      expect((yield* executionDetails(database, sessionID))?.state).toBe("cancelled")
    }),
  )

  it.live("config reload ignores completed guarded recovery preparation markers", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
      const sessionID = yield* seedSession(database)
      yield* seedExecution(database, sessionID, {
        lineage: runtime.identity.lineage,
        instance: runtime.identity.instance,
        state: "active",
      })
      yield* runtime.runHandoffRecovery(
        [
          {
            sessionID,
            directory: "/tmp",
            ownerLineage: runtime.identity.lineage,
            ownerInstance: runtime.identity.instance,
            fence: 0,
            state: "active",
            recoveryAttempts: 0,
            recoveryPreparationAttempts: 0,
          },
        ],
        () => runtime.recoveryPrepared(sessionID),
      )
      yield* awaitWithTimeout(runtime.waitForIdle(sessionID), "guarded recovery did not finish")
      expect((yield* executionDetails(database, sessionID))?.state).toBe("completed")
      expect(yield* runtime.withConfigReload(Effect.succeed("reloaded"))).toBe("reloaded")
    }),
  )

  for (const operation of [
    "admission",
    "recovery",
    "durable mutation",
    "restart",
    "notification",
    "notification claim",
  ] as const) {
    it.live(`config reload holds the barrier until invalidation finishes before ${operation}`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
        const sessionID = yield* seedSession(database)
        if (operation === "recovery")
          yield* seedExecution(database, sessionID, {
            lineage: runtime.identity.lineage,
            instance: randomUUID(),
            state: "parked",
          })
        if (operation === "notification claim") {
          yield* runtime.admit({
            sessionID,
            directory: "/tmp",
            parentSessionID: yield* seedSession(database),
            parentCallID: "task-call",
            parentMode: "background",
          })
          yield* runtime.release(sessionID)
        }
        const entered = yield* Deferred.make<void>()
        const finish = yield* Deferred.make<void>()
        const attempted = yield* Deferred.make<void>()
        const proceeded = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined))
        const order: string[] = []
        const reload = yield* runtime
          .withConfigReload(
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(finish)
              order.push("reloaded")
              return "result"
            }),
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        const proceed = Effect.sync(() => order.push(operation)).pipe(
          Effect.andThen(Deferred.succeed(proceeded, undefined)),
          Effect.asVoid,
        )
        const contender = yield* Effect.gen(function* () {
          yield* Deferred.succeed(attempted, undefined)
          if (operation === "admission") {
            const admission = yield* runtime.admit({ sessionID, directory: "/tmp" })
            yield* proceed
            yield* runtime.release(sessionID, admission.fence)
            return
          }
          if (operation === "recovery") return yield* runtime.recover(() => proceed)
          if (operation === "notification") return yield* runtime.scheduleNotification(sessionID, proceed)
          if (operation === "notification claim") {
            expect(yield* runtime.claimParentNotification(sessionID, "task-call")).toBe(true)
            yield* proceed
            yield* runtime.acknowledgeParentNotification(sessionID, "task-call")
            return
          }
          if (operation === "durable mutation") return yield* runtime.withDurableAdmission(proceed)
          yield* runtime.request("restart")
          yield* proceed
        }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(attempted)
        yield* Effect.yieldNow
        expect(yield* Deferred.isDone(proceeded)).toBe(false)
        expect((yield* runtime.status()).state).toBe("running")
        yield* Deferred.succeed(finish, undefined)
        expect(yield* awaitWithTimeout(Fiber.join(reload), "reload did not finish")).toBe("result")
        yield* awaitWithTimeout(Fiber.join(contender), "runtime operation did not finish")
        yield* awaitWithTimeout(Deferred.await(proceeded), "runtime operation did not proceed")
        expect(order).toEqual(["reloaded", operation])
      }),
    )
  }

  it.live("config reload waits for the durable admission owner before invalidating", () =>
    Effect.gen(function* () {
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope)
      const entered = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const invalidated = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined))
      const mutation = yield* runtime
        .withDurableAdmission(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(finish))))
        .pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      const reload = yield* runtime
        .withConfigReload(Deferred.succeed(invalidated, undefined))
        .pipe(Effect.forkChild({ startImmediately: true }))
      expect(yield* Deferred.isDone(invalidated)).toBe(false)
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(mutation)
      yield* awaitWithTimeout(Fiber.join(reload), "reload did not acquire durable admission")
      expect(yield* Deferred.isDone(invalidated)).toBe(true)
    }),
  )

  it.live("config reload releases both locks after failure or interruption and rejects draining", () =>
    Effect.gen(function* () {
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope)
      expect(yield* runtime.withConfigReload(Effect.fail("expected")).pipe(Effect.flip)).toBe("expected")
      expect(yield* runtime.withConfigReload(Effect.succeed(42))).toBe(42)
      const entered = yield* Deferred.make<void>()
      const reload = yield* runtime
        .withConfigReload(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)))
        .pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(reload)
      expect(yield* awaitWithTimeout(runtime.withConfigReload(Effect.succeed(42)), "reload locks leaked")).toBe(42)
      yield* runtime.request("shutdown")
      expect(yield* runtime.withConfigReload(Effect.void).pipe(Effect.flip)).toBeInstanceOf(
        RuntimeLifecycle.ConfigReloadBusyError,
      )
    }),
  )

  it.live("config reload does not leak either lock at automatic yield boundaries", () =>
    Effect.gen(function* () {
      for (const budget of [32, 2048]) {
        const scope = yield* Scope.make()
        const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, scope)
        const leaks: number[] = []
        for (let padding = Math.max(0, budget - 68); padding < budget + 52; padding++) {
          const reload = yield* Effect.gen(function* () {
            for (let i = 0; i < padding; i++) yield* Effect.sync(() => {})
            yield* runtime.withConfigReload(Effect.never)
          }).pipe(
            Effect.provideService(References.MaxOpsBeforeYield, budget),
            Effect.forkChild({ startImmediately: true }),
          )
          yield* Fiber.interrupt(reload)
          const reused = yield* runtime
            .withConfigReload(Effect.service(References.PreventSchedulerYield))
            .pipe(Effect.timeoutOption("50 millis"))
          if (reused._tag === "None") {
            expect(
              (yield* runtime.withDurableAdmission(Effect.void).pipe(Effect.timeoutOption("50 millis")))._tag,
            ).toBe("Some")
            leaks.push(padding)
            break
          }
          expect(reused.value).toBe(false)
        }
        expect(leaks).toEqual([])
        expect((yield* runtime.request("shutdown").pipe(Effect.timeoutOption("200 millis")))._tag).toBe("Some")
        yield* Scope.close(scope, Exit.void)
      }
    }),
  )

  it.live("config reload rejects managed preparation without an execution slot", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
      const sessionID = yield* seedSession(database)
      yield* ManagedCommand.coverRoot(database, sessionID)
      const entered = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const command = yield* runtime
        .runManagedCommand(
          sessionID,
          async () => {
            await Effect.runPromise(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(finish))))
            return {
              start: async () => ({ cleanup: "confirmed" as const }),
              cancel: async () => ({ cleanup: "confirmed" as const }),
            }
          },
          undefined,
          { preparation: "process-free" },
        )
        .pipe(Effect.forkChild)
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(finish, undefined).pipe(Effect.andThen(runtime.waitForIdle(sessionID))),
      )
      yield* Deferred.await(entered)
      expect(yield* runtime.ownershipFence(sessionID)).toBeUndefined()
      expect(yield* runtime.withConfigReload(Effect.void).pipe(Effect.flip)).toBeInstanceOf(
        RuntimeLifecycle.ConfigReloadBusyError,
      )
      yield* Deferred.succeed(finish, undefined)
      yield* awaitWithTimeout(Fiber.join(command), "managed preparation did not settle")
      expect(yield* runtime.withConfigReload(Effect.succeed("reloaded"))).toBe("reloaded")
    }),
  )

  it.live("config reload rejects notification work after execution slots are empty", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
      const sessionID = yield* seedSession(database)
      const started = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      yield* runtime.scheduleNotification(
        sessionID,
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      )
      yield* awaitWithTimeout(Deferred.await(started), "notification did not start")
      expect((yield* runtime.status()).active).toBe(0)
      expect(yield* runtime.withConfigReload(Effect.void).pipe(Effect.flip)).toBeInstanceOf(
        RuntimeLifecycle.ConfigReloadBusyError,
      )
      yield* Deferred.succeed(finish, undefined)
      expect(
        yield* pollWithTimeout(
          runtime
            .withConfigReload(Effect.succeed("reloaded"))
            .pipe(Effect.catchTag("ConfigReloadBusyError", () => Effect.succeed(undefined))),
          "notification ownership did not release",
        ),
      ).toBe("reloaded")
    }),
  )

  it.live("config reload rejects a claimed notification until acknowledgement", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
      const parentID = yield* seedSession(database)
      const childID = yield* seedSession(database)
      yield* runtime.admit({
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: parentID,
        parentCallID: "task-call",
        parentMode: "background",
      })
      yield* runtime.release(childID)
      expect(yield* runtime.claimParentNotification(childID, "task-call")).toBe(true)
      expect((yield* runtime.status()).active).toBe(0)
      expect(yield* runtime.withConfigReload(Effect.void).pipe(Effect.flip)).toBeInstanceOf(
        RuntimeLifecycle.ConfigReloadBusyError,
      )
      yield* runtime.acknowledgeParentNotification(childID, "task-call")
      expect(yield* runtime.withConfigReload(Effect.succeed("reloaded"))).toBe("reloaded")
    }),
  )

  it.live("config reload permits the ownerless embedded runtime", () =>
    Effect.gen(function* () {
      const runtime = RuntimeLifecycle.unavailable()
      expect(yield* runtime.withConfigReload(Effect.succeed("reloaded"))).toBe("reloaded")
      expect(yield* runtime.withConfigReload(Effect.fail("expected")).pipe(Effect.flip)).toBe("expected")
    }),
  )

  it.live("finishes an admitted durable commit before closing admission for draining", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
      const sessionID = yield* seedSession(database)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const requesting = yield* Deferred.make<void>()
      const order: string[] = []
      const mutation = yield* runtime
        .withDurableAdmission(
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            yield* database.db.transaction(() =>
              database.db.run(sql`UPDATE session SET title = 'admitted' WHERE id = ${sessionID}`),
            )
            order.push("committed")
          }),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      const request = yield* Effect.gen(function* () {
        yield* Deferred.succeed(requesting, undefined)
        const status = yield* runtime.request("shutdown")
        order.push("draining")
        return status
      }).pipe(Effect.forkChild)
      yield* Deferred.await(requesting)
      expect((yield* runtime.status()).state).toBe("running")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(mutation)
      yield* Fiber.join(request)
      expect(order).toEqual(["committed", "draining"])
      const rejected = yield* runtime
        .withDurableAdmission(database.db.run(sql`UPDATE session SET title = 'late' WHERE id = ${sessionID}`))
        .pipe(Effect.exit)
      expect(Exit.isFailure(rejected)).toBe(true)
      expect(yield* database.db.get(sql`SELECT title FROM session WHERE id = ${sessionID}`)).toEqual({
        title: "admitted",
      })
    }),
  )

  it.live("releases durable admission permits on typed failure and interruption", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
      const failed = yield* runtime.withDurableAdmission(Effect.fail("expected")).pipe(Effect.exit)
      expect(Exit.isFailure(failed)).toBe(true)
      expect(yield* runtime.withDurableAdmission(Effect.succeed(42))).toBe(42)
      const entered = yield* Deferred.make<void>()
      const mutation = yield* runtime
        .withDurableAdmission(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)))
        .pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(mutation)
      expect((yield* runtime.request("shutdown")).state).not.toBe("running")
      expect(Exit.isFailure(yield* runtime.withDurableAdmission(Effect.void).pipe(Effect.exit))).toBe(true)
    }),
  )

  it.live("does not leak durable admission at automatic yield boundaries", () =>
    Effect.gen(function* () {
      for (const budget of [32, 2048]) {
        const scope = yield* Scope.make()
        const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, scope)
        const leaks: number[] = []
        for (let padding = Math.max(0, budget - 68); padding < budget + 52; padding++) {
          const mutation = yield* Effect.gen(function* () {
            for (let i = 0; i < padding; i++) yield* Effect.sync(() => {})
            yield* runtime.withDurableAdmission(Effect.never)
          }).pipe(
            Effect.provideService(References.MaxOpsBeforeYield, budget),
            Effect.forkChild({ startImmediately: true }),
          )
          yield* Fiber.interrupt(mutation)
          const reused = yield* runtime
            .withDurableAdmission(Effect.service(References.PreventSchedulerYield))
            .pipe(Effect.timeoutOption("50 millis"))
          if (reused._tag === "None") {
            leaks.push(padding)
            break
          }
          expect(reused.value).toBe(false)
        }
        expect(leaks).toEqual([])
        expect((yield* runtime.request("shutdown").pipe(Effect.timeoutOption("200 millis")))._tag).toBe("Some")
        yield* Scope.close(scope, Exit.void)
      }
    }),
  )

  it.live("interrupts a durable admission waiter without affecting its owner", () =>
    Effect.gen(function* () {
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const owner = yield* runtime
        .withDurableAdmission(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
        .pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      const waiter = yield* runtime.withDurableAdmission(Effect.void).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect((yield* Fiber.interrupt(waiter).pipe(Effect.timeoutOption("200 millis")))._tag).toBe("Some")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(owner)
      expect(yield* runtime.withDurableAdmission(Effect.succeed("reused"))).toBe("reused")
      expect((yield* runtime.request("shutdown")).state).not.toBe("running")
    }),
  )

  it.live("coordinates scope-finalizer draining with in-flight durable admission", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const database = yield* Database.Service
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, scope, database)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const mutation = yield* runtime
        .withDurableAdmission(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
        .pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild)
      expect((yield* runtime.status()).state).toBe("running")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(mutation)
      yield* Fiber.join(closing)
      expect(Exit.isFailure(yield* runtime.withDurableAdmission(Effect.void).pipe(Effect.exit))).toBe(true)
    }),
  )

  test("reports the listener runtime and rejects unsupported restart", async () => {
    const listener = await Server.listen({ hostname: "127.0.0.1", port: 0 })
    try {
      const status = await fetch(new URL("/global/runtime", listener.url))
      expect(status.status).toBe(200)
      const info = await status.json()
      expect(info.state).toBe("running")

      const restart = await fetch(new URL("/global/runtime/restart", listener.url), { method: "POST" })
      expect(restart.status).toBe(info.restartSupported ? 200 : 400)
      if (info.restartSupported) await listener.lifecycle.awaitStop
    } finally {
      try {
        await listener.stop(true)
      } finally {
        RuntimeLifecycle.setCurrent(RuntimeLifecycle.unavailable())
      }
    }
  })

  test("shutdown request is accepted and reaches quiescence", async () => {
    const listener = await Server.listen({ hostname: "127.0.0.1", port: 0 })
    try {
      const response = await fetch(new URL("/global/runtime/shutdown", listener.url), { method: "POST" })
      expect(response.status).toBe(200)
      await listener.lifecycle.awaitStop
      expect((await response.json()).state).toBe("stopping")
    } finally {
      try {
        await listener.stop(true)
      } finally {
        RuntimeLifecycle.setCurrent(RuntimeLifecycle.unavailable())
      }
    }
  })

  it.effect("does not poison local admission after a foreign-owner rejection", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const foreignInstance = randomUUID()
      const sessionID = yield* seedSession(database)
      yield* seedExecution(database, sessionID, {
        lineage,
        instance: foreignInstance,
        fence: 4,
        state: "active",
      })
      const runtime = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)

      const first = yield* runtime.admit({ sessionID, directory: "/tmp" }).pipe(Effect.exit)
      expect(Exit.isFailure(first)).toBe(true)
      expect((yield* runtime.status()).active).toBe(0)

      const second = yield* runtime.admit({ sessionID, directory: "/tmp" }).pipe(Effect.exit)
      expect(Exit.isFailure(second)).toBe(true)
      expect((yield* runtime.status()).active).toBe(0)
      expect((yield* executionDetails(database, sessionID))?.owner_instance).toBe(foreignInstance)
    }),
  )

  it.effect("rejects parked and retry_wait admission without local state", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const runtime = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)

      yield* Effect.forEach(
        ["parked", "retry_wait"] as const,
        (state) =>
          Effect.gen(function* () {
            const sessionID = yield* seedSession(database)
            yield* seedExecution(database, sessionID, {
              lineage,
              instance: randomUUID(),
              state,
              retryAt: state === "retry_wait" ? Date.now() + 10_000 : undefined,
            })
            const result = yield* runtime.admit({ sessionID, directory: "/tmp" }).pipe(Effect.exit)
            expect(Exit.isFailure(result)).toBe(true)
            expect((yield* runtime.status()).active).toBe(0)
          }),
        { discard: true },
      )
    }),
  )

  it.effect("commits durable and local state together after successful admission", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const instance = randomUUID()
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage, instance }, scope, database)

      expect(yield* runtime.ownershipFence(sessionID)).toBeUndefined()
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      expect((yield* runtime.status()).active).toBe(1)
      expect(yield* runtime.beforeTurn(sessionID)).toBe(true)
      expect(yield* runtime.ownershipFence(sessionID)).toBe(0)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "active",
        desired_active: 1,
        owner_lineage: lineage,
        owner_instance: instance,
        fence: 0,
        retry_at: null,
      })

      yield* runtime.release(sessionID)
      expect(yield* runtime.ownershipFence(sessionID)).toBeUndefined()
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      expect((yield* executionDetails(database, sessionID))?.fence).toBe(1)
      expect(yield* runtime.ownershipFence(sessionID)).toBe(1)
      yield* runtime.release(sessionID)
    }),
  )

  it.effect("fails closed when fenced transitions lose ownership", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const runtime = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const sessionID = yield* seedSession(database)
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* replaceOwner(database, sessionID, randomUUID(), 1)

      expect(Exit.isFailure(yield* runtime.park(sessionID).pipe(Effect.exit))).toBe(true)
      expect(Exit.isFailure(yield* runtime.retry(sessionID, Date.now() + 10_000).pipe(Effect.exit))).toBe(true)
      expect((yield* executionDetails(database, sessionID))?.state).toBe("active")
      expect((yield* runtime.status()).active).toBe(1)

      expect((yield* runtime.request("shutdown")).state).toBe("draining")
      expect((yield* runtime.status()).active).toBe(1)
      yield* runtime.release(sessionID)
      expect((yield* executionDetails(database, sessionID))?.state).toBe("active")
      expect((yield* runtime.status()).state).toBe("stopping")

      const retryRuntime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      const retrySessionID = yield* seedSession(database)
      yield* retryRuntime.admit({ sessionID: retrySessionID, directory: "/tmp" })
      yield* retryRuntime.retry(retrySessionID, Date.now() + 10_000)
      yield* replaceOwner(database, retrySessionID, randomUUID(), 1)
      expect(Exit.isFailure(yield* retryRuntime.resumeRetry(retrySessionID).pipe(Effect.exit))).toBe(true)
      expect((yield* executionDetails(database, retrySessionID))?.state).toBe("retry_wait")
      expect((yield* retryRuntime.status()).active).toBe(1)
    }),
  )

  it.effect("takes over an active execution only after process identity proves its owner dead", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const oldInstance = randomUUID()
      const newInstance = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: oldInstance }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })

      const attempts = yield* Ref.make(0)
      const replacement = RuntimeLifecycle.make({ lineage, instance: newInstance }, scope, database)
      yield* replacement.recover(() => Ref.update(attempts, (value) => value + 1))
      expect(yield* Ref.get(attempts)).toBe(0)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "active",
        owner_instance: oldInstance,
        fence: 0,
        recovery_attempts: 0,
      })

      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
      `)
      const started = yield* Deferred.make<void>()
      const allowCompletion = yield* Deferred.make<void>()
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          yield* Ref.update(attempts, (value) => value + 1)
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(allowCompletion)
        }),
      )
      yield* Deferred.await(started)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "active",
        owner_lineage: lineage,
        owner_instance: newInstance,
        fence: 1,
        recovery_attempts: 1,
      })
      expect(yield* old.beforeTurn(sessionID)).toBe(false)
      yield* old.release(sessionID)
      expect((yield* old.status()).active).toBe(0)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({ owner_instance: newInstance, fence: 1 })
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "active",
        owner_instance: newInstance,
        fence: 1,
      })

      yield* replacement.recover(() => Ref.update(attempts, (value) => value + 1))
      expect(yield* Ref.get(attempts)).toBe(1)
      yield* Deferred.succeed(allowCompletion, undefined)
      while ((yield* execution(database, sessionID))?.state !== "completed") yield* Effect.yieldNow
      expect((yield* executionDetails(database, sessionID))?.state).toBe("completed")
    }),
  )

  it.effect("does not steal a live retry_wait execution from another runtime instance", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const oldInstance = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: oldInstance }, scope, database)
      const retryAt = (yield* Clock.currentTimeMillis) + 1_000
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.retry(sessionID, retryAt)

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const attempts = yield* Ref.make(0)
      yield* replacement.recover(() => Ref.update(attempts, (value) => value + 1))

      expect(yield* Ref.get(attempts)).toBe(0)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "retry_wait",
        owner_instance: oldInstance,
        fence: 0,
        retry_at: retryAt,
        recovery_attempts: 0,
      })

      yield* TestClock.adjust(1_000)
      expect(yield* old.resumeRetry(sessionID)).toBe(true)
      expect(yield* old.beforeTurn(sessionID)).toBe(true)
      yield* old.release(sessionID)
      expect((yield* executionDetails(database, sessionID))?.state).toBe("completed")
    }),
  )

  it.effect("recovers retry_wait only after its owner is proven dead", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.retry(sessionID, (yield* Clock.currentTimeMillis) - 1)
      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
      `)

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const started = yield* Deferred.make<void>()
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          yield* replacement.recoveryPrepared(sessionID)
          yield* Deferred.succeed(started, undefined)
        }),
      )
      yield* Deferred.await(started)
      while ((yield* execution(database, sessionID))?.state !== "completed") yield* Effect.yieldNow
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "completed",
        owner_instance: replacement.identity.instance,
        fence: 1,
        recovery_attempts: 0,
      })
    }),
  )

  it.effect("releases startup recovery setup slots after preparation while runs remain active", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const old = RuntimeLifecycle.make({ lineage }, scope, database)
      const sessions: string[] = yield* Effect.forEach([0, 1, 2], () => seedSession(database))
      for (const sessionID of sessions) {
        yield* old.admit({ sessionID, directory: "/tmp" })
        yield* database.db.run(sql`UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}`)
      }
      const runtime = RuntimeLifecycle.make({ lineage, instance: randomUUID(), startupRecovery: true }, scope, database)
      const started = yield* Ref.make<string[]>([])
      const prepared = yield* Effect.forEach(sessions, () => Deferred.make<void>())
      const startSignals = yield* Effect.forEach(sessions, () => Deferred.make<void>())
      const finish = yield* Deferred.make<void>()
      yield* runtime.recover((record) =>
        Effect.gen(function* () {
          const index = yield* Ref.modify(
            started,
            (items): readonly [number, string[]] => [items.length, [...items, record.sessionID]],
          )
          const signal = startSignals[index]
          if (signal) yield* Deferred.succeed(signal, undefined)
          yield* runtime.recoveryPrepared(record.sessionID)
          const ready = prepared[sessions.indexOf(record.sessionID)]
          if (ready) yield* Deferred.succeed(ready, undefined)
          yield* Deferred.await(finish)
        }),
      )
      const firstSignal = startSignals[0]
      if (firstSignal) yield* Deferred.await(firstSignal)
      const firstSession = (yield* Ref.get(started))[0]
      const firstPrepared = firstSession ? prepared[sessions.indexOf(firstSession)] : undefined
      if (firstPrepared) yield* Deferred.await(firstPrepared)
      expect(yield* Ref.get(started)).toHaveLength(1)
      if (firstSession) expect(yield* execution(database, firstSession)).toMatchObject({ state: "active" })
      yield* TestClock.adjust(Duration.seconds(2))
      const secondSignal = startSignals[1]
      if (secondSignal) yield* Deferred.await(secondSignal)
      const secondSession = (yield* Ref.get(started))[1]
      const secondPrepared = secondSession ? prepared[sessions.indexOf(secondSession)] : undefined
      if (secondPrepared) yield* Deferred.await(secondPrepared)
      expect(yield* Ref.get(started)).toHaveLength(2)
      if (secondSession) expect(yield* execution(database, secondSession)).toMatchObject({ state: "active" })
      yield* TestClock.adjust(Duration.seconds(2))
      const thirdSignal = startSignals[2]
      if (thirdSignal) yield* Deferred.await(thirdSignal)
      expect(yield* Ref.get(started)).toHaveLength(3)
      yield* Deferred.succeed(finish, undefined)
    }),
  )

  it.effect("allows only one replacement runtime to claim a crash execution", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
      `)
      const replacement1 = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const replacement2 = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const started = yield* Deferred.make<void>()
      const allowComplete = yield* Deferred.make<void>()
      const executions = yield* Ref.make(0)
      const run = () =>
        Effect.gen(function* () {
          const count = yield* Ref.updateAndGet(executions, (value) => value + 1)
          if (count === 1) {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(allowComplete)
          }
        })
      yield* replacement1.recover(run)
      yield* replacement2.recover(run)
      yield* Deferred.await(started)
      expect(yield* Ref.get(executions)).toBe(1)
      const claimed = yield* executionDetails(database, sessionID)
      expect(
        claimed?.owner_instance === replacement1.identity.instance ||
          claimed?.owner_instance === replacement2.identity.instance,
      ).toBe(true)
      expect(claimed).toMatchObject({
        state: "active",
        fence: 1,
        recovery_attempts: 1,
      })
      yield* Deferred.succeed(allowComplete, undefined)
      while ((yield* execution(database, sessionID))?.state !== "completed") yield* Effect.yieldNow
      expect(yield* Ref.get(executions)).toBe(1)
    }),
  )

  it.effect("holds startup admission until crash tools have been reconciled", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
      `)
      const runtime = RuntimeLifecycle.make({ lineage, instance: randomUUID(), startupRecovery: true }, scope, database)
      const started = yield* Deferred.make<void>()
      const prepare = yield* Deferred.make<void>()
      const prepared = yield* Deferred.make<void>()
      yield* runtime.recover(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(prepare)
          yield* runtime.recoveryPrepared(sessionID)
          yield* Deferred.succeed(prepared, undefined)
        }),
      )
      yield* runtime.finishStartupRecovery()
      yield* Deferred.await(started)

      const admissionStarted = yield* Deferred.make<void>()
      const admitted = yield* Deferred.make<void>()
      yield* Effect.gen(function* () {
        yield* Deferred.succeed(admissionStarted, undefined)
        yield* runtime.admit({ sessionID, directory: "/tmp" })
        yield* Deferred.succeed(admitted, undefined)
      }).pipe(Effect.forkChild)
      yield* Deferred.await(admissionStarted)
      yield* Effect.yieldNow
      expect(yield* Deferred.isDone(admitted)).toBe(false)

      yield* Deferred.succeed(prepare, undefined)
      yield* Deferred.await(prepared)
      yield* Deferred.await(admitted)
      yield* runtime.release(sessionID)
    }),
  )

  it.effect("startup admission holds interrupted unattended execution instead of replaying it interactively", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Effect.scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp", unattendedMessageID: "msg_interrupted" })
      yield* old.park(sessionID)
      yield* old.release(sessionID)
      // A delegated Task has no session_goal row of its own.
      const runtime = RuntimeLifecycle.make({ lineage, startupRecovery: true }, scope, database)
      const replay = yield* Deferred.make<void>()
      yield* runtime.recover(() => Deferred.succeed(replay, undefined))
      yield* runtime.finishStartupRecovery()
      yield* runtime.waitForIdle(sessionID)
      expect((yield* executionDetails(database, sessionID))?.state).toBe("recovery_needed")
      expect(Deferred.isDoneUnsafe(replay)).toBe(false)
    }),
  )

  it.effect("a paused goal's stale running message does not quarantine a later interactive execution", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Effect.scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp", unattendedMessageID: "msg_old" })
      yield* old.release(sessionID)
      yield* database.db.run(sql`INSERT INTO session_goal(session_id,data) VALUES(${sessionID},'{"status":"paused","stage":"executor","running":"msg_old"}')`)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.park(sessionID)
      yield* old.release(sessionID)
      const runtime = RuntimeLifecycle.make({ lineage, startupRecovery: true }, scope, database)
      const replay = yield* Deferred.make<void>()
      yield* runtime.recover(() => Deferred.succeed(replay, undefined))
      yield* runtime.finishStartupRecovery()
      yield* runtime.waitForIdle(sessionID)
      expect(Deferred.isDoneUnsafe(replay)).toBe(true)
    }),
  )

  it.effect("startup admission waits for a paced claim and its native continuation", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Effect.scope
      const lineage = randomUUID()
      const ids = [yield* seedSession(database), yield* seedSession(database)]
      const old = RuntimeLifecycle.make({ lineage }, scope, database)
      for (const sessionID of ids) {
        yield* old.admit({ sessionID, directory: "/tmp" })
        yield* old.park(sessionID)
        yield* old.release(sessionID)
      }
      const runtime = RuntimeLifecycle.make({ lineage, startupRecovery: true }, scope, database)
      const first = yield* Deferred.make<string>()
      yield* runtime.recover(record => Deferred.succeed(first, record.sessionID))
      yield* runtime.finishStartupRecovery()
      const pending = (yield* Deferred.await(first)) === ids[0] ? ids[1] : ids[0]
      yield* runtime.waitForIdle(pending)
      expect((yield* executionDetails(database, pending))?.state).toBe("completed")
    }),
  )

  it.effect("allows only the current recovery fence through startup admission", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage }, scope, database)
      const lease = yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.request("shutdown")
      yield* old.release(sessionID, lease.fence)
      const runtime = RuntimeLifecycle.make({ lineage, startupRecovery: true }, scope, database)
      const started = yield* Deferred.make<number>()
      const finish = yield* Deferred.make<void>()
      yield* runtime.recover((record) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, record.fence)
          yield* Deferred.await(finish)
        }),
      )
      const fence = yield* Deferred.await(started)
      expect(
        Exit.isFailure(
          yield* runtime.admit({ sessionID, directory: "/tmp", recoveryFence: fence + 1 }).pipe(Effect.exit),
        ),
      ).toBe(true)
      const nested = yield* runtime.admit({ sessionID, directory: "/tmp", recoveryFence: fence })
      expect(yield* runtime.releaseInterrupted(sessionID, nested.fence)).toBe("active")
      expect((yield* executionDetails(database, sessionID))?.state).toBe("active")
      expect(yield* runtime.cancel(sessionID)).toBe(true)
      expect(
        Exit.isFailure(yield* runtime.admit({ sessionID, directory: "/tmp", recoveryFence: fence }).pipe(Effect.exit)),
      ).toBe(true)
      expect((yield* executionDetails(database, sessionID))?.state).toBe("cancelled")
      yield* runtime.finishCancel(sessionID)
      yield* Deferred.succeed(finish, undefined)
      yield* runtime.waitForIdle(sessionID)
      yield* runtime.finishStartupRecovery()
    }),
  )

  it.effect("interrupts a masked pending admission before cancellation joins it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Scope.Scope, database)
      const lease = yield* runtime.admit({ sessionID, directory: "/tmp" })
      expect(yield* runtime.cancel(sessionID)).toBe(true)
      const started = yield* Deferred.make<void>()
      const admission = yield* Effect.acquireUseRelease(
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          return yield* runtime.admit({ sessionID, directory: "/tmp" })
        }),
        () => Effect.void,
        (acquired) => runtime.release(sessionID, acquired.fence),
      ).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(admission)
      expect(Exit.isFailure(yield* Fiber.await(admission))).toBe(true)
      yield* runtime.finishCancel(sessionID)
      yield* runtime.release(sessionID, lease.fence)
      expect((yield* runtime.status()).active).toBe(0)
    }),
  )

  it.effect("does not charge recovery attempts while rows wait for one of two worker permits", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const sessionIDs = yield* Effect.forEach([0, 1, 2, 3], () => seedSession(database))
      for (const sessionID of sessionIDs) {
        yield* old.admit({ sessionID, directory: "/tmp" })
        yield* database.db.run(sql`
          UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
        `)
      }

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const started = yield* Ref.make(0)
      const bothStarted = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const completed = yield* Ref.make(0)
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          const count = yield* Ref.updateAndGet(started, (value) => value + 1)
          if (count === 2) yield* Deferred.succeed(bothStarted, undefined)
          yield* Deferred.await(release)
          yield* Ref.update(completed, (value) => value + 1)
        }),
      )
      yield* Deferred.await(bothStarted)
      const attempts = yield* Effect.forEach(sessionIDs, (sessionID) =>
        database.db.get<{ recovery_attempts: number }>(sql`
          SELECT recovery_attempts FROM runtime_execution WHERE session_id = ${sessionID}
        `),
      )
      expect(attempts.filter((item) => item?.recovery_attempts === 1)).toHaveLength(2)
      expect(attempts.filter((item) => item?.recovery_attempts === 0)).toHaveLength(2)
      yield* Deferred.succeed(release, undefined)
      while ((yield* Ref.get(completed)) < 4) yield* Effect.yieldNow
      while (true) {
        const states = yield* Effect.forEach(sessionIDs, (sessionID) => execution(database, sessionID))
        if (states.every((item) => item?.state === "completed")) break
        yield* Effect.yieldNow
      }
    }),
  )

  it.effect("rejects automatic takeover when process identity is unavailable", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      yield* seedExecution(database, sessionID, {
        lineage,
        instance: randomUUID(),
        state: "active",
      })
      const attempts = yield* Ref.make(0)
      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* replacement.recover(() => Ref.update(attempts, (value) => value + 1))
      expect(yield* Ref.get(attempts)).toBe(0)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({ state: "active", fence: 0 })
    }),
  )

  it.effect("allows explicit user continuation when automatic owner verification is unavailable", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      yield* seedExecution(database, sessionID, {
        lineage,
        instance: randomUUID(),
        state: "active",
      })
      const runtime = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      expect(Exit.isFailure(yield* runtime.admit({ sessionID, directory: "/tmp" }).pipe(Effect.exit))).toBe(true)

      expect(yield* runtime.admit({ sessionID, directory: "/tmp", manualRecovery: true })).toEqual({
        manualRecovery: true,
        fence: 1,
      })
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "active",
        owner_instance: runtime.identity.instance,
        fence: 1,
        recovery_attempts: 0,
      })
      yield* runtime.release(sessionID)
    }),
  )

  it.effect("quarantines an execution whose automatic recovery budget is exhausted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const ownerRuntime = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* ownerRuntime.admit({ sessionID, directory: "/tmp" })
      yield* database.db.run(sql`
        UPDATE runtime_execution
        SET owner_pid = ${2147483647}, recovery_attempts = 3
        WHERE session_id = ${sessionID}
      `)
      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const attempts = yield* Ref.make(0)
      yield* replacement.recover(() => Ref.update(attempts, (value) => value + 1))
      expect(yield* Ref.get(attempts)).toBe(0)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "recovery_needed",
        recovery_attempts: 3,
        fence: 1,
      })
    }),
  )

  it.effect("resets crash attempts only after fenced durable progress", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* database.db.run(sql`UPDATE runtime_execution SET recovery_attempts = 2 WHERE session_id = ${sessionID}`)
      yield* database.db.run(
        sql`UPDATE runtime_execution SET recovery_preparation_attempts = 2 WHERE session_id = ${sessionID}`,
      )
      yield* runtime.progress(sessionID)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        recovery_attempts: 0,
        recovery_preparation_attempts: 0,
      })
    }),
  )

  it.effect("cancelled recovery retains its internal slot until the continuation returns", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Effect.scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const previous = RuntimeLifecycle.make({ lineage }, scope, database)
      yield* previous.admit({ sessionID, directory: "/tmp" })
      yield* previous.park(sessionID)
      yield* previous.release(sessionID)
      const replacement = RuntimeLifecycle.make({ lineage }, scope, database)
      const started = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(finish)
        }),
      )
      yield* Deferred.await(started)
      expect(yield* replacement.cancel(sessionID)).toBe(true)
      yield* replacement.finishCancel(sessionID)
      expect((yield* replacement.request("shutdown")).state).toBe("draining")
      expect((yield* replacement.status()).active).toBe(1)
      const idle = yield* replacement.waitForIdle(sessionID).pipe(Effect.forkChild)
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(idle)
      yield* replacement.awaitDrain
      expect((yield* replacement.status()).active).toBe(0)
      expect((yield* executionDetails(database, sessionID))?.state).toBe("cancelled")
    }),
  )

  it.effect("overlapping descendant aborts cannot acknowledge another cancellation owner or drop shared leases", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = yield* seedSession(database)
      const child = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
      const parentLease = yield* runtime.admit({ sessionID: parent, directory: "/tmp" })
      const childLease = yield* runtime.admit({ sessionID: child, directory: "/tmp", parentSessionID: parent })
      yield* runtime.admit({ sessionID: child, directory: "/tmp", parentSessionID: parent })
      expect(yield* runtime.cancel(parent)).toBe(true)
      expect(yield* runtime.cancel(child)).toBe(false)
      const acknowledged = yield* Deferred.make<void>()
      const abort = yield* runtime
        .waitCancel(child)
        .pipe(Effect.andThen(Deferred.succeed(acknowledged, undefined)), Effect.forkChild)
      yield* runtime.finishCancel(child)
      yield* Effect.yieldNow
      expect(yield* Deferred.isDone(acknowledged)).toBe(false)
      yield* runtime.releaseInterrupted(parent, parentLease.fence)
      yield* runtime.releaseInterrupted(child, childLease.fence)
      yield* runtime.finishCancel(parent)
      yield* Fiber.join(abort)
      expect((yield* runtime.status()).active).toBe(1)
      const admitted = yield* Deferred.make<void>()
      const resume = yield* runtime.admit({ sessionID: child, directory: "/tmp" }).pipe(
        Effect.tap(() => Deferred.succeed(admitted, undefined)),
        Effect.forkChild,
      )
      yield* Effect.yieldNow
      expect(yield* Deferred.isDone(admitted)).toBe(false)
      yield* runtime.release(child, childLease.fence)
      const next = yield* Fiber.join(resume)
      expect(next.fence).toBeGreaterThan(childLease.fence)
      // A late old-generation release must not consume the new admission.
      yield* runtime.release(child, childLease.fence)
      expect((yield* runtime.status()).active).toBe(1)
      yield* runtime.request("shutdown")
      yield* runtime.release(child, next.fence)
      yield* runtime.awaitDrain
    }),
  )

  it.effect("interruption after cancellation acquisition clears its markers without releasing owners", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, yield* Effect.scope, database)
      const parent = yield* seedSession(database)
      const child = yield* seedSession(database)
      const other = yield* seedSession(database)
      yield* runtime.admit({ sessionID: parent, directory: "/tmp" })
      yield* runtime.admit({ sessionID: child, directory: "/tmp", parentSessionID: parent })
      yield* runtime.admit({ sessionID: other, directory: "/tmp" })
      expect(yield* runtime.cancel(other)).toBe(true)
      const returned = yield* Deferred.make<void>()
      const interrupted = yield* runtime.cancel(parent).pipe(
        Effect.tap(() => Deferred.succeed(returned, undefined)),
        Effect.provide(
          Logger.layer([
            Logger.make((options) => {
              if (!Array.isArray(options.message) || options.message[0] !== "runtime cancellation acquired") return
              // The marker is published, but the caller has not received ownership or installed cleanup.
              options.fiber.interruptUnsafe()
            }),
          ]),
        ),
        Effect.forkChild,
      )
      expect(Exit.isFailure(yield* Fiber.await(interrupted))).toBe(true)
      expect(yield* Deferred.isDone(returned)).toBe(false)
      yield* runtime.waitCancel(parent)
      yield* runtime.waitCancel(child)
      expect((yield* runtime.status()).active).toBe(3)
      expect((yield* executionDetails(database, parent))?.state).toBe("cancelled")
      const unrelated = yield* Deferred.make<void>()
      const waiter = yield* runtime
        .waitCancel(other)
        .pipe(Effect.andThen(Deferred.succeed(unrelated, undefined)), Effect.forkChild)
      yield* Effect.yieldNow
      expect(yield* Deferred.isDone(unrelated)).toBe(false)
      // A new cancellation can own the aborted acquisition's tree again.
      expect(yield* runtime.cancel(parent)).toBe(true)
      yield* runtime.finishCancel(parent)
      yield* runtime.finishCancel(other)
      yield* Fiber.join(waiter)
      yield* runtime.release(parent)
      yield* runtime.release(child)
      yield* runtime.release(other)
      expect((yield* runtime.request("shutdown")).state).toBe("stopping")
    }),
  )

  it.effect("persists cancellation before fencing the local execution", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      expect(yield* runtime.cancel(sessionID)).toBe(true)
      expect(yield* runtime.cancel(sessionID)).toBe(false)
      const waited = yield* Ref.make(false)
      const waiter = yield* runtime.waitCancel(sessionID).pipe(Effect.andThen(Ref.set(waited, true)), Effect.forkChild)
      yield* Effect.yieldNow
      expect(yield* Ref.get(waited)).toBe(false)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "cancelled",
        desired_active: 0,
        fence: 1,
      })
      expect((yield* runtime.status()).active).toBe(1)
      expect(yield* runtime.beforeTurn(sessionID)).toBe(false)
      yield* runtime.finishCancel(sessionID)
      yield* Fiber.join(waiter)
      expect(yield* Ref.get(waited)).toBe(true)
      expect((yield* runtime.status()).active).toBe(1)
      yield* runtime.release(sessionID)

      const resumed = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* resumed.admit({ sessionID, directory: "/tmp" })
      expect(yield* executionDetails(database, sessionID)).toMatchObject({ state: "active", fence: 2 })
    }),
  )

  it.effect("cancels children when the parent is already recovery_needed", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const parentID = yield* seedSession(database)
      const childID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      yield* runtime.admit({ sessionID: parentID, directory: "/tmp" })
      yield* runtime.admit({
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: parentID,
        parentMode: "foreground",
      })
      yield* database.db.run(sql`
        UPDATE runtime_execution SET state = ${"recovery_needed"} WHERE session_id = ${parentID}
      `)

      expect(yield* runtime.cancel(parentID)).toBe(true)
      expect(yield* executionDetails(database, parentID)).toMatchObject({ state: "cancelled", desired_active: 0 })
      expect(yield* executionDetails(database, childID)).toMatchObject({ state: "cancelled", desired_active: 0 })
      yield* runtime.finishCancel(parentID)
    }),
  )

  it.effect("holds new admission until durable cancellation finishes interrupting the old runner", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* runtime.cancel(sessionID)

      const started = yield* Deferred.make<void>()
      const admitted = yield* Deferred.make<void>()
      yield* Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined)
        yield* runtime.admit({ sessionID, directory: "/tmp" })
        yield* Deferred.succeed(admitted, undefined)
      }).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Effect.yieldNow
      expect((yield* runtime.status()).active).toBe(1)
      yield* runtime.finishCancel(sessionID)
      expect(yield* Deferred.isDone(admitted)).toBe(false)
      yield* runtime.release(sessionID)
      yield* Deferred.await(admitted)
      expect((yield* runtime.status()).active).toBe(1)
      yield* runtime.release(sessionID)
    }),
  )

  it.effect("cancels recoverable foreground descendants atomically", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const parentID = yield* seedSession(database)
      const childID = yield* seedSession(database)
      const grandchildID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      yield* runtime.admit({ sessionID: parentID, directory: "/tmp" })
      yield* runtime.admit({
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: parentID,
        parentMode: "foreground",
      })
      yield* runtime.admit({
        sessionID: grandchildID,
        directory: "/tmp",
        parentSessionID: childID,
        parentMode: "foreground",
      })

      yield* runtime.cancel(parentID)
      for (const sessionID of [parentID, childID, grandchildID]) {
        expect(yield* executionDetails(database, sessionID)).toMatchObject({ state: "cancelled", desired_active: 0 })
        expect(yield* runtime.beforeTurn(sessionID)).toBe(false)
      }
      expect((yield* runtime.status()).active).toBe(3)
      yield* runtime.finishCancel(parentID)
      for (const sessionID of [parentID, childID, grandchildID]) yield* runtime.release(sessionID)
      expect(
        Exit.isFailure(
          yield* runtime
            .admit({
              sessionID: childID,
              directory: "/tmp",
              parentSessionID: parentID,
              parentCallID: "task-call",
              parentMode: "foreground",
              rejectCancelled: true,
            })
            .pipe(Effect.exit),
        ),
      ).toBe(true)
      yield* runtime.admit({ sessionID: childID, directory: "/tmp" })
      expect((yield* executionDetails(database, childID))?.state).toBe("active")
    }),
  )

  it.effect("persists background cancellation after the parent turn completed", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const parentID = yield* seedSession(database)
      const childID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      yield* runtime.admit({ sessionID: parentID, directory: "/tmp" })
      yield* runtime.release(parentID)
      yield* runtime.admit({
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: parentID,
        parentCallID: "background-call",
        parentMode: "background",
      })

      yield* runtime.cancel(parentID)
      expect(yield* executionDetails(database, parentID)).toMatchObject({ state: "cancelled", desired_active: 0 })
      expect(yield* executionDetails(database, childID)).toMatchObject({ state: "cancelled", desired_active: 0 })
      yield* runtime.finishCancel(parentID)
    }),
  )

  it.effect("reconstructs a missing Task child only after parent death is verified", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const parentID = yield* seedSession(database)
      const childID = yield* seedSession(database)
      const owner = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* owner.admit({ sessionID: parentID, directory: "/tmp" })

      expect(yield* owner.verifyOwner(parentID)).toBe("live")
      const input = {
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: parentID,
        parentMessageID: "task-message",
        parentCallID: "task-call",
        parentMode: "foreground" as const,
      }
      expect(yield* owner.reconstructChild(input)).toBe(false)

      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${parentID}
      `)
      expect(yield* owner.verifyOwner(parentID)).toBe("dead")
      expect(yield* owner.reconstructChild(input)).toBe(true)
      expect(yield* owner.reconstructChild(input)).toBe(false)
      expect(
        yield* database.db.get<{
          state: string
          parent_session_id: string
          parent_message_id: string
          parent_call_id: string
          parent_mode: string
        }>(sql`
          SELECT state, parent_session_id, parent_message_id, parent_call_id, parent_mode
          FROM runtime_execution WHERE session_id = ${childID}
        `),
      ).toMatchObject({
        state: "active",
        parent_session_id: parentID,
        parent_message_id: input.parentMessageID,
        parent_call_id: input.parentCallID,
        parent_mode: "foreground",
      })
    }),
  )

  it.effect("orders nested foreground recovery leaves before parents", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const rootID = yield* seedSession(database)
      const childID = yield* seedSession(database)
      const grandchildID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID: rootID, directory: "/tmp" })
      yield* old.admit({
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: rootID,
        parentMode: "foreground",
      })
      yield* old.admit({
        sessionID: grandchildID,
        directory: "/tmp",
        parentSessionID: childID,
        parentMode: "foreground",
      })
      for (const sessionID of [rootID, childID, grandchildID])
        yield* database.db.run(sql`
          UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
        `)

      const recovered = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const order = yield* Ref.make<string[]>([])
      const childStarted = yield* Deferred.make<void>()
      const grandchildStarted = yield* Deferred.make<void>()
      const rootStarted = yield* Deferred.make<void>()
      const releaseGrandchild = yield* Deferred.make<void>()
      const releaseChild = yield* Deferred.make<void>()
      const releaseRoot = yield* Deferred.make<void>()
      yield* recovered.recover((record) =>
        Effect.gen(function* () {
          yield* Ref.update(order, (items) => [...items, record.sessionID])
          if (record.sessionID === grandchildID) {
            yield* Deferred.succeed(grandchildStarted, undefined)
            yield* Deferred.await(releaseGrandchild)
          }
          if (record.sessionID === childID) {
            yield* Deferred.succeed(childStarted, undefined)
            yield* Deferred.await(releaseChild)
          }
          if (record.sessionID === rootID) {
            yield* Deferred.succeed(rootStarted, undefined)
            yield* Deferred.await(releaseRoot)
          }
        }),
      )

      yield* Deferred.await(grandchildStarted)
      expect(yield* Ref.get(order)).toEqual([grandchildID])
      yield* Deferred.succeed(releaseGrandchild, undefined)
      yield* Deferred.await(childStarted)
      expect(yield* Ref.get(order)).toEqual([grandchildID, childID])
      expect((yield* execution(database, grandchildID))?.state).toBe("completed")
      yield* Deferred.succeed(releaseChild, undefined)
      yield* Deferred.await(rootStarted)
      expect(yield* Ref.get(order)).toEqual([grandchildID, childID, rootID])
      yield* Deferred.succeed(releaseRoot, undefined)
      while ((yield* execution(database, rootID))?.state !== "completed") yield* Effect.yieldNow
    }),
  )

  it.effect("claims and acknowledges a background notification once", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const parentID = yield* seedSession(database)
      const childID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      yield* runtime.admit({ sessionID: parentID, directory: "/tmp" })
      yield* runtime.release(parentID)
      yield* runtime.setParentMode(childID, "background")
      yield* runtime.admit({
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: parentID,
        parentCallID: "task-call",
        parentMode: "foreground",
      })
      yield* runtime.admit({
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: parentID,
        parentCallID: "updated-task-call",
        parentMode: "foreground",
      })
      yield* runtime.release(childID)
      yield* runtime.release(childID)

      expect(
        yield* database.db.get<{ parent_call_id: string; parent_mode: string }>(sql`
          SELECT parent_call_id, parent_mode FROM runtime_execution WHERE session_id = ${childID}
        `),
      ).toEqual({ parent_call_id: "task-call", parent_mode: "background" })

      expect(yield* runtime.claimParentNotification(childID, "updated-task-call")).toBe(false)
      expect(yield* runtime.claimParentNotification(childID, "task-call")).toBe(true)
      expect(yield* runtime.claimParentNotification(childID, "task-call")).toBe(false)
      yield* runtime.acknowledgeParentNotification(childID, "task-call")
      expect(
        (yield* database.db.get<{ parent_notification_state: string }>(sql`
        SELECT parent_notification_state FROM runtime_execution WHERE session_id = ${childID}
      `))?.parent_notification_state,
      ).toBe("delivered")
      expect(yield* runtime.claimParentNotification(childID, "task-call")).toBe(false)
      yield* database.db.run(sql`
        UPDATE runtime_execution
        SET parent_call_id = ${"task-call-2"}, parent_notification_state = NULL
        WHERE session_id = ${childID}
      `)
      expect(yield* runtime.claimParentNotification(childID, "task-call")).toBe(false)
      expect(yield* runtime.claimParentNotification(childID, "task-call-2")).toBe(true)
    }),
  )

  it.effect("persists a background promotion after child execution releases", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const parentID = yield* seedSession(database)
      const childID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      yield* runtime.admit({ sessionID: parentID, directory: "/tmp" })
      yield* runtime.release(parentID)
      yield* runtime.admit({
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: parentID,
        parentCallID: "promoted-call",
        parentMode: "foreground",
      })
      yield* runtime.release(childID)
      yield* runtime.setParentMode(childID, "background")

      expect(
        yield* database.db.get<{ state: string; parent_mode: string; parent_notification_state: string }>(sql`
          SELECT state, parent_mode, parent_notification_state
          FROM runtime_execution WHERE session_id = ${childID}
        `),
      ).toEqual({ state: "completed", parent_mode: "background", parent_notification_state: "pending" })
      expect(yield* runtime.claimParentNotification(childID, "promoted-call")).toBe(true)
    }),
  )

  it.effect("retries a pending background notification after manual parent recovery", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const parentID = yield* seedSession(database)
      const childID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      yield* runtime.admit({ sessionID: parentID, directory: "/tmp" })
      yield* runtime.release(parentID)
      yield* database.db.run(sql`
        UPDATE runtime_execution SET state = ${"recovery_needed"} WHERE session_id = ${parentID}
      `)
      yield* runtime.admit({
        sessionID: childID,
        directory: "/tmp",
        parentSessionID: parentID,
        parentCallID: "background-call",
        parentMode: "background",
      })
      yield* runtime.release(childID)

      const delivered = yield* Deferred.make<void>()
      yield* runtime.scheduleNotification(parentID, Deferred.succeed(delivered, undefined))
      yield* Effect.yieldNow
      expect(yield* Deferred.isDone(delivered)).toBe(false)

      yield* runtime.admit({ sessionID: parentID, directory: "/tmp", manualRecovery: true })
      yield* runtime.release(parentID)
      yield* Deferred.await(delivered)
    }),
  )

  it.effect("does not quarantine active rows outside the current runtime identity", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const runtime = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const sameInstanceSessionID = yield* seedSession(database)
      const foreignLineageSessionID = yield* seedSession(database)
      yield* seedExecution(database, sameInstanceSessionID, {
        lineage,
        instance: runtime.identity.instance,
        state: "active",
      })
      yield* seedExecution(database, foreignLineageSessionID, {
        lineage: randomUUID(),
        instance: randomUUID(),
        state: "active",
      })
      const attempts = yield* Ref.make(0)

      yield* runtime.recover(() => Ref.update(attempts, (value) => value + 1))
      expect(yield* Ref.get(attempts)).toBe(0)
      expect(yield* executionDetails(database, sameInstanceSessionID)).toMatchObject({ state: "active", fence: 0 })
      expect(yield* executionDetails(database, foreignLineageSessionID)).toMatchObject({
        state: "active",
        fence: 0,
      })
    }),
  )

  it.effect("marks failed recovery as recovery_needed for later explicit takeover", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.request("shutdown")
      yield* old.release(sessionID)

      const started = yield* Deferred.make<void>()
      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const logs: unknown[] = []
      const error = Object.assign(
        new SyntaxError(
          'JSON Parse error: Unexpected EOF password=private-credential "private-prompt"\nprivate-output',
        ),
        { request: { prompt: "private-request", output: "private-output" } },
      )
      error.cause = error
      error.stack = `${error.name}: ${error.message}\n${Array.from(
        { length: 20 },
        (_, index) => `    at parse (recovery.ts:${index + 1}:1)`,
      ).join("\n")}`
      yield* replacement
        .recover(() =>
          Effect.gen(function* () {
            yield* replacement.recoveryPrepared(sessionID)
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.failCause(
              Cause.fromReasons([
                Cause.makeDieReason(error),
                ...Array.from({ length: 5 }, () => Cause.makeFailReason(new Error("secondary failure ".repeat(1000)))),
              ]),
            ).pipe(RuntimeLifecycle.withRecoveryPhase("model-history"))
          }).pipe(RuntimeLifecycle.withRecoveryPhase("continuation")),
        )
        .pipe(
          Effect.provide(
            Logger.layer([
              Logger.make((options) => {
                if (!Array.isArray(options.message) || options.message[0] !== "restart diagnostic recovery failed")
                  return
                logs.push(options.message)
              }),
            ]),
          ),
        )
      yield* Deferred.await(started)
      while ((yield* executionDetails(database, sessionID))?.state !== "recovery_needed") yield* Effect.yieldNow
      expect((yield* replacement.status()).active).toBe(0)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "recovery_needed",
        owner_instance: replacement.identity.instance,
        fence: 1,
      })
      while (logs.length === 0) yield* Effect.yieldNow
      expect(logs).toEqual([
        [
          "restart diagnostic recovery failed",
          expect.objectContaining({
            sessionID,
            ownerLineage: lineage,
            ownerInstance: replacement.identity.instance,
            claimedFence: 1,
            fence: 1,
            rowTransitioned: true,
            recoveryPrepared: true,
            phase: "model-history",
            errorType: "SyntaxError",
            errorMessage: "JSON Parse error: Unexpected EOF [redacted data]",
            errorStack: expect.stringContaining("at parse (recovery.ts:1:1)"),
            causeReasons: [
              expect.objectContaining({ kind: "Die", phase: "model-history", errorType: "SyntaxError" }),
              ...Array.from({ length: 3 }, () =>
                expect.objectContaining({
                  kind: "Fail",
                  errorType: "Error",
                  errorMessage: expect.stringMatching(/^secondary failure /),
                }),
              ),
            ],
            omittedCauseReasons: 2,
          }),
        ],
      ])
      const diagnostic = JSON.stringify(logs)
      expect(diagnostic).not.toContain("private-")
      expect(diagnostic.length).toBeLessThan(18_000)
      expect(diagnostic).not.toContain("recovery.ts:9:1")

      const next = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* next.admit({ sessionID, directory: "/tmp" })
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "active",
        owner_instance: next.identity.instance,
        fence: 2,
      })
    }),
  )

  it.effect("retains the recovery failure when the recovery_needed transition is fenced out", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.request("shutdown")
      yield* old.release(sessionID)

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const logs: unknown[] = []
      yield* replacement
        .recover(() =>
          Effect.gen(function* () {
            yield* replacement.recoveryPrepared(sessionID)
            yield* database.db.run(sql`
              UPDATE runtime_execution SET fence = fence + 1 WHERE session_id = ${sessionID}
            `)
            return yield* Effect.die(new SyntaxError("JSON Parse error: Unexpected EOF"))
          }),
        )
        .pipe(
          Effect.provide(
            Logger.layer([
              Logger.make((options) => {
                if (
                  !Array.isArray(options.message) ||
                  (options.message[0] !== "restart diagnostic recovery failed" &&
                    options.message[0] !== "restart diagnostic recovery transition failed")
                )
                  return
                logs.push(options.message)
              }),
            ]),
          ),
        )
      while (logs.length < 2) yield* Effect.yieldNow
      expect(logs).toEqual([
        [
          "restart diagnostic recovery transition failed",
          expect.objectContaining({
            phase: "recovery-needed-transition",
            errorType: "RuntimeFencedTransitionError",
            rowTransitioned: false,
            fence: 1,
          }),
        ],
        [
          "restart diagnostic recovery failed",
          expect.objectContaining({
            sessionID,
            ownerInstance: replacement.identity.instance,
            claimedFence: 1,
            errorType: "SyntaxError",
            rowTransitioned: false,
          }),
        ],
      ])
      expect(yield* executionDetails(database, sessionID)).toMatchObject({ state: "active", fence: 2 })
    }),
  )

  it.effect("logs a fenced recovery failure without changing a replacement owner", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.request("shutdown")
      yield* old.release(sessionID)
      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const newOwner = randomUUID()
      const logs: unknown[] = []
      yield* replacement
        .recover((record) =>
          Effect.gen(function* () {
            yield* replacement.recoveryPrepared(sessionID)
            yield* replaceOwner(database, sessionID, newOwner, record.fence + 1)
            return yield* Effect.die(new SyntaxError("Unexpected end of JSON input")).pipe(
              RuntimeLifecycle.withRecoveryPhase("model-history"),
            )
          }),
        )
        .pipe(
          Effect.provide(
            Logger.layer([
              Logger.make((options) => {
                if (
                  Array.isArray(options.message) &&
                  ["restart diagnostic recovery failed", "restart diagnostic recovery transition failed"].includes(
                    options.message[0],
                  )
                )
                  logs.push(options.message)
              }),
            ]),
          ),
        )
      while (logs.length < 2) yield* Effect.yieldNow
      expect(logs).toEqual([
        [
          "restart diagnostic recovery transition failed",
          expect.objectContaining({
            sessionID,
            phase: "recovery-needed-transition",
            errorType: "RuntimeFencedTransitionError",
            rowTransitioned: false,
          }),
        ],
        [
          "restart diagnostic recovery failed",
          expect.objectContaining({
            sessionID,
            phase: "model-history",
            errorType: "SyntaxError",
            claimedFence: 1,
            rowTransitioned: false,
          }),
        ],
      ])
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "active",
        owner_instance: newOwner,
        fence: 2,
      })
    }),
  )

  it.live("retries a safe recovery preparation failure before succeeding", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
      `)

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const attempts = yield* Ref.make(0)
      const firstFailed = yield* Deferred.make<void>()
      const succeeded = yield* Deferred.make<void>()
      const retryStarted = yield* Clock.currentTimeMillis
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          const count = yield* Ref.updateAndGet(attempts, (value) => value + 1)
          if (count === 1) {
            yield* Deferred.succeed(firstFailed, undefined)
            return yield* Effect.fail(new Error("transient preparation failure"))
          }
          yield* replacement.recoveryPrepared(sessionID)
          yield* Deferred.succeed(succeeded, undefined)
        }),
      )

      yield* Deferred.await(firstFailed)
      while ((yield* execution(database, sessionID))?.state !== "retry_wait") yield* Effect.yieldNow
      const retry = yield* executionDetails(database, sessionID)
      expect(retry).toMatchObject({
        state: "retry_wait",
        recovery_attempts: 1,
        recovery_preparation_attempts: 1,
      })
      expect(retry?.retry_at).toBeGreaterThanOrEqual(retryStarted + 250)
      yield* Deferred.await(succeeded)
      while ((yield* execution(database, sessionID))?.state !== "completed") yield* Effect.yieldNow
      expect(yield* Ref.get(attempts)).toBe(2)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "completed",
        owner_instance: replacement.identity.instance,
        recovery_attempts: 1,
        recovery_preparation_attempts: 0,
      })
    }),
  )

  it.live("quarantines safe recovery preparation after its bounded retry budget", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
      `)

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const attempts = yield* Ref.make(0)
      const firstFailed = yield* Deferred.make<void>()
      const failedThreeTimes = yield* Deferred.make<void>()
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          const count = yield* Ref.updateAndGet(attempts, (value) => value + 1)
          if (count === 1) yield* Deferred.succeed(firstFailed, undefined)
          if (count === 3) yield* Deferred.succeed(failedThreeTimes, undefined)
          return yield* Effect.fail(new Error("preparation remains unavailable"))
        }),
      )

      yield* Deferred.await(firstFailed)
      while ((yield* executionDetails(database, sessionID))?.recovery_preparation_attempts !== 1) yield* Effect.yieldNow
      while ((yield* executionDetails(database, sessionID))?.recovery_preparation_attempts !== 2) yield* Effect.yieldNow
      yield* Deferred.await(failedThreeTimes)
      while ((yield* execution(database, sessionID))?.state !== "recovery_needed") yield* Effect.yieldNow
      expect(yield* Ref.get(attempts)).toBe(3)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "recovery_needed",
        recovery_attempts: 1,
        recovery_preparation_attempts: 3,
        fence: 2,
      })
    }),
  )

  it.live("parks a safe recovery retry when draining starts before the retry transition", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
      `)

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const failed = yield* Deferred.make<void>()
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          yield* replacement.request("shutdown")
          yield* Deferred.succeed(failed, undefined)
          return yield* Effect.fail(new Error("transient preparation failure"))
        }),
      )

      yield* Deferred.await(failed)
      yield* replacement.awaitDrain
      expect((yield* replacement.status()).active).toBe(0)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "parked",
        recovery_attempts: 1,
        recovery_preparation_attempts: 1,
      })
      expect((yield* executionDetails(database, sessionID))?.retry_at).not.toBeNull()
    }),
  )

  it.effect("does not retry a recovery failure after preparation completes", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${sessionID}
      `)

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const attempts = yield* Ref.make(0)
      const failed = yield* Deferred.make<void>()
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          yield* Ref.update(attempts, (value) => value + 1)
          yield* replacement.recoveryPrepared(sessionID)
          yield* Deferred.succeed(failed, undefined)
          return yield* Effect.fail(new Error("provider or tool outcome is uncertain"))
        }),
      )

      yield* Deferred.await(failed)
      while ((yield* execution(database, sessionID))?.state !== "recovery_needed") yield* Effect.yieldNow
      expect(yield* Ref.get(attempts)).toBe(1)
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "recovery_needed",
        recovery_attempts: 1,
        recovery_preparation_attempts: 0,
        fence: 1,
      })
    }),
  )

  it.effect("does not complete a recovery row while an admitted lease remains", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.request("shutdown")
      yield* old.release(sessionID)

      const started = yield* Deferred.make<void>()
      const allowCompletion = yield* Deferred.make<void>()
      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          yield* replacement.admit({ sessionID, directory: "/tmp" })
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(allowCompletion)
        }),
      )
      yield* Deferred.await(started)
      yield* Deferred.succeed(allowCompletion, undefined)
      while ((yield* replacement.status()).active !== 1) yield* Effect.yieldNow
      expect((yield* executionDetails(database, sessionID))?.state).toBe("active")

      yield* replacement.release(sessionID)
      expect((yield* executionDetails(database, sessionID))?.state).toBe("completed")
    }),
  )

  it.effect("nested admission release retains the recovery owner until its continuation returns", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage }, scope, database)
      const lease = yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.request("shutdown")
      yield* old.release(sessionID, lease.fence)

      const replacement = RuntimeLifecycle.make({ lineage }, scope, database)
      const notified = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          yield* replacement.recoveryPrepared(sessionID)
          const nested = yield* replacement.admit({ sessionID, directory: "/tmp" })
          yield* replacement.release(sessionID, nested.fence)
          yield* Deferred.succeed(notified, undefined)
          yield* Deferred.await(finish)
        }),
      )
      yield* Deferred.await(notified)
      expect((yield* executionDetails(database, sessionID))?.state).toBe("active")
      expect(yield* replacement.beforeTurn(sessionID)).toBe(true)
      expect((yield* replacement.status()).active).toBe(1)
      yield* Deferred.succeed(finish, undefined)
      yield* replacement.waitForIdle(sessionID)
      expect((yield* executionDetails(database, sessionID))?.state).toBe("completed")
    }),
  )

  it.effect("admits a retry before the next provider attempt", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      const retryAt = (yield* Clock.currentTimeMillis) + 1000
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* runtime.retry(sessionID, retryAt)

      const admission = yield* Effect.sleep(Duration.millis(1000)).pipe(
        Effect.andThen(runtime.resumeRetry(sessionID)),
        Effect.forkChild,
      )
      yield* TestClock.adjust(999)
      expect(yield* runtime.beforeTurn(sessionID)).toBe(false)
      yield* TestClock.adjust(1)
      expect(yield* Fiber.join(admission)).toBe(true)
      expect(yield* runtime.beforeTurn(sessionID)).toBe(true)
      expect(yield* execution(database, sessionID)).toEqual({ state: "active", retry_at: null })
    }),
  )

  it.effect("accepts one manual wake for the current retry attempt only", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      const retryAt = (yield* Clock.currentTimeMillis) + 60_000
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* runtime.retry(sessionID, retryAt, 1)

      const waiting = yield* runtime.awaitRetryWake(sessionID, 1, retryAt).pipe(Effect.forkChild)
      expect(yield* runtime.wakeRetry(sessionID, 2, retryAt)).toBe(false)
      expect(yield* runtime.wakeRetry(sessionID, 1, retryAt)).toBe(true)
      expect(yield* runtime.wakeRetry(sessionID, 1, retryAt)).toBe(false)
      yield* Fiber.join(waiting)
      expect(yield* runtime.resumeRetry(sessionID)).toBe(true)
      expect(yield* runtime.wakeRetry(sessionID, 1, retryAt)).toBe(false)
      expect(yield* execution(database, sessionID)).toEqual({ state: "active", retry_at: null })
    }),
  )

  it.effect("does not resume a retry after cancellation even when its wake was already accepted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      const retryAt = (yield* Clock.currentTimeMillis) + 60_000
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* runtime.retry(sessionID, retryAt, 1)

      expect(yield* runtime.wakeRetry(sessionID, 1, retryAt)).toBe(true)
      expect(yield* runtime.cancel(sessionID)).toBe(true)
      yield* runtime.finishCancel(sessionID)
      expect(yield* runtime.resumeRetry(sessionID)).toBe(false)
      expect(yield* runtime.wakeRetry(sessionID, 1, retryAt)).toBe(false)
      expect(yield* execution(database, sessionID)).toEqual({ state: "cancelled", retry_at: null })
    }),
  )

  it.effect("drain parks a retry without losing its deadline", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      const retryAt = (yield* Clock.currentTimeMillis) + 10_000
      const attempts = yield* Ref.make(0)
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* runtime.retry(sessionID, retryAt)

      const timer = yield* Effect.raceFirst(
        Effect.sleep(Duration.millis(10_000)).pipe(Effect.andThen(Ref.update(attempts, (value) => value + 1))),
        runtime.awaitDraining,
      ).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* runtime.request("shutdown")
      expect(yield* runtime.wakeRetry(sessionID, 0, retryAt)).toBe(false)
      yield* Fiber.join(timer)
      yield* TestClock.adjust(Duration.millis(20_000))
      expect(yield* Ref.get(attempts)).toBe(0)
      yield* runtime.release(sessionID)
      expect(yield* runtime.awaitDrain).toBeUndefined()
      expect(yield* runtime.isParked(sessionID)).toBe(true)
      expect(yield* execution(database, sessionID)).toEqual({ state: "parked", retry_at: retryAt })
    }),
  )

  it.effect("parks an interrupted retry-wait execution without losing its deadline", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      const retryAt = (yield* Clock.currentTimeMillis) + 10_000
      const admission = yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* runtime.retry(sessionID, retryAt)

      expect(yield* runtime.ownershipFence(sessionID)).toBe(0)
      expect(yield* runtime.releaseInterrupted(sessionID, admission.fence)).toBe("parked")

      expect(yield* runtime.isParked(sessionID)).toBe(true)
      expect(yield* execution(database, sessionID)).toEqual({ state: "parked", retry_at: retryAt })
    }),
  )

  it.effect("releases interrupted admission leases before parking the final owner", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      const first = yield* runtime.admit({ sessionID, directory: "/tmp" })
      const second = yield* runtime.admit({ sessionID, directory: "/tmp" })

      expect(second.fence).toBe(first.fence)
      expect(yield* runtime.releaseInterrupted(sessionID, first.fence + 1)).toBe("absent")
      yield* runtime.release(sessionID, first.fence + 1)
      expect(yield* runtime.status()).toMatchObject({ active: 1, parked: 0 })
      expect(yield* runtime.releaseInterrupted(sessionID, first.fence)).toBe("active")
      expect(yield* runtime.status()).toMatchObject({ active: 1, parked: 0 })
      expect(yield* runtime.releaseInterrupted(sessionID, second.fence)).toBe("parked")
      expect(yield* execution(database, sessionID)).toMatchObject({ state: "parked" })
    }),
  )

  it.effect("retires interrupted local ownership after a durable takeover", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const previousInstance = randomUUID()
      const replacementInstance = randomUUID()
      const previous = RuntimeLifecycle.make({ lineage, instance: previousInstance }, scope, database)
      const admission = yield* previous.admit({ sessionID, directory: "/tmp" })
      yield* replaceOwner(database, sessionID, replacementInstance, admission.fence + 1)

      expect(yield* previous.releaseInterrupted(sessionID, admission.fence)).toBe("absent")
      expect(yield* previous.status()).toMatchObject({ active: 0 })
      expect(yield* executionDetails(database, sessionID)).toMatchObject({
        state: "active",
        owner_lineage: lineage,
        owner_instance: replacementInstance,
        fence: admission.fence + 1,
      })
    }),
  )

  it.effect("completes drain after interrupted stale ownership is retired", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const admission = yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* runtime.request("shutdown")
      yield* replaceOwner(database, sessionID, randomUUID(), admission.fence + 1)

      expect(yield* runtime.releaseInterrupted(sessionID, admission.fence)).toBe("absent")
      expect(yield* runtime.awaitDrain).toBeUndefined()
      expect((yield* runtime.status()).state).toBe("stopping")
    }),
  )

  it.effect("serializes cancellation after the parked status update", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      const admission = yield* runtime.admit({ sessionID, directory: "/tmp" })
      const statusStarted = yield* Deferred.make<void>()
      const finishStatus = yield* Deferred.make<void>()
      const cancelStarted = yield* Deferred.make<void>()
      const cancelFinished = yield* Deferred.make<void>()

      const release = yield* runtime
        .releaseInterrupted(
          sessionID,
          admission.fence,
          Effect.gen(function* () {
            yield* Deferred.succeed(statusStarted, undefined)
            yield* Deferred.await(finishStatus)
          }),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(statusStarted)
      const cancel = yield* Effect.gen(function* () {
        yield* Deferred.succeed(cancelStarted, undefined)
        yield* runtime.cancel(sessionID)
        yield* Deferred.succeed(cancelFinished, undefined)
      }).pipe(Effect.forkChild)
      yield* Deferred.await(cancelStarted)
      yield* Effect.yieldNow
      expect(yield* Deferred.isDone(cancelFinished)).toBe(false)

      yield* Deferred.succeed(finishStatus, undefined)
      expect(yield* Fiber.join(release)).toBe("parked")
      yield* Fiber.join(cancel)
      expect(yield* execution(database, sessionID)).toMatchObject({ state: "cancelled" })
    }),
  )

  it.effect("drain waits for a retry that was admitted first", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const sessionID = yield* seedSession(database)
      const runtime = RuntimeLifecycle.make({ lineage: randomUUID(), instance: randomUUID() }, scope, database)
      const release = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      yield* runtime.admit({ sessionID, directory: "/tmp" })
      yield* runtime.retry(sessionID, (yield* Clock.currentTimeMillis) + 1000)
      expect(yield* runtime.resumeRetry(sessionID)).toBe(true)

      const provider = yield* Effect.gen(function* () {
        expect(yield* runtime.beforeTurn(sessionID)).toBe(true)
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
      }).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      expect((yield* runtime.status()).active).toBe(1)
      expect(yield* runtime.request("shutdown")).toMatchObject({ state: "draining", active: 1 })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(provider)
      yield* runtime.release(sessionID)
      expect((yield* runtime.status()).active).toBe(0)
      expect((yield* runtime.status()).state).toBe("stopping")
    }),
  )

  it.live("control cancellation of a parked parent releases its recovered retry without waiting for quota", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const lineage = randomUUID()
      const instance = randomUUID()
      const parent = yield* seedSession(database)
      const child = yield* seedSession(database)
      const retryAt = Date.now() + 525_817_000
      yield* seedExecution(database, parent, { lineage, instance, state: "parked" })
      yield* seedExecution(database, child, { lineage, instance, state: "parked", retryAt })
      yield* database.db.run(sql`UPDATE runtime_execution SET parent_session_id = ${parent}, parent_mode = 'foreground'
        WHERE session_id = ${child}`)
      const runtime = RuntimeLifecycle.make({ lineage, startupRecovery: true }, yield* Effect.scope, database)
      const target = { ownerLineage: lineage, ownerInstance: instance, fence: 0 }
      expect(yield* runtime.cancel(parent, target)).toBe(false)
      const runs = yield* Ref.make(0)
      yield* runtime.recover(() => Ref.update(runs, (n) => n + 1))
      yield* runtime.finishStartupRecovery()
      yield* pollWithTimeout(
        runtime.status().pipe(Effect.map((status) => (status.active === 1 ? true : undefined))),
        "retry was not claimed",
      )
      expect(yield* execution(database, child)).toEqual({ state: "retry_wait", retry_at: retryAt })
      expect(yield* runtime.cancel(parent, { ...target, fence: 1 })).toBe(false)
      expect(yield* runtime.cancel(parent, target)).toBe(true)
      yield* runtime.finishCancel(parent)
      yield* awaitWithTimeout(runtime.waitForIdle(child), "cancelled retry retained its recovery slot")
      for (const id of [parent, child]) {
        expect(yield* execution(database, id)).toEqual({ state: "cancelled", retry_at: null })
      }
      expect(yield* Ref.get(runs)).toBe(0)
      expect(yield* runtime.status()).toMatchObject({ active: 0, parked: 0 })
    }),
  )

  it.effect("recovery waits only for the remaining retry deadline", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const retryAt = (yield* Clock.currentTimeMillis) + 1000
      const resumed = yield* Deferred.make<void>()
      const attempts = yield* Ref.make(0)
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.retry(sessionID, retryAt)
      yield* old.request("shutdown")
      expect(yield* execution(database, sessionID)).toEqual({ state: "parked", retry_at: retryAt })

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          yield* Ref.update(attempts, (value) => value + 1)
          yield* Deferred.succeed(resumed, undefined)
        }),
      )
      while ((yield* replacement.status()).active === 0) yield* Effect.yieldNow
      yield* TestClock.adjust(999)
      expect(yield* Ref.get(attempts)).toBe(0)
      yield* TestClock.adjust(1)
      yield* Deferred.await(resumed)
      expect(yield* Ref.get(attempts)).toBe(1)
      yield* TestClock.adjust(1000)
      expect(yield* Ref.get(attempts)).toBe(1)
    }),
  )

  it.effect("recovery resumes an already expired retry immediately", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const resumed = yield* Deferred.make<void>()
      const attempts = yield* Ref.make(0)
      yield* old.admit({ sessionID, directory: "/tmp" })
      const retryAt = yield* Clock.currentTimeMillis
      yield* old.retry(sessionID, retryAt)
      yield* old.request("shutdown")
      expect(yield* execution(database, sessionID)).toEqual({ state: "parked", retry_at: retryAt })

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* replacement.recover(() =>
        Effect.gen(function* () {
          yield* Ref.update(attempts, (value) => value + 1)
          yield* Deferred.succeed(resumed, undefined)
        }),
      )
      yield* Deferred.await(resumed)
      expect(yield* Ref.get(attempts)).toBe(1)
    }),
  )

  it.effect("recovery resumes a normally parked execution immediately", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.Scope
      const lineage = randomUUID()
      const sessionID = yield* seedSession(database)
      const old = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      const resumed = yield* Deferred.make<void>()
      yield* old.admit({ sessionID, directory: "/tmp" })
      yield* old.request("shutdown")
      yield* old.release(sessionID)
      expect(yield* execution(database, sessionID)).toEqual({ state: "parked", retry_at: null })

      const replacement = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
      yield* replacement.recover(() => Deferred.succeed(resumed, undefined))
      yield* Deferred.await(resumed)
    }),
  )
})
