import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261109033334_recovery_decision_provenance",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_execution_import\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text,
          \`source\` text NOT NULL,
          \`source_table\` text NOT NULL,
          \`classification\` text NOT NULL,
          \`reason\` text NOT NULL,
          \`raw_sql\` text NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_recovery_decision\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`previous_fence\` integer NOT NULL,
          \`fence\` integer NOT NULL,
          \`previous_state\` text NOT NULL,
          \`previous_process\` text,
          \`reason\` text NOT NULL,
          \`acknowledged_warning\` text NOT NULL,
          \`time_created\` integer NOT NULL
        );
      `)
    })
  },
}

export default migration
