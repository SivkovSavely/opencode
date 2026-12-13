import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionHandoff } from "@opencode/core/session/handoff"
import { ConflictError, ForbiddenError, InvalidRequestError, SessionNotFoundError } from "@opencode/protocol/errors"
import {
  type Scope,
  type Inspect,
  ControlRequest,
  EnrollRequest,
  PauseRequest,
  ResumeRequest,
  RecoveryRequest,
  type ReceiptRequest,
} from "@opencode/schema/session-handoff"
import { RuntimeDrainingError } from "@opencode/schema/session-retirement"
import { Effect, Schema } from "effect"
import { HttpServerRequest } from "effect/http"
import { ServerAuth } from "../auth"
import { missingSession } from "./session-error"

const failure = (scope: Scope) => (error: SessionHandoff.Error) => {
  const message = error.message
  if (error.code === "not_found") return new SessionNotFoundError({ sessionID: scope.sessionID, message })
  if (error.code === "wrong_directory") return new ForbiddenError({ message })
  if (error.code === "invalid_request" || error.code === "incomplete_action_selector")
    return new InvalidRequestError({ message })
  return new ConflictError({ message })
}

const executionFailure = (scope: Scope) => (error: SessionHandoff.Error | RuntimeDrainingError) =>
  error instanceof RuntimeDrainingError ? error : failure(scope)(error)

// Decode before the HTTP codec can strip unknown keys from a submission.
const payload = <A>(schema: Schema.Decoder<A>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
      return yield* new InvalidRequestError({ message: "Expected application/json" })
    return yield* request.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })),
      Effect.mapError(() => new InvalidRequestError({ message: "Invalid handoff request" })),
    )
  })

export const makeHandoff = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const execution = yield* SessionExecution.Service
  const auth = yield* ServerAuth.Config
  const authorize = Effect.fnUntraced(function* (scope: Scope) {
    if (!ServerAuth.required(auth)) return yield* new ForbiddenError({ message: "Handoff requires authentication" })
    const request = yield* HttpServerRequest.HttpServerRequest
    const params = new URL(request.url, "http://localhost").searchParams
    for (const key of params.keys()) {
      if (!Object.hasOwn(scope, key) || params.getAll(key).length !== 1)
        return yield* new InvalidRequestError({ message: "Ambiguous handoff query" })
    }
    const header = request.headers["x-opencode-directory"]
    const directory =
      header === undefined
        ? scope.directory
        : yield* Effect.try(() => decodeURIComponent(header)).pipe(
            Effect.mapError(() => new InvalidRequestError({ message: "Invalid directory header" })),
          )
    const session = yield* sessions.get(scope.sessionID).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
    if (
      directory !== scope.directory ||
      session.location.directory !== scope.directory ||
      session.projectID !== scope.projectID ||
      session.location.workspaceID !== scope.workspaceID ||
      Object.keys(request.headers).some((key) => /workspace/i.test(key))
    )
      return yield* new ForbiddenError({ message: "Handoff scope does not match session placement" })
  })
  return {
    inspect: Effect.fnUntraced(function* (query: Inspect) {
      yield* authorize(query)
      if ((query.queueID === undefined) !== (query.userMessageID === undefined))
        return yield* new InvalidRequestError({ message: "History requires both queueID and userMessageID" })
      const selector =
        query.queueID && query.userMessageID
          ? { queueID: query.queueID, userMessageID: query.userMessageID }
          : undefined
      const data = yield* SessionHandoff.inspect(query.sessionID, selector).pipe(Effect.mapError(failure(query)))
      const taskNotifications = data.taskNotifications.map(({ authorizationUserMessageID, ...notification }) =>
        authorizationUserMessageID === undefined ? notification : { ...notification, authorizationUserMessageID },
      )
      return { data: { ...data, taskNotifications } }
    }),
    enroll: Effect.fnUntraced(function* (scope: Scope) {
      yield* authorize(scope)
      const input = yield* payload(EnrollRequest)
      return { data: yield* SessionHandoff.enroll(scope.sessionID, input).pipe(Effect.mapError(failure(scope))) }
    }),
    control: Effect.fnUntraced(function* (scope: Scope) {
      yield* authorize(scope)
      const input = yield* payload(ControlRequest)
      return { data: yield* SessionHandoff.control(scope.sessionID, input).pipe(Effect.mapError(failure(scope))) }
    }),
    recover: Effect.fnUntraced(function* (scope: Scope) {
      yield* authorize(scope)
      const input = yield* payload(RecoveryRequest)
      const data = yield* execution.recoverHandoff(scope.sessionID, input).pipe(Effect.mapError(executionFailure(scope)))
      return { data }
    }),
    pause: Effect.fnUntraced(function* (scope: Scope) {
      yield* authorize(scope)
      const input = yield* payload(PauseRequest)
      if (input.expectedDirectory !== scope.directory)
        return yield* new ForbiddenError({ message: "Pause directory does not match session placement" })
      const data = yield* execution.pauseHandoff(scope.sessionID, input).pipe(Effect.mapError(executionFailure(scope)))
      return { data }
    }),
    resume: Effect.fnUntraced(function* (scope: Scope) {
      yield* authorize(scope)
      const input = yield* payload(ResumeRequest)
      if (input.expectedDirectory !== scope.directory)
        return yield* new ForbiddenError({ message: "Resume directory does not match session placement" })
      const data = yield* execution.resumeHandoff(scope.sessionID, input).pipe(Effect.mapError(executionFailure(scope)))
      return { data }
    }),
    receipt: Effect.fnUntraced(function* (query: ReceiptRequest) {
      yield* authorize(query)
      return {
        data: yield* SessionHandoff.receipt(query.sessionID, query.requestID).pipe(Effect.mapError(failure(query))),
      }
    }),
  }
})
