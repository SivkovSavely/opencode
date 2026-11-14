export * as EventLegacy from "./event-legacy.js"

import type { EventSource } from "./event-source.js"
import type { EventSourceV1 } from "./event-source-v1.js"
import { isDeepStrictEqual } from "node:util"
import { Schema } from "effect"
import { FinishReason } from "@opencode/schema/llm"

/** Fold legacy mutations before admitting settled native history; no executable legacy state is restored. */
export function prepare(source: readonly EventSource.Envelope[]) {
  const messages = new Map<
    string,
    { aggregateID: string; sourceID: string; seq: number; info: typeof EventSourceV1.Message.Type }
  >()
  const parts = new Map<
    string,
    { sourceID: string; part: typeof EventSourceV1.Part.Type; seq: number; created: number; updated: number }
  >()
  const removed = new Set<string>()
  const deleted = new Set<string>()
  const states = new Map<string, typeof EventSourceV1.Session.Type>()
  const updates = new Map<string, typeof EventSourceV1.Session.Type>()
  const usage = (part: typeof EventSourceV1.Part.Type | undefined, sign: number) => {
    if (part?.type !== "step-finish") return
    const state = states.get(part.sessionID)
    if (!state) throw new Error(`Legacy usage has no Session: ${part.id}`)
    const tokens = state.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    states.set(part.sessionID, {
      ...state,
      cost: (state.cost ?? 0) + sign * part.cost,
      tokens: {
        input: tokens.input + sign * part.tokens.input,
        output: tokens.output + sign * part.tokens.output,
        reasoning: tokens.reasoning + sign * part.tokens.reasoning,
        cache: {
          read: tokens.cache.read + sign * part.tokens.cache.read,
          write: tokens.cache.write + sign * part.tokens.cache.write,
        },
      },
    })
  }
  for (const event of source) {
    if (deleted.has(event.aggregate_id)) throw new Error(`Source mutation after historical deletion: ${event.id}`)
    switch (event.type) {
      case "session.created.1":
        states.set(event.aggregate_id, event.payload.info)
        break
      case "session.updated.1": {
        const previous = states.get(event.aggregate_id)
        states.set(
          event.aggregate_id,
          event.payload.updatedFields?.includes("bookmarked") && previous
            ? { ...previous, bookmarked: event.payload.info.bookmarked }
            : event.payload.info,
        )
        const current = states.get(event.aggregate_id)
        if (current) updates.set(event.id, current)
        break
      }
      case "session.deleted.1":
        states.set(event.aggregate_id, event.payload.info)
        deleted.add(event.aggregate_id)
        break
      case "message.updated.1": {
        const existing = messages.get(event.payload.info.id)
        if (existing && existing.aggregateID !== event.aggregate_id)
          throw new Error(`Divergent legacy message ownership: ${event.id}`)
        if (removed.has(event.payload.info.id))
          throw new Error(`Legacy message identity reused after removal: ${event.id}`)
        messages.set(event.payload.info.id, {
          aggregateID: event.aggregate_id,
          sourceID: event.id,
          seq: existing?.seq ?? event.seq,
          info: event.payload.info,
        })
        break
      }
      case "message.removed.1":
        if (!messages.delete(event.payload.messageID)) throw new Error(`Missing legacy removal identity: ${event.id}`)
        removed.add(event.payload.messageID)
        for (const [id, value] of parts)
          if (value.part.messageID === event.payload.messageID) {
            usage(value.part, -1)
            parts.delete(id)
          }
        break
      case "message.part.updated.1": {
        const part = event.payload.part
        if (!messages.has(part.messageID)) throw new Error(`Legacy part precedes message: ${event.id}`)
        const previous = parts.get(part.id)
        if (previous && (previous.part.messageID !== part.messageID || previous.part.sessionID !== part.sessionID))
          throw new Error(`Divergent legacy part ownership: ${event.id}`)
        usage(previous?.part, -1)
        usage(part, 1)
        parts.set(part.id, {
          sourceID: event.id,
          part,
          seq: previous?.seq ?? event.seq,
          created: previous?.created ?? event.payload.time,
          updated: event.payload.time,
        })
        break
      }
      case "message.part.removed.1":
        usage(parts.get(event.payload.partID)?.part, -1)
        if (!parts.delete(event.payload.partID)) throw new Error(`Missing legacy part removal identity: ${event.id}`)
        break
      case "session.next.agent.switched.1": {
        const state = states.get(event.aggregate_id)
        if (state)
          states.set(event.aggregate_id, {
            ...state,
            agent: event.payload.agent,
            time: { ...state.time, updated: event.payload.timestamp },
          })
        break
      }
      case "session.next.model.switched.1": {
        const state = states.get(event.aggregate_id)
        if (state)
          states.set(event.aggregate_id, {
            ...state,
            model: event.payload.model,
            time: { ...state.time, updated: event.payload.timestamp },
          })
        break
      }
      case "session.next.moved.1": {
        const state = states.get(event.aggregate_id)
        if (state)
          states.set(event.aggregate_id, {
            ...state,
            directory: event.payload.location.directory,
            workspaceID: event.payload.location.workspaceID,
            path: event.payload.subdirectory,
            time: { ...state.time, updated: event.payload.timestamp },
          })
        break
      }
      case "session.next.revert.staged.1":
      case "session.next.revert.cleared.1":
      case "session.next.revert.committed.1": {
        const state = states.get(event.aggregate_id)
        if (state)
          states.set(event.aggregate_id, {
            ...state,
            revert: event.type === "session.next.revert.staged.1" ? event.payload.revert : undefined,
            time: { ...state.time, updated: event.payload.timestamp },
          })
        break
      }
    }
  }
  const byMessage = new Map<string, (typeof parts extends Map<string, infer Value> ? Value : never)[]>()
  for (const value of parts.values()) {
    const owned = byMessage.get(value.part.messageID) ?? []
    owned.push(value)
    byMessage.set(value.part.messageID, owned)
  }
  const folded = [...messages.values()]
    .filter((value) => !deleted.has(value.aggregateID))
    .map((value) => {
      const owned = byMessage.get(value.info.id) ?? []
      const contentOrdinals = Object.fromEntries(
        owned
          .filter((item) =>
            value.info.role === "user"
              ? item.part.type === "text" && !item.part.ignored && !item.part.synthetic
              : item.part.type === "text" || item.part.type === "reasoning" || item.part.type === "tool",
          )
          .map((item, index) => [item.part.id, index]),
      )
      const metadata = { historicalLegacy: { info: value.info, parts: owned.map((item) => item.part) } }
      if (value.info.role === "user") {
        const files = owned.flatMap(({ part }) =>
          part.type === "file" ? [attachment(part.url, part.mime, part.filename)] : [],
        )
        return {
          ...value,
          contentOrdinals,
          message: {
            id: value.info.id,
            type: "user",
            time: value.info.time,
            text: owned
              .flatMap(({ part }) => (part.type === "text" && !part.ignored && !part.synthetic ? [part.text] : []))
              .join(""),
            ...(files.length ? { files } : {}),
            experimental: {
              filePartIDs: owned.flatMap(({ part }) => (part.type === "file" ? [part.id] : [])),
              textParts: owned.flatMap(({ part, created }) =>
                part.type === "text" && !part.ignored && !part.synthetic
                  ? [{ id: part.id, text: part.text, timeCreated: created }]
                  : [],
              ),
            },
            agents: owned.flatMap(({ part }) =>
              part.type === "agent"
                ? [
                    {
                      name: part.name,
                      ...(part.source
                        ? { mention: { start: part.source.start, end: part.source.end, text: part.source.value } }
                        : {}),
                    },
                  ]
                : [],
            ),
            metadata,
          },
        }
      }
      const info = value.info
      if (info.time.completed === undefined)
        throw new Error(`Unsettled legacy assistant requires completion: ${info.id}`)
      const content = owned.flatMap(({ part, created }): Record<string, unknown>[] => {
        if (part.type === "text")
          return [
            {
              type: "text",
              text: part.text,
              experimental: {
                sourcePartID: part.id,
                timeCreated: part.time?.start ?? created,
                searchable: !part.synthetic && !part.ignored,
              },
              native: { ...part.metadata, historicalLegacy: part },
            },
          ]
        if (part.type === "reasoning")
          return [
            {
              type: "reasoning",
              text: part.text,
              time: { created: part.time.start, ...(part.time.end === undefined ? {} : { completed: part.time.end }) },
              native: { ...part.metadata, historicalLegacy: part },
            },
          ]
        if (part.type === "file")
          throw new Error(`Standalone assistant file part has no current typed content representation: ${part.id}`)
        if (part.type !== "tool") return []
        const state = part.state
        if (state.status === "pending" || state.status === "running")
          throw new Error(`Unsettled legacy tool requires terminal evidence: ${part.id}`)
        const output =
          state.status === "completed"
            ? [
                { type: "text", text: state.output },
                ...(state.attachments ?? []).map((file) => {
                  attachment(file.url, file.mime, file.filename)
                  return {
                    type: "file",
                    uri: file.url,
                    mime: file.mime,
                    ...(file.filename === undefined ? {} : { name: file.filename }),
                  }
                }),
              ]
            : undefined
        return [
          {
            type: "tool",
            id: part.callID,
            name: part.tool,
            experimental: { sourcePartID: part.id },
            native: { historicalLegacy: part },
            state:
              state.status === "completed"
                ? { status: "completed", input: state.input, content: output }
                : {
                    status: "error",
                    input: state.input,
                    error: { type: "unknown", message: state.error },
                  },
            time: { created: state.time.start, ran: state.time.start, completed: state.time.end },
          },
        ]
      })
      return {
        ...value,
        contentOrdinals,
        message: {
          id: info.id,
          type: "assistant",
          agent: info.agent,
          model: {
            id: info.modelID,
            providerID: info.providerID,
            ...(info.variant === undefined ? {} : { variant: info.variant }),
          },
          experimental: { parentMessageID: info.parentID },
          content,
          time: info.time,
          cost: info.cost,
          tokens: info.tokens,
          metadata,
          ...(info.finish === undefined ? {} : { rawFinish: info.finish }),
          ...(info.error !== undefined
            ? { finish: "error" }
            : Schema.is(FinishReason)(info.finish)
              ? { finish: info.finish }
              : {}),
          ...(info.error === undefined
            ? {}
            : {
                error: {
                  type: info.error.name,
                  message: "message" in info.error.data ? info.error.data.message : info.error.name,
                  ...("responseBody" in info.error.data && info.error.data.responseBody !== undefined
                    ? { response: { body: info.error.data.responseBody } }
                    : {}),
                },
              }),
        },
      }
    })
  const observations = [...parts.values()].flatMap(({ part, sourceID, created, seq }) => {
    if (deleted.has(part.sessionID)) return []
    const text =
      part.type === "text" && part.synthetic && !part.ignored && messages.get(part.messageID)?.info.role === "user"
        ? part.text
        : part.type === "compaction"
          ? `Historical ${part.auto ? "automatic" : "manual"} compaction marker`
          : part.type === "subtask"
            ? `Historical subtask request for ${part.agent}: ${part.prompt}`
            : part.type === "retry"
              ? `Retry observed (attempt ${part.attempt}): ${part.error.data.message}`
              : part.type === "step-start"
                ? `Step started${part.snapshot ? ` at snapshot ${part.snapshot}` : ""}`
                : part.type === "step-finish"
                  ? `Step finished: ${part.reason}`
                  : part.type === "snapshot"
                    ? `Snapshot recorded: ${part.snapshot}`
                    : part.type === "patch"
                      ? `Patch recorded: ${part.files.join(", ")}`
                      : part.type === "agent" && messages.get(part.messageID)?.info.role === "assistant"
                        ? `Historical agent mention: ${part.name}`
                        : undefined
    if (text === undefined) return []
    const messageID = `msg_source_${part.id}`
    return [
      {
        aggregateID: part.sessionID,
        sourceID,
        seq: part.type === "text" ? (messages.get(part.messageID)?.seq ?? seq) : seq,
        partID: part.id,
        messageID,
        message: {
          id: messageID,
          type: "synthetic",
          text,
          time: { created },
          description: "Historical observation; no execution or scheduling authority",
          metadata: { historicalLegacyPart: part, parentMessageID: part.messageID },
        },
      },
    ]
  })
  return { messages, parts, deleted, states, updates, folded, observations }
}

export function reconcile(snapshot: Awaited<ReturnType<typeof EventSource.scan>>) {
  const folded = prepare(snapshot.events)
  const legacyAggregates = new Set(snapshot.events.map((event) => event.aggregate_id))
  if (!legacyAggregates.size) return
  const messageRows = new Map(snapshot.readModels.messages.map((row) => [row.payload.id, row]))
  const partRows = new Map(snapshot.readModels.parts.map((row) => [row.payload.id, row]))
  for (const [id, value] of folded.messages) {
    if (folded.deleted.has(value.aggregateID)) continue
    const witness = messageRows.get(id)
    if (!witness || !isDeepStrictEqual(witness.payload, value.info))
      throw new Error(`Source legacy message witness divergence: ${id}`)
  }
  for (const row of snapshot.readModels.messages) {
    if (!legacyAggregates.has(row.payload.sessionID)) continue
    if (folded.deleted.has(row.payload.sessionID) || !folded.messages.has(row.payload.id))
      throw new Error(`Source unexpected legacy message witness: ${row.payload.id}`)
  }
  for (const [id, value] of folded.parts) {
    if (folded.deleted.has(value.part.sessionID)) continue
    const witness = partRows.get(id)
    if (!witness || !isDeepStrictEqual(witness.payload, value.part))
      throw new Error(`Source legacy part witness divergence: ${id}`)
  }
  for (const row of snapshot.readModels.parts) {
    if (!legacyAggregates.has(row.payload.sessionID)) continue
    if (folded.deleted.has(row.payload.sessionID) || !folded.parts.has(row.payload.id))
      throw new Error(`Source unexpected legacy part witness: ${row.payload.id}`)
  }
  const normalize = (info: typeof EventSourceV1.SnapshotSession.Type) =>
    JSON.parse(
      JSON.stringify({
        ...info,
        bookmarked: info.bookmarked ?? false,
        cost: info.cost ?? 0,
        tokens: info.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    )
  for (const row of snapshot.readModels.sessions) {
    if (!legacyAggregates.has(row.payload.id)) continue
    const expected = folded.states.get(row.payload.id)
    if (
      folded.deleted.has(row.payload.id) ||
      !expected ||
      !isDeepStrictEqual(normalize(expected), normalize(row.payload))
    )
      throw new Error(`Source legacy Session witness divergence: ${row.payload.id}`)
  }
  for (const id of legacyAggregates)
    if (!folded.deleted.has(id) && !snapshot.readModels.sessions.some((row) => row.payload.id === id))
      throw new Error(`Missing source legacy Session witness: ${id}`)
}

/** Only self-contained bytes are admissible. This boundary never opens paths or fetches URIs. */
export function attachment(uri: string, mime: string, name?: string) {
  const match = /^data:([^;,]*);base64,([A-Za-z0-9+/]*={0,2})$/.exec(uri)
  if (!match || (match[1] && match[1] !== mime) || Buffer.from(match[2], "base64").toString("base64") !== match[2])
    throw new Error(`Historical external or invalid media requires unavailable representation: ${name ?? mime}`)
  return { mime, data: match[2], source: { type: "inline" as const }, ...(name === undefined ? {} : { name }) }
}
