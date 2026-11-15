import { sql } from "drizzle-orm"
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import type { Schema } from "effect"
import type { Schedule } from "@opencode/schema/schedule"
import { Timestamps } from "../database/schema.sql.js"
import type { SessionMessage } from "../session/message.js"
import type { AbsolutePath } from "@opencode/schema/schema"
import type { ProjectID } from "@opencode/schema/project-id"
import type { WorkspaceID } from "@opencode/schema/workspace-id"
import type { SessionSchema } from "../session/schema.js"
import { SessionTable } from "../session/sql.js"

export const ScheduleTable = sqliteTable(
  "schedule",
  {
    id: text().$type<Schedule.ID>().primaryKey(),
    /** The Session a prompt action wakes. */
    session_id: text()
      .$type<SessionSchema.ID>()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    name: text(),
    action: text({ mode: "json" }).$type<Schedule.Action>().notNull(),
    check: text({ mode: "json" }).$type<Schedule.StoredCheck>(),
    when: text({ mode: "json" }).$type<Schedule.When>().notNull(),
    tz: text().notNull(),
    status: text().$type<Schedule.Status>().notNull().default("active"),
    next_due_at: integer(),
    ends_at: integer(),
    remaining_runs: integer(),
    run_count: integer().notNull().default(0),
    revision: integer().notNull().default(1),
    anchor: integer(),
    session_state: text().$type<Schedule.SessionState>().notNull().default("always"),
    missed: text().$type<Schedule.Missed>().notNull().default("latest"),
    defer_until_idle: integer({ mode: "boolean" }).notNull().default(false),
    delivery_limit: integer(),
    delivered_count: integer().notNull().default(0),
    checks: integer().notNull().default(0),
    failures: integer().notNull().default(0),
    last_fired_at: integer(),
    last_message_id: text().$type<SessionMessage.ID>(),
    last_outcome: text().$type<Schedule.Outcome>(),
    /** The loop leaves a due row alone until then, e.g. while its location has schedules turned off. */
    retry_at: integer(),
    /** Condition state persisted across checks (e.g. previous stdout for shell `changes`). */
    state: text({ mode: "json" }).$type<Schema.Json>(),
    ...Timestamps,
  },
  (table) => [
    index("schedule_session_idx").on(table.session_id),
    index("schedule_due_idx")
      .on(table.next_due_at)
      .where(sql`${table.status} = 'active' and ${table.next_due_at} is not null`),
  ],
)

/** Bound audit survives deletion of both the schedule and its projected Session. */
export const ScheduleOccurrenceTable = sqliteTable(
  "schedule_occurrence",
  {
    id: text().$type<Schedule.OccurrenceID>().primaryKey(),
    schedule_id: text().$type<Schedule.ID>().notNull(),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    scheduled_at: integer().notNull(),
    revision: integer().notNull(),
    status: text().$type<Schedule.OccurrenceStatus>().notNull(),
    queue_id: text(),
    message_id: text().$type<SessionMessage.ID>(),
    text: text(),
    selection: text({ mode: "json" }).$type<Schema.Json>(),
    directory: text().$type<AbsolutePath>().notNull(),
    project_id: text().$type<ProjectID>().notNull(),
    workspace_id: text().$type<WorkspaceID>(),
    reason: text(),
    ...Timestamps,
  },
  (table) => [
    uniqueIndex("schedule_occurrence_slot_idx").on(table.schedule_id, table.scheduled_at),
    index("schedule_occurrence_session_idx").on(table.session_id, table.scheduled_at),
    index("schedule_occurrence_queue_idx").on(table.queue_id, table.session_id),
  ],
)
