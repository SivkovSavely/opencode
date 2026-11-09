import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261109040619_child_project_binding",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_child\` ADD \`parent_project_id\` text;`)
      yield* tx.run(`ALTER TABLE \`session_child\` ADD \`child_project_id\` text;`)
    })
  },
}

export default migration
