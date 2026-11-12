import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRecovery } from "@opencode/schema/session-recovery"
import { ExecutionRecovery } from "@opencode/core/session/execution/recovery"
import { ConflictError, ForbiddenError, InvalidRequestError, SessionNotFoundError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { RuntimeDrainingError } from "@opencode/schema/session-retirement"

export const makeRecovery = Effect.gen(function* () {
  const execution = yield* SessionExecution.Service
  const map = (scope: SessionRecovery.Scope) => (error: ExecutionRecovery.Error | RuntimeDrainingError) => {
    if (error instanceof RuntimeDrainingError) return error
    if (error.code === "forbidden") return new ForbiddenError({ message: error.message })
    if (error.code === "not-found")
      return new SessionNotFoundError({ sessionID: scope.sessionID, message: error.message })
    if (error.code === "invalid") return new InvalidRequestError({ message: error.message })
    return new ConflictError({ message: error.message })
  }
  return {
    status: (scope: SessionRecovery.Scope) =>
      execution.recoveryStatus(scope).pipe(
        Effect.map((data) => ({ data })),
        Effect.mapError(map(scope)),
      ),
    continue: (input: SessionRecovery.Continue) =>
      execution.continueRecovery(input).pipe(
        Effect.map((data) => ({ data })),
        Effect.mapError(map(input.scope)),
      ),
  }
})
