export * as SessionChild from "./child.js"

import { ManagedTask } from "./managed-task.js"

import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import type { Job } from "../job.js"
import { JobTable } from "../job/sql.js"
import type { SessionStore } from "./store.js"
import {
  SessionChildTable,
  SessionDeletedChildReportTable,
  SessionExecutionTable,
  SessionExecutionToolTable,
} from "./execution/sql.js"
import { SessionExecutionStore } from "./execution/store.js"
import { SessionHandoff } from "./handoff.js"
import { HandoffMember } from "./handoff.sql.js"
import { SessionInbox } from "./inbox.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "./sql.js"
import { SessionMessage } from "./message.js"
import { SessionEvent } from "./event.js"
import type { SessionSchema } from "./schema.js"
import { SubagentCompletion } from "./subagent-completion.js"
import { SessionRetirement } from "./retirement.js"

export type Link = typeof SessionChildTable.$inferSelect
export type DeletedReport = typeof SessionDeletedChildReportTable.$inferSelect
export type Input = Omit<
  typeof SessionChildTable.$inferInsert,
  | "notification_id"
  | "notification_state"
  | "notification_owner"
  | "notification_process"
  | "parent_execution_id"
  | "parent_attempt_id"
  | "original_input"
  | "current"
  | "child_directory"
  | "child_workspace_id"
  | "parent_project_id"
  | "child_project_id"
>

export const make = Effect.fn("SessionChild.make")(function* (
  db: Database.Interface["db"],
  store: SessionStore.Interface,
  bus: Bus.Interface,
) {
  const identity = yield* SessionExecutionStore.make(db)
  const owner = randomUUID()
  const read = (promptID: SessionMessage.ID) =>
    db.select().from(SessionChildTable).where(eq(SessionChildTable.prompt_id, promptID)).get().pipe(Effect.orDie)
  const links = (parentID: SessionSchema.ID) =>
    db.select().from(SessionChildTable).where(eq(SessionChildTable.parent_id, parentID)).all().pipe(Effect.orDie)
  const matches = (link: Link, recovery: Extract<Job.Recovery, { kind: "subagent" }>) =>
    link.prompt_id === recovery.promptID &&
    link.child_id === recovery.childSessionID &&
    link.parent_id === recovery.parentSessionID &&
    link.parent_message_id === recovery.parentMessageID &&
    link.parent_call_id === recovery.parentCallID
  const latestPrompt = (childID: SessionSchema.ID) =>
    db
      .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(and(eq(SessionMessageTable.session_id, childID), eq(SessionMessageTable.type, "user")))
      .orderBy(desc(SessionMessageTable.seq))
      .get()
      .pipe(Effect.orDie)
  const validate = Effect.fn("SessionChild.validate")(function* (link: Link, stopping = false) {
    const saved = yield* read(link.prompt_id)
    if (!saved || saved.cancelled || !saved.current) return false
    const parent = yield* store.get(link.parent_id)
    const child = yield* store.get(link.child_id)
    if (!parent || !child || child.parentID !== parent.id) return false
    if (
      parent.projectID !== (link.parent_project_id ?? parent.projectID) ||
      child.projectID !== (link.child_project_id ?? parent.projectID)
    )
      return false
    if (
      parent.location.directory !== link.directory ||
      (parent.location.workspaceID ?? null) !== link.workspace_id ||
      child.location.directory !== (link.child_directory ?? link.directory) ||
      (child.location.workspaceID ?? null) !==
        (link.child_directory === null ? link.workspace_id : link.child_workspace_id)
    )
      return false
    if (
      child.agent !== link.agent ||
      child.model?.id !== link.model.id ||
      child.model.providerID !== link.model.providerID ||
      (child.model.variant ?? "default") !== (link.model.variant ?? "default")
    )
      return false
    const execution = yield* db
      .select()
      .from(SessionExecutionTable)
      .where(eq(SessionExecutionTable.session_id, parent.id))
      .get()
      .pipe(Effect.orDie)
    if (
      execution &&
      ((!stopping && !execution.desired_active && execution.state !== "completed") ||
        execution.state === "recovery_needed")
    )
      return false
    if (!stopping) {
      const blocked = yield* db
        .get(
          sql`WITH RECURSIVE ancestors(id) AS (
        SELECT parent_id FROM session_v2 WHERE id = ${parent.id}
        UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id
      ) SELECT 1 FROM session_execution e WHERE e.session_id IN (SELECT id FROM ancestors)
        AND (e.state = 'cancelled' OR (e.desired_active = 0 AND e.state IN ('active','retry_wait')))
        LIMIT 1`,
        )
        .pipe(Effect.orDie)
      if (blocked) return false
    }
    // Stop traverses current-prompt edges after the ancestor's intent has been cancelled.
    if (stopping) {
      const latest = yield* latestPrompt(child.id)
      if (latest?.id !== link.prompt_id) {
        const pending = yield* SessionInbox.find(db, link.prompt_id)
        if (
          !pending ||
          pending.sessionID !== child.id ||
          pending.type !== "user" ||
          !link.prepared ||
          !isDeepStrictEqual(pending.payload, link.prepared)
        )
          return false
        const current = yield* db
          .select()
          .from(SessionInboxTable)
          .where(and(eq(SessionInboxTable.id, link.prompt_id), eq(SessionInboxTable.session_id, child.id)))
          .get()
          .pipe(Effect.orDie)
        if (!current || (latest && current.enqueued_seq <= latest.seq)) return false
        const conflicting = yield* db
          .select({ id: SessionInboxTable.id })
          .from(SessionInboxTable)
          .where(
            and(
              eq(SessionInboxTable.session_id, child.id),
              eq(SessionInboxTable.type, "user"),
              ne(SessionInboxTable.id, link.prompt_id),
            ),
          )
          .get()
          .pipe(Effect.orDie)
        if (conflicting) return false
      }
    }
    if (link.mode === "foreground" && link.parent_execution_id && execution?.id !== link.parent_execution_id)
      return false
    const message = yield* store.message(link.parent_message_id)
    if (message?.sessionID !== parent.id) return false
    if (link.source === "queue") {
      // F006 queued prompt subtasks bind to the delivered user message; commands bind to their marker.
      return (
        message.message.type === "synthetic" ||
        (message.message.type === "user" && link.parent_call_id.startsWith(`queue:${link.parent_message_id}:`))
      )
    }
    if (message.message.type !== "assistant") return false
    const call = message.message.content.findLast(
      (part) => part.type === "tool" && part.id === link.parent_call_id && part.name === "subagent",
    )
    if (call?.type !== "tool" || call.state.status === "streaming") return false
    if (!link.original_input || JSON.stringify(call.state.input) !== JSON.stringify(link.original_input)) return false
    const metadata = call.state.metadata ?? {}
    const pending = yield* db
      .select()
      .from(SessionExecutionToolTable)
      .where(
        and(
          eq(SessionExecutionToolTable.session_id, link.parent_id),
          eq(SessionExecutionToolTable.assistant_id, link.parent_message_id),
          eq(SessionExecutionToolTable.call_id, link.parent_call_id),
        ),
      )
      .get()
      .pipe(Effect.orDie)
    if (pending && link.parent_attempt_id !== null && pending.attempt_id !== link.parent_attempt_id) return false
    if (pending?.metadata.messageID !== undefined && pending.metadata.messageID !== link.prompt_id) return false
    return (
      (metadata.sessionID === undefined || metadata.sessionID === link.child_id) &&
      (metadata.messageID === undefined || metadata.messageID === link.prompt_id)
    )
  })
  const result = Effect.fn("SessionChild.result")(function* (link: Link) {
    const execution = yield* db
      .select()
      .from(SessionExecutionTable)
      .where(eq(SessionExecutionTable.session_id, link.child_id))
      .get()
      .pipe(Effect.orDie)
    if (execution?.desired_active || execution?.state === "active" || execution?.state === "retry_wait")
      return undefined
    const prompt = yield* db
      .select()
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.id, link.prompt_id),
          eq(SessionMessageTable.session_id, link.child_id),
          eq(SessionMessageTable.type, "user"),
        ),
      )
      .get()
      .pipe(Effect.orDie)
    if (!prompt) return undefined
    const latest = yield* latestPrompt(link.child_id)
    // A reused child's older answer, or an answer after a different user prompt, is not this call's result.
    if (latest?.id !== link.prompt_id) return undefined
    const row = yield* db
      .select({ id: SessionMessageTable.id })
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, link.child_id),
          eq(SessionMessageTable.type, "assistant"),
          gt(SessionMessageTable.seq, prompt.seq),
        ),
      )
      .orderBy(desc(SessionMessageTable.seq))
      .get()
      .pipe(Effect.orDie)
    const message = row ? (yield* store.message(row.id))?.message : undefined
    if (message?.type !== "assistant" || !message.time.completed) return undefined
    if (message.error) return { status: "error" as const, error: message.error.message }
    if (message.finish !== "stop")
      return { status: "error" as const, error: "Current child response did not finish successfully" }
    return { status: "completed" as const, output: SubagentCompletion.text(message) }
  })
  const sameNotice = (current: Link, link: Link) =>
    current.mode === "background" &&
    current.notification_id === link.notification_id &&
    current.parent_id === link.parent_id &&
    current.parent_message_id === link.parent_message_id &&
    current.parent_call_id === link.parent_call_id &&
    current.child_id === link.child_id
  const eligible = Effect.fnUntraced(function* (link: Link) {
    if (!(yield* notificationAncestry(link.parent_id))) return false
    if (!(yield* validate(link, true))) return false
    const parent = yield* db
      .select()
      .from(SessionExecutionTable)
      .where(eq(SessionExecutionTable.session_id, link.parent_id))
      .get()
      .pipe(Effect.orDie)
    if (parent) return parent.state === "completed"
    // A deliberate command can launch from a never-run idle parent, but a legacy claim cannot prove idleness.
    if (link.source !== "queue") return false
    const session = yield* db
      .select()
      .from(SessionTable)
      .where(eq(SessionTable.id, link.parent_id))
      .get()
      .pipe(Effect.orDie)
    return session?.time_suspended === null
  })
  const notificationAncestry = Effect.fnUntraced(function* (parentID: SessionSchema.ID) {
    const blocked = yield* db
      .get(
        sql`WITH RECURSIVE ancestry(id) AS (
        SELECT ${parentID}
        UNION SELECT s.parent_id FROM session_v2 s JOIN ancestry a ON s.id = a.id WHERE s.parent_id IS NOT NULL
      ) SELECT 1 FROM ancestry a
        LEFT JOIN session_v2 s ON s.id = a.id
        LEFT JOIN session_execution e ON e.session_id = a.id
        WHERE s.id IS NULL OR s.time_archived IS NOT NULL OR s.revert IS NOT NULL
          OR e.state IN ('cancelled', 'recovery_needed')
          OR (e.desired_active = 0 AND e.state IN ('active', 'retry_wait'))
        LIMIT 1`,
      )
      .pipe(Effect.orDie)
    return !blocked
  })
  const deletedReport = (parentID: SessionSchema.ID, id: SessionMessage.ID) =>
    db
      .select()
      .from(SessionDeletedChildReportTable)
      .where(and(eq(SessionDeletedChildReportTable.id, id), eq(SessionDeletedChildReportTable.parent_id, parentID)))
      .get()
      .pipe(Effect.orDie)
  const deletedReportParent = Effect.fnUntraced(function* (report: DeletedReport, idle: boolean) {
    const parent = yield* store.get(report.parent_id)
    if (
      !parent ||
      parent.projectID !== report.project_id ||
      parent.location.directory !== report.directory ||
      (parent.location.workspaceID ?? null) !== report.workspace_id ||
      !(yield* notificationAncestry(parent.id)) ||
      (yield* SessionRetirement.blockingRoot(db, parent.id)) ||
      (yield* ManagedTask.read(db, parent.id))
    )
      return false
    const execution = yield* identity.read(parent.id)
    if (execution)
      return (
        execution.lineage === identity.lineage &&
        execution.directory === report.directory &&
        execution.workspace_id === report.workspace_id &&
        (execution.state === "completed" ||
          (!idle && execution.desired_active && (execution.state === "active" || execution.state === "retry_wait")))
      )
    const row = yield* db.select().from(SessionTable).where(eq(SessionTable.id, parent.id)).get().pipe(Effect.orDie)
    return report.source === "queue" && row?.time_suspended === null
  })
  const settle = Effect.fn("SessionChild.settle")(function* (link: Link, guard: Effect.Effect<void> = Effect.void) {
    yield* guard
    const snapshot = yield* db
      .transaction(
        () =>
          Effect.gen(function* () {
            yield* guard
            if (!(yield* validate(link))) return { done: false }
            const outcome = yield* result(link)
            if (!outcome) return { done: false }
            if (link.source !== "tool") return { done: true }
            const message = (yield* store.message(link.parent_message_id))?.message
            if (message?.type !== "assistant") return { done: false }
            const call = message.content.findLast((part) => part.type === "tool" && part.id === link.parent_call_id)
            if (call?.type !== "tool" || call.state.status === "streaming") return { done: false }
            if (call.state.status === "completed" || call.state.status === "error") return { done: true }
            const metadata = {
              ...call.state.metadata,
              sessionID: link.child_id,
              messageID: link.prompt_id,
              parentMessageID: link.parent_message_id,
              parentCallID: link.parent_call_id,
              ...((yield* ManagedTask.read(db, link.child_id)) ? { attemptID: link.parent_attempt_id } : {}),
            }
            const pending = yield* db
              .select()
              .from(SessionExecutionToolTable)
              .where(
                and(
                  eq(SessionExecutionToolTable.session_id, link.parent_id),
                  eq(SessionExecutionToolTable.assistant_id, link.parent_message_id),
                  eq(SessionExecutionToolTable.call_id, link.parent_call_id),
                ),
              )
              .get()
            const retained = { ...pending?.metadata, ...metadata }
            return { seq: yield* Bus.latestSequence(db, link.parent_id), outcome, pending, retained }
          }),
        { behavior: "immediate" },
      )
      .pipe(Effect.orDie)
    if ("done" in snapshot) return snapshot.done === true
    const changed = new Error("Child settlement changed before publication")
    // Bus owns aggregate -> SQL ordering. Fence the pre-read inside its transaction;
    // a failed commit rolls back both the projected result and pending-evidence deletion.
    const commit = (seq: number) =>
      Effect.gen(function* () {
        yield* guard
        if (
          seq !== snapshot.seq + 1 ||
          !(yield* validate(link)) ||
          !isDeepStrictEqual(yield* result(link), snapshot.outcome)
        )
          return yield* Effect.die(changed)
        const pending = yield* db
          .select()
          .from(SessionExecutionToolTable)
          .where(
            and(
              eq(SessionExecutionToolTable.session_id, link.parent_id),
              eq(SessionExecutionToolTable.assistant_id, link.parent_message_id),
              eq(SessionExecutionToolTable.call_id, link.parent_call_id),
            ),
          )
          .get()
          .pipe(Effect.orDie)
        if (!isDeepStrictEqual(pending, snapshot.pending)) return yield* Effect.die(changed)
        yield* db
          .delete(SessionExecutionToolTable)
          .where(
            and(
              eq(SessionExecutionToolTable.session_id, link.parent_id),
              eq(SessionExecutionToolTable.assistant_id, link.parent_message_id),
              eq(SessionExecutionToolTable.call_id, link.parent_call_id),
            ),
          )
          .pipe(Effect.orDie)
      })
    const data = {
      sessionID: link.parent_id,
      assistantMessageID: link.parent_message_id,
      id: link.parent_call_id,
      metadata: snapshot.retained,
      executed: false,
    }
    return yield* (
      snapshot.outcome.status === "completed"
        ? bus
            .publish(
              SessionEvent.Tool.Success,
              { ...data, content: [{ type: "text", text: snapshot.outcome.output }] },
              { commit },
            )
            .pipe(Effect.asVoid)
        : bus
            .publish(
              SessionEvent.Tool.Failed,
              { ...data, error: { type: "tool.child", message: snapshot.outcome.error } },
              { commit },
            )
            .pipe(Effect.asVoid)
    ).pipe(
      Effect.as(true),
      Effect.catchDefect((error) => (error === changed ? Effect.succeed(false) : Effect.die(error))),
    )
  })
  return {
    read,
    links,
    matches,
    isCurrentPrompt: (link: Link) => validate(link, true),
    superseded: Effect.fn("SessionChild.superseded")(function* (link: Link) {
      const latest = yield* latestPrompt(link.child_id)
      if (!latest || latest.id === link.prompt_id) return false
      const original = yield* db
        .select({ seq: SessionMessageTable.seq })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.id, link.prompt_id), eq(SessionMessageTable.session_id, link.child_id)))
        .get()
        .pipe(Effect.orDie)
      if (!original || original.seq >= latest.seq) return false
      const successor = yield* read(latest.id)
      return (
        successor?.child_id === link.child_id && successor.parent_id === link.parent_id && (yield* validate(successor))
      )
    }),
    validate,
    result,
    settle,
    notificationAncestry,
    retainDeleted: Effect.fn("SessionChild.retainDeleted")(function* (
      parentID: SessionSchema.ID,
      childID: SessionSchema.ID,
      interrupted: boolean,
      pendingPrompt?: SessionMessage.ID,
    ) {
      return yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              const candidates = yield* db
                .select({ link: SessionChildTable, job: JobTable })
                .from(SessionChildTable)
                .leftJoin(JobTable, eq(JobTable.notification_id, SessionChildTable.notification_id))
                .where(
                  and(
                    eq(SessionChildTable.parent_id, parentID),
                    eq(SessionChildTable.child_id, childID),
                    eq(SessionChildTable.current, true),
                    eq(SessionChildTable.mode, "background"),
                  ),
                )
                .all()
              const parent = yield* store.get(parentID)
              if (!parent) return { reports: [], linked: false }
              const childExecution = yield* identity.read(childID)
              const pending = interrupted && pendingPrompt ? yield* SessionInbox.find(db, pendingPrompt) : undefined
              const stoppedPrompt = interrupted
                ? pending?.sessionID === childID && pending.type === "user"
                  ? pending.id
                  : (yield* latestPrompt(childID))?.id
                : undefined
              const retained: DeletedReport[] = []
              for (const { link, job } of candidates) {
                const existing = yield* db
                  .select()
                  .from(SessionDeletedChildReportTable)
                  .where(
                    and(
                      eq(SessionDeletedChildReportTable.id, link.notification_id),
                      eq(SessionDeletedChildReportTable.parent_id, parentID),
                    ),
                  )
                  .get()
                if (existing) {
                  retained.push(existing)
                  continue
                }
                if (!(yield* validate(link, true))) continue
                const payload = yield* Effect.gen(function* () {
                  if (link.notification_state === "delivered") {
                    // Admission already won. Keep its exact payload if it still needs a wake.
                    const pending = yield* SessionInbox.find(db, link.notification_id)
                    if (pending?.sessionID === parentID && pending.type === "synthetic") return pending.payload
                    return
                  }
                  if (
                    job?.kind !== "subagent" ||
                    job.session_id !== parentID ||
                    job.child_session_id !== childID ||
                    job.recovery.kind !== "subagent" ||
                    !matches(link, job.recovery)
                  )
                    return
                  if (childExecution && childExecution.lineage !== identity.lineage) return
                  const verified =
                    childExecution?.state === "completed" || childExecution?.state === "failed"
                      ? yield* result(link)
                      : undefined
                  const outcome =
                    verified ??
                    (stoppedPrompt === link.prompt_id || job.status === "cancelled"
                      ? { status: "cancelled" as const, error: "Subagent cancelled" }
                      : undefined)
                  if (outcome) return SubagentCompletion.linkedPayload(link, outcome)
                })
                if (!payload) continue
                const report = {
                  id: link.notification_id,
                  parent_id: parentID,
                  directory: link.directory,
                  workspace_id: link.workspace_id,
                  project_id: link.parent_project_id ?? parent.projectID,
                  source: link.source,
                  payload,
                }
                if (!(yield* deletedReportParent(report, false))) continue
                yield* db.insert(SessionDeletedChildReportTable).values(report).onConflictDoNothing()
                // Atomically retire the old path. A claimant still holding its claim cannot
                // commit against the retired link, and recovery cannot redispatch the child.
                yield* db
                  .update(SessionChildTable)
                  .set({ cancelled: true })
                  .where(eq(SessionChildTable.prompt_id, link.prompt_id))
                retained.push(report)
              }
              return { reports: retained, linked: candidates.some(({ link }) => link.prompt_id === stoppedPrompt) }
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    }),
    deletedReports: () => db.select().from(SessionDeletedChildReportTable).all().pipe(Effect.orDie),
    retainedNotificationAllowed: Effect.fnUntraced(function* (parentID: SessionSchema.ID, id: SessionMessage.ID) {
      const report = yield* deletedReport(parentID, id)
      return !report || (yield* deletedReportParent(report, true))
    }),
    deletedReportEligible: Effect.fnUntraced(function* (report: DeletedReport, idle = true) {
      const current = yield* deletedReport(report.parent_id, report.id)
      return !!current && (yield* deletedReportParent(current, idle))
    }),
    deletedReportDelivered: Effect.fnUntraced(function* (report: DeletedReport) {
      const message = yield* store.message(report.id)
      return message?.sessionID === report.parent_id && message.message.type === "synthetic"
    }),
    finishDeletedReport: (report: DeletedReport) =>
      db
        .delete(SessionDeletedChildReportTable)
        .where(eq(SessionDeletedChildReportTable.id, report.id))
        .pipe(Effect.orDie, Effect.asVoid),
    cancel: (parentID: SessionSchema.ID, promptID?: SessionMessage.ID) =>
      db
        .update(SessionChildTable)
        .set({ cancelled: true })
        .where(
          and(
            eq(SessionChildTable.parent_id, parentID),
            promptID === undefined ? undefined : eq(SessionChildTable.prompt_id, promptID),
          ),
        )
        .pipe(Effect.orDie, Effect.asVoid),
    waiting: Effect.fn("SessionChild.waiting")(function* (parentID: SessionSchema.ID) {
      return yield* Effect.filter(yield* links(parentID), (link) =>
        Effect.gen(function* () {
          if (link.mode !== "foreground" || link.source !== "tool" || !link.current || link.cancelled) return false
          const message = (yield* store.message(link.parent_message_id))?.message
          return (
            message?.type === "assistant" &&
            message.content.some(
              (part) =>
                part.type === "tool" &&
                part.id === link.parent_call_id &&
                (part.state.status === "running" || part.state.status === "streaming"),
            )
          )
        }),
      )
    }),
    register: Effect.fn("SessionChild.register")(function* (input: Input) {
      return yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              const existing = yield* read(input.prompt_id)
              if (existing)
                return existing.child_id === input.child_id &&
                  existing.parent_id === input.parent_id &&
                  existing.parent_message_id === input.parent_message_id &&
                  existing.parent_call_id === input.parent_call_id &&
                  existing.current &&
                  !existing.cancelled
                  ? existing
                  : undefined
              const child = yield* store.get(input.child_id)
              const parent = yield* store.get(input.parent_id)
              if (!child || !parent) return undefined
              const message = (yield* store.message(input.parent_message_id))?.message
              const call =
                message?.type === "assistant"
                  ? message.content.findLast((part) => part.type === "tool" && part.id === input.parent_call_id)
                  : undefined
              const original = call?.type === "tool" && call.state.status !== "streaming" ? call.state.input : null
              const execution = yield* db
                .select()
                .from(SessionExecutionTable)
                .where(eq(SessionExecutionTable.session_id, input.parent_id))
                .get()
                .pipe(Effect.orDie)
              const reservation = yield* SessionHandoff.reserveChild(db, input, execution)
              if (reservation === false) return undefined
              const pending = yield* db
                .select()
                .from(SessionExecutionToolTable)
                .where(
                  and(
                    eq(SessionExecutionToolTable.session_id, input.parent_id),
                    eq(SessionExecutionToolTable.assistant_id, input.parent_message_id),
                    eq(SessionExecutionToolTable.call_id, input.parent_call_id),
                  ),
                )
                .get()
              yield* db
                .update(SessionChildTable)
                .set({ current: false })
                .where(
                  and(
                    eq(SessionChildTable.parent_id, input.parent_id),
                    eq(SessionChildTable.parent_message_id, input.parent_message_id),
                    eq(SessionChildTable.parent_call_id, input.parent_call_id),
                  ),
                )
              yield* db
                .insert(SessionChildTable)
                .values({
                  ...input,
                  child_directory: child.location.directory,
                  child_workspace_id: child.location.workspaceID,
                  parent_project_id: parent.projectID,
                  child_project_id: child.projectID,
                  original_input: original,
                  parent_execution_id: execution?.id,
                  parent_attempt_id: pending?.attempt_id,
                  notification_id: SessionMessage.ID.make(`msg_child_notice_${input.prompt_id}`),
                })
                .onConflictDoNothing()
                .pipe(Effect.orDie)
              const saved = yield* read(input.prompt_id)
              if (typeof reservation === "string" && saved) yield* SessionHandoff.recordChild(db, reservation, saved)
              return saved
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    }),
    prepare: (promptID: SessionMessage.ID, prepared: SessionInbox.UserPayload) =>
      db
        .update(SessionChildTable)
        .set({ prepared })
        .where(eq(SessionChildTable.prompt_id, promptID))
        .pipe(Effect.orDie, Effect.asVoid),
    promote: (promptID: SessionMessage.ID) =>
      Effect.gen(function* () {
        const link = yield* read(promptID)
        if (link && (yield* ManagedTask.read(db, link.child_id)))
          return yield* Effect.die(new Error("Managed Task cannot be promoted to background execution"))
        yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                yield* db
                  .update(SessionChildTable)
                  .set({ mode: "background" })
                  .where(eq(SessionChildTable.prompt_id, promptID))
                yield* db.update(HandoffMember).set({ mode: "background" }).where(eq(HandoffMember.prompt_id, promptID))
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.orDie)
      }),
    pending: () =>
      db
        .select()
        .from(SessionChildTable)
        .where(
          and(
            eq(SessionChildTable.mode, "background"),
            eq(SessionChildTable.current, true),
            eq(SessionChildTable.cancelled, false),
            or(
              ne(SessionChildTable.notification_state, "delivered"),
              inArray(
                SessionChildTable.notification_id,
                db.select({ id: SessionInboxTable.id }).from(SessionInboxTable),
              ),
            ),
          ),
        )
        .all()
        .pipe(Effect.orDie),
    deliver: <A, E, R>(
      link: Link,
      admission: (commit: () => Effect.Effect<void>) => Effect.Effect<A, E, R>,
      guard: Effect.Effect<boolean> = Effect.succeed(true),
    ) =>
      Effect.gen(function* () {
        const changed = new Error("Child notification claim changed before admission")
        let committed = false
        const valid = Effect.gen(function* () {
          const current = yield* read(link.prompt_id)
          if (
            !current ||
            current.notification_owner !== owner ||
            current.notification_state !== "claimed" ||
            !sameNotice(current, link)
          )
            return false
          if (!(yield* eligible(current))) return false
          return yield* guard
        })
        if (!(yield* valid)) return false
        return yield* admission(() =>
          Effect.gen(function* () {
            if (!(yield* valid)) return yield* Effect.die(changed)
            yield* db
              .update(SessionChildTable)
              .set({ notification_state: "delivered", notification_owner: null, notification_process: null })
              .where(
                and(
                  eq(SessionChildTable.prompt_id, link.prompt_id),
                  eq(SessionChildTable.notification_owner, owner),
                  eq(SessionChildTable.notification_state, "claimed"),
                ),
              )
              .pipe(Effect.orDie)
            yield* db
              .run(
                sql`update session_handoff_member set classification=case when exists
              (select 1 from session_handoff_action a where a.queue_id=session_handoff_member.queue_id and a.finished=0)
              then 'in_action' else 'later_input' end where prompt_id=${link.prompt_id} and classification is null`,
              )
              .pipe(Effect.orDie)
            committed = true
          }),
        ).pipe(
          Effect.map(() => committed),
          Effect.catchDefect((error) => (error === changed ? Effect.succeed(false) : Effect.die(error))),
        )
      }),
    claim: Effect.fn("SessionChild.claimNotification")(function* (link: Link) {
      const current = yield* read(link.prompt_id)
      if (
        !current ||
        !sameNotice(current, link) ||
        current.notification_state === "delivered" ||
        !(yield* validate(current))
      )
        return false
      if (
        current.notification_state === "claimed" &&
        (yield* identity.liveness(current.notification_process)) !== "dead"
      )
        return false
      return yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              const saved = yield* read(link.prompt_id)
              if (!saved || !sameNotice(saved, link) || !(yield* eligible(saved))) return false
              const claimed = yield* db
                .update(SessionChildTable)
                .set({
                  notification_state: "claimed",
                  notification_owner: owner,
                  notification_process: identity.process,
                })
                .where(
                  and(
                    eq(SessionChildTable.prompt_id, link.prompt_id),
                    eq(SessionChildTable.parent_call_id, link.parent_call_id),
                    eq(SessionChildTable.notification_state, current.notification_state),
                    current.notification_owner === null
                      ? isNull(SessionChildTable.notification_owner)
                      : eq(SessionChildTable.notification_owner, current.notification_owner),
                  ),
                )
                .returning()
                .get()
                .pipe(Effect.orDie)
              return claimed !== undefined
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    }),
    release: (link: Link) =>
      db
        .update(SessionChildTable)
        .set({ notification_state: "pending", notification_owner: null, notification_process: null })
        .where(
          and(
            eq(SessionChildTable.prompt_id, link.prompt_id),
            eq(SessionChildTable.notification_owner, owner),
            eq(SessionChildTable.notification_state, "claimed"),
          ),
        )
        .pipe(Effect.orDie, Effect.asVoid),
  }
})

export type Store = Effect.Success<ReturnType<typeof make>>
