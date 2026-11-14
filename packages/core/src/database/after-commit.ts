export * as AfterCommit from "./after-commit.js"

import { Cause, Context, Effect, Option } from "effect"

type Register = (effect: Effect.Effect<void>) => Effect.Effect<void>
class Native extends Context.Service<Native, { register: Register; wrap: Register }>()(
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
      Effect.provideService(Native, {
        register,
        wrap: (callback) =>
          callback.pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                failures.push(cause)
              }),
            ),
          ),
      }),
      // SqlClient logs callback defects by default. Retain them as failures of this operation instead.
      Effect.onExit(() =>
        failures.length ? Effect.failCause(failures.reduce((a, b) => Cause.combine(a, b), Cause.empty)) : Effect.void,
      ),
    )
  })

class Registrar extends Context.Service<Registrar, Register>()("@opencode/DatabaseAfterCommit") {}

export const withRegistrar = (register: Register) => Effect.provideService(Registrar, register)

/** Durable Object storage uses its own transaction API without native Effect SQL commit hooks. */
export const transaction = <A, E, E2, R>(
  run: (effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E2, R>,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const pending: Array<Effect.Effect<void>> = []
    const result = yield* run(
      effect.pipe(withRegistrar((notification) => Effect.sync(() => void pending.push(notification)))),
    )
    yield* Effect.forEach(pending, (notification) => notification, { discard: true })
    return result
  })

export const add = (effect: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const native = yield* Effect.serviceOption(Native)
    const registrar = yield* Effect.serviceOption(Registrar)
    const callback = Option.isSome(native) ? native.value.wrap(effect) : effect
    if (Option.isSome(registrar)) return yield* registrar.value(callback)
    if (Option.isSome(native)) return yield* native.value.register(callback)
    yield* callback
  })
