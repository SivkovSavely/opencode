export * as ManagedCommandGuards from "./managed-command-guards.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "./migration.js"

export const install: DatabaseMigration.Imperative["up"] = (tx) =>
  Effect.gen(function* () {
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_command_identity
    BEFORE UPDATE OF id, session_id, root_id, execution_id, owner, lineage, fence, generation, ancestry ON managed_command
    BEGIN SELECT RAISE(ABORT, 'Managed command identity is permanent'); END`)
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_command_evidence
    BEFORE DELETE ON managed_command
    BEGIN SELECT RAISE(ABORT, 'Managed command evidence is permanent'); END`)
    yield* tx.run(
      sql`INSERT OR IGNORE INTO managed_command_generation(session_id, generation) SELECT id, 0 FROM session_v2`,
    )
    for (const table of ["session_v2", "session_child"]) {
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const column = table === "session_v2" ? "id" : "child_id"
        const starts =
          event === "INSERT"
            ? `SELECT NEW.${column}`
            : event === "DELETE"
              ? `SELECT OLD.${column}`
              : `SELECT OLD.${column} UNION SELECT NEW.${column}`
        // BEFORE deletion preserves the old subtree; AFTER insertion sees the new edge.
        yield* tx.run(
          sql.raw(`CREATE TRIGGER IF NOT EXISTS managed_generation_${table}_${event.toLowerCase()}
        ${event === "INSERT" ? "AFTER" : "BEFORE"} ${event === "UPDATE" && table === "session_v2" ? "UPDATE OF parent_id, directory, workspace_id, project_id" : event} ON ${table} BEGIN
        INSERT INTO managed_command_generation(session_id, generation)
        WITH RECURSIVE descendants(id) AS (
          ${starts}
          UNION SELECT s.id FROM session_v2 s JOIN descendants d ON s.parent_id = d.id
          UNION SELECT c.child_id FROM session_child c JOIN descendants d ON c.parent_id = d.id
        ) SELECT id, 1 FROM descendants WHERE id IS NOT NULL
        ON CONFLICT(session_id) DO UPDATE SET generation = generation + 1;
        END`),
        )
      }
    }
  })
