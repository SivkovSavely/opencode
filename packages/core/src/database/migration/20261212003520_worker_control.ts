import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261212003520_worker_control",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_queue_state\` ADD \`worker_held\` integer DEFAULT false NOT NULL;`)
    })
  },
} satisfies DatabaseMigration.Migration
