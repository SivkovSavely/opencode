export * as RetirementGuards from "./retirement-guards.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "./migration.js"

/** Shared by fresh bootstrap and the incremental trigger migration. */
export const install: DatabaseMigration.Imperative["up"] = (tx) =>
  Effect.gen(function* () {
    for (const event of ["INSERT", "UPDATE OF id, parent_id"])
      yield* tx.run(
        sql.raw(`CREATE TRIGGER IF NOT EXISTS retirement_session_${event === "INSERT" ? "insert" : "update"}
        BEFORE ${event} ON session_v2
        WHEN EXISTS (SELECT 1 FROM session_retirement_member WHERE session_id IN (NEW.id, NEW.parent_id))
        BEGIN SELECT RAISE(ABORT, 'session root retired'); END`),
      )
    yield* tx.run(
      sql.raw(`CREATE TRIGGER IF NOT EXISTS retirement_claim BEFORE UPDATE OF time_suspended ON session_v2
      WHEN NEW.time_suspended IS NOT NULL AND EXISTS (SELECT 1 FROM session_retirement_member WHERE session_id = NEW.id)
      BEGIN SELECT RAISE(ABORT, 'session root retired'); END`),
    )
    for (const event of ["INSERT", "UPDATE OF child_id, parent_id"])
      yield* tx.run(
        sql.raw(`CREATE TRIGGER IF NOT EXISTS retirement_child_${event === "INSERT" ? "insert" : "update"}
        BEFORE ${event} ON session_child
        WHEN EXISTS (SELECT 1 FROM session_retirement_member WHERE session_id IN (NEW.child_id, NEW.parent_id))
        BEGIN SELECT RAISE(ABORT, 'session root retired'); END`),
      )
    for (const table of ["session_execution", "session_inbox", "session_queue_entry"])
      yield* tx.run(
        sql.raw(`CREATE TRIGGER IF NOT EXISTS retirement_${table}_insert BEFORE INSERT ON ${table}
        WHEN EXISTS (SELECT 1 FROM session_retirement_member WHERE session_id = NEW.session_id)
        BEGIN SELECT RAISE(ABORT, 'session root retired'); END`),
      )
    yield* tx.run(
      sql.raw(`CREATE TRIGGER IF NOT EXISTS retirement_execution_update BEFORE UPDATE ON session_execution
      WHEN NEW.desired_active = 1 AND EXISTS (SELECT 1 FROM session_retirement_member WHERE session_id = NEW.session_id)
      BEGIN SELECT RAISE(ABORT, 'session root retired'); END`),
    )
  })
