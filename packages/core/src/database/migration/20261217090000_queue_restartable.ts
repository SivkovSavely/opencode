import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261217090000_queue_restartable",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE session_queue_state ADD restartable integer DEFAULT false NOT NULL;`)
    })
  },
} satisfies DatabaseMigration.Migration
