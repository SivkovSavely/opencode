import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { SessionSchema } from "./schema.js"
import type { SessionMessage } from "./message.js"

// Deliberately survive target deletion. Replaying a create must never replace a lost root.
export const SessionControlRequestTable = sqliteTable(
  "session_control_request",
  {
    caller_id: text().$type<SessionSchema.ID>().notNull(),
    request_id: text().notNull(),
    submission: text().notNull(),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    message_id: text().$type<SessionMessage.ID>(),
    generation: text(),
    cancelled: integer({ mode: "boolean" }),
  },
  (table) => [primaryKey({ columns: [table.caller_id, table.request_id] })],
)
