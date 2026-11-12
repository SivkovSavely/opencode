import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { migrations } from "@opencode/core/database/migration.gen"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { Database } from "bun:sqlite"
import path from "node:path"

// IDs retained by native V2 before 0fbe489e35 removed their implementations.
export const previousV2Migrations = [
  "20260702134641_add_session_context_entry",
  "20260703090000_reset_v2_event_rename_sweep",
  "20260703181610_event_created_column",
  "20260703190000_reset_v2_shell_event_payloads",
  "20260703200000_reset_v2_session_events",
  "20260705180000_rename_instructions",
  "20260706223930_add-session-fork",
  "20260707010146_durable_session_inbox",
  "20260707120000_migrate_prelaunch_v2_state",
  "20260709013000_generic_session_input",
  "20260709025533_drop-todo",
  "20260709163752_time_suspended",
  "20260709190621_session_pending_table",
  "20260710025429_instruction_sync",
  "20260716020354_kv",
  "20260722011141_delete_tool_progress_events",
  "20260722170000_canonical_tool_results",
  "20260729022634_session_fork_boundary",
  "20260730195856_optional_session_title",
]

// Run the native migration prefix, not a second implementation of its schema.
export function databaseHistory(filename: string, through: string) {
  return Effect.gen(function* () {
    const index = migrations.findIndex((migration) => migration.id === through)
    if (index < 0) return yield* Effect.die(new Error(`Unknown fixture migration ${through}`))
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    // Disposable schema construction needs no crash durability; runtime upgrades keep native tuning.
    yield* db.run("PRAGMA synchronous = OFF")
    yield* DatabaseMigration.applyOnly(db, migrations.slice(0, index + 1))
  }).pipe(
    Effect.provide(SqliteClient.layer({ filename, disableWAL: true })),
    Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) })),
    Effect.scoped,
  )
}

export function previousDatabaseHistory(filename: string) {
  return Effect.gen(function* () {
    yield* databaseHistory(filename, "20260622202450_simplify_session_input")
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    native.exec(`
      PRAGMA synchronous = OFF;
      ALTER TABLE session ADD time_suspended INTEGER;
      ALTER TABLE session ADD fork_session_id TEXT;
      ALTER TABLE session ADD fork_boundary TEXT;
      ALTER TABLE event ADD created INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE session_pending (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id) ON DELETE CASCADE);
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE instruction_blob (hash TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE instruction_entry (session_id TEXT REFERENCES session(id) ON DELETE CASCADE, key TEXT, value TEXT);
      CREATE TABLE instruction_state (session_id TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE);
      INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('proj_native', '/synthetic', 1, 1, '[]');
      INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
        VALUES ('ses_native', 'proj_native', 'native', '/synthetic', 'Synthetic', '2', 1, 1);
    `)
    previousV2Migrations.forEach((id) => native.query("INSERT INTO migration VALUES (?, 1)").run(id))
  }).pipe(Effect.scoped)
}
