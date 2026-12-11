import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261211154827_deleted_child_report",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_deleted_child_report\` (
          \`id\` text PRIMARY KEY,
          \`parent_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`workspace_id\` text,
          \`project_id\` text NOT NULL,
          \`source\` text NOT NULL,
          \`payload\` text NOT NULL,
          CONSTRAINT \`fk_session_deleted_child_report_parent_id_session_v2_id_fk\` FOREIGN KEY (\`parent_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`session_deleted_child_report_parent_idx\` ON \`session_deleted_child_report\` (\`parent_id\`);`,
      )
    })
  },
}

export default migration
