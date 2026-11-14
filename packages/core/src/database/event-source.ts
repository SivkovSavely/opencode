export * as EventSource from "./event-source.js"

import { Schema } from "effect"
import { setImmediate } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import { EventData } from "./event-data.js"
import { EventSourceV1, Manifest, Payloads, ProjectedMessage, Input, type Type } from "./event-source-v1.js"

export const Pin = "2931c950db2ac2c499ab10bf509239d1c6c69963"
const id = Schema.String.check(Schema.isStartingWith("ses"))
const sequence = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)
const Row = Schema.Struct({
  id: Schema.String.check(Schema.isStartingWith("evt_")),
  aggregate_id: id,
  seq: sequence,
  type: Schema.String,
  data: Schema.Unknown,
})
const Position = Schema.Struct({
  source_rowid: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(-Number.MAX_SAFE_INTEGER),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
})
const Stored = Schema.Struct({
  ...Row.fields,
  ...Position.fields,
  source_storage: Schema.Literals(["text", "blob"]),
  data: Schema.Uint8Array,
})
const Owner = Schema.Struct({
  aggregate_id: id,
  seq: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(-1),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
  owner_id: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
})
const Membership = Schema.Struct({ id, project_id: Schema.String, parent_id: Schema.NullOr(id) })
const Message = Schema.Struct({ id: Schema.String.check(Schema.isStartingWith("msg")), session_id: id })
const Part = Schema.Struct({
  id: Schema.String.check(Schema.isStartingWith("prt")),
  session_id: id,
  message_id: Message.fields.id,
})

export function validate(input: unknown, options = { maxBytes: 64 * 1024 * 1024 }) {
  return validatePayload(Schema.decodeUnknownSync(Row)(input), options)
}

function validatePayload(row: typeof Row.Type, options: { maxBytes: number }) {
  const decode = Manifest.get(row.type)
  if (!decode) throw new Error(`Unknown pinned V1 durable type/version: ${row.type} (${row.id})`)
  const data = EventData.decode(row.data, options)
  const decoded = decode(data)
  if (decoded.sessionID !== row.aggregate_id) throw new Error(`Source aggregate mismatch: ${row.id}`)
  if ("info" in decoded && "sessionID" in decoded.info && decoded.info.sessionID !== row.aggregate_id)
    throw new Error(`Source message membership mismatch: ${row.id}`)
  if ("info" in decoded && "projectID" in decoded.info && decoded.info.id !== row.aggregate_id)
    throw new Error(`Source session identity mismatch: ${row.id}`)
  if ("part" in decoded && decoded.part.sessionID !== row.aggregate_id)
    throw new Error(`Source part membership mismatch: ${row.id}`)
  // Only the schema-decoded view supplies authority. Raw JSON retains unknown extensions as provenance.
  return {
    id: row.id,
    aggregate_id: row.aggregate_id,
    seq: row.seq,
    type: row.type,
    data,
    payload: decoded,
  } as Envelope
}

// The manifest lookup and decoder above establish this correlation at the storage boundary.
export type Envelope = {
  [T in Type]: {
    id: string
    aggregate_id: string
    seq: number
    type: T
    data: Record<string, unknown>
    payload: (typeof Payloads)[T]["Type"]
  }
}[Type]

/** Explicit isolated-copy operation; never imports Database or bootstraps/migrates a source. */
export async function scan(input: {
  path: string
  maxBytes: number
  maxTotalBytes?: number
  pageSize?: number
  maxRows?: number
  signal?: AbortSignal
}) {
  const pageSize = input.pageSize ?? 256
  const maxRows = input.maxRows ?? 100000
  const maxTotalBytes = input.maxTotalBytes ?? 256 * 1024 * 1024
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 4096 ||
    !Number.isSafeInteger(maxRows) ||
    maxRows < 1
  )
    throw new Error("Invalid source scan bounds")
  if (
    !Number.isSafeInteger(input.maxBytes) ||
    input.maxBytes < 1 ||
    input.maxBytes > 0xffffffff ||
    !Number.isSafeInteger(maxTotalBytes) ||
    maxTotalBytes < 1
  )
    throw new Error("Invalid source scan byte bounds")
  input.signal?.throwIfAborted()
  const source = await open(input.path)
  try {
    source.exec("BEGIN")
    let snapshotBytes = 0
    const read = async (table: string, columns: string) => {
      const count = Schema.decodeUnknownSync(Schema.Struct({ count: sequence }))(
        source.all(`SELECT count(*) AS count FROM ${table}`)[0],
      )
      if (count.count > maxRows) throw new Error(`Source ${table} exceeds row limit`)
      const fields = source
        .all(`PRAGMA table_info(${table})`)
        .map((column) => Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(column).name)
      const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
      const size = fields.map((field) => `coalesce(length(CAST(${quote(field)} AS BLOB)),0)`).join("+")
      const bytes = Schema.decodeUnknownSync(Schema.Struct({ bytes: Schema.Number }))(
        source.all(`SELECT total(${size}) AS bytes FROM ${table}`)[0],
      ).bytes
      if (bytes > maxTotalBytes - snapshotBytes) throw new Error("Source exceeds snapshot byte limit")
      if (source.all(`SELECT 1 FROM ${table} WHERE ${size} > ? LIMIT 1`, input.maxBytes).length)
        throw new Error(`Source ${table} snapshot payload exceeds byte limit`)
      const encodedColumns = fields.flatMap((field, index) => [
        `typeof(${quote(field)}) AS __source_type_${index}`,
        `CAST(${quote(field)} AS BLOB) AS __source_bytes_${index}`,
      ])
      const rows: unknown[] = []
      let cursor: number | null = null
      while (true) {
        input.signal?.throwIfAborted()
        const page = source.all(
          `SELECT rowid AS source_rowid, ${columns}, ${encodedColumns.join(", ")} FROM ${table} ${cursor === null ? "" : "WHERE rowid > ?"} ORDER BY rowid LIMIT ?`,
          ...(cursor === null ? [pageSize] : [cursor, pageSize]),
        )
        if (rows.length + page.length > maxRows) throw new Error(`Source ${table} exceeds row limit`)
        if (!page.length) return rows
        for (const row of page) {
          const position = Schema.decodeUnknownSync(Position)(row)
          const stored = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(row)
          const normalized = {
            source_rowid: position.source_rowid,
            ...Object.fromEntries(
              fields.map((field, index) => [
                field,
                stored[`__source_type_${index}`] === "text"
                  ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                      Schema.decodeUnknownSync(Schema.Uint8Array)(stored[`__source_bytes_${index}`]),
                    )
                  : stored[field],
              ]),
            ),
          }
          snapshotBytes += Buffer.byteLength(JSON.stringify(normalized))
          if (snapshotBytes > maxTotalBytes) throw new Error("Source exceeds snapshot byte limit")
          cursor = position.source_rowid
          rows.push(normalized)
        }
        await setImmediate()
      }
    }
    // First read establishes the SQLite snapshot; all subsequent pages and membership reads share it.
    const owners = (await read("event_sequence", "aggregate_id, seq, owner_id")).map((row) =>
      Schema.decodeUnknownSync(Owner)(row),
    )
    const projectRows = await read("project", "*")
    const projects = new Set(
      projectRows.map((row) => Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(row).id),
    )
    // Full snapshots are witnesses, never substitutes for omitted durable events.
    const sessionRows = await read("session", "*")
    const messageRows = await read("message", "*")
    const durableRows = await read("session_message", "*")
    const partRows = await read("part", "*")
    const inputRows = await read("session_input", "*")
    const readModels = decodeReadModels(
      { projectRows, sessionRows, messageRows, durableRows, partRows, inputRows },
      input.maxBytes,
    )
    const sessions = sessionRows.map((row) => Schema.decodeUnknownSync(Membership)(row))
    const messages = messageRows.map((row) => Schema.decodeUnknownSync(Message)(row))
    const durableMessages = durableRows.map((row) => Schema.decodeUnknownSync(Message)(row))
    const parts = partRows.map((row) => Schema.decodeUnknownSync(Part)(row))
    // Refuse oversized stored values in SQLite before materializing a page of payloads in JS.
    const count = Schema.decodeUnknownSync(Schema.Struct({ count: sequence }))(
      source.all("SELECT count(*) AS count FROM event")[0],
    )
    if (count.count > maxRows) throw new Error("Source event exceeds row limit")
    const oversized = source.all(
      "SELECT 1 FROM event WHERE length(CAST(data AS BLOB)) > ? LIMIT 1",
      input.maxBytes + 1048576,
    )
    if (oversized.length) throw new Error("Source stored payload exceeds byte limit")
    const stored = Schema.decodeUnknownSync(Schema.Struct({ bytes: Schema.Number }))(
      source.all("SELECT total(length(CAST(data AS BLOB))) AS bytes FROM event")[0],
    )
    if (stored.bytes > maxTotalBytes - snapshotBytes) throw new Error("Source exceeds snapshot byte limit")
    const events: Envelope[] = []
    let cursor: number | null = null
    let totalBytes = snapshotBytes
    while (true) {
      input.signal?.throwIfAborted()
      const page = source.all(
        `SELECT rowid AS source_rowid, id, aggregate_id, seq, type, typeof(data) AS source_storage, CAST(data AS BLOB) AS data FROM event ${cursor === null ? "" : "WHERE rowid > ?"} ORDER BY rowid LIMIT ?`,
        ...(cursor === null ? [pageSize] : [cursor, pageSize]),
      )
      if (!page.length) break
      if (events.length + page.length > maxRows) throw new Error("Source event exceeds row limit")
      for (const row of page) {
        if (totalBytes >= maxTotalBytes) throw new Error("Source exceeds snapshot byte limit")
        const stored = Schema.decodeUnknownSync(Stored)(row)
        cursor = stored.source_rowid
        const event = validatePayload(
          {
            ...stored,
            data:
              stored.source_storage === "text"
                ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stored.data)
                : stored.data,
          },
          { maxBytes: Math.min(input.maxBytes, maxTotalBytes - totalBytes) },
        )
        totalBytes += Buffer.byteLength(JSON.stringify(event.data))
        if (totalBytes > maxTotalBytes) throw new Error("Source exceeds snapshot byte limit")
        events.push(event)
      }
      await setImmediate()
    }
    const byID = new Map<string, Envelope>()
    const byPosition = new Map<string, Envelope>()
    for (const event of events) {
      const previous = byID.get(event.id)
      const position = byPosition.get(`${event.aggregate_id}:${event.seq}`)
      if ((previous && !isDeepStrictEqual(previous, event)) || (position && !isDeepStrictEqual(position, event)))
        throw new Error(`Source duplicate divergence: ${event.id}`)
      byID.set(event.id, event)
      byPosition.set(`${event.aggregate_id}:${event.seq}`, event)
    }
    const unique = [...byID.values()].sort((a, b) => a.aggregate_id.localeCompare(b.aggregate_id) || a.seq - b.seq)
    const ownership = new Map<string, (typeof owners)[number]>()
    for (const owner of owners) {
      if (ownership.has(owner.aggregate_id)) throw new Error(`Duplicate source owner: ${owner.aggregate_id}`)
      ownership.set(owner.aggregate_id, owner)
    }
    const last = new Map<string, number>()
    for (const event of unique) {
      if (!ownership.has(event.aggregate_id)) throw new Error(`Missing source owner/watermark: ${event.id}`)
      // Pinned EventV2 allocates from -1. No other prefix reservation writer exists in this pin.
      if (event.seq !== (last.get(event.aggregate_id) ?? -1) + 1)
        throw new Error(`Unexplained source gap/reserved prefix: ${event.id}`)
      last.set(event.aggregate_id, event.seq)
    }
    for (const owner of owners)
      if ((last.get(owner.aggregate_id) ?? -1) !== owner.seq)
        throw new Error(`Source watermark mismatch: ${owner.aggregate_id}`)
    requireRelationships(unique, sessions, projects, [...messages, ...durableMessages], parts)
    for (const witness of readModels.inputs) {
      const input = witness.payload
      const admitted = byPosition.get(`${input.session_id}:${input.admitted_seq}`)
      if (
        !admitted ||
        (admitted.type !== "session.next.prompt.admitted.1" && admitted.type !== "session.next.prompted.1") ||
        admitted.payload.messageID !== input.id ||
        admitted.payload.timestamp !== input.time_created ||
        admitted.payload.delivery !== input.delivery ||
        !isDeepStrictEqual(admitted.payload.prompt, input.prompt)
      )
        throw new Error(`Source input admission witness mismatch: ${input.id}`)
      if (input.promoted_seq !== null) {
        const promoted = byPosition.get(`${input.session_id}:${input.promoted_seq}`)
        if (
          !promoted ||
          promoted.type !== "session.next.prompted.1" ||
          promoted.payload.messageID !== input.id ||
          promoted.payload.timestamp !== input.time_created ||
          promoted.payload.delivery !== input.delivery ||
          !isDeepStrictEqual(promoted.payload.prompt, input.prompt)
        )
          throw new Error(`Source input promotion witness mismatch: ${input.id}`)
      }
    }
    input.signal?.throwIfAborted()
    return {
      pin: Pin,
      events: unique,
      owners,
      sessions,
      projects: [...projects],
      messages,
      durableMessages,
      parts,
      readModels,
      scannedRows: events.length,
    }
  } finally {
    // Closing a read-only connection rolls back its read transaction, including interruption/failure.
    source.close()
  }
}

function decodeReadModels(
  rows: {
    projectRows: unknown[]
    sessionRows: unknown[]
    messageRows: unknown[]
    durableRows: unknown[]
    partRows: unknown[]
    inputRows: unknown[]
  },
  maxBytes: number,
) {
  const raw = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))
  const json = (value: unknown) => {
    if (typeof value !== "string") throw new Error("Source projected JSON must be TEXT")
    return EventData.decode(value, { maxBytes })
  }
  const maybeJSON = (value: unknown) => (value === null ? undefined : json(value))
  const times = Schema.Struct({ time_created: Schema.Finite, time_updated: Schema.Finite })
  const sessions = rows.sessionRows.map((input) => {
    const row = raw(input)
    Schema.decodeUnknownSync(times)(row)
    const payload = Schema.decodeUnknownSync(EventSourceV1.SnapshotSession)({
      id: row.id,
      projectID: row.project_id,
      slug: row.slug,
      directory: row.directory,
      title: row.title,
      version: row.version,
      ...(row.parent_id === null ? {} : { parentID: row.parent_id }),
      ...(row.workspace_id === null ? {} : { workspaceID: row.workspace_id }),
      ...(row.path === null ? {} : { path: row.path }),
      ...(row.agent === null ? {} : { agent: row.agent }),
      bookmarked: row.bookmarked === 1 ? true : row.bookmarked === 0 ? false : row.bookmarked,
      cost: row.cost,
      tokens: {
        input: row.tokens_input,
        output: row.tokens_output,
        reasoning: row.tokens_reasoning,
        cache: { read: row.tokens_cache_read, write: row.tokens_cache_write },
      },
      ...Object.fromEntries(
        ["metadata", "model", "permission", "revert"].flatMap((key) =>
          row[key] === null ? [] : [[key, key === "permission" ? parseArray(row[key], maxBytes) : maybeJSON(row[key])]],
        ),
      ),
      ...(row.share_url === null ? {} : { share: { url: row.share_url } }),
      ...(row.summary_additions === null
        ? {}
        : {
            summary: {
              additions: row.summary_additions,
              deletions: row.summary_deletions,
              files: row.summary_files,
              ...(row.summary_diffs === null ? {} : { diffs: parseArray(row.summary_diffs, maxBytes) }),
            },
          }),
      time: {
        created: row.time_created,
        updated: row.time_updated,
        ...(row.time_archived === null ? {} : { archived: row.time_archived }),
        ...(row.time_compacting === null ? {} : { compacting: row.time_compacting }),
      },
    })
    return { raw: row, payload }
  })
  const messages = rows.messageRows.map((input) => {
    const row = raw(input)
    const time = Schema.decodeUnknownSync(times)(row)
    const data = json(row.data)
    const payload = Schema.decodeUnknownSync(EventSourceV1.Message)({ ...data, id: row.id, sessionID: row.session_id })
    return { raw: row, data, payload, time }
  })
  const parts = rows.partRows.map((input) => {
    const row = raw(input)
    const time = Schema.decodeUnknownSync(times)(row)
    const data = json(row.data)
    const payload = Schema.decodeUnknownSync(EventSourceV1.Part)({
      ...data,
      id: row.id,
      sessionID: row.session_id,
      messageID: row.message_id,
    })
    return { raw: row, data, payload, time }
  })
  const durableMessages = rows.durableRows.map((input) => {
    const row = raw(input)
    const identity = Schema.decodeUnknownSync(Schema.Struct({ ...Message.fields, seq: sequence, ...times.fields }))(row)
    const data = json(row.data)
    const payload = Schema.decodeUnknownSync(ProjectedMessage)({ ...data, id: identity.id, type: row.type })
    if ("sessionID" in payload && payload.sessionID !== identity.session_id)
      throw new Error("Source projected message membership mismatch")
    return { raw: row, data, payload, identity }
  })
  const inputs = rows.inputRows.map((input) => {
    const row = raw(input)
    const data = json(row.prompt)
    const payload = Schema.decodeUnknownSync(Input)({ ...row, prompt: data })
    return { raw: row, data, payload }
  })
  const projects = rows.projectRows.map((input) => {
    const row = raw(input)
    const payload = Schema.decodeUnknownSync(
      Schema.Struct({
        id: Schema.String,
        worktree: Schema.String,
        ...times.fields,
        vcs: Schema.NullOr(Schema.String),
        name: Schema.NullOr(Schema.String),
        icon_url: Schema.NullOr(Schema.String),
        icon_url_override: Schema.NullOr(Schema.String),
        icon_color: Schema.NullOr(Schema.String),
        time_initialized: Schema.NullOr(Schema.Finite),
        sandboxes: Schema.String,
        commands: Schema.NullOr(Schema.String),
      }),
    )(row)
    const sandboxes = parseArray(payload.sandboxes, maxBytes)
    Schema.decodeUnknownSync(Schema.Array(Schema.String))(sandboxes)
    if (payload.commands !== null)
      Schema.decodeUnknownSync(Schema.Struct({ start: Schema.optionalKey(Schema.String) }))(json(payload.commands))
    return { raw: row, payload }
  })
  return { sessions, messages, parts, durableMessages, inputs, projects }
}

function parseArray(input: unknown, maxBytes: number) {
  if (typeof input !== "string" || Buffer.byteLength(input) > maxBytes)
    throw new Error("Invalid source projected JSON array")
  return Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(JSON.parse(input))
}

async function open(path: string) {
  if (process.versions.bun) {
    const { Database } = await import("bun:sqlite")
    const db = new Database(path, { readonly: true, strict: true })
    return {
      exec: (sql: string) => db.exec(sql),
      all: (sql: string, ...params: (string | number | null)[]): unknown[] => db.query(sql).all(...params),
      close: () => db.close(),
    }
  }
  const { DatabaseSync } = await import("node:sqlite")
  const db = new DatabaseSync(path, { readOnly: true })
  return {
    exec: (sql: string) => db.exec(sql),
    all: (sql: string, ...params: (string | number | null)[]): unknown[] => db.prepare(sql).all(...params),
    close: () => db.close(),
  }
}

function requireRelationships(
  events: Envelope[],
  sessions: (typeof Membership.Type)[],
  projects: Set<string>,
  messages: (typeof Message.Type)[],
  parts: (typeof Part.Type)[],
) {
  const membership = new Map(sessions.map((row) => [row.id, row]))
  const messageOwners = new Map<string, string>()
  const partOwners = new Map<string, { sessionID: string; messageID: string }>()
  const contentRefs = new Set<string>()
  const causal = new Map<string, string>()
  const ownMessage = (id: string, sessionID: string) => {
    if (messageOwners.has(id) && messageOwners.get(id) !== sessionID)
      throw new Error(`Source message identity conflict: ${id}`)
    messageOwners.set(id, sessionID)
  }
  const ownPart = (id: string, sessionID: string, messageID: string) => {
    const previous = partOwners.get(id)
    if (previous && (previous.sessionID !== sessionID || previous.messageID !== messageID))
      throw new Error(`Source part identity conflict: ${id}`)
    partOwners.set(id, { sessionID, messageID })
  }
  for (const row of messages) ownMessage(row.id, row.session_id)
  for (const row of parts) ownPart(row.id, row.session_id, row.message_id)
  for (const event of events) {
    const data = event.payload
    if ("info" in data && "projectID" in data.info) {
      const old = membership.get(data.info.id)
      if (old && old.project_id !== data.info.projectID)
        throw new Error(`Source project identity conflict: ${event.id}`)
      if (!old)
        membership.set(data.info.id, {
          id: data.info.id,
          project_id: data.info.projectID,
          parent_id: data.info.parentID ?? null,
        })
    }
    if ("info" in data && "role" in data.info) ownMessage(data.info.id, event.aggregate_id)
    if ("part" in data) ownPart(data.part.id, data.part.sessionID, data.part.messageID)
    if ("part" in data && data.part.type === "tool" && data.part.state.status === "completed")
      for (const attachment of data.part.state.attachments ?? [])
        ownPart(attachment.id, attachment.sessionID, attachment.messageID)
    if ("assistantMessageID" in data && event.type.endsWith(".started.1")) {
      const reference =
        "textID" in data
          ? data.textID
          : "reasoningID" in data
            ? data.reasoningID
            : "callID" in data
              ? data.callID
              : undefined
      if (reference !== undefined)
        contentRefs.add(JSON.stringify([event.aggregate_id, data.assistantMessageID, reference]))
    }
    if (
      "messageID" in data &&
      /(?:switched|prompted|prompt.admitted|synthetic|shell.started|compaction.started)\./.test(event.type)
    )
      ownMessage(data.messageID, event.aggregate_id)
    if (event.type === "session.next.step.started.1" && "assistantMessageID" in data)
      ownMessage(data.assistantMessageID, event.aggregate_id)
  }
  for (const row of membership.values()) {
    if (!projects.has(row.project_id)) throw new Error(`Missing source project: ${row.id}`)
    if (row.parent_id && !membership.has(row.parent_id)) throw new Error(`Missing source parent session: ${row.id}`)
  }
  const checked = new Set<string>()
  for (const row of membership.values()) {
    const path = new Set<string>()
    let current: typeof row | undefined = row
    while (current && !checked.has(current.id)) {
      if (path.has(current.id)) throw new Error(`Source ancestry cycle: ${current.id}`)
      path.add(current.id)
      current = current.parent_id ? membership.get(current.parent_id) : undefined
    }
    for (const id of path) checked.add(id)
  }
  for (const [message, sessionID] of messageOwners)
    if (!membership.has(sessionID)) throw new Error(`Missing source message session: ${message}`)
  for (const [part, owner] of partOwners)
    if (messageOwners.get(owner.messageID) !== owner.sessionID)
      throw new Error(`Missing source part message relationship: ${part}`)
  const requireMessage = (id: string, aggregate: string) => {
    if (messageOwners.get(id) !== aggregate) throw new Error(`Missing source message relationship: ${id}`)
  }
  const requireRevert = (revert: { messageID: string; partID?: string }, aggregate: string) => {
    requireMessage(revert.messageID, aggregate)
    if (revert.partID === undefined) return
    const owner = partOwners.get(revert.partID)
    if (
      (owner?.sessionID === aggregate && owner.messageID === revert.messageID) ||
      contentRefs.has(JSON.stringify([aggregate, revert.messageID, revert.partID]))
    )
      return
    throw new Error(`Missing source revert part relationship: ${revert.partID}`)
  }
  for (const event of events) {
    if (!membership.has(event.aggregate_id)) throw new Error(`Missing source session membership: ${event.id}`)
    const data = event.payload
    if ("messageID" in data) requireMessage(data.messageID, event.aggregate_id)
    if ("assistantMessageID" in data) requireMessage(data.assistantMessageID, event.aggregate_id)
    if ("info" in data && "parentID" in data.info && data.info.parentID) {
      if ("role" in data.info) requireMessage(data.info.parentID, event.aggregate_id)
    }
    if ("partID" in data) {
      const owner = partOwners.get(data.partID)
      if (!owner || owner.sessionID !== event.aggregate_id || owner.messageID !== data.messageID)
        throw new Error(`Missing source part relationship: ${event.id}`)
    }
    if ("revert" in data) requireRevert(data.revert, event.aggregate_id)
    if ("info" in data && "revert" in data.info && data.info.revert) requireRevert(data.info.revert, event.aggregate_id)
    if ("part" in data && data.part.type === "compaction" && data.part.tail_start_id)
      requireMessage(data.part.tail_start_id, event.aggregate_id)
    if ("part" in data && data.part.type === "tool" && data.part.state.status === "completed")
      for (const attachment of data.part.state.attachments ?? [])
        if (attachment.sessionID !== event.aggregate_id || attachment.messageID !== data.part.messageID)
          throw new Error(`Source tool attachment relationship mismatch: ${attachment.id}`)
    if (
      "assistantMessageID" in data &&
      event.type !== "session.next.step.started.1" &&
      !causal.has(JSON.stringify([event.aggregate_id, data.assistantMessageID]))
    )
      throw new Error(`Missing source causal assistant start: ${event.id}`)
    if (event.type === "session.next.step.started.1" && "assistantMessageID" in data)
      causal.set(JSON.stringify([event.aggregate_id, data.assistantMessageID]), event.id)
    if ("textID" in data || "reasoningID" in data || "callID" in data) {
      const group =
        "textID" in data
          ? "text"
          : "reasoningID" in data
            ? "reasoning"
            : event.type.includes(".shell.")
              ? "shell"
              : "tool"
      const reference = "textID" in data ? data.textID : "reasoningID" in data ? data.reasoningID : data.callID
      const key = JSON.stringify([
        event.aggregate_id,
        "assistantMessageID" in data ? data.assistantMessageID : null,
        group,
        reference,
      ])
      const state = causal.get(key)
      const started = event.type.endsWith(".started.1")
      if (started) {
        if (state) throw new Error(`Duplicate source causal start: ${event.id}`)
        causal.set(key, "started")
      }
      if (!started) {
        if (!state || state === "settled")
          throw new Error(`Missing source causal start or already settled: ${event.id}`)
        if (event.type === "session.next.tool.called.1") {
          if (state !== "input-ended") throw new Error(`Missing source causal input end: ${event.id}`)
          causal.set(key, "called")
        }
        if (event.type === "session.next.tool.input.ended.1") {
          if (state !== "started") throw new Error(`Invalid source causal input end: ${event.id}`)
          causal.set(key, "input-ended")
        }
        if (
          (event.type === "session.next.tool.progress.1" || event.type === "session.next.tool.success.1") &&
          state !== "called"
        )
          throw new Error(`Missing source causal tool call: ${event.id}`)
        if (
          event.type.endsWith(".success.1") ||
          event.type.endsWith(".failed.1") ||
          (event.type.endsWith(".ended.1") && !event.type.includes(".input."))
        )
          causal.set(key, "settled")
      }
    }
  }
}
