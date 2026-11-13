export * as ManagedTask from "./managed-task.js"

import { Context, Effect } from "effect"
import { and, eq, sql } from "drizzle-orm"
import { randomUUID } from "node:crypto"
import type { Agent } from "@opencode/schema/agent"
import type { Permission } from "@opencode/schema/permission"
import type { Database } from "../database/database.js"
import { ManagedCommand } from "../managed-command.js"
import { ManagedProfile } from "../managed-profile.js"
import { ManagedAccess } from "../managed-access.js"
import { ManagedTaskClaimTable, ManagedTaskTable } from "./managed-task.sql.js"
import { SessionChildTable, SessionExecutionTable, SessionExecutionToolTable } from "./execution/sql.js"
import { ManagedTaskGuards } from "../database/managed-task-guards.js"
import type { SessionExecutionStore } from "./execution/store.js"
import type { SessionSchema } from "./schema.js"
import type { SessionMessage } from "./message.js"
import { SessionRetirement } from "./retirement.js"
import type { SessionStore } from "./store.js"
import type { SessionChild } from "./child.js"
import type { Job } from "../job.js"
import type { Bus } from "../bus.js"
import { SessionInboxTable } from "./sql.js"
import { SessionEvent } from "./event.js"

export type Member = typeof ManagedTaskTable.$inferSelect
const credentials = new WeakMap<object, Member>()
const Creation = Context.Reference<object | undefined>("@opencode/ManagedTask/Creation", {
  defaultValue: () => undefined,
})
type Invocation = {
  permit: SessionExecutionStore.Permit
  sessionID: SessionSchema.ID
  messageID: SessionMessage.ID
  callID: string
  promptID: SessionMessage.ID
  agent: Agent.ID
  policy: Permission.Ruleset[]
}
type Foreground = {
  text: string
  member: Member
  claim: typeof ManagedTaskClaimTable.$inferSelect
  profile: typeof ManagedProfile.startup
  prompt: object
  run: object
  promptUsed: boolean
  runUsed: boolean
  jobUsed: boolean
}
const owners = new WeakMap<object, Foreground>()
const prompts = new WeakMap<object, Foreground>()
const runs = new WeakMap<object, Foreground>()
const Admission = Context.Reference<object | undefined>("@opencode/ManagedTask/Admission", {
  defaultValue: () => undefined,
})
const Run = Context.Reference<object | undefined>("@opencode/ManagedTask/Run", { defaultValue: () => undefined })

export const read = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  db.select().from(ManagedTaskTable).where(eq(ManagedTaskTable.session_id, sessionID)).get().pipe(Effect.orDie)

export const reserve = Effect.fn("ManagedTask.reserve")(function* (
  db: Database.Interface["db"],
  store: SessionStore.Interface,
  input: Invocation,
) {
  if (input.permit !== (yield* ManagedCommand.Current))
    return yield* Effect.fail(new Error("Managed Task requires the original captured parent execution"))
  yield* SessionRetirement.assertOpen(db, input.permit.session_id)
  const parent = yield* store.get(input.permit.session_id)
  if (!parent) return yield* Effect.fail(new Error("Managed Task parent is missing"))
  const member = yield* read(db, parent.id)
  if (!member && parent.parentID)
    return yield* Effect.fail(new Error("Managed Task cannot adopt an unmanaged child ancestry"))
  const message = yield* store.message(input.messageID)
  const call =
    message?.message.type === "assistant" && message.sessionID === parent.id
      ? message.message.content.findLast((part) => part.type === "tool" && part.id === input.callID)
      : undefined
  if (!call || call.type !== "tool" || call.name !== "subagent" || call.state.status !== "running")
    return yield* Effect.fail(new Error("Managed Task requires the current native subagent call"))
  const pending = yield* db
    .select()
    .from(SessionExecutionToolTable)
    .where(
      and(
        eq(SessionExecutionToolTable.session_id, parent.id),
        eq(SessionExecutionToolTable.assistant_id, input.messageID),
        eq(SessionExecutionToolTable.call_id, input.callID),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!pending || pending.execution_id !== input.permit.id || pending.fence !== input.permit.fence)
    return yield* Effect.fail(new Error("Managed Task requires current provider-attempt evidence"))
  const readOnly = yield* ManagedAccess.evaluate(db, input.sessionID, {
    agent: input.agent, parentID: parent.id, policies: [...(member?.policy ?? []), ...input.policy],
  })
  const row: Member = {
    session_id: input.sessionID,
    root_id: member?.root_id ?? parent.id,
    parent_id: parent.id,
    project_id: parent.projectID,
    directory: parent.location.directory,
    workspace_id: parent.location.workspaceID ?? null,
    depth: (member?.depth ?? 0) + 1,
    agent: input.agent,
    policy: [...(member?.policy ?? []), ...input.policy, ...(readOnly ? [ManagedAccess.ceiling] : [])],
    execution_id: input.permit.id,
    execution_owner: input.permit.owner,
    execution_lineage: input.permit.lineage,
    execution_fence: input.permit.fence,
    message_id: input.messageID,
    call_id: input.callID,
    attempt_id: pending.attempt_id,
    prompt_id: input.promptID,
    projected: false,
  }
  // The insertion trigger rechecks the original fence, placement, ancestry and current attempt atomically.
  yield* db.insert(ManagedTaskTable).values(row)
  yield* ManagedAccess.classify(db, input.sessionID, { agent: input.agent, parentID: parent.id, policies: row.policy })
  const credential = Object.freeze({})
  credentials.set(credential, row)
  return credential
})

export const creating = <A, E, R>(credential: object, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(Creation, credential))

export const assertCreation = Effect.fn("ManagedTask.assertCreation")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  parentID?: SessionSchema.ID,
) {
  const member = yield* read(db, sessionID)
  const profile = yield* ManagedProfile.Policy
  if (!member && (!parentID || (!profile.enabled && !(yield* read(db, parentID))))) return
  const credential = yield* Creation
  const captured = credential && credentials.get(credential)
  if (!captured || !member || captured.session_id !== sessionID || captured.parent_id !== parentID || member.projected)
    return yield* Effect.die(new Error("Managed child creation requires its private unused reservation"))
  credentials.delete(credential)
})

export const claim = Effect.fn("ManagedTask.claim")(function* (
  db: Database.Interface["db"],
  store: SessionStore.Interface,
  input: Invocation,
) {
  if (input.permit !== (yield* ManagedCommand.Current))
    return yield* Effect.fail(new Error("Managed foreground ownership requires the original parent execution"))
  const member = yield* read(db, input.sessionID)
  const parent = yield* store.get(input.permit.session_id)
  const child = yield* store.get(input.sessionID)
  if (
    !member ||
    !parent ||
    member.parent_id !== parent.id ||
    member.agent !== input.agent ||
    member.project_id !== parent.projectID ||
    member.directory !== parent.location.directory ||
    member.workspace_id !== (parent.location.workspaceID ?? null) ||
    (member.projected &&
      (!child ||
        child.parentID !== parent.id ||
        child.agent !== member.agent ||
        child.projectID !== member.project_id ||
        child.location.directory !== member.directory ||
        (child.location.workspaceID ?? null) !== member.workspace_id))
  )
    return yield* Effect.fail(new Error("Managed Task continuation must match its durable parent, agent and placement"))
  const message = yield* store.message(input.messageID)
  const call =
    message?.sessionID === parent.id && message.message.type === "assistant"
      ? message.message.content.findLast((part) => part.type === "tool" && part.id === input.callID)
      : undefined
  if (!call || call.type !== "tool" || call.name !== "subagent" || call.state.status !== "running")
    return yield* Effect.fail(new Error("Managed Task requires the current native subagent call"))
  const text = call.state.input.prompt
  if (typeof text !== "string")
    return yield* Effect.fail(new Error("Managed Task requires a literal model-authored prompt"))
  const pending = yield* db
    .select()
    .from(SessionExecutionToolTable)
    .where(
      and(
        eq(SessionExecutionToolTable.session_id, parent.id),
        eq(SessionExecutionToolTable.assistant_id, input.messageID),
        eq(SessionExecutionToolTable.call_id, input.callID),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!pending || pending.execution_id !== input.permit.id || pending.fence !== input.permit.fence)
    return yield* Effect.fail(new Error("Managed Task current attempt changed"))
  yield* ManagedAccess.classify(db, input.sessionID, { agent: input.agent, parentID: parent.id,
    policies: [...member.policy, ...input.policy] })
  const current = yield* db
    .select()
    .from(SessionChildTable)
    .where(and(eq(SessionChildTable.child_id, input.sessionID), eq(SessionChildTable.current, true)))
    .get()
    .pipe(Effect.orDie)
  if (member.projected && (!current || current.mode !== "foreground" || current.cancelled))
    return yield* Effect.fail(new Error("Managed child has no compatible foreground history"))
  const row = {
    session_id: member.session_id,
    id: randomUUID(),
    parent_id: parent.id,
    execution_id: input.permit.id,
    execution_owner: input.permit.owner,
    execution_lineage: input.permit.lineage,
    execution_fence: input.permit.fence,
    message_id: input.messageID,
    call_id: input.callID,
    attempt_id: pending.attempt_id,
    prompt_id: input.promptID,
    admitted: false,
  }
  yield* db.insert(ManagedTaskClaimTable).values(row)
  const profile = yield* ManagedProfile.Policy
  const state: Foreground = {
    text,
    member,
    claim: row,
    profile: profile.enabled ? profile : ManagedProfile.capture("1", undefined),
    prompt: Object.freeze({}),
    run: Object.freeze({}),
    promptUsed: false,
    runUsed: false,
    jobUsed: false,
  }
  const owner = Object.freeze({ text })
  owners.set(owner, state)
  prompts.set(state.prompt, state)
  runs.set(state.run, state)
  return owner
})

export const readClaim = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(ManagedTaskClaimTable)
    .where(eq(ManagedTaskClaimTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie)

const validate = Effect.fn("ManagedTask.validate")(function* (db: Database.Interface["db"], state: Foreground) {
  const valid = yield* db
    .get(
      sql`SELECT 1 FROM managed_task_claim c JOIN managed_task m ON m.session_id = c.session_id
    JOIN session_v2 s ON s.id = m.session_id
    JOIN session_child k ON k.prompt_id = c.prompt_id AND k.child_id = c.session_id
      AND k.parent_id = c.parent_id AND k.parent_message_id = c.message_id AND k.parent_call_id = c.call_id
      AND k.parent_execution_id = c.execution_id AND k.parent_attempt_id = c.attempt_id
      AND k.current = 1 AND k.cancelled = 0 AND k.mode = 'foreground'
    WHERE c.id = ${state.claim.id} AND c.session_id = ${state.member.session_id}
      AND s.parent_id = m.parent_id AND s.directory = m.directory AND s.workspace_id IS m.workspace_id
      AND s.project_id = m.project_id AND s.agent = m.agent
      AND (${sql.raw(ManagedTaskGuards.valid("c", "m"))})`,
    )
    .pipe(Effect.orDie)
  if (!valid) return yield* Effect.die(new Error("Managed foreground authority, placement or ancestor intent changed"))
})

export const prompting = <A, E, R>(owner: object, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const state = owners.get(owner)
    return state
      ? effect.pipe(Effect.provideService(Admission, state.prompt))
      : Effect.die(new Error("Unknown managed foreground owner"))
  })

export const assertAdmission = Effect.fn("ManagedTask.assertAdmission")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  promptID: SessionMessage.ID,
  type: string,
  text?: string,
) {
  if (!(yield* read(db, sessionID))) return false
  const credential = yield* Admission
  const state = credential && prompts.get(credential)
  if (
    !state ||
    state.promptUsed ||
    state.member.session_id !== sessionID ||
    state.claim.prompt_id !== promptID ||
    type !== "user" ||
    (text !== undefined && text !== state.text)
  )
    return yield* Effect.die(new Error("Managed child admission requires its private unused prompt capability"))
  yield* validate(db, state)
  const link = yield* db
    .select()
    .from(SessionChildTable)
    .where(eq(SessionChildTable.prompt_id, promptID))
    .get()
    .pipe(Effect.orDie)
  if (
    !link ||
    link.child_id !== sessionID ||
    link.parent_id !== state.claim.parent_id ||
    link.parent_message_id !== state.claim.message_id ||
    link.parent_call_id !== state.claim.call_id ||
    link.parent_attempt_id !== state.claim.attempt_id ||
    link.parent_execution_id !== state.claim.execution_id ||
    !link.current ||
    link.cancelled ||
    link.mode !== "foreground"
  )
    return yield* Effect.die(new Error("Managed prompt no longer matches its current foreground call"))
  return true
})

export const consumeAdmission = Effect.fn("ManagedTask.consumeAdmission")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  promptID: SessionMessage.ID,
  type: string,
) {
  if (!(yield* assertAdmission(db, sessionID, promptID, type))) return
  const credential = yield* Admission
  const state = credential && prompts.get(credential)
  if (!state) return yield* Effect.die(new Error("Managed prompt capability missing"))
  const updated = yield* db
    .update(ManagedTaskClaimTable)
    .set({ admitted: true })
    .where(and(eq(ManagedTaskClaimTable.id, state.claim.id), eq(ManagedTaskClaimTable.admitted, false)))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new Error("Managed prompt capability was already used"))
  state.promptUsed = true
})

export const starting = <A, E, R>(owner: object, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const state = owners.get(owner)
    return state
      ? effect.pipe(Effect.provideService(Run, state.run))
      : Effect.die(new Error("Unknown managed foreground owner"))
  })

/** Explicitly transport only the private credential across the global Job/coordinator runtimes. */
export const captureRun = Effect.fn("ManagedTask.captureRun")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  if (!(yield* read(db, sessionID))) return undefined
  const credential = yield* Run
  const state = credential && runs.get(credential)
  if (!state || state.member.session_id !== sessionID)
    return yield* Effect.die(new Error("Managed execution requires its private run capability"))
  yield* validate(db, state)
  return credential
})

export const consumeRun = Effect.fn("ManagedTask.consumeRun")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const credential = yield* captureRun(db, sessionID)
  if (!credential) return undefined
  const state = runs.get(credential)
  const claim = yield* readClaim(db, sessionID)
  if (!state || state.runUsed || !state.promptUsed || !claim?.admitted)
    return yield* Effect.die(new Error("Managed run capability is one use and requires its exact admitted prompt"))
  state.runUsed = true
  return credential
})

export const job = Effect.fn("ManagedTask.job")(function* (
  db: Database.Interface["db"],
  input: Pick<Job.StartInput, "id" | "type" | "recovery" | "notificationID">,
) {
  const recovery = input.recovery
  if (!recovery) return undefined
  const sessionID = recovery.kind === "subagent" ? recovery.childSessionID : recovery.sessionID
  if (!(yield* read(db, sessionID))) return undefined
  if (recovery.kind !== "subagent" || input.type !== "subagent" || input.notificationID)
    return yield* Effect.die(new Error("Managed children cannot start detached Jobs"))
  const credential = yield* captureRun(db, sessionID)
  const state = credential && runs.get(credential)
  if (
    !state ||
    state.jobUsed ||
    state.runUsed ||
    !state.promptUsed ||
    input.id !== `child:${sessionID}:${state.claim.prompt_id}` ||
    recovery.parentSessionID !== state.claim.parent_id ||
    recovery.promptID !== state.claim.prompt_id ||
    recovery.parentMessageID !== state.claim.message_id ||
    recovery.parentCallID !== state.claim.call_id
  )
    return yield* Effect.die(new Error("Managed Job must match its unused current foreground capability"))
  state.jobUsed = true
  return credential
})

export const running = <A, E, R>(credential: object | undefined, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    if (!credential) return effect
    const state = runs.get(credential)
    return state
      ? effect.pipe(Effect.provideService(Run, credential), Effect.provideService(ManagedProfile.Policy, state.profile))
      : Effect.die(new Error("Unknown managed run capability"))
  })

export const assertRun = Effect.fn("ManagedTask.assertRun")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const credential = yield* captureRun(db, sessionID)
  if (!credential) return
  const state = runs.get(credential)
  if (!state?.runUsed)
    return yield* Effect.die(new Error("Managed run capability has not been consumed by the native execution owner"))
})

export const reject = Effect.fn("ManagedTask.reject")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  if (yield* read(db, sessionID))
    return yield* Effect.die(new Error("Managed children only accept their owning foreground Task"))
})

export const release = Effect.fn("ManagedTask.release")(function* (
  db: Database.Interface["db"],
  bus: Bus.Interface,
  owner: object,
) {
  const state = owners.get(owner)
  if (!state) return yield* Effect.die(new Error("Unknown managed foreground owner"))
  const remove = db
    .delete(ManagedTaskClaimTable)
    .where(eq(ManagedTaskClaimTable.id, state.claim.id))
    .returning()
    .get()
    .pipe(
      Effect.orDie,
      Effect.flatMap((removed) =>
        removed ? Effect.void : Effect.die(new Error("Managed foreground claim changed before joined cleanup")),
      ),
    )
  const pending = yield* db
    .select()
    .from(SessionInboxTable)
    .where(
      and(eq(SessionInboxTable.id, state.claim.prompt_id), eq(SessionInboxTable.session_id, state.member.session_id)),
    )
    .get()
    .pipe(Effect.orDie)
  // An abort can land after admission but before Job.start. Never leave its prompt for a successor.
  if (pending)
    yield* bus.publish(
      SessionEvent.InboxCancelled,
      {
        sessionID: state.member.session_id,
        inboxID: state.claim.prompt_id,
      },
      { commit: () => remove },
    )
  if (!pending) yield* remove
  owners.delete(owner)
  prompts.delete(state.prompt)
  runs.delete(state.run)
})

/** Only an already-owned parent can repair its exact pending call; started/unknown work is never replayed. */
export const repair = Effect.fn("ManagedTask.repair")(function* (
  db: Database.Interface["db"],
  store: SessionStore.Interface,
  permit: SessionExecutionStore.Permit,
  link: SessionChild.Link,
) {
  if (
    permit !== (yield* ManagedCommand.Current) ||
    permit.session_id !== link.parent_id ||
    permit.id !== link.parent_execution_id ||
    link.mode !== "foreground" ||
    !link.current ||
    link.cancelled
  )
    return yield* Effect.die(new Error("Managed foreground repair requires its original current parent call"))
  return yield* db
    .transaction(
      () =>
        Effect.gen(function* () {
          const member = yield* read(db, link.child_id)
          const previous = yield* readClaim(db, link.child_id)
          const child = yield* db
            .select()
            .from(SessionExecutionTable)
            .where(eq(SessionExecutionTable.session_id, link.child_id))
            .get()
            .pipe(Effect.orDie)
          const unresolved = yield* db
            .get(
              sql`SELECT 1 FROM managed_command WHERE state != 'confirmed'
      AND (session_id = ${link.child_id} OR EXISTS (SELECT 1 FROM json_each(ancestry) WHERE value = ${link.child_id})) LIMIT 1`,
            )
            .pipe(Effect.orDie)
          if (
            !member ||
            unresolved ||
            (child && (child.desired_active || child.state !== "completed")) ||
            (previous &&
              (previous.parent_id !== link.parent_id ||
                previous.execution_id !== permit.id ||
                previous.message_id !== link.parent_message_id ||
                previous.call_id !== link.parent_call_id ||
                previous.attempt_id !== link.parent_attempt_id ||
                previous.prompt_id !== link.prompt_id))
          )
            return yield* Effect.die(
              new Error("Managed child has started or uncertain work; foreground repair refused"),
            )
          // Native recovery preserves the logical execution and attempt but advances its owner fence.
          // Transfer only that exact pending evidence, in the transaction that rechecks the new owner.
          yield* db
            .update(SessionExecutionToolTable)
            .set({ fence: permit.fence })
            .where(
              and(
                eq(SessionExecutionToolTable.session_id, permit.session_id),
                eq(SessionExecutionToolTable.execution_id, permit.id),
                eq(SessionExecutionToolTable.assistant_id, link.parent_message_id),
                eq(SessionExecutionToolTable.call_id, link.parent_call_id),
                eq(SessionExecutionToolTable.attempt_id, link.parent_attempt_id ?? ""),
                sql`${SessionExecutionToolTable.fence} < ${permit.fence}`,
                ...(previous ? [eq(SessionExecutionToolTable.fence, previous.execution_fence)] : []),
              ),
            )
            .pipe(Effect.orDie)
          if (previous)
            yield* db.delete(ManagedTaskClaimTable).where(eq(ManagedTaskClaimTable.id, previous.id)).pipe(Effect.orDie)
          return yield* claim(db, store, {
            permit,
            sessionID: link.child_id,
            messageID: link.parent_message_id,
            callID: link.parent_call_id,
            promptID: link.prompt_id,
            agent: member.agent,
            policy: [],
          }).pipe(Effect.orDie)
        }),
      { behavior: "immediate" },
    )
    .pipe(Effect.orDie)
})
