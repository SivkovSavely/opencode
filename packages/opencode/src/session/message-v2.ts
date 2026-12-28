import { SessionID, MessageID } from "./schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderV2 } from "@opencode-ai/core/provider"
import {
  APIError,
  AbortedError,
  Assistant,
  AuthError,
  CompactionPart,
  ContextOverflowError,
  Info,
  OutputLengthError,
  Part,
  SubtaskPart,
  User,
  WithParts,
} from "@opencode-ai/core/v1/session"

import { NamedError } from "@opencode-ai/core/util/error"
import { APICallError, convertToModelMessages, LoadAPIKeyError, type ModelMessage, type UIMessage } from "ai"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SnapshotDiff } from "@opencode-ai/core/snapshot-diff"
import { NotFoundError } from "@/storage/storage"
import { and, asc } from "drizzle-orm"
import { desc } from "drizzle-orm"
import { eq } from "drizzle-orm"
import { inArray } from "drizzle-orm"
import { lt } from "drizzle-orm"
import { or } from "drizzle-orm"
import { getTableColumns, sql, type SQLWrapper } from "drizzle-orm"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { ProviderError } from "@/provider/error"
import { iife } from "@/util/iife"
import { errorMessage } from "@/util/error"
import { isMedia } from "@/util/media"
import type { SystemError } from "bun"
import type { Provider } from "@/provider/provider"
import { Effect, Schema } from "effect"
import { SessionQueueMigration } from "./queue-migration"

/** Error shape thrown by Bun's fetch() when gzip/br decompression fails mid-stream */
interface FetchDecompressionError extends Error {
  code: "ZlibError"
  errno: number
  path: string
}

export const SYNTHETIC_ATTACHMENT_PROMPT = "Attached media from tool result:"
export { isMedia }

function truncateToolOutput(text: string, maxChars?: number) {
  if (!maxChars || text.length <= maxChars) return text
  const omitted = text.length - maxChars
  return `${text.slice(0, maxChars)}\n[Tool output truncated for compaction: omitted ${omitted} chars]`
}

export const Event = {
  Updated: SessionV1.Event.MessageUpdated,
  Removed: SessionV1.Event.MessageRemoved,
  PartUpdated: SessionV1.Event.PartUpdated,
  PartDelta: SessionV1.Event.PartDelta,
  PartRemoved: SessionV1.Event.PartRemoved,
}

const Cursor = Schema.Struct({
  id: MessageID,
  time: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})
type Cursor = typeof Cursor.Type

const decodeCursor = Schema.decodeUnknownSync(Cursor)

export const cursor = {
  encode(input: Cursor) {
    return Buffer.from(JSON.stringify(input)).toString("base64url")
  },
  decode(input: string) {
    return decodeCursor(JSON.parse(Buffer.from(input, "base64url").toString("utf8")))
  },
}

// Keep oversized historical patches in SQLite, not in the JSON column decoder.
// The projection changes only the selected summary, never the stored record.
export function summaryProjection(data: SQLWrapper, path: string) {
  return sql`CASE
    WHEN length(CAST(${data} AS BLOB)) > ${SnapshotDiff.MAX_INPUT_BYTES}
      AND json_type(${data}, ${path}) = 'array'
    THEN (
      SELECT CASE WHEN
        total(length(CAST(json_quote(coalesce(json_extract(value, '$.patch'), '')) AS BLOB))) > ${SnapshotDiff.MAX_PATCH_BYTES}
        OR count(*) > ${SnapshotDiff.MAX_FILES + 1}
        OR max(length(json_extract(value, '$.file'))) > ${SnapshotDiff.MAX_PATH_CHARS}
        OR length(CAST(json_extract(${data}, ${path}) AS BLOB)) > ${SnapshotDiff.MAX_INPUT_BYTES * 2}
      THEN json_set(${data}, ${path}, json_array(json_object(
        'additions', total(json_extract(value, '$.additions')),
        'deletions', total(json_extract(value, '$.deletions')),
        'omitted', json_patch(json(CASE WHEN sum(CASE
          WHEN coalesce(json_extract(value, '$.file'), '') = ''
            AND json_extract(value, '$.omitted.files') IS NULL THEN 1 ELSE 0 END) > 0
          THEN json_object('reason', 'historical-budget')
          ELSE json_object('reason', 'historical-budget', 'files', sum(CASE
            WHEN coalesce(json_extract(value, '$.file'), '') != '' THEN 1
            ELSE coalesce(json_extract(value, '$.omitted.files'), 0) END))
        END), CASE WHEN max(coalesce(json_extract(value, '$.omitted.statisticsIncomplete'), 0)) = 1
          THEN json_object('statisticsIncomplete', json('true')) ELSE '{}' END)
      ))) ELSE ${data} END
      FROM json_each(${data}, ${path})
    )
    ELSE ${data}
  END`
}

const columns = {
  ...getTableColumns(MessageTable),
  data: summaryProjection(MessageTable.data, "$.summary.diffs").mapWith(MessageTable.data),
}

const info = (row: typeof MessageTable.$inferSelect): Info => {
  const value = {
    ...row.data,
    id: row.id,
    sessionID: row.session_id,
  } as Info
  if (value.role === "user" && value.format !== undefined) {
    value.format = Schema.decodeUnknownSync(SessionV1.Format)(value.format)
  }
  if (value.role !== "user" || !value.summary) return value
  return { ...value, summary: { ...value.summary, diffs: SnapshotDiff.limit(value.summary.diffs) } }
}

const part = (row: typeof PartTable.$inferSelect) =>
  ({
    ...row.data,
    id: row.id,
    sessionID: row.session_id,
    messageID: row.message_id,
  }) as Part

const older = (row: Cursor) =>
  or(lt(MessageTable.time_created, row.time), and(eq(MessageTable.time_created, row.time), lt(MessageTable.id, row.id)))

function hydrate(db: Database.Interface["db"], rows: (typeof MessageTable.$inferSelect)[]) {
  const ids = rows.map((row) => row.id)
  const partByMessage = new Map<string, Part[]>()
  return Effect.gen(function* () {
    if (ids.length > 0) {
      const partRows = yield* db
        .select()
        .from(PartTable)
        .where(inArray(PartTable.message_id, ids))
        .orderBy(PartTable.message_id, PartTable.id)
        .all()
        .pipe(Effect.orDie)
      for (const row of partRows) {
        const next = part(row)
        const list = partByMessage.get(row.message_id)
        if (list) list.push(next)
        else partByMessage.set(row.message_id, [next])
      }
    }

    return rows.map((row) => ({
      info: info(row),
      parts: partByMessage.get(row.id) ?? [],
    }))
  })
}

function providerMeta(metadata: Record<string, any> | undefined) {
  if (!metadata) return undefined
  const { providerExecuted: _, ...rest } = metadata
  return Object.keys(rest).length > 0 ? rest : undefined
}

export const TASK_RESUME_HINT =
  "The subagent may have made progress. If still needed, resume it by passing this task_id to the task tool."

function withTaskID(part: SessionV1.ToolPart, text: string, noResult = false) {
  if (part.tool !== "task" || part.state.status === "pending") return text
  const id = part.state.metadata?.sessionId
  if (!Schema.is(SessionID)(id)) return text
  const tag = `(task_id: ${id})`
  const tagged = text.includes(tag) ? text : `${text} ${tag}`
  if (noResult || text.endsWith(TASK_RESUME_HINT)) return tagged
  const interrupted =
    part.state.status === "running" ||
    part.state.metadata?.interrupted === true ||
    text === "Cancelled" ||
    tagged === `Task cancelled ${tag}`
  return interrupted ? `${tagged}. ${TASK_RESUME_HINT}` : tagged
}

export function contextParts(parts: SessionV1.Part[]) {
  if (!parts.some((part) => part.type === "file" && part.excluded)) return parts
  const result: SessionV1.Part[] = []
  for (const part of parts) {
    if (part.type !== "file" || !part.excluded) {
      result.push(part)
      continue
    }
    // Text uploads expand into a synthetic Read and its contents before the file.
    if (part.mime === "text/plain" && part.url.startsWith("data:")) {
      const read = result.at(-2)
      const body = result.at(-1)
      if (body?.type === "text" && body.synthetic && read?.type === "text" && read.synthetic &&
        read.text === `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`) {
        result.splice(-2)
      }
    }
    result.push({
      id: part.id,
      sessionID: part.sessionID,
      messageID: part.messageID,
      type: "text",
      text: `[${part.mime.startsWith("image/") ? "Image" : "Attachment"} removed by user to save tokens]`,
    })
  }
  return result
}

export const toModelMessagesEffect = Effect.fnUntraced(function* (
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number },
) {
  const result: UIMessage[] = []
  const toolNames = new Set<string>()
  // Track media from tool results that need to be injected as user messages
  // for providers that don't support that media type in tool results.
  //
  // OpenAI-compatible APIs only support string content in tool results, so we need
  // to extract media and inject as user messages. Some SDKs only support a subset
  // of media in tool results; e.g. Bedrock supports images but not PDFs there.
  //
  // Only apply this workaround if the model actually supports that media input -
  // otherwise unsupportedParts() will turn it into a user-visible error.
  const supportsMediaInToolResult = (attachment: { mime: string }) => {
    if (model.api.npm === "@ai-sdk/anthropic") return true
    if (model.api.npm === "@ai-sdk/openai") return true
    if (model.api.npm === "@ai-sdk/amazon-bedrock/mantle") return true
    if (model.api.npm === "@ai-sdk/amazon-bedrock") return attachment.mime.startsWith("image/")
    if (model.api.npm === "@ai-sdk/xai") return attachment.mime.startsWith("image/")
    if (model.api.npm === "@ai-sdk/google-vertex/anthropic") return true
    if (model.api.npm === "@ai-sdk/google") {
      const id = model.api.id.toLowerCase()
      return id.includes("gemini-3") && !id.includes("gemini-2")
    }
    return false
  }

  const toModelOutput = (options: { toolCallId: string; input: unknown; output: unknown }) => {
    const output = options.output
    if (typeof output === "string") {
      return { type: "text", value: output }
    }

    if (typeof output === "object") {
      const outputObject = output as {
        text: string
        attachments?: Array<{ mime: string; url: string }>
      }
      const attachments = (outputObject.attachments ?? []).filter((attachment) => {
        return attachment.url.startsWith("data:") && attachment.url.includes(",")
      })

      return {
        type: "content",
        value: [
          ...(outputObject.text ? [{ type: "text", text: outputObject.text }] : []),
          ...attachments.map((attachment) => ({
            type: "media",
            mediaType: attachment.mime,
            data: iife(() => {
              const commaIndex = attachment.url.indexOf(",")
              return commaIndex === -1 ? attachment.url : attachment.url.slice(commaIndex + 1)
            }),
          })),
        ],
      }
    }

    return { type: "json", value: output as never }
  }

  for (const msg of input) {
    // Keep informational input with the invocation that consumed it, not in task selection.
    if (msg.info.role === "assistant") {
      for (const [index, notice] of (msg.info.watchNotifications ?? []).entries()) {
        result.push({ id: `${msg.info.id}:watch:${index}`, role: "user", parts: [{ type: "text", text: notice.text }] })
      }
    }
    if (msg.parts.length === 0) continue

    if (msg.info.role === "user") {
      const userMessage: UIMessage = {
        id: msg.info.id,
        role: "user",
        parts: [],
      }
      for (const part of contextParts(msg.parts)) {
        // User message parts should never be empty
        if (part.type === "text" && !part.ignored && part.text !== "")
          userMessage.parts.push({
            type: "text",
            text: part.text,
          })
        // text/plain and directory files are converted into text parts, ignore them
        if (
          part.type === "file" &&
          part.mime !== "text/plain" &&
          part.mime !== "application/x-directory" &&
          part.mime !== "application/x-opencode-skill"
        ) {
          if (options?.stripMedia && isMedia(part.mime)) {
            userMessage.parts.push({
              type: "text",
              text: `[Attached ${part.mime}: ${part.filename ?? "file"}]`,
            })
          } else {
            userMessage.parts.push({
              type: "file",
              url: part.url,
              mediaType: part.mime,
              filename: part.filename,
            })
          }
        }

        if (part.type === "compaction") {
          userMessage.parts.push({
            type: "text",
            text: "What did we do so far?",
          })
        }
        if (part.type === "subtask") {
          userMessage.parts.push({
            type: "text",
            text: "The following tool was executed by the user",
          })
        }
      }
      if (userMessage.parts.length > 0) result.push(userMessage)
    }

    if (msg.info.role === "assistant") {
      const differentModel = `${model.providerID}/${model.id}` !== `${msg.info.providerID}/${msg.info.modelID}`
      const media: Array<{ mime: string; url: string; filename?: string }> = []
      const nonAbortError = !!msg.info.error && !AbortedError.isInstance(msg.info.error)
      const noticeTools = msg.parts.filter(
        (part) =>
          part.type === "tool" &&
          part.state.status === "error" &&
          typeof part.state.metadata?.interruptionNoticeRequestID === "string",
      )
      const noticeProjection = noticeTools.length > 0
      const completedSiblings = noticeProjection
        ? msg.parts.filter((part) => part.type === "tool" && part.state.status === "completed").slice(0, 20)
        : []
      const completedSiblingIDs = new Set(completedSiblings.map((part) => part.id))
      const omittedCompletedSiblings = noticeProjection
        ? msg.parts.filter((part) => part.type === "tool" && part.state.status === "completed").slice(20)
        : []

      if (
        msg.info.error &&
        !noticeProjection &&
        !(
          AbortedError.isInstance(msg.info.error) &&
          msg.parts.some((part) => part.type !== "step-start" && part.type !== "reasoning")
        )
      ) {
        continue
      }
      const assistantMessage: UIMessage = {
        id: msg.info.id,
        role: "assistant",
        parts: [],
      }
      // Anthropic adaptive thinking can persist assistant turns like:
      // step-start, reasoning(signature), text(""), step-start,
      // reasoning(signature). The empty text part is a structural separator,
      // but it does not carry the signature metadata itself. Dropping it shifts
      // signed thinking positions after step-start splitting/provider regrouping;
      // keeping it as "" is filtered by the AI SDK and rejected by Anthropic.
      // It is unclear whether this shape originates in our stream processing,
      // a proxy, or a lower-level library, but preserving a non-empty separator
      // here is the only safe replay point we have.
      // Use a single space so the separator survives replay without changing
      // the neighboring signed reasoning blocks.
      const hasSignedReasoning = msg.parts.some((part) => {
        if (part.type !== "reasoning") return false
        return part.metadata?.anthropic?.signature != null
      })
      for (const part of msg.parts) {
        if (
          noticeProjection &&
          part.type === "tool" &&
          part.state.status === "completed" &&
          !completedSiblingIDs.has(part.id)
        )
          continue
        if (
          nonAbortError &&
          noticeProjection &&
          !(
            part.type === "tool" &&
            ((part.state.status === "completed" && completedSiblingIDs.has(part.id)) ||
              (part.state.status === "error" && typeof part.state.metadata?.interruptionNoticeRequestID === "string"))
          )
        )
          continue
        if (part.type === "text") {
          const text = part.text === "" && hasSignedReasoning ? " " : part.text
          assistantMessage.parts.push({
            type: "text",
            text,
            ...(differentModel ? {} : { providerMetadata: part.metadata }),
          })
        }
        if (part.type === "step-start")
          assistantMessage.parts.push({
            type: "step-start",
          })
        if (part.type === "tool") {
          toolNames.add(part.tool)
          if (part.state.status === "completed") {
            const outputText = part.state.time.compacted
              ? "[Old tool result content cleared]"
              : truncateToolOutput(part.state.output, noticeProjection ? 2_000 : options?.toolOutputMaxChars)
            const attachments = part.state.time.compacted || options?.stripMedia ? [] : (part.state.attachments ?? [])

            // For providers that don't support media in tool results, extract media files
            // (images, PDFs) to be sent as a separate user message
            const mediaAttachments = attachments.filter((a) => isMedia(a.mime))
            const extractedMedia = mediaAttachments.filter((a) => !supportsMediaInToolResult(a))
            if (extractedMedia.length > 0) {
              media.push(...extractedMedia)
            }
            const finalAttachments = attachments.filter((a) => !isMedia(a.mime) || supportsMediaInToolResult(a))

            const output =
              finalAttachments.length > 0
                ? {
                    text: outputText,
                    attachments: finalAttachments,
                  }
                : outputText

            assistantMessage.parts.push({
              type: ("tool-" + part.tool) as `tool-${string}`,
              state: "output-available",
              toolCallId: part.callID,
              input: part.state.input,
              output,
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
          }
          if (part.state.status === "error") {
            const noResult =
              part.state.metadata?.crashInterrupted === true ||
              typeof part.state.metadata?.interruptionNoticeRequestID === "string"
            const output =
              !noResult && part.state.metadata?.interrupted === true ? part.state.metadata.output : undefined
            // Raw crash fragments are diagnostic metadata, not structured model arguments.
            if (typeof output === "string") {
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-available",
                toolCallId: part.callID,
                input: part.state.input,
                output: withTaskID(part, output),
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            } else {
              const error = withTaskID(part, part.state.error, noResult)
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-error",
                toolCallId: part.callID,
                input: part.state.input,
                errorText: noResult ? `${error}\nInterrupted call outcome is unknown. Do not replay this call.` : error,
                ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
                ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
              })
            }
          }
          // Handle pending/running tool calls to prevent dangling tool_use blocks
          // Anthropic/Claude APIs require every tool_use to have a corresponding tool_result
          if (part.state.status === "pending" || part.state.status === "running")
            assistantMessage.parts.push({
              type: ("tool-" + part.tool) as `tool-${string}`,
              state: "output-error",
              toolCallId: part.callID,
              input: part.state.input,
              errorText: withTaskID(part, "[Tool execution was interrupted]"),
              ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
              ...(differentModel ? {} : { callProviderMetadata: providerMeta(part.metadata) }),
            })
        }
        if (part.type === "reasoning") {
          if (differentModel) {
            if (part.text.trim().length > 0)
              assistantMessage.parts.push({
                type: "text",
                text: part.text,
              })
            continue
          }
          assistantMessage.parts.push({
            type: "reasoning",
            text: part.text,
            providerMetadata: part.metadata,
          })
        }
      }
      if (noticeProjection && omittedCompletedSiblings.length > 0)
        assistantMessage.parts.push({
          type: "text",
          text: `Completed sibling calls omitted from this bounded history projection: ${omittedCompletedSiblings.length}. Do not repeat them. Retrieve the full assistant message through GET /session/${msg.info.sessionID}/message/${msg.info.id}.`,
        })
      if (assistantMessage.parts.length > 0) {
        result.push(assistantMessage)
        // Inject pending media as a user message for providers that don't support
        // media (images, PDFs) in tool results
        if (media.length > 0) {
          result.push({
            id: MessageID.ascending(),
            role: "user",
            parts: [
              {
                type: "text" as const,
                text: SYNTHETIC_ATTACHMENT_PROMPT,
              },
              ...media.map((attachment) => ({
                type: "file" as const,
                url: attachment.url,
                mediaType: attachment.mime,
                filename: attachment.filename,
              })),
            ],
          })
        }
      }
    }
  }

  const tools = Object.fromEntries(Array.from(toolNames).map((toolName) => [toolName, { toModelOutput }]))

  return yield* Effect.promise(() =>
    convertToModelMessages(
      result.filter((msg) => msg.parts.some((part) => part.type !== "step-start")),
      {
        //@ts-expect-error (convertToModelMessages expects a ToolSet but only actually needs tools[name]?.toModelOutput)
        tools,
      },
    ),
  )
})

export function toModelMessages(
  input: WithParts[],
  model: Provider.Model,
  options?: { stripMedia?: boolean; toolOutputMaxChars?: number },
): Promise<ModelMessage[]> {
  return Effect.runPromise(toModelMessagesEffect(input, model, options))
}

export const page = Effect.fn("MessageV2.page")(function* (input: {
  sessionID: SessionID
  limit: number
  before?: string
}) {
  const { db } = yield* Database.Service
  yield* SessionQueueMigration.ensure(input.sessionID)
  const before = input.before ? cursor.decode(input.before) : undefined
  const where = before
    ? and(eq(MessageTable.session_id, input.sessionID), older(before))
    : eq(MessageTable.session_id, input.sessionID)
  const rows = yield* db
    .select(columns)
    .from(MessageTable)
    .where(and(where, SessionQueueMigration.visible))
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
    .limit(input.limit + 1)
    .all()
    .pipe(Effect.orDie)
  if (rows.length === 0) {
    const row = yield* db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(eq(SessionTable.id, input.sessionID))
      .get()
      .pipe(Effect.orDie)
    if (!row) return yield* new NotFoundError({ message: `Session not found: ${input.sessionID}` })
    return {
      items: [] as WithParts[],
      more: false,
    }
  }

  const more = rows.length > input.limit
  const slice = more ? rows.slice(0, input.limit) : rows
  const items = yield* hydrate(db, slice)
  items.reverse()
  const tail = slice.at(-1)
  return {
    items,
    more,
    cursor: more && tail ? cursor.encode({ id: tail.id, time: tail.time_created }) : undefined,
  }
})

export const latestStructured = Effect.fn("MessageV2.latestStructured")(function* (sessionID: SessionID, revert?: MessageID) {
  const { db } = yield* Database.Service
  const row = yield* db
    .select({ id: MessageTable.id })
    .from(MessageTable)
    .where(and(
      eq(MessageTable.session_id, sessionID),
      SessionQueueMigration.visible,
      revert ? lt(MessageTable.id, revert) : undefined,
      sql`json_extract(${MessageTable.data}, '$.role') = 'user'`,
      sql`json_extract(${MessageTable.data}, '$.format.type') = 'json_schema'`,
    ))
    .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row?.id
})

export function stream(sessionID: SessionID) {
  return readHistory(sessionID)
}

function readHistory(sessionID: SessionID, stop?: (message: WithParts) => boolean) {
  const size = 50
  return Effect.gen(function* () {
    const result = [] as WithParts[]
    let before: string | undefined
    while (true) {
      const next = yield* page({ sessionID, limit: size, before }).pipe(
        Effect.catchIf(NotFoundError.isInstance, () =>
          Effect.succeed({ items: [] as WithParts[], more: false, cursor: undefined }),
        ),
      )
      if (next.items.length === 0) break
      for (let i = next.items.length - 1; i >= 0; i--) {
        const item = next.items[i]
        if (!item) continue
        result.push(item)
        if (stop?.(item)) return result
      }
      if (!next.more || !next.cursor) break
      before = next.cursor
    }
    return result
  })
}

export function parts(messageID: MessageID) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    const rows = yield* db
      .select()
      .from(PartTable)
      .where(eq(PartTable.message_id, messageID))
      .orderBy(PartTable.id)
      .all()
      .pipe(Effect.orDie)
    return rows.map(part)
  })
}

export const getInfo = Effect.fn("MessageV2.getInfo")(function* (input: {
  sessionID: SessionID
  messageID: MessageID
}) {
  const { db } = yield* Database.Service
  const row = yield* db
    .select(columns)
    .from(MessageTable)
    .where(and(eq(MessageTable.id, input.messageID), eq(MessageTable.session_id, input.sessionID)))
    .get()
    .pipe(Effect.orDie)
  if (!row) return yield* new NotFoundError({ message: `Message not found: ${input.messageID}` })
  return info(row)
})

export const get = Effect.fn("MessageV2.get")(function* (input: { sessionID: SessionID; messageID: MessageID }) {
  return {
    info: yield* getInfo(input),
    parts: yield* parts(input.messageID),
  }
})

export const turn = Effect.fn("MessageV2.turn")(function* (input: { sessionID: SessionID; messageID: MessageID }) {
  const database = yield* Database.Service
  yield* SessionQueueMigration.ensure(input.sessionID)
  const rows = yield* database.db
    .select(columns)
    .from(MessageTable)
    .where(
      and(
        eq(MessageTable.session_id, input.sessionID),
        SessionQueueMigration.visible,
        or(
          eq(MessageTable.id, input.messageID),
          and(
            sql`json_extract(${MessageTable.data}, '$.role') = 'assistant'`,
            sql`json_extract(${MessageTable.data}, '$.parentID') = ${input.messageID}`,
          ),
        ),
      ),
    )
    .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
    .all()
    .pipe(Effect.orDie)
  return yield* hydrate(database.db, rows)
})

export function filterCompacted(msgs: Iterable<WithParts>) {
  const result = [] as WithParts[]
  const stop = compactionBoundary()
  for (const msg of msgs) {
    result.push(msg)
    if (stop(msg)) break
  }
  result.reverse()
  const compactionIndex = result.findLastIndex(
    (msg) =>
      msg.info.role === "user" &&
      msg.parts.some((item): item is CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined),
  )
  const compaction = result[compactionIndex]
  const part = compaction?.parts.find(
    (item): item is CompactionPart => item.type === "compaction" && item.tail_start_id !== undefined,
  )
  const summaryIndex = compaction
    ? result.findIndex(
        (msg, index) =>
          index > compactionIndex &&
          msg.info.role === "assistant" &&
          msg.info.summary &&
          msg.info.parentID === compaction.info.id,
      )
    : -1
  const tailIndex = part?.tail_start_id ? result.findIndex((msg) => msg.info.id === part.tail_start_id) : -1
  if (tailIndex >= 0 && tailIndex < compactionIndex && summaryIndex > compactionIndex) {
    return [
      ...result.slice(compactionIndex, summaryIndex + 1),
      ...result.slice(tailIndex, compactionIndex),
      ...result.slice(summaryIndex + 1),
    ]
  }
  return result
}

export const filterCompactedEffect = Effect.fnUntraced(function* (sessionID: SessionID) {
  return filterCompacted(yield* readHistory(sessionID, compactionBoundary()))
})

function compactionBoundary() {
  const completed = new Set<string>()
  let retain: MessageID | undefined
  return (msg: WithParts) => {
    if (retain) return msg.info.id === retain
    if (msg.info.role === "user" && completed.has(msg.info.id)) {
      const part = msg.parts.find((item): item is CompactionPart => item.type === "compaction")
      if (!part) return false
      retain = part.tail_start_id
      return !retain || msg.info.id === retain
    }
    if (msg.info.role === "assistant" && msg.info.summary && msg.info.finish && !msg.info.error)
      completed.add(msg.info.parentID)
    return false
  }
}

// filterCompacted reorders messages for model consumption
// ([compaction-user, summary, ...retained tail..., continue-user]), so array
// position is not chronological. IDs are only a deterministic tie-breaker
// because imported messages do not necessarily have monotonic IDs.
export function latest(msgs: WithParts[]) {
  let user: User | undefined
  let assistant: Assistant | undefined
  let finished: Assistant | undefined
  const users = new Map(msgs.flatMap((msg) => (msg.info.role === "user" ? [[msg.info.id, msg] as const] : [])))
  const settledSubtaskIDs = new Set<string>()
  const unstartedSubtaskIDs = new Set<string>()
  const settledSubtaskCounts = new Map<string, number>()
  for (const msg of msgs) {
    const info = msg.info
    if (info.role === "user" && isAfter(info, user)) user = info
    if (info.role === "assistant" && isAfter(info, assistant)) assistant = info
    if (info.role === "assistant" && info.finish && isAfter(info, finished)) finished = info
    if (info.role !== "assistant" || !info.parentID) continue
    const parent = users.get(info.parentID)
    if (!parent) continue
    for (const part of msg.parts) {
      if (
        part.type !== "tool" ||
        part.tool !== "task" ||
        (part.state.status !== "running" && part.state.status !== "completed" && part.state.status !== "error")
      )
        continue
      const subtaskPartID = part.state.input.subtaskPartID
      if (typeof subtaskPartID === "string") {
        if (part.state.status === "completed" || part.state.status === "error") settledSubtaskIDs.add(subtaskPartID)
        else if (!part.state.metadata) unstartedSubtaskIDs.add(subtaskPartID)
        continue
      }
      const subtask = parent.parts.find(
        (item): item is SubtaskPart =>
          item.type === "subtask" &&
          item.prompt === part.state.input.prompt &&
          item.description === part.state.input.description &&
          item.agent === part.state.input.subagent_type &&
          item.command === part.state.input.command,
      )
      if (!subtask) continue
      const key = JSON.stringify([parent.info.id, subtask.prompt, subtask.description, subtask.agent, subtask.command])
      if (part.state.status === "completed" || part.state.status === "error") {
        settledSubtaskCounts.set(key, (settledSubtaskCounts.get(key) ?? 0) + 1)
        continue
      }
      if (part.state.status === "running" && !part.state.metadata) unstartedSubtaskIDs.add(subtask.id)
    }
  }
  const tasks = msgs.flatMap((m) =>
    m.parts.filter((p): p is CompactionPart | SubtaskPart => {
      const afterFinished = !finished || isAfter(m.info, finished)
      if (p.type === "compaction") return afterFinished
      if (p.type !== "subtask" || settledSubtaskIDs.has(p.id)) return false
      if (unstartedSubtaskIDs.has(p.id)) return true
      const key = JSON.stringify([m.info.id, p.prompt, p.description, p.agent, p.command])
      const settled = settledSubtaskCounts.get(key) ?? 0
      if (settled > 0) {
        settledSubtaskCounts.set(key, settled - 1)
        return false
      }
      return afterFinished
    }),
  )
  return { user, assistant, finished, tasks }
}

function isAfter(info: Info, other?: Info) {
  if (!other) return true
  if (info.time.created !== other.time.created) return info.time.created > other.time.created
  return info.id > other.id
}

export function fromError(
  e: unknown,
  ctx: { providerID: ProviderV2.ID; aborted?: boolean },
): NonNullable<Assistant["error"]> {
  switch (true) {
    case e instanceof DOMException && e.name === "AbortError":
      return new AbortedError(
        { message: e.message },
        {
          cause: e,
        },
      ).toObject()
    case OutputLengthError.isInstance(e):
      return e
    case LoadAPIKeyError.isInstance(e):
      return new AuthError(
        {
          providerID: ctx.providerID,
          message: e.message,
        },
        { cause: e },
      ).toObject()
    case (e as SystemError)?.code === "ECONNRESET":
      return new APIError(
        {
          message: "Connection reset by server",
          isRetryable: true,
          metadata: {
            code: (e as SystemError).code ?? "",
            syscall: (e as SystemError).syscall ?? "",
            message: (e as SystemError).message ?? "",
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof Error && (e as FetchDecompressionError).code === "ZlibError":
      if (ctx.aborted) {
        return new AbortedError({ message: e.message }, { cause: e }).toObject()
      }
      return new APIError(
        {
          message: "Response decompression failed",
          isRetryable: true,
          metadata: {
            code: (e as FetchDecompressionError).code,
            message: e.message,
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof ProviderError.HeaderTimeoutError:
      return new APIError(
        {
          message: e.message,
          isRetryable: true,
          metadata: {
            code: e.name,
            timeoutMs: String(e.ms),
          },
        },
        { cause: e },
      ).toObject()
    case e instanceof ProviderError.ResponseStreamError:
      return new APIError(
        {
          message: e.message,
          isRetryable: true,
          metadata: {
            code: e.name,
          },
        },
        { cause: e },
      ).toObject()
    case APICallError.isInstance(e):
      const parsed = ProviderError.parseAPICallError({
        providerID: ctx.providerID,
        error: e,
      })
      if (parsed.type === "context_overflow") {
        return new ContextOverflowError(
          {
            message: parsed.message,
            responseBody: parsed.responseBody,
          },
          { cause: e },
        ).toObject()
      }

      return new APIError(
        {
          message: parsed.message,
          statusCode: parsed.statusCode,
          isRetryable: parsed.isRetryable,
          responseHeaders: parsed.responseHeaders,
          responseBody: parsed.responseBody,
          metadata: parsed.metadata,
        },
        { cause: e },
      ).toObject()
    case e instanceof Error:
      return new NamedError.Unknown({ message: errorMessage(e) }, { cause: e }).toObject()
    default:
      try {
        const parsed = ProviderError.parseStreamError(e)
        if (parsed) {
          if (parsed.type === "context_overflow") {
            return new ContextOverflowError(
              {
                message: parsed.message,
                responseBody: parsed.responseBody,
              },
              { cause: e },
            ).toObject()
          }
          return new APIError(
            {
              message: parsed.message,
              isRetryable: parsed.isRetryable,
              responseBody: parsed.responseBody,
            },
            {
              cause: e,
            },
          ).toObject()
        }
      } catch {}
      return new NamedError.Unknown({ message: JSON.stringify(e) }, { cause: e }).toObject()
  }
}

export * as MessageV2 from "./message-v2"
export const node = LayerNode.group([Database.node])
