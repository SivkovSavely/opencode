export * as SessionQueueMaterializer from "./queue-materializer.js"

import { Cause, Effect, Exit, Layer } from "effect"
import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { SessionQueue } from "@opencode/schema/session-queue"
import { Event } from "@opencode/schema/event"
import type { PromptMention } from "@opencode/schema/prompt"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Command } from "../command.js"
import { Database } from "../database/database.js"
import { Environments } from "../environments.js"
import { Environment } from "../environment/index.js"
import { Flag } from "../flag.js"
import { Image } from "../image.js"
import { Location } from "../location.js"
import { Model } from "../model.js"
import { Permission } from "../permission.js"
import { PersistentPty } from "../persistent-pty/index.js"
import { Plugin } from "../plugin.js"
import { PluginHooks } from "../plugin/hooks.js"
import { Session } from "../session.js"
import { Shell } from "../shell.js"
import { ShellResult } from "../shell/result.js"
import { Skill } from "../skill.js"
import { FSUtil } from "@opencode/util/fs-util"
import { SessionCompaction } from "./compaction.js"
import { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import { SessionHistory } from "./history.js"
import { SessionMessage } from "./message.js"
import { SessionPrompt } from "./prompt.js"
import { ManagedInput } from "./managed-input.js"
import { SessionQueueStore } from "./queue-store.js"
import { SessionQueueSelection } from "./queue-selection.js"
import { SessionQueueFormat } from "./queue-format.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionShell } from "./shell.js"
import { SessionStore } from "./store.js"
import { SubagentJob } from "./subagent-job.js"
import { toSessionError } from "./to-session-error.js"

import { Service, Unavailable } from "./queue-materializer-service.js"
export { Service, type Interface } from "./queue-materializer-service.js"

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const commands = yield* Command.Service
    const capture = yield* Command.capture
    const plugins = yield* Plugin.Service
    const models = yield* Model.Service
    const resolver = yield* SessionRunnerModel.Service
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const subagents = yield* SubagentJob.Service
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const location = yield* Location.Service
    const context = yield* SessionContext.Service
    const compaction = yield* SessionCompaction.Service
    const dependencies = yield* Effect.context<
      | FSUtil.Service
      | Agent.Service
      | Permission.Service
      | Image.Service
      | PluginHooks.Service
      | Plugin.Service
      | Skill.Service
      | Database.Service
      | Shell.Service
      | Environments.Service
      | Environment.Service
      | Flag.Service
    >()

    const selection = Effect.fn("SessionQueue.selection")(function* (
      session: SessionSchema.Info,
      input: SessionQueue.Selection,
      choice: NonNullable<SessionQueue.Submit["selection"]> = {},
      command?: Command.Target,
    ) {
      const format = input.format
      if (format?.type === "json_schema")
        yield* Effect.try({
          try: () => SessionQueueFormat.codec(format),
          catch: (error) =>
            new SessionQueueStore.Error({
              code: "bad-request",
              message: `Invalid structured output schema: ${error instanceof Error ? error.message : String(error)}`,
            }),
        })
      const agent = yield* agents.get(input.agent)
      if (!agent)
        return yield* new SessionQueueStore.Error({
          code: "bad-request",
          message: `Queued agent not found: ${input.agent}`,
        })
      const preferred = command?.agent ? agent.model : undefined
      const model = SessionQueueSelection.resolve(input.model, choice, command?.model ?? preferred, preferred)
      const resolved =
        choice.variant === null || model.variant !== undefined
          ? model
          : SessionQueueSelection.resolve(model, {}, undefined, agent.model)
      const { info } = yield* resolver.select({ ...session, agent: input.agent, model: resolved }, models.available)
      if (
        resolved.variant !== undefined &&
        resolved.variant !== "default" &&
        !info.variants.some((v) => v.id === resolved.variant)
      ) {
        if (choice.variant !== undefined)
          return yield* new SessionQueueStore.Error({
            code: "bad-request",
            message: `Invalid queued variant: ${resolved.variant}`,
          })
        return { ...input, model: { id: resolved.id, providerID: resolved.providerID } }
      }
      return { ...input, model: resolved }
    })

    return Service.of({
      check: Effect.fn("SessionQueue.check")(function* (sessionID, request) {
        const payload = request.payload
        const choice = SessionQueueSelection.authored(payload, request.selection)
        if (payload.kind === "command" && !choice.model && (choice.variant == null || choice.variant === "default"))
          return
        if (payload.kind === "command") yield* plugins.awaitActivation
        const session = yield* store.get(sessionID)
        if (!session) return yield* new SessionQueueStore.Error({ code: "not-found", message: "Session not found" })
        const command = payload.kind === "command" ? yield* commands.target(payload.command) : undefined
        yield* selection(session, { ...payload, agent: command?.agent ?? payload.agent }, choice, command)
      }),
      prepare: Effect.fn("SessionQueue.prepare")(function* ({
        entry,
        messageID,
        selection: authored,
        scheduled,
        cached,
      }) {
        yield* ManagedInput.assert({ selection: authored }).pipe(
          Effect.andThen(ManagedInput.assert(entry.payload)),
          Effect.mapError(
            () =>
              new SessionQueueStore.Error({
                code: "forbidden",
                message: "Managed queue refuses unsafe pending authority",
              }),
          ),
        )
        yield* plugins.awaitActivation
        const session = yield* store.get(entry.sessionID)
        if (
          !session ||
          session.location.directory !== location.directory ||
          session.location.workspaceID !== location.workspaceID
        )
          return yield* new SessionQueueStore.Error({
            code: "conflict",
            message: "Session moved before queue preparation",
          })
        const payload = entry.payload
        if (payload.kind === "shell" || payload.kind === "compact")
          return {
            kind: payload.kind,
            selection: yield* selection(session, payload),
            item:
              payload.kind === "compact"
                ? { type: "compaction", payload: {}, delivery: entry.delivery }
                : {
                    type: "synthetic",
                    payload: { text: payload.command, description: "Queued shell command" },
                    delivery: entry.delivery,
                  },
            ...(payload.kind === "shell" ? { command: payload.command } : {}),
          }
        const choice = SessionQueueSelection.authored(payload, authored)
        // Only selection failures before prompt expansion are safe to retry.
        const frozen =
          scheduled && payload.kind === "prompt"
            ? yield* selection(session, payload, choice).pipe(
                Effect.mapError((error) => new Unavailable(error.message)),
              )
            : undefined
        if (cached && frozen) {
          const saved = cached.selection
          if (
            saved.agent !== frozen.agent ||
            saved.model.id !== frozen.model.id ||
            saved.model.providerID !== frozen.model.providerID ||
            saved.model.variant !== frozen.model.variant
          )
            return yield* Effect.fail(new Unavailable("Prepared prompt differs from the scheduled selection"))
          return cached
        }
        if (payload.kind === "command" && choice.model) yield* selection(session, payload, choice)
        const command =
          payload.kind === "command"
            ? yield* commands.prepare({
                name: payload.command,
                invocation: {
                  sessionID: session.id,
                  capturedParent: { ...session, agent: payload.agent, model: payload.model },
                  capture,
                  selection: choice.variant === "default" ? { ...choice, variant: null } : choice,
                  prompt: {
                    text: payload.arguments,
                    files: payload.files,
                    agents: payload.agents,
                    skills: payload.skills,
                  },
                  delivery: entry.delivery,
                },
              })
            : undefined
        const target =
          frozen ?? (yield* selection(session, { ...payload, agent: command?.agent ?? payload.agent }, choice, command))
        const parent = command?.task ? yield* selection(session, payload) : target
        const item = yield* SessionPrompt.prepare({
          session,
          agent: target.agent,
          messageID,
          input: {
            ...(command?.prompt ??
              (payload.kind === "prompt" ? payload : { text: payload.arguments, files: payload.files })),
            delivery: entry.delivery,
          },
        }).pipe(Effect.provide(dependencies))
        const tasks = command?.task
          ? [
              {
                agent: command.agent ?? payload.agent,
                model: target.model,
                prompt: item.payload.text,
                description: command.task.description,
                files: item.payload.files?.map((file) => ({ ...file, uri: `data:${file.mime};base64,${file.data}` })),
                agents: item.payload.agents,
                skills: item.payload.skills,
              },
            ]
          : payload.kind === "prompt"
            ? payload.subtasks
            : undefined
        const resolvedTasks =
          !command?.task && tasks
            ? yield* Effect.forEach(tasks, (task) =>
                Effect.gen(function* () {
                  const agent = yield* agents.get(task.agent)
                  if (!agent)
                    return yield* new SessionQueueStore.Error({
                      code: "bad-request",
                      message: `Queued task agent not found: ${task.agent}`,
                    })
                  const selected = yield* selection(session, {
                    agent: task.agent,
                    model: task.model ?? agent.model ?? parent.model,
                  })
                  return { ...task, model: selected.model }
                }),
              )
            : tasks
        return {
          kind: payload.kind,
          selection: parent,
          tasks: resolvedTasks,
          item: command?.task
            ? {
                type: "synthetic",
                payload: {
                  text: `Started subagent: ${command.task.description}`,
                  description: command.task.description,
                },
                delivery: entry.delivery,
              }
            : { ...item, payload: { ...item.payload, selection: { agent: parent.agent, model: parent.model } } },
        }
      }),
      execute: Effect.fn("SessionQueue.execute")(function* (input) {
        yield* ManagedInput.assert({ subtasks: input.prepared.tasks }).pipe(
          Effect.mapError(
            () =>
              new SessionQueueStore.Error({
                code: "forbidden",
                message: "Managed queue refuses prepared child authority",
              }),
          ),
        )
        const session = yield* store.get(input.sessionID)
        if (!session)
          return yield* new SessionQueueStore.Error({ code: "not-found", message: "Session no longer exists" })
        const prepared = input.prepared
        if (prepared.kind === "shell") {
          const execution = yield* SessionShell.startAtLocation({ session, command: prepared.command ?? "" }, (shell) =>
            input.commit([
              [
                SessionEvent.Shell.Started,
                { sessionID: session.id, shell },
                { id: Event.ID.make(input.messageID.replace(/^msg_/, "evt_")) },
              ],
            ]),
          ).pipe(Effect.provide(dependencies))
          const terminal = yield* execution.result
          const output = yield* execution.output
          yield* bus.publish(SessionEvent.Shell.Ended, {
            sessionID: session.id,
            shell: ShellResult.confirm(prepared.command ?? "", terminal.info),
            output,
          })
          yield* sessions.synthetic({ sessionID: session.id, ...ShellResult.userNotification(terminal), resume: false })
          yield* input.done
          if (terminal.info.status !== "exited" || terminal.info.exit !== 0)
            return yield* new SessionQueueStore.Error({
              code: "conflict",
              message: `Queued shell did not succeed: ${terminal.info.status}${terminal.info.exit === undefined ? "" : ` (${terminal.info.exit})`}`,
            })
          return
        }
        const delivered = [SessionEvent.InboxDelivered, { sessionID: session.id, inboxID: input.messageID }] as const
        if (prepared.kind === "compact") {
          const result = yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* input.commit([
                delivered,
                [
                  SessionEvent.Compaction.Started,
                  { sessionID: session.id, inputID: input.messageID, reason: "manual" },
                ],
              ])
              // The manual compaction caller owns settlement on cancellation, not SessionCompaction.
              const exit = yield* restore(
                Effect.gen(function* () {
                  yield* input.guard
                  const selected = yield* context.select(session.id, prepared.selection)
                  const model = yield* context.resolveModel(selected.session, {
                    kind: "compaction",
                    agent: selected.agent.id,
                  })
                  const history = yield* SessionHistory.preview(db, session.id, selected.instructions, model.ref)
                  return yield* compaction.compact(
                    {
                      reason: "manual",
                      inputID: input.messageID,
                      captured: true,
                      context: { ...selected, model, initial: history.initial, messages: history.messages },
                    },
                    undefined,
                    input.execution,
                  )
                }),
              ).pipe(Effect.exit)
              if (Exit.isSuccess(exit)) return exit.value
              yield* bus.publish(SessionEvent.Compaction.Failed, {
                sessionID: session.id,
                inputID: input.messageID,
                reason: "manual",
                error: Cause.hasInterruptsOnly(exit.cause)
                  ? { type: "aborted", message: "Compaction cancelled" }
                  : toSessionError(Cause.squash(exit.cause)),
              })
              return yield* Effect.failCause(exit.cause)
            }),
          )
          yield* input.done
          if (result.status === "failed")
            return yield* new SessionQueueStore.Error({
              code: "conflict",
              message: result.error.message ?? "Queued compaction failed",
            })
          return
        }
        yield* input.commit([delivered])
        yield* Effect.forEach(
          prepared.tasks ?? [],
          (task, index) =>
            Effect.gen(function* () {
              yield* input.guard
              const child = yield* sessions.create({
                parentID: session.id,
                title: task.description,
                agent: task.agent,
                model: task.model,
              })
              const text = ["You are a subagent spawned by another session.", task.prompt].join("\n")
              const promptID = SessionMessage.ID.create()
              const parentCallID = `queue:${input.messageID}:${index}`
              const linked = yield* subagents.prepare({
                prompt_id: promptID,
                child_id: child.id,
                parent_id: session.id,
                parent_message_id: input.messageID,
                parent_call_id: parentCallID,
                directory: session.location.directory,
                workspace_id: session.location.workspaceID,
                agent: task.agent,
                model: task.model ?? child.model ?? prepared.selection.model,
                description: task.description,
                source: "queue",
                input: { prompt: task.prompt },
                mode: "background",
              })
              if (!linked)
                return yield* new SessionQueueStore.Error({
                  code: "conflict",
                  message: "Prepared child linkage conflicts with an existing or cancelled call",
                })
              const prefix = text.length - task.prompt.length
              const references = <T extends { readonly mention?: PromptMention }>(items: readonly T[] | undefined) =>
                items?.map((item) =>
                  item.mention
                    ? {
                        ...item,
                        mention: {
                          ...item.mention,
                          start: item.mention.start + prefix,
                          end: item.mention.end + prefix,
                        },
                      }
                    : item,
                )
              yield* sessions.prompt({
                id: promptID,
                sessionID: child.id,
                text,
                files: references(task.files),
                agents: references(task.agents),
                skills: references(task.skills),
                resume: false,
              })
              const recovery = {
                kind: "subagent" as const,
                parentSessionID: session.id,
                childSessionID: child.id,
                agent: task.agent,
                description: task.description,
                promptID,
                parentMessageID: input.messageID,
                parentCallID,
              }
              yield* subagents.start(recovery)
            }),
          { discard: true },
        )
        yield* input.done
      }),
    })
  }),
)

// The Instance graph consumes this service while its Session dependency uses Instance to route children.
export const node: LayerNode.Provider<Service, PersistentPty.UnavailableError, typeof Node.tags.values.location> =
  Node.makeLocationNode({
    service: Service,
    layer,
    deps: [
      Agent.node,
      Permission.node,
      Command.node,
      Plugin.node,
      Model.node,
      SessionRunnerModel.node,
      Session.node,
      SessionStore.node,
      SubagentJob.node,
      Bus.node,
      Database.node,
      Location.node,
      SessionContext.node,
      SessionCompaction.node,
      Image.node,
      PluginHooks.node,
      Skill.node,
      FSUtil.node,
      Shell.node,
      Environments.node,
      Environment.node,
      Flag.node,
    ],
  })
