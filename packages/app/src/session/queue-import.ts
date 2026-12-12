import { Schema } from "effect"
import type { AsyncStorage, SyncStorage } from "@solid-primitives/storage"
import { SessionQueue } from "@opencode/schema/session-queue"
import type { SessionQueuePayload } from "@opencode/client/promise"
import { Skill } from "@opencode/schema/skill"
import type { ServerApi } from "@/runtime/server/api"
import {
  ContentPart,
  SkillPart,
  FileContextItem,
  NoteContextItem,
  QuoteContextItem,
  contextItemKey,
} from "@/composer/schema"
import { buildQueuePayload, queueWirePayload } from "@/composer/queue-payload"
import { queueSnapshot, type QueueScope } from "./queue-state"

// These are the immutable V1 FollowupDraft and workspace followup store, not a new browser queue.
const LegacyItem = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  sessionDirectory: Schema.String,
  prompt: Schema.Array(
    Schema.Union([
      ContentPart,
      Schema.Struct({
        type: Schema.Literal("skill"),
        name: Skill.Name,
        content: Schema.String,
        start: Schema.Number,
        end: Schema.Number,
      }),
    ]),
  ),
  context: Schema.Array(Schema.Union([FileContextItem, NoteContextItem, QuoteContextItem])),
  agent: Schema.String,
  model: Schema.Struct({ providerID: Schema.String, modelID: Schema.String }),
  variant: Schema.optional(Schema.String),
  selection: Schema.optional(Schema.Unknown),
})

const LegacySelection = Schema.Struct({
  inheritActive: Schema.optional(Schema.Boolean),
  model: Schema.optional(Schema.Struct({ providerID: Schema.String, modelID: Schema.String })),
  variant: Schema.optional(Schema.String),
})

const Document = Schema.StructWithRest(
  Schema.Struct({
    items: Schema.Record(Schema.String, Schema.Unknown),
    paused: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    failed: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

const readDocument = Schema.decodeUnknownSync(Schema.fromJsonString(Document))

const readItems = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))

export async function importQueueFollowups(input: {
  api: ServerApi
  scope: QueueScope
  source: AsyncStorage | SyncStorage
  key: string
}) {
  const raw = await input.source.getItem(input.key)

  if (!raw) return
  const document = readDocument(raw)
  const items = readItems(document.items[input.scope.sessionID] ?? [])

  if (!items.length) return
  // A failed catalog fetch cannot turn an old named command into an ordinary prompt.
  const commands = await input.api.command.list({ location: { directory: input.scope.directory } })

  if (document.paused?.[input.scope.sessionID] === true || document.failed?.[input.scope.sessionID]) {
    const snapshot = queueSnapshot(await input.api.experimental.queue.snapshot(input.scope), input.scope)

    const ack = queueSnapshot(
      await input.api.experimental.queue.update({
        scope: input.scope,
        input: { revision: snapshot.revision, mutation: { action: "pause", paused: true } },
      }),
      input.scope,
      snapshot.revision,
    )

    if (!ack.paused) throw new Error("Legacy backlog pause was not acknowledged")
  }

  for (const stored of items) {
    const item = Schema.decodeUnknownSync(LegacyItem)(stored)

    if (item.sessionID !== input.scope.sessionID || item.sessionDirectory !== input.scope.directory)
      throw new Error("Legacy backlog destination mismatch")

    const selection =
      item.selection === undefined
        ? undefined
        : Schema.decodeUnknownSync(LegacySelection, { onExcessProperty: "error" })(item.selection)

    const skills = item.prompt.some((part) => part.type === "skill" && !("id" in part))
      ? (await input.api.skill.list({ location: { directory: item.sessionDirectory } })).data
      : []

    const prompt = item.prompt.map((part) => {
      if (part.type !== "skill" || "id" in part) return part
      const matches = skills.filter((skill) => skill.name === part.name)

      if (matches.length !== 1) throw new Error(`Legacy skill cannot be mapped uniquely: ${part.name}`)

      return Schema.decodeUnknownSync(SkillPart)({ ...part, id: matches[0].id })
    })

    const text = item.prompt.map((part) => ("content" in part ? part.content : "")).join("")
    // A captured slash-skill remains a skill even when a command has the same name.

    const command = prompt.some((part) => part.type === "skill" && part.start === text.search(/\S/))
      ? null
      : text.match(/^\s*\/([^\s]+)(?:[ \t]|\r?\n)?/)

    const payload = await buildQueuePayload({
      original: text,
      prompt,
      context: item.context.map((context) => ({ ...context, key: contextItemKey(context) })),
      directory: item.sessionDirectory,
      selection: {
        agent: item.agent,
        model: selection?.model ?? item.model,
        variant: selection?.variant ?? item.variant,
      },
      intent:
        text.trim() === "/compact"
          ? { type: "enqueue", kind: "compact", front: false, body: text }
          : command && commands.data.some((entry) => entry.name === command[1])
            ? {
                type: "enqueue",
                kind: "command",
                front: false,
                body: text,
                command: command[1],
                arguments: text.slice(command[0].length),
              }
            : { type: "enqueue", kind: "prompt", front: false, body: text },
    })

    let captured = payload

    if (payload.kind === "command" && selection) {
      const overrides: Extract<SessionQueuePayload, { kind: "command" }>["selection"] = {}

      if (selection.model) overrides.model = { id: selection.model.modelID, providerID: selection.model.providerID }

      if (selection.variant !== undefined) overrides.variant = selection.variant
      captured = Schema.decodeUnknownSync(SessionQueue.Payload)({ ...payload, selection: overrides })
    }

    const id = `web-followup-${item.id}`

    const entry = Schema.decodeUnknownSync(SessionQueue.Entry)(
      await input.api.experimental.queue.submit({
        scope: input.scope,
        input: { id, payload: queueWirePayload(captured), delivery: "queue", front: false },
      }),
    )

    if (entry.id !== id || entry.sessionID !== input.scope.sessionID)
      throw new Error("Legacy backlog acknowledgment mismatch")
    const current = await input.source.getItem(input.key)

    if (!current) return
    const latest = readDocument(current)
    const backlog = latest.items[input.scope.sessionID]

    if (backlog === undefined) return
    await input.source.setItem(
      input.key,
      JSON.stringify({
        ...latest,
        items: {
          ...latest.items,
          [input.scope.sessionID]: readItems(backlog).filter(
            (candidate) => JSON.stringify(candidate) !== JSON.stringify(stored),
          ),
        },
      }),
    )
  }
}
