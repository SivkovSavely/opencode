import { expect } from "bun:test"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { SessionSchema } from "@opencode/core/session/schema"
import { Cause, Clock, Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const id = SessionSchema.ID.make("ses_retry")
const setup = Effect.gen(function* () {
  const retries = SessionRunnerRetry.registry()
  const retry = { attempt: 1, at: (yield* Clock.currentTimeMillis) + 1000 }
  const fiber = yield* SessionRunnerRetry.delay(id, retry, Effect.void).pipe(
    Effect.provideService(SessionRunnerRetry.Current, retries),
    Effect.forkChild({ startImmediately: true }),
  )
  return { retry, fiber, release: retries.retryNow }
})

it.effect("only the exact scheduled retry can release the delay once", Effect.fnUntraced(function* () {
  const { retry, fiber, release } = yield* setup
  expect(yield* release(SessionSchema.ID.make("ses_other"), retry)).toBe(false)
  expect(yield* release(id, { ...retry, attempt: 2 })).toBe(false)
  expect(yield* release(id, { ...retry, at: retry.at + 1 })).toBe(false)
  expect(yield* release(id, retry)).toBe(true)
  expect(yield* release(id, retry)).toBe(false)
  yield* Fiber.join(fiber)
  expect(yield* Clock.currentTimeMillis).toBeLessThan(retry.at)
}))

it.effect("the original deadline still ends the delay", Effect.fnUntraced(function* () {
  const { retry, fiber, release } = yield* setup
  yield* TestClock.adjust(999)
  expect(fiber.pollUnsafe()).toBeUndefined()
  yield* TestClock.adjust(1)
  yield* Fiber.join(fiber)
  expect(yield* release(id, retry)).toBe(false)
}))

it.effect("interruption removes the pending release without resuming", Effect.fnUntraced(function* () {
  const { retry, fiber, release } = yield* setup
  yield* Fiber.interrupt(fiber)
  const exit = yield* Fiber.await(fiber)
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
  expect(yield* release(id, retry)).toBe(false)
}))
