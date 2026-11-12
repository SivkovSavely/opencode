import { integer, primaryKey, sqliteTable, text, index } from "drizzle-orm/sqlite-core"
import type { SessionSchema } from "./schema.js"

// No projection foreign keys: deletion must never remove a terminal barrier.
export const SessionRetirementTable = sqliteTable("session_retirement", {
  root_id: text().$type<SessionSchema.ID>().primaryKey(),
  time_created: integer().notNull(),
})

// Positive enrollment and negative evidence both outlive Session projections.
export const SessionRetirementCoverageTable = sqliteTable("session_retirement_coverage", {
  root_id: text().$type<SessionSchema.ID>().primaryKey(),
  eligible: integer({ mode: "boolean" }).notNull(),
  reason: text(),
})

export const SessionRetirementMemberTable = sqliteTable(
  "session_retirement_member",
  {
    root_id: text().$type<SessionSchema.ID>().notNull(),
    session_id: text().$type<SessionSchema.ID>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.root_id, table.session_id] }),
    index("session_retirement_member_session_idx").on(table.session_id),
  ],
)
