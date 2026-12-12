import { describe, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { chmodSync, copyFileSync, mkdirSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { layer, Service } from "@opencode/core/database/database"
import { DatabaseCompatibility } from "@opencode/core/database/compatibility"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { migrations } from "@opencode/core/database/migration.gen"
import { sqliteLayer } from "@opencode/core/database/sqlite.bun"
import { SqlClient } from "effect/sql"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { encodedEventPayloads } from "./fixture/encoded-events"
import {
  databaseHistory,
  historicalMigrationIDs,
  previousDatabaseHistory,
  previousV2Migrations,
} from "./fixture/database-history"
import { failedCleanupProbe, identifierProbe, resultNamesProbe, snapshotProbe } from "./fixture/database-probe"
import { it } from "./lib/effect"

const sharedTip = "20261030054400_job"
const automation = "20261116043204_automation"
const foundation = "20261114144445_recurring_schedule_foundation"
const delivery = "20261114180048_schedule_delivery_lookup"
const space = "20261123115523_space"
const parentIndex = "20261203211648_session_parent_time_updated"
const childReport = "20261211154827_deleted_child_report"

for (const [state, tip, through, backfill] of [
  ["2.4.3", sharedTip, space],
  ["2.4.4", sharedTip, "20261202051500_blob_hash_cleanup"],
  ["2.4.5", sharedTip, parentIndex],
  ["2.4.5 interrupted artifact backfill", sharedTip, parentIndex, "20261125001949_artifact"],
  ["2.4.6/2.5.0", sharedTip, "20261206082423_codemode_repl_metadata"],
  ["2.5.1", sharedTip],
  ["queue", "20261108133446_queue_legacy"],
  ["retirement", "20261112040400_retirement_coverage_guards"],
  ["managed", "20261112120000_managed_command_guards"],
  ["historical", "20261112174600_prune_guards"],
  ["task", "20261113003400_managed_task_claim_guards"],
  ["access", "20261113133300_managed_read_only_guards"],
  ["foundation", foundation],
] as const)
  it.live(`upgrades native automation from ${state} lineage`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const filename = path.join(directory.path, "native.sqlite")
      yield* nativeAutomationHistory(filename, tip, through)
      if (backfill) yield* databaseHistory(filename, backfill)
      const before = yield* Effect.promise(() => Bun.file(filename).bytes())
      yield* DatabaseCompatibility.preflight(
        filename,
        sqliteLayer({ filename, readonly: true, create: false, disableWAL: true }),
      )
      expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
      const read = Effect.gen(function* () {
        const database = yield* Service
        expect(yield* database.db.all("SELECT id FROM migration ORDER BY id")).toEqual(
          migrations.map(({ id }) => ({ id })),
        )
        expect(yield* database.db.all(`SELECT id, run_count, last_run_at, last_output FROM automation`)).toEqual([
          { id: "aut_native", run_count: 7, last_run_at: 20, last_output: "native run output" },
        ])
        expect(yield* database.db.all("SELECT id FROM schedule")).toEqual([])
        expect(yield* database.db.all("SELECT id FROM schedule_occurrence")).toEqual([])
        expect(
          yield* database.db.all(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'retirement_coverage_session_insert'",
          ),
        ).toEqual([{ name: "retirement_coverage_session_insert" }])
        expect(
          yield* database.db.all(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'managed_command_identity'",
          ),
        ).toEqual([{ name: "managed_command_identity" }])
        expect(
          yield* database.db.all(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('historical_fence_identity_insert', 'session_prune_insert') ORDER BY name",
          ),
        ).toEqual([{ name: "historical_fence_identity_insert" }, { name: "session_prune_insert" }])
        expect(
          yield* database.db.all(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('managed_task_reserve', 'managed_task_claimed') ORDER BY name",
          ),
        ).toEqual([{ name: "managed_task_claimed" }, { name: "managed_task_reserve" }])
        expect(
          yield* database.db.all(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('managed_read_only_delete', 'managed_read_only_update') ORDER BY name",
          ),
        ).toEqual([{ name: "managed_read_only_delete" }, { name: "managed_read_only_update" }])
        expect(
          yield* database.db.all(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_import_receipt'",
          ),
        ).toEqual([{ name: "event_import_receipt" }])
      }).pipe(
        Effect.provide(layer({ path: filename })),
        Effect.provideService(Global.Service, Global.make({ data: directory.path })),
        Effect.scoped,
      )
      yield* read
      yield* read
    }),
  )

function nativeAutomationHistory(filename: string, forkTip = sharedTip, through = "20261209143635_add_env_secret") {
  return Effect.gen(function* () {
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    yield* db.run("PRAGMA synchronous = OFF")
    yield* DatabaseMigration.applyOnly(
      db,
      migrations.filter(({ id }) => id <= forkTip),
    )
    yield* DatabaseMigration.applyOnly(
      db,
      // The November artifact pair first shipped in 2.4.6, after the December parent index.
      migrations.filter(
        ({ id }) =>
          id >= automation && id <= through && (through > parentIndex || id <= space || id >= "20261130201611_blob_catalog"),
      ),
    )
    // The target shipped without the schedule table after applying automation. An interrupted
    // upgrade has it again only once F035's foundation was committed.
    if (forkTip < foundation) yield* db.run("DROP TABLE IF EXISTS schedule")
    yield* db.run(`
      INSERT INTO automation(id, project_id, directory, name, "trigger", tz, action, run_count, last_run_at, last_output, time_created, time_updated)
      VALUES ('aut_native', 'prj_native', '/synthetic', 'Native', '{"type":"manual"}', 'UTC', '{}', 7, 20, 'native run output', 1, 21)
    `)
  }).pipe(
    Effect.provide(SqliteClient.layer({ filename, disableWAL: true })),
    Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) })),
    Effect.scoped,
  )
}

it.live("backfills stock migrations before the fork's child report without rewriting schedules or journal times", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "fork.sqlite")
    const global = Global.make({ data: directory.path })
    const prior = [...historicalMigrationIDs, childReport]
    yield* Effect.gen(function* () {
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* DatabaseMigration.applyOnly(db, migrations.filter(({ id }) => prior.includes(id)))
      yield* db.run("UPDATE migration SET time_completed = 17")
      yield* db.run(`
        INSERT INTO schedule (id, action, "when", tz, missed, delivery_limit, time_created, time_updated)
        VALUES ('sch_fork', '{}', '{"type":"manual"}', 'UTC', 'all', 3, 1, 21)
      `)
      yield* db.run(`
        INSERT INTO schedule_occurrence
          (id, schedule_id, session_id, scheduled_at, revision, status, directory, project_id, time_created, time_updated)
        VALUES ('occ_fork', 'sch_fork', 'ses_fork', 10, 2, 'uncertain', '/synthetic', 'prj_fork', 1, 2)
      `)
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, disableWAL: true })),
      Effect.provideService(Global.Service, global),
      Effect.scoped,
    )
    const read = Effect.gen(function* () {
      const database = yield* Service
      const db = database.db
      expect(yield* db.all("SELECT id FROM migration WHERE time_completed = 17 ORDER BY id")).toEqual(
        prior.map((id) => ({ id })),
      )
      expect(yield* db.all("SELECT id, missed, delivery_limit FROM schedule")).toEqual([
        { id: "sch_fork", missed: "all", delivery_limit: 3 },
      ])
      expect(yield* db.all("SELECT id, status FROM schedule_occurrence")).toEqual([{ id: "occ_fork", status: "uncertain" }])
      expect(yield* db.all("SELECT id FROM automation")).toEqual([])
      expect(yield* db.all("SELECT id FROM env_secret")).toEqual([])
      return yield* db.all<{ id: string; time_completed: number }>("SELECT * FROM migration ORDER BY id")
    }).pipe(Effect.provide(layer({ path: filename })), Effect.provideService(Global.Service, global), Effect.scoped)
    const first = yield* read
    expect(first.map((row) => row.id)).toEqual(migrations.map((migration) => migration.id))
    expect(yield* read).toEqual(first)
  }),
)

it.live("refuses stock automation loss of journaled fork schedules on first open", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const source = path.join(directory.path, "source.sqlite")
    const filename = path.join(directory.path, "first-open.sqlite")
    yield* nativeAutomationHistory(source, delivery)
    using fixture = new Database(source)
    fixture.exec(`
      INSERT INTO schedule (id, name, action, "when", tz, time_created, time_updated)
      VALUES ('sch_native', 'Native', '{"prompt":"hello"}', '{"type":"manual"}', 'UTC', 1, 21);
      INSERT INTO schedule_occurrence
        (id, schedule_id, session_id, scheduled_at, revision, status, directory, project_id, time_created, time_updated)
      VALUES ('occ_retained', 'sch_native', 'ses_native', 10, 2, 'delivered', '/synthetic', 'prj_native', 1, 2);
      DROP TABLE schedule;
    `)
    copyFileSync(source, filename)
    const snapshot = () =>
      Promise.all(
        readdirSync(directory.path).sort().map(async (name) => ({
          name,
          mode: statSync(path.join(directory.path, name)).mode,
          bytes: Buffer.from(await Bun.file(path.join(directory.path, name)).bytes()),
        })),
      )
    const before = yield* Effect.promise(snapshot)
    const exit = yield* Layer.build(layer({ path: filename })).pipe(
      Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      Effect.scoped,
      Effect.exit,
    )
    const reason = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "opened"
    expect(reason).toContain("stock automation migration may have converted and dropped fork schedules")
    expect(reason).toContain("preserve a backup including any WAL and SHM files")
    expect(reason).toContain("Restore a backup from before the stock automation migration")
    expect(reason).toContain("Do not create an empty schedule table")
    expect(yield* Effect.promise(snapshot)).toEqual(before)
    expect(fixture.query("SELECT id, schedule_id FROM schedule_occurrence").all()).toEqual([
      { id: "occ_retained", schedule_id: "sch_native" },
    ])
    expect(fixture.query("SELECT id FROM automation").all()).toEqual([{ id: "aut_native" }])
  }),
)

it.live("rolls back the target-native schedule rebuild when its journal write fails", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "native.sqlite")
    yield* nativeAutomationHistory(filename, "20261114025056_event_import_receipt")
    yield* Effect.gen(function* () {
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* db.run(`
        CREATE TRIGGER _reject_foundation BEFORE INSERT ON migration WHEN NEW.id = '${foundation}'
        BEGIN SELECT RAISE(ABORT, 'fixture journal write failure'); END
      `)
      const exit = yield* DatabaseMigration.apply(db).pipe(Effect.exit)
      expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "opened").toContain("fixture journal write failure")
      expect(yield* db.all("SELECT name FROM sqlite_master WHERE name LIKE 'schedule%'")).toEqual([])
      expect(yield* db.all(`SELECT id FROM migration WHERE id IN ('${foundation}', '${delivery}')`)).toEqual([])
      expect(yield* db.all("SELECT id, run_count FROM automation")).toEqual([{ id: "aut_native", run_count: 7 }])
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, disableWAL: true })),
      Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      Effect.scoped,
    )
  }),
)

for (const [label, change, reason] of [
  ["unknown ID", "INSERT INTO migration VALUES ('future_f035', 1)", "future_f035"],
  ["artifact provider without base", "DELETE FROM migration WHERE id = '20261125001949_artifact'", "20261125001949_artifact"],
  ["REPL without providers", "DELETE FROM migration WHERE id = '20261125002931_artifact-provider'", "artifact-provider"],
  ["blob cleanup without hash", "DELETE FROM migration WHERE id = '20261202041631_blob_hash'", "blob_hash"],
  ["child report without fork", `INSERT INTO migration VALUES ('${childReport}', 1)`, "missing required earlier migration"],
  ["missing REPL store", "DROP TABLE codemode_repl_blob", "Missing codemode_repl_blob"],
  ["missing hash column", "ALTER TABLE blob_v2 RENAME COLUMN hash TO old_hash", "blob_v2.hash"],
  ["missing wake flag", "ALTER TABLE session_inbox DROP COLUMN wake_on_restart", "session_inbox.wake_on_restart"],
  ["obsolete REPL shape", "ALTER TABLE codemode_repl_session ADD mode_key TEXT", "codemode_repl_session.mode_key"],
  ["missing provider fields", "ALTER TABLE artifact DROP COLUMN receipt", "artifact.receipt"],
  ["missing secret store", "DROP TABLE env_secret", "Missing env_secret"],
  [
    "secret store without project cascade",
    "DROP TABLE env_secret; CREATE TABLE env_secret (id TEXT PRIMARY KEY, project_id TEXT)",
    "Incompatible env_secret project foreign key",
  ],
  ["fork hole", `INSERT INTO migration VALUES ('${delivery}', 1)`, foundation],
  [
    "target hole",
    "DELETE FROM migration WHERE id = '20261116181958_automation_event_position'",
    "automation_event_position",
  ],
  ["missing common migration", "DELETE FROM migration WHERE id = '20261029165540_schedule_checks'", "schedule_checks"],
  [
    "malformed journal entry",
    "UPDATE migration SET time_completed = 'broken' WHERE id = '20261116043204_automation'",
    "journal",
  ],
  [
    "legacy journal claiming target lineage",
    "CREATE TABLE __drizzle_migrations AS SELECT id AS name FROM migration; DROP TABLE migration",
    "requires the current migration journal",
  ],
  ["missing automation", "DROP TABLE automation", "Missing automation"],
  ["malformed automation", "ALTER TABLE automation DROP COLUMN last_run_at", "Incompatible automation columns"],
  ["unexpected schedule", "CREATE TABLE schedule (id TEXT)", "Unexpected schedule"],
  [
    "non-TEXT event",
    "INSERT INTO event (id, aggregate_id, seq, type, data) VALUES ('evt_f035', 'ses_f035', 1, 'f035', X'7B7D')",
    "non-TEXT",
  ],
] as const)
  it.live(`refuses F035 upgrade with ${label} before writable open`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const filename = path.join(directory.path, "native.sqlite")
      yield* nativeAutomationHistory(
        filename,
        label === "fork hole" ? "20261114025056_event_import_receipt" : sharedTip,
      )
      const native = yield* Effect.acquireRelease(
        Effect.sync(() => new Database(filename)),
        (db) => Effect.sync(() => db.close()),
      )
      native.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; ${change}`)
      const files = [filename, `${filename}-wal`, `${filename}-shm`]
      if (process.platform !== "win32") files.forEach((file) => chmodSync(file, 0o640))
      // Establish SQLite's volatile WAL read mark before comparing the sidecars.
      using reader = new Database(filename, { readonly: true })
      reader.query("SELECT name FROM sqlite_master LIMIT 1").get()
      const snapshot = () =>
        Promise.all(
          files.map(async (file) => ({
            mode: statSync(file).mode,
            bytes: Buffer.from(await Bun.file(file).bytes()),
          })),
        )
      const before = yield* Effect.promise(snapshot)
      const exit = yield* Layer.build(layer({ path: filename })).pipe(
        Effect.provideService(Global.Service, Global.make({ data: directory.path })),
        Effect.scoped,
        Effect.exit,
      )
      expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "opened").toContain(reason)
      expect(yield* Effect.promise(snapshot)).toEqual(before)
    }),
  )

it.live("admits the complete retained native V2 journal before the split without changing the source", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "previous-v2.sqlite")
    yield* previousDatabaseHistory(filename)
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    native.exec(`
      INSERT INTO message VALUES ('msg_native', 'ses_native', 1, 1, '{}');
      INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
        VALUES ('msg_native', 'ses_native', 'user', 0, 1, 1, '{}');
    `)
    const before = yield* Effect.promise(() => Bun.file(filename).bytes())
    yield* DatabaseCompatibility.check.pipe(
      Effect.provide(sqliteLayer({ filename, readonly: true, create: false, disableWAL: true })),
      Effect.scoped,
    )
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
  }),
)

it.live("reopens current databases retaining the complete pre-split native V2 journal", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "upgraded-v2.sqlite")
    yield* Effect.gen(function* () {
      const database = yield* Service
      yield* database.db.run("CREATE TABLE _embedding (data TEXT)")
      yield* database.db.run("INSERT INTO _embedding VALUES ('retained')")
    }).pipe(
      Effect.provide(layer({ path: filename })),
      Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      Effect.scoped,
    )
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    previousV2Migrations.forEach((id) => native.query("INSERT INTO migration VALUES (?, 1)").run(id))
    yield* Effect.gen(function* () {
      const database = yield* Service
      expect(yield* database.db.all("SELECT data FROM _embedding")).toEqual([{ data: "retained" }])
      expect(yield* database.db.all("SELECT COUNT(*) AS count FROM migration")).toEqual([
        { count: migrations.length + previousV2Migrations.length },
      ])
    }).pipe(
      Effect.provide(layer({ path: filename })),
      Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      Effect.scoped,
    )
  }),
)

it.live("refuses previous V2-only lineage with V1 history without touching committed WAL", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "history.sqlite")
    yield* previousDatabaseHistory(filename)
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    native.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      INSERT INTO message VALUES ('msg_history', 'ses_native', 1, 1, '{"text":"retained history"}');
    `)
    const before = yield* Effect.promise(() =>
      Promise.all([Bun.file(filename).bytes(), Bun.file(`${filename}-wal`).bytes()]),
    )
    expect(before[1].byteLength).toBeGreaterThan(0)

    yield* Effect.forEach([1, 2], () =>
      Effect.gen(function* () {
        const exit = yield* Layer.build(layer({ path: filename })).pipe(
          Effect.provideService(Global.Service, Global.make({ data: directory.path })),
          Effect.scoped,
          Effect.exit,
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain("Previous V2 database contains V1-only session history")
          expect(Cause.pretty(exit.cause)).toContain(filename)
        }
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before[0])).toBe(true)
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(`${filename}-wal`).bytes())).equals(before[1])).toBe(
          true,
        )
        expect(native.query("SELECT data FROM message").get()).toEqual({ data: '{"text":"retained history"}' })
      }),
    )
  }),
)

it.live("refuses unrelated databases without enabling WAL or creating a migration journal", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "unrelated.sqlite")
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    native.exec("CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('keep')")
    const before = yield* Effect.promise(() => Bun.file(filename).bytes())
    const exit = yield* Layer.build(layer({ path: filename })).pipe(
      Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      Effect.scoped,
      Effect.exit,
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
    expect(native.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" })
    expect(native.query("SELECT name FROM sqlite_master WHERE name = 'migration'").get()).toBeNull()
  }),
)

it.live("refuses encoded durable event storage before writable open without touching committed WAL", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    yield* Effect.forEach(encodedEventPayloads(), (payload, index) =>
      Effect.gen(function* () {
        const filename = path.join(directory.path, `encoded-${index}.sqlite`)
        yield* Layer.build(layer({ path: filename })).pipe(
          Effect.provideService(Global.Service, Global.make({ data: directory.path })),
          Effect.scoped,
        )
        const native = yield* Effect.acquireRelease(
          Effect.sync(() => new Database(filename)),
          (db) => Effect.sync(() => db.close()),
        )
        native.exec(`
          PRAGMA wal_autocheckpoint = 0;
          INSERT INTO event_sequence (aggregate_id, seq) VALUES ('encoded', 1);
          INSERT INTO event (id, aggregate_id, seq, created, type, data)
          VALUES ('evt_text', 'encoded', 0, 1, 'test.encoded.1', '{"text":"legacy"}');
        `)
        native
          .query("INSERT INTO event (id, aggregate_id, seq, created, type, data) VALUES (?, ?, ?, ?, ?, ?)")
          .run("evt_encoded", "encoded", 1, 2, "test.encoded.1", payload.value)
        const before = yield* Effect.promise(() =>
          Promise.all([Bun.file(filename).bytes(), Bun.file(`${filename}-wal`).bytes()]),
        )
        expect(before[1].byteLength).toBeGreaterThan(0)
        yield* Effect.forEach([1, 2], () =>
          Effect.gen(function* () {
            const exit = yield* Layer.build(layer({ path: filename })).pipe(
              Effect.provideService(Global.Service, Global.make({ data: directory.path })),
              Effect.scoped,
              Effect.exit,
            )
            expect(Exit.isFailure(exit), payload.name).toBe(true)
            if (Exit.isFailure(exit)) {
              expect(Cause.pretty(exit.cause)).toContain("non-TEXT durable event payloads")
              expect(Cause.pretty(exit.cause)).toContain(filename)
            }
            expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before[0])).toBe(true)
            expect(
              Buffer.from(yield* Effect.promise(() => Bun.file(`${filename}-wal`).bytes())).equals(before[1]),
            ).toBe(true)
            expect(native.query("SELECT typeof(data) AS storage FROM event ORDER BY seq").all()).toEqual([
              { storage: "text" },
              { storage: "blob" },
            ])
          }),
        )
      }),
    )
  }),
)

it.live("admits legacy TEXT durable event storage without converting its bytes", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "text-events.sqlite")
    yield* databaseHistory(filename, "20260323234822_events")
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    native.exec(`
      INSERT INTO event_sequence VALUES ('synthetic', 0);
      INSERT INTO event VALUES ('evt_text', 'synthetic', 0, 'test.text.1', '{"text":"legacy"}');
    `)
    const before = yield* Effect.promise(() => Bun.file(filename).bytes())
    yield* DatabaseCompatibility.check.pipe(
      Effect.provide(sqliteLayer({ filename, readonly: true, create: false, disableWAL: true })),
      Effect.scoped,
    )
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
    expect(native.query("SELECT typeof(data) AS storage, data FROM event").get()).toEqual({
      storage: "text",
      data: '{"text":"legacy"}',
    })
  }),
)

it.live("rejects unknown legacy timestamps before seeding the migration journal", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "legacy.sqlite")
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    native.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY);
      CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at INTEGER);
      INSERT INTO __drizzle_migrations VALUES (1, '', 0);
    `)
    const before = yield* Effect.promise(() => Bun.file(filename).bytes())
    const exit = yield* Layer.build(layer({ path: filename })).pipe(
      Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      Effect.scoped,
      Effect.exit,
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("Legacy migration timestamp 0")
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
    expect(native.query("SELECT name FROM sqlite_master WHERE name = 'migration'").get()).toBeNull()
  }),
)

it.live("admits new, empty and current databases and preserves data on reopen", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    yield* Effect.forEach([":memory:", "new.sqlite", "empty.sqlite"], (name) =>
      Effect.gen(function* () {
        const filename = name === ":memory:" ? name : path.join(directory.path, name)
        if (name === "empty.sqlite") yield* Effect.promise(() => Bun.write(filename, ""))
        yield* Effect.gen(function* () {
          const database = yield* Service
          yield* database.db.run("CREATE TABLE _embedding (data TEXT)")
          yield* database.db.run("INSERT INTO _embedding VALUES ('preserved')")
        }).pipe(
          Effect.provide(layer({ path: filename })),
          Effect.provideService(Global.Service, Global.make({ data: directory.path })),
          Effect.scoped,
        )
        if (name === ":memory:") return
        yield* Effect.gen(function* () {
          const database = yield* Service
          expect(yield* database.db.all("SELECT data FROM _embedding")).toEqual([{ data: "preserved" }])
        }).pipe(
          Effect.provide(layer({ path: filename })),
          Effect.provideService(Global.Service, Global.make({ data: directory.path })),
          Effect.scoped,
        )
      }),
    )
  }),
)

it.live("refuses unknown migration IDs and missing completed V2 tables without changing the source", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    yield* Effect.forEach(["future_migration", "20260804233008_loose_psylocke"], (id) =>
      Effect.gen(function* () {
        const filename = path.join(directory.path, `${id}.sqlite`)
        yield* databaseHistory(filename, id === "future_migration" ? "20260127222353_familiar_lady_ursula" : id)
        const native = yield* Effect.acquireRelease(
          Effect.sync(() => new Database(filename)),
          (db) => Effect.sync(() => db.close()),
        )
        if (id === "future_migration") native.query("INSERT INTO migration VALUES (?, 1)").run(id)
        if (id !== "future_migration") native.exec("DROP TABLE session_v2")
        const before = yield* Effect.promise(() => Bun.file(filename).bytes())
        const exit = yield* Layer.build(layer({ path: filename })).pipe(
          Effect.provideService(Global.Service, Global.make({ data: directory.path })),
          Effect.scoped,
          Effect.exit,
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit))
          expect(Cause.pretty(exit.cause)).toContain(
            id === "future_migration" ? "Unknown database migration" : "Missing session_v2 table",
          )
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
      }),
    )
  }),
)

it.live("uses one snapshot for schema and journal inspection", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "snapshot.sqlite")
    yield* databaseHistory(filename, "20260213144116_wakeful_the_professor")
    yield* snapshotProbe(filename)
  }),
)

it.live("Node admission refuses incompatible history before writable open", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "node.sqlite")
    yield* previousDatabaseHistory(filename)
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    native.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      INSERT INTO message VALUES ('msg_node', 'ses_native', 1, 1, '{}');
    `)
    const before = yield* Effect.promise(() =>
      Promise.all([Bun.file(filename).bytes(), Bun.file(`${filename}-wal`).bytes()]),
    )
    const build = yield* Effect.promise(() =>
      Bun.build({
        entrypoints: [path.join(import.meta.dir, "fixture/database-open.ts")],
        target: "node",
        conditions: ["node"],
        outdir: directory.path,
      }),
    )
    expect(build.success).toBe(true)
    const child = Bun.spawn(["node", build.outputs[0]!.path, filename], { stdout: "pipe", stderr: "pipe" })
    yield* Effect.addFinalizer(() => Effect.sync(() => child.kill()))
    const [code, stderr] = yield* Effect.promise(() => Promise.all([child.exited, new Response(child.stderr).text()]))
    expect(stderr).toContain("Previous V2 database contains V1-only session history")
    expect(stderr).toContain(filename)
    expect(code).not.toBe(0)
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before[0])).toBe(true)
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(`${filename}-wal`).bytes())).equals(before[1])).toBe(true)
  }),
)

it.live("Bun provider refuses a wrong Session FK before writable open and on reopen", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "bun-fk.sqlite")
    yield* Layer.build(layer({ path: filename })).pipe(
      Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      Effect.scoped,
    )
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    native.exec(`
      PRAGMA wal_autocheckpoint = 0;
      DROP TABLE session_message;
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session_v2(id) ON DELETE SET NULL);
      CREATE TABLE _retained (value TEXT);
      INSERT INTO _retained VALUES ('synthetic sentinel');
    `)
    const before = yield* Effect.promise(() =>
      Promise.all([Bun.file(filename).bytes(), Bun.file(`${filename}-wal`).bytes()]),
    )
    expect(before[1].byteLength).toBeGreaterThan(0)
    yield* Effect.forEach([1, 2], () =>
      Effect.gen(function* () {
        const exit = yield* Layer.build(sqliteLayer({ filename })).pipe(Effect.scoped, Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(filename)
          expect(Cause.pretty(exit.cause)).toContain("session_message")
          expect(Cause.pretty(exit.cause)).toContain("SET NULL")
        }
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before[0])).toBe(true)
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(`${filename}-wal`).bytes())).equals(before[1])).toBe(
          true,
        )
      }),
    )
    expect(native.query("SELECT value FROM _retained").get()).toEqual({ value: "synthetic sentinel" })
  }),
)

const incompatibleStages = [
  {
    name: "non-TEXT durable event history",
    through: "20260323234822_events",
    change:
      "INSERT INTO event_sequence VALUES ('synthetic', 1); INSERT INTO event VALUES ('evt_encoded', 'synthetic', 1, 'test.encoded.1', CAST('synthetic encoding' AS BLOB))",
    reason: ["non-TEXT durable event payloads", "separately validated event-history migration"],
  },
  {
    name: "unknown native journal ID",
    through: "20260127222353_familiar_lady_ursula",
    change: "INSERT INTO migration VALUES ('future_migration', 1)",
    reason: ["Unknown database migration", "future_migration"],
  },
  {
    name: "unknown timestamp legacy journal",
    through: "20260225215848_workspace",
    change:
      "DROP TABLE migration; CREATE TABLE __drizzle_migrations (created_at INTEGER); INSERT INTO __drizzle_migrations VALUES (0)",
    reason: ["Legacy migration timestamp 0"],
  },
  {
    name: "missing completed event table",
    through: "20260323234822_events",
    change: "DROP TABLE event",
    reason: ["event", "20260323234822_events"],
  },
  {
    name: "workspace field discarded by pending name rebuild",
    through: "20260323234822_events",
    change: "ALTER TABLE workspace ADD private_value TEXT",
    reason: ["workspace", "private_value", "20260410174513_workspace-name"],
  },
  {
    name: "missing completed workspace field",
    through: "20260410174513_workspace-name",
    change: "ALTER TABLE workspace DROP COLUMN name",
    reason: ["workspace", "name", "20260410174513_workspace-name"],
  },
  {
    name: "wrong workspace column affinity",
    through: "20260225215848_workspace",
    change:
      "DROP TABLE workspace; CREATE TABLE workspace (id TEXT PRIMARY KEY, branch TEXT, project_id TEXT NOT NULL, config INTEGER NOT NULL)",
    reason: ["workspace", "config", "TEXT"],
  },
  {
    name: "missing Session FK",
    through: "20260427172553_slow_nightmare",
    change: "DROP TABLE session_message; CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT)",
    reason: ["session_message", "session_id", "session"],
  },
  {
    name: "wrong Session FK orientation",
    through: "20260427172553_slow_nightmare",
    change:
      "DROP TABLE session_message; CREATE TABLE session_message (id TEXT REFERENCES session(id) ON DELETE CASCADE, session_id TEXT)",
    reason: ["session_message", "session_id", "foreign key"],
  },
  {
    name: "wrong Session FK target after split",
    through: "20260804233008_loose_psylocke",
    change:
      "DROP TABLE session_message; CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id) ON DELETE CASCADE)",
    reason: ["session_message", "session_v2", "foreign key"],
  },
  {
    name: "unexpected workspace field before domain rebuild",
    through: "20260804233008_loose_psylocke",
    change: "ALTER TABLE workspace ADD private_value TEXT",
    reason: ["workspace", "private_value", "20260808023530_workspace_domain"],
  },
  {
    name: "missing completed workspace domain field",
    through: "20260808023530_workspace_domain",
    change: "ALTER TABLE workspace DROP COLUMN provider",
    reason: ["workspace", "provider", "20260808023530_workspace_domain"],
  },
  {
    name: "unexpected field before nullable binding rebuild",
    through: "20260819222447_session_viewed_state",
    change: "ALTER TABLE workspace ADD private_value TEXT",
    reason: ["workspace", "private_value", "20260823191254_nullable_workspace_binding"],
  },
  {
    name: "wrong nullable binding stage",
    through: "20260823191254_nullable_workspace_binding",
    change:
      "DROP TABLE workspace; CREATE TABLE workspace (id TEXT PRIMARY KEY, provider TEXT NOT NULL, binding TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL)",
    reason: ["workspace", "binding", "nullable"],
  },
  {
    name: "unknown project child with destructive action",
    through: "20260804233008_loose_psylocke",
    change: "CREATE TABLE _extension (project_id TEXT REFERENCES project(id) ON DELETE SET NULL ON UPDATE CASCADE)",
    reason: ["_extension", "project", "SET NULL", "CASCADE"],
  },
  {
    name: "wrong known project child orientation",
    through: "20260804233008_loose_psylocke",
    change: "DROP TABLE permission; CREATE TABLE permission (wrong_id TEXT REFERENCES project(id) ON DELETE CASCADE)",
    reason: ["permission", "wrong_id", "project"],
  },
  {
    name: "unsupported workspace child",
    through: "20260808023530_workspace_domain",
    change: "CREATE TABLE _extension (workspace_id TEXT REFERENCES workspace(id) ON DELETE CASCADE)",
    reason: ["_extension", "workspace", "CASCADE"],
  },
  {
    name: "missing known project child FK",
    through: "20260804233008_loose_psylocke",
    change: "DROP TABLE permission; CREATE TABLE permission (project_id TEXT, data TEXT)",
    reason: ["permission", "project_id", "CASCADE"],
  },
  {
    name: "known project child FK redirected elsewhere",
    through: "20260804233008_loose_psylocke",
    change:
      "DROP TABLE permission; CREATE TABLE permission (project_id TEXT REFERENCES unrelated(id) ON DELETE CASCADE)",
    reason: ["permission", "project_id", "unrelated"],
  },
  {
    name: "wrong Session FK update action",
    through: "20260427172553_slow_nightmare",
    change:
      "DROP TABLE session_message; CREATE TABLE session_message (session_id TEXT REFERENCES session(id) ON DELETE CASCADE ON UPDATE CASCADE)",
    reason: ["session_message", "NO ACTION", "CASCADE"],
  },
  {
    name: "migration journal hole",
    through: "20260804233008_loose_psylocke",
    change: "DELETE FROM migration WHERE id = '20260225215848_workspace'",
    reason: ["20260225215848_workspace", "migration"],
  },
  {
    name: "journal-less application database",
    through: "20260225215848_workspace",
    change: "DROP TABLE migration",
    reason: ["migration journal"],
  },
  {
    name: "missing current execution table",
    through: "20261109010258_session_execution",
    change: "DROP TABLE session_execution",
    reason: ["session_execution", "20261109010258_session_execution"],
  },
  {
    name: "missing completed root retirement membership",
    through: "20261112030338_session_retirement",
    change: "DROP TABLE session_retirement_member",
    reason: ["session_retirement_member", "20261112030338_session_retirement"],
  },
  {
    name: "root retirement schema ahead of journal",
    through: "20261109040619_child_project_binding",
    change: "CREATE TABLE session_retirement (root_id TEXT PRIMARY KEY, time_created INTEGER NOT NULL)",
    reason: ["session_retirement", "20261112030338_session_retirement"],
  },
  {
    name: "missing completed retirement coverage",
    through: "20261112040341_retirement_coverage",
    change: "DROP TABLE session_retirement_coverage",
    reason: ["session_retirement_coverage", "20261112040341_retirement_coverage"],
  },
  {
    name: "retirement coverage ahead of journal",
    through: "20261112030400_retirement_guards",
    change:
      "CREATE TABLE session_retirement_coverage (root_id TEXT PRIMARY KEY, eligible INTEGER NOT NULL, reason TEXT)",
    reason: ["session_retirement_coverage", "20261112040341_retirement_coverage"],
  },
  {
    name: "missing completed managed command evidence",
    through: "20261112101954_managed_commands",
    change: "DROP TABLE managed_command",
    reason: ["managed_command", "20261112101954_managed_commands"],
  },
  {
    name: "managed generation ahead of journal",
    through: "20261112040400_retirement_coverage_guards",
    change: "CREATE TABLE managed_command_generation (session_id TEXT PRIMARY KEY, generation INTEGER NOT NULL)",
    reason: ["managed_command_generation", "20261112101954_managed_commands"],
  },
  {
    name: "missing completed historical fence identity",
    through: "20261112162425_historical_fence",
    change: "DROP TABLE historical_fence_identity",
    reason: ["historical_fence_identity", "20261112162425_historical_fence"],
  },
  {
    name: "missing completed historical proof",
    through: "20261112162425_historical_fence",
    change: "DROP TABLE historical_fence_evidence",
    reason: ["historical_fence_evidence", "20261112162425_historical_fence"],
  },
  {
    name: "historical fence schema ahead of journal",
    through: "20261112120000_managed_command_guards",
    change: "CREATE TABLE historical_fence_identity (singleton INTEGER PRIMARY KEY, database_id TEXT NOT NULL)",
    reason: ["historical_fence_identity", "20261112162425_historical_fence"],
  },
  {
    name: "missing completed prune evidence",
    through: "20261112174537_session_prune",
    change: "DROP TABLE session_prune",
    reason: ["session_prune", "20261112174537_session_prune"],
  },
  {
    name: "prune evidence ahead of journal",
    through: "20261112162500_historical_fence_guards",
    change:
      "CREATE TABLE session_prune (session_id TEXT PRIMARY KEY, root_id TEXT NOT NULL, binding TEXT NOT NULL, receipt TEXT NOT NULL, evidence_hash TEXT NOT NULL, time_created INTEGER NOT NULL)",
    reason: ["session_prune", "20261112174537_session_prune"],
  },
  {
    name: "missing completed managed task",
    through: "20261112235943_managed_task",
    change: "DROP TABLE managed_task",
    reason: ["managed_task", "20261112235943_managed_task"],
  },
  {
    name: "managed task ahead of journal",
    through: "20261112174600_prune_guards",
    change: "CREATE TABLE managed_task (session_id TEXT PRIMARY KEY)",
    reason: ["managed_task", "20261112235943_managed_task"],
  },
  {
    name: "missing completed managed task claim",
    through: "20261113003352_managed_task_claim",
    change: "DROP TABLE managed_task_claim",
    reason: ["managed_task_claim", "20261113003352_managed_task_claim"],
  },
  {
    name: "managed task claim ahead of journal",
    through: "20261113000000_managed_task_guards",
    change: "CREATE TABLE managed_task_claim (session_id TEXT PRIMARY KEY)",
    reason: ["managed_task_claim", "20261113003352_managed_task_claim"],
  },
  {
    name: "missing completed managed read-only table",
    through: "20261113133253_managed_read_only",
    change: "DROP TABLE managed_read_only",
    reason: ["managed_read_only", "20261113133253_managed_read_only"],
  },
  {
    name: "managed read-only table ahead of journal",
    through: "20261113003400_managed_task_claim_guards",
    change: "CREATE TABLE managed_read_only (session_id TEXT PRIMARY KEY)",
    reason: ["managed_read_only", "20261113133253_managed_read_only"],
  },
  {
    name: "missing completed event import receipt",
    through: "20261114025056_event_import_receipt",
    change: "DROP TABLE event_import_receipt",
    reason: ["event_import_receipt", "20261114025056_event_import_receipt"],
  },
  {
    name: "event import receipt ahead of journal",
    through: "20261113133300_managed_read_only_guards",
    change: "CREATE TABLE event_import_receipt (aggregate_id TEXT PRIMARY KEY)",
    reason: ["event_import_receipt", "20261114025056_event_import_receipt"],
  },
  {
    name: "schema ahead of its migration journal",
    through: "20260213144116_wakeful_the_professor",
    change: "CREATE TABLE workspace (id TEXT PRIMARY KEY, branch TEXT, project_id TEXT NOT NULL, config TEXT NOT NULL)",
    reason: ["workspace", "20260225215848_workspace"],
  },
  {
    name: "retired native inbox still present after removal",
    through: "20261025154125_drop_session_pending",
    change: "CREATE TABLE session_pending (id TEXT PRIMARY KEY)",
    reason: ["session_pending", "20261025154125_drop_session_pending"],
  },
  {
    name: "composite Session FK",
    through: "20260427172553_slow_nightmare",
    change:
      "DROP TABLE session_message; CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, FOREIGN KEY (session_id, id) REFERENCES session(id, project_id) ON DELETE CASCADE)",
    reason: ["session_message", "foreign key"],
  },
  {
    name: "generated field discarded by pending workspace rebuild",
    through: "20260323234822_events",
    change: "ALTER TABLE workspace ADD computed TEXT GENERATED ALWAYS AS (id) VIRTUAL",
    reason: ["workspace", "computed", "20260410174513_workspace-name"],
  },
  {
    name: "empty named legacy journal entry",
    through: "20260225215848_workspace",
    change:
      "DROP TABLE migration; CREATE TABLE __drizzle_migrations (name TEXT); INSERT INTO __drizzle_migrations VALUES (NULL)",
    reason: ["__drizzle_migrations", "entry"],
  },
  {
    name: "unsupported empty legacy journal format",
    through: "20260225215848_workspace",
    change: "DROP TABLE migration; CREATE TABLE __drizzle_migrations (unrecognized TEXT)",
    reason: ["__drizzle_migrations", "format"],
  },
] as const

incompatibleStages.forEach((fixture) => {
  it.live(`refuses ${fixture.name} without repairing its schema or journal`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const filename = path.join(directory.path, "stage.sqlite")
      yield* databaseHistory(filename, fixture.through)
      const native = yield* Effect.acquireRelease(
        Effect.sync(() => new Database(filename)),
        (db) => Effect.sync(() => db.close()),
      )
      native.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; ${fixture.change}`)
      const before = yield* Effect.promise(() =>
        Promise.all([Bun.file(filename).bytes(), Bun.file(`${filename}-wal`).bytes()]),
      )
      expect(before[1].byteLength).toBeGreaterThan(0)
      const exit = yield* DatabaseCompatibility.check.pipe(
        Effect.provide(sqliteLayer({ filename, readonly: true, create: false, disableWAL: true })),
        Effect.scoped,
        Effect.exit,
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        fixture.reason.forEach((reason) => expect(Cause.pretty(exit.cause)).toContain(reason))
      }
      expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before[0])).toBe(true)
      expect(Buffer.from(yield* Effect.promise(() => Bun.file(`${filename}-wal`).bytes())).equals(before[1])).toBe(true)
    }),
  )
})

it.live("admits every native migration prefix without seeding or advancing its journal", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "prefixes.sqlite")
    yield* Effect.forEach(migrations, (migration) =>
      Effect.gen(function* () {
        yield* databaseHistory(filename, migration.id)
        const before = yield* Effect.promise(() => Bun.file(filename).bytes())
        yield* DatabaseCompatibility.preflight(
          filename,
          sqliteLayer({ filename, readonly: true, create: false, disableWAL: true }),
        )
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before), migration.id).toBe(
          true,
        )
        // A new exclusive writer also proves the successful probe left no read lock behind.
        yield* Effect.gen(function* () {
          const native = yield* Effect.acquireRelease(
            Effect.sync(() => new Database(filename)),
            (db) => Effect.sync(() => db.close()),
          )
          native.exec("BEGIN EXCLUSIVE; ROLLBACK")
          expect(native.query("SELECT COUNT(*) AS count FROM migration").get()).toEqual({
            count: migrations.indexOf(migration) + 1,
          })
        }).pipe(Effect.scoped)
      }),
    )
  }),
)

it.live("upgrades supported native older stages through ordinary initialization", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    yield* Effect.forEach(
      [
        "20260127222353_familiar_lady_ursula",
        "20260323234822_events",
        "20260622202450_simplify_session_input",
        "20260804233008_loose_psylocke",
        "20260808023530_workspace_domain",
        "20260819222447_session_viewed_state",
        "20261024002554_session_allowance",
        "20261025154125_drop_session_pending",
      ],
      (through, index) =>
        Effect.gen(function* () {
          const filename = path.join(directory.path, `upgrade-${index}.sqlite`)
          yield* databaseHistory(filename, through)
          yield* Effect.gen(function* () {
            const native = yield* Effect.acquireRelease(
              Effect.sync(() => new Database(filename)),
              (db) => Effect.sync(() => db.close()),
            )
            if (through === "20260323234822_events") native.exec("ALTER TABLE workspace DROP COLUMN name")
            native.exec("CREATE TABLE _sentinel (value TEXT); INSERT INTO _sentinel VALUES ('preserved')")
          }).pipe(Effect.scoped)
          yield* Effect.forEach([1, 2], () =>
            Effect.gen(function* () {
              const database = yield* Service
              expect(yield* database.db.all("SELECT value FROM _sentinel")).toEqual([{ value: "preserved" }])
              expect(yield* database.db.all("SELECT COUNT(*) AS count FROM migration")).toEqual([
                { count: migrations.length },
              ])
              expect(yield* database.db.all("PRAGMA foreign_key_check")).toEqual([])
            }).pipe(
              Effect.provide(layer({ path: filename })),
              Effect.provideService(Global.Service, Global.make({ data: directory.path })),
              Effect.scoped,
            ),
          )
        }),
    )
  }),
)

it.live("admits named and mapped timestamp legacy journals without writing then upgrades normally", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    yield* Effect.forEach(["name", "created_at"], (format) =>
      Effect.gen(function* () {
        const filename = path.join(directory.path, `${format}.sqlite`)
        yield* databaseHistory(filename, "20260323234822_events")
        yield* Effect.gen(function* () {
          const native = yield* Effect.acquireRelease(
            Effect.sync(() => new Database(filename)),
            (db) => Effect.sync(() => db.close()),
          )
          native.exec(`CREATE TABLE __drizzle_migrations (${format === "name" ? "name TEXT" : "created_at INTEGER"})`)
          const ids = native.query<{ id: string }, []>("SELECT id FROM migration").all()
          ids.forEach(({ id }) =>
            native
              .query(`INSERT INTO __drizzle_migrations VALUES (?)`)
              .run(
                format === "name"
                  ? id
                  : Date.UTC(
                      Number(id.slice(0, 4)),
                      Number(id.slice(4, 6)) - 1,
                      Number(id.slice(6, 8)),
                      Number(id.slice(8, 10)),
                      Number(id.slice(10, 12)),
                      Number(id.slice(12, 14)),
                    ),
              ),
          )
          native.exec("DROP TABLE migration")
        }).pipe(Effect.scoped)
        const before = yield* Effect.promise(() => Bun.file(filename).bytes())
        yield* DatabaseCompatibility.preflight(
          filename,
          sqliteLayer({ filename, readonly: true, create: false, disableWAL: true }),
        )
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
        yield* Effect.gen(function* () {
          const database = yield* Service
          expect(yield* database.db.all("SELECT COUNT(*) AS count FROM migration")).toEqual([
            { count: migrations.length },
          ])
        }).pipe(
          Effect.provide(layer({ path: filename })),
          Effect.provideService(Global.Service, Global.make({ data: directory.path })),
          Effect.scoped,
        )
      }),
    )
  }),
)

// The real work is 29 historical file graphs, copied WAL pairs and three actual
// Node processes. Keep that work in one bundle rather than multiplying CI spawns.
it.live(
  "Node provider refuses native graph mismatches and preserves WAL after its last connection closes",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const fixtures = yield* Effect.forEach(incompatibleStages, (fixture, index) =>
        Effect.gen(function* () {
          const source = path.join(directory.path, `source-${index}.sqlite`)
          const filename = path.join(directory.path, `node-${index}.sqlite`)
          yield* databaseHistory(source, fixture.through)
          const before = yield* Effect.gen(function* () {
            const native = yield* Effect.acquireRelease(
              Effect.sync(() => new Database(source)),
              (db) => Effect.sync(() => db.close()),
            )
            native.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; ${fixture.change}`)
            const bytes = yield* Effect.promise(() =>
              Promise.all([Bun.file(source).bytes(), Bun.file(`${source}-wal`).bytes()]),
            )
            expect(bytes[1].byteLength).toBeGreaterThan(0)
            yield* Effect.promise(() =>
              Promise.all([Bun.write(filename, bytes[0]), Bun.write(`${filename}-wal`, bytes[1])]),
            )
            return bytes
          }).pipe(Effect.scoped)
          return { filename, before, fixture }
        }),
      )
      const build = yield* Effect.promise(() =>
        Bun.build({
          entrypoints: [path.join(import.meta.dir, "fixture/sqlite-provider-open.ts")],
          target: "node",
          conditions: ["node"],
          outdir: directory.path,
        }),
      )
      expect(build.success, build.logs.map(String).join("\n")).toBe(true)
      const output = build.outputs[0]
      if (!output) return yield* Effect.die(new Error("Node provider fixture has no output"))
      const fresh = path.join(directory.path, "new-node.sqlite")
      const empty = path.join(directory.path, "empty-node.sqlite")
      const corrupt = path.join(directory.path, "corrupt-node.sqlite")
      yield* Effect.promise(() => Bun.write(empty, ""))
      yield* Effect.promise(() => Bun.write(corrupt, "synthetic non-SQLite bytes"))
      yield* Effect.forEach([1, 2], () =>
        Effect.gen(function* () {
          const child = Bun.spawn(
            [
              "node",
              output.path,
              ...fixtures.map((fixture) => fixture.filename),
              ":memory:",
              fresh,
              empty,
              corrupt,
              directory.path,
            ],
            { stdout: "pipe", stderr: "pipe" },
          )
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (child.exitCode === null) child.kill()
            }),
          )
          const [code, stdout, stderr] = yield* Effect.promise(() =>
            Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
          )
          expect(stderr).toBe("")
          expect(code, stderr).toBe(0)
          const result = Schema.decodeUnknownSync(
            Schema.fromJsonString(
              Schema.Struct({
                runtime: Schema.String,
                results: Schema.Array(
                  Schema.Struct({ filename: Schema.String, failure: Schema.NullOr(Schema.String) }),
                ),
              }),
            ),
          )(stdout)
          expect(result.runtime).not.toBeUndefined()
          expect(result.results).toHaveLength(fixtures.length + 5)
          expect(result.results.slice(fixtures.length, fixtures.length + 3)).toEqual([
            { filename: ":memory:", failure: null },
            { filename: fresh, failure: null },
            { filename: empty, failure: null },
          ])
          result.results.slice(-2).forEach((refusal) => {
            expect(refusal.failure).toContain(refusal.filename)
            expect(refusal.failure).toContain("Cannot open database")
          })
          expect(yield* Effect.promise(() => Bun.file(corrupt).text())).toBe("synthetic non-SQLite bytes")
          expect(yield* Effect.promise(() => Bun.file(`${corrupt}-wal`).exists())).toBe(false)
          yield* Effect.forEach(fixtures, (fixture, index) =>
            Effect.gen(function* () {
              const refusal = result.results[index]
              expect(refusal?.filename).toBe(fixture.filename)
              expect(refusal?.failure, fixture.fixture.name).not.toBeNull()
              expect(refusal?.failure).toContain(fixture.filename)
              fixture.fixture.reason.forEach((reason) => expect(refusal?.failure).toContain(reason))
              expect(
                Buffer.from(yield* Effect.promise(() => Bun.file(fixture.filename).bytes())).equals(fixture.before[0]),
              ).toBe(true)
              expect(
                Buffer.from(yield* Effect.promise(() => Bun.file(`${fixture.filename}-wal`).bytes())).equals(
                  fixture.before[1],
                ),
              ).toBe(true)
            }),
          )
        }),
      )
      const snapshot = path.join(directory.path, "node-snapshot.sqlite")
      const failed = path.join(directory.path, "node-failed-cleanup.sqlite")
      yield* databaseHistory(snapshot, "20260213144116_wakeful_the_professor")
      yield* databaseHistory(failed, "20260127222353_familiar_lady_ursula")
      const before = yield* Effect.promise(() => Bun.file(failed).bytes())
      const child = Bun.spawn(["node", output.path, "--contracts", snapshot, failed], {
        stdout: "pipe",
        stderr: "pipe",
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (child.exitCode === null) child.kill()
        }),
      )
      const [code, stdout, stderr] = yield* Effect.promise(() =>
        Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
      )
      expect(stderr).toBe("")
      expect(code, stderr).toBe(0)
      expect(
        Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ runtime: Schema.String, contracts: Schema.Literal(true) })),
        )(stdout).contracts,
      ).toBe(true)
      expect(Buffer.from(yield* Effect.promise(() => Bun.file(failed).bytes())).equals(before)).toBe(true)
    }),
  120_000,
)

it.live("Bun and Node normally upgrade retained native predecessor lineage without losing canonical messages", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    yield* Effect.forEach(["bun", "node"], (runtime) =>
      Effect.gen(function* () {
        const filename = path.join(directory.path, `${runtime}-predecessor.sqlite`)
        yield* previousDatabaseHistory(filename)
        yield* Effect.gen(function* () {
          const native = yield* Effect.acquireRelease(
            Effect.sync(() => new Database(filename)),
            (db) => Effect.sync(() => db.close()),
          )
          native.exec(`
          INSERT INTO message VALUES ('msg_retained', 'ses_native', 1, 1, '{"text":"retained"}');
          INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
            VALUES ('msg_retained', 'ses_native', 'user', 0, 1, 1, '{"text":"retained"}');
        `)
        }).pipe(Effect.scoped)
        if (runtime === "bun")
          yield* Layer.build(layer({ path: filename })).pipe(
            Effect.provideService(Global.Service, Global.make({ data: directory.path })),
            Effect.scoped,
          )
        if (runtime === "node") {
          const build = yield* Effect.promise(() =>
            Bun.build({
              entrypoints: [path.join(import.meta.dir, "fixture/database-open.ts")],
              target: "node",
              conditions: ["node"],
              outdir: directory.path,
            }),
          )
          expect(build.success, build.logs.map(String).join("\n")).toBe(true)
          const output = build.outputs[0]
          if (!output) return yield* Effect.die(new Error("Missing Node initialization fixture"))
          const child = Bun.spawn(["node", output.path, filename], { stdout: "pipe", stderr: "pipe" })
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (child.exitCode === null) child.kill()
            }),
          )
          const [code, stdout, stderr] = yield* Effect.promise(() =>
            Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
          )
          expect(stderr).toBe("")
          expect(code, stdout + stderr).toBe(0)
        }
        const native = yield* Effect.acquireRelease(
          Effect.sync(() => new Database(filename, { readonly: true })),
          (db) => Effect.sync(() => db.close()),
        )
        expect(native.query("SELECT id, project_id FROM session_v2").all()).toEqual([
          { id: "ses_native", project_id: "proj_native" },
        ])
        expect(native.query("SELECT id, data FROM session_message").all()).toEqual([
          { id: "msg_retained", data: '{"text":"retained"}' },
        ])
        expect(native.query("SELECT COUNT(*) AS count FROM migration").get()).toEqual({
          count: migrations.length + previousV2Migrations.length,
        })
        expect(native.query("PRAGMA foreign_key_check").all()).toEqual([])
      }),
    )
  }),
)

it.live("preserves the original inspection failure when rollback and probe close both fail", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "failed-cleanup.sqlite")
    yield* databaseHistory(filename, "20260127222353_familiar_lady_ursula")
    const before = yield* Effect.promise(() => Bun.file(filename).bytes())
    yield* failedCleanupProbe(filename)
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
  }),
)

it.live("refuses a successful inspection if its read-only connection cannot close", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "close.sqlite")
    yield* databaseHistory(filename, "20260127222353_familiar_lady_ursula")
    const faulty = Layer.effect(
      SqlClient.SqlClient,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* Effect.addFinalizer(() => Effect.die(new Error("synthetic close failure")))
        return sql
      }),
    ).pipe(Layer.provide(sqliteLayer({ filename, readonly: true, create: false, disableWAL: true })))
    const before = yield* Effect.promise(() => Bun.file(filename).bytes())
    const exit = yield* DatabaseCompatibility.preflight(filename, faulty).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.pretty(exit.cause)).toContain(filename)
      expect(Cause.pretty(exit.cause)).toContain("synthetic close failure")
    }
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
    const native = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(filename)),
      (db) => Effect.sync(() => db.close()),
    )
    native.exec("BEGIN EXCLUSIVE; ROLLBACK")
  }),
)

it.live("reports read-only open and corrupt-file failures with the path without initializing SQLite", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "corrupt.sqlite")
    const before = new TextEncoder().encode("synthetic non-SQLite bytes")
    yield* Effect.promise(() => Bun.write(filename, before))
    yield* Effect.forEach([directory.path, filename], (file) =>
      Effect.gen(function* () {
        const exit = yield* Layer.build(sqliteLayer({ filename: file })).pipe(Effect.scoped, Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain(file)
        expect(yield* Effect.promise(() => Bun.file(`${file}-wal`).exists())).toBe(false)
      }),
    )
    expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
  }),
)

it.live("does not even build a file probe for memory or absent paths", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = path.join(directory.path, "absent.sqlite")
    const forbidden = Layer.effect(SqlClient.SqlClient, Effect.die(new Error("file probe should not be acquired")))
    yield* DatabaseCompatibility.preflight(":memory:", forbidden)
    yield* DatabaseCompatibility.preflight(filename, forbidden)
    expect(yield* Effect.promise(() => Bun.file(filename).exists())).toBe(false)
  }),
)

// Windows has no POSIX directory search bit; root can bypass it.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("unsearchable database directory", () => {
  it.live("refuses inaccessible existing paths with a preflight diagnostic", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const locked = path.join(directory.path, "locked")
      mkdirSync(locked)
      const filename = path.join(locked, "source.sqlite")
      yield* databaseHistory(filename, "20260127222353_familiar_lady_ursula")
      const before = yield* Effect.promise(() => Bun.file(filename).bytes())
      yield* Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => chmodSync(locked, 0)),
          () => Effect.sync(() => chmodSync(locked, 0o700)),
        )
        const exit = yield* Layer.build(sqliteLayer({ filename })).pipe(Effect.scoped, Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain(`Cannot open database ${filename}:`)
      }).pipe(Effect.scoped)
      expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before)).toBe(true)
      expect(yield* Effect.promise(() => Bun.file(`${filename}-wal`).exists())).toBe(false)
    }),
  )
})

it.live("Bun admission preserves copied WAL at refusal and last-close without a writer holding it open", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const source = path.join(directory.path, "source.sqlite")
    const filename = path.join(directory.path, "refused.sqlite")
    yield* databaseHistory(source, "20260804233008_loose_psylocke")
    const before = yield* Effect.gen(function* () {
      const native = yield* Effect.acquireRelease(
        Effect.sync(() => new Database(source)),
        (db) => Effect.sync(() => db.close()),
      )
      native.exec(`
        PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
        DROP TABLE session_message;
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session_v2(id) ON DELETE RESTRICT);
      `)
      const bytes = yield* Effect.promise(() =>
        Promise.all([Bun.file(source).bytes(), Bun.file(`${source}-wal`).bytes()]),
      )
      expect(bytes[1].byteLength).toBeGreaterThan(0)
      yield* Effect.promise(() => Promise.all([Bun.write(filename, bytes[0]), Bun.write(`${filename}-wal`, bytes[1])]))
      return bytes
    }).pipe(Effect.scoped)
    yield* Effect.forEach(["provider", "database", "provider", "database"], (kind) =>
      Effect.gen(function* () {
        const probe =
          kind === "provider"
            ? Layer.build(sqliteLayer({ filename })).pipe(Effect.asVoid)
            : Layer.build(layer({ path: filename })).pipe(Effect.asVoid)
        const exit = yield* probe.pipe(
          Effect.provideService(Global.Service, Global.make({ data: directory.path })),
          Effect.scoped,
          Effect.exit,
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.pretty(exit.cause)).toContain(filename)
          expect(Cause.pretty(exit.cause)).toContain("RESTRICT")
        }
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(filename).bytes())).equals(before[0])).toBe(true)
        expect(Buffer.from(yield* Effect.promise(() => Bun.file(`${filename}-wal`).bytes())).equals(before[1])).toBe(
          true,
        )
      }),
    )
  }),
)

const identifierCases = [
  ...["WORKSPACE", "wOrKsPaCe", "PROJECT", "PrOjEcT"].map((parent) => ({
    name: `refuses ${parent}`,
    refused: true,
    mixed: false,
    change: `CREATE TABLE _extension (owner_id TEXT REFERENCES ${parent}(ID) ON DELETE CASCADE, value TEXT); INSERT INTO _extension VALUES ('owner', 'preserved');`,
  })),
  {
    name: "admits mixed native references",
    refused: false,
    mixed: true,
    change:
      "CREATE TABLE _extension (owner_id TEXT, value TEXT); INSERT INTO _extension VALUES ('owner', 'preserved');",
  },
  {
    name: "admits distinct non-ASCII identifiers",
    refused: false,
    mixed: false,
    change: `CREATE TABLE "wor\u212aspace" (id TEXT PRIMARY KEY); INSERT INTO "wor\u212aspace" VALUES ('unicode-only'); CREATE TABLE _extension (owner_id TEXT REFERENCES "wor\u212aspace"(ID) ON DELETE CASCADE, value TEXT); INSERT INTO _extension VALUES ('unicode-only', 'preserved');`,
  },
]

function reviewFixture(directory: string, name: string, change: string, mixed = false) {
  return Effect.gen(function* () {
    const source = path.join(directory, `${name}-source.sqlite`)
    const filename = path.join(directory, `${name}.sqlite`)
    yield* databaseHistory(source, "20260427172553_slow_nightmare")
    yield* Effect.gen(function* () {
      const native = yield* Effect.acquireRelease(
        Effect.sync(() => new Database(source)),
        (db) => Effect.sync(() => db.close()),
      )
      native.exec(`
        PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA foreign_keys = ON;
        INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('owner', '/synthetic', 1, 1, '[]');
        INSERT INTO workspace (id, type, name, project_id) VALUES ('owner', 'synthetic', 'Preserved', 'owner');
        ${change}
      `)
      if (mixed) {
        const definition = native
          .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'session_message'")
          .get()
        if (!definition) return yield* Effect.die(new Error("Missing native Session message fixture schema"))
        const replacement = definition.sql.replace(
          "FOREIGN KEY (`session_id`) REFERENCES `session`(`id`)",
          "FOREIGN KEY (`SeSsIoN_Id`) REFERENCES `SeSsIoN`(`Id`)",
        )
        expect(replacement).not.toBe(definition.sql)
        const indexes = native
          .query<
            { sql: string },
            []
          >("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'session_message' AND sql IS NOT NULL")
          .all()
        native.exec(`DROP TABLE session_message; ${replacement}`)
        indexes.forEach((index) => native.exec(index.sql))
        expect(native.query('SELECT "table", "to" FROM pragma_foreign_key_list(\'session_message\')').all()).toEqual([
          { table: "SeSsIoN", to: "Id" },
        ])
      }
      expect(native.query("PRAGMA foreign_key_check").all()).toEqual([])
      expect(native.query("SELECT 'wor\u212aspace' = 'workspace' COLLATE NOCASE AS equivalent").get()).toEqual({
        equivalent: 0,
      })
      const bytes = yield* Effect.promise(() =>
        Promise.all([Bun.file(source).bytes(), Bun.file(`${source}-wal`).bytes()]),
      )
      expect(bytes[1].byteLength).toBeGreaterThan(0)
      yield* Effect.promise(() => Promise.all([Bun.write(filename, bytes[0]), Bun.write(`${filename}-wal`, bytes[1])]))
    }).pipe(Effect.scoped)
    return filename
  })
}

identifierCases.forEach((fixture, index) => {
  it.live(`PASS1 Bun identifier policy ${fixture.name}`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const filename = yield* reviewFixture(directory.path, `identifier-${index}`, fixture.change, fixture.mixed)
      yield* identifierProbe(filename, fixture.refused)
    }),
  )
})

it.live("PASS1 Bun result naming admits valid history and preserves invalid WAL", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const filename = yield* reviewFixture(directory.path, "valid-transform", "")
    const invalid = yield* reviewFixture(directory.path, "invalid-transform", "DROP TABLE event;")
    yield* resultNamesProbe(filename, invalid)
  }),
)
;["identifiers", "result-names"].forEach((kind) => {
  it.live(`PASS1 Node ${kind} native provider regression`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const build = yield* Effect.promise(() =>
        Bun.build({
          entrypoints: [path.join(import.meta.dir, "fixture/sqlite-provider-open.ts")],
          target: "node",
          conditions: ["node"],
          outdir: directory.path,
        }),
      )
      expect(build.success, build.logs.map(String).join("\n")).toBe(true)
      const output = build.outputs[0]
      if (!output) return yield* Effect.die(new Error("Node PASS1 fixture has no output"))
      const args =
        kind === "identifiers"
          ? [
              JSON.stringify(
                yield* Effect.forEach(identifierCases, (fixture, index) =>
                  Effect.gen(function* () {
                    const filename = yield* reviewFixture(
                      directory.path,
                      `identifier-${index}`,
                      fixture.change,
                      fixture.mixed,
                    )
                    return { filename, refused: fixture.refused }
                  }),
                ),
              ),
            ]
          : [
              yield* reviewFixture(directory.path, "valid-transform", ""),
              yield* reviewFixture(directory.path, "invalid-transform", "DROP TABLE event;"),
            ]
      const child = Bun.spawn(["node", output.path, `--${kind}`, ...args], { stdout: "pipe", stderr: "pipe" })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (child.exitCode === null) child.kill()
        }),
      )
      const [code, stdout, stderr] = yield* Effect.promise(() =>
        Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
      )
      expect(stderr).toBe("")
      expect(code, stdout + stderr).toBe(0)
      const result = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            runtime: Schema.String,
            bun: Schema.Null,
            identifiers: Schema.optional(Schema.Literal(true)),
            resultNames: Schema.optional(Schema.Literal(true)),
          }),
        ),
      )(stdout)
      expect(result.runtime).not.toBeUndefined()
      expect(result.bun).toBeNull()
      expect(kind === "identifiers" ? result.identifiers : result.resultNames).toBe(true)
    }),
  )
})

const extensionCases = ["project", "PrOjEcT", "workspace", "wOrKsPaCe", undefined]

function extensionFixture(directory: string, index: number, parent: string | undefined) {
  return Effect.gen(function* () {
    const source = path.join(directory, `extension-${index}-source.sqlite`)
    const filename = path.join(directory, `extension-${index}.sqlite`)
    yield* Effect.gen(function* () {
      const native = yield* Effect.acquireRelease(
        Effect.sync(() => new Database(source)),
        (db) => Effect.sync(() => db.close()),
      )
      // Construction alone disables FK enforcement to retain a row before its parent exists.
      native.exec(`
        PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA foreign_keys = OFF;
        CREATE TABLE _extension (owner_id TEXT ${parent ? `REFERENCES ${parent}(id) ON DELETE CASCADE` : ""}, value TEXT);
        INSERT INTO _extension VALUES ('owner', 'preserved');
      `)
      expect(native.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 0 })
      expect(native.query("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([
        { name: "_extension" },
      ])
      const bytes = yield* Effect.promise(() =>
        Promise.all([Bun.file(source).bytes(), Bun.file(`${source}-wal`).bytes()]),
      )
      expect(bytes[1].byteLength).toBeGreaterThan(0)
      yield* Effect.promise(() => Promise.all([Bun.write(filename, bytes[0]), Bun.write(`${filename}-wal`, bytes[1])]))
    }).pipe(Effect.scoped)
    if (process.platform !== "win32") {
      chmodSync(filename, 0o640)
      chmodSync(`${filename}-wal`, 0o640)
    }
    return filename
  })
}

extensionCases.forEach((parent, index) => {
  it.live(`PASS2 Bun extension-only ${parent ?? "unrelated bootstrap"}`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const filename = yield* extensionFixture(directory.path, index, parent)
      yield* identifierProbe(filename, parent !== undefined, true)
    }),
  )
})

it.live("PASS2 Node extension-only refusal and unrelated bootstrap", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const cases = yield* Effect.forEach(extensionCases, (parent, index) =>
      Effect.gen(function* () {
        return { filename: yield* extensionFixture(directory.path, index, parent), refused: parent !== undefined }
      }),
    )
    const build = yield* Effect.promise(() =>
      Bun.build({
        entrypoints: [path.join(import.meta.dir, "fixture/sqlite-provider-open.ts")],
        target: "node",
        conditions: ["node"],
        outdir: directory.path,
      }),
    )
    expect(build.success, build.logs.map(String).join("\n")).toBe(true)
    const output = build.outputs[0]
    if (!output) return yield* Effect.die(new Error("Node PASS2 fixture has no output"))
    const child = Bun.spawn(["node", output.path, "--extensions", JSON.stringify(cases)], {
      stdout: "pipe",
      stderr: "pipe",
    })
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (child.exitCode === null) child.kill()
      }),
    )
    const [code, stdout, stderr] = yield* Effect.promise(() =>
      Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
    )
    expect(stderr).toBe("")
    expect(code, stdout + stderr).toBe(0)
    const result = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          runtime: Schema.String,
          bun: Schema.Null,
          extensions: Schema.Array(Schema.Struct({ filename: Schema.String, failure: Schema.NullOr(Schema.String) })),
        }),
      ),
    )(stdout.trim().split("\n").at(-1))
    expect(result.runtime).not.toBeUndefined()
    expect(result.bun).toBeNull()
    expect(result.extensions).toEqual(cases.map((item) => ({ filename: item.filename, failure: null })))
  }),
)
