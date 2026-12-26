export * as SubagentTool from "./subagent.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Predicate, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { Job } from "../../job.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionSchema } from "../../session/schema.js"
import { SessionStore } from "../../session/store.js"
import { SubagentDepth } from "../../session/subagent-depth.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { Flag } from "../../flag.js"

export const name = "subagent"

// Cover the gap before the inbox or job is visible, including across plugin reloads.
const admitting = new Set<SessionSchema.ID>()

export const backgroundResult = (sessionID: SessionSchema.ID, join = false) => ({
  sessionID,
  status: "running" as const,
  output: [
    join
      ? `The subagent is working in the background (sessionID: ${sessionID}). You will receive a <background-result kind="subagent"> message when it goes idle.`
      : `The subagent is working in the background (sessionID: ${sessionID}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.`,
    "DO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.",
    "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
    "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
  ].join("\n"),
})

export const Input = Schema.Struct({
  agent: Schema.String.annotate({
    description:
      "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead.",
  }),
  description: Schema.String.annotate({ description: "A short 3-5 word label for the task, displayed to the user" }),
  prompt: Schema.String.annotate({ description: "The task for the subagent to perform" }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'Only on explicit user request. Use model_catalog for exact chat model IDs: "providerID/modelID" or "providerID/modelID#variant". Model alone uses its own default for this call.',
  }),
  variant: Schema.optionalKey(Schema.String).annotate({
    description: "Only on explicit user request. Overrides the suffix, agent or invoking assistant variant for this call.",
  }),
  sessionID: Schema.optionalKey(SessionSchema.ID).annotate({
    description: "Send a follow-up to an existing subagent, running or finished. Omit to start a new one.",
  }),
})

export const Output = Schema.Struct({
  sessionID: SessionSchema.ID,
  status: Schema.Literal("running"),
  output: Schema.String,
})
export const description = (join = false) =>
  [
    "Spawns an agent in a child session to work on the specified task.",
    join
      ? 'Subagents always run in the background: the call returns immediately with a sessionID, and you receive a `<background-result kind="subagent">` message when the child goes idle.'
      : 'Subagents always run in the background: the call returns immediately with a sessionID, and you receive a `<background-result kind="subagent">` message each time the child goes idle, including after later work.',
    "Keep working on non-overlapping tasks, or briefly tell the user what you launched and end your response. Do not sleep, poll, or proactively check on the child's progress.",
    "New child sessions start with fresh context, so include all relevant context and instructions when you don't pass a sessionID.",
    "Pass the returned sessionID to continue that specific child conversation. A follow-up to a running child joins its current run.",
  ].join("\n")

export const Plugin = {
  id: "opencode.tool.subagent",
  effect: Effect.fn("SubagentTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const jobs = yield* Job.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const flags = yield* Flag.Service
    const permission = yield* Permission.Service
    const models = yield* Model.Service
    const subagents = yield* SubagentJob.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: description(flags.current().subagent_join.enabled),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const parent = yield* sessions
                .get(context.sessionID)
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                  ),
                )
              const limit = yield* SubagentDepth.reached(parent, sessions, config).pipe(
                Effect.mapError(
                  (error) => new ToolFailure({ message: `Parent session not found: ${error.sessionID}`, error }),
                ),
              )
              if (limit !== undefined)
                return yield* new ToolFailure({
                  message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`,
                })
              const agent = yield* agents.resolve(input.agent)
              if (agent === undefined) return yield* new ToolFailure({ message: `Unknown agent: ${input.agent}` })
              if (agent.mode === "primary")
                return yield* new ToolFailure({ message: `Agent ${input.agent} cannot run as a subagent` })
              yield* permission
                .assert({
                  action: name,
                  resources: [agent.id],
                  save: [agent.id],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: `Subagent denied: ${agent.id}`, error })))

              const id = input.sessionID ?? SessionSchema.ID.create()
              const acquired = yield* Effect.acquireRelease(
                Effect.sync(() => {
                  if (admitting.has(id)) return false
                  admitting.add(id)
                  return true
                }),
                (owned) => Effect.sync(() => owned && admitting.delete(id)),
              )
              if (!acquired) return yield* new ToolFailure({ message: `Subagent ${id} is admitting another prompt.` })
              const existing =
                input.sessionID === undefined
                  ? undefined
                  : yield* sessions
                      .get(input.sessionID)
                      .pipe(
                        Effect.mapError(
                          (error) =>
                            new ToolFailure({ message: `Subagent session not found: ${input.sessionID}`, error }),
                        ),
                      )
              if (existing !== undefined && existing.parentID !== context.sessionID)
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is not a child of the current session`,
                })
              const assistant = input.model === undefined && !agent.model ? yield* sessions.message(context) : undefined
              const inherited = assistant?.type === "assistant" ? assistant.model : parent.model
              // Session reads normalize an omitted variant to "default", even for legacy children.
              const base =
                (inherited?.variant === "default" &&
                  parent.metadata?.["opencode.task.default"] !== JSON.stringify([parent.id, inherited.providerID, inherited.id])) ||
                inherited?.variant === "persistent"
              const source =
                input.model ??
                agent.model ??
                (base && inherited ? Model.Ref.make({ id: inherited.id, providerID: inherited.providerID }) : inherited)
              if (source === undefined) return yield* new ToolFailure({ message: "No invoking model for the child prompt" })
              // The runner can resolve inherited refs that are absent from discovery.
              const model =
                typeof source !== "string" && !agent.model && input.variant === undefined
                  ? source
                  : yield* Model.resolveRef(models, source, { variant: input.variant }).pipe(
                      Effect.mapError((error) => new ToolFailure({ message: error.reason })),
                    )
              const marker = model.variant === "default" ? JSON.stringify([id, model.providerID, model.id]) : undefined
              if (existing !== undefined) {
                const switched = existing.agent !== agent.id
                // Session creation copies parent metadata, not ownership of its named default.
                const stored = existing.metadata?.["opencode.task.default"]
                const previous =
                  existing.model && stored === JSON.stringify([id, existing.model.providerID, existing.model.id])
                    ? stored
                    : undefined
                const changed =
                  switched ||
                  existing.model?.providerID !== model.providerID ||
                  existing.model.id !== model.id ||
                  (existing.model.variant ?? "default") !== (model.variant ?? "default") ||
                  previous !== marker
                // Check pending before active: a drain can consume the inbox while we inspect it.
                if (changed) {
                  const pending = yield* sessions.inbox(existing.id).pipe(
                    Effect.mapError((error) => new ToolFailure({ message: `Cannot inspect subagent ${id}`, error })),
                  )
                  if (
                    pending.length ||
                    (yield* sessions.active).has(id) ||
                    (yield* jobs.get(id))?.status === "running" ||
                    (yield* store.listSuspended()).includes(id)
                  )
                    return yield* new ToolFailure({
                      message: `Subagent ${id} has unfinished work. Wait for it to finish before changing its agent, model or variant.`,
                    })
                }
                const metadata = { ...existing.metadata }
                if (marker === undefined) delete metadata["opencode.task.default"]
                else metadata["opencode.task.default"] = marker
                yield* Effect.all([
                  switched ? sessions.switchAgent({ sessionID: existing.id, agent: agent.id }) : Effect.void,
                  changed ? sessions.switchModel({ sessionID: existing.id, model }) : Effect.void,
                  previous === marker ? Effect.void : sessions.setMetadata({ sessionID: id, metadata }),
                ]).pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to switch subagent session: ${existing.id}`, error }),
                  ),
                )
              }

              const child =
                existing ??
                (yield* sessions
                  .create({
                    id,
                    parentID: context.sessionID,
                    metadata: {
                      ...parent.metadata,
                      "opencode.task.origin": JSON.stringify([context.sessionID, id]),
                      ...(marker ? { "opencode.task.default": marker } : {}),
                    },
                    title: input.description,
                    agent: agent.id,
                    model,
                  })
                  .pipe(
                    Effect.mapError(
                      (error) =>
                        new ToolFailure({
                          message:
                            error._tag === "Session.FolderNotFoundError"
                              ? error.message
                              : `Parent session not found: ${context.sessionID}`,
                          error,
                        }),
                    ),
                  ))

              // A child that is not draining yet must be admitted without waking: the job's resume
              // owns the start, so the period cannot run before its boundary is registered.
              const running =
                existing !== undefined &&
                ((yield* sessions.active).has(existing.id) || (yield* jobs.get(existing.id))?.status === "running")
              yield* context.progress({ sessionID: child.id, status: "running" })

              yield* sessions
                .prompt({
                  sessionID: child.id,
                  text:
                    existing === undefined
                      ? ["You are a subagent spawned by another session.", input.prompt].join("\n")
                      : input.prompt,
                  ...(running ? {} : { resume: false }),
                })
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to prompt subagent: ${child.id}`, error }),
                  ),
                )

              const recovery = {
                kind: "subagent" as const,
                parentSessionID: context.sessionID,
                childSessionID: child.id,
                agent: agent.name,
                description: input.description,
              }
              yield* subagents.start(recovery)
              return backgroundResult(child.id, flags.current().subagent_join.enabled)
            }).pipe(
              Effect.scoped,
              Effect.map((output) => ({
                output,
                content: output.output,
                metadata: { sessionID: output.sessionID, status: output.status },
              })),
            ),
        }),
      )
      .pipe(Effect.orDie)

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (event.tool !== name || !Predicate.isObject(event.input)) return
        if (event.input.sessionID !== "") return
        const input = { ...event.input }
        delete input.sessionID
        event.input = input
      }),
    )

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent)
        if (!selected) return
        const available = (yield* agents.list())
          .filter(
            (agent) =>
              agent.mode !== "primary" &&
              !agent.hidden &&
              Permission.evaluate(name, agent.id, selected.permissions).effect !== "deny",
          )
          .toSorted((a, b) => a.id.localeCompare(b.id))
        if (available.length === 0) return
        tool.description = [
          tool.description,
          "",
          "Available subagents:",
          ...available.map(
            (agent) =>
              `- ${agent.id}: ${agent.description ?? "This subagent should only be called when explicitly requested."}`,
          ),
        ].join("\n")
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}

/** A model a caller named as "providerID/modelID" or "providerID/modelID#variant", checked to be an available chat model. */
export const resolveModelRef = Effect.fn("SubagentTool.resolveModel")(function* (
  models: Model.Interface,
  input: string,
) {
  return yield* Model.resolveRef(models, input).pipe(
    Effect.mapError((error) => new ToolFailure({ message: error.reason })),
  )
})
