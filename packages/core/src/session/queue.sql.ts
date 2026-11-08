import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { SessionQueue } from "@opencode/schema/session-queue"
import type { SessionSchema } from "./schema.js"
import type { SessionMessage } from "./message.js"
import { SessionTable } from "./sql.js"
import type { SessionQueuePrepared } from "./queue-prepared.js"

export const SessionQueueImportTable = sqliteTable("session_queue_legacy_import", {
  session_id: text()
    .$type<SessionSchema.ID>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  status: text().$type<"completed" | "partial" | "invalid">().notNull(),
  digest: text().notNull(),
  hidden: text({ mode: "json" }).$type<ReadonlyArray<string>>().notNull(),
  diagnostics: text({ mode: "json" }).$type<ReadonlyArray<string>>().notNull(),
})

export const SessionQueueControlTable = sqliteTable("session_queue_control", {
  session_id: text()
    .$type<SessionSchema.ID>()
    .primaryKey()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  revision: integer().notNull().default(0),
  paused: integer({ mode: "boolean" }).notNull().default(false),
  blocked: integer({ mode: "boolean" }).notNull().default(false),
})

export const SessionQueueEntryTable = sqliteTable(
  "session_queue_entry",
  {
    id: text().primaryKey(),
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    // Initial admission never changes, including across conversion and explicit reconciliation.
    identity: text().notNull(),
    payload: text({ mode: "json" }).$type<SessionQueue.Payload>().notNull(),
    delivery: text().$type<SessionQueue.Delivery>().notNull(),
    state: text().$type<SessionQueue.State>().notNull(),
    position: integer().notNull(),
    created: integer().notNull(),
    message_id: text().$type<SessionMessage.ID>(),
    owner: text(),
    intent: text(),
    prepared: text({ mode: "json" }).$type<typeof SessionQueuePrepared.Info.Encoded>(),
    attempt: integer().notNull().default(0),
    effect: text().$type<"unconfirmed" | "completed" | "uncertain">(),
  },
  (table) => [index("session_queue_entry_group_idx").on(table.session_id, table.delivery, table.state, table.position)],
)

export const SessionQueueMessageTable = sqliteTable("session_queue_message", {
  message_id: text().$type<SessionMessage.ID>().primaryKey(),
  entry_id: text()
    .notNull()
    .references(() => SessionQueueEntryTable.id, { onDelete: "cascade" }),
  session_id: text()
    .$type<SessionSchema.ID>()
    .notNull()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
})

export const SessionQueueDecisionTable = sqliteTable("session_queue_decision", {
  id: integer().primaryKey({ autoIncrement: true }),
  session_id: text()
    .$type<SessionSchema.ID>()
    .notNull()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  entry_id: text().notNull(),
  revision: integer().notNull(),
  decision: text().$type<"retry" | "discard">().notNull(),
  reason: text().notNull(),
  previous_state: text().$type<SessionQueue.State>().notNull(),
  previous_owner: text(),
  created: integer().notNull(),
})
