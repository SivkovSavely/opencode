export * as SessionControlTool from "./session-control.js"

import { realpath } from "node:fs/promises"
import path from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "../../session.js"
import { SessionControl } from "../../session/control.js"
import { SessionExecution } from "../../session/execution.js"
import { SessionInbox } from "../../session/inbox.js"
import { FSUtil } from "@opencode/util/fs-util"
import { sql } from "drizzle-orm"
import { Context, Effect, Schema } from "effect"
import { Database } from "../../database/database.js"
import { Location } from "../../location.js"
import { LocationServiceMap } from "../../location-service-map.js"
import { ManagedCommand } from "../../managed-command.js"
import { ManagedProfile } from "../../managed-profile.js"
import { Permission } from "../../permission.js"
import { SessionExecutionStore } from "../../session/execution/store.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSearch } from "../../session/search.js"
import { SessionStore } from "../../session/store.js"

const text = (max: number) => Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max)))
const Input = Schema.Struct({
  action: Schema.Literals(["create", "prompt", "steer", "cancel", "read", "status"]),
  sessionID: Schema.optionalKey(Session.ID),
  directory: text(4096),
  title: text(256),
  agent: text(128),
  model: text(256),
  variant: text(128),
  prompt: text(32000),
  start: Schema.optionalKey(Schema.Boolean),
  requestID: text(128),
  before: Schema.optionalKey(SessionMessage.ID.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
})

const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.timeout("20 seconds"))
const fail = (message: string) => Effect.fail(new Error(message))
// Permission matching treats backslashes as separators even when POSIX filenames contain them literally.
const ambiguous = (directory: string) => process.platform !== "win32" && directory.includes("\\")

export const Plugin = {
  id: "opencode.tool.session-control",
  effect: Effect.fn("SessionControlTool.Plugin")(function* (ctx: PluginContext) {
    if ((yield* ManagedProfile.Policy).enabled) return
    const location = yield* Location.Service
    const locations = yield* LocationServiceMap.Service
    const fs = yield* FSUtil.Service
    const permission = yield* Permission.Service
    const store = yield* SessionStore.Service
    const search = yield* SessionSearch.Service
    const db = (yield* Database.Service).db
    const globals = Context.pick(
      Database.Service,
      Session.Service,
      SessionExecution.Service,
      SessionInbox.Service,
      SessionStore.Service,
      FSUtil.Service,
    )(
      yield* Effect.context<
        | Database.Service
        | Session.Service
        | SessionExecution.Service
        | SessionInbox.Service
        | SessionStore.Service
        | FSUtil.Service
      >(),
    )
    const load = Effect.fnUntraced(function* (id: Session.ID) {
      const session = yield* bounded(store.get(id))
      if (!session || session.time.archived) return yield* fail("Session unavailable or archived")
      if (session.location.workspaceID !== undefined) return yield* fail("Session control requires local placement")
      return session
    })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "session_control",
          options: { codemode: false },
          input: Input,
          output: Schema.Unknown,
          description:
            "Control independent local sessions. Create a draft or supply prompt to enqueue and wake (start=false suppresses wake). Model: provider/model#variant; explicit variant overrides suffix. Prompt queues in order; steer requests safe-boundary input. Cancel only the recorded execution, never yourself. Status shows execution separately. Read newest first (default 10, max 20; pass next as before). Retry mutations with the same original requestID and arguments; without one a new call may duplicate work.",
          execute: (input, context) =>
            Effect.gen(function* () {
              if ((yield* ManagedProfile.Policy).enabled)
                return yield* fail("Session control unavailable in managed mode")
              const action = input.action
              if (action === "create" && input.sessionID !== undefined)
                return yield* fail("create does not accept sessionID")
              if (action !== "create" && !input.sessionID) return yield* fail("sessionID is required")
              if (action !== "create" && (input.directory || input.title || input.start !== undefined))
                return yield* fail("directory, title and start are creation options only")
              if ((action === "prompt" || action === "steer" || input.start) && !input.prompt)
                return yield* fail("prompt is required")
              if (action === "cancel" && input.sessionID === context.sessionID)
                return yield* fail("A controller cannot cancel itself")
              if (action !== "read" && (input.limit !== undefined || input.before !== undefined))
                return yield* fail("before and limit require read")
              const tracked = Effect.gen(function* () {
                if (action === "read" || action === "status") return
                const permit = yield* ManagedCommand.Current
                if (
                  !permit ||
                  permit.session_id !== context.sessionID ||
                  !(yield* bounded(SessionExecutionStore.valid(db, permit)))
                )
                  return yield* fail("Session mutation requires the original tracked execution")
              })
              yield* tracked
              const caller = yield* load(context.sessionID)
              if (
                location.workspaceID !== undefined ||
                caller.location.directory !== location.directory ||
                caller.projectID !== location.project.id
              )
                return yield* fail("Caller outside active Location")
              const target = input.sessionID ? yield* load(input.sessionID) : caller
              if ([location.directory, target.location.directory, input.directory ?? ""].some(ambiguous))
                return yield* fail("Session control cannot authorize POSIX paths containing a backslash")
              const ask = (actionName: string, resource: string, directory: string) =>
                permission.assert({
                  action: actionName,
                  resources: [resource],
                  // Permission patterns cannot escape literal wildcards. Only the external /* suffix is intentional.
                  save: /[*?]/.test(directory) ? undefined : [resource],
                  sessionID: caller.id,
                  agent: context.agent,
                  source: { type: "tool", messageID: context.messageID, id: context.id },
                  metadata: { action, directory, sessionID: input.sessionID },
                })
              const external = (directory: string) =>
                ask("external_directory", `${directory.replaceAll("\\", "/").replace(/\/$/, "")}/*`, directory)
              if (target.location.directory !== location.directory || target.projectID !== caller.projectID)
                yield* external(target.location.directory)
              yield* ask(
                "session_control",
                `${action}:${target.id}:${target.projectID}:${target.location.directory}:local`,
                target.location.directory,
              )
              const directory = input.directory
                ? AbsolutePath.make(
                    yield* bounded(
                      Effect.tryPromise(() => realpath(path.resolve(location.directory, input.directory ?? ""))),
                    ),
                  )
                : target.location.directory
              if (action === "create" && directory !== location.directory) {
                if (ambiguous(directory))
                  return yield* fail("Session control cannot authorize POSIX paths containing a backslash")
                yield* external(directory)
                yield* ask("session_control", `create:${directory}`, directory)
              }
              const check = Effect.gen(function* () {
                if (
                  !(yield* fs.isDir(directory)) ||
                  (yield* Effect.tryPromise(() => realpath(directory))) !== directory
                )
                  return yield* fail("Target directory unavailable or changed")
                for (const previous of new Set([caller, target])) {
                  const current = yield* load(previous.id)
                  if (
                    current.projectID !== previous.projectID ||
                    current.location.directory !== previous.location.directory
                  )
                    return yield* fail("Session placement changed after approval")
                }
                yield* tracked
              })
              yield* bounded(check)
              const services = yield* bounded(locations.contextEffect(Location.Ref.make({ directory })))
              const routed = yield* Location.Service.pipe(Effect.provide(services))
              if (
                routed.directory !== directory ||
                routed.workspaceID !== undefined ||
                (action !== "create" && routed.project.id !== target.projectID)
              )
                return yield* fail("Target Location changed")
              if (action === "create")
                yield* ask("session_control", `create:${routed.project.id}:${directory}:local`, directory)
              yield* bounded(check)
              if (action === "read") {
                const page = yield* bounded(
                  search.read({
                    sessionID: target.id,
                    messageID: input.before,
                    direction: "before",
                    limit: input.limit ?? 10,
                    full: true,
                  }),
                )
                return { output: preview(target.id, page) }
              }
              if (action === "status") return { output: yield* bounded(status(db, target)) }
              // The mutation owner joins interruption and reconciles evidence on its own deadline.
              const output = yield* SessionControl.mutate({
                callerID: caller.id,
                requestID: input.requestID ?? JSON.stringify([context.messageID, context.id]),
                action,
                sessionID: input.sessionID,
                title: input.title,
                start: input.start,
                prompt: input.prompt,
                agent: input.agent,
                model: input.model,
                variant: input.variant,
              }).pipe(
                Effect.provide(services),
                Effect.provide(globals),
                Effect.mapError((error) =>
                  !input.requestID && error.message.startsWith("Session control timed out")
                    ? new Error(
                        error.message.replace(
                          "Retry with the same requestID.",
                          "No requestID supplied. A new call may duplicate work; check the target first.",
                        ),
                      )
                    : error,
                ),
              )
              return { output }
            }).pipe(
              Effect.scoped,
              Effect.mapError(
                (error) => new ToolFailure({ message: error instanceof Error ? error.message : String(error), error }),
              ),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}

function preview(sessionID: Session.ID, page: SessionSearch.ReadOutput) {
  let remaining = 24000
  const clip = (value?: string) => {
    const text = value?.slice(0, Math.min(remaining, 2000))
    remaining -= text?.length ?? 0
    return text
  }
  const items = page.messages.toReversed().map((message) => ({
    id: message.messageID,
    role: message.type,
    time: message.time,
    text: clip(message.text),
    calls: message.calls
      ?.slice(0, 16)
      .map((call) =>
        typeof call === "string"
          ? clip(call)
          : { name: call.name.slice(0, 128), status: call.status, output: clip(call.output), error: clip(call.error) },
      ),
  }))
  return { sessionID, next: page.older, more: !!page.older, bounded: true, items }
}

const status = Effect.fnUntraced(function* (db: Database.Interface["db"], target: Session.Info) {
  const execution = yield* db.get(
    sql`select id, state, desired_active as desiredActive, fence, prepared, substr(reason,1,1000) as reason from session_execution where session_id = ${target.id}`,
  )
  const queue =
    yield* db.get(sql`select coalesce((select paused from session_queue_control where session_id = ${target.id}),0) as paused,
    coalesce((select blocked from session_queue_control where session_id = ${target.id}),0) as blocked,
    count(*) as pending from session_queue_entry where session_id = ${target.id} and state in ('pending','claimed','uncertain')`)
  return {
    sessionID: target.id,
    title: target.title?.slice(0, 256),
    parentID: target.parentID,
    directory: target.location.directory,
    projectID: target.projectID,
    agent: target.agent,
    model: target.model,
    outcome: target.outcome,
    execution: execution ?? null,
    queue,
  }
})
