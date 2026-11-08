import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261108114611_session_queue",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_queue_control\` (
          \`session_id\` text PRIMARY KEY,
          \`revision\` integer DEFAULT 0 NOT NULL,
          \`paused\` integer DEFAULT false NOT NULL,
          \`blocked\` integer DEFAULT false NOT NULL,
          CONSTRAINT \`fk_session_queue_control_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_queue_decision\` (
          \`id\` integer PRIMARY KEY AUTOINCREMENT,
          \`session_id\` text NOT NULL,
          \`entry_id\` text NOT NULL,
          \`revision\` integer NOT NULL,
          \`decision\` text NOT NULL,
          \`reason\` text NOT NULL,
          \`previous_state\` text NOT NULL,
          \`previous_owner\` text,
          \`created\` integer NOT NULL,
          CONSTRAINT \`fk_session_queue_decision_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_queue_entry\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`identity\` text NOT NULL,
          \`payload\` text NOT NULL,
          \`delivery\` text NOT NULL,
          \`state\` text NOT NULL,
          \`position\` integer NOT NULL,
          \`created\` integer NOT NULL,
          \`message_id\` text,
          \`owner\` text,
          \`intent\` text,
          CONSTRAINT \`fk_session_queue_entry_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`session_queue_entry_group_idx\` ON \`session_queue_entry\` (\`session_id\`,\`delivery\`,\`state\`,\`position\`);`,
      )
    })
  },
}

export default migration
