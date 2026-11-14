import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { EventMapping } from "./event-mapping.js"
import type { EventSource } from "./event-source.js"

// Deliberately no projection FK: source evidence survives a subsequently deleted Session.
export const EventImportReceiptTable = sqliteTable("event_import_receipt", {
  aggregate_id: text().primaryKey(),
  source_pin: text().notNull(),
  source_seq: integer().notNull(),
  native_seq: integer().notNull(),
  plan: text({ mode: "json" })
    .$type<
      ReturnType<typeof EventMapping.prepare> & {
        owner: { aggregate_id: string; seq: number; owner_id: string | null }
        witnesses: Awaited<ReturnType<typeof EventSource.scan>>["readModels"]
      }
    >()
    .notNull(),
})
