export * as PruneGuards from "./prune-guards.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "./migration.js"

export const install: DatabaseMigration.Imperative["up"] = (tx) =>
  Effect.gen(function* () {
    for (const event of ["UPDATE", "DELETE"])
      yield* tx.run(
        sql.raw(`CREATE TRIGGER IF NOT EXISTS session_prune_${event.toLowerCase()}
      BEFORE ${event} ON session_prune BEGIN SELECT RAISE(ABORT, 'prune evidence is immutable'); END`),
      )
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS session_prune_insert BEFORE INSERT ON session_prune
    WHEN EXISTS (SELECT 1 FROM session_prune WHERE session_id = NEW.session_id)
    BEGIN SELECT RAISE(ABORT, 'prune evidence is immutable'); END`)
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS session_prune_coverage BEFORE INSERT ON session_prune BEGIN
    INSERT INTO session_retirement_coverage(root_id, eligible, reason) VALUES (NEW.root_id, 0, 'observed-partial prune evidence')
    ON CONFLICT(root_id) DO UPDATE SET eligible = 0, reason = 'observed-partial prune evidence'; END`)
    for (const event of ["INSERT", "UPDATE"])
      yield* tx.run(
        sql.raw(`CREATE TRIGGER IF NOT EXISTS session_prune_coverage_${event.toLowerCase()}
      BEFORE ${event} ON session_retirement_coverage WHEN NEW.eligible != 0
      AND EXISTS (SELECT 1 FROM session_prune WHERE root_id = NEW.root_id)
      BEGIN SELECT RAISE(ABORT, 'pruned cleanup remains unknown'); END`),
      )
    for (const table of ["session_retirement", "session_retirement_member"])
      for (const event of ["UPDATE", "DELETE"])
        yield* tx.run(
          sql.raw(`CREATE TRIGGER IF NOT EXISTS prune_${table}_${event.toLowerCase()}
        BEFORE ${event} ON ${table} WHEN EXISTS (SELECT 1 FROM session_prune WHERE root_id = OLD.root_id)
        BEGIN SELECT RAISE(ABORT, 'prune admission fence is permanent'); END`),
        )
  })
