import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261109040232_child_placement",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_child\` ADD \`child_directory\` text;`)
      yield* tx.run(`ALTER TABLE \`session_child\` ADD \`child_workspace_id\` text;`)
    })
  },
}

export default migration
