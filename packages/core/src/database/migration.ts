export * as DatabaseMigration from "./migration.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import { EffectDrizzleSqlite } from "./drizzle.js"
import { migrations } from "./migration.gen.js"
import legacyCredentials from "./migration/20260805200742_import_legacy_credentials.js"
import schema from "./schema.gen.js"
import { Global } from "@opencode/util/global"

type Database = EffectDrizzleSqlite.EffectSQLiteDatabase & { readonly $client?: SqlClient.SqlClient }
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0]

type Declarative = {
  id: string
  foreignKeys?: boolean
  statements: ReadonlyArray<string>
}

export type Imperative = {
  id: string
  foreignKeys?: boolean
  up: (tx: Transaction) => Effect.Effect<void, unknown, Global.Service>
}

export type Migration = Declarative | Imperative

// Pure SQL migrations run their statements in order; imperative ones own their
// Effect. Both share the same transaction and foreign-key handling below.
export function execute(migration: Migration, tx: Transaction) {
  if ("statements" in migration)
    return Effect.gen(function* () {
      for (const statement of migration.statements) yield* tx.run(statement)
    })
  return migration.up(tx)
}

export function inspectTables(db: Database) {
  return Effect.gen(function* () {
    // OpenCode owns the unprefixed table namespace. Embedders sharing this
    // database may own underscore-prefixed tables, which bootstrap ignores.
    const tables = yield* db.all<{ name: string }>(
      sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND substr(name, 1, 1) <> '_'`,
    )
    // The V1 fork shares early migration IDs with upstream, so check before trusting the journal.
    const fork = new Set([
      "session_goal",
      "session_goal_verifier",
      "session_handoff_action",
      "session_handoff_assistant",
      "session_handoff_attempt",
      "session_handoff_boundary",
      "session_handoff_compaction",
      "session_handoff_context",
      "session_handoff_control",
      "session_handoff_notification",
      "session_handoff_receipt",
      "session_handoff_recovery_child",
      "session_handoff_recovery_history",
      "session_handoff_recovery_hold",
      "session_handoff_recovery_queue_block",
      "session_handoff_recovery_settlement",
      "session_handoff_request",
      "session_handoff_root",
      "session_control_request",
      "session_watch",
      "session_watch_delivery",
      "session_watch_event",
      "session_watch_execution",
      "session_cooperative_pause",
      "runtime_execution",
      "runtime_retirement",
      "runtime_retirement_member",
      "session_queue",
      "session_queue_state",
      "session_queue_import",
      "transcript_search",
      "transcript_search_state",
      "managed_command",
      "managed_command_coverage",
      "managed_session_member",
      "historical_fence_identity",
      "historical_fence_evidence",
      "historical_fence_prune",
      "session_schedule",
      "session_schedule_occurrence",
    ])
    const match = tables.find((table) => fork.has(table.name))
    if (match) return yield* Effect.die(new Error(`Incompatible V1 fork table: ${match.name}`))
    return tables
  })
}

// Not serialized here: the Database layer holds a lock scoped to the database
// it is bootstrapping, since two instances over one file must not race.
export function apply(db: Database, options: { legacyCredentials: boolean; tune?: boolean } = { legacyCredentials: true }) {
  return Effect.gen(function* () {
    const tables = yield* inspectTables(db)
    // WAL persists on disk, so only enable it after ruling out known fork tables.
    if (options.tune) {
      yield* db.run("PRAGMA journal_mode = WAL")
      yield* db.run("PRAGMA synchronous = NORMAL")
      yield* db.run("PRAGMA busy_timeout = 5000")
      yield* db.run("PRAGMA cache_size = -64000")
      yield* db.run("PRAGMA foreign_keys = ON")
    }
    if (tables.some((table) => table.name === "session" || table.name === "session_v2"))
      return yield* applyOnly(db, migrations)
    if (tables.length > 0) return yield* Effect.die(new Error("Database is not empty and has no session table"))
    const started = Date.now()
    yield* Effect.logInfo("database schema bootstrap started", { migrations: migrations.length })
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* schema.up(tx)
        if (options.legacyCredentials) yield* execute(legacyCredentials, tx)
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
    yield* Effect.logInfo("database schema bootstrap completed", {
      migrations: migrations.length,
      durationMs: Date.now() - started,
    })
  })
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
      const started = Date.now()
      yield* Effect.logInfo("database migration started", { migration: migration.id })
      const nativeTransactions = db.$client !== undefined && EffectDrizzleSqlite.managesTransactionsNatively(db.$client)
      const apply = db.transaction((tx) =>
        Effect.gen(function* () {
          // Durable Object SQLite rejects the foreign_keys toggle and commits any implicit turn transaction when
          // opening storage.transaction(...), so defer_foreign_keys must be enabled inside the transaction itself.
          // Note that defer_foreign_keys does not suppress ON DELETE CASCADE or SET NULL, so foreignKeys: false must
          // not be used to DROP TABLE a parent referenced by cascading foreign keys.
          if (migration.foreignKeys === false && nativeTransactions) {
            yield* tx.run(sql`PRAGMA defer_foreign_keys = ON`)
          }
          yield* execute(migration, tx)
          yield* tx.run(
            sql`INSERT INTO ${sql.identifier("migration")} (id, time_completed) VALUES (${migration.id}, ${Date.now()})`,
          )
        }),
      )
      const run =
        migration.foreignKeys !== false || nativeTransactions
          ? apply
          : Effect.gen(function* () {
              yield* db.run(sql`PRAGMA foreign_keys = OFF`)
              yield* apply.pipe(
                Effect.ensuring(Effect.asVoid(db.run(sql`PRAGMA foreign_keys = ON`)).pipe(Effect.orDie)),
              )
            })
      yield* run.pipe(
        Effect.tapError((error) =>
          Effect.logError("database migration failed", {
            migration: migration.id,
            durationMs: Date.now() - started,
            error,
          }),
        ),
      )
      yield* Effect.logInfo("database migration completed", {
        migration: migration.id,
        durationMs: Date.now() - started,
      })
    }
  })
}
