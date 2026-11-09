import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261109023036_child_cancellation",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_child\` ADD \`cancelled\` integer DEFAULT false NOT NULL;`)
    })
  },
}

export default migration
