import { describe, expect, test } from "bun:test"
import { $ } from "bun"
import { fileURLToPath } from "url"
import path from "path"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { Reactivity } from "effect/reactivity"
import { SqlClient, Statement } from "effect/sql"
import { sql } from "drizzle-orm"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { migrations } from "@opencode/core/database/migration.gen"
import workspaceNameMigration from "@opencode/core/database/migration/20260410174513_workspace-name"
import { Database } from "@opencode/core/database/database"
import { historicalMigrationIDs } from "./fixture/database-history"
import { tmpdir } from "./fixture/tmpdir"
import legacyCredentialsMigration from "@opencode/core/database/migration/20260805200742_import_legacy_credentials"
import worktreeMigration from "@opencode/core/database/migration/20260812213948_worktree"
import previousV2Migration from "@opencode/core/database/migration/20260804233008_loose_psylocke"
import workspaceMigration from "@opencode/core/database/migration/20260808023530_workspace_domain"
import executionClaimsMigration from "@opencode/core/database/migration/20260811161259_execution_claim_attempts"
import sessionInboxMigration from "@opencode/core/database/migration/20260812181746_session_inbox"
import sessionViewedStateMigration from "@opencode/core/database/migration/20260819222447_session_viewed_state"
import azureCliCredentialMigration from "@opencode/core/database/migration/20261007190000_azure_cli_external_credential"
import dropSessionPendingMigration from "@opencode/core/database/migration/20261025154125_drop_session_pending"
import scheduleMigration from "@opencode/core/database/migration/20261026223005_schedule"
import scheduleChecksMigration from "@opencode/core/database/migration/20261029165540_schedule_checks"
import automationMigration from "@opencode/core/database/migration/20261116043204_automation"
import automationEventPosition from "@opencode/core/database/migration/20261116181958_automation_event_position"
import automationActiveIndex from "@opencode/core/database/migration/20261116213417_automation_active_index"
import artifactMigration from "@opencode/core/database/migration/20261125001949_artifact"
import artifactProviderMigration from "@opencode/core/database/migration/20261125002931_artifact-provider"
import { Global } from "@opencode/util/global"

const run = <A, E>(
  effect: Effect.Effect<A, E, SqlClient.SqlClient | Global.Service>,
  global = Global.make({ data: path.join(process.cwd(), ".test-data") }),
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(Global.Service, global),
      Effect.provide(SqliteClient.layer({ filename: ":memory:", disableWAL: true })),
      Effect.scoped,
    ),
  )

const makeDb = EffectDrizzleSqlite.makeWithDefaults()

// A real in-memory SqlClient whose schema inspection signals `arrived` and then
// waits on `gate`. Bootstrap inspects the schema as its first locked statement,
// so a database built over this client parks while holding its migration lock.
const parkedClient = (arrived: Deferred.Deferred<void>, gate: Deferred.Deferred<void>) =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient
      const connection = yield* client.reserve
      const park = <A, E>(query: string, effect: Effect.Effect<A, E>) =>
        query.includes("substr(name, 1, 1)")
          ? Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(gate)), Effect.andThen(effect))
          : effect
      return yield* SqlClient.make({
        acquirer: Effect.succeed({
          ...connection,
          execute: (query, params, transform) => park(query, connection.execute(query, params, transform)),
          executeRaw: (query, params) => park(query, connection.executeRaw(query, params)),
        }),
        compiler: Statement.makeCompilerSqlite(),
        driver: client.driver,
        spanAttributes: [],
      })
    }),
  ).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:", disableWAL: true })), Layer.provide(Reactivity.layer))

describe("DatabaseMigration", () => {
  test("never runs raw PRAGMA foreign_keys inside migrations", () => {
    const rawPragma = /pragma\s+(?:\w+\.)?foreign_keys\b/i
    for (const migration of migrations) {
      const sources = "statements" in migration ? migration.statements : [migration.up.toString()]
      for (const source of sources) {
        expect(rawPragma.test(source), migration.id + " contains raw PRAGMA foreign_keys").toBe(false)
      }
    }
  })

  test("bootstraps both scheduling stores on a fresh database with the exact migration journal", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db, { legacyCredentials: false })
        const journal = yield* db.all<{ id: string }>(sql`SELECT id FROM migration ORDER BY id`)
        expect(journal.map((entry) => entry.id)).toEqual([
          ...historicalMigrationIDs,
          "20261125001949_artifact",
          "20261125002931_artifact-provider",
          "20261130201611_blob_catalog",
          "20261201211559_inbox_wake_on_restart",
          "20261202041631_blob_hash",
          "20261202051500_blob_hash_cleanup",
          "20261203211648_session_parent_time_updated",
          "20261206024613_codemode_repl",
          "20261206082423_codemode_repl_metadata",
          "20261209143635_add_env_secret",
          "20261211154827_deleted_child_report",
        ])
        for (const table of ["schedule", "schedule_occurrence", "automation"]) {
          expect(yield* db.all(sql`SELECT id FROM ${sql.identifier(table)}`)).toEqual([])
        }
        expect(
          yield* db.all("SELECT name FROM pragma_index_info('schedule_occurrence_queue_idx') ORDER BY seqno"),
        ).toEqual([{ name: "queue_id" }, { name: "session_id" }])
        expect(yield* db.all("SELECT name FROM pragma_index_info('automation_active_idx') ORDER BY seqno")).toEqual([
          { name: "next_due_at" },
        ])
      }),
    )
  })

  test("upgrades native schedules additively and retains unique occurrence audit across file reopen and projection deletion", async () => {
    await using directory = await tmpdir("f035-storage-")
    const filename = path.join(directory.path, "schedule.sqlite")
    const global = Global.make({ data: directory.path })
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* makeDb
        const foundation = migrations.findIndex(
          (migration) => migration.id === "20261114144445_recurring_schedule_foundation",
        )
        expect(foundation).toBe(92)
        yield* DatabaseMigration.applyOnly(db, migrations.slice(0, foundation))
        yield* db.run(
          sql`INSERT INTO project(id, worktree, sandboxes, time_created, time_updated) VALUES ('f035', '/synthetic', '[]', 0, 0)`,
        )
        yield* db.run(
          sql`INSERT INTO session_v2(id, project_id, directory, slug, version, time_created, time_updated) VALUES ('ses_f035', 'f035', '/synthetic', 'synthetic', 'fixture', 0, 0)`,
        )
        yield* db.run(
          sql`INSERT INTO schedule(id, session_id, action, "when", tz, remaining_runs, run_count, time_created, time_updated) VALUES ('sch_f035', 'ses_f035', '{"type":"prompt","prompt":"fixture"}', '{"type":"every","every":"1 hour"}', 'UTC', 2, 3, 0, 0)`,
        )
      }).pipe(
        Effect.provideService(Global.Service, global),
        Effect.provide(SqliteClient.layer({ filename })),
        Effect.scoped,
      ),
    )
    const use = <A, E>(effect: Effect.Effect<A, E, Database.Service>) =>
      Effect.runPromise(
        effect.pipe(
          Effect.provide(Database.layer({ path: filename })),
          Effect.provideService(Global.Service, global),
          Effect.scoped,
        ),
      )
    await use(
      Effect.gen(function* () {
        const database = yield* Database.Service
        expect(
          yield* database.db.get(
            sql`SELECT revision, anchor, session_state, missed, defer_until_idle, delivery_limit, delivered_count, remaining_runs, run_count FROM schedule WHERE id = 'sch_f035'`,
          ),
        ).toEqual({
          revision: 1,
          anchor: null,
          session_state: "always",
          missed: "latest",
          defer_until_idle: 0,
          delivery_limit: null,
          delivered_count: 0,
          remaining_runs: 2,
          run_count: 3,
        })
        expect(
          yield* database.db.all(
            sql`SELECT name FROM pragma_index_info('schedule_occurrence_queue_idx') ORDER BY seqno`,
          ),
        ).toEqual([{ name: "queue_id" }, { name: "session_id" }])
        yield* database.db.run(
          sql`INSERT INTO schedule_occurrence(id, schedule_id, session_id, scheduled_at, revision, status, directory, project_id, time_created, time_updated) VALUES ('occ_sch_f035_1', 'sch_f035', 'ses_f035', 1, 1, 'accepted', '/synthetic', 'f035', 0, 0)`,
        )
        const duplicate = yield* database.db
          .run(
            sql`INSERT INTO schedule_occurrence(id, schedule_id, session_id, scheduled_at, revision, status, directory, project_id, time_created, time_updated) VALUES ('another', 'sch_f035', 'ses_f035', 1, 2, 'accepted', '/synthetic', 'f035', 0, 0)`,
          )
          .pipe(Effect.result)
        expect(duplicate._tag).toBe("Failure")
        const rollback = yield* database.db
          .transaction(() =>
            Effect.gen(function* () {
              yield* database.db.run(sql`UPDATE schedule_occurrence SET status = 'delivered'`)
              return yield* Effect.fail("synthetic rollback")
            }),
          )
          .pipe(Effect.result)
        expect(rollback._tag).toBe("Failure")
        expect(yield* database.db.get(sql`SELECT status FROM schedule_occurrence`)).toEqual({ status: "accepted" })
        yield* database.db.run(sql`DELETE FROM session_v2 WHERE id = 'ses_f035'`)
        expect(yield* database.db.get(sql`SELECT id FROM schedule`)).toBeUndefined()
        expect(yield* database.db.get(sql`SELECT id, status FROM schedule_occurrence`)).toEqual({
          id: "occ_sch_f035_1",
          status: "accepted",
        })
      }),
    )
    const raced = await Promise.all(
      ["left", "right"].map((side) =>
        use(
          Effect.gen(function* () {
            const database = yield* Database.Service
            return yield* database.db
              .run(
                sql`INSERT INTO schedule_occurrence(id, schedule_id, session_id, scheduled_at, revision, status, directory, project_id, time_created, time_updated) VALUES (${`race_${side}`}, 'sch_f035', 'ses_f035', 2, 1, 'discarded', '/synthetic', 'f035', 0, 0)`,
              )
              .pipe(Effect.result)
          }),
        ),
      ),
    )
    expect(raced.map((result) => result._tag).sort()).toEqual(["Failure", "Success"])
    await use(
      Effect.gen(function* () {
        const database = yield* Database.Service
        expect(
          yield* database.db.get(
            sql`SELECT id, status, directory, project_id FROM schedule_occurrence WHERE scheduled_at = 1`,
          ),
        ).toEqual({
          id: "occ_sch_f035_1",
          status: "accepted",
          directory: "/synthetic",
          project_id: "f035",
        })
      }),
    )
  })

  test("defaults missing workspace names while preserving legacy workspace data", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`
          CREATE TABLE workspace (
            id text PRIMARY KEY,
            type text NOT NULL,
            branch text,
            directory text,
            extra text,
            project_id text NOT NULL
          )
        `)
        yield* db.run(sql`
          INSERT INTO workspace (id, type, branch, directory, extra, project_id)
          VALUES ('wrk_legacy', 'remote', 'main', '/repo', '{}', 'proj_legacy')
        `)

        yield* DatabaseMigration.applyOnly(db, [workspaceNameMigration])

        expect(yield* db.get(sql`SELECT id, name, branch, directory, extra FROM workspace`)).toEqual({
          id: "wrk_legacy",
          name: "",
          branch: "main",
          directory: "/repo",
          extra: "{}",
        })
      }),
    )
  })

  test("imports unnamed legacy Drizzle journal entries by their actual migration timestamps", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`CREATE TABLE __drizzle_migrations (id integer PRIMARY KEY, hash text, created_at integer)`)
        yield* db.run(sql`
          INSERT INTO __drizzle_migrations (hash, created_at)
          VALUES ('', ${Date.UTC(2026, 3, 10, 17, 45, 13)})
        `)

        yield* DatabaseMigration.applyOnly(db, [workspaceNameMigration])

        expect(yield* db.all(sql`SELECT id FROM migration`)).toEqual([{ id: "20260410174513_workspace-name" }])
      }),
    )
  })

  test("rejects unknown legacy Drizzle journal timestamps instead of guessing completed migrations", async () => {
    await expect(
      run(
        Effect.gen(function* () {
          const db = yield* makeDb
          yield* db.run(sql`CREATE TABLE __drizzle_migrations (id integer PRIMARY KEY, hash text, created_at integer)`)
          yield* db.run(sql`INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('', 1234567890000)`)
          yield* DatabaseMigration.applyOnly(db, [workspaceNameMigration])
        }),
      ),
    ).rejects.toThrow("does not match any known migration")
  })

  test("serializes concurrent embedded initialization for one database path", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "embedded.sqlite")

    await Effect.runPromise(
      Effect.all(
        [Database.layer({ path: filename }), Database.layer({ path: filename })].map((layer) =>
          Effect.scoped(Layer.build(layer)),
        ),
        { concurrency: "unbounded" },
      ).pipe(Effect.provideService(Global.Service, Global.make({ data: tmp.path }))),
    )
  })

  test("bootstraps distinct databases without waiting on each other's lock", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const arrived = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        // Park the first database inside its bootstrap, after it holds its lock.
        const parked = yield* Effect.forkScoped(
          Layer.build(Database.layerFromClient.pipe(Layer.provide(parkedClient(arrived, gate)))),
        )
        yield* Deferred.await(arrived)

        yield* Layer.build(
          Database.layerFromClient.pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:", disableWAL: true }))),
        ).pipe(Effect.timeout("2 seconds"))

        expect(parked.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(parked)
      }).pipe(
        Effect.provideService(Global.Service, Global.make({ data: path.join(process.cwd(), ".test-data") })),
        Effect.scoped,
      ),
    )
  })

  if (process.platform === "linux") {
    test("declared schema has no ungenerated migrations", async () => {
      const result = await $`bun ${fileURLToPath(new URL("../script/migration.ts", import.meta.url))} --check`
        .quiet()
        .nothrow()
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      expect(result.stdout.toString()).toContain("No schema changes, nothing to migrate")
    }, 30_000)
  }

  test("bootstraps the current schema and records the migration registry", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)

        expect(yield* db.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'`)).toEqual(
          {
            name: "session_v2",
          },
        )
        expect(
          yield* db.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_pending'`),
        ).toBeUndefined()
        expect(yield* db.get(sql`SELECT count(*) AS count FROM migration`)).toEqual({ count: migrations.length })
      }),
    )
  })

  test("adds nullable attention state to existing sessions", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`CREATE TABLE session_v2 (id text PRIMARY KEY, title text)`)
        yield* db.run(sql`INSERT INTO session_v2 (id, title) VALUES ('ses_existing', 'Existing')`)

        yield* DatabaseMigration.applyOnly(db, [sessionViewedStateMigration])
        yield* DatabaseMigration.applyOnly(db, [sessionViewedStateMigration])

        expect(yield* db.get(sql`SELECT id, title, time_idle, time_viewed, idle_outcome FROM session_v2`)).toEqual({
          id: "ses_existing",
          title: "Existing",
          time_idle: null,
          time_viewed: null,
          idle_outcome: null,
        })
        expect(yield* db.get(sql`SELECT count(*) AS count FROM migration`)).toEqual({ count: 1 })
      }),
    )
  })

  test("managed command incremental migrations match fresh bootstrap", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)
        const objects = () =>
          db.all(sql`SELECT name, sql FROM sqlite_master
          WHERE name LIKE 'managed_command%' OR name LIKE 'managed_generation_%' ORDER BY name`)
        const taskObjects = yield* db.all(
          sql`SELECT name, sql FROM sqlite_master WHERE name LIKE 'managed_task%' ORDER BY name`,
        )
        const expected = yield* objects()
        expect(expected.length).toBeGreaterThan(2)
        // Reconstruct only the command-owned schema, retaining later Task migrations.
        const triggers = yield* db.all<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type = 'trigger'
            AND (name LIKE 'managed_command%' OR name LIKE 'managed_generation_%')`,
        )
        for (const trigger of triggers) yield* db.run(sql.raw(`DROP TRIGGER "${trigger.name}"`))
        yield* db.run(sql`DROP TABLE managed_command`)
        yield* db.run(sql`DROP TABLE managed_command_generation`)
        yield* db.run(
          sql`DELETE FROM migration WHERE id IN ('20261112101954_managed_commands', '20261112120000_managed_command_guards')`,
        )
        expect(yield* objects()).toEqual([])
        expect(yield* db.get(sql`SELECT count(*) AS count FROM migration`)).toEqual({ count: migrations.length - 2 })
        yield* DatabaseMigration.apply(db)
        yield* DatabaseMigration.apply(db)
        expect(yield* objects()).toEqual(expected)
        expect(
          yield* db.all(sql`SELECT name, sql FROM sqlite_master WHERE name LIKE 'managed_task%' ORDER BY name`),
        ).toEqual(taskObjects)
        expect(yield* db.get(sql`SELECT count(*) AS count FROM migration`)).toEqual({ count: migrations.length })
      }),
    )
  })

  test("managed Task additive migrations match fresh tables, indexes and authority guards", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)
        const objects = () =>
          db.all(sql`SELECT name, sql FROM sqlite_master WHERE name LIKE 'managed_task%' ORDER BY name`)
        const expected = yield* objects()
        expect(expected.length).toBeGreaterThan(10)
        const commands = yield* db.all(sql`SELECT name, sql FROM sqlite_master
        WHERE name LIKE 'managed_command%' OR name LIKE 'managed_generation_%' ORDER BY name`)
        const triggers = yield* db.all<{ name: string }>(sql`SELECT name FROM sqlite_master
        WHERE type = 'trigger' AND name LIKE 'managed_task%'`)
        for (const trigger of triggers) yield* db.run(sql.raw(`DROP TRIGGER "${trigger.name}"`))
        yield* db.run(sql`DROP TABLE managed_task_claim`)
        yield* db.run(sql`DROP TABLE managed_task`)
        yield* db.run(sql`DELETE FROM migration WHERE id IN (
        '20261112235943_managed_task', '20261113000000_managed_task_guards',
        '20261113003352_managed_task_claim', '20261113003400_managed_task_claim_guards')`)
        expect(yield* objects()).toEqual([])
        expect(yield* db.get(sql`SELECT count(*) AS count FROM migration`)).toEqual({ count: migrations.length - 4 })
        yield* DatabaseMigration.apply(db)
        yield* DatabaseMigration.apply(db)
        expect(yield* objects()).toEqual(expected)
        expect(
          yield* db.all(sql`SELECT name, sql FROM sqlite_master
        WHERE name LIKE 'managed_command%' OR name LIKE 'managed_generation_%' ORDER BY name`),
        ).toEqual(commands)
        expect(yield* db.all(sql`SELECT * FROM managed_task`)).toEqual([])
        expect(yield* db.all(sql`SELECT * FROM managed_task_claim`)).toEqual([])
        expect(yield* db.get(sql`SELECT count(*) AS count FROM migration`)).toEqual({ count: migrations.length })
      }),
    )
  })

  test("historical fence additive migrations match fresh schema without retrofitting coverage", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)
        const objects = () =>
          db.all(sql`SELECT name, sql FROM sqlite_master WHERE name LIKE 'historical_%' ORDER BY name`)
        const expected = yield* objects()
        const triggers = yield* db.all<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'historical_%'`,
        )
        for (const trigger of triggers) yield* db.run(sql.raw(`DROP TRIGGER "${trigger.name}"`))
        yield* db.run(sql`DROP TABLE historical_fence_identity`)
        yield* db.run(sql`DROP TABLE historical_fence_evidence`)
        yield* db.run(
          sql`DELETE FROM migration WHERE id IN ('20261112162425_historical_fence', '20261112162500_historical_fence_guards')`,
        )
        yield* db.run(
          sql`INSERT INTO session_retirement_coverage(root_id, eligible, reason) VALUES ('ses_historical_fixture', 0, 'historical state')`,
        )
        yield* DatabaseMigration.apply(db)
        const identity = yield* db.get(sql`SELECT * FROM historical_fence_identity`)
        yield* DatabaseMigration.apply(db)
        expect(yield* objects()).toEqual(expected)
        expect(yield* db.get(sql`SELECT * FROM historical_fence_identity`)).toEqual(identity)
        expect(yield* db.all(sql`SELECT * FROM historical_fence_evidence`)).toEqual([])
        expect(yield* db.get(sql`SELECT * FROM session_retirement_coverage`)).toEqual({
          root_id: "ses_historical_fixture",
          eligible: 0,
          reason: "historical state",
        })
      }),
    )
  })

  test("prune additive migrations match fresh schema without changing existing partial evidence", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)
        const objects = () => db.all(sql`SELECT name, sql FROM sqlite_master WHERE name LIKE '%prune%' ORDER BY name`)
        const expected = yield* objects()
        const triggers = yield* db.all<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%prune%'`,
        )
        for (const trigger of triggers) yield* db.run(sql.raw(`DROP TRIGGER "${trigger.name}"`))
        yield* db.run(sql`DROP TABLE session_prune`)
        yield* db.run(
          sql`DELETE FROM migration WHERE id IN ('20261112174537_session_prune', '20261112174600_prune_guards')`,
        )
        yield* db.run(
          sql`INSERT INTO session_retirement_coverage(root_id, eligible, reason) VALUES ('ses_unrelated_coverage', 1, NULL)`,
        )
        yield* DatabaseMigration.apply(db)
        expect(yield* objects()).toEqual(expected)
        expect(yield* db.all(sql`SELECT * FROM session_prune`)).toEqual([])
        expect(
          yield* db.get(sql`SELECT eligible FROM session_retirement_coverage WHERE root_id = 'ses_unrelated_coverage'`),
        ).toEqual({ eligible: 1 })
        yield* db.run(
          sql`INSERT INTO session_prune(session_id, root_id, binding, receipt, evidence_hash, time_created) VALUES ('ses_child', 'ses_root', '{}', '{}', 'fixture', 1)`,
        )
        const prior = yield* db.all(sql`SELECT * FROM session_prune`)
        yield* DatabaseMigration.apply(db)
        expect(yield* db.all(sql`SELECT * FROM session_prune`)).toEqual(prior)
        expect(yield* db.get(sql`SELECT eligible FROM session_retirement_coverage WHERE root_id = 'ses_root'`)).toEqual(
          { eligible: 0 },
        )
      }),
    )
  })

  test("managed read-only migrations match fresh bootstrap", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)
        const objects = () =>
          db.all(sql`SELECT name, sql FROM sqlite_master WHERE name LIKE 'managed_read_only%' ORDER BY name`)
        const expected = yield* objects()
        expect(expected.length).toBe(3)
        yield* db.run(sql`DROP TRIGGER managed_read_only_update`)
        yield* db.run(sql`DROP TRIGGER managed_read_only_delete`)
        yield* db.run(sql`DROP TABLE managed_read_only`)
        yield* db.run(sql`DELETE FROM migration WHERE id IN (
          '20261113133253_managed_read_only', '20261113133300_managed_read_only_guards')`)
        yield* DatabaseMigration.apply(db)
        yield* DatabaseMigration.apply(db)
        expect(yield* objects()).toEqual(expected)
        expect(yield* db.get(sql`SELECT count(*) AS count FROM migration`)).toEqual({ count: migrations.length })
      }),
    )
  })

  test("drops the unused session_pending table and its indexes", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`CREATE TABLE session_pending (id text PRIMARY KEY, session_id text NOT NULL)`)
        yield* db.run(sql`CREATE INDEX session_pending_session_delivery_seq_idx ON session_pending (session_id)`)
        yield* db.run(sql`INSERT INTO session_pending VALUES ('pending', 'session')`)

        yield* DatabaseMigration.applyOnly(db, [dropSessionPendingMigration])

        expect(yield* db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE 'session_pending%'`)).toEqual([])
      }),
    )
  })

  test("rejects a non-empty database without a session table", async () => {
    await expect(
      run(
        Effect.gen(function* () {
          const db = yield* makeDb
          yield* db.run(sql`CREATE TABLE unrelated (id text PRIMARY KEY)`)
          yield* DatabaseMigration.apply(db)
        }),
      ),
    ).rejects.toThrow("Database is not empty and has no session table")
  })

  test("bootstraps alongside underscore-prefixed embedder tables", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`CREATE TABLE _embedder_state (id text PRIMARY KEY)`)
        yield* DatabaseMigration.apply(db)
        expect(yield* db.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'`)).toEqual(
          { name: "session_v2" },
        )
      }),
    )
  })

  test("applies generic migrations once and records their order", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`CREATE TABLE session (id text PRIMARY KEY)`)
        const input = [
          {
            id: "first",
            up: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) =>
              tx.run(sql`CREATE TABLE applied (id text PRIMARY KEY)`),
          },
          {
            id: "second",
            up: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) =>
              tx.run(sql`INSERT INTO applied (id) VALUES ('second')`),
          },
        ]

        yield* DatabaseMigration.applyOnly(db, input)
        yield* DatabaseMigration.applyOnly(db, input)

        expect(yield* db.all(sql`SELECT id FROM applied`)).toEqual([{ id: "second" }])
        expect(yield* db.all(sql`SELECT id FROM migration ORDER BY time_completed, id`)).toEqual([
          { id: "first" },
          { id: "second" },
        ])
      }),
    )
  })

  test("preserves previous V2 state through the current migration lineage", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`PRAGMA foreign_keys = ON`)
        yield* db.run(sql`CREATE TABLE migration (id text PRIMARY KEY, time_completed integer NOT NULL)`)
        yield* db.run(sql`
          INSERT INTO migration (id, time_completed)
          VALUES ('20260730195856_optional_session_title', 1)
        `)
        yield* db.run(sql`CREATE TABLE project (id text PRIMARY KEY)`)
        yield* db.run(sql`
          CREATE TABLE project_directory (
            project_id text NOT NULL,
            directory text NOT NULL,
            type text,
            strategy text,
            time_created integer NOT NULL,
            PRIMARY KEY (project_id, directory)
          )
        `)
        yield* db.run(sql`
          CREATE TABLE workspace (
            id text PRIMARY KEY,
            type text NOT NULL,
            name text NOT NULL,
            project_id text NOT NULL,
            time_used integer NOT NULL
          )
        `)
        yield* db.run(sql`
          CREATE TABLE session (
            id text PRIMARY KEY,
            project_id text NOT NULL REFERENCES project(id) ON DELETE CASCADE,
            workspace_id text,
            parent_id text,
            time_suspended integer
          )
        `)
        yield* db.run(sql`CREATE INDEX session_project_idx ON session (project_id)`)
        yield* db.run(sql`CREATE INDEX session_workspace_idx ON session (workspace_id)`)
        yield* db.run(sql`CREATE INDEX session_parent_idx ON session (parent_id)`)
        yield* db.run(
          sql`CREATE INDEX session_time_suspended_idx ON session (time_suspended) WHERE "session"."time_suspended" IS NOT NULL`,
        )
        yield* db.run(sql`
          CREATE TABLE session_message (
            id text PRIMARY KEY,
            session_id text NOT NULL REFERENCES session(id) ON DELETE CASCADE,
            data text NOT NULL
          )
        `)
        yield* db.run(sql`CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL)`)
        yield* db.run(sql`
          CREATE TABLE session_pending (
            id text PRIMARY KEY,
            session_id text NOT NULL REFERENCES session(id) ON DELETE CASCADE
          )
        `)
        yield* db.run(sql`CREATE TABLE event_sequence (aggregate_id text PRIMARY KEY, seq integer NOT NULL)`)
        yield* db.run(sql`
          CREATE TABLE event (
            id text PRIMARY KEY,
            aggregate_id text NOT NULL REFERENCES event_sequence(aggregate_id) ON DELETE CASCADE,
            seq integer NOT NULL,
            created integer NOT NULL,
            type text NOT NULL,
            data text NOT NULL
          )
        `)
        yield* db.run(sql`CREATE TABLE data_migration (name text PRIMARY KEY)`)
        yield* db.run(sql`INSERT INTO project VALUES ('project')`)
        yield* db.run(sql`INSERT INTO project_directory VALUES ('project', '/repo', 'main', NULL, 1)`)
        yield* db.run(sql`INSERT INTO session VALUES ('session', 'project', NULL, NULL, NULL)`)
        yield* db.run(sql`INSERT INTO session_message VALUES ('message', 'session', '{"text":"preserved"}')`)
        yield* db.run(sql`INSERT INTO session_pending VALUES ('pending', 'session')`)
        yield* db.run(sql`INSERT INTO event_sequence VALUES ('session', 41)`)
        yield* db.run(sql`INSERT INTO event VALUES ('event', 'session', 41, 1, 'session.text.ended.1', '{}')`)

        yield* DatabaseMigration.applyOnly(db, [
          previousV2Migration,
          workspaceMigration,
          executionClaimsMigration,
          sessionInboxMigration,
          worktreeMigration,
        ])

        expect(yield* db.get(sql`SELECT id, resume_attempts FROM session_v2`)).toEqual({
          id: "session",
          resume_attempts: 0,
        })
        expect(yield* db.get(sql`SELECT id, data FROM session_message`)).toEqual({
          id: "message",
          data: '{"text":"preserved"}',
        })
        expect(yield* db.get(sql`SELECT id FROM session_pending`)).toEqual({ id: "pending" })
        expect(yield* db.get(sql`SELECT seq FROM event_sequence`)).toEqual({ seq: 41 })
        expect(yield* db.get(sql`SELECT id, seq FROM event`)).toEqual({ id: "event", seq: 41 })
        expect(
          yield* db.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session'`),
        ).toBeUndefined()
        expect(yield* db.get(sql`SELECT directory FROM worktree`)).toEqual({ directory: "/repo" })
        expect(yield* db.all<{ table: string }>(sql`PRAGMA foreign_key_list(session_message)`)).toContainEqual(
          expect.objectContaining({ table: "session_v2" }),
        )
        expect(yield* db.all<{ table: string }>(sql`PRAGMA foreign_key_list(session_pending)`)).toContainEqual(
          expect.objectContaining({ table: "session_v2" }),
        )
      }),
    )
  })

  test("rejects previous V2 databases with V1-only session history", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`CREATE TABLE migration (id text PRIMARY KEY, time_completed integer NOT NULL)`)
        yield* db.run(sql`
          INSERT INTO migration (id, time_completed)
          VALUES ('20260730195856_optional_session_title', 1)
        `)
        yield* db.run(sql`CREATE TABLE session (id text PRIMARY KEY)`)
        yield* db.run(sql`CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL)`)
        yield* db.run(sql`CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL)`)
        yield* db.run(sql`INSERT INTO session VALUES ('session')`)
        yield* db.run(sql`INSERT INTO message VALUES ('message', 'session')`)

        expect((yield* Effect.exit(DatabaseMigration.applyOnly(db, [previousV2Migration])))._tag).toBe("Failure")
        expect(yield* db.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session'`)).toEqual({
          name: "session",
        })
        expect(yield* db.get(sql`SELECT id FROM migration WHERE id = ${previousV2Migration.id}`)).toBeUndefined()
      }),
    )
  })

  test("copies project directories into worktrees without removing the old table", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`CREATE TABLE project (id text PRIMARY KEY)`)
        yield* db.run(
          sql`CREATE TABLE project_directory (project_id text NOT NULL, directory text NOT NULL, type text, strategy text, time_created integer NOT NULL, PRIMARY KEY (project_id, directory))`,
        )
        yield* db.run(
          sql`INSERT INTO project_directory (project_id, directory, type, strategy, time_created) VALUES ('project', '/root', 'main', NULL, 1), ('project', '/legacy', 'git_worktree', NULL, 2), ('project', '/strategy', NULL, 'git_worktree', 3), ('project', '/custom', NULL, 'acme/snapshot', 4)`,
        )

        yield* DatabaseMigration.applyOnly(db, [worktreeMigration])

        expect(yield* db.all(sql`SELECT directory, strategy FROM worktree ORDER BY directory`)).toEqual([
          { directory: "/custom", strategy: "acme/snapshot" },
          { directory: "/legacy", strategy: "git" },
          { directory: "/root", strategy: null },
          { directory: "/strategy", strategy: "git" },
        ])
        expect(yield* db.get(sql`SELECT count(*) AS count FROM project_directory`)).toEqual({ count: 4 })
      }),
    )
  })

  test("retains schedules without converting even eligible rows to automations", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(
          sql`CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, directory text NOT NULL)`,
        )
        yield* db.run(sql`INSERT INTO session_v2 VALUES ('ses_1', 'prj_1', '/repo')`)
        yield* DatabaseMigration.applyOnly(db, [scheduleMigration, scheduleChecksMigration])
        const insert = (
          id: string,
          when: string,
          extra: { status?: string; check?: string; remaining?: number; name?: string } = {},
        ) =>
          db.run(sql`
            INSERT INTO schedule (id, session_id, name, action, "when", tz, status, next_due_at, remaining_runs, "check", run_count, last_message_id, time_created, time_updated)
            VALUES (${id}, 'ses_1', ${extra.name ?? null}, '{"type":"prompt","prompt":"check the build"}', ${when}, 'UTC', ${extra.status ?? "active"}, 60000, ${extra.remaining ?? null}, ${extra.check ?? null}, 2, ${`msg_${id}_2`}, 1, 2)
          `)
        yield* insert("sch_cron", '{"type":"cron","cron":"0 9 * * *"}', { name: "morning" })
        yield* insert("sch_in", '{"type":"in","in":"1 minute"}', { status: "paused" })
        yield* insert("sch_gated", '{"type":"every","every":"1 minute"}', {
          check: '{"mode":"if","condition":{"type":"shell","run":"true"}}',
        })
        yield* insert("sch_counted", '{"type":"every","every":"1 minute"}', { remaining: 2 })
        yield* insert("sch_done", '{"type":"every","every":"1 minute"}', { status: "done" })

        yield* DatabaseMigration.applyOnly(db, [automationMigration, automationEventPosition, automationActiveIndex])

        expect(yield* db.all(sql`SELECT id, event_position FROM automation`)).toEqual([])
        expect(yield* db.all(sql`SELECT id, status, remaining_runs FROM schedule ORDER BY id`)).toEqual([
          { id: "sch_counted", status: "active", remaining_runs: 2 },
          { id: "sch_cron", status: "active", remaining_runs: null },
          { id: "sch_done", status: "done", remaining_runs: null },
          { id: "sch_gated", status: "active", remaining_runs: null },
          { id: "sch_in", status: "paused", remaining_runs: null },
        ])
        expect(
          yield* db.all(
            sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'schedule_%' ORDER BY name`,
          ),
        ).toEqual([{ name: "schedule_due_idx" }, { name: "schedule_session_idx" }])
      }),
    )
  })

  test("moves artifact KV records to the artifact table and leaves every other key", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(
          sql`CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL)`,
        )
        const record = (id: string, provider: string, sessionID?: string) =>
          JSON.stringify({
            info: {
              id,
              provider,
              ...(sessionID ? { sessionID } : {}),
              title: `${provider} page`,
              entry: "index.html",
              url: `https://${provider}.example.test/${id}/`,
              time: { created: 100, updated: 200 },
            },
            directory: "/repo",
            projectID: "prj_1",
          })
        const keys = {
          "artifact:item:art_console": record("art_console", "console", "ses_1"),
          "artifact:item:art_local": record("art_local", "local"),
          "artifact:item:art_plugin": record("art_plugin", "cloudflare"),
          // `LIKE 'artifact:item:%'` would take these: `_` matches any character, and `;` sorts right after `:`.
          "artifact:itemXart_lookalike": "{}",
          "artifact:item;": "{}",
          "plugin:0063:artifact-slug:art_console": JSON.stringify("console-page-onsole"),
        }
        yield* Effect.forEach(Object.entries(keys), ([key, value]) =>
          db.run(sql`INSERT INTO kv VALUES (${key}, ${value}, 1, 1)`),
        )

        yield* DatabaseMigration.applyOnly(db, [artifactMigration])

        expect(
          yield* db.all(
            sql`SELECT id, project_id, session_id, directory, provider, title, entry, url, time_created, time_updated FROM artifact ORDER BY id`,
          ),
        ).toEqual(
          (
            [
              ["art_console", "console", "ses_1"],
              ["art_local", "local", null],
              ["art_plugin", "cloudflare", null],
            ] as const
          ).map(([id, provider, sessionID]) => ({
            id,
            project_id: "prj_1",
            session_id: sessionID,
            directory: "/repo",
            provider,
            title: `${provider} page`,
            entry: "index.html",
            url: `https://${provider}.example.test/${id}/`,
            time_created: 100,
            time_updated: 200,
          })),
        )
        expect(yield* db.all(sql`SELECT key FROM kv ORDER BY key`)).toEqual([
          { key: "artifact:item;" },
          { key: "artifact:itemXart_lookalike" },
          { key: "plugin:0063:artifact-slug:art_console" },
        ])

        // Console's and local artifacts get the audience they had; another plugin's stays unknown.
        yield* DatabaseMigration.applyOnly(db, [artifactProviderMigration])
        expect(
          yield* db.all(sql`SELECT id, visibility, destination, manifest, receipt FROM artifact ORDER BY id`),
        ).toEqual(
          (
            [
              ["art_console", "private", null],
              ["art_local", "local", "local"],
              ["art_plugin", null, null],
            ] as const
          ).map(([id, visibility, destination]) => ({
            id,
            visibility,
            destination,
            manifest: '{"spa":false,"bindings":[],"crons":[]}',
            receipt: null,
          })),
        )
      }),
    )
  })

  test("imports legacy JSON credentials without changing the source file or existing credentials", async () => {
    await using tmp = await tmpdir()
    const source = path.join(tmp.path, "auth.json")
    const content = JSON.stringify({
      openai: { type: "oauth", refresh: "refresh", access: "access", expires: 123, accountId: "account" },
      anthropic: { type: "api", key: "legacy-key", metadata: { region: "us" } },
      google: { type: "api", key: "google-key", metadata: { region: "us" } },
      "github-copilot": { type: "oauth", refresh: "refresh", access: "access", expires: 123 },
      "custom-provider": { type: "api", key: "custom-key" },
      "https://example.com/": { type: "wellknown", key: "TOKEN", token: "wellknown-key" },
      invalid: { type: "unknown" },
    })

    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)
        yield* Effect.promise(() => Bun.write(source, content))
        const now = Date.now()
        yield* db.run(sql`
          INSERT INTO credential (id, integration_id, label, value, time_created, time_updated)
          VALUES ('existing', 'anthropic', 'Existing', ${JSON.stringify({ type: "key", key: "current-key" })}, ${now}, ${now})
        `)

        yield* db.run(sql`DELETE FROM migration WHERE id = ${legacyCredentialsMigration.id}`)
        yield* DatabaseMigration.applyOnly(db, [legacyCredentialsMigration])
        yield* DatabaseMigration.applyOnly(db, [legacyCredentialsMigration])

        expect(yield* db.all(sql`SELECT integration_id, label, value FROM credential ORDER BY integration_id`)).toEqual(
          [
            {
              integration_id: "anthropic",
              label: "Existing",
              value: JSON.stringify({ type: "key", key: "current-key" }),
            },
            {
              integration_id: "custom-provider",
              label: "API key",
              value: JSON.stringify({ type: "key", key: "custom-key" }),
            },
            {
              integration_id: "github-copilot",
              label: "OAuth",
              value: JSON.stringify({
                type: "oauth",
                methodID: "device",
                refresh: "refresh",
                access: "access",
                expires: 123,
              }),
            },
            {
              integration_id: "google",
              label: "API key",
              value: JSON.stringify({ type: "key", key: "google-key", metadata: { region: "us" } }),
            },
            {
              integration_id: "https://example.com",
              label: "API key",
              value: JSON.stringify({ type: "key", key: "wellknown-key" }),
            },
            {
              integration_id: "openai",
              label: "OAuth",
              value: JSON.stringify({
                type: "oauth",
                methodID: "chatgpt-browser",
                refresh: "refresh",
                access: "access",
                expires: 123,
                metadata: { accountID: "account" },
              }),
            },
          ],
        )
        expect(yield* db.get(sql`SELECT value FROM kv WHERE key = 'wellknown:sources'`)).toEqual({
          value: JSON.stringify(["https://example.com"]),
        })
      }),
      Global.make({ data: tmp.path }),
    )

    expect(await Bun.file(source).text()).toBe(content)
  })

  test("imports legacy credentials when bootstrapping a fresh database", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, "auth.json"),
      JSON.stringify({ openai: { type: "oauth", refresh: "refresh", access: "access", expires: 123 } }),
    )

    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)

        expect(yield* db.all(sql`SELECT integration_id, label FROM credential`)).toEqual([
          { integration_id: "openai", label: "OAuth" },
        ])
      }),
      Global.make({ data: tmp.path }),
    )
  })

  test("leaves legacy credentials out of in-memory databases", async () => {
    await using tmp = await tmpdir()
    await Bun.write(
      path.join(tmp.path, "auth.json"),
      JSON.stringify({ openai: { type: "oauth", refresh: "refresh", access: "access", expires: 123 } }),
    )

    const rows = await Effect.runPromise(
      Database.Service.use((database) => database.db.all(sql`SELECT id FROM credential`)).pipe(
        Effect.provide(Database.layer({ path: ":memory:" })),
        Effect.provideService(Global.Service, Global.make({ data: tmp.path })),
      ),
    )
    expect(rows).toEqual([])
  })

  test("bootstraps a fresh database when the legacy credential file is malformed", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "auth.json"), "not json")

    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)

        expect(yield* db.all(sql`SELECT id FROM credential`)).toEqual([])
      }),
      Global.make({ data: tmp.path }),
    )
  })

  test("skips legacy credential import when the source file is absent", async () => {
    await using tmp = await tmpdir()

    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)
        yield* db.run(sql`DELETE FROM migration WHERE id = ${legacyCredentialsMigration.id}`)
        yield* DatabaseMigration.applyOnly(db, [legacyCredentialsMigration])

        expect(yield* db.all(sql`SELECT id FROM credential`)).toEqual([])
      }),
      Global.make({ data: tmp.path }),
    )
  })

  test("moves Azure CLI connections saved as OAuth credentials to external credentials", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)
        const now = Date.now()
        const oauth = { type: "oauth", methodID: "azure-cli", access: "token", refresh: "azure-cli", expires: 123 }
        yield* db.run(sql`
          INSERT INTO credential (id, integration_id, label, value, time_created, time_updated) VALUES
            ('cli', 'azure', 'Azure CLI', ${JSON.stringify({ ...oauth, metadata: { resourceName: "my-models" } })}, ${now}, ${now}),
            ('cli-configured', 'azure', 'Azure CLI', ${JSON.stringify(oauth)}, ${now}, ${now}),
            ('key', 'azure', 'API key', ${JSON.stringify({ type: "key", key: "secret" })}, ${now}, ${now}),
            ('other', 'openai', 'OAuth', ${JSON.stringify(oauth)}, ${now}, ${now})
        `)

        yield* db.run(sql`DELETE FROM migration WHERE id = ${azureCliCredentialMigration.id}`)
        yield* DatabaseMigration.applyOnly(db, [azureCliCredentialMigration])

        expect(yield* db.all(sql`SELECT id, value FROM credential ORDER BY id`)).toEqual([
          {
            id: "cli",
            value: JSON.stringify({ type: "external", methodID: "azure-cli", metadata: { resourceName: "my-models" } }),
          },
          { id: "cli-configured", value: JSON.stringify({ type: "external", methodID: "azure-cli" }) },
          { id: "key", value: JSON.stringify({ type: "key", key: "secret" }) },
          { id: "other", value: JSON.stringify(oauth) },
        ])
      }),
    )
  })

  test("rolls back a failed migration without recording it", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`CREATE TABLE session (id text PRIMARY KEY)`)
        const migration = {
          id: "failing",
          up: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) =>
            Effect.gen(function* () {
              yield* tx.run(sql`CREATE TABLE rolled_back (id text PRIMARY KEY)`)
              yield* Effect.fail(new Error("stop"))
            }),
        }

        expect((yield* Effect.exit(DatabaseMigration.applyOnly(db, [migration])))._tag).toBe("Failure")
        expect(
          yield* db.get(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rolled_back'`),
        ).toBeUndefined()
        expect(yield* db.get(sql`SELECT id FROM migration WHERE id = 'failing'`)).toBeUndefined()
      }),
    )
  })

  test("suspends foreign keys outside migrations that rebuild referenced tables", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(sql`PRAGMA foreign_keys = ON`)
        yield* db.run(sql`CREATE TABLE session (id text PRIMARY KEY, title text NOT NULL)`)
        yield* db.run(
          sql`CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL REFERENCES session(id) ON DELETE CASCADE)`,
        )
        yield* db.run(sql`INSERT INTO session VALUES ('session', 'title')`)
        yield* db.run(sql`INSERT INTO message VALUES ('message', 'session')`)

        yield* DatabaseMigration.applyOnly(db, [
          {
            id: "rebuild",
            foreignKeys: false,
            up: (tx) =>
              Effect.gen(function* () {
                yield* tx.run(sql`CREATE TABLE next_session (id text PRIMARY KEY, title text)`)
                yield* tx.run(sql`INSERT INTO next_session SELECT * FROM session`)
                yield* tx.run(sql`DROP TABLE session`)
                yield* tx.run(sql`ALTER TABLE next_session RENAME TO session`)
              }),
          },
        ])

        expect(yield* db.get(sql`SELECT id FROM message`)).toEqual({ id: "message" })
        expect(yield* db.get<{ foreign_keys: number }>(sql`PRAGMA foreign_keys`)).toEqual({ foreign_keys: 1 })
      }),
    )
  })

  test("imports an existing Drizzle migration journal once", async () => {
    await run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* db.run(
          sql`CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)`,
        )
        yield* db.run(sql`
          INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at)
          VALUES ('hash', 1, 'legacy', ${new Date().toISOString()})
        `)

        yield* DatabaseMigration.applyOnly(db, [])
        expect(yield* db.all(sql`SELECT id FROM migration`)).toEqual([{ id: "legacy" }])

        yield* db.run(sql`INSERT INTO migration (id, time_completed) VALUES ('existing', 1)`)
        yield* db.run(sql`UPDATE __drizzle_migrations SET name = 'ignored'`)
        yield* DatabaseMigration.applyOnly(db, [])
        expect(yield* db.all(sql`SELECT id FROM migration ORDER BY id`)).toEqual([{ id: "existing" }, { id: "legacy" }])
      }),
    )
  })
})
