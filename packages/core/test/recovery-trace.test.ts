import { RecoveryTrace } from "@opencode/core/session/execution/recovery-trace"
import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { withEnv } from "./fixture/env"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const fixture = Effect.gen(function* () {
  const dir = yield* tmpdirScoped()
  const file = path.join(dir.path, "startup-recovery.jsonl")
  const trace = yield* RecoveryTrace.make(dir.path)
  const rows = () =>
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  const wait = (id: string) =>
    Effect.never.pipe(trace.track("candidate", id), Effect.forkChild({ startImmediately: true }))
  return { file, trace, rows, wait }
})

it.effect("startup trace expires superseded attempts and reports only active waits", () =>
  Effect.gen(function* () {
    const { rows, wait } = yield* fixture
    const old = yield* wait("same")
    const current = yield* wait("same")
    yield* Fiber.interrupt(old)
    yield* TestClock.adjust(2_400_000)
    yield* Fiber.interrupt(current)
    yield* TestClock.adjust(1_800_000)
    expect(
      rows()
        .filter((row) => row.outcome === "waiting")
        .map((row) => row.elapsedMs),
    ).toEqual([30_000, 120_000, 600_000, 2_400_000])
    const entries = rows().filter((row) => row.outcome === "entered")
    expect(entries).toHaveLength(2)
    expect(rows().at(-1)).toMatchObject({ outcome: "interrupted", traceID: entries[1].traceID })
  }),
)

it.effect("startup trace limits each tick without losing overdue waits", () =>
  Effect.gen(function* () {
    const { rows, wait } = yield* fixture
    for (let i = 0; i < 17; i++) yield* wait(String(i))
    yield* TestClock.adjust(30_000)
    expect(rows().filter((row) => row.outcome === "waiting")).toHaveLength(16)
    yield* TestClock.adjust(5000)
    expect(rows().filter((row) => row.outcome === "waiting")).toHaveLength(17)
  }),
)

it.effect("startup trace rotates, omits errors and scan payloads, and tolerates sink failure", () =>
  Effect.gen(function* () {
    const { rows, file, trace } = yield* fixture
    writeFileSync(file, "x".repeat(1024 * 1024))
    yield* Effect.fail("secret").pipe(trace.track("bootstrap"), Effect.exit)
    expect(statSync(file + ".1").size).toBe(1024 * 1024)
    expect(rows().at(-1).outcome).toBe("failed")
    for (const flag of [undefined, "1"])
      yield* withEnv({ OPENCODE_STARTUP_RECOVERY_DIAGNOSTICS: flag }, () =>
        Effect.succeed(["secret"]).pipe(trace.scan("jobs")),
      )
    expect(rows().filter((row) => row.scan)).toHaveLength(2)
    expect(rows().at(-1)).toMatchObject({ scan: "jobs", count: 1, elapsedMs: 0 })
    expect(readFileSync(file, "utf8")).not.toContain("secret")
    const broken = yield* RecoveryTrace.make(file)
    expect(yield* Effect.succeed(42).pipe(broken.track("bootstrap"))).toBe(42)
  }),
)
