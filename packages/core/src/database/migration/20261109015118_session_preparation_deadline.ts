import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261109015118_session_preparation_deadline",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_execution\` ADD \`preparation_retry_at\` integer;`)
    })
  },
}

export default migration
