import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { DatabaseCompatibility } from "./compatibility"
import { drizzle } from "drizzle-orm/bun-sqlite"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { identity } from "effect/Function"
import * as Layer from "effect/Layer"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as Reactivity from "effect/unstable/reactivity/Reactivity"
import * as Client from "effect/unstable/sql/SqlClient"
import type { Connection } from "effect/unstable/sql/SqlConnection"
import { classifySqliteError, SqlError } from "effect/unstable/sql/SqlError"
import * as Statement from "effect/unstable/sql/Statement"
import { Sqlite } from "./sqlite"
import { DatabaseDiagnostics } from "./diagnostics"
import { sqliteExecution } from "./sqlite-execution"

const ATTR_DB_SYSTEM_NAME = "db.system.name"

const TypeId = "~@opencode-ai/core/database/SqliteBun" as const
type TypeId = typeof TypeId

interface SqliteClient extends Client.SqlClient {
  readonly [TypeId]: TypeId
  readonly config: Config
  readonly export: Effect.Effect<Uint8Array, SqlError>
  readonly loadExtension: (path: string) => Effect.Effect<void, SqlError>
  readonly updateValues: never
}

interface Config {
  readonly filename: string
  readonly readonly?: boolean
  readonly create?: boolean
  readonly readwrite?: boolean
  readonly disableWAL?: boolean
  readonly spanAttributes?: Record<string, unknown>
  readonly transformResultNames?: (str: string) => string
  readonly transformQueryNames?: (str: string) => string
}

interface SqliteConnection extends Connection {
  readonly export: Effect.Effect<Uint8Array, SqlError>
  readonly loadExtension: (path: string) => Effect.Effect<void, SqlError>
}

const make = (options: Config) =>
  Effect.gen(function* () {
    const native = (yield* Sqlite.Native) as Database
    const tracker = DatabaseDiagnostics.diagnostics.enabled
      ? yield* Effect.acquireRelease(
          Effect.sync(() => DatabaseDiagnostics.diagnostics.register()),
          (tracker) => Effect.sync(() => tracker?.close()),
        )
      : undefined

    const compiler = Statement.makeCompilerSqlite(options.transformQueryNames)
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined

    const run = (query: string, params: ReadonlyArray<unknown> = []) =>
      Effect.withFiber<Array<Record<string, unknown>>, SqlError>((fiber) => {
        const finish = sqliteExecution?.start(query, "rows", fiber, tracker?.id)
        let executing = false
        let success = false
        try {
          const statement = native.query(query)
          // @ts-ignore bun-types missing safeIntegers method, fixed in https://github.com/oven-sh/bun/pull/26627
          statement.safeIntegers(Context.get(fiber.context, Client.SafeIntegers))
          executing = true
          const rows = (statement.all(...(params as any)) ?? []) as Array<Record<string, unknown>>
          success = true
          tracker?.query(query, fiber.id)
          return Effect.succeed(rows)
        } catch (cause) {
          // Preparation defects are not classified as execution errors.
          if (!executing) throw cause
          return Effect.fail(
            new SqlError({
              reason: classifySqliteError(cause, { message: "Failed to execute statement", operation: "execute" }),
            }),
          )
        } finally {
          finish?.(success)
        }
      })

    const runValues = (query: string, params: ReadonlyArray<unknown> = []) =>
      Effect.withFiber<Array<unknown[]>, SqlError>((fiber) => {
        const finish = sqliteExecution?.start(query, "values", fiber, tracker?.id)
        let executing = false
        let success = false
        try {
          const statement = native.query(query)
          // @ts-ignore bun-types missing safeIntegers method, fixed in https://github.com/oven-sh/bun/pull/26627
          statement.safeIntegers(Context.get(fiber.context, Client.SafeIntegers))
          executing = true
          const rows = (statement.values(...(params as any)) ?? []) as Array<unknown[]>
          success = true
          tracker?.query(query, fiber.id)
          return Effect.succeed(rows)
        } catch (cause) {
          if (!executing) throw cause
          return Effect.fail(
            new SqlError({
              reason: classifySqliteError(cause, { message: "Failed to execute statement", operation: "execute" }),
            }),
          )
        } finally {
          finish?.(success)
        }
      })

    const connection = identity<SqliteConnection>({
      execute(query, params, transformRows) {
        return transformRows ? Effect.map(run(query, params), transformRows) : run(query, params)
      },
      executeRaw(query, params) {
        return run(query, params)
      },
      executeValues(query, params) {
        return runValues(query, params)
      },
      executeUnprepared(query, params, transformRows) {
        return this.execute(query, params, transformRows)
      },
      executeStream() {
        return Stream.die("executeStream not implemented")
      },
      export: Effect.try({
        try: () => native.serialize(),
        catch: (cause) =>
          new SqlError({
            reason: classifySqliteError(cause, { message: "Failed to export database", operation: "export" }),
          }),
      }),
      loadExtension: (path) =>
        Effect.try({
          try: () => native.loadExtension(path),
          catch: (cause) =>
            new SqlError({
              reason: classifySqliteError(cause, { message: "Failed to load extension", operation: "loadExtension" }),
            }),
        }),
    })

    const semaphore = yield* Semaphore.make(1)
    const { acquirer, transactionAcquirer } = DatabaseDiagnostics.acquisitions(connection, semaphore, tracker)

    const client = Object.assign(
      (yield* Client.make({
        acquirer,
        compiler,
        transactionAcquirer,
        spanAttributes: [
          ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
          [ATTR_DB_SYSTEM_NAME, "sqlite"],
        ],
        transformRows,
      })) as SqliteClient,
      {
        [TypeId]: TypeId,
        config: options,
        export: Effect.flatMap(acquirer, (_) => _.export),
        loadExtension: (path: string) => Effect.flatMap(acquirer, (_) => _.loadExtension(path)),
      },
    )

    return client
  })

const nativeLayer = (config: Config) =>
  Layer.effect(
    Sqlite.Native,
    Effect.gen(function* () {
      if (!config.readonly && config.filename !== ":memory:" && existsSync(config.filename)) {
        const probe = new Database(config.filename, { readonly: true })
        try {
          DatabaseCompatibility.check(config.filename, (sql) =>
            sqliteExecution
              ? sqliteExecution.startup(sql, "compatibility", () => probe.query(sql).all())
              : probe.query(sql).all(),
          )
        } finally {
          probe.close()
        }
      }
      const native = new Database(config.filename, {
        readonly: config.readonly,
        readwrite: config.readonly ? false : (config.readwrite ?? true),
        create: config.readonly ? false : (config.create ?? true),
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => native.close()))
      if (config.disableWAL !== true) {
        const sql = "PRAGMA journal_mode = WAL;"
        if (sqliteExecution) sqliteExecution.startup(sql, "wal", () => native.run(sql))
        else native.run(sql)
      }
      return native
    }),
  )

const sqliteLayer = (config: Config) => Layer.effect(Client.SqlClient, make(config))

const drizzleLayer = Layer.effect(
  Sqlite.Drizzle,
  Effect.gen(function* () {
    return drizzle({ client: (yield* Sqlite.Native) as Database })
  }),
)

export const layer = (config: Config) => {
  const native = nativeLayer(config)
  return Layer.merge(native, Layer.merge(sqliteLayer(config), drizzleLayer).pipe(Layer.provide(native))).pipe(
    Layer.provide(Reactivity.layer),
  )
}
