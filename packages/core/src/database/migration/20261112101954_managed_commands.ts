import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261112101954_managed_commands",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`managed_command_generation\` (
          \`session_id\` text PRIMARY KEY,
          \`generation\` integer DEFAULT 0 NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`managed_command\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`root_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`owner\` text NOT NULL,
          \`lineage\` text NOT NULL,
          \`fence\` integer NOT NULL,
          \`generation\` integer NOT NULL,
          \`ancestry\` text NOT NULL,
          \`state\` text NOT NULL,
          \`evidence\` text
        );
      `)
      yield* tx.run(`CREATE INDEX \`managed_command_root_idx\` ON \`managed_command\` (\`root_id\`,\`state\`);`)
    })
  },
}

export default migration
