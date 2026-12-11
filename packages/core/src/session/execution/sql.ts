import { integer, sqliteTable, text, index, primaryKey } from "drizzle-orm/sqlite-core"
import type { SessionMessage } from "../message.js"
import type { Tool } from "../../tool.js"
import { SessionTable } from "../sql.js"
import type { SessionSchema } from "../schema.js"
import type { SessionInbox } from "../inbox.js"
import type { Model } from "../../model.js"
import type { Agent } from "../../agent.js"

export const SessionRecoveryDecisionTable = sqliteTable("session_recovery_decision", {
  id: text().primaryKey(),
  session_id: text().$type<SessionSchema.ID>().notNull(),
  execution_id: text().notNull(),
  previous_fence: integer().notNull(),
  fence: integer().notNull(),
  previous_state: text().notNull(),
  previous_process: text(),
  reason: text().notNull(),
  acknowledged_warning: text().notNull(),
  time_created: integer().notNull(),
})

/** Lossless source values, never an instruction to execute imported work. */
export const SessionExecutionImportTable = sqliteTable("session_execution_import", {
  id: text().primaryKey(),
  session_id: text().$type<SessionSchema.ID>(),
  source: text().notNull(),
  source_table: text().notNull(),
  classification: text().notNull(),
  reason: text().notNull(),
  raw_sql: text({ mode: "json" }).$type<Record<string, string>>().notNull(),
})

/** One admitted child prompt, not one reusable child Session. */
export const SessionChildTable = sqliteTable(
  "session_child",
  {
    prompt_id: text().$type<SessionMessage.ID>().primaryKey(),
    child_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    parent_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    parent_message_id: text().$type<SessionMessage.ID>().notNull(),
    parent_call_id: text().notNull(),
    parent_execution_id: text(),
    parent_attempt_id: text(),
    directory: text().notNull(),
    workspace_id: text(),
    child_directory: text(),
    child_workspace_id: text(),
    parent_project_id: text(),
    child_project_id: text(),
    agent: text().$type<Agent.ID>().notNull(),
    model: text({ mode: "json" }).$type<Model.Ref>().notNull(),
    description: text().notNull(),
    source: text().$type<"tool" | "queue">().notNull(),
    input: text({ mode: "json" }).$type<Record<string, unknown>>().notNull(),
    original_input: text({ mode: "json" }).$type<Record<string, unknown>>(),
    prepared: text({ mode: "json" }).$type<SessionInbox.UserPayload>(),
    mode: text().$type<"foreground" | "background">().notNull(),
    cancelled: integer({ mode: "boolean" }).notNull().default(false),
    current: integer({ mode: "boolean" }).notNull().default(true),
    notification_id: text().$type<SessionMessage.ID>().notNull(),
    notification_state: text().$type<"pending" | "claimed" | "delivered">().notNull().default("pending"),
    notification_owner: text(),
    notification_process: text(),
  },
  (table) => [
    index("session_child_parent_idx").on(table.parent_id, table.mode),
    index("session_child_call_idx").on(table.parent_message_id, table.parent_call_id),
    index("session_child_session_idx").on(table.child_id),
  ],
)

/** Terminal reports detached from a deleted child. The surviving parent owns the receipt. */
export const SessionDeletedChildReportTable = sqliteTable(
  "session_deleted_child_report",
  {
    id: text().$type<SessionMessage.ID>().primaryKey(),
    parent_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    directory: text().notNull(),
    workspace_id: text(),
    project_id: text().notNull(),
    source: text().$type<"tool" | "queue">().notNull(),
    payload: text({ mode: "json" }).$type<SessionInbox.SyntheticPayload>().notNull(),
  },
  (table) => [index("session_deleted_child_report_parent_idx").on(table.parent_id)],
)

export const SessionExecutionLineageTable = sqliteTable("session_execution_lineage", {
  key: integer().primaryKey(),
  id: text().notNull(),
})

/** Pending-only evidence from ephemeral tool progress, not another durable event history. */
export const SessionExecutionToolTable = sqliteTable(
  "session_execution_tool",
  {
    session_id: text()
      .$type<SessionSchema.ID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    assistant_id: text().$type<SessionMessage.ID>().notNull(),
    call_id: text().notNull(),
    execution_id: text().notNull(),
    attempt_id: text().notNull(),
    fence: integer().notNull(),
    metadata: text({ mode: "json" }).$type<Tool.Metadata>().notNull(),
    raw_input: text(),
  },
  (table) => [primaryKey({ columns: [table.session_id, table.assistant_id, table.call_id] })],
)

export const SessionExecutionTable = sqliteTable(
  "session_execution",
  {
    session_id: text()
      .$type<SessionSchema.ID>()
      .primaryKey()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    id: text().notNull(),
    lineage: text().notNull(),
    owner: text().notNull(),
    process: text(),
    fence: integer().notNull(),
    desired_active: integer({ mode: "boolean" }).notNull(),
    state: text()
      .$type<"active" | "retry_wait" | "parked" | "cancelled" | "recovery_needed" | "completed" | "failed">()
      .notNull(),
    directory: text().notNull(),
    workspace_id: text(),
    crash_attempts: integer().notNull().default(0),
    preparation_attempts: integer().notNull().default(0),
    preparation_retry_at: integer(),
    retry_at: integer(),
    prepared: integer({ mode: "boolean" }).notNull().default(false),
    reason: text(),
  },
  (table) => [index("session_execution_recovery_idx").on(table.desired_active, table.state)],
)
