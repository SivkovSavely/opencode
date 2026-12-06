export * as TranscriptSearchService from "./transcript-search-service"

import { Context, Effect, Layer, Schema, Scope } from "effect"
import { resolve } from "node:path"
import { Database } from "../database/database"
import { TranscriptSearch } from "./transcript-search"
import { executor, JobError, type Operation } from "./transcript-search-executor"

const make = Effect.gen(function* () {
  const { db, filename } = yield* Database.Service
  const scope = yield* Scope.Scope
  const supported = !!filename && filename !== ":memory:"
  if (supported) yield* TranscriptSearch.initialize(db)
  const log = yield* Effect.context<never>()
  const pool = executor(supported ? resolve(filename) : "", (fields) => {
    Effect.runSync(Effect.logDebug("transcript search job", fields).pipe(Effect.provide(log)))
  })
  yield* Effect.addFinalizer(() => Effect.promise(() => pool.close()))

  const decode = <A>(schema: Schema.Decoder<A>, result: unknown) =>
    Effect.gen(function* () {
      const invalid = Schema.decodeUnknownOption(Schema.Struct({ invalid: Schema.String }))(result)
      if (invalid._tag === "Some") return yield* new TranscriptSearch.InvalidQuery({ message: invalid.value.invalid })
      return yield* Schema.decodeUnknownEffect(Schema.Struct({ data: schema }))(result).pipe(
        Effect.map((out) => out.data),
        Effect.mapError(() => new JobError("failed")),
      )
    })
  const run = (operation: Operation) =>
    Effect.tryPromise({
      try: (signal) => pool.run(operation, signal),
      catch: (error) => (error instanceof JobError ? error : new JobError("failed")),
    })
  const status = () =>
    supported ? TranscriptSearch.read(db).status() : Effect.succeed({ ready: false, backfillCursor: "" })

  const search = Effect.fn("TranscriptSearch.isolatedSearch")(function* (input: typeof TranscriptSearch.Request.Type) {
    if (!supported) return yield* Effect.fail(new JobError("unsupported"))
    return yield* run({ kind: "search", input }).pipe(Effect.flatMap((data) => decode(TranscriptSearch.Response, data)))
  })

  let cached: { value: unknown; expires: number } | undefined
  type Subscriber = (result: { data: unknown } | { error: unknown }) => void
  let refresh: { controller: AbortController; subscribers: Set<Subscriber> } | undefined
  const facets = Effect.fn("TranscriptSearch.isolatedFacets")(function* () {
    if (!supported) return yield* Effect.fail(new JobError("unsupported"))
    const data = yield* Effect.tryPromise({
      try: async (signal) => {
        if (cached && performance.now() < cached.expires) return cached.value
        if (!refresh) {
          const controller = new AbortController()
          const pending = { controller, subscribers: new Set<Subscriber>() }
          refresh = pending
          void pool.run({ kind: "facets" }, controller.signal).then(
            (value) => {
              if (refresh === pending) {
                refresh = undefined
                cached = { value, expires: performance.now() + 30_000 }
              }
              for (const subscriber of pending.subscribers) subscriber({ data: value })
            },
            (error) => {
              if (refresh === pending) refresh = undefined
              for (const subscriber of pending.subscribers) subscriber({ error })
            },
          )
        }
        const owner = refresh
        if (owner.subscribers.size >= 24) throw new JobError("busy")
        return new Promise<unknown>((resolve, reject) => {
          // Use one signal-bound subscription, not one retained Promise.then
          // callback per reconnect on a still-running shared job.
          const finish = (deliver: () => void) => {
            if (finished) return
            finished = true
            signal.removeEventListener("abort", abort)
            owner.subscribers.delete(subscribe)
            deliver()
          }
          let finished = false
          const abort = () =>
            finish(() => {
              if (owner.subscribers.size === 0 && refresh === owner) {
                refresh = undefined
                owner.controller.abort()
              }
              reject(new JobError("cancelled"))
            })
          const subscribe: Subscriber = (result) =>
            finish(() => ("error" in result ? reject(result.error) : resolve(result.data)))
          owner.subscribers.add(subscribe)
          signal.addEventListener("abort", abort, { once: true })
          if (signal.aborted) abort()
        })
      },
      catch: (error) => (error instanceof JobError ? error : new JobError("failed")),
    })
    return yield* decode(TranscriptSearch.Facets, data)
  })

  let indexing = false
  let nextIndex = 0
  const advance = Effect.fn("TranscriptSearch.scheduleIndex")(function* () {
    if (!supported) return yield* Effect.fail(new JobError("unsupported"))
    const state = yield* status()
    if (state.ready || indexing || performance.now() < nextIndex) return state
    indexing = true
    // At most a 25-second window per admission, with gaps between slices and
    // exponential retry on contention/deadline. No browser owns this fiber.
    yield* Effect.gen(function* () {
      const deadline = performance.now() + 25_000
      let failures = 0
      while (performance.now() < deadline) {
        const result = yield* run({ kind: "index", rows: failures ? 1 : 24 }).pipe(
          Effect.flatMap((data) => decode(TranscriptSearch.Status, data)),
          Effect.result,
        )
        if (result._tag === "Success" && result.success.ready) return
        failures = result._tag === "Failure" ? failures + 1 : 0
        yield* Effect.sleep(Math.min(4_000, 150 * 2 ** failures))
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          indexing = false
          nextIndex = performance.now() + 2_000
        }),
      ),
      Effect.forkIn(scope, { startImmediately: true }),
    )
    return state
  })
  return { search, status, facets, advance }
})

export class Service extends Context.Service<Service, Effect.Success<typeof make>>()("@opencode/TranscriptSearch") {}
export const layer = Layer.effect(Service, make.pipe(Effect.orDie))
