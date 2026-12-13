import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import type { SessionSchema } from "./schema.js"
import type { SessionMessage } from "./message.js"

export type WatchEvent = "completed" | "failed" | "cancelled" | "idle"

export const SessionWatchTable = sqliteTable(
  "session_watch",
  {
    id: text().primaryKey(),
    owner_id: text().$type<SessionSchema.ID>().notNull(),
    request_id: text(),
    source_id: text().$type<SessionSchema.ID>().notNull(),
    destination_id: text().$type<SessionSchema.ID>().notNull(),
    scope: text().notNull(),
    events: text({ mode: "json" }).$type<WatchEvent[]>().notNull(),
    mode: text().$type<"once" | "persistent">().notNull(),
    delivery: text().$type<"auto" | "record">().notNull(),
    maximum: integer().notNull(),
    captured: integer().notNull().default(0),
    execution_id: text(),
    status: text().$type<"active" | "resolved" | "exhausted" | "cancelled" | "invalidated">().notNull(),
    error: text(),
    time_created: integer().notNull(),
  },
  (t) => [
    uniqueIndex("session_watch_request").on(t.owner_id, t.request_id),
    index("session_watch_source").on(t.source_id, t.status),
  ],
)

// A replay must not become a new event for a watch registered after the original commit.
export const SessionWatchEventTable = sqliteTable(
  "session_watch_event",
  {
    source_id: text().$type<SessionSchema.ID>().notNull(),
    execution_id: text().notNull(),
    phase: text().$type<"terminal" | "idle">().notNull(),
  },
  (t) => [primaryKey({ columns: [t.source_id, t.execution_id, t.phase] })],
)

export const SessionWatchNoticeTable = sqliteTable(
  "session_watch_notice",
  {
    id: text().primaryKey(),
    watch_id: text()
      .notNull()
      .references(() => SessionWatchTable.id),
    source_id: text().$type<SessionSchema.ID>().notNull(),
    destination_id: text().$type<SessionSchema.ID>().notNull(),
    execution_id: text().notNull(),
    event: text().$type<WatchEvent>().notNull(),
    state: text().$type<"pending" | "recorded" | "accepted" | "delivered" | "cancelled" | "uncertain">().notNull(),
    message_id: text().$type<SessionMessage.ID>(),
    error: text(),
    time_created: integer().notNull(),
  },
  (t) => [
    uniqueIndex("session_watch_notice_event").on(t.watch_id, t.execution_id, t.event),
    uniqueIndex("session_watch_notice_message").on(t.message_id),
    index("session_watch_notice_destination").on(t.destination_id, t.state),
    index("session_watch_notice_page").on(t.state, t.id),
  ],
)
