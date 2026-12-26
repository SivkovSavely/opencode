export * as SessionControl from "./session-control.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import { Agent } from "../../agent.js"
import { Location } from "../../location.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionMessage } from "../../session/message.js"
import { toolFailure } from "../runtime.js"
import { boundedMessageID, preview, requests } from "./session-control-policy.js"

export const name = "session_control"
export const originKey = "sessionOrigin"
export const prompt = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32_768))
export const title = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
export const Input = Schema.Struct({
  action: Schema.Literals(["create", "prompt", "send", "steer", "cancel", "status", "read"]),
  sessionID: Schema.optionalKey(Session.ID),
  title: Schema.optionalKey(title),
  directory: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  variant: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(prompt),
  start: Schema.optionalKey(Schema.Boolean),
  requestID: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  before: Schema.optionalKey(SessionMessage.ID),
})

export const Output = Schema.Struct({
  sessionID: Session.ID,
  state: Schema.Literals(["created", "accepted", "interrupt-requested", "inactive", "status", "read"]),
  active: Schema.optionalKey(Schema.Boolean),
  outcome: Schema.optionalKey(Schema.String),
  messages: Schema.optionalKey(Schema.Array(Schema.Struct({ id: SessionMessage.ID, type: Schema.String, text: Schema.String }))),
  before: Schema.optionalKey(SessionMessage.ID),
})

const unavailable = () => new ToolFailure({ message: "Independent session unavailable" })

export const make = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const agents = yield* Agent.Service
  const models = yield* Model.Service
  // A reserved create must replay even if the caller or catalog changes.
  const selections = new Set<string>()
  const location = yield* Location.Service
  const permission = yield* Permission.Service
  const reserve = requests<typeof Output.Type>()

  const root = Effect.fnUntraced(function* (id: Session.ID, agent: Agent.ID) {
    const session = yield* sessions.get(id).pipe(Effect.mapError(unavailable))
    // History still includes the hidden tail, and prompting would commit its deletion along with pending work.
    if (
      session.revert !== undefined ||
      session.parentID !== undefined || session.time.archived !== undefined || session.permissions?.length ||
      session.location.workspaceID !== undefined || session.location.directory !== location.directory ||
      session.projectID !== location.project.id || session.metadata !== undefined
    ) return yield* unavailable()
    const selected = yield* agents.resolve(session.agent)
    if (!selected || selected.hidden || selected.mode === "subagent" || selected.id !== agent) return yield* unavailable()
    return session
  })

  const run = Effect.fnUntraced(function* (
    input: typeof Input.Type,
    context: Tool.Context,
  ): Effect.fn.Return<typeof Output.Type, ToolFailure> {
    const action = input.action === "send" ? "prompt" : input.action
    const create = action === "create"
    const observe = action === "status" || action === "read"
    const id = input.sessionID ?? context.sessionID
    if (context.automation || location.workspaceID !== undefined || !/^ses[a-zA-Z0-9_-]{1,128}$/.test(id))
      return yield* unavailable()
    if (create ? input.sessionID !== undefined : id === context.sessionID) return yield* unavailable()
    if (input.agent !== undefined) return yield* new ToolFailure({ message: "Cannot override agent" })
    const override = input.model !== undefined || input.variant !== undefined
    if (
      (!create && override) ||
      (!create && (input.title !== undefined || input.start !== undefined || input.directory !== undefined)) ||
      (input.directory !== undefined && input.directory !== "." && input.directory !== location.directory) ||
      (action !== "read" && (input.limit !== undefined || input.before !== undefined)) ||
      (observe && input.requestID !== undefined) || input.requestID?.trim() === "" ||
      ((observe || action === "cancel") && input.prompt !== undefined) ||
      ((action === "prompt" || action === "steer" || input.start) && !input.prompt) || input.prompt?.trim() === ""
    ) return yield* new ToolFailure({ message: "Invalid session control options" })

    yield* permission.assert({
      action: name,
      resources: [`${action}:${id}`],
      ...Permission.invocation(context),
    }).pipe(Effect.mapError(toolFailure("Session control denied")))
    const from = yield* root(context.sessionID, context.agent)
    const target = create ? from : yield* root(id, context.agent)
    if (action === "status") {
      return {
        sessionID: id,
        state: "status" as const,
        active: (yield* sessions.active).has(id),
        ...(target.outcome === undefined ? {} : { outcome: target.outcome }),
      }
    }
    if (action === "read") {
      if (input.before !== undefined && !boundedMessageID(input.before)) return yield* unavailable()
      const limit = input.limit ?? 10
      const rows = yield* sessions.messagesWithRefs({
        sessionID: id,
        limit: limit + 1,
        order: "desc",
        ...(input.before === undefined ? {} : { cursor: { id: input.before, direction: "next" as const } }),
      }).pipe(Effect.mapError(unavailable))
      const page = rows.slice(0, limit)
      if (page.some((row) => !boundedMessageID(row.id))) return yield* unavailable()
      const messages = page.map((row) => ({
        id: row.id,
        type: row.type,
        text: row.type === "assistant" ? preview(row.content) : row.type === "user" ? row.text.slice(0, 512) : "",
      }))
      return { sessionID: id, state: "read" as const, messages, ...(rows.length > limit ? { before: rows[limit - 1].id } : {}) }
    }

    const key = JSON.stringify(input.requestID === undefined ? [context.messageID, context.id] : [input.requestID])
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([action, id, context.agent, input.title, input.prompt, input.start, input.directory,
        input.model, input.variant]))
      .digest("hex")
    const selection = JSON.stringify([from.id, key])
    let model = from.model
    if (override && !selections.has(selection)) {
      const ref = input.model ?? from.model
      if (!ref) return yield* new ToolFailure({ message: "Variant requires a model when the caller has none" })
      model = yield* Model.resolveRef(models, ref, input.variant === undefined ? {} : { variant: input.variant }).pipe(
        Effect.mapError((error) => new ToolFailure({ message: error.reason })),
      )
    }
    const request = reserve(from.id, key, fingerprint)
    if (request.type === "retry") {
      if (create) yield* root(request.result.sessionID, context.agent)
      return request.result
    }
    if (request.type !== "new") return yield* new ToolFailure({ message: `Session request ${request.type}` })
    if (override) selections.add(selection)
    const finish = (sessionID: Session.ID, state: typeof Output.Type["state"]) => {
      const result = { sessionID, state }
      request.complete(result)
      return result
    }
    if (action === "cancel") {
      const interrupted = yield* sessions.interrupt(id)
      return finish(id, interrupted ? "interrupt-requested" : "inactive")
    }
    const session = create
      ? yield* sessions.create({
          location: from.location,
          agent: context.agent,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(model === undefined ? {} : { model }),
        }).pipe(Effect.mapError(unavailable))
      : target
    if (create) yield* root(session.id, context.agent)
    if (input.prompt === undefined) return finish(session.id, "created")
    yield* sessions.prompt({
      sessionID: session.id,
      text: input.prompt,
      delivery: action === "steer" ? "steer" : "queue",
      resume: input.start !== false,
      metadata: { [originKey]: { sessionID: from.id } },
    }).pipe(Effect.mapError(() => new ToolFailure({ message: `Admission uncertain for ${session.id}` })))
    return finish(session.id, "accepted")
  })
  return { run, directory: location.directory }
})
