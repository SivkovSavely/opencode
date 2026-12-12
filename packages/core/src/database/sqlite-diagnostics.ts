import { Context, Effect, Exit, Layer } from "effect"
import { SqlClient } from "effect/sql"
import type { Borrower, Connection } from "effect/sql/SqlConnection"
import { DatabaseDiagnostics } from "./diagnostics.js"
import { captureSqlite } from "./sqlite-execution.js"

type Registration = NonNullable<ReturnType<typeof DatabaseDiagnostics.diagnostics.register>>
type Waiter = ReturnType<Registration["wait"]>

export function observeSqlite<I, Client extends SqlClient.SqlClient, E>(
  native: Layer.Layer<I | SqlClient.SqlClient, E>,
  service: Context.Service<I, Client>,
  readonly: boolean | undefined,
): Layer.Layer<I | SqlClient.SqlClient, E> {
  const diagnostics = DatabaseDiagnostics.diagnostics
  if (!captureSqlite && (readonly || !diagnostics.enabled)) return native
  return Layer.effectContext(
    Effect.gen(function* () {
      const client = yield* service
      const registration = yield* Effect.acquireRelease(
        Effect.sync(() => (readonly ? undefined : diagnostics.register(client.driver))),
        (registration) => Effect.sync(() => registration?.close()),
      )
      if (captureSqlite) {
        // Both drivers share one connection for statements and internal transaction SQL.
        // Decorate it once before publishing the client, releasing the lease immediately.
        yield* client.reserve.pipe(
          Effect.map((connection) => captureSqlite?.(connection, registration?.id)),
          Effect.scoped,
          Effect.ignore,
        )
      }
      const observed = registration?.tracked ? observeClient(client, registration) : client
      return Context.make(service, observed).pipe(Context.add(SqlClient.SqlClient, observed))
    }),
  ).pipe(Layer.provide(native))
}

function observeClient<Client extends SqlClient.SqlClient>(client: Client, registration: Registration): Client {
  const statement = <A, E, R>(sql: string, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      let started = false
      return Effect.onExit(
        Effect.suspend(() => {
          started = true
          registration.query(sql)
          return effect
        }),
        () => {
          if (started) registration.queryCompleted()
          return Effect.void
        },
      )
    })
  const connection = (native: Connection): Connection => ({
    ...native,
    execute: (sql, params, transform) => statement(sql, native.execute(sql, params, transform)),
    executeRaw: (sql, params) => statement(sql, native.executeRaw(sql, params)),
    executeValues: (sql, params) => statement(sql, native.executeValues(sql, params)),
    executeValuesUnprepared: (sql, params) => statement(sql, native.executeValuesUnprepared(sql, params)),
    executeUnprepared: (sql, params, transform) => statement(sql, native.executeUnprepared(sql, params, transform)),
  })

  // Effect 4.1 SQLite statements use this native borrower for every non-stream variant. Decorate
  // the fresh statement's handoff, not its semaphore or SQL execution path. If Effect changes the
  // representation, leave the statement untouched. SQLite's native stream is unsupported.
  function observeStatement<A>(value: A): A {
    if (!hasBorrower(value)) return value
    const borrow = value.borrower
    const borrower: Borrower = (use) =>
      Effect.withFiber((fiber) => {
        if (Context.getOption(fiber.context, client.transactionService)._tag === "Some")
          return borrow((native) => use(connection(native)))
        let waiter: Waiter
        let acquired = false
        return Effect.onExit(
          Effect.suspend(() => {
            waiter = registration.wait(fiber.id, "query")
            return borrow((native) => {
              acquired = true
              registration.acquired(waiter)
              return use(connection(native))
            })
          }),
          () => {
            if (acquired) registration.released(waiter)
            else registration.cancelled(waiter)
            return Effect.void
          },
        )
      })
    value.borrower = borrower
    return value
  }

  const reserve = Effect.withFiber((fiber) => {
    let waiter: Waiter
    return Effect.onExit(
      Effect.suspend(() => {
        waiter = registration.wait(fiber.id, "reservation")
        return client.reserve
      }),
      (exit) => {
        if (Exit.isSuccess(exit)) {
          registration.acquired(waiter)
          return Effect.addFinalizer(() => Effect.sync(() => registration.released(waiter)))
        }
        registration.cancelled(waiter)
        return Effect.void
      },
    ).pipe(Effect.map(connection))
  })

  const withTransaction: SqlClient.SqlClient["withTransaction"] = (effect) =>
    Effect.withFiber((fiber) => {
      const nested = Context.getOption(fiber.context, client.transactionService)._tag === "Some"
      let waiter: Waiter
      let entered = false
      const body = Effect.onExit(
        Effect.suspend(() => {
          entered = true
          registration.transactionBody(1)
          if (!nested) registration.acquired(waiter)
          return effect
        }),
        () => {
          if (entered) {
            registration.transactionBody(-1)
            if (!nested) registration.released(waiter)
          }
          return Effect.void
        },
      )
      if (nested) return client.withTransaction(body)
      // The public transaction handoff is its callback, not BEGIN/COMMIT or afterCommit. Report
      // that window only; the native client keeps the lease and runs its own cleanup and hooks.
      return Effect.onExit(
        Effect.suspend(() => {
          waiter = registration.wait(fiber.id, "reservation")
          return client.withTransaction(body)
        }),
        () => {
          if (!entered) registration.cancelled(waiter)
          return Effect.void
        },
      )
    })

  const wrap = <T extends SqlClient.SqlClient>(target: T): T =>
    new Proxy(target, {
      // oxlint-disable-next-line no-restricted-globals -- Forward the overloaded SQL constructor unchanged.
      apply: (target, receiver, args) => observeStatement(Reflect.apply(target, receiver, args)),
      get(target, key, receiver) {
        if (key === "unsafe")
          return (sql: string, params?: ReadonlyArray<unknown>) => observeStatement(target.unsafe(sql, params))
        if (key === "safe") return receiver
        if (key === "reserve") return reserve
        if (key === "withTransaction") return withTransaction
        if (key === "withoutTransforms")
          return () => {
            const untransformed = target.withoutTransforms()
            return untransformed === target ? receiver : wrap(untransformed)
          }
        // oxlint-disable-next-line no-restricted-globals -- Preserve receiver-aware proxy forwarding.
        return Reflect.get(target, key, receiver)
      },
    })
  return wrap(client)
}

function hasBorrower(value: unknown): value is { borrower: Borrower } {
  if (typeof value !== "object" || value === null) return false
  const borrower = Object.getOwnPropertyDescriptor(value, "borrower")
  return borrower?.writable === true && typeof borrower.value === "function"
}
