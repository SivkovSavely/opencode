export * as AfterCommit from "./after-commit.js"

import { Cause, Context, Effect, Option } from "effect"

class Pending extends Context.Service<Pending, Array<Effect.Effect<void>>>()("@opencode/DatabaseAfterCommit") {}
class Native extends Context.Service<Native, (effect: Effect.Effect<void>) => Effect.Effect<void>>()(
  "@opencode/DatabaseAfterCommit/Native",
) {}

/** Use the captured SQL client's protected commit lifecycle, without changing ordinary transaction callbacks. */
export const withNative = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  register: (effect: Effect.Effect<void>) => Effect.Effect<void>,
) =>
  Effect.suspend(() => {
    const failures: Cause.Cause<never>[] = []
    return effect.pipe(
      Effect.provideService(Native, (callback) =>
        register(
          callback.pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                failures.push(cause)
              }),
            ),
          ),
        ),
      ),
      // SqlClient logs callback defects by default. Retain them as failures of this operation instead.
      Effect.onExit(() =>
        failures.length ? Effect.failCause(failures.reduce((a, b) => Cause.combine(a, b), Cause.empty)) : Effect.void,
      ),
    )
  })

/** Nested transactions hand notifications to their parent only after their savepoint succeeds. */
export const transaction = <A, E, E2, R>(
  run: (effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E2, R>,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const parent = yield* Effect.serviceOption(Pending)
    const pending: Array<Effect.Effect<void>> = []
    const result = yield* run(effect).pipe(Effect.provideService(Pending, pending))
    if (Option.isSome(parent)) parent.value.push(...pending)
    else yield* Effect.forEach(pending, (notification) => notification, { discard: true })
    return result
  })

export const add = (effect: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const native = yield* Effect.serviceOption(Native)
    if (Option.isSome(native)) return yield* native.value(effect)
    const pending = yield* Effect.serviceOption(Pending)
    if (Option.isSome(pending)) {
      pending.value.push(effect)
      return
    }
    yield* effect
  })
