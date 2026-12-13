export * as SessionControl from "./control.js"

import { Hash } from "@opencode/util/hash"
import { and, eq, isNull } from "drizzle-orm"
import { Effect, Option } from "effect"
import { Agent } from "../agent.js"
import { CodeModeAgents } from "../codemode/agents.js"
import { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { Location } from "../location.js"
import { Model } from "../model.js"
import { Session } from "../session.js"
import { SessionControlRequestTable } from "./control.sql.js"
import { SessionExecution } from "./execution.js"
import { SessionExecutionTable } from "./execution/sql.js"
import { SessionInbox } from "./inbox.js"
import { ManagedTask } from "./managed-task.js"
import { SessionMessage } from "./message.js"
import { SessionPrompt } from "./prompt.js"
import { SessionRetirement } from "./retirement.js"
import { SessionSchema } from "./schema.js"
import { SessionSelection } from "./selection.js"
import { SessionStore } from "./store.js"

export type Input = {
  callerID: SessionSchema.ID
  requestID: string
  action: "create" | "prompt" | "steer" | "cancel"
  sessionID?: SessionSchema.ID
  prompt?: string
  agent?: string
  model?: string
  variant?: string
  title?: string
  start?: boolean
}

const locks = KeyedMutex.makeUnsafe<string>()
const requests = SessionControlRequestTable
const reject = (message: string) => Effect.fail(new Error(message))

/** Called after authorization, in the approved destination Location. */
export const mutate = Effect.fn("SessionControl.mutate")(function* (input: Input) {
  const { callerID, requestID, action, prompt, title, start } = input
  const create = action === "create"
  if (!requestID) return yield* reject("A requestID is required")
  if (create === !!input.sessionID || (!create && (title !== undefined || start !== undefined)))
    return yield* reject("Invalid session control destination or creation options")
  if ((action === "prompt" || action === "steer" || start) && !prompt) return yield* reject("A prompt is required")
  if (action === "cancel" && input.sessionID === callerID) return yield* reject("Cannot cancel the caller")

  const { db } = yield* Database.Service
  const store = yield* SessionStore.Service
  const location = yield* Location.Service
  const execution = yield* SessionExecution.Service
  const key = and(eq(requests.caller_id, callerID), eq(requests.request_id, requestID))
  const submission = Hash.sha256(
    JSON.stringify([
      action,
      input.sessionID,
      prompt,
      input.agent,
      input.model,
      input.variant,
      title,
      start,
      location.directory,
      location.workspaceID,
      location.project.id,
    ]),
  )
  const read = Effect.gen(function* () {
    const [row] = yield* db.select().from(requests).where(key).pipe(Effect.orDie)
    if (row && row.submission !== submission) return yield* reject("Conflicting session control request identity")
    return row
  })
  const target = Effect.fnUntraced(function* (id: SessionSchema.ID) {
    const session = yield* store.get(id)
    if (
      !session ||
      session.time.archived ||
      session.projectID !== location.project.id ||
      session.location.directory !== location.directory ||
      session.location.workspaceID !== location.workspaceID
    )
      return yield* reject("Target session missing, archived or placement changed")
    if (CodeModeAgents.isClosedWorker(id, session.metadata) || CodeModeAgents.isStopping(id))
      return yield* reject("Target session closed")
    yield* SessionRetirement.assertOpen(db, id)
    yield* ManagedTask.reject(db, id)
    return session
  })
  let created: SessionSchema.ID | undefined
  const run = Effect.gen(function* () {
    const prior = yield* read
    const sessionID = prior?.session_id ?? input.sessionID ?? SessionSchema.ID.create()
    const caller = yield* store.get(callerID)
    if (!caller || caller.time.archived) return yield* reject("Caller missing or archived")
    const insert = Effect.fnUntraced(function* (facts: { message_id?: SessionMessage.ID; generation?: string }) {
      yield* db
        .insert(requests)
        .values({ caller_id: callerID, request_id: requestID, submission, session_id: sessionID, ...facts })
        .pipe(Effect.orDie)
    })
    const base = { sessionID, action, requestID }
    const existing = create && !prior ? undefined : yield* target(sessionID)
    if (create && existing) created = existing.id
    if (action === "cancel") {
      const generation = prior
        ? prior.generation
        : yield* db.transaction(
            () =>
              Effect.gen(function* () {
                yield* target(sessionID)
                const generation = yield* execution.controlGeneration(sessionID)
                yield* insert({ generation })
                return generation
              }),
            { behavior: "immediate" },
          )
      if (!generation) return { ...base, cancellation: "no-active" }
      if (prior?.cancelled != null) return { ...base, cancellation: prior.cancelled ? "applied" : "stale" }
      yield* target(sessionID)
      const cancelled = yield* execution.controlCancel(sessionID, generation)
      yield* db.update(requests).set({ cancelled }).where(key).pipe(Effect.orDie)
      return { ...base, cancellation: cancelled ? "applied" : "stale" }
    }
    if (prior?.message_id || (prior && !prompt))
      return {
        ...base,
        created: create,
        accepted: !!prior.message_id,
        messageID: prior.message_id ?? undefined,
        replay: true,
      }

    const agents = yield* Agent.Service
    const agent = input.agent === undefined ? existing?.agent : Agent.ID.make(input.agent)
    if (agent && !(yield* agents.get(agent))) return yield* reject(`Unknown agent: ${agent}`)
    const model =
      input.model === undefined
        ? undefined
        : yield* Effect.try({
            try: () => Model.Ref.parse(input.model ?? ""),
            catch: () => new Error("Invalid model reference"),
          })
    const variant = input.variant === undefined ? model?.variant : Model.VariantID.make(input.variant)
    const live = () => (action === "steer" && execution.live ? execution.live(sessionID) : Effect.undefined)
    const source = yield* live()
    const blank = !prompt && agent === undefined && model === undefined && variant === undefined
    const selection = blank
      ? undefined
      : yield* SessionSelection.capture(
          existing
            ? { ...existing, agent }
            : { ...caller, id: sessionID, parentID: undefined, model: undefined, agent },
          { model, variant },
          source && input.agent ? { ...source, agent: Agent.ID.make(input.agent) } : source,
        )
    if (!blank && !selection) return yield* reject("No model available for session control")
    if (prompt && selection && selection.agent !== agent && !(yield* agents.get(selection.agent)))
      return yield* reject(`Unknown agent: ${selection.agent}`)
    const sessions = yield* Session.Service
    const session =
      existing ??
      (yield* sessions.create(
        {
          id: sessionID,
          location: { directory: location.directory, workspaceID: location.workspaceID },
          title,
          agent,
          model: selection?.model,
        },
        target(sessionID).pipe(Effect.andThen(insert({})), Effect.orDie),
      ))
    if (create) created = session.id
    if (!prompt) return { ...base, created: true, accepted: false }

    const phase = Effect.gen(function* () {
      const [row] = yield* db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, sessionID))
        .pipe(Effect.orDie)
      if (!row || row.state === "completed" || row.state === "failed") return
      if (row.state !== "active" && row.state !== "retry_wait") return row.state
      if (!row.desired_active) return "cancelling"
      if (!row.prepared) return "preparing"
    })
    const check = Effect.gen(function* () {
      const current = yield* target(sessionID)
      if (current.revert || !SessionSelection.same(current, session) || !SessionSelection.same(yield* live(), source))
        return yield* reject("Target selection or history changed")
      const held = yield* phase
      if (held) return yield* reject(`Cannot ${action === "steer" ? "steer" : "prompt"} session during ${held}`)
    })
    yield* check
    const messageID = SessionMessage.ID.create()
    const delivery = action === "steer" ? "steer" : "queue"
    const prepared = yield* SessionPrompt.prepare({
      session,
      messageID,
      agent: selection?.agent,
      input: { text: prompt, delivery },
    })
    const inbox = yield* SessionInbox.Service
    let sequence: number | undefined
    yield* inbox.admit({
      sessionID,
      id: messageID,
      item: { ...prepared, delivery, payload: { ...prepared.payload, selection } },
      // Only a fresh enqueue can prove this input, never an idempotent inbox match.
      validate: (seq) =>
        Effect.gen(function* () {
          yield* check
          if (!create) yield* insert({ message_id: messageID })
          else {
            const [saved] = yield* db
              .update(requests)
              .set({ message_id: messageID })
              .where(and(key, eq(requests.session_id, sessionID), isNull(requests.message_id)))
              .returning()
              .pipe(Effect.orDie)
            if (!saved) return yield* reject("Initial prompt already recorded")
          }
          sequence = seq
        }).pipe(Effect.orDie),
    })
    if (sequence === undefined) return yield* reject("Session control admission not proven")
    yield* target(sessionID)
    const held = yield* phase
    if (start !== false && !held) {
      if (action === "steer") execution.steer?.(sessionID, sequence)
      yield* execution.wake(sessionID)
    }
    return { ...base, created: create, accepted: true, messageID, wakeRequested: start !== false && !held, phase: held }
  })

  const result = yield* run.pipe(
    locks.withLock(JSON.stringify([callerID, requestID])),
    Effect.timeoutOption("20 seconds"),
  )
  if (Option.isSome(result)) return result.value
  // timeoutOption joins interruption before reading the durable outcome.
  const evidence = yield* read.pipe(
    Effect.timeoutOption("1 second"),
    Effect.catchDefect(() => Effect.succeed(Option.none())),
  )
  const row = Option.getOrUndefined(evidence)
  const fact = () => {
    if (Option.isNone(evidence)) return created ? "root created; input uncertain" : "uncertain"
    if (!row) return created ? "root created; input uncertain" : "absent"
    if (action === "cancel") return row.generation ? "cancel intent" : "no active execution"
    if (!row.message_id) return "root created; no input accepted"
    return create ? "root created; input durably accepted" : "input durably accepted"
  }
  const id = row?.session_id ?? created ?? input.sessionID
  return yield* reject(`Session control timed out: ${fact()}${id ? ` (${id})` : ""}. Retry with the same requestID.`)
})
