import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261114025056_event_import_receipt",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`event_import_receipt\` (
          \`aggregate_id\` text PRIMARY KEY,
          \`source_pin\` text NOT NULL,
          \`source_seq\` integer NOT NULL,
          \`native_seq\` integer NOT NULL,
          \`plan\` text NOT NULL
        );
      `)
    })
  },
}

export default migration
