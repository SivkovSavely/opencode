import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261114144445_recurring_schedule_foundation",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`schedule_occurrence\` (
          \`id\` text PRIMARY KEY,
          \`schedule_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`scheduled_at\` integer NOT NULL,
          \`revision\` integer NOT NULL,
          \`status\` text NOT NULL,
          \`queue_id\` text,
          \`message_id\` text,
          \`text\` text,
          \`selection\` text,
          \`directory\` text NOT NULL,
          \`project_id\` text NOT NULL,
          \`workspace_id\` text,
          \`reason\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`ALTER TABLE \`schedule\` ADD \`revision\` integer DEFAULT 1 NOT NULL;`)
      yield* tx.run(`ALTER TABLE \`schedule\` ADD \`anchor\` integer;`)
      yield* tx.run(`ALTER TABLE \`schedule\` ADD \`session_state\` text DEFAULT 'always' NOT NULL;`)
      yield* tx.run(`ALTER TABLE \`schedule\` ADD \`missed\` text DEFAULT 'latest' NOT NULL;`)
      yield* tx.run(`ALTER TABLE \`schedule\` ADD \`defer_until_idle\` integer DEFAULT false NOT NULL;`)
      yield* tx.run(`ALTER TABLE \`schedule\` ADD \`delivery_limit\` integer;`)
      yield* tx.run(`ALTER TABLE \`schedule\` ADD \`delivered_count\` integer DEFAULT 0 NOT NULL;`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`schedule_occurrence_slot_idx\` ON \`schedule_occurrence\` (\`schedule_id\`,\`scheduled_at\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`schedule_occurrence_session_idx\` ON \`schedule_occurrence\` (\`session_id\`,\`scheduled_at\`);`,
      )
    })
  },
}

export default migration
