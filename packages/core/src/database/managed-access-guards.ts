export * as ManagedAccessGuards from "./managed-access-guards.js"

import { Effect } from "effect"
import { sql } from "drizzle-orm"
import type { DatabaseMigration } from "./migration.js"

export const install: DatabaseMigration.Imperative["up"] = (tx) =>
  Effect.gen(function* () {
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_read_only_update BEFORE UPDATE ON managed_read_only
    BEGIN SELECT RAISE(ABORT, 'Managed readonly fact is immutable'); END`)
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_read_only_delete BEFORE DELETE ON managed_read_only
    BEGIN SELECT RAISE(ABORT, 'Managed readonly fact is immutable'); END`)
  })
