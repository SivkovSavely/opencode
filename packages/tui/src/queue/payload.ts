import { Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import type { QueueCommand } from "@opencode/schema/queue-command"
import type { PromptInfo } from "../prompt/history"
import { parseSlashHead } from "../prompt/parse"
import { measureEditText, type WidthMethod } from "@opentui/core"

export function queuePayload(input: {
  intent: Extract<QueueCommand.Result, { type: "enqueue" }>
  draft: PromptInfo
  original: string
  agent: string
  model: { providerID: string; id: string; variant: string }
  context?: string
  widthMethod: WidthMethod
}) {
  const intent = input.intent
  const common = { agent: input.agent, model: input.model }
  if (intent.kind === "shell" || intent.kind === "compact") {
    if (input.draft.files?.length || input.draft.agents?.length || input.draft.skills?.length)
      throw new Error("Shell and compact queue entries do not support attachments or references")
    return Schema.decodeUnknownSync(SessionQueue.Payload)(
      intent.kind === "shell" ? { ...common, kind: "shell", command: intent.command } : { ...common, kind: "compact" },
    )
  }
  const prefix = /^\s*\/queue(?:\s|$)/.test(input.original)
  const start = prefix ? input.original.lastIndexOf(intent.body) : input.original.indexOf(intent.body)
  // The queue grammar trims commands for recognition. Keep the actual argument span for mentions and delivery.
  const command =
    intent.kind === "command"
      ? parseSlashHead(input.original.slice(start, prefix ? undefined : start + intent.body.length), /\s/)
      : undefined
  const offset =
    measureEditText(input.original.slice(0, start + (command ? command.end + 1 : 0)), {
      widthMethod: input.widthMethod,
    }) - (intent.kind === "prompt" ? measureEditText(input.context ?? "", { widthMethod: input.widthMethod }) : 0)
  const rebase = <T extends { mention?: { start: number; end: number; text: string } }>(
    items: readonly T[] | undefined,
  ) =>
    (items ?? []).map(({ mention, ...item }) => ({
      ...item,
      ...(mention ? { mention: { ...mention, start: mention.start - offset, end: mention.end - offset } } : {}),
    }))
  const parts = {
    files: rebase(input.draft.files),
    agents: rebase(input.draft.agents),
    skills: rebase(input.draft.skills),
  }
  return Schema.decodeUnknownSync(SessionQueue.Payload)(
    intent.kind === "command"
      ? {
          ...common,
          ...parts,
          kind: "command",
          command: intent.command,
          arguments: command?.arguments ?? intent.arguments,
        }
      : {
          ...common,
          ...parts,
          kind: "prompt",
          text: `${input.context ?? ""}${intent.body}`,
        },
  )
}
