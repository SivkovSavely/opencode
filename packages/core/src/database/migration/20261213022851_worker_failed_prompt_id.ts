import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261213022851_worker_failed_prompt_id",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_queue_state\` ADD \`worker_failed_prompt_id\` text;`)
    })
  },
} satisfies DatabaseMigration.Migration
