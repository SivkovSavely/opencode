import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261112235943_managed_task",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`managed_task\` (
          \`session_id\` text PRIMARY KEY,
          \`root_id\` text NOT NULL,
          \`parent_id\` text NOT NULL,
          \`project_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`workspace_id\` text,
          \`depth\` integer NOT NULL,
          \`agent\` text NOT NULL,
          \`policy\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`execution_owner\` text NOT NULL,
          \`execution_lineage\` text NOT NULL,
          \`execution_fence\` integer NOT NULL,
          \`message_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`attempt_id\` text NOT NULL,
          \`prompt_id\` text NOT NULL,
          \`projected\` integer DEFAULT false NOT NULL
        );
      `)
      yield* tx.run(`CREATE INDEX \`managed_task_parent_idx\` ON \`managed_task\` (\`parent_id\`);`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`managed_task_call_idx\` ON \`managed_task\` (\`parent_id\`,\`execution_id\`,\`message_id\`,\`call_id\`,\`attempt_id\`);`,
      )
      yield* tx.run(`CREATE UNIQUE INDEX \`managed_task_prompt_idx\` ON \`managed_task\` (\`prompt_id\`);`)
    })
  },
}

export default migration
