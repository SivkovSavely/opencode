import { integer, sqliteTable, text, index, uniqueIndex } from "drizzle-orm/sqlite-core"
import type { Agent } from "@opencode/schema/agent"
import type { Permission } from "@opencode/schema/permission"
import type { Project } from "@opencode/schema/project"
import type { SessionSchema } from "./schema.js"
import type { SessionMessage } from "./message.js"

// No child FK: authority is reserved before Created and survives deletion of its projection.
export const ManagedTaskTable = sqliteTable(
  "managed_task",
  {
    session_id: text().$type<SessionSchema.ID>().primaryKey(),
    root_id: text().$type<SessionSchema.ID>().notNull(),
    parent_id: text().$type<SessionSchema.ID>().notNull(),
    project_id: text().$type<Project.ID>().notNull(),
    directory: text().notNull(),
    workspace_id: text(),
    depth: integer().notNull(),
    agent: text().$type<Agent.ID>().notNull(),
    policy: text({ mode: "json" }).$type<Permission.Ruleset[]>().notNull(),
    execution_id: text().notNull(),
    execution_owner: text().notNull(),
    execution_lineage: text().notNull(),
    execution_fence: integer().notNull(),
    message_id: text().$type<SessionMessage.ID>().notNull(),
    call_id: text().notNull(),
    attempt_id: text().notNull(),
    prompt_id: text().$type<SessionMessage.ID>().notNull(),
    projected: integer({ mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    index("managed_task_parent_idx").on(table.parent_id),
    uniqueIndex("managed_task_call_idx").on(
      table.parent_id,
      table.execution_id,
      table.message_id,
      table.call_id,
      table.attempt_id,
    ),
    uniqueIndex("managed_task_prompt_idx").on(table.prompt_id),
  ],
)

// A foreground invocation owns the child until its exact native work has joined.
// An abandoned row is uncertainty, not permission for another caller to replay it.
export const ManagedTaskClaimTable = sqliteTable("managed_task_claim", {
  session_id: text().$type<SessionSchema.ID>().primaryKey(),
  id: text().notNull().unique(),
  parent_id: text().$type<SessionSchema.ID>().notNull(),
  execution_id: text().notNull(),
  execution_owner: text().notNull(),
  execution_lineage: text().notNull(),
  execution_fence: integer().notNull(),
  message_id: text().$type<SessionMessage.ID>().notNull(),
  call_id: text().notNull(),
  attempt_id: text().notNull(),
  prompt_id: text().$type<SessionMessage.ID>().notNull().unique(),
  admitted: integer({ mode: "boolean" }).notNull().default(false),
})
