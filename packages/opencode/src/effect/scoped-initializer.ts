import { Deferred, Effect, Exit, Scope } from "effect"

/** Lazy single-flight initialization owned by the service, not by its first reader. */
export const scopedInitializer = <A, E>(load: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope
    let current: Deferred.Deferred<A, E> | undefined

    const get = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (current) return yield* restore(Deferred.await(current))
        const pending = Deferred.makeUnsafe<A, E>()
        current = pending
        const fiber = yield* Effect.forkIn(load, scope, { uninterruptible: false })
        // Observe the fiber even if scope closure interrupted it before it started.
        fiber.addObserver((exit) => {
          if (current === pending && Exit.isFailure(exit)) current = undefined
          Deferred.doneUnsafe(pending, exit)
        })
        return yield* restore(Deferred.await(pending))
      }),
    )

    return {
      get,
      // Replacing the slot prevents an older run from publishing over this value.
      set(value: A) {
        const done = Deferred.makeUnsafe<A, E>()
        Deferred.doneUnsafe(done, Exit.succeed(value))
        current = done
      },
      invalidate: Effect.sync(() => {
        current = undefined
      }),
    }
  })
