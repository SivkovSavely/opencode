export * as SessionHandoff from "./handoff.js"

import { randomUUID } from "node:crypto"
import { env } from "node:process"
import { hostname } from "node:os"
import { digest, invocation, graph, liveness } from "./handoff-recovery.js"
import { RecoveryRequest, type RecoveryReceipt } from "@opencode/schema/session-handoff"
import {
  PauseRequest,
  ResumeRequest,
  type CooperativePauseReceipt,
  type CooperativeResumeReceipt,
} from "@opencode/schema/session-handoff"
export type {
  PauseRequest,
  ResumeRequest,
  CooperativePauseReceipt,
  CooperativeResumeReceipt,
} from "@opencode/schema/session-handoff"
import { CooperativePause } from "./cooperative-pause.js"
import { CooperativePauseTable } from "./cooperative-pause.sql.js"
export type { RecoveryRequest, RecoveryReceipt } from "@opencode/schema/session-handoff"
import { and, eq, asc, sql } from "drizzle-orm"
import { Clock, Effect, Option, Schema } from "effect"
import { ControlRequest, EnrollRequest, type Identity, type Selection } from "@opencode/schema/session-handoff"
export type { ControlRequest, EnrollRequest, Identity, Selection } from "@opencode/schema/session-handoff"
import { Database } from "../database/database.js"
import { SessionExecutionStore } from "./execution/store.js"
import { SessionChildTable, SessionExecutionTable } from "./execution/sql.js"
import { HandoffAction, HandoffMember, HandoffRequest } from "./handoff.sql.js"
import type { SessionChild } from "./child.js"
import { SessionQueueProcess } from "./queue-process.js"
import { SessionQueueEntryTable, SessionQueueMessageTable, SessionQueueControlTable } from "./queue.sql.js"
import type { SessionSchema } from "./schema.js"
import { SessionInboxTable, SessionMessageTable, SessionPartTable, SessionTable } from "./sql.js"

const ID = Schema.String.check(Schema.isNonEmpty())
const Selector = Schema.Struct({ queueID: ID, userMessageID: ID })
export type Selector = typeof Selector.Type
export interface Boundary {
  sequence: number
  kind: "model_control"
  requestID: string
  priorSelection: Selection
  selection: Selection
  afterAssistantMessageID: string
  firstOrdinaryAssistantMessageID: string | null
  appliedAt: number
}
interface Base {
  sessionID: SessionSchema.ID
  directory: string
  requestID: string
  createdAt: number
}
export interface EnrollmentReceipt extends Base, Selector {
  kind: "enrollment"
  state: "enrolled"
  identity: Identity
}
export interface ControlReceipt extends Base, Omit<ControlRequest, "requestID"> {
  kind: "model_control"
  state: "pending" | "applied" | "expired" | "no_effect"
  reason: string | null
  boundary: Boundary | null
  dispatch: "none" | "prepared" | "started_or_unknown" | "completed"
  updatedAt: number
  recoveryFence: null
  interruptedResources: []
  children: []
}
export type Receipt =
  | EnrollmentReceipt
  | ControlReceipt
  | RecoveryReceipt
  | CooperativePauseReceipt
  | CooperativeResumeReceipt
export class Error extends Schema.TaggedError<Error>()("SessionHandoff.Error", {
  code: Schema.String,
  message: Schema.String,
}) {}
const refuse = (code: string) => new Error({ code, message: `Session handoff: ${code}` })
const same = (a: Selection, b: Selection) =>
  a.providerID === b.providerID && a.modelID === b.modelID && a.variant === b.variant
type DB = Database.Interface["db"]
type Action = typeof HandoffAction.$inferSelect
type SessionID = SessionSchema.ID
const strict = { onExcessProperty: "error" } as const

function transaction<A, E>(db: DB, effect: Effect.Effect<A, E>, write = true) {
  return db
    .transaction(() => effect, { behavior: write ? "immediate" : "deferred" })
    .pipe(Effect.catchTag("SqlError", Effect.die))
}
const session = Effect.fnUntraced(function* (db: DB, id: SessionID) {
  const row = yield* db.select().from(SessionTable).where(eq(SessionTable.id, id)).get().pipe(Effect.orDie)
  if (!row) return yield* refuse("not_found")
  return row
})
const actionFor = (db: DB, id: SessionID, user: string) =>
  db
    .select()
    .from(HandoffAction)
    .where(and(eq(HandoffAction.session_id, id), eq(HandoffAction.user_id, user)))
    .get()
    .pipe(Effect.orDie)
const stored = (db: DB, requestID: string) =>
  db.select().from(HandoffRequest).where(eq(HandoffRequest.request_id, requestID)).get().pipe(Effect.orDie)
const update = (db: DB, receipt: ControlReceipt) =>
  db
    .update(HandoffRequest)
    .set({ receipt })
    .where(eq(HandoffRequest.request_id, receipt.requestID))
    .run()
    .pipe(Effect.orDie)
const effective = (action: Action) => action.boundaries.at(-1)?.selection ?? action.baseline

function member(queueID: string, link: SessionChild.Link): typeof HandoffMember.$inferInsert {
  return {
    queue_id: queueID,
    prompt_id: link.prompt_id,
    child_id: link.child_id,
    parent_id: link.parent_id,
    assistant_id: link.parent_message_id,
    call_id: link.parent_call_id,
    invocation: invocation(link),
    mode: link.mode,
    notification_id: link.notification_id,
    classification: link.notification_state === "delivered" ? "in_action" : null,
  }
}

// Match the assistant's own user window, not the latest prompt in a reused session.
const parentUser = (db: DB, parent: SessionID, assistant: string) =>
  db
    .get<{ id: string }>(
      sql`
  select u.id from session_message a join session_message u on u.session_id=a.session_id
  where a.session_id=${parent} and a.id=${assistant} and a.type='assistant' and u.type='user' and u.seq<a.seq
  order by u.seq desc limit 1`,
    )
    .pipe(Effect.orDie)

const initialMembers = Effect.fnUntraced(function* (
  db: DB,
  root: SessionID,
  user: string,
  execution: string,
  queue: string,
) {
  const pending = [{ id: root, user, execution }]
  const seen = new Set([root])
  const members: (typeof HandoffMember.$inferInsert)[] = []
  for (const parent of pending) {
    const links = yield* db
      .select()
      .from(SessionChildTable)
      .where(
        and(
          eq(SessionChildTable.parent_id, parent.id),
          eq(SessionChildTable.current, true),
          eq(SessionChildTable.cancelled, false),
        ),
      )
      .orderBy(asc(SessionChildTable.prompt_id))
      .pipe(Effect.orDie)
    for (const link of links) {
      if ((yield* parentUser(db, parent.id, link.parent_message_id))?.id !== parent.user) continue
      if (
        link.source !== "tool" ||
        link.parent_execution_id !== parent.execution ||
        seen.has(link.child_id) ||
        members.some((m) => m.assistant_id === link.parent_message_id && m.call_id === link.parent_call_id)
      )
        return
      const child = yield* db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, link.child_id))
        .get()
        .pipe(Effect.orDie)
      if (!child || child.parent_id !== parent.id || child.workspace_id || child.directory !== link.child_directory)
        return
      seen.add(link.child_id)
      members.push(member(queue, link))
      const claim = yield* db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, link.child_id))
        .get()
        .pipe(Effect.orDie)
      if (claim) pending.push({ id: link.child_id, user: link.prompt_id, execution: claim.id })
    }
  }
  return members
})

// Called before SessionChild.register supersedes an earlier call, under its immediate writer.
export const reserveChild = Effect.fnUntraced(function* (
  db: DB,
  input: SessionChild.Input,
  execution: SessionExecutionStore.Record | undefined,
) {
  const user = yield* parentUser(db, input.parent_id, input.parent_message_id)
  if (!user) {
    const enrolled = yield* db
      .get(
        sql`select 1 from session_handoff_action where session_id=${input.parent_id} and execution_id=${execution?.id ?? null}
      union all select 1 from session_handoff_member where child_id=${input.parent_id} limit 1`,
      )
      .pipe(Effect.orDie)
    return !enrolled
  }
  const root = yield* db
    .get<{ queue_id: string; finished: number; session_id: string; execution_id: string }>(
      sql`
    select a.queue_id,a.finished,a.session_id,a.execution_id from session_handoff_action a
    where (a.session_id=${input.parent_id} and a.user_id=${user.id}) or a.queue_id in
      (select queue_id from session_handoff_member where child_id=${input.parent_id} and prompt_id=${user.id})`,
    )
    .pipe(Effect.orDie)
  if (!root) return true
  if (!execution || input.source !== "tool" || input.cancelled || !(yield* SessionExecutionStore.valid(db, execution)))
    return false
  if (root.session_id === input.parent_id) {
    const action = yield* actionFor(db, input.parent_id, user.id)
    if (!action || action.finished || !owns(action, execution)) return false
  }
  const conflict = yield* db
    .get(
      sql`select 1 from session_handoff_member where queue_id=${root.queue_id} and
    (child_id=${input.child_id} or (assistant_id=${input.parent_message_id} and call_id=${input.parent_call_id})) limit 1`,
    )
    .pipe(Effect.orDie)
  if (conflict) return false
  const exact = yield* db
    .get(
      sql`select 1 from session_part p join session_v2 c on c.id=${input.child_id}
    where p.session_id=${input.parent_id} and p.message_id=${input.parent_message_id} and p.call_id=${input.parent_call_id}
      and p.type='tool' and coalesce(json_extract(p.data,'$.executed'),0)=0
      and json_extract(p.data,'$.id')=${input.parent_call_id}
      and not exists (select 1 from session_message u where u.session_id=p.session_id and u.type='user'
        and u.seq>(select seq from session_message where id=p.message_id))
      and c.parent_id=${input.parent_id} and c.workspace_id is null and c.id<>${root.session_id}`,
    )
    .pipe(Effect.orDie)
  return exact ? root.queue_id : false
})

export const recordChild = (db: DB, queueID: string, link: SessionChild.Link) =>
  db.insert(HandoffMember).values(member(queueID, link)).run().pipe(Effect.orDie)

// Inspect the strict delivery, current execution and action window in the same snapshot.
// Neither a visible prompt nor a provider-side tool call establishes local work.
const snapshot = Effect.fnUntraced(function* (db: DB, id: SessionID, selector?: Selector, cooperative = false) {
  const root = yield* session(db, id)
  const messages = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, id))
    .orderBy(asc(SessionMessageTable.seq))
    .pipe(Effect.orDie)
  const current = messages.findLast((m) => m.type === "user")
  const user = selector ? messages.find((m) => m.type === "user" && m.id === selector.userMessageID) : current
  const action = yield* actionFor(db, id, selector?.userMessageID ?? user?.id ?? "")
  if (action && action.directory !== root.directory) return yield* refuse("wrong_directory")
  const link =
    user &&
    (yield* db
      .select()
      .from(SessionQueueMessageTable)
      .where(eq(SessionQueueMessageTable.message_id, user.id))
      .get()
      .pipe(Effect.orDie))
  const entry =
    link &&
    (yield* db
      .select()
      .from(SessionQueueEntryTable)
      .where(eq(SessionQueueEntryTable.id, link.entry_id))
      .get()
      .pipe(Effect.orDie))
  if (selector && (selector.queueID !== (action?.queue_id ?? entry?.id) || (!action && !user)))
    return yield* refuse("not_found")
  const execution = yield* db
    .select()
    .from(SessionExecutionTable)
    .where(eq(SessionExecutionTable.session_id, id))
    .get()
    .pipe(Effect.orDie)
  const live = yield* liveness(execution?.process ?? null)
  const queue = yield* db
    .select()
    .from(SessionQueueControlTable)
    .where(eq(SessionQueueControlTable.session_id, id))
    .get()
    .pipe(Effect.orDie)
  const slot = !cooperative && action ? yield* CooperativePause.read(db, id) : undefined
  const resumed = slot?.state === "resumed" && slot.execution_id === action?.execution_id
  const notices = action && (cooperative || resumed) ? yield* CooperativePause.notifications(db, action) : []
  const inbox = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, id))
    .pipe(Effect.orDie)
  const competing = inbox.some((item) => !cooperative || !notices.some((n) => n.pending === 1 && n.id === item.id))
  const reserved = yield* db
    .select({ id: SessionQueueEntryTable.id })
    .from(SessionQueueEntryTable)
    .where(
      and(
        eq(SessionQueueEntryTable.session_id, id),
        sql`(state in ('claimed','uncertain') or (delivery = 'steer' and state = 'pending'))`,
      ),
    )
    .get()
    .pipe(Effect.orDie)
  const window = user ? messages.filter((m) => m.seq > user.seq) : []
  const next = window.findIndex((m) => m.type === "user")
  const history = next < 0 ? window : window.slice(0, next)
  const last = history.findLast((m) => m.type === "assistant")
  const parts = last
    ? yield* db
        .select()
        .from(SessionPartTable)
        .where(and(eq(SessionPartTable.session_id, id), eq(SessionPartTable.message_id, last.id)))
        .orderBy(asc(SessionPartTable.ordinal))
        .pipe(Effect.orDie)
    : []
  const tools = parts.map((p) => p.data).filter((p) => p.type === "tool")
  const local = tools.some(
    (t) => t.executed !== true && (t.state.status === "running" || t.state.status === "completed"),
  )
  const settled =
    last &&
    "completed" in last.data.time &&
    last.data.time.completed !== undefined &&
    tools.every((t) => t.state.status === "completed" || t.state.status === "error")
  const model = user && "selection" in user.data && user.data.selection?.model
  const baseline = model
    ? { providerID: model.providerID, modelID: model.id, variant: model.variant ?? "default" }
    : undefined
  const prepared = entry?.prepared
  const fingerprint = (process: string | null | undefined) =>
    digest([
      root.project_id,
      root.directory,
      root.workspace_id,
      root.permission,
      root.revert,
      user,
      entry,
      link,
      process,
      execution?.id,
    ])
  const evidence = fingerprint(execution?.process)
  const matches =
    !action || (execution && owns(action, execution) && (action.generation?.evidence ?? action.evidence) === evidence)
  const valid = !!(
    !action?.finished &&
    user &&
    current === user &&
    !root.parent_id &&
    !root.workspace_id &&
    !root.revert &&
    root.time_archived === null &&
    execution &&
    live === "live" &&
    execution.state === "active" &&
    matches &&
    link?.session_id === id &&
    entry?.session_id === id &&
    entry.message_id === user.id &&
    entry.state === "delivered" &&
    entry.delivery === "queue" &&
    entry.payload.kind === "prompt" &&
    !entry.effect &&
    prepared?.kind === "prompt" &&
    prepared.item.type === "user" &&
    prepared.item.delivery === "queue" &&
    baseline &&
    prepared.selection.model.providerID === baseline.providerID &&
    prepared.selection.model.id === baseline.modelID &&
    (prepared.selection.model.variant ?? "default") === baseline.variant &&
    !competing &&
    !reserved &&
    !queue?.paused &&
    (cooperative || !queue?.blocked) &&
    history.every(
      (m) =>
        m.type === "assistant" ||
        (m.type === "synthetic" && notices.some((n) => n.pending === 0 && n.id === m.id)) ||
        (m.type === "compaction" && "status" in m.data && m.data.status === "completed"),
    ) &&
    (yield* SessionExecutionStore.valid(db, execution))
  )
  const continuing = valid && local && last && !("error" in last.data && last.data.error)
  const members =
    continuing && !action && entry && user && execution
      ? yield* initialMembers(db, id, user.id, execution.id, entry.id)
      : undefined
  const candidate =
    members && entry && user && execution
      ? {
          queueID: entry.id,
          userMessageID: user.id,
          ownerLineage: execution.lineage,
          ownerInstance: execution.owner,
          fence: execution.fence,
          historyDigest: digest([evidence, messages, parts, queue, members]),
        }
      : null
  return {
    root,
    user,
    action,
    execution,
    live,
    history,
    last,
    baseline,
    valid,
    continuing: !!continuing,
    settled,
    candidate,
    members,
    evidence,
    fingerprint,
    matches: !!matches,
    competing,
    isCurrent: !!user && user === current,
  }
})

export const inspect = Effect.fn("SessionHandoff.inspect")(function* (sessionID: SessionID, selector?: Selector) {
  if (selector !== undefined && Option.isNone(Schema.decodeUnknownOption(Selector, strict)(selector)))
    return yield* refuse("incomplete_action_selector")
  const { db } = yield* Database.Service
  return yield* transaction(
    db,
    Effect.gen(function* () {
      const s = yield* snapshot(db, sessionID, selector)
      const a = s.action
      const proof = a ? yield* graph(db, a, s.matches && s.isCurrent) : undefined
      const terminal =
        a?.finished || !s.isCurrent || (s.execution && ["completed", "cancelled", "failed"].includes(s.execution.state))
      const members = proof?.members ?? []
      const descendants = members.map((m) => ({
        childSessionID: m.child_id,
        parentSessionID: m.parent_id,
        link: {
          parentSessionID: m.parent_id,
          parentAssistantMessageID: m.assistant_id,
          parentCallID: m.call_id,
          childSessionID: m.child_id,
          childUserMessageID: m.prompt_id,
          mode: m.mode,
        },
      }))
      const boundaries = a?.boundaries ?? []
      const seq = new Map<string, number>(s.history.map((m) => [m.id, m.seq]))
      const epochAt = (position: number) =>
        boundaries.findLast((b) => (seq.get(b.afterAssistantMessageID) ?? Infinity) < position)
      const receipts = yield* Effect.forEach(boundaries, (b) => stored(db, b.requestID))
      const assistants = s.history.flatMap((m) => {
        if (!a || m.type !== "assistant" || !("model" in m.data) || !m.data.model) return []
        const model = m.data.model
        const epoch = epochAt(m.seq)
        const receipt = epoch && receipts[epoch.sequence - 1]?.receipt
        const dispatch =
          receipt?.kind === "model_control" && epoch?.firstOrdinaryAssistantMessageID === m.id
            ? receipt.dispatch
            : "unknown"
        return [
          {
            messageID: m.id,
            parentUserMessageID: a.user_id,
            authorizationUserMessageID: a.user_id,
            queueID: a.queue_id,
            epochSequence: epoch?.sequence ?? 0,
            controlRequestID: epoch?.requestID ?? null,
            selection: { providerID: model.providerID, modelID: model.id, variant: model.variant ?? "default" },
            selectionEvidence: "persisted_message",
            dispatch,
          },
        ]
      })
      const summaries = s.history.flatMap((m) => {
        if (!a || m.type !== "compaction") return []
        const model = "model" in m.data && m.data.model
        return [
          {
            messageID: m.id,
            parentUserMessageID: a.user_id,
            queueID: a.queue_id,
            epochSequence: epochAt(m.seq)?.sequence ?? 0,
            configuredCompactionSelection: model
              ? { providerID: model.providerID, modelID: model.id, variant: model.variant ?? null }
              : null,
            dispatchSelection: null,
            selectionEvidence: model ? "persisted_message" : "unknown",
            dispatch: "unknown",
          },
        ]
      })
      return {
        sessionID,
        directory: s.root.directory,
        enrolled: !!a,
        identity: a?.identity ?? null,
        state: !a ? "not_enrolled" : terminal ? "terminal" : s.valid ? "active" : "held",
        ownerLiveness: s.live,
        recoveryRevision: proof?.revision ?? null,
        effectiveSelection: a ? effective(a) : null,
        baselineSelection: a?.baseline ?? null,
        pendingRequestID: a?.pending?.requestID ?? null,
        boundaries,
        assistants,
        summaries,
        interruptedResources: a?.generation?.reconciliation?.resources ?? proof?.resources ?? [],
        eligibility: !proof
          ? "not_enrolled"
          : proof.eligible
            ? "eligible"
            : terminal && !proof.claims.length
              ? "terminal"
              : "blocked",
        descendants,
        descendantDigest: proof?.descendantDigest ?? null,
        candidate: s.candidate,
        taskNotifications: members.flatMap((m, i) =>
          m.mode === "background"
            ? [
                {
                  messageID: m.notification_id,
                  link: descendants[i].link,
                  queueID: m.queue_id,
                  authorizationUserMessageID: a?.user_id,
                  classification: m.classification ?? (terminal ? "later_input" : "in_action"),
                  state: m.classification ? "delivered" : "pending",
                  epochSequence: null,
                },
              ]
            : [],
        ),
        viewKind: s.isCurrent ? "current" : "historical",
        isCurrent: s.isCurrent,
      } as const
    }),
    false,
  )
})

export const receipt = Effect.fn("SessionHandoff.receipt")(function* (sessionID: SessionID, requestID: string) {
  const { db } = yield* Database.Service
  return yield* transaction(
    db,
    Effect.gen(function* () {
      const root = yield* session(db, sessionID)
      const row = yield* stored(db, requestID)
      if (!row || row.session_id !== sessionID || row.receipt.directory !== root.directory)
        return yield* refuse("not_found")
      return row.receipt
    }),
    false,
  )
})

const submit = Effect.fnUntraced(function* (
  sessionID: SessionID,
  input: EnrollRequest | ControlRequest | RecoveryRequest | PauseRequest | ResumeRequest,
  verifiedWait?: string,
) {
  const { db } = yield* Database.Service
  return yield* transaction(
    db,
    Effect.gen(function* () {
      const { directory } = yield* session(db, sessionID)
      const submission = digest([sessionID, directory, input])
      const retry = yield* stored(db, input.requestID)
      if (retry) {
        if (retry.submission !== submission) return yield* refuse("request_id_conflict")
        return retry.receipt
      }
      const createdAt = yield* Clock.currentTimeMillis
      const base = { sessionID, directory, requestID: input.requestID, createdAt }
      const save = (receipt: Receipt) =>
        db
          .insert(HandoffRequest)
          .values({ session_id: sessionID, request_id: input.requestID, submission, receipt })
          .run()
          .pipe(Effect.orDie, Effect.as(receipt))
      const slot = yield* CooperativePause.read(db, sessionID)
      if ("expectedDirectory" in input) {
        const s = yield* snapshot(db, sessionID, undefined, true)
        const a = s.action
        const current = yield* SessionQueueProcess.capture
        const local = current && s.execution?.process === JSON.stringify({ host: hostname(), identity: current })
        const common = {
          ...base,
          version: "cooperative-execution-pause/1" as const,
          expected: input.expected,
          updatedAt: createdAt,
        }
        const exact = a && input.expectedDirectory === directory && digest(a.identity) === digest(input.expected)
        const conflict = s.competing || (yield* CooperativePause.conflict(db, sessionID))
        if ("expectedRecoveryRevision" in input) {
          const revision = a && (yield* graph(db, a, s.matches && s.isCurrent)).revision
          const reason = a?.pending
            ? "pending_control"
            : CooperativePause.active(slot) || conflict
              ? "conflicting_input"
              : !exact || !local || !s.matches || a.generation || revision !== input.expectedRecoveryRevision
                ? "stale_action"
                : !s.valid && !a.finished
                  ? "not_quiet"
                  : null
          const pauseRevision = (slot?.revision ?? 0) + 1
          const state = reason ? "refused" : a?.finished ? "terminal" : "accepted"
          if (state === "accepted" && a) {
            const values = {
              session_id: sessionID,
              request_id: input.requestID,
              revision: pauseRevision,
              execution_id: a.execution_id,
              state,
            } as const
            yield* db
              .insert(CooperativePauseTable)
              .values(values)
              .onConflictDoUpdate({ target: CooperativePauseTable.session_id, set: values })
              .run()
              .pipe(Effect.orDie)
          }
          return yield* save({
            ...common,
            kind: "cooperative_pause",
            expectedRecoveryRevision: input.expectedRecoveryRevision,
            pauseRevision,
            state,
            boundaryAssistantMessageID: null,
            reason,
          })
        }
        const original = slot && (yield* stored(db, slot.request_id))?.receipt
        const stale =
          !exact ||
          !slot ||
          slot.request_id !== input.pauseRequestID ||
          slot.revision !== input.expectedPauseRevision ||
          slot.execution_id !== a.execution_id ||
          original?.kind !== "cooperative_pause" ||
          digest(original.expected) !== digest(input.expected)
        const reason = stale
          ? "stale_action"
          : slot.state === "terminal" && original.state !== "paused"
            ? "terminal_action"
            : !local || !s.matches || slot.state === "terminal"
              ? "owner_lost"
              : slot.state !== "paused" || original.state !== "paused"
                ? "stale_action"
                : a.pending
                  ? "pending_control"
                  : conflict || (yield* CooperativePause.busy(db, a))
                    ? "conflicting_input"
                    : !s.valid || s.last?.id !== original.boundaryAssistantMessageID
                      ? "stale_action"
                      : null
        if (!reason && slot) yield* CooperativePause.transition(db, slot, "resumed")
        return yield* save({
          ...common,
          kind: "cooperative_resume",
          pauseRequestID: input.pauseRequestID,
          expectedPauseRevision: input.expectedPauseRevision,
          state:
            reason === "owner_lost"
              ? "recovery_required"
              : reason === "terminal_action"
                ? "terminal"
                : reason
                  ? "refused"
                  : "resumed",
          resumeFence: reason ? null : input.expected.fence,
          reason,
        })
      }
      if (CooperativePause.active(slot) && (!("recoveryRevision" in input) || (yield* checkPause(db, sessionID))))
        return yield* refuse("pause_active")
      const s = yield* snapshot(db, sessionID, "recoveryRevision" in input ? input.expected : undefined)
      if ("recoveryRevision" in input) {
        const a = s.action
        if (!a || digest(input.expected) !== digest(a.identity)) return yield* refuse("stale_context")
        if (input.mode && env.OPENCODE_AGENT_RECONCILIATION !== "1") return yield* refuse("unsupported")
        const proof = yield* graph(db, a, s.matches && s.isCurrent, input.mode, !!input.legacyResourceApproval)
        if (input.legacyResourceApproval && verifiedWait !== digest([submission, proof.observed]))
          return yield* refuse("stale_context")
        if (input.recoveryRevision !== proof.revision || input.descendantDigest !== proof.descendantDigest)
          return yield* refuse("stale_context")
        const identity = yield* SessionQueueProcess.capture
        if (!proof.eligible || !identity) return yield* refuse("recovery_blocked")
        const owner = randomUUID()
        const process = JSON.stringify({ host: hostname(), identity })
        const members: RecoveryReceipt["members"][number][] = []
        for (const previous of proof.claims) {
          const fence = previous.fence + 1
          const changed = yield* db
            .update(SessionExecutionTable)
            .set({
              owner,
              process,
              fence,
              state: "active",
              prepared: false,
              crash_attempts: previous.crash_attempts + 1,
              reason: null,
            })
            .where(SessionExecutionStore.claimable(previous, true))
            .returning()
            .get()
            .pipe(Effect.orDie)
          if (!changed) return yield* refuse("stale_fence")
          if (previous.session_id === sessionID)
            yield* db
              .update(HandoffAction)
              .set({
                generation: {
                  owner,
                  fence,
                  evidence: s.fingerprint(process),
                  reconciliation: input.mode
                    ? {
                        mode: input.mode,
                        requestID: input.requestID,
                        recoveryRevision: input.recoveryRevision,
                        afterSeq: s.history.at(-1)?.seq ?? a.user_seq,
                        resources: proof.resources,
                      }
                    : undefined,
                },
              })
              .where(eq(HandoffAction.queue_id, a.queue_id))
              .run()
              .pipe(Effect.orDie)
          members.push({ sessionID: previous.session_id, executionID: previous.id, fence })
        }
        for (const part of proof.interrupted) {
          const tool = part.data
          if (tool.type !== "tool" || (tool.state.status !== "running" && tool.state.status !== "error"))
            return yield* refuse("stale_context")
          const approval = tool.name !== "subagent" && input.legacyResourceApproval
          const message = approval
            ? "Interrupted wait. Outcome unknown; historical source and PID death unproven. Do not replay."
            : input.mode === "same-action/1"
              ? "Unknown effect. Do not replay. Investigate without new grants and record recovery_disposition using completed evidence from this recovery epoch."
              : input.mode
                ? "Interrupted tool. Effects remain uncertain. Do not replay. No new authorization is granted."
                : "Task interrupted during handoff"
          yield* db
            .update(SessionPartTable)
            .set({
              data: {
                ...tool,
                time: { ...tool.time, completed: tool.time.completed ?? createdAt },
                state: {
                  ...tool.state,
                  status: "error",
                  error: tool.state.status === "error" ? tool.state.error : { type: "Interrupted", message },
                  metadata: approval
                    ? {
                        ...tool.state.metadata,
                        legacyApprovalSHA256: approval.sha256,
                        recoveryRequestID: input.requestID,
                        historicalSourceUnproven: true,
                        pidDeathUnproven: true,
                        outcome: "unknown",
                      }
                    : input.mode
                      ? {
                          ...tool.state.metadata,
                          crashInterrupted: true,
                          recoveryMode: input.mode,
                          recoveryRequestID: input.requestID,
                          recoveryFence: members[0].fence,
                        }
                      : tool.state.metadata,
                },
              },
            })
            .where(and(eq(SessionPartTable.message_id, part.message_id), eq(SessionPartTable.ordinal, part.ordinal)))
            .run()
            .pipe(Effect.orDie)
        }
        return yield* save({ ...base, kind: "recovery", state: "applied", members })
      }
      if ("historyDigest" in input) {
        if (!s.candidate || !s.user || !s.baseline || !s.execution) return yield* refuse("history_unavailable")
        const { historyDigest, ...key } = s.candidate
        if (input.queueID !== key.queueID) return yield* refuse("wrong_queue")
        if (input.userMessageID !== key.userMessageID) return yield* refuse("wrong_user")
        if (
          input.ownerLineage !== key.ownerLineage ||
          input.ownerInstance !== key.ownerInstance ||
          input.fence !== key.fence
        )
          return yield* refuse("stale_fence")
        if (input.historyDigest !== historyDigest) return yield* refuse("stale_context")
        const identity = { ...key, revision: 0, contextDigest: historyDigest }
        yield* db
          .insert(HandoffAction)
          .values({
            session_id: sessionID,
            directory,
            queue_id: key.queueID,
            user_id: key.userMessageID,
            user_seq: s.user.seq,
            execution_id: s.execution.id,
            evidence: s.evidence,
            baseline: s.baseline,
            identity,
            boundaries: [],
          })
          .run()
          .pipe(Effect.orDie)
        if (s.members?.length) yield* db.insert(HandoffMember).values(s.members).run().pipe(Effect.orDie)
        return yield* save({
          ...base,
          kind: "enrollment",
          state: "enrolled",
          queueID: key.queueID,
          userMessageID: key.userMessageID,
          identity,
        })
      }
      const action = s.action
      if (!action) return yield* refuse("not_enrolled")
      if (action.generation?.reconciliation) return yield* refuse("invalidated")
      if (digest(action.identity) !== digest(input.expected)) return yield* refuse("stale_context")
      if (!s.continuing || !s.last) return yield* refuse("invalidated")
      if (action.pending) return yield* refuse("pending_conflict")
      const noop = same(input.target, effective(action))
      if (!noop && action.boundaries.at(-1)?.afterAssistantMessageID === s.last.id)
        return yield* refuse("pending_conflict")
      if (!noop)
        yield* db
          .update(HandoffAction)
          .set({ pending: { requestID: input.requestID, afterAssistantMessageID: s.last.id } })
          .where(eq(HandoffAction.queue_id, action.queue_id))
          .run()
          .pipe(Effect.orDie)
      return yield* save({
        ...base,
        ...input,
        kind: "model_control",
        state: noop ? "no_effect" : "pending",
        updatedAt: createdAt,
        reason: null,
        boundary: null,
        dispatch: "none",
        children: [],
        interruptedResources: [],
        recoveryFence: null,
      })
    }),
  )
})

export const enroll = Effect.fn("SessionHandoff.enroll")(function* (sessionID: SessionID, input: EnrollRequest) {
  const decoded = Schema.decodeUnknownOption(EnrollRequest, strict)(input)
  if (Option.isNone(decoded)) return yield* refuse("invalid_request")
  const result = yield* submit(sessionID, decoded.value)
  if (result.kind !== "enrollment") return yield* refuse("request_id_conflict")
  return result
})
export const control = Effect.fn("SessionHandoff.control")(function* (sessionID: SessionID, input: ControlRequest) {
  const decoded = Schema.decodeUnknownOption(ControlRequest, strict)(input)
  if (Option.isNone(decoded)) return yield* refuse("invalid_request")
  const result = yield* submit(sessionID, decoded.value)
  if (result.kind !== "model_control") return yield* refuse("request_id_conflict")
  return result
})

// Coordinators with an outer admission transaction must prepare before opening their writer.
export const prepareRecovery = Effect.fn("SessionHandoff.prepareRecovery")(function* (
  sessionID: SessionID,
  input: RecoveryRequest,
) {
  const decoded = Schema.decodeUnknownOption(RecoveryRequest, strict)(input)
  if (Option.isNone(decoded)) return yield* refuse("invalid_request")
  const request = decoded.value
  if (!request.legacyResourceApproval) return transfer(sessionID, request)
  const { db } = yield* Database.Service
  const candidate = yield* transaction(
    db,
    Effect.gen(function* () {
      const root = yield* session(db, sessionID)
      const submission = digest([sessionID, root.directory, request])
      const retry = yield* stored(db, request.requestID)
      if (retry) {
        if (retry.submission !== submission || retry.receipt.kind !== "recovery")
          return yield* refuse("request_id_conflict")
        return
      }
      const s = yield* snapshot(db, sessionID, request.expected)
      if (!s.action || digest(s.action.identity) !== digest(request.expected)) return yield* refuse("stale_context")
      const proof = yield* graph(db, s.action, s.matches && s.isCurrent, undefined, true)
      if (request.recoveryRevision !== proof.revision || request.descendantDigest !== proof.descendantDigest)
        return yield* refuse("stale_context")
      if (!proof.eligible) return yield* refuse("recovery_blocked")
      return { observed: proof.observed, binding: digest([submission, proof.observed]) }
    }),
    false,
  )
  if (!candidate) return transfer(sessionID, request)
  const verified = yield* Effect.tryPromise({
    try: async () => {
      const { verify } = await import("./handoff-wait.js")
      return verify(request, candidate.observed)
    },
    catch: () => refuse("unresolved_resource"),
  })
  if (!verified) return yield* refuse("unresolved_resource")
  return transfer(sessionID, request, candidate.binding)
})

const transfer = Effect.fnUntraced(function* (sessionID: SessionID, input: RecoveryRequest, verifiedWait?: string) {
  const result = yield* submit(sessionID, input, verifiedWait)
  if (result.kind !== "recovery") return yield* refuse("request_id_conflict")
  return result
})

export const recover = Effect.fn("SessionHandoff.recover")(function* (sessionID: SessionID, input: RecoveryRequest) {
  const commit = yield* prepareRecovery(sessionID, input)
  return yield* commit
})

export const pause = Effect.fn("SessionHandoff.pause")(function* (sessionID: SessionID, input: PauseRequest) {
  const parsed = Schema.decodeUnknownOption(PauseRequest, strict)(input)
  if (Option.isNone(parsed)) return yield* refuse("invalid_request")
  const receipt = yield* submit(sessionID, parsed.value)
  if (receipt.kind !== "cooperative_pause") return yield* refuse("request_id_conflict")
  return receipt
})

export const resumePause = Effect.fn("SessionHandoff.resumePause")(function* (
  sessionID: SessionID,
  input: ResumeRequest,
) {
  const parsed = Schema.decodeUnknownOption(ResumeRequest, strict)(input)
  if (Option.isNone(parsed)) return yield* refuse("invalid_request")
  const receipt = yield* submit(sessionID, parsed.value)
  if (receipt.kind !== "cooperative_resume") return yield* refuse("request_id_conflict")
  return receipt
})

export const pauseActive = Effect.fn("SessionHandoff.pauseActive")(function* (sessionID: SessionID) {
  const { db } = yield* Database.Service
  const prior = yield* CooperativePause.read(db, sessionID)
  if (prior?.state !== "accepted") return CooperativePause.active(prior)
  return yield* transaction(db, checkPause(db, sessionID))
})

const checkPause = Effect.fnUntraced(function* (db: DB, sessionID: SessionID) {
  const slot = yield* CooperativePause.read(db, sessionID)
  if (slot?.state !== "accepted") return CooperativePause.active(slot)
  const original = (yield* stored(db, slot.request_id))?.receipt
  if (
    original?.kind !== "cooperative_pause" ||
    original.state !== "accepted" ||
    original.boundaryAssistantMessageID !== null ||
    original.requestID !== slot.request_id ||
    original.pauseRevision !== slot.revision ||
    original.sessionID !== sessionID
  )
    return true
  // The unfinished enrollment is the durable root hold. Never retire an ACK here.
  const s = yield* snapshot(db, sessionID).pipe(
    Effect.catchTag("SessionHandoff.Error", () => Effect.succeed(undefined)),
  )
  if (
    !s?.action ||
    s.action.directory !== original.directory ||
    s.action.finished ||
    s.action.execution_id !== slot.execution_id ||
    !s.matches ||
    s.live !== "dead" ||
    digest(s.action.identity) !== digest(original.expected)
  )
    return true
  yield* CooperativePause.transition(db, slot, "refused")
  return false
})

export const acknowledgePause = Effect.fn("SessionHandoff.acknowledgePause")(function* (
  sessionID: SessionID,
  permit: SessionExecutionStore.Permit,
  assistantMessageID: string,
) {
  const { db } = yield* Database.Service
  return yield* transaction(
    db,
    Effect.gen(function* () {
      const slot = yield* CooperativePause.read(db, sessionID)
      if (!slot || !CooperativePause.active(slot) || slot.execution_id !== permit.id) return false
      const receipt = (yield* stored(db, slot.request_id))?.receipt
      if (receipt?.kind !== "cooperative_pause") return false
      const s = yield* snapshot(db, sessionID, undefined, true).pipe(Effect.orDie)
      const a = s.action
      if (
        !a ||
        !owns(a, permit) ||
        !s.valid ||
        a.pending ||
        digest(a.identity) !== digest(receipt.expected) ||
        s.last?.id !== assistantMessageID ||
        !s.settled ||
        !s.continuing ||
        (yield* CooperativePause.conflict(db, sessionID)) ||
        (yield* CooperativePause.busy(db, a))
      )
        return false
      if (slot.state === "paused") return receipt.boundaryAssistantMessageID === assistantMessageID
      yield* CooperativePause.transition(db, slot, "paused", assistantMessageID)
      return true
    }),
  )
})

export const abortPause = Effect.fn("SessionHandoff.abortPause")(function* (
  sessionID: SessionID,
  permit: SessionExecutionStore.Permit,
) {
  const { db } = yield* Database.Service
  yield* transaction(
    db,
    Effect.gen(function* () {
      const slot = yield* CooperativePause.read(db, sessionID)
      if (!slot || !CooperativePause.active(slot) || slot.execution_id !== permit.id) return
      const original = (yield* stored(db, slot.request_id))?.receipt
      if (original?.kind !== "cooperative_pause") return
      const a = yield* actionFor(db, sessionID, original.expected.userMessageID)
      const execution = yield* db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (!a || !execution || !owns(a, permit) || !owns(a, execution)) return
      const changed = yield* db
        .update(SessionExecutionTable)
        .set({ state: "cancelled", desired_active: false, fence: permit.fence + 1 })
        .where(SessionExecutionStore.claimable(execution, false))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (!changed) return yield* Effect.die(refuse("stale_fence"))
      yield* CooperativePause.transition(db, slot, "terminal")
      yield* db
        .update(HandoffAction)
        .set({ finished: true })
        .where(eq(HandoffAction.queue_id, a.queue_id))
        .run()
        .pipe(Effect.orDie)
    }),
  )
})

export const reconciliation = Effect.fn("SessionHandoff.reconciliation")(function* (sessionID: SessionID) {
  const { db } = yield* Database.Service
  return yield* transaction(
    db,
    Effect.gen(function* () {
      const s = yield* snapshot(db, sessionID)
      const mode = s.action?.generation?.reconciliation?.mode
      if (
        !mode ||
        !s.matches ||
        !s.execution ||
        s.action?.finished ||
        !(yield* SessionExecutionStore.valid(db, s.execution))
      )
        return
      return { mode, executionID: s.execution.id, fence: s.execution.fence }
    }),
    false,
  )
})

interface Runner {
  permit: SessionExecutionStore.Permit
  userMessageID: string
}
export interface Next extends Runner {
  afterAssistantMessageID: string
  continuing: boolean
  blocked: boolean
  validate?: (selection: Selection) => Effect.Effect<boolean>
}
export interface Dispatch extends Runner {
  assistantMessageID: string
  requestID: string
  selection: Selection
  dispatch: Exclude<ControlReceipt["dispatch"], "none">
}
function owns(a: Action, p: SessionExecutionStore.Permit) {
  return (
    p.session_id === a.session_id &&
    p.id === a.execution_id &&
    p.owner === (a.generation?.owner ?? a.identity.ownerInstance) &&
    p.lineage === a.identity.ownerLineage &&
    p.fence === (a.generation?.fence ?? a.identity.fence)
  )
}
export const applyNext = Effect.fn("SessionHandoff.applyNext")(function* (sessionID: SessionID, input: Next) {
  const { db } = yield* Database.Service
  return yield* transaction(
    db,
    Effect.gen(function* () {
      const a = yield* actionFor(db, sessionID, input.userMessageID)
      if (!a) return
      if (!owns(a, input.permit)) return yield* refuse("stale_fence")
      const s = yield* snapshot(db, sessionID, a.identity)
      if (s.last?.id !== input.afterAssistantMessageID) return yield* refuse("stale_context")
      const prior = a.boundaries.at(-1)
      const eligible = s.continuing && !input.blocked && input.continuing
      const retained =
        eligible && s.settled && prior ? { selection: prior.selection, requestID: prior.requestID } : undefined
      if (!a.pending) return retained
      const receipt = (yield* stored(db, a.pending.requestID))?.receipt
      if (
        receipt?.kind !== "model_control" ||
        receipt.state !== "pending" ||
        digest(receipt.expected) !== digest(a.identity)
      )
        return yield* refuse("invalidated")
      const current = eligible && a.pending.afterAssistantMessageID === input.afterAssistantMessageID
      if (current && (!s.settled || prior?.afterAssistantMessageID === input.afterAssistantMessageID))
        return yield* refuse("pending_conflict")
      const valid = current && (!input.validate || (yield* input.validate(receipt.target)))
      const now = yield* Clock.currentTimeMillis
      const where = eq(HandoffAction.queue_id, a.queue_id)
      if (!valid) {
        yield* db.update(HandoffAction).set({ pending: null }).where(where).run().pipe(Effect.orDie)
        yield* update(db, {
          ...receipt,
          state: "expired",
          reason: input.blocked ? "blocked" : "invalidated",
          updatedAt: now,
        })
        return retained
      }
      const boundary: Boundary = {
        sequence: a.identity.revision + 1,
        kind: "model_control",
        requestID: a.pending.requestID,
        priorSelection: effective(a),
        selection: receipt.target,
        afterAssistantMessageID: input.afterAssistantMessageID,
        firstOrdinaryAssistantMessageID: null,
        appliedAt: now,
      }
      const identity = { ...a.identity, revision: boundary.sequence, contextDigest: digest([a.identity, boundary]) }
      yield* db
        .update(HandoffAction)
        .set({ pending: null, identity, boundaries: [...a.boundaries, boundary] })
        .where(where)
        .run()
        .pipe(Effect.orDie)
      yield* update(db, { ...receipt, state: "applied", boundary, updatedAt: now })
      return { selection: receipt.target, requestID: a.pending.requestID }
    }),
  )
})

export const markDispatch = Effect.fn("SessionHandoff.markDispatch")(function* (sessionID: SessionID, input: Dispatch) {
  const { db } = yield* Database.Service
  return yield* transaction(
    db,
    Effect.gen(function* () {
      const s = yield* snapshot(db, sessionID)
      const a = s.action
      const boundary = a?.boundaries.at(-1)
      if (
        !a ||
        !boundary ||
        !s.valid ||
        !owns(a, input.permit) ||
        input.userMessageID !== a.user_id ||
        input.requestID !== boundary.requestID ||
        !same(input.selection, boundary.selection)
      )
        return yield* refuse("unsupported_dispatch")
      const receipt = (yield* stored(db, boundary.requestID))?.receipt
      if (receipt?.kind !== "model_control" || receipt.state !== "applied") return yield* refuse("invalidated")
      const last = s.last
      if (
        !last ||
        last.id !== input.assistantMessageID ||
        last.id === boundary.afterAssistantMessageID ||
        !("model" in last.data) ||
        !last.data.model
      )
        return yield* refuse("stale_context")
      const model = last.data.model
      if (
        !same(input.selection, { providerID: model.providerID, modelID: model.id, variant: model.variant ?? "default" })
      )
        return yield* refuse("unsupported_dispatch")
      if (boundary.firstOrdinaryAssistantMessageID && boundary.firstOrdinaryAssistantMessageID !== last.id) return
      const stages = ["none", "prepared", "started_or_unknown", "completed"]
      if (
        stages.indexOf(input.dispatch) !== stages.indexOf(receipt.dispatch) + 1 &&
        receipt.dispatch !== input.dispatch
      )
        return yield* refuse("unsupported_dispatch")
      const marked = { ...boundary, firstOrdinaryAssistantMessageID: last.id }
      yield* db
        .update(HandoffAction)
        .set({ boundaries: [...a.boundaries.slice(0, -1), marked] })
        .where(eq(HandoffAction.queue_id, a.queue_id))
        .run()
        .pipe(Effect.orDie)
      yield* update(db, {
        ...receipt,
        boundary: marked,
        dispatch: input.dispatch,
        updatedAt: yield* Clock.currentTimeMillis,
      })
    }),
  )
})

// Invoke in the execution settlement transaction, after the terminal claim update.
export const finish = Effect.fn("SessionHandoff.finish")(function* (
  sessionID: SessionID,
  permit: SessionExecutionStore.Permit,
) {
  if (permit.session_id !== sessionID) return
  const { db } = yield* Database.Service
  yield* transaction(
    db,
    Effect.gen(function* () {
      const actions = yield* db
        .select()
        .from(HandoffAction)
        .where(
          and(
            eq(HandoffAction.session_id, sessionID),
            eq(HandoffAction.execution_id, permit.id),
            eq(HandoffAction.finished, false),
          ),
        )
        .pipe(Effect.orDie)
      if (!actions.length) return
      const execution = yield* db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (!execution || execution.desired_active || !["completed", "failed", "cancelled"].includes(execution.state))
        return
      for (const action of actions) {
        if (!owns(action, permit) || !owns(action, execution)) continue
        const slot = yield* CooperativePause.read(db, sessionID)
        if (slot && slot.execution_id === permit.id && CooperativePause.active(slot))
          yield* CooperativePause.transition(db, slot, "terminal")
        if (action.pending) {
          const receipt = (yield* stored(db, action.pending.requestID))?.receipt
          if (receipt?.kind !== "model_control" || receipt.state !== "pending")
            return yield* Effect.die(refuse("invalidated"))
          yield* update(db, {
            ...receipt,
            state: "expired",
            reason: "terminal_action",
            updatedAt: yield* Clock.currentTimeMillis,
          })
        }
        yield* db
          .update(HandoffAction)
          .set({ finished: true, pending: null })
          .where(eq(HandoffAction.queue_id, action.queue_id))
          .run()
          .pipe(Effect.orDie)
      }
    }),
  )
})

export const held = Effect.fn("SessionHandoff.held")(function* (sessionID: SessionID) {
  const { db } = yield* Database.Service
  // Either ancestry source can deny recovery, never prove membership. UNION bounds cycles.
  const row = yield* db
    .get(
      sql`with recursive ancestry(id) as (
        select ${sessionID}
        union select s.parent_id from session_v2 s join ancestry p on p.id=s.id where s.parent_id is not null
        union select c.parent_id from session_child c join ancestry p on p.id=c.child_id
      ) select 1 from session_handoff_action a where
        (a.session_id in (select id from ancestry) or exists (
          select 1 from session_handoff_member m where m.queue_id=a.queue_id and m.child_id in (select id from ancestry)))
        and (a.finished=0 or (a.session_id<>${sessionID} and exists (
          select 1 from session_execution where session_id=${sessionID} and desired_active=1)
          and not exists (
            select 1 from session_child c
            join session_v2 s on s.id=c.child_id and s.parent_id=c.parent_id
            join session_execution e on e.session_id=c.parent_id and e.id=c.parent_execution_id
            join session_message b on b.session_id=c.parent_id and b.id=c.parent_message_id and b.type='assistant'
            where c.parent_id=a.session_id and c.child_id in (select id from ancestry)
              and c.current=1 and c.cancelled=0 and e.id<>a.execution_id
              and e.lineage=json_extract(a.identity,'$.ownerLineage') and e.fence>json_extract(a.identity,'$.fence')
              and exists (select 1 from session_message u where u.session_id=a.session_id
                and u.type='user' and u.seq>a.user_seq and u.seq<b.seq)
              and not exists (select 1 from session_child other where other.child_id=c.child_id
                and other.current=1 and other.prompt_id<>c.prompt_id)
              and not exists (select 1 from session_handoff_member m where m.queue_id=a.queue_id
                and m.child_id in (select id from ancestry)))) or exists (
          select 1 from session_handoff_member m left join session_execution e on e.session_id=m.child_id
            left join session_child c on c.prompt_id=m.prompt_id and c.child_id=m.child_id
          where m.queue_id=a.queue_id and (c.prompt_id is null or e.id is null or e.desired_active=1
            or (m.mode='background' and c.cancelled=0 and m.classification is null)))) limit 1`,
    )
    .pipe(Effect.orDie)
  return !!row
})
