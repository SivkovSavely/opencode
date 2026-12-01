export * as DatabaseMigration from "./migration"

import { sql } from "drizzle-orm"
import { Effect, Semaphore } from "effect"
import type { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { migrations } from "./migration.gen"
import schema from "./schema.gen"
import retirementGuards from "./migration/20261028141816_runtime_retirement_guards"
import managedEligibility from "./migration/20261028171900_managed_command_eligibility"
import managedAncestry from "./migration/20261028174200_managed_command_ancestry"
import managedExecution from "./migration/20261031090000_managed_execution_accounting"
import historicalFence from "./migration/20261101090000_historical_admission_fence"
import managedCapabilities from "./migration/20261101091000_managed_capabilities"
import handoffRetention from "./migration/20261115200739_session_handoff_retention"
import handoffReceiptRetention from "./migration/20261115203647_session_handoff_receipt_retention"
import handoffRootGuards from "./migration/20261115210000_session_handoff_root_guards"
import handoffNotificationGuards from "./migration/20261115221828_session_handoff_notification_guards"
import handoffControl from "./migration/20261116001000_session_handoff_control"
import handoffRecoveryHistory from "./migration/20261116002000_session_handoff_recovery_history"
import handoffRecoveryQueueBlock from "./migration/20261116003000_session_handoff_recovery_queue_block"
import handoffRecoverySettlement from "./migration/20261201090000_session_handoff_recovery_settlement"
import { journal } from "./migration/20261119170251_session_orchestration"

type Database = EffectDrizzleSqlite.EffectSQLiteDatabase
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0]
const lock = Semaphore.makeUnsafe(1)

export type Migration = {
  id: string
  up: (tx: Transaction) => Effect.Effect<void, unknown>
}

export function apply(db: Database) {
  return lock.withPermit(
    Effect.gen(function* () {
      const tables = yield* db.all<{ name: string }>(
        sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
      )
      if (tables.some((table) => table.name === "session")) return yield* applyOnly(db, migrations)
      if (tables.length > 0) return yield* Effect.die("Database is not empty and has no session table")
      yield* db.transaction((tx) =>
        Effect.gen(function* () {
          yield* schema.up(tx)
          // Drizzle's schema snapshot does not describe triggers.
          yield* retirementGuards.up(tx)
          yield* managedEligibility.up(tx)
          yield* managedAncestry.up(tx)
          yield* managedExecution.up(tx)
          yield* historicalFence.up(tx)
          yield* managedCapabilities.up(tx)
          yield* handoffRetention.up(tx)
          yield* handoffReceiptRetention.up(tx)
          yield* handoffRootGuards.up(tx)
          yield* handoffNotificationGuards.up(tx)
          yield* handoffControl.up(tx)
          yield* handoffRecoveryHistory.up(tx)
          yield* handoffRecoveryQueueBlock.up(tx)
          yield* handoffRecoverySettlement.up(tx)
          yield* journal(tx)
          yield* tx.run(
            sql`CREATE TABLE ${sql.identifier("migration")} (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)`,
          )
          yield* Effect.forEach(migrations, (migration) =>
            tx.run(
              sql`INSERT INTO ${sql.identifier("migration")} (id, time_completed) VALUES (${migration.id}, ${Date.now()})`,
            ),
          )
        }),
      )
    }),
  )
}

export function applyOnly(db: Database, input: Migration[]) {
  return Effect.gen(function* () {
    yield* db.run(
      sql`CREATE TABLE IF NOT EXISTS ${sql.identifier("migration")} (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)`,
    )
    let completed = new Set(
      (yield* db.all<{ id: string }>(sql`SELECT id FROM ${sql.identifier("migration")}`)).map((row) => row.id),
    )
    if (completed.size === 0) {
      // Existing installs used Drizzle's migration journal. Seed the new
      // journal once so TypeScript migrations don't replay old SQL.
      if (
        yield* db.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${"__drizzle_migrations"}`)
      ) {
        const named = (yield* db.all<{ name: string }>(
          sql`SELECT name FROM pragma_table_info('__drizzle_migrations')`,
        )).some((column) => column.name === "name")

        if (named) {
          yield* db.run(sql`
            INSERT OR IGNORE INTO ${sql.identifier("migration")} (id, time_completed)
            SELECT name, ${Date.now()}
            FROM ${sql.identifier("__drizzle_migrations")}
            WHERE name IS NOT NULL
          `)
        }

        if (!named) {
          const entries = yield* db.all<{ created_at: number; prefix: string | null }>(sql`
            SELECT created_at, strftime('%Y%m%d%H%M%S', created_at / 1000, 'unixepoch') AS prefix
            FROM ${sql.identifier("__drizzle_migrations")}
            WHERE created_at IS NOT NULL
          `)

          for (const entry of entries) {
            const migration = input.find((item) => item.id.startsWith(`${entry.prefix}_`))
            if (!migration) {
              return yield* Effect.die(
                new Error(`Legacy migration timestamp ${entry.created_at} does not match any known migration`),
              )
            }
            yield* db.run(sql`
              INSERT OR IGNORE INTO ${sql.identifier("migration")} (id, time_completed)
              VALUES (${migration.id}, ${Date.now()})
            `)
          }
        }
        completed = new Set(
          (yield* db.all<{ id: string }>(sql`SELECT id FROM ${sql.identifier("migration")}`)).map((row) => row.id),
        )
      }
    }

    for (const migration of input) {
      if (completed.has(migration.id)) continue
      yield* db.transaction((tx) =>
        Effect.gen(function* () {
          yield* migration.up(tx)
          yield* tx.run(
            sql`INSERT INTO ${sql.identifier("migration")} (id, time_completed) VALUES (${migration.id}, ${Date.now()})`,
          )
        }),
      )
    }
  })
}
