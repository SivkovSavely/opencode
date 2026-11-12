import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { SessionSchema } from "./schema.js"

// A scope is partial evidence, not a complete-root retirement marker. No projection FKs.
export const SessionPruneTable = sqliteTable("session_prune", {
  session_id: text().$type<SessionSchema.ID>().primaryKey(),
  root_id: text().$type<SessionSchema.ID>().notNull(),
  binding: text().notNull(),
  receipt: text().notNull(),
  evidence_hash: text().notNull(),
  time_created: integer().notNull(),
})
