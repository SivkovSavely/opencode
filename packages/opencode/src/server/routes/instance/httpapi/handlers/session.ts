import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import path from "node:path"
import { realpath } from "node:fs/promises"
import { Agent } from "@/agent/agent"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionV2 } from "@opencode-ai/core/session"
import { Database } from "@opencode-ai/core/database/database"
import { HistoricalFence } from "@opencode-ai/core/historical-fence"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Command } from "@/command"
import { Permission } from "@/permission"
import { SessionShare } from "@/share/session"
import { Session } from "@/session/session"
import { SessionDcp } from "@/session/dcp"
import { SessionCompaction } from "@/session/compaction"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { SessionQueue } from "@/session/queue"
import { SessionQueueV1 } from "@opencode-ai/schema/v1/session-queue"
import { SessionHandoffV1 } from "@opencode-ai/schema/v1/session-handoff"
import { SessionHandoff } from "@/session/handoff"
import { handoffError, HandoffBadRequest, HandoffNotFound, HandoffConflict } from "../handoff-errors"
import { SessionRevert } from "@/session/revert"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { ManagedWorkspace } from "@/server/managed-workspace"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { SessionLimits } from "@/session/limits"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { NamedError } from "@opencode-ai/core/util/error"
import { Cause, Deferred, Effect, Option, Schema, Scope } from "effect"
import * as Stream from "effect/Stream"
import { InstanceState } from "@/effect/instance-state"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError, HttpApiSchema } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import {
  CommandPayload,
  DiffQuery,
  ExecutionQuery,
  ForkPayload,
  InitPayload,
  ListQuery,
  MessagesQuery,
  PermissionResponsePayload,
  PromptPayload,
  RevertPayload,
  ShellPayload,
  SummarizePayload,
  UpdatePayload,
} from "../groups/session"
import {
  ConflictError,
  ForbiddenError,
  InvalidRequestError,
  PermissionNotFoundError,
  SessionBusyError,
  SessionNotFoundError,
} from "../errors"
import * as SessionError from "./session-errors"

const tryParseJson = (text: string) =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => new HttpApiError.BadRequest({}),
  })

export const sessionHandlers = HttpApiBuilder.group(InstanceHttpApi, "session", (handlers) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    const sessionV2 = yield* SessionV2.Service
    const shareSvc = yield* SessionShare.Service
    const promptSvc = yield* SessionPrompt.Service
    const queueSvc = yield* SessionQueue.Service
    const revertSvc = yield* SessionRevert.Service
    const compactSvc = yield* SessionCompaction.Service
    const runState = yield* SessionRunState.Service
    const agentSvc = yield* Agent.Service
    const permissionSvc = yield* Permission.Service
    const statusSvc = yield* SessionStatus.Service
    const runtime = yield* RuntimeLifecycle.Service
    const database = yield* Database.Service
    const todoSvc = yield* Todo.Service
    const summary = yield* SessionSummary.Service
    const events = yield* EventV2Bridge.Service
    const scope = yield* Scope.Scope

    const list = Effect.fn("SessionHttpApi.list")(function* (ctx: { query: typeof ListQuery.Type }) {
      const directory = ManagedWorkspace.directory ?? (ctx.query.directory ? yield* InstanceState.directory : undefined)
      const items = yield* session.list({
        directory: !ManagedWorkspace.directory && ctx.query.scope === "project" ? undefined : directory,
        scope: ManagedWorkspace.directory ? undefined : ctx.query.scope,
        path: ManagedWorkspace.directory ? undefined : ctx.query.path,
        roots: ctx.query.roots,
        start: ctx.query.start,
        search: ctx.query.search,
        limit: ctx.query.limit,
      })
      return ManagedWorkspace.directory
        ? items.filter((item) => !item.workspaceID && ManagedWorkspace.allows(item.directory))
        : items
    })

    const status = Effect.fn("SessionHttpApi.status")(function* () {
      return Object.fromEntries(yield* statusSvc.list())
    })

    const requireSession = Effect.fn("SessionHttpApi.requireSession")(function* (sessionID: SessionID) {
      return yield* SessionError.mapStorageNotFound(session.get(sessionID))
    })

    const requireHandoffSession = Effect.fn("SessionHttpApi.requireHandoffSession")(function* (sessionID: SessionID) {
      const current = yield* requireSession(sessionID).pipe(
        Effect.mapError(() => new HandoffNotFound({ code: "not_found", message: "Session not found" })),
      )
      const directory = yield* InstanceState.directory
      if (current.directory !== directory)
        return yield* new HandoffConflict({ code: "wrong_directory", message: "Session directory does not match" })
      // Workspace routing may select the session directory over an explicit caller selector.
      const request = yield* HttpServerRequest.HttpServerRequest
      const queryDirectory = new URL(request.url, "http://localhost").searchParams.get("directory")
      const supplied = queryDirectory ?? request.headers["x-opencode-directory"]
      if (supplied !== undefined && supplied !== null) {
        const canonical = yield* Effect.tryPromise({
          try: () => realpath(path.resolve(queryDirectory ?? decodeURIComponent(supplied))),
          catch: () => new HandoffConflict({ code: "wrong_directory", message: "Session directory does not match" }),
        })
        if (canonical !== current.directory)
          return yield* new HandoffConflict({ code: "wrong_directory", message: "Session directory does not match" })
      }
    })

    const execution = Effect.fn("SessionHttpApi.execution")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof ExecutionQuery.Type
    }) {
      if ((ctx.query.queueID === undefined) !== (ctx.query.userMessageID === undefined))
        return yield* new HandoffBadRequest({
          code: "incomplete_action_selector",
          message: "queueID and userMessageID must be provided together",
        })
      yield* requireHandoffSession(ctx.params.sessionID)
      return yield* SessionHandoff.execution(
        ctx.params.sessionID,
        ctx.query.queueID !== undefined && ctx.query.userMessageID !== undefined
          ? { queueID: ctx.query.queueID, userMessageID: ctx.query.userMessageID }
          : undefined,
      ).pipe(Effect.mapError(handoffError))
    })

    const handoffReceipt = Effect.fn("SessionHttpApi.handoffReceipt")(function* (ctx: {
      params: { sessionID: SessionID; requestID: string }
    }) {
      yield* requireHandoffSession(ctx.params.sessionID)
      return yield* SessionHandoff.receipt(ctx.params.sessionID, ctx.params.requestID).pipe(
        Effect.mapError(handoffError),
      )
    })

    const cooperativePause = Effect.fn("SessionHttpApi.cooperativePause")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const payload = yield* ctx.request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionHandoffV1.PauseRequest)),
        Effect.mapError(
          () => new HandoffBadRequest({ code: "invalid_request", message: "Invalid cooperative pause request" }),
        ),
      )
      yield* requireHandoffSession(ctx.params.sessionID)
      return yield* SessionHandoff.cooperativePause(ctx.params.sessionID, payload).pipe(Effect.mapError(handoffError))
    })

    const cooperativeResume = Effect.fn("SessionHttpApi.cooperativeResume")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const payload = yield* ctx.request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionHandoffV1.ResumeRequest)),
        Effect.mapError(
          () => new HandoffBadRequest({ code: "invalid_request", message: "Invalid cooperative resume request" }),
        ),
      )
      yield* requireHandoffSession(ctx.params.sessionID)
      return yield* SessionHandoff.cooperativeResume(ctx.params.sessionID, payload).pipe(Effect.mapError(handoffError))
    })

    const enrollQueueAction = Effect.fn("SessionHttpApi.enrollQueueAction")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const payload = yield* ctx.request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionHandoffV1.EnrollRequest)),
        Effect.mapError(
          () => new HandoffBadRequest({ code: "invalid_request", message: "Invalid enrollment request" }),
        ),
      )
      yield* requireHandoffSession(ctx.params.sessionID)
      return yield* SessionHandoff.enroll(ctx.params.sessionID, payload).pipe(Effect.mapError(handoffError))
    })

    const modelControl = Effect.fn("SessionHttpApi.modelControl")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const payload = yield* ctx.request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionHandoffV1.ControlRequest)),
        Effect.mapError(
          () => new HandoffBadRequest({ code: "invalid_request", message: "Invalid model control request" }),
        ),
      )
      yield* requireHandoffSession(ctx.params.sessionID)
      return yield* SessionHandoff.modelControl(ctx.params.sessionID, payload).pipe(Effect.mapError(handoffError))
    })

    const recoverQueueAction = Effect.fn("SessionHttpApi.recoverQueueAction")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const payload = yield* ctx.request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionHandoffV1.RecoveryRequest)),
        Effect.mapError(() => new HandoffBadRequest({ code: "invalid_request", message: "Invalid recovery request" })),
      )
      yield* requireHandoffSession(ctx.params.sessionID)
      return yield* SessionHandoff.recover(ctx.params.sessionID, payload).pipe(Effect.mapError(handoffError))
    })

    const settleRecovery = Effect.fn("SessionHttpApi.settleRecovery")(function* (ctx: {
      params: { sessionID: SessionID; recoveryRequestID: string }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const payload = yield* ctx.request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SessionHandoffV1.RecoverySettlementRequest)),
        Effect.mapError(
          () => new HandoffBadRequest({ code: "invalid_request", message: "Invalid recovery settlement request" }),
        ),
      )
      yield* requireHandoffSession(ctx.params.sessionID)
      return yield* SessionHandoff.settleRecovery(ctx.params.sessionID, ctx.params.recoveryRequestID, payload).pipe(
        Effect.mapError(handoffError),
      )
    })

    const get = Effect.fn("SessionHttpApi.get")(function* (ctx: { params: { sessionID: SessionID } }) {
      return yield* requireSession(ctx.params.sessionID)
    })

    const dcp = Effect.fn("SessionHttpApi.dcp")(function* (ctx: { params: { sessionID: SessionID } }) {
      const current = yield* requireSession(ctx.params.sessionID)
      if (
        (yield* InstanceState.directory) !== current.directory ||
        (yield* InstanceState.workspaceID) !== current.workspaceID
      )
        return yield* new ForbiddenError({ message: "Session is outside the requested directory/workspace" })
      const result = yield* SessionDcp.read(current.id)
      return HttpServerResponse.jsonUnsafe(result, { headers: { "cache-control": "no-store" } })
    })

    const children = Effect.fn("SessionHttpApi.children")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      const items = yield* session.children(ctx.params.sessionID, { visibleOnly: true })
      return ManagedWorkspace.directory
        ? items.filter((item) => !item.workspaceID && ManagedWorkspace.allows(item.directory))
        : items
    })

    const todo = Effect.fn("SessionHttpApi.todo")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* todoSvc.get(ctx.params.sessionID)
    })

    const diff = Effect.fn("SessionHttpApi.diff")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof DiffQuery.Type
    }) {
      return yield* summary.diff({ sessionID: ctx.params.sessionID, messageID: ctx.query.messageID })
    })

    const messages = Effect.fn("SessionHttpApi.messages")(function* (ctx: {
      params: { sessionID: SessionID }
      query: typeof MessagesQuery.Type
    }) {
      if (ctx.query.before && ctx.query.limit === undefined) return yield* new HttpApiError.BadRequest({})
      if (ctx.query.before) {
        const before = ctx.query.before
        yield* Effect.try({
          try: () => MessageV2.cursor.decode(before),
          catch: () => new HttpApiError.BadRequest({}),
        })
      }
      const current = yield* requireSession(ctx.params.sessionID)
      if (ctx.query.limit === undefined || ctx.query.limit === 0) {
        return yield* SessionError.mapStorageNotFound(session.messages({ sessionID: ctx.params.sessionID }))
      }

      const page = yield* SessionError.mapStorageNotFound(
        MessageV2.page({
          sessionID: ctx.params.sessionID,
          limit: ctx.query.limit,
          before: ctx.query.before,
        }),
      )
      if (!page.cursor) return page.items

      const structured = ctx.query.before ? undefined : yield* MessageV2.latestStructured(current.id, current.revert?.messageID)

      const request = yield* HttpServerRequest.HttpServerRequest
      // toURL() honors the Host + x-forwarded-proto headers, so the Link
      // header echoes the real origin instead of a hard-coded localhost.
      const url = Option.getOrElse(HttpServerRequest.toURL(request), () => new URL(request.url, "http://localhost"))
      url.searchParams.set("limit", ctx.query.limit.toString())
      url.searchParams.set("before", page.cursor)
      return HttpServerResponse.jsonUnsafe(page.items, {
        headers: {
          "Access-Control-Expose-Headers": "Link, X-Next-Cursor, X-Structured-Message",
          ...(structured && { "X-Structured-Message": structured }),
          Link: `<${url.toString()}>; rel="next"`,
          "X-Next-Cursor": page.cursor,
        },
      })
    })

    const message = Effect.fn("SessionHttpApi.message")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      return yield* SessionError.mapStorageNotFound(
        MessageV2.get({ sessionID: ctx.params.sessionID, messageID: ctx.params.messageID }),
      )
    })

    const create = Effect.fn("SessionHttpApi.create")(function* (ctx: { payload?: Session.CreateInput }) {
      return yield* shareSvc.create(ctx.payload)
    })

    const createRaw = Effect.fn("SessionHttpApi.createRaw")(function* (ctx: {
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* create({})

      const json = yield* tryParseJson(body)
      const decoded = yield* Schema.decodeUnknownEffect(Session.CreateInput)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      const payload = decoded
        ? {
            ...decoded,
            permission: decoded.permission ? [...decoded.permission] : undefined,
          }
        : decoded
      return yield* create({ payload })
    })

    const remove = Effect.fn("SessionHttpApi.remove")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* SessionError.mapStorageNotFound(session.remove(ctx.params.sessionID))
      return true
    })

    const update = Effect.fn("SessionHttpApi.update")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof UpdatePayload.Type
    }) {
      const current = yield* requireSession(ctx.params.sessionID)
      if (ctx.payload.bookmarked === true && current.parentID) return yield* new HttpApiError.BadRequest({})
      if (ctx.payload.title !== undefined) {
        yield* session.setTitle({ sessionID: ctx.params.sessionID, title: ctx.payload.title })
      }
      if (ctx.payload.bookmarked !== undefined) {
        yield* session.setBookmarked({ sessionID: ctx.params.sessionID, bookmarked: ctx.payload.bookmarked })
      }
      if (ctx.payload.metadata !== undefined) {
        yield* session.setMetadata({ sessionID: ctx.params.sessionID, metadata: ctx.payload.metadata })
      }
      if (ctx.payload.permission !== undefined) {
        yield* session.setPermission({
          sessionID: ctx.params.sessionID,
          permission: Permission.merge(current.permission ?? [], ctx.payload.permission),
        })
      }
      if (ctx.payload.time?.archived !== undefined) {
        yield* session.setArchived({ sessionID: ctx.params.sessionID, time: ctx.payload.time.archived })
      }
      return yield* requireSession(ctx.params.sessionID)
    })

    const fork = Effect.fn("SessionHttpApi.fork")(function* (ctx: {
      params: { sessionID: SessionID }
      payload?: typeof ForkPayload.Type
    }) {
      return yield* SessionError.mapStorageNotFound(
        session.fork({
          sessionID: ctx.params.sessionID,
          messageID: ctx.payload?.messageID,
        }),
      )
    })

    const forkRaw = Effect.fn("SessionHttpApi.forkRaw")(function* (ctx: {
      params: { sessionID: SessionID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      if (body.trim().length === 0) return yield* fork({ params: ctx.params })

      const json = yield* tryParseJson(body)
      const payload = yield* Schema.decodeUnknownEffect(ForkPayload)(json).pipe(
        Effect.mapError(() => new HttpApiError.BadRequest({})),
      )
      return yield* fork({ params: ctx.params, payload })
    })

    const abort = Effect.fn("SessionHttpApi.abort")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* promptSvc.cancel(ctx.params.sessionID)
      return true
    })

    const retire = Effect.fn("SessionHttpApi.retire")(function* (ctx: { params: { sessionID: SessionID } }) {
      const result = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* runtime.retireRoot(ctx.params.sessionID).pipe(
            Effect.mapError((error) => {
              if (error.reason === "not_found")
                return new SessionNotFoundError({ sessionID: ctx.params.sessionID, message: "Session not found" })
              if (error.reason === "not_root")
                return new ConflictError({ resource: ctx.params.sessionID, message: "Session is not a root" })
              return new HttpApiError.ServiceUnavailable({})
            }),
          )
          // The HTTP request never waits for uncooperative tools. The runtime scope owns cancellation.
          yield* restore(
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const ownsCancel = yield* runtime.cancel(ctx.params.sessionID)
                yield* restore(
                  Effect.forEach(
                    result.sessionIDs,
                    (id) =>
                      Effect.all(
                        [runState.cancel(SessionID.make(id)), sessionV2.interrupt(SessionSchema.ID.make(id))],
                        {
                          concurrency: "unbounded",
                          discard: true,
                        },
                      ),
                    { concurrency: "unbounded", discard: true },
                  ),
                ).pipe(Effect.ensuring(ownsCancel ? runtime.finishCancel(ctx.params.sessionID) : Effect.void))
              }),
            ),
          ).pipe(Effect.forkIn(scope, { startImmediately: true }))
          return result
        }),
      )
      const evidence = yield* HistoricalFence.partialEvidence(database, ctx.params.sessionID).pipe(Effect.orDie)
      if (evidence)
        return {
          ...result,
          commandStatus: "unknown" as const,
          membershipCoverage: evidence.membershipCoverage,
          historicalCleanup: "unknown" as const,
          evidenceHash: evidence.evidenceHash,
        }
      return { ...result, commandStatus: yield* runtime.commandStatus(ctx.params.sessionID) }
    })

    const retry = Effect.fn("SessionHttpApi.retry")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: { attempt: number; next: number }
    }) {
      yield* requireSession(ctx.params.sessionID)
      return { accepted: yield* runtime.wakeRetry(ctx.params.sessionID, ctx.payload.attempt, ctx.payload.next) }
    })

    const init = Effect.fn("SessionHttpApi.init")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof InitPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* promptSvc
        .command({
          sessionID: ctx.params.sessionID,
          messageID: ctx.payload.messageID,
          model: `${ctx.payload.providerID}/${ctx.payload.modelID}`,
          command: Command.Default.INIT,
          arguments: "",
        })
        .pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      return true
    })

    // share/unshare errors aren't all client-induced — storage and network
    // failures from SessionShare are real possibilities. Map to a typed 500
    // (matches the legacy route behavior which routed any failure through
    // ErrorMiddleware → NamedError.Unknown 500) instead of blanket-mapping
    // every failure to a 400 BadRequest.
    const share = Effect.fn("SessionHttpApi.share")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc.share(ctx.params.sessionID).pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const unshare = Effect.fn("SessionHttpApi.unshare")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      yield* shareSvc
        .unshare(ctx.params.sessionID)
        .pipe(Effect.mapError(() => new HttpApiError.InternalServerError({})))
      return yield* requireSession(ctx.params.sessionID)
    })

    const summarize = Effect.fn("SessionHttpApi.summarize")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof SummarizePayload.Type
    }) {
      const current = yield* requireSession(ctx.params.sessionID)
      return yield* Effect.acquireUseRelease(
        runtime
          .admit({
            sessionID: current.id,
            directory: current.directory,
            parentSessionID: current.parentID,
            manualRecovery: true,
          })
          .pipe(Effect.mapError((error) => new ConflictError({ resource: current.id, message: error.message }))),
        (admission) =>
          Effect.gen(function* () {
            yield* revertSvc.cleanup(current)
            const messages = yield* SessionError.mapStorageNotFound(session.messages({ sessionID: current.id }))
            const defaultAgent = yield* agentSvc.defaultAgent()
            const currentAgent =
              messages.findLast((message) => message.info.role === "user")?.info.agent ?? defaultAgent
            if (!(yield* runtime.beforeTurn(current.id)))
              return yield* new ConflictError({
                resource: current.id,
                message: "Session execution is no longer active",
              })
            yield* compactSvc.create({
              sessionID: current.id,
              agent: currentAgent,
              model: { providerID: ctx.payload.providerID, modelID: ctx.payload.modelID },
              auto: ctx.payload.auto ?? false,
            })
            yield* promptSvc.loop({ sessionID: current.id, executionFence: admission.fence })
            return true
          }),
        (admission) => runtime.release(current.id, admission.fence),
      )
    })

    const prompt = Effect.fn("SessionHttpApi.prompt")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      const message = yield* promptSvc
        .prompt({
          ...ctx.payload,
          sessionID: ctx.params.sessionID,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "RuntimeDrainingError"
              ? new ConflictError({ resource: ctx.params.sessionID, message: error.message })
              : error._tag === "PromptInputError"
                ? new InvalidRequestError({ message: error.message })
                : new HttpApiError.BadRequest({}),
          ),
        )
      return HttpServerResponse.stream(Stream.make(JSON.stringify(message)).pipe(Stream.encodeText), {
        contentType: "application/json",
      })
    })

    const promptAsync = Effect.fn("SessionHttpApi.promptAsync")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof PromptPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      const admission = yield* Deferred.make<void, RuntimeLifecycle.RuntimeDrainingError | SessionPrompt.InputError>()
      yield* promptSvc.prompt({ ...ctx.payload, sessionID: ctx.params.sessionID }, { admission }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Deferred.fail(
              admission,
              new RuntimeLifecycle.RuntimeDrainingError({ message: "Prompt admission failed" }),
            )
            yield* Effect.logError("prompt_async failed", { sessionID: ctx.params.sessionID, cause })
            yield* events.publish(Session.Event.Error, {
              sessionID: ctx.params.sessionID,
              error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
            })
          }),
        ),
        Effect.forkIn(scope, { startImmediately: true }),
      )
      yield* Deferred.await(admission).pipe(
        Effect.mapError((error) =>
          error._tag === "PromptInputError"
            ? new InvalidRequestError({ message: error.message })
            : new ConflictError({ resource: ctx.params.sessionID, message: error.message }),
        ),
      )
      return HttpApiSchema.NoContent.make()
    })

    const queueError = (sessionID: SessionID) => (error: SessionQueue.QueueError) => {
      if (error.reason === "not_found") return new SessionNotFoundError({ sessionID, message: error.message })
      if (error.reason === "scope") return new ForbiddenError({ message: error.message })
      if (error.reason === "invalid") return new InvalidRequestError({ message: error.message })
      return new ConflictError({ resource: sessionID, message: error.message })
    }

    const checkRequestScope = Effect.fnUntraced(function* (current: Session.Info) {
      const request = yield* HttpServerRequest.HttpServerRequest
      const url = new URL(request.url, "http://localhost")
      const directory = yield* Effect.try({
        try: () =>
          url.searchParams.get("directory") ??
          (request.headers["x-opencode-directory"]
            ? decodeURIComponent(request.headers["x-opencode-directory"])
            : undefined),
        catch: () => new InvalidRequestError({ message: "Invalid directory encoding" }),
      })
      const workspace = url.searchParams.get("workspace") ?? request.headers["x-opencode-workspace"]
      if (
        (directory && path.resolve(directory) !== path.resolve(current.directory)) ||
        (workspace && workspace !== current.workspaceID)
      )
        return yield* new ForbiddenError({ message: "Session is outside the requested directory/workspace" })
    })

    const limitsScope = Effect.fnUntraced(function* (sessionID: SessionID) {
      const current = yield* requireSession(sessionID)
      if (
        (yield* InstanceState.directory) !== current.directory ||
        (yield* InstanceState.workspaceID) !== current.workspaceID
      )
        return yield* new ForbiddenError({ message: "Session is outside the requested directory/workspace" })
      yield* checkRequestScope(current)
    })

    const queueScope = Effect.fn("SessionHttpApi.queueScope")(function* (sessionID: SessionID) {
      const snapshot = yield* queueSvc.list(sessionID).pipe(Effect.mapError(queueError(sessionID)))
      const current = yield* session.get(sessionID).pipe(Effect.orDie)
      yield* checkRequestScope(current)
      return snapshot
    })

    const queueList = (ctx: { params: { sessionID: SessionID } }) => queueScope(ctx.params.sessionID)

    const queueSubmit = (ctx: { params: { sessionID: SessionID }; payload: SessionQueueV1.Submit }) =>
      queueScope(ctx.params.sessionID).pipe(
        Effect.andThen(() =>
          promptSvc
            .queueSubmit(ctx.params.sessionID, ctx.payload)
            .pipe(Effect.mapError(queueError(ctx.params.sessionID))),
        ),
      )

    const queueUpdate = (ctx: { params: { sessionID: SessionID }; payload: SessionQueueV1.Update }) =>
      queueScope(ctx.params.sessionID).pipe(
        Effect.andThen(() =>
          promptSvc
            .queueUpdate(ctx.params.sessionID, ctx.payload)
            .pipe(
              Effect.mapError((error) =>
                error._tag === "SessionQueueError"
                  ? queueError(ctx.params.sessionID)(error)
                  : new InvalidRequestError({ message: error.message }),
              ),
            ),
        ),
      )

    const queueFlush = (ctx: { params: { sessionID: SessionID } }) =>
      queueScope(ctx.params.sessionID).pipe(
        Effect.andThen(() =>
          promptSvc.queueFlush(ctx.params.sessionID).pipe(Effect.mapError(queueError(ctx.params.sessionID))),
        ),
      )

    const command = Effect.fn("SessionHttpApi.command")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof CommandPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* promptSvc
        .command({ ...ctx.payload, sessionID: ctx.params.sessionID })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "RuntimeDrainingError"
              ? new ConflictError({ resource: ctx.params.sessionID, message: error.message })
              : error._tag === "PromptInputError"
                ? new InvalidRequestError({ message: error.message })
                : new HttpApiError.BadRequest({}),
          ),
        )
    })

    const shell = Effect.fn("SessionHttpApi.shell")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof ShellPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* promptSvc
        .shell({ ...ctx.payload, sessionID: ctx.params.sessionID })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "RuntimeDrainingError"
              ? new ConflictError({ resource: ctx.params.sessionID, message: error.message })
              : new SessionBusyError({ sessionID: ctx.params.sessionID, message: error.message }),
          ),
        )
    })

    const revert = Effect.fn("SessionHttpApi.revert")(function* (ctx: {
      params: { sessionID: SessionID }
      payload: typeof RevertPayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(revertSvc.revert({ sessionID: ctx.params.sessionID, ...ctx.payload }))
    })

    const unrevert = Effect.fn("SessionHttpApi.unrevert")(function* (ctx: { params: { sessionID: SessionID } }) {
      yield* requireSession(ctx.params.sessionID)
      return yield* SessionError.mapBusy(revertSvc.unrevert({ sessionID: ctx.params.sessionID }))
    })

    const permissionRespond = Effect.fn("SessionHttpApi.permissionRespond")(function* (ctx: {
      params: { sessionID: SessionID; permissionID: PermissionV1.ID }
      payload: typeof PermissionResponsePayload.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* permissionSvc.reply({ requestID: ctx.params.permissionID, reply: ctx.payload.response }).pipe(
        Effect.catchTag("Permission.NotFoundError", (error) =>
          Effect.fail(
            new PermissionNotFoundError({
              requestID: String(error.requestID),
              message: `Permission request not found: ${error.requestID}`,
            }),
          ),
        ),
      )
      return true
    })

    const deleteMessage = Effect.fn("SessionHttpApi.deleteMessage")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* SessionError.mapBusy(runState.assertNotBusy(ctx.params.sessionID))
      yield* session.removeMessage(ctx.params)
      return true
    })

    const deletePart = Effect.fn("SessionHttpApi.deletePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
    }) {
      yield* requireSession(ctx.params.sessionID)
      yield* session.removePart(ctx.params)
      return true
    })

    const updatePart = Effect.fn("SessionHttpApi.updatePart")(function* (ctx: {
      params: { sessionID: SessionID; messageID: MessageID; partID: PartID }
      payload: typeof SessionV1.Part.Type
    }) {
      yield* requireSession(ctx.params.sessionID)
      const payload = ctx.payload as SessionV1.Part
      if (
        payload.id !== ctx.params.partID ||
        payload.messageID !== ctx.params.messageID ||
        payload.sessionID !== ctx.params.sessionID
      ) {
        return yield* new HttpApiError.BadRequest({})
      }
      return yield* session.updatePart(payload)
    })

    return handlers
      .handle("execution", execution)
      .handle("handoffReceipt", handoffReceipt)
      .handleRaw("settleRecovery", settleRecovery)
      .handleRaw("cooperativePause", cooperativePause)
      .handleRaw("cooperativeResume", cooperativeResume)
      .handleRaw("enrollQueueAction", enrollQueueAction)
      .handleRaw("modelControl", modelControl)
      .handleRaw("recoverQueueAction", recoverQueueAction)
      .handle("list", list)
      .handle("status", status)
      .handle("get", get)
      .handle("dcp", dcp)
      .handle("children", children)
      .handle("todo", todo)
      .handle("limits", ({ params }) =>
        limitsScope(params.sessionID).pipe(Effect.map(() => SessionLimits.get(params.sessionID))),
      )
      .handle("setLimits", ({ params, payload }) =>
        limitsScope(params.sessionID).pipe(Effect.map(() => SessionLimits.set(params.sessionID, payload.rules))),
      )
      .handle("diff", diff)
      .handle("messages", messages)
      .handle("message", message)
      .handleRaw("create", createRaw)
      .handle("remove", remove)
      .handle("update", update)
      .handleRaw("fork", forkRaw)
      .handle("abort", abort)
      .handle("retire", retire)
      .handle("retry", retry)
      .handle("init", init)
      .handle("share", share)
      .handle("unshare", unshare)
      .handle("summarize", summarize)
      .handle("prompt", prompt)
      .handle("promptAsync", promptAsync)
      .handle("queueList", queueList)
      .handle("queueSubmit", queueSubmit)
      .handle("queueUpdate", queueUpdate)
      .handle("queueFlush", queueFlush)
      .handle("command", command)
      .handle("shell", shell)
      .handle("revert", revert)
      .handle("unrevert", unrevert)
      .handle("permissionRespond", permissionRespond)
      .handle("deleteMessage", deleteMessage)
      .handle("deletePart", deletePart)
      .handle("updatePart", updatePart)
  }),
)
