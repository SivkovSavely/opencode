import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261108125551_queue_messages",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_queue_message\` (
          \`message_id\` text PRIMARY KEY,
          \`entry_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          CONSTRAINT \`fk_session_queue_message_entry_id_session_queue_entry_id_fk\` FOREIGN KEY (\`entry_id\`) REFERENCES \`session_queue_entry\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_queue_message_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
