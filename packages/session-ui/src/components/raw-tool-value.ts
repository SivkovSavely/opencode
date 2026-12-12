import type { JsonValue, SessionMessageAssistantTool } from "@opencode/client/promise"
import { Predicate } from "effect"

type RawRecord = Record<string, JsonValue>

type Attachment = { name?: string; mime?: string; description?: string }

type RawFiles = { attachments?: Attachment[]; outputPaths?: string[] }

type RawResponse = RawFiles & { value: JsonValue | undefined }

function record(value: JsonValue | undefined): value is RawRecord {
  return Predicate.isObject(value) && !Array.isArray(value)
}

function has(value: RawRecord, key: string) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function stored(tool: SessionMessageAssistantTool): RawRecord {
  if (!("metadata" in tool.state)) return {}
  const value = tool.state.metadata?.__opencode_raw_tool_details

  return record(value) ? value : {}
}

export function rawToolRequest(tool: SessionMessageAssistantTool): JsonValue | undefined {
  const raw = stored(tool)

  if (has(raw, "input")) return raw.input

  if (tool.state.status !== "streaming") return tool.state.input

  try {
    return JSON.parse(tool.state.input)
  } catch {
    return tool.state.input
  }
}

function attachment(value: JsonValue) {
  if (!record(value)) return

  const info: Attachment = {}

  if (Predicate.isString(value.name)) info.name = value.name

  if (Predicate.isString(value.filename)) info.name = value.filename

  if (Predicate.isString(value.mime)) info.mime = value.mime

  if (Predicate.isString(value.description)) info.description = value.description

  return Object.keys(info).length ? info : undefined
}

function safeContent(value: JsonValue) {
  if (!Array.isArray(value)) return value

  return value.map((item) => (record(item) && item.type === "file" ? { type: "file", ...attachment(item) } : item))
}

function safeResult(value: JsonValue) {
  if (!record(value) || value.type !== "content") return value

  return { ...value, value: safeContent(value.value) }
}

function contentResult(structured: JsonValue | undefined, content: JsonValue | undefined): JsonValue | undefined {
  const items = content === undefined ? undefined : safeContent(content)

  if (!Array.isArray(items) || !items.length) return structured

  if (items.length === 1 && record(items[0]) && items[0].type === "text" && Predicate.isString(items[0].text)) {
    if (structured === undefined || (record(structured) && !Object.keys(structured).length)) return items[0].text
  }

  if (structured !== undefined && (!record(structured) || Object.keys(structured).length)) {
    return { structured, content: items }
  }

  return { content: items }
}

export function rawToolResponse(tool: SessionMessageAssistantTool) {
  if (tool.state.status === "streaming" || tool.state.status === "running") return
  const raw = stored(tool)
  // Imported V1 presence flags are authoritative only for the fields they describe.
  const content = has(raw, "hasContent") ? (raw.hasContent ? raw.content : undefined) : tool.state.content
  const structured = raw.hasStructured === true ? raw.structured : undefined
  const error = has(raw, "error") ? raw.error : tool.state.status === "error" ? tool.state.error : undefined

  const provider =
    (has(raw, "providerExecuted") ? raw.providerExecuted : tool.executed) === true && raw.hasResult === true

  const value = () => {
    if (tool.state.status !== "error") {
      if (provider) return safeResult(raw.result)

      return raw.hasStructured === true || content !== undefined ? contentResult(structured, content) : raw.output
    }

    const failure: RawRecord = {}

    if (error !== undefined) failure.error = error

    if (provider) return { ...failure, result: safeResult(raw.result) }

    if (raw.hasStructured === true) failure.structured = raw.structured

    if (content !== undefined) failure.content = safeContent(content)

    if (error === undefined && content === undefined && raw.hasStructured !== true && has(raw, "output")) {
      failure.output = raw.output
    }

    return failure
  }

  const response: RawResponse = { value: value() }

  const attachments = [
    ...(Array.isArray(raw.attachments) ? raw.attachments : []),
    ...(Array.isArray(content) ? content.filter((item) => record(item) && item.type === "file") : []),
  ]
    .flatMap((item) => {
      const info = attachment(item)

      return info ? [info] : []
    })
    .filter((item, index, list) => list.findIndex((other) => JSON.stringify(other) === JSON.stringify(item)) === index)

  const outputPaths = Array.isArray(raw.outputPaths) ? raw.outputPaths.filter(Predicate.isString) : []

  if (attachments.length) response.attachments = attachments

  if (outputPaths.length) response.outputPaths = outputPaths

  return response
}

export function formatRawToolValue(value: JsonValue | RawFiles | undefined) {
  if (Predicate.isString(value)) return value

  if (value === undefined) return "undefined"

  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return undefined
  }
}
