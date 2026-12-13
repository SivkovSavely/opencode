import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { SessionSchema } from "./schema.js"

// The slot controls admission. Completed receipts stay in session_handoff_request.
export const CooperativePauseTable = sqliteTable("session_cooperative_pause", {
  session_id: text().$type<SessionSchema.ID>().primaryKey(),
  request_id: text().notNull(),
  execution_id: text().notNull(),
  revision: integer().notNull(),
  state: text().$type<"accepted" | "paused" | "resumed" | "terminal" | "refused">().notNull(),
})
