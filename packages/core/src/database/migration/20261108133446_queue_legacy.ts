import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261108133446_queue_legacy",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_queue_legacy_import\` (
          \`session_id\` text PRIMARY KEY,
          \`status\` text NOT NULL,
          \`digest\` text NOT NULL,
          \`hidden\` text NOT NULL,
          \`diagnostics\` text NOT NULL,
          CONSTRAINT \`fk_session_queue_legacy_import_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
