export * as SessionWatchTools from "./session-watch.js"

import { SystemPart, ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Session } from "@opencode/schema/session"
import { SessionEvent } from "@opencode/schema/session-event"
import { Effect, Schema, Stream } from "effect"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Environment } from "../../environment/index.js"
import { Permission } from "../../permission.js"
import { SessionStore } from "../../session/store.js"
import { SessionWatch } from "../../session/watch.js"
import { toolFailure } from "../runtime.js"

export const Plugin = {
  id: "opencode.tool.session-watch",
  effect: Effect.fn("SessionWatchTools.Plugin")(function* (ctx: Context) {
    const environment = yield* Environment.Service
    if (!environment.local || ctx.location.workspaceID !== undefined) return
    const permission = yield* Permission.Service
    const store = yield* SessionStore.Service
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const watches = SessionWatch.make<Session.ID>()
    const local = Effect.fnUntraced(function* (id: Session.ID) {
      const session = yield* store.get(id)
      return (
        session !== undefined &&
        session.parentID === undefined &&
        session.time.archived === undefined &&
        session.location.workspaceID === undefined &&
        session.location.directory === ctx.location.directory &&
        session.projectID === ctx.location.project.id
      )
    })

    const execution = SessionEvent.Execution
    yield* bus
      .subscribe([
        execution.Succeeded,
        execution.Failed,
        execution.Interrupted,
        SessionEvent.Moved,
        SessionEvent.Archived,
        SessionEvent.Deleted,
      ])
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            const id = event.data.sessionID
            const seq = event.durable.seq
            switch (event.type) {
              case execution.Succeeded.type:
                return watches.observe(id, seq, "completed")
              case execution.Failed.type:
                return watches.observe(id, seq, "failed")
              case execution.Interrupted.type:
                if (event.data.reason === "user") watches.observe(id, seq, "cancelled")
                return
              default:
                watches.invalidate(id)
            }
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )

    yield* ctx.session.hook("context", (event) =>
      Effect.gen(function* () {
        for (const watch of watches.list(event.sessionID)) {
          if (!watch.outcome) continue
          const allowed = yield* SessionWatch.allowed(permission, watch, event.agent).pipe(
            Effect.orElseSucceed(() => false),
          )
          if (!allowed || watch.agent !== event.agent || !(yield* local(watch.owner)) || !(yield* local(watch.target))) {
            watches.cancel(watch.owner, watch.id)
            continue
          }
          const notice = watches.take(watch)
          if (notice) event.system.push(SystemPart.make(notice))
        }
      }),
    )

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "session_watch",
          description:
            "Watch another independent session in this directory once, only when requested. Its next completion, failure or user stop is reported at your next normal model request. No wake or restart persistence.",
          input: Schema.Struct({ sessionID: Session.ID }),
          output: Schema.Struct({ watchID: Schema.String }),
          execute: ({ sessionID }, context) =>
            Effect.gen(function* () {
              const owner = context.sessionID
              if (!SessionWatch.valid(sessionID) || sessionID === owner || !(yield* local(owner)))
                return yield* new ToolFailure({ message: "Expected distinct local root sessions." })
              yield* permission.assert({
                action: "session_watch",
                resources: [sessionID],
                ...Permission.invocation(context),
              })
              if (!(yield* local(owner)) || !(yield* local(sessionID)))
                return yield* new ToolFailure({ message: "Session unavailable for watching." })
              const after = yield* Bus.latestSequence(database.db, sessionID)
              const watch = watches.add({ owner, target: sessionID, after, agent: context.agent })
              if (!watch) return yield* new ToolFailure({ message: "Session watch limit reached." })
              return { output: { watchID: watch.id }, content: `Watching ${sessionID} once: ${watch.id}` }
            }).pipe(Effect.mapError(toolFailure("Cannot watch session"))),
        })
        editor.add({
          name: "session_watch_manage",
          description: "List this session's pending watches or cancel one by watchID. Never stops the watched session.",
          input: Schema.Struct({
            action: Schema.Literals(["list", "cancel"]),
            watchID: Schema.optionalKey(Schema.String),
          }),
          output: Schema.Struct({
            cancelled: Schema.Boolean,
            pending: Schema.Array(Schema.Struct({ watchID: Schema.String, sessionID: Session.ID })),
          }),
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "session_watch_manage",
                resources: input.action === "cancel" ? ["cancel", "list"] : ["list"],
                ...Permission.invocation(context),
              })
              const owner = context.sessionID
              if (!(yield* local(owner))) return yield* new ToolFailure({ message: "Session unavailable." })
              if (input.action === "cancel" && !input.watchID)
                return yield* new ToolFailure({ message: "Missing watchID." })
              const output = watches.manage(owner, input.action === "cancel" ? input.watchID : undefined)
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(toolFailure("Cannot manage session watches"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
