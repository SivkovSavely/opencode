export * as Command from "./command.js"

import { Command } from "@opencode/schema/command"
import type { PromptInput } from "@opencode/schema/prompt-input"
import type { Session } from "@opencode/schema/session"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Agent } from "./agent.js"
import type { Model } from "./model.js"
import type { PromptMention } from "@opencode/schema/prompt"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { Bus } from "./bus.js"
import { State } from "./state.js"
import { RuntimeDrainingError } from "@opencode/schema/session-retirement"
import { SessionSelection } from "./session/selection.js"
import type { SessionRunnerModel } from "./session/runner/model.js"

export const Info = Command.Info
export type Info = Command.Info
export { Event } from "@opencode/schema/command"

export const capture = Effect.gen(function* () {
  const services = yield* Effect.context<Agent.Service | Model.Service | SessionRunnerModel.Service>()
  return (session: Session.Info, selection?: PromptInput.Selection, live?: SessionMessage.Selection) =>
    SessionSelection.capture(session, selection, live).pipe(Effect.provide(services))
})

export interface Invocation {
  readonly direct?: { readonly session: Session.Info; readonly live?: Effect.Effect<SessionMessage.Selection | undefined> }
  readonly foreground?: { readonly fallback?: Model.Ref; readonly agent?: Agent.ID }
  readonly capture?: Effect.Success<typeof capture>
  /** Queue fallback, not an authored override of command or command-agent defaults. */
  readonly capturedParent?: Session.Info
  readonly selection?: PromptInput.Selection
  readonly sessionID: Session.ID
  readonly prompt: PromptInput.Prompt
  readonly delivery: SessionInbox.Delivery
}

export interface Definition {
  readonly name: string
  readonly description?: string
  readonly target?: Target
  readonly execute: (input: Invocation) => Effect.Effect<void, unknown>
  readonly prepare?: (input: Invocation) => Effect.Effect<Prepared, unknown>
}

export interface Target {
  readonly agent?: Agent.ID
  readonly model?: Model.Ref
}

/** Serializable command expansion; executing a deferred command must not evaluate its template twice. */
export interface Prepared extends Target {
  readonly prompt: PromptInput.Prompt
  readonly task?: { readonly description: string }
}

export type Editor = {
  add: (definition: Definition) => void
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Command.NotFoundError", {
  command: Schema.String,
  message: Schema.String,
}) {}

export class ExecutionError extends Schema.TaggedError<ExecutionError>()("Command.ExecutionError", {
  command: Schema.String,
  message: Schema.String,
}) {}

export interface Interface extends State.Transformable<Editor> {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly target: (name: string) => Effect.Effect<Target | undefined>
  readonly list: () => Effect.Effect<Info[]>
  readonly prepare: (input: {
    readonly name: string
    readonly invocation: Invocation
  }) => Effect.Effect<Prepared, NotFoundError | ExecutionError | RuntimeDrainingError>
  readonly execute: (input: {
    readonly name: string
    readonly invocation: Invocation
  }) => Effect.Effect<void, NotFoundError | ExecutionError | RuntimeDrainingError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Command") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const info = (definition: Definition) =>
      Info.make({
        name: definition.name,
        description: definition.description,
      })
    const state = State.create<Map<string, Definition>, Editor>({
      name: "command",
      initial: () => new Map(),
      editor: (editor) => ({
        add: (definition) => editor.set(definition.name, definition),
      }),
      notify: State.changes(
        (commands) => Array.from(commands.values(), info),
        () => bus.publish(Command.Event.Updated, {}).pipe(Effect.asVoid),
      ),
    })

    return Service.of({
      reload: state.reload,
      transform: state.transform,
      get: Effect.fn("Command.get")((name) =>
        Effect.sync(() => {
          const definition = state.get().get(name)
          return definition ? info(definition) : undefined
        }),
      ),
      list: Effect.fn("Command.list")(() => Effect.sync(() => Array.from(state.get().values(), info))),
      target: (name) => Effect.sync(() => state.get().get(name)?.target),
      prepare: Effect.fn("Command.prepare")(function* (input) {
        const definition = state.get().get(input.name)
        if (!definition)
          return yield* new NotFoundError({ command: input.name, message: `Command not found: ${input.name}` })
        if (!definition.prepare)
          return yield* new ExecutionError({
            command: input.name,
            message: `Command ${input.name} has no durable preparation adapter; execute it directly instead`,
          })
        return yield* definition.prepare(input.invocation).pipe(
          Effect.map((prepared) => ({
            ...prepared,
            prompt: {
              ...prepared.prompt,
              ...(prepared.prompt.files
                ? { files: rebase(prepared.prompt.files, input.invocation.prompt.text, prepared.prompt.text) }
                : {}),
              ...(prepared.prompt.agents
                ? { agents: rebase(prepared.prompt.agents, input.invocation.prompt.text, prepared.prompt.text) }
                : {}),
              ...(prepared.prompt.skills
                ? { skills: rebase(prepared.prompt.skills, input.invocation.prompt.text, prepared.prompt.text) }
                : {}),
            },
          })),
          Effect.mapError((error) =>
            error instanceof RuntimeDrainingError
              ? error
              : new ExecutionError({ command: input.name, message: errorMessage(error) }),
          ),
        )
      }),
      execute: Effect.fn("Command.execute")(function* (input) {
        const definition = state.get().get(input.name)
        if (!definition)
          return yield* new NotFoundError({ command: input.name, message: `Command not found: ${input.name}` })
        return yield* definition.execute(input.invocation).pipe(
          Effect.tapError((error) => Effect.logError("command execution failed", { command: input.name, error })),
          Effect.mapError((error) =>
            error instanceof RuntimeDrainingError
              ? error
              : new ExecutionError({ command: input.name, message: errorMessage(error) }),
          ),
        )
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node],
})

/** Splits a command's argument text on whitespace, keeping quoted strings and `[Image N]` placeholders whole. */
export function parseArguments(input: string) {
  return (input.match(argsRegex) ?? []).map((argument) => argument.replace(quoteTrimRegex, ""))
}

const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const quoteTrimRegex = /^["']|["']$/g

function rebase<T extends { readonly mention?: PromptMention }>(items: readonly T[], original: string, text: string) {
  const offset = original ? text.indexOf(original) : -1
  return items.map((item) => {
    if (!item.mention || text.slice(item.mention.start, item.mention.end) === item.mention.text) return item
    const start = offset >= 0 ? offset + item.mention.start : text.indexOf(item.mention.text)
    // Templates may omit an argument; keep the structured attachment without highlighting unrelated text.
    return {
      ...item,
      mention: start < 0 ? undefined : { ...item.mention, start, end: start + item.mention.text.length },
    }
  })
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string")
    return error.message
  return "Command execution failed"
}
