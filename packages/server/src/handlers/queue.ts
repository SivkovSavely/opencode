import { SessionQueueRuntime } from "@opencode/core/session/queue-runtime"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { ConflictError, ForbiddenError, InvalidRequestError, SessionNotFoundError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { RuntimeDrainingError } from "@opencode/schema/session-retirement"

export const makeQueue = Effect.gen(function* () {
  const queue = yield* SessionQueueRuntime.Service
  const map = (scope: SessionQueueStore.Scope) => (error: SessionQueueStore.Failure) => {
    if (error instanceof RuntimeDrainingError) return error
    if (error.code === "forbidden") return new ForbiddenError({ message: error.message })
    if (error.code === "conflict") return new ConflictError({ message: error.message })
    if (error.code === "not-found")
      return new SessionNotFoundError({ sessionID: scope.sessionID, message: error.message })
    return new InvalidRequestError({ message: error.message })
  }
  return {
    snapshot: (scope: SessionQueueStore.Scope) =>
      queue.snapshot(scope).pipe(
        Effect.map((data) => ({ data })),
        Effect.mapError(map(scope)),
      ),
    submit: (scope: SessionQueueStore.Scope, input: Parameters<typeof queue.submit>[1], wake?: boolean) =>
      queue.submit(scope, input, { wake }).pipe(
        Effect.map((data) => ({ data })),
        Effect.mapError(map(scope)),
      ),
    update: (scope: SessionQueueStore.Scope, input: Parameters<typeof queue.update>[1]) =>
      queue.update(scope, input).pipe(
        Effect.andThen(queue.snapshot(scope)),
        Effect.map((data) => ({ data })),
        Effect.mapError(map(scope)),
      ),
    control: (scope: SessionQueueStore.Scope, revision: number, action: "resume" | "flush") =>
      queue[action](scope, revision).pipe(
        Effect.andThen(queue.snapshot(scope)),
        Effect.map((data) => ({ data })),
        Effect.mapError(map(scope)),
      ),
  }
})
