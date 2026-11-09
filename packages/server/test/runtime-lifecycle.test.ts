import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { HttpServer } from "effect/http"
import { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { Schema } from "effect"
import { NetAddress } from "effect/net"
import { it } from "../../core/test/lib/effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { ServerProcess } from "../src/process"

it.live("runtime control is authenticated, capability-guarded and listener-owned; low-level close is distinct", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "synthetic-f010",
      database: { path: `${temporary.path}/runtime.db` },
      config: { directory: temporary.path, project: false, content: "{}" },
      models: { fetch: false },
      fs: { filewatcher: false },
      experimental: { runtime: { restartSupported: false } },
    }).pipe(Scope.provide(scope))
    const base = HttpServer.formatAddress(server.address)
    const request = (suffix = "", method = "GET", auth = true) =>
      Effect.promise(() =>
        fetch(`${base}/api/experimental/runtime${suffix}`, {
          method,
          headers: auth ? { authorization: `Basic ${btoa("opencode:synthetic-f010")}` } : {},
        }),
      )
    for (const [suffix, method] of [
      ["", "GET"],
      ["/restart", "POST"],
      ["/shutdown", "POST"],
    ]) {
      const response = yield* request(suffix, method, false)
      expect(response.status).toBe(401)
      yield* Effect.promise(() => response.arrayBuffer())
    }
    const initialResponse = yield* request()
    expect(initialResponse.status).toBe(200)
    const initial = Schema.decodeUnknownSync(Schema.Struct({ data: RuntimeLifecycle.Status }))(
      yield* Effect.promise(() => initialResponse.json()),
    ).data
    expect(initial).toMatchObject({ phase: "running", available: true, restartSupported: false, active: 0, parked: 0 })
    expect(initial.lineage).not.toBe("")
    expect(initial.instance).not.toBe("")
    expect((yield* request("/restart", "POST")).status).toBe(400)
    expect(yield* server.runtime.runtimeStatus).toMatchObject({ phase: "running" })
    const accepted = yield* request("/shutdown", "POST")
    expect(accepted.status).toBe(200)
    expect(yield* Effect.promise(() => accepted.json())).toMatchObject({ data: { action: "shutdown" } })
    yield* server.runtime.awaitRuntimeStop
    const health = yield* Effect.promise(() =>
      fetch(`${base}/api/info`, { headers: { authorization: `Basic ${btoa("opencode:synthetic-f010")}` } }),
    )
    expect(health.status).toBe(200)
    yield* Effect.promise(() => health.arrayBuffer())
    // Runtime intent is stopped, but an embedding caller still owns listener teardown.
    expect((yield* request()).status).toBe(200)
    yield* Scope.close(scope, Exit.void)
    yield* Scope.close(scope, Exit.void)
    expect(yield* Effect.tryPromise(() => fetch(`${base}/api/info`)).pipe(Effect.exit)).toMatchObject({
      _tag: "Failure",
    })
  }),
)

it.live("startup failure closes its already-published listener and propagates instead of hanging admission", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const published: NetAddress.SocketAddress[] = []
    const cleanup = { calls: 0 }
    const failure = yield* ServerProcess.start(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "synthetic-f010",
        // A directory cannot be opened as a SQLite database.
        database: { path: temporary.path },
        models: { fetch: false },
        config: { project: false, content: "{}" },
      },
      {
        onListen: (address) =>
          Effect.sync(() => {
            published.push(address)
            return Effect.sync(() => {
              cleanup.calls++
            })
          }),
      },
    ).pipe(Effect.exit)
    expect(Exit.isFailure(failure)).toBe(true)
    expect(published).toHaveLength(1)
    expect(cleanup.calls).toBe(1)
    const address = published[0]
    if (!address) return yield* Effect.die("Listener was not published")
    expect(
      yield* Effect.tryPromise(() => fetch(`${HttpServer.formatAddress(address)}/api/info`)).pipe(Effect.exit),
    ).toMatchObject({ _tag: "Failure" })
  }),
)

it.live("startup cancellation releases its publication and listener before the embedding scope closes", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const published = yield* Deferred.make<NetAddress.SocketAddress>()
    const release = yield* Deferred.make<void>()
    let cleanups = 0
    const startup = yield* ServerProcess.start(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "synthetic-f010",
        database: { path: `${temporary.path}/runtime.db` },
        models: { fetch: false },
        config: { project: false, content: "{}" },
      },
      {
        onListen: (address) =>
          Deferred.succeed(published, address).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(
              Effect.sync(() => {
                cleanups++
              }),
            ),
          ),
      },
    ).pipe(Scope.provide(scope), Effect.forkScoped)
    const address = yield* Deferred.await(published)
    const interrupted = yield* Fiber.interrupt(startup).pipe(Effect.forkScoped)
    yield* Effect.yieldNow
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(interrupted)
    expect(Exit.isFailure(yield* Fiber.await(startup))).toBe(true)
    expect(cleanups).toBe(1)
    expect(
      yield* Effect.tryPromise(() => fetch(`${HttpServer.formatAddress(address)}/api/info`)).pipe(Effect.exit),
    ).toMatchObject({ _tag: "Failure" })
    yield* Scope.close(scope, Exit.void)
    expect(cleanups).toBe(1)
  }),
)
