export * as SessionWatchTool from "./session-watch.js"

import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Tool } from "@opencode/schema/tool"
import { FSUtil } from "@opencode/util/fs-util"
import { and, eq } from "drizzle-orm"
import { Effect, Schema, type Scope } from "effect"
import { Database } from "../../database/database.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { ManagedCommand } from "../../managed-command.js"
import { ManagedProfile } from "../../managed-profile.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionExecutionStore } from "../../session/execution/store.js"
import { SessionStore } from "../../session/store.js"
import { SessionWatch } from "../../session/watch.js"
import { SessionWatchAccess } from "../../session/watch-access.js"
import { SessionWatchTable } from "../../session/watch.sql.js"

const text = (max: number) => Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max)))
const Watch = Schema.Struct({
  sessionID: Session.ID,
  destinationID: Schema.optionalKey(Session.ID),
  events: Schema.optionalKey(
    Schema.Array(Schema.Literals(["completed", "failed", "cancelled", "idle"])).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(4),
    ),
  ),
  mode: Schema.optionalKey(Schema.Literals(["once", "persistent"])),
  delivery: Schema.optionalKey(Schema.Literals(["auto", "record"])),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 128 }))),
  requestID: text(128),
})
const Manage = Schema.Struct({
  action: Schema.Literals(["list", "inspect", "cancel"]),
  watchID: text(160),
  after: text(160),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 128 }))),
})
const fail = (message: string) => Effect.fail(new Error(message))
function visible({ scope, request_id, ...watch }: typeof SessionWatchTable.$inferSelect) {
  return watch
}
const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.timeout("20 seconds"))

type Services =
  | Location.Service
  | LocationServiceMap.Service
  | FSUtil.Service
  | Permission.Service
  | SessionStore.Service
  | Database.Service
  | Scope.Scope

export const Plugin: { id: string; effect: (ctx: Context) => Effect.Effect<void, never, Services> } = {
  id: "opencode.tool.session-watch",
  effect: Effect.fn("SessionWatchTool.Plugin")(function* (ctx: Context) {
    if ((yield* ManagedProfile.Policy).enabled) return
    const location = yield* Location.Service
    const locations = yield* LocationServiceMap.Service
    const fs = yield* FSUtil.Service
    const permission = yield* Permission.Service
    const store = yield* SessionStore.Service
    const db = (yield* Database.Service).db
    const load = Effect.fnUntraced(function* (id: Session.ID) {
      const session = yield* bounded(store.get(id))
      if (!session || session.time.archived) return yield* fail("Session unavailable or archived")
      if (session.location.workspaceID !== undefined) return yield* fail("Session watches require local placement")
      if (process.platform !== "win32" && session.location.directory.includes("\\"))
        return yield* fail("Cannot authorize POSIX paths containing a backslash")
      return session
    })
    const execute = (input: typeof Watch.Type | typeof Manage.Type, context: Tool.Context) =>
      Effect.gen(function* () {
        if ((yield* ManagedProfile.Policy).enabled) return yield* fail("Session watches unavailable in managed mode")
        const ownerID = context.sessionID
        const tracked = Effect.gen(function* () {
          if ("action" in input && input.action !== "cancel") return
          const permit = yield* ManagedCommand.Current
          if (!permit || permit.session_id !== ownerID || !(yield* bounded(SessionExecutionStore.valid(db, permit))))
            return yield* fail("Session mutation requires the original tracked execution")
        })
        yield* tracked
        const caller = yield* load(ownerID)
        if (
          location.workspaceID !== undefined ||
          caller.location.directory !== location.directory ||
          caller.projectID !== location.project.id
        )
          return yield* fail("Caller outside active Location")
        const placement = (session: Session.Info) => ({
          sessionID: session.id,
          projectID: session.projectID,
          directory: session.location.directory,
        })
        const sessions = new Map([[ownerID, caller]])
        const permissions: { action: string; resource: string }[] = []
        const approve = Effect.fnUntraced(function* (id: Session.ID, action: string) {
          const target = sessions.get(id) ?? (yield* load(id))
          sessions.set(id, target)
          const directory = target.location.directory
          for (const rule of SessionWatchAccess.resources(placement(caller), placement(target), action)) {
            permissions.push(rule)
            yield* permission.assert({
              ...Permission.invocation(context),
              action: rule.action,
              resources: [rule.resource],
              save: /[*?]/.test(directory) ? undefined : [rule.resource],
              metadata: { action, directory, sessionID: id },
            })
          }
        })
        if ("action" in input) {
          yield* approve(ownerID, input.action)
          if (input.action !== "list") {
            if (!input.watchID) return yield* fail("watchID is required for inspect/cancel")
            const [watch] = yield* bounded(
              db
                .select({ source: SessionWatchTable.source_id, destination: SessionWatchTable.destination_id })
                .from(SessionWatchTable)
                .where(and(eq(SessionWatchTable.owner_id, ownerID), eq(SessionWatchTable.id, input.watchID)))
                .limit(1),
            )
            if (!watch) return yield* fail("Watch not found")
            // Owners can revoke a watch even after either endpoint disappears.
            if (input.action === "inspect") {
              for (const id of [watch.source, watch.destination]) if (id !== ownerID) yield* approve(id, input.action)
            }
          }
        } else {
          yield* approve(input.sessionID, "observe")
          yield* approve(input.destinationID ?? ownerID, "deliver")
        }
        yield* bounded(
          Effect.gen(function* () {
            for (const target of sessions.values()) {
              const directory = target.location.directory
              if (!(yield* fs.isDir(directory)) || (yield* Effect.tryPromise(() => realpath(directory))) !== directory)
                return yield* fail("Target directory unavailable or changed")
              const services = yield* locations.contextEffect(Location.Ref.make({ directory }))
              const routed = yield* Location.Service.pipe(Effect.provide(services))
              if (
                routed.directory !== directory ||
                routed.workspaceID !== undefined ||
                routed.project.id !== target.projectID
              )
                return yield* fail("Target Location changed")
            }
            // Recheck all placements after the last permission prompt and Location resolution.
            for (const previous of sessions.values()) {
              const current = yield* load(previous.id)
              if (
                current.projectID !== previous.projectID ||
                current.location.directory !== previous.location.directory
              )
                return yield* fail("Session placement changed after approval")
            }
            yield* tracked
          }),
        )
        if ("action" in input) {
          const page = yield* bounded(SessionWatch.manage(db, { ...input, ownerID }))
          if (page.watches) return { output: { watches: page.watches.map(visible), next: page.watches.at(-1)?.id } }
          return { output: { watch: visible(page.watch), notices: page.notices, next: page.notices?.at(-1)?.id } }
        }
        const scope = JSON.stringify({
          agent: context.agent,
          scopes: Array.from(sessions.values(), placement),
          permissions,
        })
        const watch = yield* bounded(
          SessionWatch.create(db, {
            ...input,
            ownerID,
            destinationID: input.destinationID ?? ownerID,
            requestID: createHash("sha256")
              .update(JSON.stringify(input.requestID ?? [context.messageID, context.id]))
              .digest("hex"),
            scope,
          }),
        )
        return { output: visible(watch) }
      }).pipe(
        Effect.scoped,
        Effect.mapError(
          (error) => new ToolFailure({ message: error instanceof Error ? error.message : String(error), error }),
        ),
      )

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "session_watch",
          options: { codemode: false },
          input: Watch,
          output: Schema.Unknown,
          description:
            "Watch a current or future execution without replaying history. Defaults: completed/failed/cancelled, once, auto delivery to you. Add idle explicitly. Persistent limit defaults to 32 (1-128). Record never queues input. Auto queues a notification for a runnable destination; acceptance is not delivery. No self edges or automatic cycles. Retry with the same requestID and arguments.",
          execute,
        })
        editor.add({
          name: "session_watch_manage",
          options: { codemode: false },
          input: Manage,
          output: Schema.Unknown,
          description:
            "List your watches, inspect delivery history by watchID, or cancel pending and future deliveries. Cancellation does not retract accepted input. Use next as after for pagination.",
          execute,
        })
      })
      .pipe(Effect.orDie)
  }),
}
