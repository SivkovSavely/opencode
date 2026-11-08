export * as AfterCommit from "./after-commit.js"

import { Context, Effect, Option } from "effect"

type Register = (effect: Effect.Effect<void>) => Effect.Effect<void>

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
  Effect.flatMap(
    Effect.serviceOption(Registrar),
    Option.match({ onNone: () => effect, onSome: (register) => register(effect) }),
  )
