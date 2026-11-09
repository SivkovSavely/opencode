export * as ExecutionImport from "./execution-import.js"

import { createHash } from "node:crypto"
import { Effect, Schema } from "effect"
import type { Database } from "./database.js"
import { SessionExecutionImportTable } from "../session/execution/sql.js"
import { SessionSchema } from "../session/schema.js"

type Query = (statement: string) => Effect.Effect<ReadonlyArray<unknown>, unknown>
const Rows = Schema.Array(Schema.Record(Schema.String, Schema.NullOr(Schema.String)))
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

/** SQL quote() preserves storage values including BLOBs, NULLs and integers beyond JS precision. */
export const capture = Effect.fn("ExecutionImport.capture")(function* (
  db: Database.Interface["db"],
  source: string,
  query: Query,
) {
  const tables = Schema.decodeUnknownSync(Rows)(yield* query("SELECT name FROM sqlite_master WHERE type = 'table'"))
  for (const table of ["runtime_execution", "runtime_retirement", "runtime_retirement_member"]) {
    if (!tables.some((row) => row.name === table)) continue
    const columns = Schema.decodeUnknownSync(Rows)(yield* query(`SELECT name FROM pragma_table_info('${table}')`))
    const names = columns
      .map((column) => column.name)
      .filter((name): name is string => name !== undefined && name !== null)
    // SQLite quote(text) truncates at NUL; hex also preserves non-UTF8 TEXT storage bytes.
    const projection = names
      .flatMap((name) => [
        `'${name.replaceAll("'", "''")}'`,
        `CASE WHEN typeof(${quote(name)}) = 'text'
        THEN 'CAST(X''' || hex(CAST(${quote(name)} AS BLOB)) || ''' AS TEXT)' ELSE quote(${quote(name)}) END`,
      ])
      .join(",")
    const rows = Schema.decodeUnknownSync(Rows)(
      yield* query(
        `SELECT json_object(${projection}) AS raw_sql${names.includes("session_id") ? ", CAST(session_id AS TEXT) AS session_id" : ""} FROM ${quote(table)}`,
      ),
    )
    for (const row of rows) {
      if (!row.raw_sql) return yield* Effect.die("Legacy execution capture returned no values")
      const raw = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))(
        row.raw_sql,
      )
      yield* db
        .insert(SessionExecutionImportTable)
        .values({
          id: createHash("sha256")
            .update(JSON.stringify([source, table, raw]))
            .digest("hex"),
          session_id: row.session_id ? SessionSchema.ID.make(row.session_id) : null,
          source,
          source_table: table,
          classification: classify(table, raw),
          raw_sql: raw,
          reason:
            "Reconciliation required: source ownership, ancestry, prepared child prompt and deduplication identities are retained, not authorized. No automatic execution or inbox admission was imported.",
        })
        .onConflictDoNothing()
        .pipe(Effect.orDie)
    }
  }
})

function classify(table: string, raw: Record<string, string>) {
  const text = (key: string) => {
    const hex = raw[key]?.match(/^CAST\(X'([0-9A-F]*)' AS TEXT\)$/)?.[1]
    return hex === undefined ? undefined : Buffer.from(hex, "hex").toString("utf8")
  }
  if (table !== "runtime_execution") return "retired"
  const state = text("state")
  if (state === "completed") return "completed"
  if (state === "cancelled" || raw.desired_active === "0") return "cancelled"
  if (state === "parked") return "parked"
  if (state === "retry_wait") return "retry_wait"
  if (state === "recovery_needed") return "recovery_needed"
  if (state === "waiting_child" && text("parent_mode") === "foreground") return "foreground-pending"
  if (state === "waiting_child" && text("parent_mode") === "background") return "background-pending"
  if (state !== "active") return "malformed-or-unknown"
  return [
    "owner_host",
    "owner_machine_id",
    "owner_boot_id",
    "owner_pid_namespace",
    "owner_pid",
    "owner_start_time",
  ].every((key) => raw[key] !== undefined && raw[key] !== "NULL")
    ? "active-known"
    : "active-unknown"
}
