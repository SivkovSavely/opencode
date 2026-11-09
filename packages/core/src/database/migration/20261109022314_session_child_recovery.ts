import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261109022314_session_child_recovery",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_child\` (
          \`prompt_id\` text PRIMARY KEY,
          \`child_id\` text NOT NULL,
          \`parent_id\` text NOT NULL,
          \`parent_message_id\` text NOT NULL,
          \`parent_call_id\` text NOT NULL,
          \`parent_execution_id\` text,
          \`directory\` text NOT NULL,
          \`workspace_id\` text,
          \`agent\` text NOT NULL,
          \`model\` text NOT NULL,
          \`description\` text NOT NULL,
          \`source\` text NOT NULL,
          \`input\` text NOT NULL,
          \`prepared\` text,
          \`mode\` text NOT NULL,
          \`notification_id\` text NOT NULL,
          \`notification_state\` text DEFAULT 'pending' NOT NULL,
          \`notification_owner\` text,
          \`notification_process\` text,
          CONSTRAINT \`fk_session_child_child_id_session_v2_id_fk\` FOREIGN KEY (\`child_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_child_parent_id_session_v2_id_fk\` FOREIGN KEY (\`parent_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`CREATE INDEX \`session_child_parent_idx\` ON \`session_child\` (\`parent_id\`,\`mode\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_child_call_idx\` ON \`session_child\` (\`parent_message_id\`,\`parent_call_id\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_child_session_idx\` ON \`session_child\` (\`child_id\`);`)
    })
  },
}

export default migration
