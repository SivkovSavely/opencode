import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261109010258_session_execution",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_execution_lineage\` (
          \`key\` integer PRIMARY KEY,
          \`id\` text NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_execution\` (
          \`session_id\` text PRIMARY KEY,
          \`id\` text NOT NULL,
          \`lineage\` text NOT NULL,
          \`owner\` text NOT NULL,
          \`process\` text,
          \`fence\` integer NOT NULL,
          \`desired_active\` integer NOT NULL,
          \`state\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`workspace_id\` text,
          \`crash_attempts\` integer DEFAULT 0 NOT NULL,
          \`preparation_attempts\` integer DEFAULT 0 NOT NULL,
          \`retry_at\` integer,
          \`prepared\` integer DEFAULT false NOT NULL,
          \`reason\` text,
          CONSTRAINT \`fk_session_execution_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`session_execution_recovery_idx\` ON \`session_execution\` (\`desired_active\`,\`state\`);`,
      )
    })
  },
}

export default migration
