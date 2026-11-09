import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261109030911_child_attempt_binding",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_child\` ADD \`parent_attempt_id\` text;`)
      yield* tx.run(`ALTER TABLE \`session_child\` ADD \`current\` integer DEFAULT true NOT NULL;`)
    })
  },
}

export default migration
