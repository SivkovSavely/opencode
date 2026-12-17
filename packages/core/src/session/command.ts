export * as SessionCommand from "./command.js"

import type { PromptInput } from "@opencode/schema/prompt-input"
import type { Session } from "@opencode/schema/session"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import { Effect } from "effect"
import { Command } from "../command.js"
import { Instance } from "../instance/service.js"
import { Plugin } from "../plugin/service.js"
import { Database } from "../database/database.js"
import { SessionRetirement } from "./retirement.js"
import { ManagedTask } from "./managed-task.js"
import { ManagedInput } from "./managed-input.js"
import type { SessionMessage } from "./message.js"
import type { Agent } from "../agent.js"

export type Foreground = PromptInput.Prompt & {
  sessionID: Session.ID
  id: SessionMessage.ID
  name: string
  agent?: Agent.ID
  selection?: PromptInput.Selection
}

export const foreground = Effect.fn("SessionCommand.foreground")(function* (
  input: Foreground,
  direct: NonNullable<Command.Invocation["direct"]>,
) {
  yield* ManagedInput.assert(input).pipe(
    Effect.mapError((error) => new Command.ExecutionError({ command: input.name, message: error.message })),
  )
  const commands = yield* Command.Service
  const prepared = yield* commands.prepare({
    name: input.name,
    invocation: {
      sessionID: input.sessionID,
      foreground: { fallback: input.selection?.model, agent: input.agent },
      direct,
      selection: { variant: input.selection?.variant },
      capture: yield* Command.capture,
      delivery: "steer",
      prompt: { text: input.text, files: input.files, agents: input.agents, skills: input.skills },
    },
  })
  if (prepared.task)
    return yield* new Command.ExecutionError({
      command: input.name,
      message: "Run requires a foreground prompt command",
    })
  return prepared
})

export const execute = Effect.fn("SessionCommand.execute")(function* (input: {
  session: Session.Info
  live?: Effect.Effect<SessionMessage.Selection | undefined>
  command: string
  selection?: PromptInput.Selection
  text: string
  files?: PromptInput.Prompt["files"]
  agents?: PromptInput.Prompt["agents"]
  skills?: PromptInput.Prompt["skills"]
  delivery?: SessionInbox.Delivery
}) {
  const database = yield* Database.Service
  yield* ManagedTask.reject(database.db, input.session.id)
  yield* ManagedInput.assert(input).pipe(
    Effect.mapError((error) => new Command.ExecutionError({ command: input.command, message: error.message })),
  )
  const instances = yield* Instance.Service
  yield* SessionRetirement.assertOpen(database.db, input.session.id)
  yield* Effect.gen(function* () {
    yield* Plugin.awaitActivation
    const commands = yield* Command.Service
    yield* SessionRetirement.assertOpen(database.db, input.session.id)
    yield* commands.execute({
      name: input.command,
      invocation: {
        sessionID: input.session.id,
        direct: { session: input.session, live: input.live },
        capture: yield* Command.capture,
        selection: input.selection,
        prompt: {
          text: input.text,
          files: input.files,
          agents: input.agents,
          skills: input.skills,
        },
        delivery: input.delivery ?? "steer",
      },
    })
    yield* SessionRetirement.assertOpen(database.db, input.session.id)
  }).pipe(instances.provide(input.session))
})
