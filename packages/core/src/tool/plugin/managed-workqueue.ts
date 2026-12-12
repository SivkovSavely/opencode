export * as ManagedWorkQueueTool from "./managed-workqueue.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import { Context, Effect, Schema } from "effect"
import type { JsonSchema } from "effect"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Location } from "../../location.js"
import { ManagedAccess } from "../../managed-access.js"
import { ManagedCommand } from "../../managed-command.js"
import { ManagedProfile } from "../../managed-profile.js"
import { ManagedWorkspace } from "../../managed-workspace.js"
import { Permission } from "../../permission.js"
import { SessionChild } from "../../session/child.js"
import { SessionStore } from "../../session/store.js"
import { ManagedTool } from "../managed.js"

export const OperatorPolicy = Context.Reference<string | undefined>("@opencode/ManagedWorkQueue/OperatorPolicy", {
  defaultValue: () => ManagedProfile.workQueueEnvironment,
})

const Output = Schema.Struct({
  project: Schema.String,
  commandID: Schema.String,
  confirmation: Schema.Literals(["confirmed", "unknown"]),
  cleanup: Schema.Literals(["confirmed", "failed"]),
  dispatched: Schema.Boolean,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
})

export const Plugin = {
  id: "opencode.tool.managed-workqueue",
  effect: Effect.fn("ManagedWorkQueueTool.Plugin")(function* (ctx: PluginContext) {
    const profile = yield* ManagedProfile.Policy
    const raw = yield* OperatorPolicy
    if (!profile.enabled || raw === undefined) return
    const { ManagedWorkQueue } = yield* Effect.promise(() => import("../../mcp/managed-workqueue.js"))
    const workspace = yield* ManagedWorkspace.Policy
    const policy = yield* Effect.tryPromise(() => ManagedWorkQueue.loadPolicy(raw, profile.enabled, workspace)).pipe(
      Effect.catch(() =>
        Effect.logWarning("Invalid managed WorkQueue launch policy; tools disabled").pipe(Effect.as(undefined)),
      ),
    )
    if (!policy) return
    const location = yield* Location.Service
    const discovered = yield* Effect.tryPromise(() => ManagedWorkQueue.discover(policy, location.directory)).pipe(
      Effect.catch(() =>
        Effect.logWarning("Managed WorkQueue catalog unavailable; tools disabled").pipe(Effect.as([])),
      ),
    )
    if (!discovered.length) return
    const permission = yield* Permission.Service
    const readonlyNames = yield* ManagedAccess.Policy
    const agents = yield* Agent.Service
    const store = yield* SessionStore.Service
    const commands = yield* ManagedCommand.Service
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const children = yield* SessionChild.make(db, store, bus)

    const ceiling = (name: string | undefined, context: ManagedTool.Authority) =>
      Effect.gen(function* () {
        let session = yield* store.get(context.sessionID)
        let agentID = context.agent
        const seen = new Set<string>()
        while (session) {
          if (seen.has(session.id)) return yield* Effect.fail(new Error("Cyclic WorkQueue delegation"))
          seen.add(session.id)
          const agent = yield* agents.resolve(agentID ?? session.agent)
          if (!agent) return yield* Effect.fail(new Error("WorkQueue delegation permission denied"))
          const policies = [agent.permissions, session.permissions ?? []]
          if (name && policies.some((rules) => Permission.evaluate(name, policy.project, rules).effect === "deny"))
            return yield* Effect.fail(new Error("WorkQueue delegation permission denied"))
          if (
            (!name || !ManagedWorkQueue.isReadOnly(name)) &&
            (yield* ManagedAccess.evaluate(db, session.id, { agent: agent.id, policies }).pipe(
              Effect.provideService(ManagedAccess.Policy, readonlyNames),
            ))
          )
            return yield* Effect.fail(new Error("WorkQueue mutation denied by read-only authority"))
          if (!session.parentID) return
          const links = (yield* children.links(session.parentID)).filter(
            (link) => link.child_id === session?.id && link.current && !link.cancelled,
          )
          if (links.length !== 1 || !links[0] || links[0].source !== "tool" || !(yield* children.validate(links[0])))
            return yield* Effect.fail(new Error("WorkQueue requires current native subagent authority"))
          const message = yield* store.message(links[0].parent_message_id)
          if (!message || message.message.type !== "assistant")
            return yield* Effect.fail(new Error("WorkQueue parent delegation provenance is unavailable"))
          // The validated assistant call records the delegating agent, not the parent's later selection.
          agentID = message.message.agent
          session = yield* store.get(session.parentID)
        }
        return yield* Effect.fail(new Error("WorkQueue session is unavailable"))
      })

    // Share one ancestry walk across mutations in a snapshot, never across invocations.
    const visible = (authority: ManagedTool.Authority) =>
      ceiling(undefined, authority).pipe(Effect.as(true), Effect.orElseSucceed(() => false))

    yield* ctx.tool
      .transform((editor) => {
        for (const tool of discovered) {
          editor.add({
            name: tool.name,
            options: { codemode: false },
            description: tool.description ?? `Project-bound ${tool.name}`,
            input: tool.inputSchema as JsonSchema.JsonSchema,
            output: Output,
            execute: (input, context) =>
              Effect.gen(function* () {
                const permit = yield* ManagedCommand.Current
                if (!permit || permit.session_id !== context.sessionID)
                  return yield* Effect.fail(new Error("WorkQueue requires the original tracked execution capability"))
                yield* ceiling(tool.name, context)
                yield* permission.assert({
                  action: tool.name,
                  resources: [policy.project],
                  save: [policy.project],
                  sessionID: context.sessionID,
                  agent: context.agent,
                  metadata: { project: policy.project },
                  source: { type: "tool", messageID: context.messageID, id: context.id },
                })
                const completed = yield* commands.runPrepared(
                  permit,
                  Effect.try(() =>
                    ManagedWorkQueue.prepare(
                      policy,
                      location.directory,
                      tool.name,
                      Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(input),
                      tool,
                    ),
                  ),
                  ceiling(tool.name, context),
                )
                const output = {
                  project: policy.project,
                  commandID: completed.commandID,
                  confirmation:
                    completed.result.cleanup === "confirmed" ? ("confirmed" as const) : ("unknown" as const),
                  ...completed.result,
                }
                return {
                  output,
                  content: JSON.stringify(output),
                  metadata: {
                    project: output.project,
                    commandID: output.commandID,
                    confirmation: output.confirmation,
                    cleanup: output.cleanup,
                    ...(output.error ? { error: output.error } : {}),
                    dispatched: output.dispatched,
                    readOnly: ManagedWorkQueue.isReadOnly(tool.name),
                  },
                }
              }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error }))),
          })
          ManagedTool.register(editor.get(tool.name), ManagedWorkQueue.isReadOnly(tool.name) ? undefined : visible)
        }
      })
      .pipe(Effect.orDie)
  }),
}
