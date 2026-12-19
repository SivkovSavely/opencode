import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261219094020_session_goal",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE IF NOT EXISTS session_goal (
          session_id TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
          data TEXT NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE IF NOT EXISTS session_goal_verifier (
          session_id TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE
        );
      `)
    })
  },
} satisfies DatabaseMigration.Migration
