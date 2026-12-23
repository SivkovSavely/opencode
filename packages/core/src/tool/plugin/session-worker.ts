export * as SessionWorkerTools from "./session-worker.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Automation } from "@opencode/schema/automation"
import { asc, eq } from "drizzle-orm"
import { Clock, Effect, Schema } from "effect"
import { Bus } from "../../bus.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Config } from "../../config.js"
import { Database } from "../../database/database.js"
import { Environment } from "../../environment/index.js"
import { Job } from "../../job.js"
import { JobTable } from "../../job/sql.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionEvent } from "../../session/event.js"
import { SessionExecution } from "../../session/execution.js"
import { SessionMessage } from "../../session/message.js"
import { SessionInboxTable } from "../../session/sql.js"
import { SubagentDepth } from "../../session/subagent-depth.js"
import { toolFailure } from "../runtime.js"
import { delivery, linked, observations, owned } from "../session-worker.js"
import { boundedMessageID } from "./session-control-policy.js"

const name = "session_worker"
const Input = Schema.Struct({
  action: Schema.Literals(["status", "nudge", "steer"]),
  sessionID: Session.ID.check(Schema.isPattern(/^ses_[a-zA-Z0-9_-]{1,124}$/u)),
  job: Schema.optionalKey(SessionMessage.ID.check(Schema.isMaxLength(128))),
  version: Schema.optionalKey(Schema.Number),
  expiresAt: Schema.optionalKey(Schema.Number),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
})
const Output = Schema.Struct({
  active: Schema.Boolean,
  job: Schema.NullOr(SessionMessage.ID),
  version: Schema.Number,
  head: Schema.NullOr(SessionMessage.ID),
  expiresAt: Schema.Number,
  admitted: Schema.optionalKey(SessionMessage.ID),
})

const unavailable = () => new ToolFailure({ message: "Worker unavailable" })
const stale = () => new ToolFailure({ message: "Invalid instruction or worker state changed. Get fresh status." })

export const Plugin = {
  id: "opencode.tool.session-worker",
  effect: Effect.fn("SessionWorkerTools.Plugin")(function* (ctx: Context) {
    const environment = yield* Environment.Service
    if (!environment.local) return
    const database = yield* Database.Service
    const db = database.db
    const location = yield* Location.Service
    const permission = yield* Permission.Service
    const sessions = yield* Session.Service
    const execution = yield* SessionExecution.Service
    const observe = observations()
    const jobs = yield* Job.Service
    const config = yield* Config.Service
    const bus = yield* Bus.Service

    const target = Effect.fnUntraced(function* (caller: Session.ID, id: Session.ID) {
      const parent = yield* sessions.get(caller)
      const child = yield* sessions.get(id)
      if (!owned(parent, child, location.directory) || child.revert || !child.agent) return yield* unavailable()
      for (const session of [parent, child]) {
        if (Automation.isRunSession(session.id) || CodeModeAgents.isStopping(session.id)) return yield* unavailable()
        if (CodeModeAgents.sessionMarker(session.id, session.metadata) !== undefined) return yield* unavailable()
      }
      return { parent, agent: child.agent }
    })

    const running = Effect.fnUntraced(function* (caller: Session.ID, id: Session.ID) {
      const job = yield* jobs.get(id)
      if (job?.type !== "subagent" || job.status !== "running" || !job.notificationID) return null
      const row = yield* db
        .select({
          id: JobTable.id,
          parent: JobTable.session_id,
          child: JobTable.child_session_id,
          kind: JobTable.kind,
          status: JobTable.status,
        })
        .from(JobTable)
        .where(eq(JobTable.notification_id, job.notificationID))
        .get()
        .pipe(Effect.orDie)
      return row && linked(row, caller, id) ? job.notificationID : null
    })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name,
          options: { codemode: false },
          description: [
            "Coordinate a direct Task child. Do not poll. Get status before sending an instruction.",
            "Only when active with a job and null head, pass back job, version and expiresAt with text (1-2000 characters).",
            "Nudge queues for idle; steer targets the next step boundary. Admission is not delivery. Never wakes idle workers.",
          ].join(" "),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const caller = context.sessionID
              const id = input.sessionID
              const resource = `${input.action}:${id}`
              yield* permission.assert({
                action: name,
                resources: [resource],
                save: [resource],
                ...Permission.invocation(context),
              })
              const initial = yield* target(caller, id)
              yield* permission.assert({
                action: "subagent",
                resources: [initial.agent],
                save: [initial.agent],
                ...Permission.invocation(context),
              })
              const current = yield* target(caller, id)
              if (current.agent !== initial.agent) return yield* unavailable()
              if ((yield* SubagentDepth.reached(current.parent, sessions, config)) !== undefined) return yield* unavailable()
              const version = yield* Bus.latestSequence(db, id)
              const pending = yield* db
                .select({ id: SessionInboxTable.id })
                .from(SessionInboxTable)
                .where(eq(SessionInboxTable.session_id, id))
                .orderBy(asc(SessionInboxTable.enqueued_seq))
                .limit(1)
                .get()
                .pipe(Effect.orDie)
              if (pending && !boundedMessageID(pending.id)) return yield* unavailable()
              const inspect = Effect.gen(function* () {
                const job = yield* running(caller, id)
                const generation = yield* jobs.currentGeneration(id)
                const drain = yield* (execution.drainIdentity?.(id) ?? Effect.succeed(undefined))
                const now = yield* Clock.currentTimeMillis
                const state = observe(
                  { caller, drain, generation, job, version, head: pending?.id ?? null },
                  input.action === "status",
                  now,
                )
                return { state, mode: delivery(input, state, now) }
              })
              const { state, mode } = yield* inspect
              if (input.action === "status") return { output: state, content: JSON.stringify(state) }
              if (!mode) return yield* stale()
              const inboxID = SessionMessage.ID.create()
              yield* bus.publish(
                SessionEvent.InboxEnqueued,
                {
                  sessionID: id,
                  inboxID,
                  item: {
                    type: "synthetic",
                    delivery: mode,
                    payload: { text: `[Parent worker instruction]\n${input.text}` },
                  },
                },
                {
                  // Projectors already inserted our row. A competing event changes seq and rolls us back.
                  commit: (seq) => Effect.gen(function* () {
                    if (seq !== version + 1 || (yield* target(caller, id)).agent !== current.agent) return yield* stale()
                    if ((yield* inspect).mode !== mode) return yield* stale()
                  }),
                },
              )
              const output = { ...state, admitted: inboxID, head: inboxID, version: version + 1, expiresAt: 0 }
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(toolFailure("Worker unavailable"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
