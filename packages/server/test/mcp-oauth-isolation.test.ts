import { expect } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { Credential } from "@opencode/core/credential"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { LocationLifecycle } from "@opencode/core/location-lifecycle"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { Plugin } from "@opencode/core/plugin"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { eventually } from "../../core/test/lib/eventually"
import { serveRoutes } from "./fixture/routes"

const password = "f014-private-fixture"

const routes = (directory: string, url: string) =>
  serveRoutes({
    password,
    database: { path: ":memory:" },
    models: { fetch: false },
    fs: { filewatcher: false },
    config: {
      directory,
      project: false,
      content: JSON.stringify({
        mcp: { servers: { docs: { type: "remote", url, disabled: true, oauth: { client_id: "fixture" } } } },
      }),
    },
  })

const request = (
  server: Effect.Success<ReturnType<typeof routes>>,
  directory: string,
  method: "GET" | "POST" | "DELETE",
  route: string,
  body?: unknown,
  authenticated = true,
) =>
  Effect.promise((signal) => {
    const url = new URL(route, "http://opencode.local")
    url.searchParams.set("location[directory]", directory)
    return server.fetch(url, {
      method,
      signal,
      headers: {
        ...(authenticated ? { authorization: `Basic ${btoa(`opencode:${password}`)}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  })

const callbackURL = (attempt: Integration.Attempt) => {
  const url = new URL(attempt.url)
  const redirect = url.searchParams.get("redirect_uri")
  const state = url.searchParams.get("state")
  if (!redirect || !state) throw new Error("Missing callback binding")
  const callback = new URL(redirect)
  expect(callback.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  callback.search = new URLSearchParams({ code: "accepted", state }).toString()
  return callback
}

const settled = (integration: Integration.Interface, integrationID: Integration.ID, attemptID: Integration.AttemptID) =>
  eventually(integration.oauth.status({ integrationID, attemptID }), (value) => value.status !== "pending")

it.live("authenticated HTTP OAuth rejects overlap and cancellation preserves canonical accounts", () =>
  Effect.gen(function* () {
    const authority = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(request) {
            const url = new URL(request.url)
            if (url.pathname === "/.well-known/oauth-authorization-server")
              return Response.json({
                issuer: url.origin,
                authorization_endpoint: `${url.origin}/authorize`,
                token_endpoint: `${url.origin}/token`,
                response_types_supported: ["code"],
              })
            return new Response(null, { status: 401 })
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    )
    const tmp = yield* tmpdirScoped("opencode-f014-http-")
    const server = yield* routes(tmp.path, authority.url.href)
    const call = (method: "GET" | "POST" | "DELETE", route: string, body?: unknown, authenticated = true) =>
      request(server, tmp.path, method, route, body, authenticated).pipe(
        Effect.flatMap((response) =>
          Effect.promise(async () => ({
            status: response.status,
            body: response.status === 204 ? undefined : await response.json(),
          })),
        ),
      )
    expect((yield* call("GET", "/api/integration", undefined, false)).status).toBe(401)
    yield* server.pluginsLoaded(tmp.path)
    const listed = yield* call("GET", "/api/integration")
    expect(listed.status).toBe(200)
    const integrations: { id: string; metadata?: { source?: string } }[] = listed.body.data
    const integration = integrations.find((value) => value.metadata?.source === "mcp")
    if (!integration) throw new Error("Missing fixture MCP integration")
    const route = `/api/integration/${encodeURIComponent(integration.id)}/connect/oauth`
    const old = yield* call("POST", "/api/credential", {
      integrationID: integration.id,
      value: { type: "key", key: "f014-synthetic-old" },
    })
    expect(old.status).toBe(200)
    const before = yield* call("GET", "/api/credential")
    expect(before.status).toBe(200)
    const attempt = yield* call("POST", route, { methodID: integration.id })
    expect(attempt.status).toBe(200)
    const overlap = yield* call("POST", route, { methodID: integration.id })
    expect(overlap.status).toBe(400)
    expect(overlap.body.kind).toBe("integration_authorization")
    expect(attempt.body.data.attemptID).toBeString()
    expect((yield* call("DELETE", `${route}/${attempt.body.data.attemptID}`)).status).toBe(204)
    expect(yield* call("GET", "/api/credential")).toEqual(before)
    const replacement = yield* call("POST", route, { methodID: integration.id })
    expect(replacement.status).toBe(200)
    expect(replacement.body.data.attemptID).not.toBe(attempt.body.data.attemptID)
    expect((yield* call("DELETE", `${route}/${replacement.body.data.attemptID}`)).status).toBe(204)
  }),
)

const lifecycleFixture = () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const run = Effect.runPromiseWith(yield* Effect.context())
    const discovery = { blocked: false, entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
    const authority = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            const url = new URL(request.url)
            if (url.pathname === "/.well-known/oauth-authorization-server") {
              if (discovery.blocked) {
                discovery.blocked = false
                await run(Deferred.succeed(discovery.entered, undefined))
                await run(Deferred.await(discovery.release))
              }
              return Response.json({
                issuer: url.origin,
                authorization_endpoint: `${url.origin}/authorize`,
                token_endpoint: `${url.origin}/token`,
                response_types_supported: ["code"],
              })
            }
            if (url.pathname === "/token") {
              await run(Deferred.succeed(entered, undefined))
              await run(Deferred.await(release))
              return Response.json({ access_token: "f014-pass1", token_type: "Bearer", expires_in: 3600 })
            }
            return new Response(null, { status: 401 })
          },
        }),
      ),
      (server) =>
        Deferred.succeed(release, undefined).pipe(
          Effect.andThen(Deferred.succeed(discovery.release, undefined)),
          Effect.andThen(Effect.promise(() => server.stop(true))),
        ),
    )
    const tmp = yield* tmpdirScoped("opencode-f014-pass1-")
    const server = yield* routes(tmp.path, authority.url.href)
    const { context } = server
    const removeCredential = (id: Credential.ID) =>
      request(server, tmp.path, "DELETE", `/api/credential/${id}`).pipe(
        Effect.tap((response) => Effect.sync(() => expect(response.status).toBe(204))),
      )
    const locations = Context.get(context, LocationServiceMap.Service)
    const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    // Keep this actual map borrower alive across invalidate; Scope.close is deliberately deferred.
    const borrowScope = yield* Scope.fork(yield* Effect.scope)
    const borrowed = yield* locations.contextEffect(ref).pipe(Scope.provide(borrowScope))
    yield* Plugin.awaitActivation.pipe(Effect.provideContext(borrowed))
    const integration = Context.get(borrowed, Integration.Service)
    const info = (yield* integration.list()).find((value) => value.metadata?.source === "mcp")
    if (!info) throw new Error("Missing MCP fixture")
    const credentials = Context.get(context, Credential.Service)
    const methodID = Integration.MethodID.make(info.id)
    const createAccount = (label: string) =>
      credentials.create({
        integrationID: info.id,
        label,
        value: {
          type: "oauth",
          methodID,
          access: `synthetic-${label}`,
          refresh: `refresh-${label}`,
          expires: 0,
          metadata: { serverUrl: authority.url.href },
        },
      })
    const old = yield* createAccount("default")
    const attempt = yield* integration.oauth.connect({ integrationID: info.id, methodID })
    const callback = callbackURL(attempt)
    return {
      entered,
      release,
      discovery,
      context,
      locations,
      ref,
      borrowed,
      borrowScope,
      integration,
      info,
      credentials,
      createAccount,
      old,
      attempt,
      callback,
      removeCredential,
    }
  })

it.live("HTTP removal of an inactive account preserves reauthorization using another account", () =>
  Effect.gen(function* () {
    const f = yield* lifecycleFixture()
    yield* f.integration.oauth.cancel({ integrationID: f.info.id, attemptID: f.attempt.attemptID })
    const selected = yield* f.createAccount("selected")
    expect(yield* f.integration.connection.active(f.info.id)).toMatchObject({ type: "credential", id: selected.id })
    const attempt = yield* f.integration.oauth.connect({
      integrationID: f.info.id,
      methodID: Integration.MethodID.make(f.info.id),
      label: "reauthorized",
    })
    const completion = yield* Effect.promise((signal) => fetch(callbackURL(attempt), { signal })).pipe(
      Effect.forkScoped,
    )
    yield* Deferred.await(f.entered)
    yield* f.removeCredential(f.old.id)
    yield* Deferred.succeed(f.release, undefined)
    expect((yield* Fiber.join(completion)).status).toBe(200)
    expect((yield* settled(f.integration, f.info.id, attempt.attemptID)).status).toBe("complete")
    const rows = yield* f.credentials.list(f.info.id)
    expect(rows.map((row) => row.label)).toEqual([selected.label, "reauthorized"])
    const database = Context.get(f.context, Database.Service)
    expect(
      (yield* database.db.select().from(CredentialTable).all())
        .map((row) => ({ label: row.label, active: row.active }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ).toEqual([
      { label: "reauthorized", active: true },
      { label: "selected", active: false },
    ])
  }),
)
;(["exchange", "sql"] as const).forEach((phase) => {
  it.live(`HTTP credential deletion revokes pending MCP ownership during ${phase}`, () =>
    Effect.gen(function* () {
      const f = yield* lifecycleFixture()
      const callback = yield* Effect.tryPromise(() => fetch(f.callback)).pipe(Effect.exit, Effect.forkScoped)
      yield* Deferred.await(f.entered)
      const database = Context.get(f.context, Database.Service)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const blocker =
        phase === "sql"
          ? yield* database.db
              .transaction(() => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
              .pipe(Effect.forkScoped)
          : undefined
      if (blocker) {
        yield* Deferred.await(entered)
        yield* Deferred.succeed(f.release, undefined)
        expect(Exit.isSuccess(yield* Fiber.join(callback))).toBe(true)
      }
      const removalEntered = yield* Deferred.make<void>()
      yield* f.credentials.onRemove((id) =>
        id === f.old.id ? Deferred.succeed(removalEntered, undefined).pipe(Effect.asVoid) : Effect.void,
      )
      const removed = yield* f.removeCredential(f.old.id).pipe(Effect.forkScoped({ startImmediately: true }))
      if (blocker) {
        yield* Deferred.await(removalEntered).pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.die(new Error("HTTP DELETE did not revoke the selected account before SQL unlocked")),
          }),
        )
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(blocker)
      }
      yield* Fiber.join(removed)
      yield* Deferred.succeed(f.release, undefined)
      yield* Fiber.join(callback)
      expect((yield* settled(f.integration, f.info.id, f.attempt.attemptID)).status).toBe("failed")
      expect(yield* f.credentials.list(f.info.id)).toEqual([])
      expect(yield* database.db.select().from(CredentialTable).all()).toEqual([])
    }),
  )

  it.live(`native map invalidation revokes a borrowed MCP graph during ${phase}`, () =>
    Effect.gen(function* () {
      const f = yield* lifecycleFixture()
      const callback = yield* Effect.tryPromise(() => fetch(f.callback)).pipe(Effect.exit, Effect.forkScoped)
      yield* Deferred.await(f.entered)
      const database = Context.get(f.context, Database.Service)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const blocker =
        phase === "sql"
          ? yield* database.db
              .transaction(() => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
              .pipe(Effect.forkScoped)
          : undefined
      if (blocker) {
        yield* Deferred.await(entered)
        yield* Deferred.succeed(f.release, undefined)
        expect(Exit.isSuccess(yield* Fiber.join(callback))).toBe(true)
      }
      yield* f.locations.invalidate(f.ref)
      expect(Context.get(f.borrowed, LocationLifecycle.Service).isClosed()).toBe(true)
      if (blocker) {
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(blocker)
      }
      const replacement = yield* f.locations.contextEffect(f.ref)
      yield* Plugin.awaitActivation.pipe(Effect.provideContext(replacement))
      expect(replacement).not.toBe(f.borrowed)
      const current = Context.get(replacement, Integration.Service)
      const fresh = yield* current.oauth.connect({
        integrationID: f.info.id,
        methodID: Integration.MethodID.make(f.info.id),
      })
      yield* Deferred.succeed(f.release, undefined)
      yield* Fiber.join(callback)
      expect((yield* settled(f.integration, f.info.id, f.attempt.attemptID)).status).toBe("failed")
      expect(
        Exit.isFailure(
          yield* f.integration.oauth
            .connect({ integrationID: f.info.id, methodID: Integration.MethodID.make(f.info.id) })
            .pipe(Effect.exit),
        ),
      ).toBe(true)
      expect(yield* f.credentials.list(f.info.id)).toEqual([f.old])
      const rows = yield* database.db.select().from(CredentialTable).all()
      expect(rows.map((row) => ({ id: row.id, active: row.active }))).toEqual([{ id: f.old.id, active: true }])
      yield* Scope.close(f.borrowScope, Exit.void)
      expect((yield* current.oauth.status({ integrationID: f.info.id, attemptID: fresh.attemptID })).status).toBe(
        "pending",
      )
      yield* current.oauth.cancel({ integrationID: f.info.id, attemptID: fresh.attemptID })
    }),
  )
})

it.live("logical invalidation releases discovery without closing its retained borrower or another Location", () =>
  Effect.gen(function* () {
    const f = yield* lifecycleFixture()
    yield* f.integration.oauth.cancel({ integrationID: f.info.id, attemptID: f.attempt.attemptID })
    const other = yield* tmpdirScoped("opencode-f014-pass1-other-")
    const otherContext = yield* f.locations.contextEffect(
      Location.Ref.make({ directory: AbsolutePath.make(other.path) }),
    )
    yield* Plugin.awaitActivation.pipe(Effect.provideContext(otherContext))
    const independent = Context.get(otherContext, Integration.Service)
    const b = yield* independent.oauth.connect({
      integrationID: f.info.id,
      methodID: Integration.MethodID.make(f.info.id),
      label: "other-location",
    })
    f.discovery.blocked = true
    const starting = yield* f.integration.oauth
      .connect({ integrationID: f.info.id, methodID: Integration.MethodID.make(f.info.id) })
      .pipe(Effect.forkScoped)
    yield* Deferred.await(f.discovery.entered)
    yield* f.locations.invalidate(f.ref)
    expect(Exit.isFailure(yield* Fiber.await(starting))).toBe(true)
    expect(Context.get(f.borrowed, LocationLifecycle.Service).isClosed()).toBe(true)
    expect(Context.get(otherContext, LocationLifecycle.Service).isClosed()).toBe(false)
    const replacement = yield* f.locations.contextEffect(f.ref)
    yield* Plugin.awaitActivation.pipe(Effect.provideContext(replacement))
    const current = Context.get(replacement, Integration.Service)
    const fresh = yield* current.oauth.connect({
      integrationID: f.info.id,
      methodID: Integration.MethodID.make(f.info.id),
    })
    yield* Deferred.succeed(f.discovery.release, undefined)
    yield* Scope.close(f.borrowScope, Exit.void)
    expect((yield* current.oauth.status({ integrationID: f.info.id, attemptID: fresh.attemptID })).status).toBe(
      "pending",
    )
    const callback = callbackURL(b)
    yield* Deferred.succeed(f.release, undefined)
    expect((yield* Effect.promise(() => fetch(callback))).status).toBe(200)
    expect((yield* settled(independent, f.info.id, b.attemptID)).status).toBe("complete")
    expect((yield* f.credentials.list(f.info.id)).map((row) => row.label)).toEqual(["default", "other-location"])
    yield* current.oauth.cancel({ integrationID: f.info.id, attemptID: fresh.attemptID })
  }),
)
