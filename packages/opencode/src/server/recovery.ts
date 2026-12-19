import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Context, Effect, Exit, Layer } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { SessionHandoffNotification } from "@opencode-ai/core/session/handoff-notification"
import { SessionHandoffRecovery } from "@opencode-ai/core/session/handoff-recovery"
import { InstanceRef, WorkspaceRef } from "../effect/instance-ref"
import { InstanceStore } from "../project/instance-store"
import { Project } from "../project/project"
import { Session } from "../session/session"
import { SessionPrompt } from "../session/prompt"
import { makeGoals } from "../session/goal"
import { RuntimeLifecycle } from "./runtime-lifecycle"
import { RecoveryTrace } from "@/diagnostics/recovery-trace"

type ForegroundTaskRecord = {
  sessionID: string
  parentSessionID?: string
  parentMessageID?: string
  parentCallID?: string
}

function matchingMetadata(metadata: Record<string, unknown> | undefined, record: ForegroundTaskRecord) {
  if (metadata === undefined) return true
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false
  return (
    [
      ["sessionId", record.sessionID],
      ["parentSessionId", record.parentSessionID],
      ["parentMessageID", record.parentMessageID],
      ["parentCallID", record.parentCallID],
    ] as const
  ).every(([key, value]) => !(key in metadata) || metadata[key] === value)
}

function taskOutcome(sessionID: string, result?: SessionV1.WithParts) {
  if (!result)
    return {
      state: "error" as const,
      text: `Subagent failed (task_id: ${sessionID}): child execution was cancelled`,
    }
  const text = result.parts.findLast((part) => part.type === "text")?.text ?? ""
  const assistant = result.info.role === "assistant" ? result.info : undefined
  const failed = result.parts.findLast((part) => part.type === "tool" && part.state.status === "error")
  if (!assistant?.time.completed || !assistant.finish)
    return {
      state: "error" as const,
      text: `Subagent failed (task_id: ${sessionID}): child execution did not produce a completed assistant result`,
    }
  if (assistant.error) {
    const error = assistant.error.data
    const message = "message" in error && typeof error.message === "string" ? error.message : assistant.error.name
    return { state: "error" as const, text: `Subagent failed (task_id: ${sessionID}): ${message}` }
  }
  if (failed?.type === "tool" && failed.state.status === "error")
    return { state: "error" as const, text: `Subagent failed (task_id: ${sessionID}): ${failed.state.error}` }
  return { state: "completed" as const, text }
}

export const foregroundSettlementComplete = Effect.fn("ServerRecovery.foregroundSettlementComplete")(function* (input: {
  database: Database.Interface
  record: ForegroundTaskRecord
}) {
  const { database, record } = input
  if (!record.parentSessionID || !record.parentMessageID || !record.parentCallID) return false
  const { SessionID, MessageID, PartID } = yield* Effect.promise(() => import("../session/schema"))
  const { MessageV2 } = yield* Effect.promise(() => import("../session/message-v2"))
  const databaseService = yield* Effect.promise(() => import("@opencode-ai/core/database/database"))
  const parentSessionID = SessionID.make(record.parentSessionID)
  const getMessage = (messageID: ReturnType<typeof MessageID.make>) =>
    MessageV2.get({ sessionID: parentSessionID, messageID }).pipe(
      Effect.provideService(databaseService.Database.Service, database),
      Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)),
    )
  const message = yield* getMessage(MessageID.make(record.parentMessageID))
  if (!message || message.info.role !== "assistant" || !message.info.finish || !message.info.time.completed)
    return false
  const part = message.parts.find(
    (item) => item.type === "tool" && item.tool === "task" && item.callID === record.parentCallID,
  )
  if (
    part?.type !== "tool" ||
    (part.state.status !== "completed" && part.state.status !== "error") ||
    part.state.metadata?.sessionId !== record.sessionID ||
    !matchingMetadata(part.state.metadata, record)
  )
    return false
  if (part.state.metadata?.handoffRecovery === true) return true
  const command = part.state.input.command
  if (typeof command !== "string" || command.length === 0) return true
  const summary = yield* getMessage(MessageID.ascending(`msg_task_summary_${record.parentCallID}`))
  return summary?.parts.some((item) => item.id === PartID.ascending(`prt_task_summary_${record.parentCallID}`)) ?? false
})

export const settleForeground = Effect.fn("ServerRecovery.settleForeground")(function* (input: {
  database: Database.Interface
  sessions: Session.Interface
  projects?: Project.Interface
  record: ForegroundTaskRecord
  result?: SessionV1.WithParts
}) {
  const { database, sessions, projects, record, result } = input
  const parentID = record.parentSessionID
  const parentMessageID = record.parentMessageID
  const parentCallID = record.parentCallID
  if (!parentID || !parentMessageID || !parentCallID) return
  if (
    result &&
    (result.info.sessionID !== record.sessionID ||
      result.parts.some((part) => part.sessionID !== record.sessionID || part.messageID !== result.info.id))
  )
    return
  const { SessionID, MessageID, PartID } = yield* Effect.promise(() => import("../session/schema"))
  const { MessageV2 } = yield* Effect.promise(() => import("../session/message-v2"))
  const databaseService = yield* Effect.promise(() => import("@opencode-ai/core/database/database"))
  const { sql } = yield* Effect.promise(() => import("drizzle-orm"))
  const { renderOutput } = yield* Effect.promise(() => import("../tool/task"))
  const parentSessionID = SessionID.make(parentID)
  const getMessage = (sessionID: ReturnType<typeof SessionID.make>, messageID: ReturnType<typeof MessageID.make>) =>
    MessageV2.get({ sessionID, messageID }).pipe(
      Effect.provideService(databaseService.Database.Service, database),
      Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)),
    )

  function withParentLocation<A, E, R>(effect: Effect.Effect<A, E, R>) {
    if (!projects) return effect
    return Effect.gen(function* () {
      // Resolve event routing in the same transaction as settlement, without booting the project.
      const parent = yield* sessions.get(parentSessionID)
      const project = yield* projects.get(parent.projectID)
      if (!project) return yield* Effect.die(new Error("Missing project for foreground Task recovery"))
      return yield* effect.pipe(
        Effect.provideService(InstanceRef, { directory: parent.directory, worktree: project.worktree, project }),
        Effect.provideService(WorkspaceRef, parent.workspaceID),
      )
    })
  }

  yield* database.db.transaction(
    () =>
      Effect.gen(function* () {
        const parentExecution = yield* database.db.get<{ state: string }>(sql`
          SELECT state FROM runtime_execution WHERE session_id = ${parentID}
        `)
        if (
          (yield* SessionHandoffRecovery.held(database, parentID)) ||
          (yield* SessionHandoffRecovery.held(database, record.sessionID))
        )
          return
        if (parentExecution?.state === "cancelled") {
          yield* Effect.logInfo("foreground Task result not delivered to cancelled parent", {
            childSessionID: record.sessionID,
            parentSessionID: record.parentSessionID,
          })
          return
        }
        const message = yield* getMessage(parentSessionID, MessageID.make(parentMessageID))
        if (!message || message.info.role !== "assistant") {
          yield* Effect.logWarning("foreground Task recovery could not find the original assistant message", {
            childSessionID: record.sessionID,
            parentSessionID: record.parentSessionID,
            parentMessageID: record.parentMessageID,
          })
          return
        }
        const part = message.parts.find(
          (item) => item.type === "tool" && item.tool === "task" && item.callID === parentCallID,
        )
        if (
          part?.type !== "tool" ||
          (part.state.status !== "running" && part.state.status !== "completed" && part.state.status !== "error")
        ) {
          yield* Effect.logWarning("foreground Task recovery could not update the original parent call", {
            childSessionID: record.sessionID,
            parentSessionID: record.parentSessionID,
            parentMessageID: record.parentMessageID,
            parentCallID: record.parentCallID,
            reason: part?.type === "tool" ? `parent tool is ${part.state.status}` : "parent call is missing",
          })
          return
        }
        if (!matchingMetadata(part.state.metadata, record)) {
          yield* Effect.logWarning("foreground Task recovery link does not match parent metadata", {
            childSessionID: record.sessionID,
            parentSessionID: record.parentSessionID,
            parentCallID: record.parentCallID,
          })
          return
        }
        // Guarded reconciliation is permanent evidence, not an unfinished foreground settlement.
        if (part.state.metadata?.handoffRecovery === true) return
        const repair =
          part.state.metadata?.sessionId === undefined && !(part.state.metadata && "sessionId" in part.state.metadata)
        if (repair) {
          if (
            part.state.input.task_id !== record.sessionID ||
            part.state.input.background === true ||
            part.state.metadata?.background === true
          )
            return
          const link = yield* database.db.get<{ valid: number }>(sql`
            SELECT 1 AS valid FROM runtime_execution e
            JOIN session child ON child.id = e.session_id
            JOIN session parent ON parent.id = e.parent_session_id
            WHERE e.session_id = ${record.sessionID} AND e.parent_session_id = ${parentID}
              AND e.parent_message_id = ${parentMessageID} AND e.parent_call_id = ${parentCallID}
              AND e.parent_mode = 'foreground' AND child.parent_id = parent.id
              AND child.project_id = parent.project_id AND child.directory = parent.directory
              AND child.workspace_id IS parent.workspace_id AND e.directory = child.directory
          `)
          if (!link) return
        }
        const childPrompt =
          repair && result?.info.role === "assistant"
            ? yield* getMessage(SessionID.make(record.sessionID), result.info.parentID)
            : undefined
        // Admission precedes saving the prompt. A reused child's historical answer is not a result for this call.
        // Legacy calls without a prompt ID need an unambiguously newer, matching saved prompt; ties fail closed.
        const currentResult =
          !repair ||
          !result ||
          (childPrompt?.info.role === "user" &&
            (part.state.metadata && "messageID" in part.state.metadata
              ? part.state.metadata.messageID === childPrompt.info.id
              : childPrompt.info.time.created > part.state.time.start &&
                typeof part.state.input.prompt === "string" &&
                childPrompt.parts.some((item) => item.type === "text" && item.text === part.state.input.prompt)))
        const metadata = repair
          ? {
              ...part.state.metadata,
              sessionId: record.sessionID,
              parentSessionId: parentID,
              parentMessageID,
              parentCallID,
              ...(currentResult && childPrompt ? { messageID: childPrompt.info.id } : {}),
            }
          : part.state.metadata
        const outcome = currentResult
          ? taskOutcome(record.sessionID, result)
          : {
              state: "error" as const,
              text: `Subagent failed (task_id: ${record.sessionID}): could not verify a result for the current Task prompt`,
            }
        const command = part.state.input.command
        const messageID = MessageID.ascending(`msg_task_summary_${parentCallID}`)
        const partID = PartID.ascending(`prt_task_summary_${parentCallID}`)
        const existing =
          typeof command === "string" && command.length > 0 ? yield* getMessage(parentSessionID, messageID) : undefined
        if (
          !repair &&
          part.state.status !== "running" &&
          message.info.finish &&
          message.info.time.completed &&
          (typeof command !== "string" || command.length === 0 || existing?.parts.some((item) => item.id === partID))
        )
          return
        if (part.state.status === "running") {
          const time = { start: part.state.time.start, end: Date.now() }
          yield* sessions.updatePart(
            outcome.state === "completed"
              ? {
                  ...part,
                  state: {
                    status: "completed",
                    input: part.state.input,
                    output: renderOutput({
                      sessionID: SessionID.make(record.sessionID),
                      state: "completed",
                      text: outcome.text,
                    }),
                    title: part.state.title ?? "Subagent task",
                    metadata: metadata ?? {},
                    time,
                  },
                }
              : {
                  ...part,
                  state: {
                    status: "error",
                    input: part.state.input,
                    error: outcome.text,
                    metadata,
                    time,
                  },
                },
          )
        }
        if (repair && part.state.status !== "running")
          yield* sessions.updatePart({ ...part, state: { ...part.state, metadata: metadata ?? {} } })
        if (typeof command === "string" && command.length > 0) {
          const assistantParentID = message.info.role === "assistant" ? message.info.parentID : undefined
          if (!existing) {
            const parent = assistantParentID ? yield* getMessage(parentSessionID, assistantParentID) : undefined
            if (parent?.info.role === "user") {
              yield* sessions.updateMessage({
                id: messageID,
                sessionID: parentSessionID,
                role: "user",
                time: { created: Date.now() },
                agent: parent.info.agent,
                model: parent.info.model,
              })
              yield* sessions.updatePart({
                id: partID,
                messageID,
                sessionID: parentSessionID,
                type: "text",
                text: "Summarize the task tool output above and continue with your task.",
                synthetic: true,
              } satisfies SessionV1.TextPart)
            }
          } else if (!existing.parts.some((item) => item.id === partID)) {
            yield* sessions.updatePart({
              id: partID,
              messageID,
              sessionID: parentSessionID,
              type: "text",
              text: "Summarize the task tool output above and continue with your task.",
              synthetic: true,
            } satisfies SessionV1.TextPart)
          }
        }
        if (!message.info.finish || !message.info.time.completed) {
          message.info.finish = "tool-calls"
          message.info.time.completed = Date.now()
          yield* sessions.updateMessage(message.info)
        }
        yield* Effect.logInfo("foreground Task recovery settled parent call", {
          childSessionID: record.sessionID,
          parentSessionID: record.parentSessionID,
          parentCallID: record.parentCallID,
          outcome: part.state.status === "running" ? outcome.state : part.state.status,
        })
      }).pipe(withParentLocation),
    { behavior: "immediate" },
  )
})

export class Service extends Context.Service<Service, { readonly initialize: Effect.Effect<void, unknown> }>()(
  "@opencode/ServerRecovery",
) {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const runtime = yield* RuntimeLifecycle.Service
    const store = yield* InstanceStore.Service
    const database = yield* Database.Service
    const prompt = yield* SessionPrompt.Service
    const goals = yield* makeGoals()
    const scope = yield* Effect.scope
    const sessions = yield* Session.Service
    const projects = yield* Project.Service
    runtime.bindDatabase(database)
    return Service.of({
      initialize: Effect.gen(function* () {
        const diagnostics = process.env.OPENCODE_STARTUP_RECOVERY_DIAGNOSTICS === "1"
        const phase = (name: string, start: number, counts?: Record<string, number>) =>
          Effect.gen(function* () {
            if (!counts) yield* RecoveryTrace.stage(name)
            if (counts) yield* RecoveryTrace.event("startup-phase-complete", { phase: name, ...counts })
            if (diagnostics)
              yield* Effect.logInfo("startup recovery phase", {
                phase: name,
                ...(counts ? { elapsedMs: performance.now() - start, ...counts } : { started: true }),
              })
          })
        let started = diagnostics ? performance.now() : 0
        yield* phase("startup holds", started)
        const protectedIDs = new Set(
          yield* SessionHandoffRecovery.installStartupHolds(database, runtime.identity.instance, runtime.verifyOwner),
        )
        yield* phase("startup holds", started, { protectedSessions: protectedIDs.size })
        const { SessionID, MessageID, PartID } = yield* Effect.promise(() => import("../session/schema"))
        const { sql } = yield* Effect.promise(() => import("drizzle-orm"))
        const { renderOutput } = yield* Effect.promise(() => import("../tool/task"))
        yield* Effect.logInfo("runtime recovery startup", {
          lineage: runtime.identity.lineage,
          instance: runtime.identity.instance,
          restartSupported: runtime.identity.restartSupported,
        })
        const childPrompts = new Map<string, Effect.Effect<SessionPrompt.PromptInput>>()
        // SQLite calls and already-resolved imports need not give timers a turn.
        let yieldAt = performance.now() + 10
        let records = 0
        const yieldToHost = Effect.gen(function* () {
          if (++records < 16 && performance.now() < yieldAt) return
          yield* Effect.yieldNow
          yieldAt = performance.now() + 10
          records = 0
        })
        started = diagnostics ? performance.now() : 0
        yield* phase("stale parent reconstruction", started)
        // Reconstruction requires an existing child with this projected parent.
        const staleParents = yield* database.db.all<{ session_id: string }>(sql`
          SELECT e.session_id FROM runtime_execution e
          WHERE e.owner_lineage = ${runtime.identity.lineage}
            AND e.desired_active = 1 AND e.state IN ('active', 'waiting_child', 'completed')
            AND EXISTS (SELECT 1 FROM session s WHERE s.parent_id = e.session_id)
        `)
        let reconstructed = 0
        let histories = 0
        let messagesRead = 0
        let partsRead = 0
        for (const parent of staleParents) {
          yield* yieldToHost
          if (protectedIDs.has(parent.session_id) || (yield* SessionHandoffRecovery.held(database, parent.session_id)))
            continue
          if (
            (yield* runtime.verifyOwner(parent.session_id).pipe(RecoveryTrace.phase("verify-parent-owner"))) !== "dead"
          )
            continue
          // Startup must not await project plugins: their SDK may call this same HTTP handler.
          reconstructed += yield* reconstructChildren(parent.session_id).pipe(
            RecoveryTrace.phase("reconstruct-child-history"),
            Effect.catchCause((cause) => {
              const error = Cause.squash(cause)
              return Effect.logWarning("Task child reconstruction failed; parent history will remain recoverable", {
                parentSessionID: parent.session_id,
                errorType: error instanceof Error ? error.name : typeof error,
              }).pipe(Effect.as(0))
            }),
          )
        }
        yield* phase("stale parent reconstruction", started, {
          parents: staleParents.length,
          histories,
          messages: messagesRead,
          parts: partsRead,
          reconstructed,
        })
        if (reconstructed > 0)
          yield* Effect.logWarning("runtime recovery reconstructed missing Task child prompts", {
            count: reconstructed,
          })

        started = diagnostics ? performance.now() : 0
        yield* phase("completed foreground reconciliation", started)
        let alreadySettled = 0
        let resultsLoaded = 0
        const children = yield* database.db.all<{
          session_id: string
          directory: string
          owner_lineage: string
          owner_instance: string
          fence: number
          state: string
          retry_at: number | null
          parent_session_id: string | null
          parent_message_id: string | null
          parent_call_id: string | null
          parent_mode: "foreground" | "background" | null
          parent_notification_state: "pending" | "delivering" | "delivered" | null
          recovery_attempts: number
        }>(sql`
          SELECT session_id, directory, owner_lineage, owner_instance, fence, state, retry_at,
                 parent_session_id, parent_message_id, parent_call_id, parent_mode,
                 parent_notification_state, recovery_attempts
          FROM runtime_execution
          WHERE desired_active = 1 AND state = ${"completed"}
            AND owner_lineage = ${runtime.identity.lineage}
            AND parent_mode = ${"foreground"}
        `)
        for (const child of children) {
          yield* yieldToHost
          if (protectedIDs.has(child.session_id)) continue
          const record = {
            sessionID: child.session_id,
            directory: child.directory,
            ownerLineage: child.owner_lineage,
            ownerInstance: child.owner_instance,
            fence: child.fence,
            state: "completed" as const,
            retryAt: child.retry_at ?? undefined,
            parentSessionID: child.parent_session_id ?? undefined,
            parentMessageID: child.parent_message_id ?? undefined,
            parentCallID: child.parent_call_id ?? undefined,
            parentMode: child.parent_mode ?? undefined,
            parentNotificationState: child.parent_notification_state ?? undefined,
            recoveryAttempts: child.recovery_attempts,
          }
          // This predicate only reads. Revalidate holds before any repair work.
          const settled = yield* foregroundSettlementComplete({ database, record }).pipe(
            RecoveryTrace.phase("check-foreground-settlement"),
            Effect.catchCause(() => Effect.succeed(false)),
          )
          if (settled) {
            alreadySettled++
            continue
          }
          if (yield* SessionHandoffRecovery.held(database, child.session_id)) continue
          const result = yield* childResult(record).pipe(
            RecoveryTrace.phase("load-foreground-result"),
            Effect.catchCause((cause) => {
              const error = Cause.squash(cause)
              return Effect.logWarning("completed foreground Task result could not be loaded", {
                childSessionID: record.sessionID,
                parentSessionID: record.parentSessionID,
                errorType: error instanceof Error ? error.name : typeof error,
              }).pipe(Effect.as(undefined))
            }),
          )
          if (result) resultsLoaded++
          if (!result || !record.parentSessionID) continue
          yield* settleForeground({ database, sessions, projects, record, result }).pipe(
            RecoveryTrace.phase("persist-foreground-settlement"),
            Effect.catchCause((cause) => {
              const error = Cause.squash(cause)
              return Effect.logWarning("completed foreground Task result could not be persisted", {
                childSessionID: record.sessionID,
                parentSessionID: record.parentSessionID,
                errorType: error instanceof Error ? error.name : typeof error,
              })
            }),
          )
        }
        yield* phase("completed foreground reconciliation", started, {
          children: children.length,
          alreadySettled,
          resultsLoaded,
        })

        started = diagnostics ? performance.now() : 0
        yield* phase("runtime scheduling", started)
        yield* runtime.recover((record) =>
          store
            .provide(
              { directory: record.directory },
              Effect.gen(function* () {
                if (record.state === "completed") {
                  const result = yield* childResult(record)
                  if (result && record.parentMode === "background") yield* notifyBackground(record, result)
                  return
                }
                const prepare = childPrompts.get(record.sessionID)
                const input = prepare
                  ? yield* prepare.pipe(RecoveryTrace.phase("reconstructed-child-input", { kind: "preparation" }))
                  : undefined
                const result = yield* prompt.recover(SessionID.make(record.sessionID), record.fence, input)
                if (record.parentMode === "foreground")
                  yield* settleForeground({ database, sessions, record, result }).pipe(
                    RecoveryTrace.phase("foreground-settlement"),
                  )
              }),
            )
            .pipe(RecoveryTrace.phase("project-routing", { kind: "preparation" })),
        )
        yield* phase("runtime scheduling", started, {})
        const recoverGoal = prompt.recoverGoal
        if (recoverGoal && runtime.identity.instance !== "unavailable") {
          for (const row of yield* goals.pending(runtime.identity.lineage, runtime.identity.instance)) {
            if (protectedIDs.has(row.id)) continue
            const id = SessionID.make(row.id)
            yield* Effect.gen(function* () {
              const goal = yield* goals.read(id)
              if (!goal || goal.epoch !== row.epoch || goal.status !== "active") return
              const owner = goal.process ? RuntimeLifecycle.processLiveness(goal.process) : "unknown"
              if (owner === "live") return
              if (owner === "unknown") return yield* goals.pause(id, "Cannot verify previous goal owner", row.epoch)
              yield* runtime.waitForIdle(id)
              const pending = goal.history.at(-1)
              if (pending?.verdict === "pending") yield* runtime.waitForIdle(pending.sessionID)
              yield* store.provide({ directory: row.directory }, recoverGoal(id, row.epoch))
            }).pipe(
              Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.void : goals.pause(id, "Recovery failed", row.epoch)),
              Effect.forkIn(scope),
            )
          }
        }

        function childResult(record: { sessionID: string }) {
          return Effect.gen(function* () {
            const messages = yield* sessions
              .messages({ sessionID: SessionID.make(record.sessionID) })
              .pipe(Effect.orDie)
            const assistant = messages.findLast((message) => message.info.role === "assistant")
            return assistant
          })
        }

        function reconstructChildren(parentSessionID: string) {
          return Effect.gen(function* () {
            if (yield* SessionHandoffRecovery.held(database, parentSessionID)) return 0
            const parentID = SessionID.make(parentSessionID)
            const messages = yield* sessions.messages({ sessionID: parentID }).pipe(Effect.orDie)
            if (diagnostics) {
              histories++
              messagesRead += messages.length
              for (const message of messages) partsRead += message.parts.length
            }
            let count = 0
            // Yield between parents, not between reading a transcript and acting on its Task links.
            for (const message of messages) {
              if (message.info.role !== "assistant") continue
              for (const part of message.parts) {
                if (part.type !== "tool" || part.tool !== "task") continue
                if (part.state.status !== "running" && part.state.status !== "completed") continue
                const metadata = part.state.metadata
                if (!metadata || typeof metadata !== "object") continue
                if (part.state.status === "completed" && metadata.background !== true) continue
                const childSessionID = metadata.sessionId
                const childMessageID = metadata.messageID
                const model = metadata.model
                const taskInput = part.state.input
                if (
                  typeof childSessionID !== "string" ||
                  metadata.parentSessionId !== parentSessionID ||
                  typeof childMessageID !== "string" ||
                  !childMessageID.startsWith("msg") ||
                  !taskInput ||
                  typeof taskInput.prompt !== "string" ||
                  !model ||
                  typeof model !== "object" ||
                  typeof model.modelID !== "string" ||
                  model.modelID.length === 0 ||
                  typeof model.providerID !== "string" ||
                  model.providerID.length === 0
                )
                  continue
                if (yield* SessionHandoffRecovery.held(database, childSessionID)) continue
                const childID = SessionID.make(childSessionID)
                const child = yield* sessions.get(childID).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
                if (!child || child.parentID !== parentSessionID) continue
                const parent = yield* sessions.get(parentID).pipe(Effect.orDie)
                if (child.directory !== parent.directory || child.workspaceID !== parent.workspaceID) continue
                const agent = child.agent ?? taskInput.subagent_type
                if (typeof agent !== "string" || agent.length === 0) continue
                const existing = yield* database.db.get<{
                  parent_session_id: string | null
                  parent_message_id: string | null
                  parent_call_id: string | null
                  parent_mode: "foreground" | "background" | null
                  owner_instance: string
                  state: string
                }>(sql`
                  SELECT parent_session_id, parent_message_id, parent_call_id, parent_mode, owner_instance, state
                  FROM runtime_execution WHERE session_id = ${childSessionID}
                `)
                if (
                  existing &&
                  (existing.parent_session_id !== parentSessionID ||
                    existing.parent_message_id !== message.info.id ||
                    existing.parent_call_id !== part.callID ||
                    !["active", "waiting_child", "parked", "retry_wait"].includes(existing.state))
                )
                  continue
                if (
                  existing &&
                  ["active", "waiting_child"].includes(existing.state) &&
                  (yield* runtime.verifyOwner(childSessionID)) !== "dead"
                )
                  continue
                if (
                  existing &&
                  metadata.background === true &&
                  existing.parent_mode !== "background" &&
                  existing.owner_instance !== runtime.identity.instance &&
                  (yield* runtime.verifyOwner(childSessionID)) !== "dead"
                )
                  continue
                if (existing && metadata.background === true && existing.parent_mode !== "background")
                  yield* runtime.setParentMode(childSessionID, "background")
                const recovered = existing
                  ? true
                  : yield* runtime.reconstructChild({
                      sessionID: childSessionID,
                      directory: child.directory,
                      parentSessionID,
                      parentMessageID: message.info.id,
                      parentCallID: part.callID,
                      parentMode: metadata.background === true ? "background" : "foreground",
                    })
                if (recovered) {
                  yield* RecoveryTrace.event("child-input-reconstructed", {
                    sessionID: childSessionID,
                    parentSessionID,
                    executionReconstructed: !existing,
                  })
                  const template = taskInput.prompt
                  const variant =
                    metadata.inheritVariant === true
                      ? message.info.variant
                      : typeof metadata.variant === "string"
                        ? metadata.variant
                        : undefined
                  const resolve: Effect.Effect<SessionPrompt.PromptInput["parts"]> =
                    process.env.OPENCODE_MANAGED_PROFILE === "1"
                      ? Effect.succeed([{ type: "text", text: template }])
                      : prompt.resolvePromptParts(template)
                  // Resolve file/agent references only inside the claimed child's project.
                  childPrompts.set(
                    childSessionID,
                    resolve.pipe(
                      Effect.map((parts) => ({
                        sessionID: childID,
                        messageID: MessageID.make(childMessageID),
                        agent,
                        model: { modelID: model.modelID, providerID: model.providerID },
                        variant,
                        idempotent: true,
                        noReply: true,
                        parts: parts.map((item, index) => ({
                          ...item,
                          id: PartID.ascending(`prt_task_recovery_${childMessageID}_${index}`),
                        })),
                      })),
                    ),
                  )
                  count++
                }
              }
            }
            return count
          })
        }

        function notifyBackground(
          record: {
            sessionID: string
            parentSessionID?: string
            parentMessageID?: string
            parentCallID?: string
          },
          result: SessionV1.WithParts,
        ) {
          return Effect.gen(function* () {
            if (
              !record.parentSessionID ||
              !record.parentMessageID ||
              !record.parentCallID ||
              result.info.role !== "assistant"
            )
              return
            const taskLink = {
              parentSessionID: record.parentSessionID,
              parentMessageID: record.parentMessageID,
              parentCallID: record.parentCallID,
              childSessionID: record.sessionID,
              childUserMessageID: result.info.parentID,
              childResultMessageID: result.info.id,
            }
            const outcome = taskOutcome(record.sessionID, result)
            const parentSessionID = SessionID.make(record.parentSessionID)
            for (let attempt = 0; attempt < 3; attempt++) {
              if (attempt > 0) yield* Effect.sleep(attempt === 1 ? "1 second" : "5 seconds")
              const claimed = yield* runtime.claimParentNotification(record.sessionID, record.parentCallID)
              if (!claimed) {
                yield* Effect.logInfo("background Task notification was already delivered or remains owned", {
                  childSessionID: record.sessionID,
                  parentSessionID: record.parentSessionID,
                })
                return
              }
              const delivered = yield* Effect.exit(
                Effect.gen(function* () {
                  const notificationLink = yield* SessionHandoffNotification.link(database, taskLink)
                  const messages = yield* sessions.messages({ sessionID: parentSessionID }).pipe(Effect.orDie)
                  const parentMessage = messages.find((item) => item.info.id === record.parentMessageID)
                  const variant = parentMessage?.info.role === "assistant" ? parentMessage.info.variant : undefined
                  const taskPart = parentMessage?.parts.find(
                    (item) => item.type === "tool" && item.tool === "task" && item.callID === record.parentCallID,
                  )
                  const description =
                    taskPart?.type === "tool" && "title" in taskPart.state ? taskPart.state.title : undefined
                  const parent = yield* sessions.get(parentSessionID).pipe(Effect.orDie)
                  yield* prompt
                    .prompt(
                      {
                        sessionID: parentSessionID,
                        messageID: MessageID.ascending(`msg_task_notification_${record.sessionID}`),
                        agent: parent.agent,
                        variant,
                        idempotent: true,
                        parts: [
                          {
                            id: PartID.ascending(`prt_task_notification_${record.sessionID}`),
                            type: "text",
                            synthetic: true,
                            text: renderOutput({
                              sessionID: SessionID.make(record.sessionID),
                              state: outcome.state,
                              summary: `${outcome.state === "completed" ? "Background task completed" : "Background task failed"}${description ? `: ${description}` : ""}`,
                              text: outcome.text,
                            }),
                          },
                        ],
                      },
                      { notification: true, notificationLink },
                    )
                    .pipe(
                      Effect.tap(() => runtime.acknowledgeParentNotification(record.sessionID, record.parentCallID)),
                    )
                }),
              )
              if (Exit.isSuccess(delivered)) return
              yield* runtime.releaseParentNotificationClaim(record.sessionID, record.parentCallID)
              const error = Cause.squash(delivered.cause)
              yield* Effect.logWarning("background Task recovery notification retry scheduled", {
                childSessionID: record.sessionID,
                parentSessionID: record.parentSessionID,
                parentCallID: record.parentCallID,
                attempt: attempt + 1,
                errorType: error instanceof Error ? error.name : typeof error,
              })
            }
          })
        }
        yield* Effect.logInfo("runtime recovery scheduling complete", {
          lineage: runtime.identity.lineage,
          instance: runtime.identity.instance,
          note: "Eligible executions are claimed atomically and recovered asynchronously.",
        })
        yield* RecoveryTrace.event("startup-scheduling-complete")
      }).pipe(runtime.traceStartup),
    })
  }),
)

export * as ServerRecovery from "./recovery"
