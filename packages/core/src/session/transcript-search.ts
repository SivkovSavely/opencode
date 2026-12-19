export * as TranscriptSearch from "./transcript-search"

import { Effect, Schema } from "effect"
import { sql } from "drizzle-orm"
import { createHash } from "node:crypto"
import { Database } from "../database/database"

const bounded = Schema.String.check(Schema.isMaxLength(256))
const values = Schema.Array(bounded).check(Schema.isMaxLength(100))
export const Category = Schema.Literals(["text", "file", "tool-input", "tool-output", "tool-error", "assistant-error"])
export const Request = Schema.Struct({
  query: bounded.check(Schema.isMinLength(1)),
  mode: Schema.optional(Schema.Literals(["literal", "regex"])),
  caseSensitive: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  projectID: Schema.optional(bounded),
  sessionID: Schema.optional(bounded),
  role: Schema.optional(Schema.Literals(["user", "assistant"])),
  agent: Schema.optional(bounded),
  providerID: Schema.optional(bounded),
  modelID: Schema.optional(bounded),
  projectIDs: Schema.optional(values),
  agents: Schema.optional(values),
  providerIDs: Schema.optional(values),
  modelIDs: Schema.optional(values),
  models: Schema.optional(
    Schema.Array(Schema.Struct({ providerID: bounded, modelID: bounded })).check(Schema.isMaxLength(100)),
  ),
  roles: Schema.optional(Schema.Array(Schema.Literals(["user", "assistant"])).check(Schema.isMaxLength(100))),
  categories: Schema.optional(Schema.Array(Category).check(Schema.isMaxLength(100))),
  toolNames: Schema.optional(values),
  toolStatuses: Schema.optional(
    Schema.Array(Schema.Literals(["running", "completed", "error", "interrupted"])).check(Schema.isMaxLength(100)),
  ),
  dateFrom: Schema.optional(Schema.Number),
  dateTo: Schema.optional(Schema.Number),
  sessionKind: Schema.optional(Schema.Literals(["all", "root", "subagent"])),
  archived: Schema.optional(Schema.Literals(["all", "active", "archived"])),
  sort: Schema.optional(Schema.Literals(["newest", "oldest", "session-title"])),
  flags: Schema.optional(bounded),
})
export const Hit = Schema.Struct({
  partID: Schema.optional(Schema.String),
  documentID: Schema.String,
  messageID: Schema.String,
  navigationMessageID: Schema.optional(Schema.String),
  sessionID: Schema.String,
  projectID: Schema.String,
  projectPath: Schema.String,
  title: Schema.String,
  directory: Schema.String,
  role: Schema.String,
  type: Schema.String,
  category: Category,
  agent: Schema.optional(Schema.String),
  providerID: Schema.optional(Schema.String),
  modelID: Schema.optional(Schema.String),
  toolName: Schema.optional(Schema.String),
  toolStatus: Schema.optional(Schema.String),
  parentID: Schema.optional(Schema.String),
  archived: Schema.Boolean,
  timeCreated: Schema.Number,
  excerpt: Schema.String,
  excerptOffset: Schema.Number,
  offset: Schema.Number,
  matchLength: Schema.Number,
  truncated: Schema.Boolean,
})
export const Status = Schema.Struct({ ready: Schema.Boolean, backfillCursor: Schema.String })
export const Response = Schema.Struct({
  hits: Schema.Array(Hit),
  nextCursor: Schema.optional(Schema.String),
  scanned: Schema.Number,
  complete: Schema.Boolean,
  scanLimit: Schema.Number,
  contentLimit: Schema.Number,
  scanLimited: Schema.Boolean,
  truncatedDocuments: Schema.Number,
  status: Status,
})
export const Facets = Schema.Struct({
  projects: Schema.Array(Schema.String),
  agents: Schema.Array(Schema.String),
  providers: Schema.Array(Schema.String),
  models: Schema.Array(Schema.String),
  tools: Schema.Array(Schema.String),
  agentDetails: Schema.Array(Schema.Struct({ value: Schema.String, lastUsed: Schema.Number })),
  providerDetails: Schema.Array(Schema.Struct({ value: Schema.String, lastUsed: Schema.Number })),
  modelDetails: Schema.Array(Schema.Struct({ value: Schema.String, lastUsed: Schema.Number })),
  toolDetails: Schema.Array(Schema.Struct({ value: Schema.String, lastUsed: Schema.Number })),
  modelIdentities: Schema.Array(
    Schema.Struct({ providerID: Schema.String, modelID: Schema.String, lastUsed: Schema.Number }),
  ),
  projectDetails: Schema.Array(Schema.Struct({ id: Schema.String, path: Schema.String, lastUsed: Schema.Number })),
  truncated: Schema.Boolean,
})
export class InvalidQuery extends Schema.TaggedErrorClass<InvalidQuery>()("TranscriptSearchInvalidQuery", {
  message: Schema.String,
}) {}

// Every leaf contributes at least length('$.state.input: ') = 15 SQL characters.
// Bound the window, not the output's separators: the original budget excludes newlines.
// Clip text before concatenation; leave numeric coercion and SQL NUL semantics intact.
const toolInput = (
  data: string,
) => `coalesce((SELECT group_concat(substr(j.value, 1, max(0, 65536 - j.start)), char(10)) FROM (
  SELECT fullkey || ': ' || value AS value, id,
    sum(length(fullkey || ': ' || value)) OVER (ORDER BY id) - length(fullkey || ': ' || value) AS start
  FROM (
    SELECT fullkey, CASE WHEN type = 'text' THEN substr(value,1,65536) ELSE value END AS value, id
    FROM json_tree(${data}, '$.state.input')
    WHERE type NOT IN ('object', 'array', 'null') ORDER BY id LIMIT 4370
  )
) j WHERE j.start < 65536), '')`

// Attachment bytes and synthetic/ignored text are deliberately excluded from search.
const body = (row: string, durable = false) =>
  sql.raw(`CASE
  WHEN json_extract(${row}.data, '$.type') = 'text'
    AND coalesce(json_extract(${row}.data, '$.ignored'), 0) = 0
    AND coalesce(json_extract(${row}.data, '$.synthetic'), 0) = 0
    THEN json_extract(${row}.data, '$.text')
  WHEN json_extract(${row}.data, '$.type') = 'tool'
    AND coalesce(json_extract(${row}.data, '$.ignored'), 0) = 0
    AND coalesce(json_extract(${row}.data, '$.synthetic'), 0) = 0
    AND coalesce(json_extract(${row}.data, '$.tool'), '') <> 'todowrite'
    AND NOT (coalesce(json_extract(${row}.data, '$.tool'), '') = 'question' AND json_extract(${row}.data, '$.state.status') IN ('pending', 'running'))
    THEN substr(coalesce(json_extract(${row}.data, '$.state.title'), ''), 1, 1024) || char(10) ||
      ${durable ? `json_extract(${row}.data, '$.searchInput')` : toolInput(`${row}.data`)} || char(10) ||
      substr(coalesce(json_extract(${row}.data, '$.state.raw'), ''), 1, 65536) || char(10) ||
      substr(coalesce(json_extract(${row}.data, '$.state.output'), ''), 1, 65536) || char(10) ||
      substr(coalesce(json_extract(${row}.data, '$.state.error'), ''), 1, 65536) || char(10) ||
       substr(coalesce(json_extract(${row}.data, '$.searchFilenames'), '') || char(10) || coalesce((
         SELECT group_concat(coalesce(json_extract(f.value, '$.filename'), json_extract(f.value, '$.name')), char(10))
         FROM json_each(${row}.data, '$.state.attachments') f
       ), ''), 1, 65536)
  WHEN json_extract(${row}.data, '$.type') = 'file' THEN json_extract(${row}.data, '$.filename')
  ELSE '' END`)

const notHidden = sql`NOT EXISTS (
    SELECT 1 FROM session_queue_import q, json_each(q.hidden) h
    WHERE q.session_id = m.session_id AND h.value = m.id
  )`

const durableContext = (row: string, field: "agent" | "modelID" | "providerID") => {
  const path = field === "agent" ? "$.agent" : field === "modelID" ? "$.model.id" : "$.model.providerID"
  const switchType = field === "agent" ? "agent-switched" : "model-switched"
  const previous = `(SELECT json_extract(previous.data, '${path}') FROM session_message previous
    WHERE previous.session_id = ${row}.session_id AND previous.seq < ${row}.seq
      AND previous.type IN ('assistant', '${switchType}') ORDER BY previous.seq DESC LIMIT 1)`
  const nextAssistant = `(SELECT json_extract(next.data, '${path}') FROM session_message next
    WHERE next.session_id = ${row}.session_id AND next.type = 'assistant' AND next.seq > ${row}.seq
      AND next.seq < coalesce((SELECT min(boundary.seq) FROM session_message boundary
        WHERE boundary.session_id = ${row}.session_id AND boundary.seq > ${row}.seq
          AND (boundary.type IN ('user', 'shell') OR (boundary.type = 'synthetic' AND trim(json_extract(boundary.data, '$.text')) <> ''))), 9223372036854775807)
    ORDER BY next.seq DESC LIMIT 1)`
  return sql.raw(`CASE WHEN ${row}.type = 'assistant' THEN json_extract(${row}.data, '${path}')
    WHEN ${row}.type = 'user' THEN coalesce(${nextAssistant}, ${previous}) ELSE ${previous} END`)
}
// Interruption is classified only from explicit metadata, never error text.
const toolStatus = sql`CASE WHEN json_extract(m.partData, '$.state.metadata.interrupted') = 1
  OR json_extract(m.partData, '$.state.metadata.status') = 'interrupted' THEN 'interrupted'
  WHEN json_extract(m.partData, '$.state.status') IN ('pending', 'running') THEN 'running'
  ELSE json_extract(m.partData, '$.state.status') END`

// Retain the largest existing FTS window plus a truncation sentinel, never full
// durable content. Tool input is stored as its bounded search rendering only.
const durableParts = (row: string, from = "") => {
  // The iterator retains parsed JSONB in c.json; c.value would render the full item.
  // meta packs type, id, name, status and completion time once per item.
  const field = (path: string) => `json_extract(c.json, '$.content[' || c.key || ']${path}')`
  return sql.raw(`
  SELECT ${row}.id || ':text:0' AS id, json_object('type','text','text',substr(json_extract(${row}.data,'$.text'),1,393217)) AS data,
    ${row}.time_created AS time_created, ${row}.id AS message_id ${from ? `FROM ${from}` : ""} WHERE ${row}.type = 'user'
  UNION ALL SELECT ${row}.id || ':file:' || f.key, json_object('type','file','filename',substr(json_extract(f.value,'$.name'),1,393217)),
    ${row}.time_created, ${row}.id FROM ${from ? `${from},` : ""} json_each(${row}.data,'$.files') f WHERE ${row}.type = 'user'
  UNION ALL SELECT CASE json_extract(meta.value,'$[0]') WHEN 'text' THEN ${row}.id || ':text:' ||
    (SELECT count(*) FROM json_each(c.json,'$.content') x WHERE x.key < c.key AND json_extract(c.json,'$.content[' || x.key || '].type') = 'text')
    ELSE json_extract(meta.value,'$[1]') END,
    CASE json_extract(meta.value,'$[0]') WHEN 'text' THEN json_object('type','text','text',substr(${field(".text")},1,393217))
    ELSE json_object('type','tool','tool',json_extract(meta.value,'$[2]'),
      'searchInput',${toolInput(`jsonb_extract(c.json, '$.content[' || c.key || ']')`)},
      'searchFilenames',(SELECT group_concat(substr(name,1,max(0,65537-start)),char(10)) FROM (
        SELECT name, coalesce(sum(length(name)+1) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS start FROM (
          SELECT json_extract(f.value,'$.name') AS name FROM json_each(c.json,'$.content[' || c.key || '].state.content') f
            WHERE json_extract(f.value,'$.type') = 'file'
          UNION ALL SELECT coalesce(json_extract(f.value,'$.name'),json_extract(f.value,'$.filename'))
            FROM json_each(c.json,'$.content[' || c.key || '].state.attachments') f
        ) WHERE name IS NOT NULL
      ) WHERE start <= 65537),
      'state',json_object(
      'status',json_extract(meta.value,'$[3]'),
      'output',(SELECT substr(group_concat(text,char(10)),1,65537) FROM (
        SELECT substr(json_extract(o.value,'$.text'),1,65537) AS text,
          coalesce(sum(length(json_extract(o.value,'$.text')) + 1) OVER (ORDER BY o.key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS start
        FROM json_each(c.json,'$.content[' || c.key || '].state.content') o WHERE json_extract(o.value,'$.type') = 'text'
      ) WHERE start <= 65537),
      'error',substr(${field(".state.error.message")},1,65537),
      'time',json_object('end',json_extract(meta.value,'$[4]')))) END,
    ${row}.time_created, ${row}.id FROM ${from ? `${from},` : ""} json_each(jsonb(${row}.data),'$.content') c,
      json_each(json_array(json_extract(c.json,
        '$.content[' || c.key || '].type', '$.content[' || c.key || '].id', '$.content[' || c.key || '].name',
        '$.content[' || c.key || '].state.status', '$.content[' || c.key || '].time.completed'))) meta
    WHERE ${row}.type = 'assistant' AND json_extract(meta.value,'$[0]') IN ('text','tool')
  UNION ALL SELECT ${row}.id || ':tool', json_object('type','tool','tool','bash',
    'searchInput',substr(coalesce('$.state.input.command: ' || json_extract(${row}.data,'$.command'),''),1,65536),
    'state',json_object(
    'status', CASE WHEN json_extract(${row}.data,'$.time.completed') IS NULL THEN 'running' ELSE 'completed' END,
    'output', substr(CASE json_type(${row}.data,'$.output') WHEN 'text' THEN json_extract(${row}.data,'$.output')
      ELSE json_extract(${row}.data,'$.output.output') END,1,65537),
    'time',json_object('end',json_extract(${row}.data,'$.time.completed')))), ${row}.time_created, ${row}.id ${from ? `FROM ${from}` : ""} WHERE ${row}.type = 'shell'
`)
}

const role = sql`CASE WHEN m.durable THEN CASE m.type WHEN 'shell' THEN 'assistant' ELSE m.type END
  ELSE json_extract(m.data, '$.role') END`
const visible = sql`${role} IN ('user', 'assistant') AND ${notHidden}
  AND NOT EXISTS (SELECT 1 FROM session_goal_verifier v WHERE v.session_id = m.session_id)`
const agent = sql`CASE WHEN m.durable THEN ${durableContext("m", "agent")} ELSE json_extract(m.data, '$.agent') END`
const providerID = sql`coalesce(
  CASE WHEN m.durable THEN ${durableContext("m", "providerID")} ELSE json_extract(m.data, '$.providerID') END,
  json_extract(m.data, '$.model.providerID'))`
const modelID = sql`coalesce(
  CASE WHEN m.durable THEN ${durableContext("m", "modelID")} ELSE json_extract(m.data, '$.modelID') END,
  json_extract(m.data, '$.model.modelID'))`

// Start each arm at MATCH so even a miss avoids scanning or rebuilding the transcript sources.
const matched = (candidate: string, categories: typeof Request.Type.categories) => {
  const branches = []
  if (!categories?.length || categories.some((category) => category !== "assistant-error")) {
    branches.push(
      sql`SELECT 0, NULL, NULL, m.id, m.session_id, m.data, m.time_created, p.id, p.data, p.time_created
      FROM transcript_search_fts
      CROSS JOIN transcript_search t ON t.rowid = transcript_search_fts.rowid
      CROSS JOIN part p ON p.id = t.part_id
      CROSS JOIN message m ON m.id = p.message_id
      WHERE transcript_search_fts MATCH ${candidate}
        AND NOT EXISTS (SELECT 1 FROM session_message v WHERE v.id = m.id)`,
      sql`SELECT 1, m.type, m.seq, m.id, m.session_id, m.data, m.time_created, p.part_id, p.data, p.time_created
      FROM transcript_search_v2_fts
      CROSS JOIN transcript_search_v2 p ON p.rowid = transcript_search_v2_fts.rowid
      CROSS JOIN session_message m ON m.id = p.message_id
      WHERE transcript_search_v2_fts MATCH ${candidate}`,
    )
  }
  if (!categories?.length || categories.includes("assistant-error")) {
    branches.push(
      sql`SELECT 0, NULL, NULL, m.id, m.session_id, m.data, m.time_created, NULL, NULL, NULL
      FROM transcript_search_error_fts
      CROSS JOIN message m ON m.rowid = transcript_search_error_fts.rowid
      WHERE transcript_search_error_fts MATCH ${candidate}
        AND json_extract(m.data, '$.role') = 'assistant'
        AND NOT EXISTS (SELECT 1 FROM session_message v WHERE v.id = m.id)
        AND NOT EXISTS (
          SELECT 1 FROM message later WHERE later.session_id = m.session_id
            AND json_extract(later.data, '$.role') = 'assistant'
            AND json_extract(later.data, '$.parentID') = json_extract(m.data, '$.parentID')
            AND (later.time_created > m.time_created OR (later.time_created = m.time_created AND later.id > m.id))
        )`,
      sql`SELECT 1, m.type, m.seq, m.id, m.session_id, m.data, m.time_created, NULL, NULL, NULL
      FROM transcript_search_v2_error
      CROSS JOIN session_message m ON m.id = transcript_search_v2_error.message_id
      WHERE transcript_search_v2_error MATCH ${candidate}
        AND m.type = 'assistant' AND NOT EXISTS (
          SELECT 1 FROM session_message later WHERE later.session_id = m.session_id AND later.type = 'assistant'
            AND later.seq > m.seq AND later.seq < coalesce((
              SELECT min(boundary.seq) FROM session_message boundary
              WHERE boundary.session_id = m.session_id AND boundary.seq > m.seq
                AND (boundary.type IN ('user','shell') OR (boundary.type = 'synthetic' AND trim(json_extract(boundary.data,'$.text')) <> ''))
            ), 9223372036854775807)
        )`,
    )
  }
  return sql.join(branches, sql` UNION ALL `)
}

const content = sql`CASE c.value
  WHEN 'text' THEN json_extract(m.partData, '$.text')
  WHEN 'file' THEN coalesce(json_extract(m.partData, '$.filename'), json_extract(m.partData, '$.searchFilenames'),
    (SELECT group_concat(coalesce(json_extract(f.value, '$.filename'), json_extract(f.value, '$.name')), char(10))
     FROM json_each(m.partData, '$.state.attachments') f))
  WHEN 'tool-input' THEN coalesce(CASE WHEN m.durable THEN json_extract(m.partData, '$.searchInput') END, ${sql.raw(toolInput("m.partData"))}) || char(10) || coalesce(json_extract(m.partData, '$.state.raw'), '')
  WHEN 'tool-output' THEN json_extract(m.partData, '$.state.output')
  WHEN 'tool-error' THEN json_extract(m.partData, '$.state.error')
  WHEN 'assistant-error' THEN CASE WHEN m.durable THEN json_extract(m.data, '$.error.message')
    ELSE json_extract(m.data, '$.error.data.message') END END`
const documentTime = sql`CASE c.value
  WHEN 'assistant-error' THEN coalesce(json_extract(m.data, '$.time.completed'), m.messageTime)
  WHEN 'tool-output' THEN coalesce(json_extract(m.partData, '$.state.time.end'), m.partTime)
  WHEN 'tool-error' THEN coalesce(json_extract(m.partData, '$.state.time.end'), m.partTime)
  ELSE m.partTime END`
const partType = sql`json_extract(m.partData, '$.type')`
const toolName = sql`json_extract(m.partData, '$.tool')`
const documentCategories = sql`CASE
  WHEN m.partID IS NULL THEN '["assistant-error"]'
  WHEN coalesce(json_extract(m.partData, '$.ignored'), 0) <> 0 OR coalesce(json_extract(m.partData, '$.synthetic'), 0) <> 0 THEN '[]'
  WHEN ${partType} = 'text' THEN '["text"]'
  WHEN ${partType} = 'file' THEN '["file"]'
  WHEN ${partType} = 'tool' AND coalesce(${toolName}, '') <> 'todowrite'
    AND NOT (coalesce(${toolName}, '') = 'question' AND json_extract(m.partData, '$.state.status') IN ('pending', 'running'))
    THEN '["tool-input","tool-output","tool-error","file"]' ELSE '[]' END`

type DB = Database.Interface["db"]

export function initialize(db: DB) {
  // Triggers are installed before backfill starts, so concurrent writes (including
  // IDs older than the cursor) cannot be missed. Joins keep message/session metadata live.
  return db.transaction((tx) =>
    Effect.gen(function* () {
      const installed = yield* tx.get(sql`SELECT 1 FROM sqlite_master WHERE name = 'transcript_search_v2'`)
      const oldMessageIndex = yield* tx.get(
        sql`SELECT 1 FROM sqlite_master WHERE name = 'transcript_search_message_fts'`,
      )
      if (oldMessageIndex) {
        yield* tx.run(sql`DROP TRIGGER IF EXISTS transcript_search_message_fts_insert`)
        yield* tx.run(sql`DROP TRIGGER IF EXISTS transcript_search_message_fts_update`)
        yield* tx.run(sql`DROP TRIGGER IF EXISTS transcript_search_message_fts_delete`)
        yield* tx.run(sql`DROP TABLE transcript_search_message_fts`)
      }
      yield* tx.run(sql`CREATE TABLE IF NOT EXISTS transcript_search_v2 (
        part_id TEXT NOT NULL, message_id TEXT NOT NULL REFERENCES session_message(id) ON DELETE CASCADE,
        time_created INTEGER NOT NULL, data TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(message_id, part_id)
      )`)
      yield* tx.run(sql`CREATE INDEX IF NOT EXISTS transcript_search_v2_message ON transcript_search_v2(message_id)`)
      yield* tx.run(
        sql`CREATE VIRTUAL TABLE IF NOT EXISTS transcript_search_v2_fts USING fts5(body, content='transcript_search_v2', content_rowid='rowid', tokenize='trigram')`,
      )
      yield* tx.run(
        sql`CREATE VIRTUAL TABLE IF NOT EXISTS transcript_search_v2_error USING fts5(message_id UNINDEXED, body, tokenize='trigram')`,
      )
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_v2_insert AFTER INSERT ON transcript_search_v2 BEGIN
        INSERT INTO transcript_search_v2_fts(rowid,body) VALUES (new.rowid,new.body); END`)
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_v2_update AFTER UPDATE ON transcript_search_v2
        WHEN old.body IS NOT new.body BEGIN
        INSERT INTO transcript_search_v2_fts(transcript_search_v2_fts,rowid,body) VALUES ('delete',old.rowid,old.body);
        INSERT INTO transcript_search_v2_fts(rowid,body) VALUES (new.rowid,new.body); END`)
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_v2_delete AFTER DELETE ON transcript_search_v2 BEGIN
        INSERT INTO transcript_search_v2_fts(transcript_search_v2_fts,rowid,body) VALUES ('delete',old.rowid,old.body); END`)
      yield* tx.run(sql`DROP TRIGGER IF EXISTS transcript_search_durable_insert`)
      yield* tx.run(sql`CREATE TRIGGER transcript_search_durable_insert AFTER INSERT ON session_message BEGIN
          INSERT INTO transcript_search_v2(part_id,message_id,time_created,data,body)
            SELECT p.id,new.id,p.time_created,p.data,substr(coalesce(${body("p", true)},''),1,327680)
            FROM (${durableParts("new")}) p;
          INSERT INTO transcript_search_v2_error(message_id,body)
            SELECT new.id,substr(json_extract(new.data,'$.error.message'),1,65536)
            WHERE new.type = 'assistant' AND json_extract(new.data,'$.error.message') IS NOT NULL;
          END`)
      yield* tx.run(sql`DROP TRIGGER IF EXISTS transcript_search_durable_update`)
      yield* tx.run(sql`CREATE TRIGGER transcript_search_durable_update AFTER UPDATE ON session_message BEGIN
          DELETE FROM transcript_search_v2 WHERE message_id = new.id AND part_id NOT IN (
            SELECT p.id FROM (${durableParts("new")}) p
          );
          INSERT INTO transcript_search_v2(part_id,message_id,time_created,data,body)
            SELECT p.id,new.id,p.time_created,p.data,substr(coalesce(${body("p", true)},''),1,327680)
            FROM (${durableParts("new")}) p WHERE true
            ON CONFLICT(message_id,part_id) DO UPDATE SET
              time_created = excluded.time_created, data = excluded.data, body = excluded.body
            WHERE transcript_search_v2.time_created IS NOT excluded.time_created
              OR transcript_search_v2.data IS NOT excluded.data OR transcript_search_v2.body IS NOT excluded.body;
          DELETE FROM transcript_search_v2_error WHERE message_id = new.id
            AND json_extract(old.data,'$.error.message') IS NOT json_extract(new.data,'$.error.message');
          INSERT INTO transcript_search_v2_error(message_id,body)
            SELECT new.id,substr(json_extract(new.data,'$.error.message'),1,65536)
            WHERE new.type = 'assistant' AND json_extract(new.data,'$.error.message') IS NOT NULL
              AND json_extract(old.data,'$.error.message') IS NOT json_extract(new.data,'$.error.message');
          END`)
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_durable_delete AFTER DELETE ON session_message BEGIN
        DELETE FROM transcript_search_v2_error WHERE message_id = old.id; END`)
      for (const event of ["INSERT", "UPDATE"] as const) {
        yield* tx.run(sql`DROP TRIGGER IF EXISTS ${sql.identifier(`transcript_search_${event.toLowerCase()}`)}`)
        yield* tx.run(sql`CREATE TRIGGER ${sql.identifier(`transcript_search_${event.toLowerCase()}`)}
        AFTER ${sql.raw(event)} ON part BEGIN
          INSERT INTO transcript_search (part_id, body, truncated)
           VALUES (new.id, substr(coalesce(${body("new")}, ''), 1, 393216), length(coalesce(${body("new")}, '')) > 393216)
          ON CONFLICT(part_id) DO UPDATE SET body = excluded.body, truncated = excluded.truncated;
        END`)
      }
      yield* tx.run(
        sql`CREATE VIRTUAL TABLE IF NOT EXISTS transcript_search_fts USING fts5(body, content='transcript_search', content_rowid='rowid', tokenize='trigram')`,
      )
      yield* tx.run(
        sql`CREATE VIRTUAL TABLE IF NOT EXISTS transcript_search_error_fts USING fts5(body, content='', contentless_delete=1, tokenize='trigram')`,
      )
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_fts_insert AFTER INSERT ON transcript_search BEGIN
        INSERT INTO transcript_search_fts(rowid, body) VALUES (new.rowid, new.body);
      END`)
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_fts_update AFTER UPDATE ON transcript_search BEGIN
        INSERT INTO transcript_search_fts(transcript_search_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
        INSERT INTO transcript_search_fts(rowid, body) VALUES (new.rowid, new.body);
      END`)
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_fts_delete AFTER DELETE ON transcript_search BEGIN
        INSERT INTO transcript_search_fts(transcript_search_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
      END`)
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_error_fts_insert AFTER INSERT ON message
        WHEN json_extract(new.data, '$.role') = 'assistant' AND json_extract(new.data, '$.error.data.message') IS NOT NULL BEGIN
        INSERT INTO transcript_search_error_fts(rowid, body)
          VALUES (new.rowid, substr(json_extract(new.data, '$.error.data.message'), 1, 65536));
      END`)
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_error_fts_update AFTER UPDATE ON message BEGIN
        DELETE FROM transcript_search_error_fts WHERE rowid = old.rowid;
        INSERT INTO transcript_search_error_fts(rowid, body)
          SELECT new.rowid, substr(json_extract(new.data, '$.error.data.message'), 1, 65536)
          WHERE json_extract(new.data, '$.role') = 'assistant' AND json_extract(new.data, '$.error.data.message') IS NOT NULL;
      END`)
      yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS transcript_search_error_fts_delete AFTER DELETE ON message BEGIN
        DELETE FROM transcript_search_error_fts WHERE rowid = old.rowid;
      END`)
      // Revisions detect exact source changes without copying attachment payloads
      // into a backfill snapshot. AUTOINCREMENT also distinguishes delete/reinsert.
      yield* tx.run(sql`CREATE TABLE IF NOT EXISTS transcript_search_revision (
        revision INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, id TEXT NOT NULL, UNIQUE(source,id)
      )`)
      for (const table of ["part", "message", "session_message"] as const) {
        for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
          yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS ${sql.identifier(`transcript_search_revision_${table}_${event.toLowerCase()}`)}
            AFTER ${sql.raw(event)} ON ${sql.identifier(table)}
            ${
              event === "UPDATE"
                ? sql`WHEN old.id IS NOT new.id OR old.rowid IS NOT new.rowid
              OR old.data IS NOT new.data OR old.time_created IS NOT new.time_created
              ${table === "session_message" ? sql`OR old.type IS NOT new.type` : sql``}`
                : sql``
            } BEGIN
              ${event !== "INSERT" ? sql`DELETE FROM transcript_search_revision WHERE source = ${sql.raw(`'${table}'`)} AND id = old.id;` : sql``}
              ${event !== "DELETE" ? sql`INSERT OR REPLACE INTO transcript_search_revision(source,id) VALUES (${sql.raw(`'${table}'`)},new.id);` : sql``}
            END`)
        }
      }
      yield* tx.run(sql`INSERT OR IGNORE INTO transcript_search_state VALUES (1, '', 0)`)
      // Upgrade a previously completed legacy index without scanning durable history.
      if (!installed)
        yield* tx.run(sql`UPDATE transcript_search_state SET cursor = 'durable:', ready = 0 WHERE ready = 1`)
    }),
  )
}

export function backfill(db: DB, limit = 200) {
  return Effect.gen(function* () {
    const state = yield* db.get<{ cursor: string; ready: number }>(
      sql`SELECT cursor, ready FROM transcript_search_state WHERE id = 1`,
    )
    if (state?.ready) return { ready: true, backfillCursor: state.cursor }
    let remaining = limit
    let cursor = state?.cursor ?? ""
    let phase = cursor.startsWith("durable:") ? "durable" : cursor.startsWith("message:") ? "message" : "part"
    if (phase !== "part") cursor = cursor.slice(phase.length + 1)
    const stages: {
      table: "part" | "message" | "session_message"
      sources: string
      documents: string
      errors: string
    }[] = []
    let ready = false
    let backfillCursor = ""
    // These reads and normalization never acquire the main database's writer lock.
    // Snapshot identities and revisions only; normalize directly from source JSON.
    while (true) {
      const table = phase === "durable" ? "session_message" : phase === "message" ? "message" : "part"
      const rows = yield* db.all<
        BatchRow & { time_created: number; sourceRowid: number; type: string | null; revision: number | null }
      >(sql`
          SELECT p.id, p.time_created, p.rowid AS sourceRowid, r.revision,
             ${table === "session_message" ? sql`p.type` : sql`NULL`} AS type, picked.more
           FROM ${sql.identifier(table)} p JOIN (${batch(table, cursor, remaining)}) picked ON picked.id = p.id
           LEFT JOIN transcript_search_revision r ON r.source = ${table} AND r.id = p.id ORDER BY p.id`)
      const sources = JSON.stringify(rows)
      const source = sql`SELECT p.id, p.data, p.time_created, p.rowid AS sourceRowid,
          ${table === "session_message" ? sql`p.type` : sql`NULL`} AS type
          FROM ${sql.identifier(table)} p JOIN json_each(${sources}) s ON p.id = json_extract(s.value,'$.id')`
      // Cache only bounded durable parts, not raw source JSON. Flattening this
      // projection would repeat it for every body field read below.
      const documents =
        table === "message"
          ? []
          : yield* db.all(sql`
          WITH source AS NOT MATERIALIZED (${source}), parts AS ${table === "part" ? sql`NOT MATERIALIZED` : sql`MATERIALIZED`} (
            ${table === "part" ? sql`SELECT id, NULL AS message_id, time_created, data FROM source` : durableParts("v", "source v")}
          ), normalized AS MATERIALIZED (
            SELECT p.id, p.message_id, p.time_created, ${table === "part" ? sql`NULL` : sql`p.data`} AS data, coalesce(${body("p", table === "session_message")},'') AS body
            FROM parts p
          ) SELECT id, message_id, time_created, data, substr(body,1,393216) AS body, length(body) > 393216 AS truncated FROM normalized`)
      const errors =
        table === "part"
          ? []
          : yield* db.all(sql`
          WITH source AS (${source}) SELECT id, sourceRowid, substr(json_extract(data,${table === "message" ? "$.error.data.message" : "$.error.message"}),1,65536) AS body
          FROM source WHERE ${table === "message" ? sql`json_extract(data,'$.role')` : sql`type`} = 'assistant'
            AND json_extract(data,${table === "message" ? "$.error.data.message" : "$.error.message"}) IS NOT NULL`)
      stages.push({ table, sources, documents: JSON.stringify(documents), errors: JSON.stringify(errors) })
      remaining -= rows.length
      cursor = rows.at(-1)?.id ?? cursor
      if (phase === "durable") {
        ready = !rows.at(-1)?.more
        backfillCursor = ready ? "" : `durable:${cursor}`
        break
      }
      if (remaining === 0 || rows.at(-1)?.more) {
        backfillCursor = phase === "part" ? cursor : `message:${cursor}`
        break
      }
      phase = phase === "part" ? "message" : "durable"
      cursor = ""
    }
    return yield* db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const current = yield* tx.get<{ cursor: string; ready: number }>(
            sql`SELECT cursor, ready FROM transcript_search_state WHERE id = 1`,
          )
          const unchanged = { ready: Boolean(current?.ready), backfillCursor: current?.cursor ?? "" }
          if (current?.cursor !== state?.cursor || current?.ready !== state?.ready) return unchanged
          for (const stage of stages) {
            const stale = yield* tx.get(sql`SELECT 1 FROM json_each(${stage.sources}) s
            LEFT JOIN ${sql.identifier(stage.table)} p ON p.id = json_extract(s.value,'$.id')
            LEFT JOIN transcript_search_revision r ON r.source = ${stage.table} AND r.id = p.id
            WHERE p.rowid IS NOT json_extract(s.value,'$.sourceRowid')
              OR r.revision IS NOT json_extract(s.value,'$.revision')
              OR p.time_created IS NOT json_extract(s.value,'$.time_created')
              ${stage.table === "session_message" ? sql`OR p.type IS NOT json_extract(s.value,'$.type')` : sql``} LIMIT 1`)
            if (stale) return unchanged
          }
          for (const stage of stages) {
            if (stage.table === "part") {
              yield* tx.run(sql`INSERT INTO transcript_search(part_id,body,truncated)
              SELECT json_extract(value,'$.id'),json_extract(value,'$.body'),json_extract(value,'$.truncated')
              FROM json_each(${stage.documents}) WHERE true ON CONFLICT(part_id) DO NOTHING`)
              continue
            }
            if (stage.table === "message") {
              yield* tx.run(sql`INSERT OR REPLACE INTO transcript_search_error_fts(rowid,body)
              SELECT json_extract(value,'$.sourceRowid'),json_extract(value,'$.body') FROM json_each(${stage.errors})`)
              continue
            }
            yield* tx.run(
              sql`DELETE FROM transcript_search_v2 WHERE message_id IN (SELECT json_extract(value,'$.id') FROM json_each(${stage.sources}))`,
            )
            yield* tx.run(sql`INSERT INTO transcript_search_v2(part_id,message_id,time_created,data,body)
            SELECT json_extract(value,'$.id'),json_extract(value,'$.message_id'),json_extract(value,'$.time_created'),
              json_extract(value,'$.data'),json_extract(value,'$.body') FROM json_each(${stage.documents})`)
            yield* tx.run(
              sql`DELETE FROM transcript_search_v2_error WHERE message_id IN (SELECT json_extract(value,'$.id') FROM json_each(${stage.sources}))`,
            )
            yield* tx.run(sql`INSERT INTO transcript_search_v2_error(message_id,body)
            SELECT json_extract(value,'$.id'),json_extract(value,'$.body') FROM json_each(${stage.errors})`)
          }
          yield* tx.run(
            sql`UPDATE transcript_search_state SET cursor = ${backfillCursor}, ready = ${Number(ready)} WHERE id = 1`,
          )
          return { ready, backfillCursor }
        }),
      { behavior: "immediate" },
    )
  })
}

// Pick a prefix by input bytes as well as row count. The first row is always
// eligible, even if large; the supervising process enforces a wall-clock cap.
type BatchRow = { id: string; more: number }
function batch(table: "part" | "message" | "session_message", cursor: string, limit: number) {
  return sql`WITH candidates AS MATERIALIZED (
    SELECT id, octet_length(data) AS bytes FROM ${sql.identifier(table)} WHERE id > ${cursor} ORDER BY id LIMIT ${limit}
  ), sized AS (
    SELECT id, bytes, coalesce(sum(bytes) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS prior
    FROM candidates
  ) SELECT id, id <> (SELECT max(id) FROM ${sql.identifier(table)}) AS more
    FROM sized WHERE prior = 0 OR prior + bytes <= 393216 ORDER BY id`
}

export function read(db: DB) {
  const status = Effect.fn("TranscriptSearch.status")(function* () {
    const state = yield* db.get<{ cursor: string; ready: number }>(
      sql`SELECT cursor, ready FROM transcript_search_state WHERE id = 1`,
    )
    return { ready: Boolean(state?.ready), backfillCursor: state?.cursor ?? "" }
  })

  const search = Effect.fn("TranscriptSearch.search")(function* (input: typeof Request.Type) {
    yield* Schema.decodeUnknownEffect(Request)(input).pipe(
      Effect.mapError(() => new InvalidQuery({ message: "Invalid search request" })),
    )
    if (input.dateFrom !== undefined && input.dateTo !== undefined && input.dateFrom > input.dateTo)
      return yield* new InvalidQuery({ message: "dateFrom must not exceed dateTo" })
    const slash = input.mode === "regex" ? /^\/(.*)\/([a-z]*)$/s.exec(input.query) : null
    const source = slash?.[1] ?? input.query
    const flags = input.flags ?? slash?.[2] ?? (input.caseSensitive ? "u" : "iu")
    if (/[^gimsu]/.test(flags) || new Set(flags).size !== flags.length)
      return yield* new InvalidQuery({ message: "Supported regex flags: g, i, m, s, u" })
    // Keep matching bounded: no repetitions, groups, alternation or backreferences.
    if (input.mode === "regex" && unsafeRegex(source))
      return yield* new InvalidQuery({
        message:
          "Regex supports literals, escapes, dot, character classes and anchors; groups, alternation and quantifiers are not supported",
      })
    const pattern = yield* Effect.try({
      try: () =>
        new RegExp(
          input.mode === "regex" ? source : input.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          input.mode === "regex" ? flags.replace(/g/g, "") : input.caseSensitive ? "u" : "iu",
        ),
      catch: () => new InvalidQuery({ message: "Invalid regex" }),
    })
    if (input.mode !== "regex" && Array.from(input.query.trim()).length < 3)
      return yield* new InvalidQuery({ message: "Literal searches require at least three Unicode characters" })
    const indexStatus = yield* status()
    const sort = input.sort ?? "newest"
    const signature = createHash("sha256")
      .update(
        JSON.stringify(
          Object.entries(input)
            .filter(([key]) => key !== "cursor" && key !== "limit")
            .sort(([a], [b]) => a.localeCompare(b)),
        ),
      )
      .digest("hex")
    const cursor =
      input.cursor === undefined
        ? undefined
        : yield* Effect.try({
            try: () => {
              const value: unknown = JSON.parse(Buffer.from(input.cursor!, "base64url").toString())
              if (
                !Array.isArray(value) ||
                value.length !== 4 ||
                value[0] !== signature ||
                (typeof value[1] !== "string" && typeof value[1] !== "number") ||
                typeof value[2] !== "string" ||
                typeof value[3] !== "string"
              )
                throw new Error()
              return { key: value[1] as string | number, message: value[2] as string, document: value[3] as string }
            },
            catch: () => new InvalidQuery({ message: "Invalid cursor or changed search parameters" }),
          })
    const key = sort === "session-title" ? sql`s.title` : documentTime
    const document = sql`CASE WHEN m.durable THEN 'v2:' || m.id || ':' ELSE '' END || coalesce(m.partID, m.id) || ':' || c.value`
    // Tool input always contains its raw-input separator, even when both fields are empty.
    const filters = [visible, sql`CASE WHEN c.value = 'tool-input' THEN 1 ELSE coalesce(${content}, '') <> '' END`]
    const candidate = input.mode === "regex" ? regexCandidate(source) : source
    if (!candidate)
      return yield* new InvalidQuery({ message: "Regex search requires a literal run of at least three characters" })
    const indexedCandidate = `"${candidate.replaceAll('"', '""')}"`
    if (input.projectID !== undefined) filters.push(sql`s.project_id = ${input.projectID}`)
    if (input.sessionID !== undefined) filters.push(sql`s.id = ${input.sessionID}`)
    if (input.role !== undefined) filters.push(sql`${role} = ${input.role}`)
    if (input.agent !== undefined) filters.push(sql`${agent} = ${input.agent}`)
    if (input.providerID !== undefined) filters.push(sql`${providerID} = ${input.providerID}`)
    if (input.modelID !== undefined) filters.push(sql`${modelID} = ${input.modelID}`)
    for (const [column, list] of [
      [sql`s.project_id`, input.projectIDs],
      [agent, input.agents],
      [providerID, input.providerIDs],
      [modelID, input.modelIDs],
      [role, input.roles],
      [sql`c.value`, input.categories],
      [toolName, input.toolNames],
      [toolStatus, input.toolStatuses],
    ] as const) {
      if (list?.length)
        filters.push(
          sql`${column} IN (${sql.join(
            list.map((x) => sql`${x}`),
            sql`, `,
          )})`,
        )
    }
    if (input.models?.length)
      filters.push(
        sql`(${sql.join(
          input.models.map((x) => sql`(${providerID} = ${x.providerID} AND ${modelID} = ${x.modelID})`),
          sql` OR `,
        )})`,
      )
    if (input.dateFrom !== undefined) filters.push(sql`${documentTime} >= ${input.dateFrom}`)
    if (input.dateTo !== undefined) filters.push(sql`${documentTime} <= ${input.dateTo}`)
    if (input.sessionKind === "root") filters.push(sql`s.parent_id IS NULL`)
    if (input.sessionKind === "subagent") filters.push(sql`s.parent_id IS NOT NULL`)
    if (input.archived === "active") filters.push(sql`s.time_archived IS NULL`)
    if (input.archived === "archived") filters.push(sql`s.time_archived IS NOT NULL`)
    if (cursor)
      filters.push(
        sort === "newest"
          ? sql`(${key}, m.id, ${document}) < (${cursor.key}, ${cursor.message}, ${cursor.document})`
          : sql`(${key}, m.id, ${document}) > (${cursor.key}, ${cursor.message}, ${cursor.document})`,
      )
    const direction = sql.raw(sort === "newest" ? "DESC" : "ASC")
    const rows = yield* db.all<
      Omit<typeof Hit.Type, "excerpt" | "excerptOffset" | "offset" | "matchLength" | "truncated"> & {
        body: string
        truncated: number
        sortKey: string | number
      }
    >(sql`
      WITH matched(durable, type, seq, id, session_id, data, messageTime, partID, partData, partTime) AS (
        ${matched(indexedCandidate, input.categories)}
      )
      SELECT m.partID, m.id AS messageID,
        CASE WHEN m.durable AND m.type = 'shell' THEN m.id || ':assistant' END AS navigationMessageID,
        ${document} AS documentID, c.value AS category, m.session_id AS sessionID,
        s.project_id AS projectID, project.worktree AS projectPath, s.title, s.directory, ${role} AS role,
        coalesce(${partType}, 'error') AS type, ${agent} AS agent, ${providerID} AS providerID, ${modelID} AS modelID,
        ${toolName} AS toolName, ${toolStatus} AS toolStatus,
        s.parent_id AS parentID, s.time_archived IS NOT NULL AS archived,
        substr(${content}, 1, 65536) AS body, length(${content}) > 65536 AS truncated, ${documentTime} AS timeCreated, ${key} AS sortKey
      FROM matched m CROSS JOIN session s ON s.id = m.session_id
      JOIN project ON project.id = s.project_id
      CROSS JOIN json_each(${documentCategories}) c
      WHERE ${sql.join(filters, sql` AND `)} ORDER BY sortKey ${direction}, messageID ${direction}, documentID ${direction} LIMIT 501`)
    const hits: (typeof Hit.Type)[] = []
    let scanned = 0
    let next = input.cursor ?? ""
    for (const row of rows.slice(0, 500)) {
      scanned++
      next = Buffer.from(JSON.stringify([signature, row.sortKey, row.messageID, row.documentID])).toString("base64url")
      const match = pattern.exec(row.body)
      if (!match) continue
      const { body, truncated, sortKey, ...hit } = row
      hits.push({
        ...hit,
        partID: hit.partID ?? undefined,
        navigationMessageID: hit.navigationMessageID ?? undefined,
        agent: hit.agent ?? undefined,
        providerID: hit.providerID ?? undefined,
        modelID: hit.modelID ?? undefined,
        toolName: hit.toolName ?? undefined,
        toolStatus: hit.toolStatus ?? undefined,
        parentID: hit.parentID ?? undefined,
        archived: Boolean(hit.archived),
        offset: match.index,
        matchLength: match[0].length,
        excerptOffset: Math.max(0, match.index - 80),
        excerpt: body.slice(Math.max(0, match.index - 80), match.index + match[0].length + 80),
        truncated: Boolean(truncated),
      })
      if (hits.length >= (input.limit ?? 50)) break
    }
    const nextCursor = scanned < rows.length ? next : null
    return {
      hits,
      scanned,
      nextCursor: nextCursor ?? undefined,
      status: indexStatus,
      complete: indexStatus.ready && nextCursor === null,
      scanLimit: 500,
      contentLimit: 65536,
      scanLimited: scanned === 500 && nextCursor !== null,
      truncatedDocuments: rows.slice(0, scanned).filter((row) => row.truncated).length,
    }
  })

  const facets = Effect.fn("TranscriptSearch.facets")(function* () {
    // Historical message metadata, not today's configured agents/providers/models.
    const rows = yield* db.all<{ kind: string; value: string | null; detail: string | null; lastUsed: number }>(sql`
      WITH historical(durable, type, seq, id, session_id, time_created, data) AS (
        SELECT 0, NULL, NULL, id, session_id, time_created, data FROM message
          WHERE NOT EXISTS (SELECT 1 FROM session_message v WHERE v.id = message.id)
        UNION ALL SELECT 1, type, seq, id, session_id, time_created, data FROM session_message
      ), attributes AS MATERIALIZED (
        SELECT m.id, m.session_id, m.time_created, ${agent} AS agent, ${providerID} AS provider, ${modelID} AS model
        FROM historical m WHERE ${visible}
      ), facet_tools AS (
        SELECT p.message_id, json_extract(p.data,'$.tool') AS tool FROM part p
          WHERE NOT EXISTS (SELECT 1 FROM session_message v WHERE v.id = p.message_id)
          AND json_extract(p.data,'$.type') = 'tool'
          AND coalesce(json_extract(p.data,'$.ignored'),0) = 0 AND coalesce(json_extract(p.data,'$.synthetic'),0) = 0
          AND coalesce(json_extract(p.data,'$.tool'),'') <> 'todowrite'
          AND NOT (coalesce(json_extract(p.data,'$.tool'),'') = 'question' AND json_extract(p.data,'$.state.status') IN ('pending','running'))
        UNION ALL SELECT v.id, json_extract(c.value,'$.name') FROM session_message v, json_each(v.data,'$.content') c
          WHERE v.type = 'assistant' AND json_extract(c.value,'$.type') = 'tool'
          AND json_extract(c.value,'$.name') <> 'todowrite'
          AND NOT (json_extract(c.value,'$.name') = 'question' AND json_extract(c.value,'$.state.status') IN ('pending','running'))
        UNION ALL SELECT id, 'bash' FROM session_message WHERE type = 'shell'
      )
      SELECT 'projects' AS kind, s.project_id AS value, p.worktree AS detail, max(a.time_created) AS lastUsed
        FROM attributes a JOIN session s ON s.id = a.session_id LEFT JOIN project p ON p.id = s.project_id
        GROUP BY s.project_id
      UNION ALL SELECT 'agents', agent, NULL, max(time_created) FROM attributes GROUP BY agent
      UNION ALL SELECT 'providers', provider, NULL, max(time_created) FROM attributes GROUP BY provider
      UNION ALL SELECT 'models', model, NULL, max(time_created) FROM attributes GROUP BY model
      UNION ALL SELECT 'identities', provider, model, max(time_created) FROM attributes
        WHERE provider IS NOT NULL AND model IS NOT NULL GROUP BY provider, model
      UNION ALL SELECT 'tools', t.tool, NULL, max(a.time_created)
        FROM facet_tools t JOIN attributes a ON a.id = t.message_id GROUP BY t.tool
      ORDER BY lastUsed DESC, kind, value, detail`)
    const values = (kind: string) =>
      rows.flatMap((x) => (x.kind === kind && x.value !== null ? [{ value: x.value, lastUsed: x.lastUsed }] : []))
    return {
      projects: values("projects").map((x) => x.value),
      agents: values("agents").map((x) => x.value),
      providers: values("providers").map((x) => x.value),
      models: values("models").map((x) => x.value),
      tools: values("tools").map((x) => x.value),
      agentDetails: values("agents"),
      providerDetails: values("providers"),
      modelDetails: values("models"),
      toolDetails: values("tools"),
      modelIdentities: rows.flatMap((x) =>
        x.kind === "identities" && x.value !== null && x.detail !== null
          ? [{ providerID: x.value, modelID: x.detail, lastUsed: x.lastUsed }]
          : [],
      ),
      projectDetails: rows.flatMap((x) =>
        x.kind === "projects" && x.value !== null && x.detail !== null
          ? [{ id: x.value, path: x.detail, lastUsed: x.lastUsed }]
          : [],
      ),
      truncated: false,
    }
  })
  return { search, status, facets }
}

// Direct calls for storage tests and tooling, not the HTTP execution path.
export const make = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* initialize(db)
  return { ...read(db), advance: () => backfill(db) }
})

function regexCandidate(source: string) {
  const runs: string[] = []
  let current = ""
  const flush = () => {
    if (Array.from(current).length >= 3) runs.push(current)
    current = ""
  }
  const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", f: "\f", v: "\v" }
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!
    if (character === "\\") {
      const escaped = source[++index]
      if (!escaped) break
      if (escaped === "x" && /^[\da-f]{2}$/i.test(source.slice(index + 1, index + 3))) {
        current += String.fromCharCode(Number.parseInt(source.slice(index + 1, index + 3), 16))
        index += 2
        continue
      }
      if (escaped === "u" && /^[\da-f]{4}$/i.test(source.slice(index + 1, index + 5))) {
        current += String.fromCharCode(Number.parseInt(source.slice(index + 1, index + 5), 16))
        index += 4
        continue
      }
      if (/[\\/.^$*+?()[\]{}|]/.test(escaped)) {
        current += escaped
        continue
      }
      if (escapes[escaped]) {
        current += escapes[escaped]
        continue
      }
      flush()
      continue
    }
    if (character === "[") {
      flush()
      while (index + 1 < source.length) {
        index++
        if (source[index] === "\\") index++
        else if (source[index] === "]") break
      }
      continue
    }
    if (/[.^$*+?(){}|]/.test(character)) {
      flush()
      continue
    }
    current += character
  }
  flush()
  return runs.sort((a, b) => Array.from(b).length - Array.from(a).length)[0]
}

function unsafeRegex(source: string) {
  let characterClass = false
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!
    if (character === "\\") {
      const escaped = source[++index]
      if (!characterClass && escaped && /[1-9kpP]/.test(escaped)) return true
      continue
    }
    if (characterClass) {
      if (character === "]") characterClass = false
      continue
    }
    if (character === "[") {
      characterClass = true
      continue
    }
    if (/[()*+?{}|]/.test(character)) return true
  }
  return false
}
