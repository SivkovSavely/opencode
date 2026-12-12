export * as HistoricalFenceGuards from "./historical-fence-guards.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "./migration.js"

export const install: DatabaseMigration.Imperative["up"] = (tx) =>
  Effect.gen(function* () {
    yield* tx.run(sql`INSERT INTO historical_fence_identity(singleton, database_id)
      SELECT 1, lower(hex(randomblob(16))) WHERE NOT EXISTS (SELECT 1 FROM historical_fence_identity)`)
    for (const table of ["historical_fence_identity", "historical_fence_evidence"])
      for (const event of ["UPDATE", "DELETE"])
        yield* tx.run(
          sql.raw(`CREATE TRIGGER IF NOT EXISTS ${table}_${event.toLowerCase()}
          BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'historical evidence is immutable'); END`),
        )
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS historical_fence_identity_insert BEFORE INSERT ON historical_fence_identity
      WHEN EXISTS (SELECT 1 FROM historical_fence_identity) BEGIN SELECT RAISE(ABORT, 'historical identity is immutable'); END`)
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS historical_fence_evidence_insert BEFORE INSERT ON historical_fence_evidence
      WHEN EXISTS (SELECT 1 FROM historical_fence_evidence WHERE root_session_id = NEW.root_session_id OR (signer = NEW.signer AND nonce = NEW.nonce))
      BEGIN SELECT RAISE(ABORT, 'historical evidence is immutable'); END`)
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS historical_fence_coverage BEFORE INSERT ON historical_fence_evidence BEGIN
      INSERT INTO session_retirement_coverage(root_id, eligible, reason) VALUES (NEW.root_session_id, 0, 'historical attested-partial evidence')
      ON CONFLICT(root_id) DO UPDATE SET eligible = 0, reason = 'historical attested-partial evidence'; END`)
    for (const table of ["session_retirement", "session_retirement_member"])
      for (const event of ["UPDATE", "DELETE"])
        yield* tx.run(
          sql.raw(`CREATE TRIGGER IF NOT EXISTS historical_fence_${table}_${event.toLowerCase()}
          BEFORE ${event} ON ${table} WHEN EXISTS (SELECT 1 FROM historical_fence_evidence WHERE root_session_id = OLD.root_id)
          BEGIN SELECT RAISE(ABORT, 'historical admission fence is permanent'); END`),
        )
    for (const event of ["INSERT", "UPDATE"])
      yield* tx.run(
        sql.raw(`CREATE TRIGGER IF NOT EXISTS historical_fence_coverage_${event.toLowerCase()}
        BEFORE ${event} ON session_retirement_coverage WHEN NEW.eligible != 0
        AND EXISTS (SELECT 1 FROM historical_fence_evidence WHERE root_session_id = NEW.root_id)
        BEGIN SELECT RAISE(ABORT, 'historical cleanup remains unknown'); END`),
      )
  })
