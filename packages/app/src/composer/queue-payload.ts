import { Predicate, Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import type { QueueCommand } from "@opencode/schema/queue-command"
import { buildPromptRequest } from "./request"
import type { ComposerSelection } from "./adapter"
import type { ContextItem, Prompt } from "./state"
import { blobDataUrl } from "@/runtime/persistence/drafts"
import type { JsonValue, ModelRef, PromptInputFileAttachment, SessionQueuePayload } from "@opencode/client/promise"

export async function buildQueuePayload(input: {
  intent: Extract<QueueCommand.Result, { type: "enqueue" }>
  prompt: Prompt
  context: (ContextItem & { key: string })[]
  selection: ComposerSelection
  directory: string
  original: string
}) {
  const intent = input.intent

  const model: ModelRef = {
    id: input.selection.model.modelID,
    providerID: input.selection.model.providerID,
  }

  if (input.selection.variant !== undefined) model.variant = input.selection.variant

  const selection = { agent: input.selection.agent, model }

  if (intent.kind === "shell" || intent.kind === "compact") {
    if (input.context.length || input.prompt.some((part) => part.type !== "text")) throw new Error("queue.unsupported")

    return Schema.decodeUnknownSync(SessionQueue.Payload)(
      intent.kind === "shell"
        ? { ...selection, kind: "shell", command: intent.command }
        : { ...selection, kind: "compact" },
    )
  }
  // For a prefix, the body starts after the command words, even if it is itself "queue" or "front".

  const offset =
    /^\s*\/queue(?:\s|$)/.test(input.original) && input.original !== intent.body
      ? input.original.lastIndexOf(intent.body)
      : input.original.indexOf(intent.body)

  const prompt = input.prompt.flatMap((part): Prompt => {
    if (!("content" in part)) return [part]
    const start = Math.max(part.start, offset)
    const end = Math.min(part.end, offset + intent.body.length)

    if (end <= start) return []

    return [
      {
        ...part,
        content: part.content.slice(start - part.start, end - part.start),
        start: start - offset,
        end: end - offset,
      },
    ]
  })

  const request = buildPromptRequest({
    prompt,
    text: intent.body,
    context: input.context,
    sessionDirectory: input.directory,
    images: await Promise.all(
      input.prompt
        .flatMap((part) => (part.type === "image" ? [part] : []))
        .map(async (part) => ({ ...part, dataUrl: await blobDataUrl(part.blob, part.mime) })),
    ),
  })

  const files = request.files.map((file) => {
    const attachment: PromptInputFileAttachment = { uri: file.uri }

    if (file.name !== undefined) attachment.name = file.name

    if (file.description !== undefined) attachment.description = file.description

    if (file.mention) attachment.mention = file.mention

    return attachment
  })

  if (intent.kind === "command" && !prompt.some((part) => part.type === "skill" && part.start === 0)) {
    const text = request.displayText.replace(/^\s*\/\S+(?:\r?\n|[ \t])?/, "")
    const prefix = request.displayText.length - text.length

    const mention = (value: { start: number; end: number; text: string } | undefined) =>
      value && { ...value, start: value.start - prefix, end: value.end - prefix }

    return Schema.decodeUnknownSync(SessionQueue.Payload)({
      ...selection,
      kind: "command",
      command: intent.command,
      arguments: request.text.slice(prefix),
      files: files.map((file) => (file.mention ? { ...file, mention: mention(file.mention) } : file)),
      agents: request.agents.map((agent) => ({ ...agent, mention: mention(agent.mention) })),
      skills: request.skills.map((skill) => ({ ...skill, mention: mention(skill.mention) })),
    })
  }

  return Schema.decodeUnknownSync(SessionQueue.Payload)({
    ...selection,
    kind: "prompt",
    text: request.text,
    files,
    agents: request.agents,
    skills: request.skills,
  })
}

export function queueWirePayload(payload: SessionQueue.Payload): SessionQueuePayload {
  if (payload.kind === "shell" || payload.kind === "compact") return payload
  const files = payload.files?.map((file) => ({ ...file }))

  if (payload.kind === "command")
    return {
      ...payload,
      files,
      agents: payload.agents?.map((agent) => ({ ...agent })),
      skills: payload.skills?.map((skill) => ({ ...skill })),
    }

  return {
    ...payload,
    files,
    agents: payload.agents?.map((agent) => ({ ...agent })),
    skills: payload.skills?.map((skill) => ({ ...skill })),
    subtasks: payload.subtasks?.map((task) => ({
      ...task,
      files: task.files?.map((file) => ({ ...file })),
      agents: task.agents?.map((agent) => ({ ...agent })),
      skills: task.skills?.map((skill) => ({ ...skill })),
    })),
    format:
      payload.format?.type === "json_schema"
        ? {
            ...payload.format,
            schema: Object.fromEntries(
              Object.entries(payload.format.schema).map(([key, value]) => [key, mutableJson(value)]),
            ),
          }
        : payload.format,
  }
}

function mutableJson(value: typeof Schema.Json.Type): JsonValue {
  if (!Predicate.isObjectKeyword(value)) return value

  if (Array.isArray(value)) return value.map(mutableJson)

  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mutableJson(item)]))
}
