import { createHash } from "node:crypto"
import { hostname } from "node:os"
import { asc, eq, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { RecoveryRequest } from "@opencode/schema/session-handoff"
import type { Database } from "../database/database.js"
import { SessionChildTable, SessionExecutionTable, SessionExecutionToolTable } from "./execution/sql.js"
import { SessionExecutionStore } from "./execution/store.js"
import type { Observation } from "./handoff-wait.js"
import { HandoffAction, HandoffMember } from "./handoff.sql.js"
import { SessionQueueProcess } from "./queue-process.js"
import { SessionQueueControlTable } from "./queue.sql.js"
import { SessionRetirement } from "./retirement.js"
import { SessionMessageTable, SessionPartTable, SessionTable } from "./sql.js"

export const digest = (data: unknown) => `sha256:v2:${createHash("sha256").update(JSON.stringify(data)).digest("hex")}`
const Process = Schema.fromJsonString(Schema.Struct({ host: Schema.String, identity: SessionQueueProcess.Identity }))
export const liveness = Effect.fnUntraced(function* (process: string | null) {
  const parsed = Schema.decodeUnknownOption(Process)(process)
  if (Option.isNone(parsed) || parsed.value.host !== hostname()) return "unknown" as const
  return yield* SessionQueueProcess.liveness(JSON.stringify(parsed.value.identity))
})

type Link = typeof SessionChildTable.$inferSelect
export function invocation(link: Link) {
  return digest([
    link.parent_execution_id,
    link.parent_attempt_id,
    link.directory,
    link.child_directory,
    link.parent_project_id,
    link.child_project_id,
    link.agent,
    link.model,
    link.input,
    link.original_input,
    link.prepared,
    link.description,
  ])
}

// Read under the caller's snapshot. A membership record is necessary but never sufficient:
// walk current native links from the enrolled user and require an exact bijection.
export const graph = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  action: typeof HandoffAction.$inferSelect,
  matches: boolean,
  mode?: RecoveryRequest["mode"],
  wait = false,
) {
  const members = yield* db
    .select()
    .from(HandoffMember)
    .where(eq(HandoffMember.queue_id, action.queue_id))
    .orderBy(asc(HandoffMember.prompt_id))
    .pipe(Effect.orDie)
  const pending: { id: typeof action.session_id; prompt: string; link?: Link }[] = [
    { id: action.session_id, prompt: action.user_id },
  ]
  const seen = new Set([action.session_id])
  const claims: SessionExecutionStore.Record[] = []
  const observed: Observation[] = []
  const interrupted: (typeof SessionPartTable.$inferSelect)[] = []
  const evidence: string[] = []
  const resources: {
    sessionID: string
    assistantMessageID: string
    callID: string
    tool: string
    inputDigest: string
  }[] = []
  let valid = matches && !action.generation?.reconciliation && !(mode && (action.pending || action.finished))
  for (const { id, prompt, link } of pending) {
    const session = yield* db.select().from(SessionTable).where(eq(SessionTable.id, id)).get().pipe(Effect.orDie)
    const claim = yield* db
      .select()
      .from(SessionExecutionTable)
      .where(eq(SessionExecutionTable.session_id, id))
      .get()
      .pipe(Effect.orDie)
    const queue = yield* db
      .select()
      .from(SessionQueueControlTable)
      .where(eq(SessionQueueControlTable.session_id, id))
      .get()
      .pipe(Effect.orDie)
    const messages = yield* db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, id))
      .orderBy(asc(SessionMessageTable.seq))
      .pipe(Effect.orDie)
    const user = messages.findLast((m) => m.type === "user")
    const history = messages.filter((m) => m.seq > (user?.seq ?? Infinity))
    const parts = yield* db
      .select()
      .from(SessionPartTable)
      .where(eq(SessionPartTable.session_id, id))
      .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal))
      .pipe(Effect.orDie)
    const links = yield* db
      .select()
      .from(SessionChildTable)
      .where(eq(SessionChildTable.parent_id, id))
      .orderBy(asc(SessionChildTable.prompt_id))
      .pipe(Effect.orDie)
    const retained = yield* db
      .select()
      .from(SessionExecutionToolTable)
      .where(eq(SessionExecutionToolTable.session_id, id))
      .orderBy(asc(SessionExecutionToolTable.assistant_id), asc(SessionExecutionToolTable.call_id))
      .pipe(Effect.orDie)
    const blocked = yield* db
      .get(
        sql`select 1 from session_inbox where session_id=${id}
      union all select 1 from session_watch_notice where destination_id=${id} and state in ('accepted','uncertain')
      union all select 1 from session_execution_import where session_id=${id}
      union all select 1 from session_queue_entry where session_id=${id} and state in ('pending','claimed','uncertain')
      union all select 1 from session_child where child_id=${id} and current=1 and prompt_id<>${prompt}
      union all select 1 from session_v2 s join session_execution e on e.session_id=s.id where s.parent_id=${id} and e.desired_active=1
        and not exists(select 1 from session_handoff_member m where m.queue_id=${action.queue_id} and m.child_id=s.id and m.parent_id=${id}) limit 1`,
      )
      .pipe(Effect.orDie)
    const live = yield* liveness(claim?.process ?? null)
    evidence.push(digest([session, claim, live, queue, messages, parts, links, retained, !!blocked]))
    if (
      !session ||
      !claim ||
      !user ||
      user.id !== prompt ||
      session.workspace_id ||
      session.revert ||
      session.time_archived !== null ||
      session.parent_id !== (link?.parent_id ?? null) ||
      claim.directory !== session.directory ||
      claim.workspace_id ||
      claim.lineage !== action.identity.ownerLineage ||
      queue?.blocked ||
      queue?.paused ||
      blocked ||
      (yield* SessionRetirement.blockingRoot(db, id))
    ) {
      valid = false
      continue
    }
    const selection = "selection" in user.data && user.data.selection
    if (
      link &&
      (session.directory !== link.child_directory ||
        session.project_id !== link.child_project_id ||
        !selection ||
        selection.agent !== link.agent ||
        selection.model.id !== link.model.id ||
        selection.model.providerID !== link.model.providerID ||
        selection.model.variant !== link.model.variant ||
        (link.prepared && "text" in user.data && link.prepared.text !== user.data.text))
    )
      valid = false
    const terminal = !claim.desired_active && ["completed", "failed", "cancelled"].includes(claim.state)
    if (mode && link) {
      const last = history.at(-1)
      if (
        !terminal ||
        claim.state !== "completed" ||
        last?.type !== "assistant" ||
        !("finish" in last.data) ||
        last.data.finish !== "stop" ||
        ("error" in last.data && last.data.error) ||
        (mode === "notice-and-continue/1" && live !== "dead")
      )
        valid = false
    }
    if (!link && terminal !== action.finished) valid = false
    if (!terminal) {
      if (
        live !== "dead" ||
        claim.crash_attempts >= 3 ||
        !Number.isSafeInteger(claim.fence + 1) ||
        !(yield* SessionExecutionStore.valid(db, claim))
      )
        valid = false
      claims.push(claim)
      const last = history.at(-1)
      if (
        (!link && !last) ||
        (last &&
          (last.type !== "assistant" ||
            !("model" in last.data) ||
            !last.data.model ||
            ("error" in last.data && last.data.error)))
      )
        valid = false
      if (last && "model" in last.data && last.data.model) {
        const model = last.data.model
        const boundary = action.boundaries.at(-1)
        if (mode && boundary?.afterAssistantMessageID === last.id) valid = false
        const expected = link
          ? { providerID: link.model.providerID, modelID: link.model.id, variant: link.model.variant ?? "default" }
          : boundary && boundary.afterAssistantMessageID !== last.id
            ? boundary.selection
            : (boundary?.priorSelection ?? action.baseline)
        if (
          model.providerID !== expected.providerID ||
          model.id !== expected.modelID ||
          (model.variant ?? "default") !== expected.variant ||
          !parts.some((p) => p.message_id === last.id && p.data.type === "tool" && !p.data.executed)
        )
          valid = false
      }
    }
    const outstanding = new Map(retained.map((row) => [digest([row.assistant_id, row.call_id]), row]))
    for (const row of retained) {
      if (row.execution_id !== claim.id || row.fence !== claim.fence || !row.attempt_id.trim()) valid = false
    }
    const calls = new Set<string>()
    for (const child of links) {
      if (!child.current || !history.some((m) => m.type === "assistant" && m.id === child.parent_message_id)) continue
      const member = members.find((m) => m.prompt_id === child.prompt_id)
      const call = parts.find(
        (p) => p.message_id === child.parent_message_id && p.call_id === child.parent_call_id,
      )?.data
      const key = digest([child.parent_message_id, child.parent_call_id])
      if (
        !member ||
        member.invocation !== invocation(child) ||
        member.child_id !== child.child_id ||
        member.parent_id !== id ||
        member.assistant_id !== child.parent_message_id ||
        member.call_id !== child.parent_call_id ||
        member.mode !== child.mode ||
        member.notification_id !== child.notification_id ||
        child.source !== "tool" ||
        child.cancelled ||
        child.workspace_id ||
        child.child_workspace_id ||
        child.directory !== session.directory ||
        child.parent_project_id !== session.project_id ||
        child.parent_execution_id !== claim.id ||
        child.notification_state === "claimed" ||
        seen.has(child.child_id) ||
        calls.has(key) ||
        call?.type !== "tool" ||
        call.executed ||
        call.id !== child.parent_call_id ||
        call.name !== "subagent" ||
        call.state.status === "streaming" ||
        !child.original_input ||
        digest(call.state.input) !== digest(child.original_input) ||
        (call.state.metadata?.sessionID !== undefined && call.state.metadata.sessionID !== child.child_id) ||
        (call.state.metadata?.messageID !== undefined && call.state.metadata.messageID !== child.prompt_id)
      ) {
        valid = false
        continue
      }
      calls.add(key)
      if (outstanding.get(key)?.attempt_id === child.parent_attempt_id) outstanding.delete(key)
      seen.add(child.child_id)
      pending.push({ id: child.child_id, prompt: child.prompt_id, link: child })
    }
    for (const part of parts) {
      const tool = part.data
      if (tool.type !== "tool" || !history.some((m) => m.id === part.message_id && m.type === "assistant")) continue
      if (tool.state.status === "completed") continue
      if (
        tool.state.status === "error" &&
        tool.state.error.type !== "Interrupted" &&
        !tool.state.metadata?.crashInterrupted
      )
        continue
      if (
        (mode || wait) &&
        tool.name !== "subagent" &&
        (tool.state.status === "running" || tool.state.status === "error")
      ) {
        const metadata = tool.state.metadata
        const shell = tool.name === "shell" || tool.name === "bash"
        if (wait) {
          const command = tool.state.input.command
          if (
            !shell ||
            typeof command !== "string" ||
            !command ||
            terminal ||
            tool.state.metadata?.legacyApprovalSHA256
          )
            valid = false
          else
            observed.push({
              sessionID: id,
              assistantMessageID: part.message_id,
              partID: `${part.message_id}:${tool.id}`,
              callID: tool.id,
              tool: tool.name,
              command,
            })
        }
        const key = digest([part.message_id, tool.id])
        const row = outstanding.get(key)
        if (row && (shell || mode === "notice-and-continue/1")) {
          // Retained progress is diagnostic only. Never infer exit from the owner's death.
          if (row.raw_input !== null) {
            const raw = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(row.raw_input)
            if (Option.isNone(raw) || digest(raw.value) !== digest(tool.state.input)) valid = false
          }
          if (
            Object.entries(row.metadata).some(
              ([field, value]) =>
                !["output", "description", "title", "truncated", "fullOutputPath"].includes(field) ||
                (metadata?.[field] !== undefined && metadata[field] !== value),
            )
          )
            valid = false
          outstanding.delete(key)
        }
        if (
          tool.executed ||
          part.call_id !== tool.id ||
          !tool.id ||
          metadata?.pid !== undefined ||
          metadata?.process !== undefined ||
          metadata?.resourceRef !== undefined ||
          metadata?.status === "running" ||
          metadata?.live === true ||
          metadata?.background === true ||
          (mode === "same-action/1" &&
            (link || !shell || typeof tool.state.input.command !== "string" || !tool.state.input.command.trim()))
        )
          valid = false
        resources.push({
          sessionID: id,
          assistantMessageID: part.message_id,
          callID: tool.id,
          tool: tool.name,
          inputDigest: digest(tool.state.input),
        })
        interrupted.push(part)
        continue
      }
      if (tool.state.status === "error" && tool.name === "subagent" && calls.has(digest([part.message_id, tool.id])))
        continue
      if (
        terminal ||
        tool.state.status !== "running" ||
        tool.name !== "subagent" ||
        part.call_id !== tool.id ||
        !calls.has(digest([part.message_id, tool.id]))
      )
        valid = false
      else interrupted.push(part)
    }
    if (outstanding.size) valid = false
  }
  const descendantDigest = digest([members, evidence.slice(1)])
  if ((mode || wait) && !resources.length) valid = false
  return {
    members,
    observed,
    resources,
    interrupted,
    claims: claims.reverse(),
    descendantDigest,
    revision: digest([action, evidence[0], descendantDigest]),
    eligible: valid && claims.length > 0 && seen.size === members.length + 1,
  }
})
