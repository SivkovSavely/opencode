export * as AfterCommit from "./after-commit.js"

import { Context, Effect, Option } from "effect"

class Pending extends Context.Service<Pending, Array<Effect.Effect<void>>>()("@opencode/DatabaseAfterCommit") {}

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
    const pending = yield* Effect.serviceOption(Pending)
    if (Option.isSome(pending)) {
      pending.value.push(effect)
      return
    }
    yield* effect
  })
