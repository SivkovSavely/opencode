export * as RetirementCoverageGuards from "./retirement-coverage-guards.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "./migration.js"

export const install: DatabaseMigration.Imperative["up"] = (tx) =>
  Effect.gen(function* () {
    for (const [table, column] of [
      ["session_message", "session_id"],
      ["session_inbox", "session_id"],
      ["session_queue_entry", "session_id"],
      ["session_execution", "session_id"],
      ["session_child", "parent_id"],
    ])
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const row = event === "DELETE" ? "OLD" : "NEW"
        yield* tx.run(
          sql.raw(`CREATE TRIGGER IF NOT EXISTS retirement_coverage_${table}_${event.toLowerCase()}
          BEFORE ${event} ON ${table} BEGIN
          UPDATE session_retirement_coverage SET eligible = 0, reason = coalesce(reason, '${table} mutation')
          WHERE root_id IN (WITH RECURSIVE ancestors(id) AS (
            SELECT ${row}.${column}
            UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id WHERE s.parent_id IS NOT NULL
            UNION SELECT c.parent_id FROM session_child c JOIN ancestors a ON c.child_id = a.id
          ) SELECT id FROM ancestors); END`),
        )
      }
    for (const event of ["INSERT", "UPDATE OF parent_id", "DELETE"]) {
      const row = event === "DELETE" ? "OLD" : "NEW"
      yield* tx.run(
        sql.raw(`CREATE TRIGGER IF NOT EXISTS retirement_coverage_session_${event.split(" ")[0].toLowerCase()}
        BEFORE ${event} ON session_v2 BEGIN
        UPDATE session_retirement_coverage SET eligible = 0, reason = coalesce(reason, 'session ancestry mutation')
        WHERE root_id IN (WITH RECURSIVE ancestors(id) AS (
          SELECT ${row}.id UNION SELECT ${row}.parent_id
          UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id WHERE s.parent_id IS NOT NULL
          UNION SELECT c.parent_id FROM session_child c JOIN ancestors a ON c.child_id = a.id
        ) SELECT id FROM ancestors);
        ${event === "DELETE" ? "INSERT OR IGNORE INTO session_retirement_coverage(root_id, eligible, reason) SELECT OLD.id, 0, 'deleted history' WHERE OLD.parent_id IS NULL;" : ""}
        END`),
      )
    }
  })
