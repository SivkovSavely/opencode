import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { SessionSchema } from "./session/schema.js"

// Positive restriction evidence outlives the disposable Session projection.
export const ManagedReadOnlyTable = sqliteTable("managed_read_only", {
  session_id: text().$type<SessionSchema.ID>().primaryKey(),
})
