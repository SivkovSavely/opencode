import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261113003352_managed_task_claim",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`managed_task_claim\` (
          \`session_id\` text PRIMARY KEY,
          \`id\` text NOT NULL UNIQUE,
          \`parent_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`execution_owner\` text NOT NULL,
          \`execution_lineage\` text NOT NULL,
          \`execution_fence\` integer NOT NULL,
          \`message_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`attempt_id\` text NOT NULL,
          \`prompt_id\` text NOT NULL UNIQUE,
          \`admitted\` integer DEFAULT false NOT NULL
        );
      `)
    })
  },
}

export default migration
