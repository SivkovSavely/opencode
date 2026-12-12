export * as DatabaseCompatibility from "./compatibility.js"

import { statSync } from "node:fs"
import { Cause, Effect, Exit, Layer, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { migrations } from "./migration.gen.js"
import type { DatabaseMigration } from "./migration.js"

const previousV2 = "20260730195856_optional_session_title"
const splitV2 = "20260804233008_loose_psylocke"
const workspaceFields = "20260303231226_add_workspace_fields"
const workspaceName = "20260410174513_workspace-name"
const workspaceDomain = "20260808023530_workspace_domain"
const workspaceBinding = "20260823191254_nullable_workspace_binding"
const sharedTip = "20261030054400_job"
const foundation = "20261114144445_recurring_schedule_foundation"
const automation = "20261116043204_automation"
const automationEventPosition = "20261116181958_automation_event_position"
const space = "20261123115523_space"
const artifact = "20261125001949_artifact"
const artifactProvider = "20261125002931_artifact-provider"
const repl = "20261206024613_codemode_repl"
const childReport = "20261211154827_deleted_child_report"
// 0fbe489e35 removed these migrations, but supported native V2 journals retain their IDs.
const retiredV2 = new Set([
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
  previousV2,
])

// Selected table lifecycles from this release's migrations, not the V1 successor's stages.
// Legacy tables may survive a native upgrade but are absent from fresh V2 bootstrap.
const stages: { id: string; add?: string[]; remove?: string[] }[] = [
  {
    id: "20260127222353_familiar_lady_ursula",
    add: ["project", "session", "message", "part", "permission", "todo", "session_share"],
  },
  { id: "20260213144116_wakeful_the_professor", add: ["control_account"] },
  { id: "20260225215848_workspace", add: ["workspace"] },
  { id: "20260228203230_blue_harpoon", add: ["account", "account_state"] },
  { id: "20260323234822_events", add: ["event", "event_sequence"] },
  { id: "20260413175956_chief_energizer", add: ["session_entry"] },
  { id: "20260427172553_slow_nightmare", add: ["session_message"], remove: ["session_entry"] },
  { id: "20260511000411_data_migration_state", add: ["data_migration"] },
  { id: "20260601202201_amazing_prowler", remove: ["permission"] },
  { id: "20260602002951_lowly_union_jack", add: ["permission"] },
  { id: "20260602182828_add_project_directories", add: ["project_directory"] },
  { id: "20260603141458_session_input_inbox", add: ["session_input"] },
  { id: "20260605003541_add_session_context_snapshot", add: ["session_context_epoch"] },
  { id: "20260611035744_credential", add: ["credential"] },
  {
    id: splitV2,
    add: ["session_v2", "session_pending", "kv", "instruction_blob", "instruction_entry", "instruction_state"],
    remove: [
      "session",
      "message",
      "part",
      "todo",
      "session_share",
      "data_migration",
      "session_input",
      "session_context_epoch",
    ],
  },
  { id: "20260812181746_session_inbox", add: ["session_inbox"] },
  { id: "20260812213948_worktree", add: ["worktree"] },
  { id: "20261025123711_blob", add: ["blob", "blob_ref"] },
  { id: "20261025154125_drop_session_pending", remove: ["session_pending"] },
  { id: "20261026223005_schedule", add: ["schedule"] },
  { id: "20261029002625_session_part", add: ["session_part"] },
  { id: "20261030054400_job", add: ["job"] },
  { id: "20261106021221_transcript_search", add: ["transcript_document", "transcript_state"] },
  {
    id: "20261108114611_session_queue",
    add: ["session_queue_control", "session_queue_decision", "session_queue_entry"],
  },
  { id: "20261108125551_queue_messages", add: ["session_queue_message"] },
  { id: "20261108133446_queue_legacy", add: ["session_queue_legacy_import"] },
  { id: "20261109010258_session_execution", add: ["session_execution", "session_execution_lineage"] },
  { id: "20261109012351_session_execution_tool", add: ["session_execution_tool"] },
  { id: "20261109022314_session_child_recovery", add: ["session_child"] },
  { id: "20261109033334_recovery_decision_provenance", add: ["session_execution_import", "session_recovery_decision"] },
  { id: "20261112030338_session_retirement", add: ["session_retirement", "session_retirement_member"] },
  { id: "20261112040341_retirement_coverage", add: ["session_retirement_coverage"] },
  { id: "20261112101954_managed_commands", add: ["managed_command", "managed_command_generation"] },
  { id: "20261112162425_historical_fence", add: ["historical_fence_identity", "historical_fence_evidence"] },
  { id: "20261112174537_session_prune", add: ["session_prune"] },
  { id: "20261112235943_managed_task", add: ["managed_task"] },
  { id: "20261113003352_managed_task_claim", add: ["managed_task_claim"] },
  { id: "20261113133253_managed_read_only", add: ["managed_read_only"] },
  { id: "20261114025056_event_import_receipt", add: ["event_import_receipt"] },
  { id: foundation, add: ["schedule_occurrence"] },
  { id: automation, add: ["automation"] },
  { id: "20261119211416_machine", add: ["machine"] },
  { id: space, add: ["space"] },
  { id: artifact, add: ["artifact"] },
  { id: "20261130201611_blob_catalog", add: ["blob_v2"] },
  { id: repl, add: ["codemode_repl_blob_ref", "codemode_repl_blob", "codemode_repl_session"] },
  { id: "20261209143635_add_env_secret", add: ["env_secret"] },
  { id: childReport, add: ["session_deleted_child_report"] },
]

// Build and close the probe in its own scope. A failed close must not replace the
// inspection failure, but a close failure after successful inspection still refuses admission.
export function preflight(filename: string, readonly: Layer.Layer<SqlClient.SqlClient>) {
  return Effect.gen(function* () {
    if (filename === ":memory:") return
    if (!(yield* Effect.sync(() => statSync(filename, { throwIfNoEntry: false })))) return
    yield* Effect.acquireUseRelease(
      Scope.make(),
      (scope) =>
        Layer.buildWithScope(readonly, scope).pipe(Effect.flatMap((context) => Effect.provideContext(check, context))),
      (scope, exit) => Scope.close(scope, exit).pipe(Exit.isFailure(exit) ? Effect.ignoreCause : Effect.orDie),
    )
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.die(new Error(`Cannot open database ${filename}: ${Cause.pretty(cause)}`, { cause })),
    ),
  )
}

// The caller owns a read-only connection, before writable open or pragma tuning.
export const check = Effect.gen(function* () {
  const client = yield* SqlClient.SqlClient
  const sql = client.withoutTransforms()
  yield* Effect.acquireUseRelease(
    sql`BEGIN`,
    () => inspect(sql),
    (_, exit) => (Exit.isFailure(exit) ? sql`ROLLBACK`.pipe(Effect.ignoreCause) : sql`COMMIT`.pipe(Effect.orDie)),
  )
})

// Injected storage cannot open a separate read-only connection and may not
// support transaction SQL. Probe only the stock schedule-loss lineage here.
export const checkScheduleLineage = Effect.gen(function* () {
  const client = yield* SqlClient.SqlClient
  const sql = client.withoutTransforms()
  const tables = new Set(
    (yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('migration', 'schedule', 'schedule_occurrence')
    `).map((row) => row.name),
  )
  if (!tables.has("migration") || !hasMissingForkSchedule(tables)) return
  const rows = yield* sql<{ id: string }>`SELECT id FROM migration WHERE id IN (${foundation}, ${automation})`
  requireRetainedSchedule(new Set(rows.map((row) => row.id)))
})

function inspect(sql: SqlClient.SqlClient) {
  return Effect.gen(function* () {
    const tables = new Set(
      (yield* sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => row.name),
    )
    if (tables.has("event")) {
      const encoded = yield* sql`SELECT 1 FROM event WHERE typeof(data) <> 'text' LIMIT 1`
      if (encoded.length > 0)
        return yield* Effect.die(
          new Error(
            "Database contains non-TEXT durable event payloads; a separately validated event-history migration is required",
          ),
        )
    }

    const completed = yield* journal(sql, tables)
    yield* Effect.sync(() => requireJournal(completed))
    if (completed.size === 0 && ![...tables].some((name) => !name.startsWith("sqlite_") && !name.startsWith("_"))) {
      yield* inspectForeignKeys(sql, tables, completed)
      return
    }
    if (!tables.has("session") && !tables.has("session_v2"))
      return yield* Effect.die(new Error("Database is not empty and has no session table"))
    if (completed.size === 0)
      return yield* Effect.die(new Error("Existing database has no supported migration journal"))
    yield* Effect.sync(() => requireTables(tables, completed))
    if (completed.has(space)) {
      const columns = yield* sql<{ name: string }>`
        SELECT m.name || '.' || c.name AS name FROM sqlite_master m, pragma_table_xinfo(m.name) c
        WHERE m.type = 'table' AND m.name IN ('artifact', 'blob_v2', 'session_inbox', 'codemode_repl_session')
      `
      const names = new Set(columns.map((column) => column.name))
      const metadata = "20261206082423_codemode_repl_metadata"
      for (const [id, fields, present = completed.has(id)] of [
        [artifactProvider, ["artifact.visibility", "artifact.destination", "artifact.manifest", "artifact.receipt"]],
        ["20261201211559_inbox_wake_on_restart", ["session_inbox.wake_on_restart"]],
        ["20261202041631_blob_hash", ["blob_v2.hash"]],
        [metadata, ["codemode_repl_session.metadata"]],
        [
          metadata,
          ["codemode_repl_session.mode_key", "codemode_repl_session.binding_names"],
          completed.has(repl) && !completed.has(metadata),
        ],
      ] as const) {
        const mismatch = fields.find((name) => names.has(name) !== present)
        if (mismatch) return yield* Effect.die(new Error(`Incompatible ${mismatch} column for migration ${id}`))
      }
    }
    if (usesDroppedScheduleBase(completed)) {
      const columns = yield* sql.unsafe<AutomationColumn>(automationColumnsSql)
      yield* Effect.sync(() => requireAutomationColumns(columns, completed))
    }

    if (tables.has("workspace")) yield* inspectWorkspace(sql, completed)
    yield* inspectForeignKeys(sql, tables, completed)
    if (completed.has(previousV2) && !completed.has(splitV2)) {
      // Match the pre-split V2 migration's refusal, without first changing the file.
      const history = yield* sql`
        SELECT 1 FROM message
        WHERE NOT EXISTS (
          SELECT 1 FROM session_message WHERE session_message.session_id = message.session_id
        ) LIMIT 1
      `
      if (history.length > 0)
        return yield* Effect.die(new Error("Previous V2 database contains V1-only session history"))
    }
  })
}

function requireJournal(completed: Set<string>) {
  const unknown = [...completed].find(
    (id) => !retiredV2.has(id) && !migrations.some((migration) => migration.id === id),
  )
  if (unknown !== undefined) throw new Error(`Unknown database migration ${unknown}`)
  const ids = migrations.map((migration) => migration.id)
  const last = ids.findLast((id) => completed.has(id))
  const through = completed.has(previousV2) && (!last || last < splitV2) ? ids[ids.indexOf(splitV2) - 1] : last
  if (!through) return
  // Stock and fork upgrades can each be interrupted. The fork shipped childReport
  // after both prefixes through space, but before any newer stock migrations.
  const fork = (id: string) => id > sharedTip && id < automation
  const forkTip = ids.findLast((id) => fork(id) && completed.has(id))
  const stockTip = ids.findLast((id) => id !== childReport && completed.has(id))
  const missing = ids.find((id) => {
    if (id > through || completed.has(id)) return false
    if (fork(id)) return through >= childReport || (forkTip !== undefined && id <= forkTip)
    if (id <= space) return true
    if (!stockTip || id > stockTip) return false
    // 2.4.6 inserted the artifact pair before 2.4.4's blob catalog. A 2.4.4/5
    // journal may lack either suffix of the pair until REPL is installed.
    if (id === artifact || id === artifactProvider) return completed.has(artifactProvider) || stockTip >= repl
    return true
  })
  if (missing) throw new Error(`Inconsistent migration journal: missing required earlier migration ${missing}`)
}

function requireTables(tables: Set<string>, completed: Set<string>) {
  const required = new Map<string, string>()
  stages
    .filter((stage) => completed.has(stage.id))
    .forEach((stage) => {
      stage.remove?.forEach((table) => required.delete(table))
      stage.add?.forEach((table) => required.set(table, stage.id))
    })
  if (usesDroppedScheduleBase(completed)) {
    // The already-shipped automation migration removed this table. It cannot coexist
    // with an unjournaled replacement; only the foundation may restore it.
    required.delete("schedule")
    if (tables.has("schedule")) throw new Error(`Unexpected schedule table before completed migration ${foundation}`)
  }
  if (completed.has(previousV2)) {
    // The retained pre-split V2 lineage had already retired these V1/projection tables.
    ;["part", "todo", "session_share", "data_migration", "session_input", "session_context_epoch"].forEach((table) =>
      required.delete(table),
    )
  }
  const missing = [...required].find(([table]) => !tables.has(table))
  if (missing?.[0] === "schedule" && hasMissingForkSchedule(tables)) requireRetainedSchedule(completed)
  if (missing) throw new Error(`Missing ${missing[0]} table after completed migration ${missing[1]}`)
  const introduced = new Map<string, string>()
  stages.forEach((stage) =>
    stage.add?.forEach((table) => {
      if (!introduced.has(table)) introduced.set(table, stage.id)
    }),
  )
  const premature = [...introduced].find(
    ([table, id]) =>
      tables.has(table) &&
      !completed.has(id) &&
      !(completed.has(previousV2) && id === splitV2 && table !== "session_v2"),
  )
  if (premature) throw new Error(`Unexpected ${premature[0]} table before completed migration ${premature[1]}`)
  const removed = stages
    .filter((stage) => completed.has(stage.id))
    .flatMap((stage) =>
      (stage.remove ?? [])
        .filter(
          (table) => !["session", "message", "part", "todo", "session_share"].includes(table) && !required.has(table),
        )
        .map((table) => ({ table, id: stage.id })),
    )
    .find((entry) => tables.has(entry.table))
  if (removed) throw new Error(`Unexpected ${removed.table} table after completed removal migration ${removed.id}`)
}

function hasMissingForkSchedule(tables: Set<string>) {
  return !tables.has("schedule") && tables.has("schedule_occurrence")
}

function requireRetainedSchedule(completed: Set<string>) {
  if (completed.has(foundation) && completed.has(automation))
    throw new Error(
      "Missing schedule table after recurring schedule foundation and automation migrations; stock automation migration may have converted and dropped fork schedules. Stop using this database and preserve a backup including any WAL and SHM files. Restore a backup from before the stock automation migration to recover schedules; contact support for help reconciling later changes. Do not create an empty schedule table.",
    )
}

function usesDroppedScheduleBase(completed: Set<string>) {
  return completed.has(automation) && !completed.has(foundation)
}

const automationColumnsSql = "SELECT name, type FROM pragma_table_xinfo('automation')"
type AutomationColumn = { name: string; type: string }

function requireAutomationColumns(columns: readonly AutomationColumn[], completed: Set<string>) {
  const text = [
    "id",
    "project_id",
    "session_id",
    "directory",
    "name",
    "trigger",
    "tz",
    "action",
    "status",
    "last_message_id",
    "last_outcome",
    "last_output",
    "state",
    ...(completed.has(automationEventPosition) ? ["event_position"] : []),
  ]
  const integer = [
    "next_due_at",
    "expires_at",
    "run_count",
    "failures",
    "last_run_at",
    "retry_at",
    "time_created",
    "time_updated",
  ]
  if (
    columns.length !== text.length + integer.length ||
    columns.some(
      ({ name, type }) =>
        type.toUpperCase() !== (text.includes(name) ? "TEXT" : integer.includes(name) ? "INTEGER" : undefined),
    )
  )
    throw new Error(`Incompatible automation columns for the recorded ${automation} lineage`)
}

// Recheck the journal and table lifecycle on the migration transaction itself. A
// missing table alone is not permission to rebuild it (including on injected clients).
export function requireDroppedScheduleBase(tx: DatabaseMigration.Transaction) {
  return Effect.gen(function* () {
    const tables = new Set(
      (yield* tx.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((row) => row.name),
    )
    const completed = currentJournal(yield* tx.all<JournalRow>(currentJournalSql))
    requireJournal(completed)
    requireTables(tables, completed)
    if (!usesDroppedScheduleBase(completed) || tables.has("schedule"))
      throw new Error(`Cannot restore missing schedule table without the recognized ${automation} lineage`)
    requireJournal(completed.add(foundation))
    requireAutomationColumns(yield* tx.all<AutomationColumn>(automationColumnsSql), completed)
  })
}

function inspectWorkspace(sql: SqlClient.SqlClient, completed: Set<string>) {
  return Effect.gen(function* () {
    const domain = completed.has(workspaceDomain)
    const named = completed.has(workspaceName)
    const fields = completed.has(workspaceFields)
    const nullable = completed.has(workspaceBinding)
    const stage = domain
      ? nullable
        ? workspaceBinding
        : workspaceDomain
      : named
        ? workspaceName
        : fields
          ? workspaceFields
          : "20260225215848_workspace"
    const next = domain ? workspaceBinding : named ? workspaceDomain : workspaceName
    const expected = domain
      ? ["id", "provider", "binding", "created_at", "last_used_at"]
      : fields
        ? [
            "id",
            "branch",
            "project_id",
            "type",
            "directory",
            "extra",
            ...(named ? ["name"] : []),
            ...(completed.has("20260507164347_add_workspace_time") ? ["time_used"] : []),
          ]
        : ["id", "branch", "project_id", "config"]
    const columns = yield* sql<{ name: string; type: string; required: number; pk: number; hidden: number }>`
      SELECT name, type, "notnull" AS required, pk, hidden FROM pragma_table_xinfo('workspace')
    `
    const extra = columns.find(
      (column) => !expected.includes(column.name) && !(fields && !named && column.name === "name"),
    )
    if (extra)
      return yield* Effect.die(
        new Error(`Unexpected workspace field ${extra.name} at migration ${stage}; cannot safely apply ${next}`),
      )
    const missing = expected.find((name) => !columns.some((column) => column.name === name))
    if (missing)
      return yield* Effect.die(new Error(`Missing workspace field ${missing} after completed migration ${stage}`))
    yield* Effect.forEach(columns, (column) => {
      const type = ["created_at", "last_used_at", "time_used"].includes(column.name) ? "INTEGER" : "TEXT"
      const required =
        ["provider", "created_at", "last_used_at", "project_id", "type", "config", "time_used"].includes(column.name) ||
        (column.name === "name" && named) ||
        (column.name === "binding" && !nullable)
      if (
        column.type.toUpperCase() !== type ||
        column.required !== Number(required) ||
        column.hidden !== 0 ||
        column.pk !== Number(column.name === "id")
      )
        return Effect.die(
          new Error(
            `Incompatible workspace field ${column.name} at migration ${stage}: expected ${type} ${required ? "NOT NULL" : "nullable"}, received ${JSON.stringify(column)}`,
          ),
        )
      return Effect.void
    })
  })
}

function inspectForeignKeys(sql: SqlClient.SqlClient, tables: Set<string>, completed: Set<string>) {
  return Effect.gen(function* () {
    const keys = yield* sql<{
      child: string
      id: number
      seq: number
      table: string
      from: string
      to: string | null
      on_update: string
      on_delete: string
    }>`
      SELECT m.name AS child, f.* FROM sqlite_master m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table'
    `
    const single = (key: (typeof keys)[number]) =>
      key.seq === 0 && keys.filter((other) => other.child === key.child && other.id === key.id).length === 1
    const cascading = (key: (typeof keys)[number]) =>
      single(key) &&
      key.to !== null &&
      identifier(key.to) === "id" &&
      key.on_delete === "CASCADE" &&
      key.on_update === "NO ACTION"
    if (tables.has("session_message")) {
      const session = completed.has(splitV2) ? "session_v2" : "session"
      const message = keys.filter((key) => identifier(key.child) === "session_message")
      if (
        message.length !== 1 ||
        !message.some(
          (key) => identifier(key.from) === "session_id" && identifier(key.table) === session && cascading(key),
        )
      )
        return yield* Effect.die(
          new Error(
            `Incompatible session_message foreign key: expected session_id -> ${session}(id) ON DELETE CASCADE ON UPDATE NO ACTION; received ${JSON.stringify(message)}`,
          ),
        )
    }
    const projectChildren = [
      "session",
      "session_v2",
      "permission",
      "workspace",
      "project_directory",
      "worktree",
      "env_secret",
    ]
    const unsupported = keys.find(
      (key) =>
        identifier(key.table) === "workspace" ||
        (identifier(key.table) === "project" &&
          (!projectChildren.includes(identifier(key.child)) ||
            identifier(key.from) !== "project_id" ||
            !cascading(key) ||
            (identifier(key.child) === "workspace" && completed.has(workspaceDomain)))),
    )
    if (unsupported)
      return yield* Effect.die(
        new Error(`Unsupported ${unsupported.table} child foreign key: ${JSON.stringify(unsupported)}`),
      )
    yield* Effect.forEach(
      projectChildren.filter(
        (child) => tables.has(child) && !(child === "workspace" && completed.has(workspaceDomain)),
      ),
      (child) => {
        const references = keys.filter(
          (key) =>
            identifier(key.child) === child &&
            (identifier(key.from) === "project_id" || identifier(key.table) === "project"),
        )
        if (
          references.length !== 1 ||
          !references.some(
            (key) => identifier(key.from) === "project_id" && identifier(key.table) === "project" && cascading(key),
          )
        )
          return Effect.die(
            new Error(
              `Incompatible ${child} project foreign key: expected project_id -> project(id) ON DELETE CASCADE ON UPDATE NO ACTION; received ${JSON.stringify(references)}`,
            ),
          )
        return Effect.void
      },
    )
  })
}

function identifier(value: string) {
  // SQLite folds ASCII identifiers, not Unicode case equivalents such as the Kelvin sign.
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}

const currentJournalSql = "SELECT id, typeof(id) AS id_type, typeof(time_completed) AS time_type FROM migration"
type JournalRow = { id: unknown; id_type: string; time_type: string }

function currentJournal(rows: readonly JournalRow[]) {
  const completed = new Set<string>()
  for (const row of rows) {
    const id = requireMigrationID(row.id, "migration")
    if (row.id_type !== "text" || row.time_type !== "integer" || completed.has(id))
      throw new Error(`Malformed migration journal entry ${id}`)
    completed.add(id)
  }
  return completed
}

function journal(sql: SqlClient.SqlClient, tables: Set<string>) {
  return Effect.gen(function* () {
    if (tables.has("migration")) {
      const columns = yield* sql<{ name: string; type: string }>`SELECT name, type FROM pragma_table_info('migration')`
      if (
        !columns.some((column) => column.name === "id" && column.type.toUpperCase() === "TEXT") ||
        !columns.some((column) => column.name === "time_completed" && column.type.toUpperCase() === "INTEGER")
      )
        return yield* Effect.die(
          new Error("Unsupported migration journal format: expected migration(id TEXT, time_completed INTEGER)"),
        )
      const current = yield* sql.unsafe<JournalRow>(currentJournalSql)
      if (current.length > 0) return currentJournal(current)
    }
    if (!tables.has("__drizzle_migrations")) return new Set<string>()
    const completed = yield* legacyJournal(sql)
    if (completed.has(automation))
      return yield* Effect.die(new Error(`Database with ${automation} requires the current migration journal`))
    return completed
  })
}

function legacyJournal(sql: SqlClient.SqlClient) {
  return Effect.gen(function* () {
    const columns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('__drizzle_migrations')`
    if (columns.some((column) => column.name === "name"))
      return new Set(
        (yield* sql<{ name: unknown }>`SELECT name FROM __drizzle_migrations`).map((row) =>
          requireMigrationID(row.name, "__drizzle_migrations"),
        ),
      )
    if (!columns.some((column) => column.name === "created_at"))
      return yield* Effect.die(
        new Error("Unsupported __drizzle_migrations journal format: expected name or created_at"),
      )

    const entries = yield* sql<{ created_at: unknown; prefix: string | null }>`
      SELECT created_at, strftime('%Y%m%d%H%M%S', created_at / 1000, 'unixepoch') AS prefix
      FROM __drizzle_migrations
    `
    return new Set(
      yield* Effect.forEach(entries, (entry) => {
        const migration = migrations.find((item) => item.id.startsWith(`${entry.prefix}_`))
        return migration
          ? Effect.succeed(migration.id)
          : Effect.die(new Error(`Legacy migration timestamp ${entry.created_at} does not match any known migration`))
      }),
    )
  })
}

function requireMigrationID(id: unknown, source: string) {
  if (typeof id !== "string" || id.length === 0)
    throw new Error(`Unsupported ${source} migration journal entry ${String(id)}`)
  return id
}
