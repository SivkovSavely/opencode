import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261112174537_session_prune",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_prune\` (
          \`session_id\` text PRIMARY KEY,
          \`root_id\` text NOT NULL,
          \`binding\` text NOT NULL,
          \`receipt\` text NOT NULL,
          \`evidence_hash\` text NOT NULL,
          \`time_created\` integer NOT NULL
        );
      `)
    })
  },
}

export default migration
