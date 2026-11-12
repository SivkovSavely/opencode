import { check, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { sql } from "drizzle-orm"

// Evidence and replica identity outlive every projection. No projection foreign keys.
export const HistoricalFenceIdentityTable = sqliteTable(
  "historical_fence_identity",
  { singleton: integer().primaryKey(), database_id: text().notNull() },
  (table) => [check("historical_fence_singleton", sql`${table.singleton} = 1`)],
)

export const HistoricalFenceEvidenceTable = sqliteTable(
  "historical_fence_evidence",
  {
    root_session_id: text().primaryKey(),
    evidence_hash: text().notNull(),
    payload: text().notNull(),
    observed_payload: text().notNull(),
    signer: text().notNull(),
    signature: text().notNull(),
    nonce: text().notNull(),
    time_created: integer().notNull(),
  },
  (table) => [uniqueIndex("historical_fence_signer_nonce").on(table.signer, table.nonce)],
)
