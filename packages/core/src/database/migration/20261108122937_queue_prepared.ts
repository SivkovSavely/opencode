import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261108122937_queue_prepared",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_queue_entry\` ADD \`prepared\` text;`)
      yield* tx.run(`ALTER TABLE \`session_queue_entry\` ADD \`attempt\` integer DEFAULT 0 NOT NULL;`)
      yield* tx.run(`ALTER TABLE \`session_queue_entry\` ADD \`effect\` text;`)
    })
  },
}

export default migration
