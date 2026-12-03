import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Logger, Scope } from "effect"
import { TestClock } from "effect/testing"
import { NodeFileSystem } from "@effect/platform-node"
import { Logging } from "@opencode-ai/core/observability/logging"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { RecoveryTrace } from "@/diagnostics/recovery-trace"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"

const identity = { lineage: "test-lineage", instance: "test-instance" }

const capture = () => {
  const entries: string[] = []
  return { entries, logger: Logger.layer([Logger.make(({ message }) => entries.push(JSON.stringify(message)))]) }
}

test("the server file logger writes phase entry before recovery enters synchronous work", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "opencode-recovery-trace-"))
  const file = path.join(dir, "opencode.log")
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const trace = RecoveryTrace.make(identity, yield* Scope.Scope)
        yield* Effect.logInfo("ordinary batched log")
        yield* trace.track(
          { sessionID: "test-session" },
          Effect.sync(() => {
            const log = readFileSync(file, "utf8")
            expect(log).toContain('message="startup recovery trace"')
            expect(log).toContain("sessionID=test-session")
            expect(log).toContain('phase="candidate-scheduled / durable-claim"')
            expect(log).toContain("outcome=entered")
            expect(log).not.toContain("ordinary batched log")
          }).pipe(RecoveryTrace.phase("durable-claim")),
        )
      }).pipe(
        Effect.scoped,
        Effect.provide(Logger.layer([Logging.fileLogger(file)]).pipe(Layer.provide(NodeFileSystem.layer))),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("startup readiness emits one breadcrumb from the configured path, never from fallback cleanup", async () => {
  const { entries, logger } = capture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const owner = yield* Scope.Scope
      const failed = RuntimeLifecycle.make({ lineage: "failed-startup", startupRecovery: true }, owner)
      yield* failed.finishStartupRecovery()
      expect(entries.some((entry) => entry.includes('"event":"startup-ready"'))).toBe(false)
      const ready = RuntimeLifecycle.make({ lineage: "successful-startup", startupRecovery: true }, owner)
      yield* ready.finishStartupRecovery({ traceReady: true })
      yield* ready.finishStartupRecovery()
      const released = entries.filter((entry) => entry.includes('"event":"startup-ready"'))
      expect(released).toHaveLength(1)
      expect(released[0]).toContain('"lineage":"successful-startup"')
    }).pipe(Effect.scoped, Effect.provide(logger)),
  )
})

test("startup recovery logs entry and timed waits across shared bootstrap and stops at preparation", async () => {
  const { entries, logger } = capture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const trace = RecoveryTrace.make(identity, yield* Scope.Scope)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const prepared = yield* Deferred.make<void>()
      const shared = RecoveryTrace.shared()
      yield* shared
        .run(
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            RecoveryTrace.phase("instance.plugin-initialization"),
          ),
        )
        .pipe(Effect.forkScoped)
      yield* Deferred.await(entered)
      const recovery = yield* trace
        .track(
          { sessionID: "test-session", previousFence: 6, claimedFence: 7, recoveryAttempt: 2, preparationAttempt: 1 },
          Deferred.await(release).pipe(
            shared.wait("initializing"),
            Effect.andThen(RecoveryTrace.settled("prepared")),
            Effect.andThen(Deferred.succeed(prepared, undefined)),
            Effect.andThen(Effect.never),
          ),
        )
        .pipe(Effect.forkScoped)
      yield* TestClock.adjust(0)
      expect(
        entries.some(
          (entry) => entry.includes('"outcome":"entered"') && entry.includes("instance.plugin-initialization"),
        ),
      ).toBe(true)
      expect(trace.snapshot("test-session")?.phase).toContain("instance.plugin-initialization")
      yield* TestClock.adjust("30 seconds")
      const warnings = () => entries.filter((entry) => entry.includes('"outcome":"waiting"'))
      expect(warnings()).toHaveLength(1)
      expect(warnings()[0]).toContain('"elapsedMs":30000')
      expect(warnings()[0]).toContain('"claimedFence":7')
      expect(warnings()[0]).toContain('"preparationAttempt":1')
      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(prepared)
      expect(trace.snapshot("test-session")).toBeUndefined()
      expect(recovery.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("15 minutes")
      expect(warnings()).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(logger), Effect.provide(TestClock.layer())),
  )
})

test("interrupted or failed recovery does not erase the next attempt or log its exception", async () => {
  const { entries, logger } = capture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const trace = RecoveryTrace.make(identity, yield* Scope.Scope)
      const old = yield* trace.track({ sessionID: "session", recoveryAttempt: 1 }, Effect.never).pipe(Effect.forkScoped)
      yield* TestClock.adjust(0)
      const failed = yield* Deferred.make<void>()
      const next = yield* trace
        .track(
          { sessionID: "session", recoveryAttempt: 2 },
          Deferred.await(failed).pipe(
            Effect.andThen(Effect.die("SECRET TOOL RESULT")),
            RecoveryTrace.phase("tool-reconciliation"),
          ),
        )
        .pipe(Effect.forkScoped)
      yield* TestClock.adjust(0)
      yield* Fiber.interrupt(old)
      expect(trace.snapshot("session")?.phase).toContain("tool-reconciliation")
      yield* Deferred.succeed(failed, undefined)
      yield* Fiber.await(next)
      expect(trace.snapshot("session")).toBeUndefined()
      expect(entries.some((entry) => entry.includes('"outcome":"failed"'))).toBe(true)
      expect(entries.join("\n")).not.toContain("SECRET TOOL RESULT")
    }).pipe(Effect.scoped, Effect.provide(logger), Effect.provide(TestClock.layer())),
  )
})

test("startup watchdog bounds dependency warnings and drops cancelled or disposed generations", async () => {
  const { entries, logger } = capture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const owner = yield* Scope.make()
      const trace = RecoveryTrace.make(identity, owner)
      for (let index = 0; index < 280; index++) {
        yield* trace
          .track(
            { sessionID: `child-${index}`, previousFence: 2 },
            Effect.never.pipe(
              RecoveryTrace.phase("foreground-dependencies", {
                kind: "dependency",
                waiter: "foreground-child-completion",
              }),
            ),
          )
          .pipe(Effect.forkScoped)
      }
      yield* TestClock.adjust(0)
      expect(trace.snapshot("child-0")?.kind).toBe("dependency")
      expect(trace.snapshot("child-279")).toBeUndefined()
      yield* trace.cancelled("child-0", 1)
      expect(trace.snapshot("child-0")).toBeDefined()
      yield* trace.cancelled("child-0", 2)
      expect(trace.snapshot("child-0")).toBeUndefined()
      yield* TestClock.adjust("30 seconds")
      const warnings = () => entries.filter((entry) => entry.includes('"outcome":"waiting"'))
      expect(warnings()).toHaveLength(16)
      expect(warnings().every((entry) => entry.includes('"kind":"dependency"'))).toBe(true)
      yield* Scope.close(owner, Exit.void)
      expect(trace.snapshot("child-1")).toBeUndefined()
      yield* TestClock.adjust("20 minutes")
      expect(warnings()).toHaveLength(16)
    }).pipe(Effect.scoped, Effect.provide(logger), Effect.provide(TestClock.layer())),
  )
})

test("startup watchdog stops as soon as shutdown begins, even if a candidate cannot exit yet", async () => {
  const { entries, logger } = capture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const owner = yield* Scope.make()
      const release = yield* Deferred.make<void>()
      const trace = RecoveryTrace.make(identity, owner)
      yield* trace
        .track({ sessionID: "test-session" }, Effect.never.pipe(RecoveryTrace.phase("instance.bootstrap")))
        .pipe(Effect.forkScoped)
      yield* TestClock.adjust(0)
      expect(trace.snapshot("test-session")).toBeDefined()
      yield* Scope.addFinalizer(owner, Deferred.await(release))
      yield* Effect.gen(function* () {
        const closing = yield* Scope.close(owner, Exit.void).pipe(Effect.forkScoped)
        yield* TestClock.adjust("30 seconds")
        expect(owner.state._tag).toBe("Closed")
        expect(closing.pollUnsafe()).toBeUndefined()
        expect(trace.snapshot("test-session")).toBeUndefined()
        expect(entries.some((entry) => entry.includes('"outcome":"waiting"'))).toBe(false)
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    }).pipe(Effect.scoped, Effect.provide(logger), Effect.provide(TestClock.layer())),
  )
})
