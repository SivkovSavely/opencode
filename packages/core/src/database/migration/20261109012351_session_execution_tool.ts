import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261109012351_session_execution_tool",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_execution_tool\` (
          \`session_id\` text NOT NULL,
          \`assistant_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`attempt_id\` text NOT NULL,
          \`fence\` integer NOT NULL,
          \`metadata\` text NOT NULL,
          \`raw_input\` text,
          CONSTRAINT \`session_execution_tool_pk\` PRIMARY KEY(\`session_id\`, \`assistant_id\`, \`call_id\`),
          CONSTRAINT \`fk_session_execution_tool_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
