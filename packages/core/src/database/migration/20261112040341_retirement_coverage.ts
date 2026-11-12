import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261112040341_retirement_coverage",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_retirement_coverage\` (
          \`root_id\` text PRIMARY KEY,
          \`eligible\` integer NOT NULL,
          \`reason\` text
        );
      `)
    })
  },
}

export default migration
