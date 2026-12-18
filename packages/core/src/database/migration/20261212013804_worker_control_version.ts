import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261212013804_worker_control_version",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_queue_state\` ADD \`worker_version\` integer DEFAULT 0 NOT NULL;`)
      yield* tx.run(`ALTER TABLE \`session_queue_state\` ADD \`worker_action\` text;`)
      yield* tx.run(`ALTER TABLE \`session_queue\` ADD \`worker_execution_id\` text;`)
    })
  },
} satisfies DatabaseMigration.Migration
