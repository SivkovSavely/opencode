import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261114180048_schedule_delivery_lookup",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        `CREATE INDEX \`schedule_occurrence_queue_idx\` ON \`schedule_occurrence\` (\`queue_id\`,\`session_id\`);`,
      )
    })
  },
}

export default migration
