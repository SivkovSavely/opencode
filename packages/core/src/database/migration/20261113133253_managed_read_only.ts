import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261113133253_managed_read_only",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`managed_read_only\` (
          \`session_id\` text PRIMARY KEY
        );
      `)
    })
  },
}

export default migration
