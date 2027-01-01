import { createHash } from "node:crypto"
import path from "node:path"
import { and, eq, sql } from "drizzle-orm"
import { Cause, Clock, Effect, Exit, Option } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { SessionControlRequestTable } from "@opencode-ai/core/session/control.sql"
import { SessionQueueTable } from "@opencode-ai/core/session/queue.sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionControlV1 } from "@opencode-ai/schema/v1/session-control"
import { Agent } from "@/agent/agent"
import { InstanceState } from "@/effect/instance-state"
import { WorkspaceRef } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
import { Provider } from "@/provider/provider"
import { ModelReference } from "@/provider/model-reference"
import { Flag } from "@opencode-ai/core/flag/flag"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { SessionControl } from "@/session/control"
import { Session } from "@/session/session"
import { SessionQueue } from "@/session/queue"
import type { SessionPrompt } from "@/session/prompt"
import { SessionID } from "@/session/schema"
import { isRecord } from "@/util/record"
import { Tool } from "./tool"
import { SessionAccess } from "./session-access"

export type SessionControlOps = Pick<
  SessionPrompt.Interface,
  "textPayload" | "controlWake" | "controlSteer" | "controlCancel"
>

export const sessionControlDeadline = "20 seconds"

type ControlScope = { id?: SessionID; projectID: string; directory: string; workspaceID?: string }

export const SessionControlTool = Tool.define(
  "session_control",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const database = yield* Database.Service
    const queue = yield* SessionQueue.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const fs = yield* FSUtil.Service
    const runtime = Option.getOrElse(
      yield* Effect.serviceOption(RuntimeLifecycle.Service),
      () => RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable(),
    )
    const db = database.db
    return {
      description:
        "Control independent root sessions without waiting for execution. Actions: create (directory, title, agent, model provider/model or provider/model#variant, variant, optional prompt; start defaults to whether prompt exists), prompt (durable ordered queue), steer (existing safe-boundary steering), status, read (bounded previews, limit <=20, before message ID), cancel (active execution only). Create inherits the calling turn's model and variant unless a model is supplied. An explicit variant overrides the inherited variant or model suffix. Existing sessions always retain their original directory/project/workspace. Every operation is permission checked; IDs and creator metadata are not grants. Use a stable requestID for retry-safe mutations; reusing it with different arguments fails. Paused, cancelled and recovery-held work is never implicitly resumed. Self-cancellation is forbidden. No transcript or tool output is returned unbounded.",
      parameters: SessionControlV1.Parameters,
      execute: (
        params: typeof SessionControlV1.Parameters.Type,
        ctx: Tool.Context,
      ): Effect.Effect<Tool.ExecuteResult<{ sessionID: string; requestID?: string }>> =>
        Effect.gen(function* () {
          if (params.action !== "create" && !params.sessionID) throw new Error("sessionID is required")
          if (
            params.action !== "create" &&
            (params.directory !== undefined || params.title !== undefined || params.start !== undefined)
          )
            throw new Error("directory, title and start are creation options only")
          if (params.action === "create" && params.sessionID) throw new Error("create does not accept sessionID")
          if ((params.action === "prompt" || params.action === "steer") && !params.prompt)
            throw new Error("prompt is required")
          if (params.action === "cancel" && params.sessionID === ctx.sessionID)
            throw new Error("A controller cannot cancel itself")
          const id = createHash("sha256")
            .update(JSON.stringify([ctx.sessionID, params.requestID ?? [ctx.messageID, ctx.callID ?? "control"]]))
            .digest("hex")
          const started = yield* Clock.currentTimeMillis
          const progress = {
            phase: "authorization",
            targetID: params.sessionID,
            admission: "unknown",
            creation: "unknown",
            cancellation: "unknown",
            receiptID: undefined as SessionID | undefined,
            receiptMissing: false,
            evidence: undefined as Effect.Effect<void, unknown> | undefined,
          }
          const fields = () => ({
            controllerSessionID: ctx.sessionID,
            targetSessionID: progress.targetID,
            action: params.action,
            requestID: id,
            phase: progress.phase,
            admission: progress.admission,
          })
          const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.timeoutOption(sessionControlDeadline),
              // Reconcile only after the deadline has interrupted and joined the operation.
              Effect.flatMap((result) =>
                Option.isSome(result)
                  ? Effect.succeed(result.value)
                  : Effect.gen(function* () {
                      if (progress.admission !== "committed") progress.admission = "unknown"
                      if (progress.creation !== "committed") progress.creation = "unknown"
                      // Evidence is installed only after approval of the exact destination scope.
                      if (progress.evidence)
                        yield* progress.evidence.pipe(
                          Effect.option,
                          Effect.catchCause((cause) =>
                            progress.receiptMissing && !Cause.hasInterrupts(cause)
                              ? Effect.void
                              : Effect.failCause(cause),
                          ),
                          Effect.timeoutOption("1 second"),
                        )
                      const status =
                        params.action === "read" || params.action === "status"
                          ? "The operation did not return."
                          : params.action === "cancel" && progress.admission === "committed"
                            ? progress.cancellation === "intent"
                              ? "The cancellation request is durably accepted for the recorded execution; completion is not confirmed."
                              : "The cancellation request is durably accepted; no active execution matched when recorded."
                            : `${params.action === "create" && progress.creation === "committed" ? "Session creation is durable. " : ""}${
                                progress.admission === "committed"
                                  ? "The request is durably accepted."
                                  : progress.admission === "not-committed"
                                    ? params.action === "cancel"
                                      ? "Cancellation was not admitted."
                                      : "Input was not admitted."
                                    : "Acceptance may already be durable."
                              }`
                      const retry =
                        params.action === "read" || params.action === "status"
                          ? "Try again."
                          : progress.receiptMissing
                            ? "The prior receipt is no longer available. Check the target before resubmitting."
                            : params.requestID !== undefined
                              ? "Retry with the same requestID to reconcile."
                              : progress.admission === "not-committed" &&
                                  (params.action !== "create" || progress.creation === "absent")
                                ? "Retry with a stable requestID."
                                : "No requestID was supplied. A new call can duplicate the mutation; check the target before resubmitting."
                      return yield* Effect.die(
                        new Error(`Session control timed out during ${progress.phase}. ${status} ${retry}`),
                      )
                    }),
              ),
            )
          yield* Effect.addFinalizer((exit) =>
            Effect.gen(function* () {
              const ended = yield* Clock.currentTimeMillis
              const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
              yield* Effect.logInfo("Session control outcome", {
                ...fields(),
                elapsedMs: ended - started,
                outcome: Exit.isSuccess(exit)
                  ? "returned"
                  : Cause.hasInterrupts(exit.cause)
                    ? "interrupted"
                    : error instanceof Error && error.message.startsWith("Session control timed out")
                      ? "timeout"
                      : "failed",
              })
            }),
          )
          const targets = yield* SessionAccess.authorize(
            sessions,
            database,
            ctx,
            "session_control",
            params.action,
            [params.action === "create" ? ctx.sessionID : (params.sessionID ?? ctx.sessionID)],
            bounded,
          )
          const caller = yield* bounded(sessions.get(ctx.sessionID))
          const selected = targets[0]
          if (!selected) throw new Error("Session target is unavailable")
          const stores = yield* Effect.serviceOption(InstanceStore.Service)
          if (Option.isNone(stores)) throw new Error("Session routing service is unavailable")
          const directory =
            params.action === "create"
              ? yield* bounded(fs.realPath(path.resolve(caller.directory, params.directory ?? caller.directory)))
              : selected.directory
          if (!(yield* bounded(fs.isDir(directory)))) throw new Error("Target directory is unavailable")
          if (params.action === "create" && Flag.OPENCODE_WORKSPACE_ID && directory !== caller.directory)
            throw new Error("A workspace-hosted runtime cannot create independent sessions outside its placement")
          if (params.action === "create" && directory !== caller.directory) {
            const glob = `${directory.replaceAll("\\", "/").replace(/\/$/, "")}/*`
            yield* ctx.ask({
              permission: "external_directory",
              patterns: [glob],
              always: [glob],
              metadata: { directory, action: "create" },
            })
            yield* ctx.ask({
              permission: "session_control",
              patterns: [`create:${directory}`],
              always: [`create:${directory}`],
              metadata: { directory, action: "create" },
            })
          }
          const submission = JSON.stringify([
            params.action,
            params.sessionID,
            params.action === "create" ? directory : undefined,
            params.title,
            params.agent,
            params.model,
            params.variant,
            params.prompt,
            params.start,
            params.before,
            params.limit,
          ])
          const lookup = (scopes: readonly ControlScope[]) =>
            requestEvidence(database, {
              id,
              owner: ctx.sessionID,
              action: params.action,
              submission,
              scopes,
              prompt: Boolean(params.prompt),
            })
          const evidence = (scopes: readonly ControlScope[], observedID?: SessionID) =>
            lookup(scopes).pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  const pinned = progress.receiptID ?? observedID
                  if (pinned && !result.request) {
                    progress.receiptMissing = true
                    throw new Error("Session control request is no longer available")
                  }
                  if (pinned && result.request?.session_id !== pinned)
                    throw new Error("Conflicting session control request identity")
                  progress.receiptID = result.request?.session_id
                  progress.admission = result.admission
                  if (params.action === "create") {
                    progress.creation = result.request ? "committed" : "absent"
                    if (result.request) progress.targetID = result.request.session_id
                  }
                  if (params.action === "cancel" && result.request)
                    progress.cancellation = result.request.cancellation ? "intent" : "no-active"
                }),
              ),
            )
          const workspaceID =
            params.action === "create" && directory === caller.directory
              ? caller.workspaceID
              : params.action === "create"
                ? undefined
                : selected.workspaceID
          const approveCreate = (target: ControlScope) => {
            const pattern = `create:${target.projectID}:${target.directory}:${target.workspaceID ?? "local"}`
            return ctx.ask({
              permission: "session_control",
              patterns: [pattern],
              always: [pattern],
              metadata: {
                action: "create",
                directory: target.directory,
                projectID: target.projectID,
                workspaceID: target.workspaceID,
              },
            })
          }
          // A matching saved placement can be approved before cold routing, but a
          // conflict (or stale placement) must wait for the routed scope's approval.
          const saved =
            params.action === "create"
              ? yield* bounded(
                  db
                    .select()
                    .from(SessionControlRequestTable)
                    .where(
                      and(
                        eq(SessionControlRequestTable.id, id),
                        eq(SessionControlRequestTable.owner_id, ctx.sessionID),
                        eq(SessionControlRequestTable.action, "create"),
                        eq(SessionControlRequestTable.submission, submission),
                      ),
                    )
                    .get(),
                )
              : undefined
          const savedScope = saved?.scopes.find(
            (scope) =>
              scope.sessionID === saved.session_id &&
              scope.directory === directory &&
              scope.workspaceID === workspaceID,
          )
          const candidate =
            saved && savedScope
              ? { id: saved.session_id, directory, projectID: savedScope.projectID, workspaceID }
              : undefined
          const checked = candidate ? yield* bounded(lookup([caller, candidate]).pipe(Effect.exit)) : undefined
          const savedTarget = checked && Exit.isSuccess(checked) && checked.value.request ? candidate : undefined
          if (savedTarget) {
            yield* approveCreate(savedTarget)
            progress.creation = "committed"
            progress.targetID = savedTarget.id
            progress.evidence = evidence([caller, savedTarget], savedTarget.id).pipe(Effect.asVoid)
            yield* bounded(progress.evidence)
          }
          const targetEvidence =
            params.action === "create" || params.action === "read" || params.action === "status"
              ? undefined
              : evidence([caller, selected])
          if (targetEvidence) progress.evidence = targetEvidence.pipe(Effect.asVoid)
          const targetPrior = targetEvidence ? (yield* bounded(targetEvidence)).request : undefined
          progress.phase = "routing"
          const instance = yield* bounded(stores.value.load({ directory, interruptibleWait: true }))
          if (
            params.action !== "create" &&
            (instance.directory !== selected.directory || instance.project.id !== selected.projectID)
          )
            throw new Error("Target project or directory changed; automatic migration is forbidden")
          const routed = { directory: instance.directory, projectID: instance.project.id, workspaceID }
          if (
            params.action === "create" &&
            (!savedTarget || routed.projectID !== savedTarget.projectID || routed.directory !== savedTarget.directory)
          ) {
            progress.phase = "authorization"
            progress.evidence = undefined
            progress.admission = "unknown"
            progress.creation = "unknown"
            progress.targetID = undefined
            progress.receiptID = undefined
            yield* approveCreate(routed)
            if (savedTarget) throw new Error("Target project or directory changed; automatic migration is forbidden")
          }
          const createEvidence =
            params.action === "create"
              ? evidence([caller, { ...routed, id: saved?.session_id }], saved?.session_id)
              : undefined
          if (createEvidence) progress.evidence = createEvidence.pipe(Effect.asVoid)
          const prior = createEvidence ? (yield* bounded(createEvidence)).request : targetPrior
          progress.phase = "preparation"
          const operation = stores.value.provide(
            { directory, interruptibleWait: true },
            Effect.gen(function* () {
              const current = yield* InstanceState.context
              if (current.project.id !== instance.project.id || current.directory !== instance.directory)
                throw new Error("Target project or directory changed after approval")
              if (params.action !== "create") {
                const target = yield* sessions.get(selected.id)
                if (
                  target.directory !== directory ||
                  target.projectID !== current.project.id ||
                  target.workspaceID !== workspaceID ||
                  target.time.archived
                )
                  throw new Error("Target session scope changed")
              }
              if (params.action === "read")
                return {
                  title: "Session output",
                  metadata: { sessionID: selected.id },
                  output: JSON.stringify(yield* read(database, selected.id, params.limit ?? 10, params.before)),
                }
              if (params.action === "status")
                return {
                  title: "Session status",
                  metadata: { sessionID: selected.id },
                  output: JSON.stringify({
                    sessionID: selected.id,
                    title: selected.title.slice(0, 256),
                    parentID: selected.parentID,
                    directory,
                    projectID: selected.projectID,
                    workspaceID,
                    agent: selected.agent,
                    model: selected.model,
                    execution:
                      yield* db.get(sql`SELECT id, state, result, message_id AS messageID, summary, time_created AS created,
              time_completed AS completed FROM session_watch_execution WHERE session_id = ${selected.id} ORDER BY sequence DESC LIMIT 1`),
                    runtime: yield* db.get(
                      sql`SELECT state, desired_active AS desiredActive, fence FROM runtime_execution WHERE session_id = ${selected.id}`,
                    ),
                    queue:
                      yield* db.get(sql`SELECT coalesce((SELECT paused FROM session_queue_state WHERE session_id = ${selected.id}), 0) AS paused,
              coalesce((SELECT blocked FROM session_queue_state WHERE session_id = ${selected.id}), 0) AS blocked,
              count(*) AS pending FROM session_queue WHERE session_id = ${selected.id} AND state IN ('pending', 'claimed', 'uncertain')`),
                  }),
                }
              if (runtime.identity.instance === "unavailable")
                throw new Error("Independent session mutation requires a tracked runtime")
              const ops = ctx.extra?.sessionControlOps
              if (!isControlOps(ops)) throw new Error("Session admission service is unavailable")
              const agent = params.agent && !prior ? yield* agents.get(params.agent) : undefined
              if (params.agent && !prior && !agent) throw new Error("Agent is unavailable in the target directory")
              const inherited = params.action === "create" ? (ctx.turnModel ?? caller.model) : undefined
              const reference =
                params.model !== undefined
                  ? ModelReference.parse(params.model, params.variant)
                  : inherited
                    ? {
                        providerID: inherited.providerID,
                        modelID: inherited.id,
                        variant: params.variant ?? inherited.variant,
                      }
                    : undefined
              const variant = reference?.variant ?? params.variant
              const selection = {
                agent: params.agent,
                model: reference ? { providerID: reference.providerID, modelID: reference.modelID } : undefined,
                variant,
              }
              const model =
                reference ??
                (params.action === "create" && variant !== undefined
                  ? ((agent ?? (yield* agents.defaultInfo())).model ?? (yield* provider.defaultModel()))
                  : undefined)
              if (!prior && (model || (params.action === "create" && params.prompt))) {
                const launchAgent =
                  params.action === "create" && params.prompt ? (agent ?? (yield* agents.defaultInfo())) : undefined
                const effective = model ?? launchAgent?.model ?? (yield* provider.defaultModel())
                const full = yield* provider.getModel(effective.providerID, effective.modelID)
                const same =
                  launchAgent?.model?.providerID === effective.providerID &&
                  launchAgent.model.modelID === effective.modelID
                ModelReference.validateVariant(full, variant ?? (same ? launchAgent.variant : undefined))
              }
              if (params.action === "create" && (params.start ?? Boolean(params.prompt)) && !params.prompt)
                throw new Error("An initial prompt is required to start a new session")
              // Validate inherited selections before admission; exact retries retain their saved payload.
              const prepared =
                !prior && (params.action === "prompt" || params.action === "steer")
                  ? yield* ops.textPayload(selected.id, params.prompt ?? "", selection)
                  : undefined
              progress.phase = "request-record"
              if ((params.action === "create" || params.action === "cancel") && !prior) progress.admission = "unknown"
              if (params.action === "create" && !prior) progress.creation = "unknown"
              const request = yield* runtime.withDurableAdmission(
                db.transaction(
                  () =>
                    Effect.gen(function* () {
                      const owner = yield* sessions.get(caller.id)
                      if (
                        owner.directory !== caller.directory ||
                        owner.projectID !== caller.projectID ||
                        owner.workspaceID !== caller.workspaceID ||
                        owner.time.archived
                      )
                        throw new Error("Caller session scope changed")
                      const existing = yield* db
                        .select()
                        .from(SessionControlRequestTable)
                        .where(eq(SessionControlRequestTable.id, id))
                        .get()
                      if (existing) {
                        if (prior && existing.session_id !== prior.session_id)
                          throw new Error("Conflicting session control request identity")
                        const target = yield* sessions.get(existing.session_id)
                        if (
                          target.directory !== directory ||
                          target.projectID !== current.project.id ||
                          target.workspaceID !== workspaceID ||
                          target.time.archived ||
                          (params.action !== "create" && target.id !== selected.id)
                        )
                          throw new Error("Target session scope changed")
                        return (yield* evidence([caller, target])).request ?? existing
                      }
                      if (prior) throw new Error("Session control request is no longer available")
                      const session =
                        params.action === "create"
                          ? yield* sessions.create({
                              title: params.title,
                              agent: params.agent,
                              model: model
                                ? {
                                    id: model.modelID,
                                    providerID: model.providerID,
                                    variant: variant ?? "default",
                                  }
                                : undefined,
                              metadata: { orchestration: { creatorSessionID: ctx.sessionID, requestID: id } },
                            })
                          : yield* sessions.get(selected.id)
                      if (
                        session.directory !== directory ||
                        session.projectID !== current.project.id ||
                        session.workspaceID !== workspaceID ||
                        session.time.archived
                      )
                        throw new Error("Target session scope changed")
                      const active =
                        params.action === "cancel"
                          ? yield* db.get<{
                              owner_lineage: string
                              owner_instance: string
                              fence: number
                            }>(
                              sql`SELECT owner_lineage, owner_instance, fence FROM runtime_execution WHERE session_id = ${session.id} AND desired_active = 1`,
                            )
                          : undefined
                      if (
                        active &&
                        (active.owner_lineage !== runtime.identity.lineage ||
                          active.owner_instance !== runtime.identity.instance)
                      )
                        throw new Error("Target execution belongs to another runtime; cancellation was not admitted")
                      return yield* db
                        .insert(SessionControlRequestTable)
                        .values({
                          id,
                          owner_id: ctx.sessionID,
                          action: params.action,
                          submission,
                          session_id: session.id,
                          scopes: [caller, session]
                            .filter(
                              (item, index, values) => values.findIndex((value) => value.id === item.id) === index,
                            )
                            .map((item) => ({
                              sessionID: item.id,
                              projectID: item.projectID,
                              directory: item.directory,
                              workspaceID: item.workspaceID,
                            })),
                          agent: ctx.agent,
                          auto: params.action !== "create" || params.start !== false,
                          state:
                            params.action === "cancel"
                              ? active
                                ? "admitted"
                                : "done"
                              : params.action === "create" && !params.prompt
                                ? "done"
                                : "created",
                          queue_id: `msg_control_${id}`,
                          cancellation: active
                            ? {
                                ownerLineage: active.owner_lineage,
                                ownerInstance: active.owner_instance,
                                fence: active.fence,
                              }
                            : null,
                          time_created: Date.now(),
                        })
                        .returning()
                        .get()
                    }),
                  { behavior: "immediate" },
                ),
              )
              progress.targetID = request.session_id
              progress.receiptID = request.session_id
              if (params.action === "create") progress.creation = "committed"
              const session = yield* sessions.get(request.session_id)
              if (
                session.directory !== directory ||
                session.projectID !== current.project.id ||
                session.workspaceID !== workspaceID ||
                session.time.archived
              )
                throw new Error("Target session scope changed")
              progress.evidence = evidence([caller, session]).pipe(Effect.asVoid)
              yield* progress.evidence
              if (request.state !== "done" && params.action === "cancel") {
                progress.admission = "committed"
                progress.phase = "cancellation-handoff"
                if (request.cancellation) yield* ops.controlCancel(session.id, request.cancellation, id)
                else
                  yield* db
                    .update(SessionControlRequestTable)
                    .set({ state: "done" })
                    .where(eq(SessionControlRequestTable.id, id))
              }
              if (request.state !== "done" && params.action !== "cancel") {
                // Prepare outside the writer and lifecycle gate: config/provider initialization may acquire their own locks.
                yield* queue.list(session.id)
                const queued = yield* db
                  .select({ id: SessionQueueTable.id })
                  .from(SessionQueueTable)
                  .where(eq(SessionQueueTable.id, request.queue_id))
                  .get()
                const payload =
                  !queued && request.state === "created"
                    ? (prepared ?? (yield* ops.textPayload(session.id, params.prompt ?? "", selection)))
                    : undefined
                progress.phase = "input-admission"
                if (progress.admission !== "committed") progress.admission = "unknown"
                if (params.action === "steer" && payload)
                  yield* ops.controlSteer(session.id, payload, id, request.queue_id)
                else if (request.state === "created")
                  yield* runtime.withDurableAdmission(
                    db.transaction(
                      () =>
                        Effect.gen(function* () {
                          const target = yield* sessions.get(session.id)
                          if (
                            target.directory !== directory ||
                            target.projectID !== current.project.id ||
                            target.workspaceID !== workspaceID ||
                            target.time.archived
                          )
                            throw new Error("Target session scope changed")
                          const latest = (yield* evidence([caller, session])).request
                          if (latest?.state !== "created") return
                          const saved = yield* db
                            .select({ sessionID: SessionQueueTable.session_id })
                            .from(SessionQueueTable)
                            .where(eq(SessionQueueTable.id, request.queue_id))
                            .get()
                          if (saved) {
                            const verified = yield* db
                              .select({ id: SessionControlRequestTable.id })
                              .from(SessionControlRequestTable)
                              .where(and(eq(SessionControlRequestTable.id, id), SessionControl.legacySteer))
                              .get()
                            if (!verified)
                              throw new Error("Session control queue identity collision or unverified legacy input")
                          }
                          if (!saved && params.action === "steer")
                            throw new Error("Steering input was not admitted; retry with the same requestID")
                          if (!saved && payload && params.action !== "steer") {
                            const pending = yield* db.get<{
                              count: number
                            }>(sql`SELECT count(*) AS count FROM session_queue
                WHERE session_id = ${session.id} AND state IN ('pending', 'claimed', 'uncertain')`)
                            if ((pending?.count ?? 0) >= 64) throw new Error("Target input queue limit reached")
                            yield* queue.enqueue(session.id, { id: request.queue_id, payload })
                          }
                          yield* db
                            .update(SessionControlRequestTable)
                            .set({ state: "admitted" })
                            .where(
                              and(
                                eq(SessionControlRequestTable.id, id),
                                eq(SessionControlRequestTable.state, "created"),
                              ),
                            )
                        }),
                      { behavior: "immediate" },
                    ),
                  )
                progress.admission = "committed"
                progress.phase = "wake-handoff"
                if (params.action !== "create" || params.start !== false) yield* ops.controlWake(session.id)
              }
              return {
                title: "Session control accepted",
                metadata: { sessionID: session.id, requestID: id },
                output: JSON.stringify({
                  sessionID: session.id,
                  requestID: id,
                  directory,
                  projectID: session.projectID,
                  workspaceID,
                  state:
                    request.state === "done" || (params.action === "cancel" && !request.cancellation)
                      ? "done"
                      : "admitted",
                  ...(params.action === "cancel" && {
                    cancellation: request.cancellation
                      ? "Only the recorded execution can be cancelled; check status for its outcome"
                      : "No active execution matched",
                  }),
                  queueID: request.state === "done" || params.action === "cancel" ? undefined : request.queue_id,
                  ...(params.action === "prompt" && request.state !== "done"
                    ? yield* SessionAccess.queueHold(database, session.id)
                    : undefined),
                }),
              }
            }).pipe(Effect.provideService(WorkspaceRef, workspaceID)),
          )
          return yield* bounded(operation)
        }).pipe(Effect.scoped, Effect.orDie),
    }
  }),
)

function requestEvidence(
  database: Database.Interface,
  input: {
    id: string
    owner: string
    action: string
    submission: string
    prompt: boolean
    scopes: readonly ControlScope[]
  },
) {
  return Effect.gen(function* () {
    const result = yield* database.db
      .select({
        request: SessionControlRequestTable,
        live: sql<number>`${SessionTable.id} IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM json_each(${SessionControlRequestTable.scopes}) scope
        LEFT JOIN session s ON s.id = json_extract(scope.value, '$.sessionID')
        WHERE s.id IS NULL OR s.time_archived IS NOT NULL
          OR s.project_id != json_extract(scope.value, '$.projectID')
          OR s.directory != json_extract(scope.value, '$.directory')
          OR s.workspace_id IS NOT json_extract(scope.value, '$.workspaceID')
      )`,
        legacy: sql<number>`(${SessionControl.legacySteer})`,
      })
      .from(SessionControlRequestTable)
      .leftJoin(SessionTable, eq(SessionTable.id, SessionControlRequestTable.session_id))
      .where(eq(SessionControlRequestTable.id, input.id))
      .get()
    if (!result) return { request: undefined, admission: "not-committed" }
    const request = result.request
    if (
      request.owner_id !== input.owner ||
      request.action !== input.action ||
      request.submission !== input.submission ||
      request.queue_id !== `msg_control_${input.id}` ||
      (input.scopes.at(-1)?.id !== undefined && request.session_id !== input.scopes.at(-1)?.id)
    )
      throw new Error("Conflicting session control request identity")
    if (
      !result.live ||
      request.scopes.length !== new Set(input.scopes.map((scope) => scope.id ?? request.session_id)).size ||
      !input.scopes.every((session) =>
        request.scopes.some(
          (scope) =>
            scope.sessionID === (session.id ?? request.session_id) &&
            scope.projectID === session.projectID &&
            scope.directory === session.directory &&
            scope.workspaceID === session.workspaceID,
        ),
      )
    )
      throw new Error("Target session scope changed")
    // Prompt/create can only reach done from admitted (or create without input).
    // Only legacy steering can go directly from created to done in the worker.
    // A caller-chosen queue ID alone proves neither transition.
    const committed =
      input.action === "cancel" ||
      (input.action === "create" && !input.prompt) ||
      request.state === "admitted" ||
      (request.state === "done" && (input.action === "prompt" || input.action === "create")) ||
      Boolean(result.legacy)
    return { request, admission: committed ? "committed" : request.state === "created" ? "not-committed" : "unknown" }
  })
}

function isControlOps(value: unknown): value is SessionControlOps {
  return (
    isRecord(value) &&
    typeof value.textPayload === "function" &&
    typeof value.controlWake === "function" &&
    typeof value.controlSteer === "function" &&
    typeof value.controlCancel === "function"
  )
}

const read = Effect.fn("SessionControl.read")(function* (
  database: Database.Interface,
  sessionID: SessionID,
  limit: number,
  before?: string,
) {
  const db = database.db
  const cursor = before
    ? yield* db.get<{ time_created: number }>(sql`SELECT time_created FROM message
    WHERE session_id = ${sessionID} AND id = ${before}`)
    : undefined
  if (before && !cursor) throw new Error("Invalid session history cursor")
  const rows = yield* db.all<{
    id: string
    created: number
    role: string
    agent: string | null
    error: string | null
  }>(sql`
    SELECT id, time_created AS created, json_extract(data, '$.role') AS role, substr(json_extract(data, '$.agent'), 1, 128) AS agent,
      substr(json_extract(data, '$.error.data.message'), 1, 1000) AS error FROM message
    WHERE session_id = ${sessionID} ${cursor ? sql`AND (time_created < ${cursor.time_created} OR (time_created = ${cursor.time_created} AND id < ${before}))` : sql``}
    ORDER BY time_created DESC, id DESC LIMIT ${limit + 1}`)
  let budget = 24000
  const items = yield* Effect.forEach(rows.slice(0, limit), (row) =>
    Effect.gen(function* () {
      const parts = yield* db.all<{
        id: string
        type: string
        text: string | null
        tool: string | null
        status: string | null
        output: string | null
      }>(sql`
      SELECT id, json_extract(data, '$.type') AS type, substr(json_extract(data, '$.text'), 1, 2000) AS text,
        substr(json_extract(data, '$.tool'), 1, 128) AS tool, json_extract(data, '$.state.status') AS status,
        substr(coalesce(json_extract(data, '$.state.output'), json_extract(data, '$.state.error')), 1, 2000) AS output
      FROM part WHERE session_id = ${sessionID} AND message_id = ${row.id} ORDER BY id LIMIT 16`)
      return {
        ...row,
        parts: parts.map((part) => {
          const text = part.text?.slice(0, Math.max(0, budget))
          budget -= text?.length ?? 0
          const output = part.output?.slice(0, Math.max(0, budget))
          budget -= output?.length ?? 0
          return { ...part, text, output }
        }),
      }
    }),
  )
  return {
    sessionID,
    items,
    more: rows.length > limit,
    next: rows.length > limit ? items.at(-1)?.id : undefined,
    bounded: true,
    previewCharacters: 2000,
    previewParts: 16,
  }
})
