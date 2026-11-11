export * as Sqlite from "./sqlite.js"

import { Context, Effect, References, Semaphore, Stream } from "effect"
import { identity } from "effect/Function"
import { SqlClient, Statement } from "effect/sql"
import type { Connection } from "effect/sql/SqlConnection"
import type { SqlError } from "effect/sql/SqlError"
import { DatabaseDiagnostics } from "./diagnostics.js"

export class Native extends Context.Service<Native, unknown>()("@opencode/core/database/SqliteNative") {}

export interface ClientConfig {
  readonly spanAttributes?: Record<string, unknown>
  readonly transformResultNames?: (str: string) => string
  readonly transformQueryNames?: (str: string) => string
}

type Run = (
  query: string,
  params?: ReadonlyArray<unknown>,
) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, SqlError>

type RunValues = (
  query: string,
  params?: ReadonlyArray<unknown>,
) => Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError>

export const makeConnection = <Extensions extends object>(run: Run, runValues: RunValues, extensions: Extensions) =>
  identity<Connection & Extensions>({
    execute(query, params, transformRows) {
      return transformRows ? Effect.map(run(query, params), transformRows) : run(query, params)
    },
    executeRaw(query, params) {
      return run(query, params)
    },
    executeValues(query, params) {
      return runValues(query, params)
    },
    executeValuesUnprepared(query, params) {
      return runValues(query, params)
    },
    executeUnprepared(query, params, transformRows) {
      return this.execute(query, params, transformRows)
    },
    executeStream() {
      return Stream.die("executeStream not implemented")
    },
    ...extensions,
  })

export const makeClient = <
  Config extends ClientConfig,
  SqliteConnection extends Connection,
  const TypeId extends string,
  Extensions extends object,
>(
  options: Config,
  connection: SqliteConnection,
  typeId: TypeId,
  extensions: (
    borrow: <A, E, R>(
      use: (connection: SqliteConnection) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SqlError, R>,
  ) => Extensions,
) =>
  Effect.gen(function* () {
    const diagnostic = yield* Effect.acquireRelease(
      Effect.sync(() => DatabaseDiagnostics.diagnostics.register(typeId)),
      (diagnostic) => Effect.sync(() => diagnostic?.close()),
    )
    const observe = <A, E, R>(query: string, effect: Effect.Effect<A, E, R>) =>
      diagnostic
        ? Effect.suspend(() => {
            diagnostic.query(query)
            return effect.pipe(Effect.ensuring(Effect.sync(() => diagnostic.queryCompleted())))
          })
        : effect
    const observed = diagnostic
      ? {
          ...connection,
          execute: (...args: Parameters<Connection["execute"]>) => observe(args[0], connection.execute(...args)),
          executeRaw: (...args: Parameters<Connection["executeRaw"]>) =>
            observe(args[0], connection.executeRaw(...args)),
          executeValues: (...args: Parameters<Connection["executeValues"]>) =>
            observe(args[0], connection.executeValues(...args)),
          executeValuesUnprepared: (...args: Parameters<Connection["executeValuesUnprepared"]>) =>
            observe(args[0], connection.executeValuesUnprepared(...args)),
          executeUnprepared: (...args: Parameters<Connection["executeUnprepared"]>) =>
            observe(args[0], connection.executeUnprepared(...args)),
        }
      : connection
    const semaphore = yield* Semaphore.make(1)
    const access = SqlClient.makeSqliteAcquirers({ connection: Effect.succeed(observed), semaphore })
    const acquire = (mode: "query" | "reservation") =>
      diagnostic
        ? Effect.withFiber((fiber) => {
            const waiter = diagnostic.wait(fiber.id, mode)
            let acquired = false
            return access.acquirer.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  acquired = true
                  diagnostic.acquired(waiter)
                }),
              ),
              Effect.tap(() => Effect.addFinalizer(() => Effect.sync(() => diagnostic.released(waiter)))),
              Effect.onExit(() =>
                Effect.sync(() => {
                  if (!acquired) diagnostic.cancelled(waiter)
                }),
              ),
            )
          })
        : access.acquirer
    // Effect 4.0.6 can auto-yield after taking the permit, before registering its release.
    const acquirer = acquire("query").pipe(Effect.provideService(References.PreventSchedulerYield, true))
    const borrow = <A, E, R>(use: (connection: SqliteConnection) => Effect.Effect<A, E, R>) =>
      diagnostic
        ? Effect.withFiber((fiber) => {
            let acquired = false
            // Protect diagnostic registration and cleanup installation, not the actual borrow.
            return Effect.acquireUseRelease(
              Effect.sync(() => diagnostic.wait(fiber.id, "query")),
              (waiter) =>
                access.borrower(() => {
                  acquired = true
                  diagnostic.acquired(waiter)
                  return use(observed)
                }),
              (waiter) => Effect.sync(() => (acquired ? diagnostic.released(waiter) : diagnostic.cancelled(waiter))),
            )
          })
        : access.borrower(() => use(connection))
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined

    return Object.assign(
      yield* SqlClient.make({
        ...access,
        acquirer,
        borrower: borrow,
        transactionAcquirer: diagnostic
          ? acquire("reservation").pipe(Effect.provideService(References.PreventSchedulerYield, true))
          : acquirer,
        compiler: Statement.makeCompilerSqlite(options.transformQueryNames),
        releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
        driver: "sqlite",
        spanAttributes: [
          ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
          ["db.system.name", "sqlite"],
        ],
        transformRows,
      }),
      {
        [typeId]: typeId,
        config: options,
        ...extensions(borrow),
      },
    ) as SqlClient.SqlClient &
      Record<TypeId, TypeId> & {
        readonly config: Config
        readonly updateValues: never
      } & Extensions
  })
