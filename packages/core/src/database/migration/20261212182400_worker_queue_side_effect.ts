import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261212182400_worker_queue_side_effect",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_queue\` ADD \`side_effect_started\` integer NOT NULL DEFAULT 0;`)
    })
  },
} satisfies DatabaseMigration.Migration
