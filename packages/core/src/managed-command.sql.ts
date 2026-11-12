import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { SessionSchema } from "./session/schema.js"

// No projection foreign keys: neither owner death nor deletion is cleanup evidence.
export const ManagedCommandTable = sqliteTable(
  "managed_command",
  {
    id: text().primaryKey(),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    root_id: text().$type<SessionSchema.ID>().notNull(),
    execution_id: text().notNull(),
    owner: text().notNull(),
    lineage: text().notNull(),
    fence: integer().notNull(),
    generation: integer().notNull(),
    ancestry: text({ mode: "json" }).$type<SessionSchema.ID[]>().notNull(),
    state: text({ enum: ["pending", "running", "confirmed", "unknown"] }).notNull(),
    evidence: text(),
  },
  (table) => [index("managed_command_root_idx").on(table.root_id, table.state)],
)

export const ManagedCommandGenerationTable = sqliteTable("managed_command_generation", {
  session_id: text().$type<SessionSchema.ID>().primaryKey(),
  generation: integer().notNull().default(0),
})
