export * as EventHistory from "./event-history.js"

import { Schema } from "effect"
import { ToolResultValue } from "@opencode/ai/effect"
import { FinishReason } from "@opencode/schema/llm"

import type { EventSource } from "./event-source.js"
import { EventLegacy } from "./event-legacy.js"

type SourceContent = Extract<EventSource.Envelope, { type: "session.next.tool.progress.1" }>["payload"]["content"]
type Checkpoint = { sourceID: string; timestamp: number; structured: Record<string, unknown>; content: SourceContent }
type Tool = {
  type: "tool"
  id: string
  name: string
  executed?: boolean
  experimental?: { sourcePartID: string }
  native: Record<string, unknown> & { checkpoints?: Checkpoint[] }
  state: {
    status: string
    input: string | Record<string, unknown>
    content?: SourceContent
    metadata?: Record<string, unknown>
    error?: { type: string; message: string }
  }
  time: { created: number; ran?: number; completed?: number }
}
type Content =
  | Tool
  | {
      type: "text" | "reasoning"
      text: string
      experimental?: { sourcePartID: string; timeCreated: number; searchable: boolean }
      native?: Record<string, unknown>
      time?: { created: number; completed?: number }
    }
type Fold = {
  messageID: string
  terminalID?: string
  completionSourceID?: string
  completionTimestamp?: number
  sources: string[]
  ordinals: Record<string, number>
  message: Record<string, unknown>
}

/** Pure historical read-model fold. It never constructs provider dispatch or scheduled retry fields. */
export function prepare(source: readonly EventSource.Envelope[]) {
  const assistants = new Map<
    string,
    Fold & {
      content: Content[]
      tools: Map<string, Tool>
      refs: Map<string, Content>
      time: { created: number; completed?: number }
    }
  >()
  const compactions = new Map<string, Fold>()
  const active = new Map<string, string>()
  const shells = new Map<string, Fold & { time: { created: number; completed?: number } }>()
  const bySource = new Map<string, Fold>()
  const key = (aggregate: string, message: string) => JSON.stringify([aggregate, message])
  for (const event of source) {
    const data = event.payload
    if (event.type === "session.next.shell.started.1") {
      const data = event.payload
      const time = { created: data.timestamp }
      const fold = {
        messageID: data.messageID,
        sources: [event.id],
        ordinals: {},
        time,
        message: {
          id: data.messageID,
          type: "shell",
          shellID: `sh_source_${data.callID}`,
          command: data.command,
          status: "historical",
          time,
          metadata: { historical: { callID: data.callID, terminalReasonUnavailable: true } },
        },
      }
      shells.set(key(event.aggregate_id, data.callID), fold)
      bySource.set(event.id, fold)
      continue
    }
    if (event.type === "session.next.shell.ended.1") {
      const data = event.payload
      const fold = shells.get(key(event.aggregate_id, data.callID))
      if (!fold || fold.terminalID) throw new Error(`Missing historical shell start: ${event.id}`)
      fold.terminalID = event.id
      fold.sources.push(event.id)
      fold.time.completed = data.timestamp
      const bytes = Buffer.byteLength(data.output)
      fold.message.output = { output: data.output, cursor: bytes, size: bytes, truncated: false }
      bySource.set(event.id, fold)
      continue
    }
    if (event.type === "session.next.step.started.1") {
      const data = event.payload
      const priorID = active.get(event.aggregate_id)
      const previous = priorID === undefined ? undefined : assistants.get(priorID)
      if (previous && !previous.terminalID) {
        previous.terminalID = previous.sources.at(-1)
        previous.completionSourceID = event.id
        previous.completionTimestamp = data.timestamp
        previous.time.completed = data.timestamp
      }
      const time = { created: data.timestamp }
      const content: Content[] = []
      const fold = {
        messageID: data.assistantMessageID,
        sources: [event.id],
        ordinals: {},
        content,
        tools: new Map<string, Tool>(),
        refs: new Map<string, Content>(),
        time,
        message: {
          id: data.assistantMessageID,
          type: "assistant",
          agent: data.agent,
          model: data.model,
          content,
          time,
          ...(data.snapshot === undefined ? {} : { snapshot: { start: data.snapshot } }),
        },
      }
      if (assistants.has(key(event.aggregate_id, data.assistantMessageID)))
        throw new Error(`Duplicate historical assistant start: ${event.id}`)
      assistants.set(key(event.aggregate_id, data.assistantMessageID), fold)
      active.set(event.aggregate_id, key(event.aggregate_id, data.assistantMessageID))
      bySource.set(event.id, fold)
      continue
    }
    if (event.type === "session.next.compaction.started.1") {
      const data = event.payload
      const fold = {
        messageID: data.messageID,
        sources: [event.id],
        ordinals: {},
        message: {
          id: data.messageID,
          type: "compaction",
          status: "completed",
          reason: data.reason,
          time: { created: data.timestamp },
        },
      }
      compactions.set(key(event.aggregate_id, data.messageID), fold)
      bySource.set(event.id, fold)
      continue
    }
    if (event.type === "session.next.compaction.ended.1") {
      const data = event.payload
      const fold = compactions.get(key(event.aggregate_id, data.messageID))
      if (!fold || fold.terminalID) throw new Error(`Missing/unsettled historical compaction start: ${event.id}`)
      if (fold.message.reason !== data.reason) throw new Error(`Historical compaction reason divergence: ${event.id}`)
      fold.terminalID = event.id
      fold.sources.push(event.id)
      fold.message.summary = data.text
      fold.message.time = { created: data.timestamp }
      fold.message.metadata = { recent: data.recent, historical: { recent: data.recent } }
      bySource.set(event.id, fold)
      continue
    }
    if (!("assistantMessageID" in data)) continue
    const fold = assistants.get(key(event.aggregate_id, data.assistantMessageID))
    if (!fold || fold.terminalID) throw new Error(`Missing/unsettled historical assistant start: ${event.id}`)
    fold.sources.push(event.id)
    bySource.set(event.id, fold)
    const add = (id: string, item: Content) => {
      if (fold.refs.has(id)) throw new Error(`Duplicate historical content identity: ${event.id}`)
      fold.ordinals[id] = fold.content.length
      fold.refs.set(id, item)
      fold.content.push(item)
    }
    switch (event.type) {
      case "session.next.text.started.1":
        add(event.payload.textID, {
          type: "text",
          text: "",
          experimental: { sourcePartID: event.payload.textID, timeCreated: data.timestamp, searchable: true },
          native: { historical: { sourceContentID: event.payload.textID, timeCreated: data.timestamp } },
        })
        break
      case "session.next.reasoning.started.1":
        add(event.payload.reasoningID, {
          type: "reasoning",
          text: "",
          time: { created: data.timestamp },
          native: {
            replayProviderMetadata: event.payload.providerMetadata,
            historical: {
              sourceContentID: event.payload.reasoningID,
              providerMetadata: event.payload.providerMetadata,
            },
          },
        })
        break
      case "session.next.text.ended.1":
      case "session.next.reasoning.ended.1": {
        const data = event.payload
        const item = fold.refs.get("textID" in data ? data.textID : data.reasoningID)
        if (!item || item.type === "tool") throw new Error(`Missing historical content start: ${event.id}`)
        item.text = data.text
        if (item.time) item.time.completed = data.timestamp
        if (event.type === "session.next.reasoning.ended.1" && event.payload.providerMetadata !== undefined)
          item.native = {
            ...item.native,
            replayProviderMetadata: event.payload.providerMetadata,
            historicalCompletion: { providerMetadata: event.payload.providerMetadata },
          }
        break
      }
      case "session.next.tool.input.started.1": {
        const data = event.payload
        const item: Tool = {
          type: "tool",
          id: data.callID,
          experimental: { sourcePartID: data.callID },
          name: data.name,
          native: {},
          state: { status: "streaming", input: "" },
          time: { created: data.timestamp },
        }
        fold.tools.set(data.callID, item)
        add(data.callID, item)
        break
      }
      case "session.next.tool.input.ended.1":
      case "session.next.tool.called.1":
      case "session.next.tool.progress.1":
      case "session.next.tool.success.1":
      case "session.next.tool.failed.1": {
        const data = event.payload
        const item = fold.tools.get(data.callID)
        if (!item) throw new Error(`Missing historical tool input: ${event.id}`)
        if (event.type === "session.next.tool.input.ended.1") {
          item.native.rawInput = event.payload.text
          item.state.input = event.payload.text
        }
        if (event.type === "session.next.tool.called.1") {
          item.name = event.payload.tool
          item.executed = event.payload.provider.executed
          item.native.provider = event.payload.provider
          item.native.replayProviderMetadata = event.payload.provider.metadata
          item.time.ran = event.payload.timestamp
          item.state = { status: "running", input: event.payload.input, metadata: {} }
        }
        if (event.type === "session.next.tool.progress.1") {
          const checkpoints = item.native.checkpoints ?? []
          checkpoints.push({
            sourceID: event.id,
            timestamp: data.timestamp,
            structured: event.payload.structured,
            content: event.payload.content,
          })
          item.native.checkpoints = checkpoints
          item.state.content = event.payload.content
        }
        if (event.type === "session.next.tool.success.1") {
          const result = ToolResultValue.make(event.payload.result ?? event.payload.structured)
          const content = event.payload.content.length
            ? event.payload.content
            : result.type === "content" && result.value.length
              ? result.value
              : [
                  {
                    type: "text" as const,
                    text: typeof result.value === "string" ? result.value : JSON.stringify(result.value),
                  },
                ]
          requireSelfContainedContent(content)
          item.state = { status: "completed", input: item.state.input, content }
          item.native.result = event.payload.result
          item.native.historicalResult = event.payload.result
          item.native.structured = event.payload.structured
          item.native.outputPaths = event.payload.outputPaths
          item.native.resultProvider = event.payload.provider
          item.native.replayResultMetadata = event.payload.provider.metadata
          item.executed = item.executed === true || event.payload.provider.executed
          item.time.completed = data.timestamp
        }
        if (event.type === "session.next.tool.failed.1") {
          const partial = item.state.content
          if (partial) requireSelfContainedContent(partial)
          const input = typeof item.state.input === "string" ? {} : item.state.input
          item.state = {
            status: "error",
            input,
            error: event.payload.error,
            ...(partial?.length ? { content: partial } : {}),
          }
          item.native.result = event.payload.result
          item.native.historicalResult = event.payload.result
          item.native.resultProvider = event.payload.provider
          item.native.replayResultMetadata = event.payload.provider.metadata
          item.executed = item.executed === true || event.payload.provider.executed
          item.time.completed = data.timestamp
        }
        break
      }
      case "session.next.step.ended.2":
        fold.terminalID = event.id
        fold.time.completed = data.timestamp
        fold.message.cost = event.payload.cost
        fold.message.tokens = event.payload.tokens
        fold.message.rawFinish = event.payload.finish
        if (Schema.is(FinishReason)(event.payload.finish)) fold.message.finish = event.payload.finish
        if (event.payload.snapshot !== undefined || event.payload.files !== undefined)
          fold.message.snapshot = {
            ...(fold.message.snapshot as object),
            ...(event.payload.snapshot === undefined ? {} : { end: event.payload.snapshot }),
            ...(event.payload.files === undefined ? {} : { files: event.payload.files }),
          }
        break
      case "session.next.step.failed.2":
        fold.terminalID = event.id
        fold.time.completed = data.timestamp
        fold.message.error = event.payload.error
        fold.message.finish = "error"
        break
    }
  }
  for (const fold of [...assistants.values(), ...compactions.values(), ...shells.values()]) {
    if (!fold.terminalID)
      throw new Error(
        `Unsettled historical assistant/compaction requires terminal evidence: ${fold.sources[0]} (${fold.messageID})`,
      )
  }
  for (const fold of assistants.values())
    if ([...fold.tools.values()].some((item) => item.time.completed === undefined))
      throw new Error(`Unsettled historical tool requires verified terminal evidence: ${fold.messageID}`)
  return bySource
}

function requireSelfContainedContent(content: SourceContent) {
  for (const item of content) if (item.type === "file") EventLegacy.attachment(item.uri, item.mime, item.name)
}
