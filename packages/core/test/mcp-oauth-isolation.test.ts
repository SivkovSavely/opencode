import { expect } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { TestClock } from "effect/testing"
import { createMcpHandler, Server } from "@modelcontextprotocol/server"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Integration } from "@opencode/core/integration"
import { Credential } from "@opencode/core/credential"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { Identity } from "@opencode/core/identity"
import { KV } from "@opencode/core/kv"
import { Mcp } from "@opencode/core/mcp/index"
import { LocationReload } from "@opencode/core/location-reload"
import { McpPool } from "@opencode/core/mcp/pool"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionStore } from "@opencode/core/session/store"
import { Form } from "@opencode/core/form"
import { testEffect } from "./lib/effect"
import { location } from "./fixture/location"
import { hostEnvironmentLayer } from "./fixture/environment"
import { eventually } from "./lib/eventually"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Integration.node, Credential.node, Bus.node, Database.node, McpPool.node, KV.node, LocationReload.node]),
    [Database.node.replace(Database.configured({ path: ":memory:" }))],
  ),
)

const instance = (directory = "/f014/a", independent = false) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Scope.Scope)
    const credentials = yield* Credential.Service
    const bus = yield* Bus.Service
    const integrations = independent
      ? Context.get(
          yield* Layer.buildWithScope(
            Layer.fresh(
              AppNodeBuilder.build(Integration.node, [
                Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
                Bus.node.replace(Layer.succeed(Bus.Service, bus)),
              ]),
            ),
            scope,
          ),
          Integration.Service,
        )
      : yield* Integration.Service
    const context = yield* Layer.buildWithScope(
      Mcp.layer().pipe(
        Layer.provide(Form.layer),
        Layer.provide(Flag.testLayer()),
        Layer.provide(Layer.mock(Identity.Service, { get: () => Effect.undefined })),
        Layer.provide(Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(directory) }))),
        Layer.provide(Layer.mock(SessionStore.Service, { get: () => Effect.undefined })),
        Layer.provide(hostEnvironmentLayer),
        Layer.provide(Layer.succeed(Integration.Service, integrations)),
      ),
      scope,
    )
    return { mcp: Context.get(context, Mcp.Service), scope, integrations }
  })

const endpoint = (
  gate?: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> },
  exchange?: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> },
  reject = false,
  healthy = false,
) =>
  Effect.gen(function* () {
    const run = Effect.runPromiseWith(yield* Effect.context())
    const counts = { discovery: 0, exchange: 0, requests: 0, lists: 0 }
    const resource: { failed: boolean; gate?: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> } } =
      { failed: false }
    const handler = createMcpHandler(
      () => {
        const server = new Server({ name: "f014-fixture", version: "1" }, { capabilities: { tools: {} } })
        server.setRequestHandler("tools/list", () => {
          counts.lists++
          return Promise.resolve({ tools: [] })
        })
        return server
      },
      { legacy: "reject" },
    )
    yield* Effect.addFinalizer(() => Effect.promise(() => handler.close()))
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            counts.requests++
            const url = new URL(request.url)
            if (url.pathname === "/.well-known/oauth-authorization-server") {
              counts.discovery++
              if (gate && counts.discovery === 1) {
                await run(Deferred.succeed(gate.entered, undefined))
                await run(Deferred.await(gate.release))
              }
              return Response.json({
                issuer: url.origin,
                authorization_endpoint: `${url.origin}/authorize`,
                token_endpoint: `${url.origin}/token`,
                response_types_supported: ["code"],
              })
            }
            if (url.pathname === "/token") {
              counts.exchange++
              if (exchange) {
                await run(Deferred.succeed(exchange.entered, undefined))
                await run(Deferred.await(exchange.release))
              }
              if (reject) return Response.json({ error: "invalid_grant" }, { status: 400 })
              return Response.json({
                access_token: "f014-synthetic",
                refresh_token: "f014-refresh",
                token_type: "Bearer",
                expires_in: 3600,
              })
            }
            if (resource.failed) return new Response(null, { status: 500 })
            if (resource.gate) {
              await run(Deferred.succeed(resource.gate.entered, undefined))
              await run(Deferred.await(resource.gate.release))
            }
            return healthy ? handler.fetch(request) : new Response(null, { status: 401 })
          },
        }),
      ),
      (server) =>
        Effect.forEach([gate, exchange, resource.gate], (gate) =>
          gate ? Deferred.succeed(gate.release, undefined) : Effect.void,
        ).pipe(Effect.andThen(Effect.promise(() => server.stop(true)))),
    )
    return { url: server.url.href, counts, resource }
  })

const method = (mcp: Mcp.Interface) =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const integrationID = (yield* mcp.servers())[0]?.integrationID
    if (!integrationID) throw new Error("Missing fixture integration")
    const method = (yield* integrations.get(integrationID))?.methods.find((method) => method.type === "oauth")
    if (!method || method.type !== "oauth") throw new Error("Missing fixture method")
    return { integrationID, methodID: method.id }
  })

const callback = (attempt: Integration.Attempt) => {
  const url = new URL(attempt.url)
  const redirect = url.searchParams.get("redirect_uri")
  const state = url.searchParams.get("state")
  if (!redirect || !state) throw new Error("Missing fixture redirect/state")
  const result = new URL(redirect)
  expect(result.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  result.search = new URLSearchParams({ state, code: "accepted" }).toString()
  return result
}

const settled = (input: { integrationID: Integration.ID; attemptID: Integration.AttemptID }) =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    return yield* eventually(integrations.oauth.status(input), (status) => status.status !== "pending")
  })

it.effect("expires discovery and releases the MCP authorization slot", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const server = yield* endpoint({ entered, release })
    const { mcp } = yield* instance()
    yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } })
    const integrations = yield* Integration.Service
    const input = yield* method(mcp)
    const first = yield* integrations.oauth.connect(input).pipe(Effect.exit, Effect.forkScoped)
    yield* Deferred.await(entered)
    yield* TestClock.adjust("10 minutes")
    expect(Exit.isFailure(yield* Fiber.join(first))).toBe(true)
    yield* Deferred.succeed(release, undefined)
    const replacement = yield* integrations.oauth.connect(input)
    yield* integrations.oauth.cancel({ integrationID: input.integrationID, attemptID: replacement.attemptID })
  }),
)

it.live("reuses a healthy client while explicit reauthentication is pending", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const server = yield* endpoint({ entered, release }, undefined, false, true)
    const { mcp } = yield* instance()
    yield* mcp.add("docs", { type: "remote", url: server.url, protocol: "2026-07-28", oauth: { client_id: "fixture" } })
    expect((yield* mcp.ensureConnected("docs")).status.status).toBe("connected")
    const integrations = yield* Integration.Service
    const input = yield* method(mcp)
    const start = yield* integrations.oauth.connect(input).pipe(Effect.forkScoped)
    yield* Deferred.await(entered)
    const before = server.counts.requests
    expect((yield* mcp.ensureConnected("docs")).status.status).toBe("connected")
    expect(server.counts.requests).toBe(before)
    expect(server.counts.lists).toBe(1)
    yield* Fiber.interrupt(start)
    yield* Deferred.succeed(release, undefined)
  }),
)

it.live("retains a committed account when subsequent native reconnect fails", () =>
  Effect.gen(function* () {
    const server = yield* endpoint()
    const { mcp } = yield* instance()
    yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } })
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const input = yield* method(mcp)
    const attempt = yield* integrations.oauth.connect(input)
    expect((yield* Effect.promise(() => fetch(callback(attempt)))).status).toBe(200)
    expect((yield* settled({ integrationID: input.integrationID, attemptID: attempt.attemptID })).status).toBe(
      "complete",
    )
    const saved = yield* credentials.list(input.integrationID)
    expect(saved).toHaveLength(1)
    server.resource.failed = true
    yield* mcp.connect("docs")
    expect((yield* mcp.servers())[0]?.status.status).toBe("failed")
    expect(yield* credentials.list(input.integrationID)).toEqual(saved)
  }),
)

it.live("disconnect queued during client installation wins without rolling back committed credentials", () =>
  Effect.gen(function* () {
    const server = yield* endpoint(undefined, undefined, false, true)
    const { mcp } = yield* instance()
    yield* mcp.add("docs", {
      type: "remote",
      url: server.url,
      protocol: "2026-07-28",
      disabled: true,
      oauth: { client_id: "fixture" },
    })
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const input = yield* method(mcp)
    const attempt = yield* integrations.oauth.connect(input)
    expect((yield* Effect.promise(() => fetch(callback(attempt)))).status).toBe(200)
    expect((yield* settled({ integrationID: input.integrationID, attemptID: attempt.attemptID })).status).toBe(
      "complete",
    )
    const saved = yield* credentials.list(input.integrationID)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    server.resource.gate = { entered, release }
    const connection = yield* mcp.connect("docs").pipe(Effect.forkScoped)
    yield* Deferred.await(entered)
    const disconnect = yield* mcp.disconnect("docs").pipe(Effect.forkScoped)
    yield* Effect.yieldNow
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(connection)
    yield* Fiber.join(disconnect)
    expect((yield* mcp.servers())[0]?.status.status).toBe("disabled")
    expect(yield* credentials.list(input.integrationID)).toEqual(saved)
  }),
)

it.live("failed token exchange preserves existing canonical material and releases the slot", () =>
  Effect.gen(function* () {
    const server = yield* endpoint(undefined, undefined, true)
    const { mcp } = yield* instance()
    yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } })
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const input = yield* method(mcp)
    const old = yield* credentials.create({
      integrationID: input.integrationID,
      value: { type: "key", key: "old-synthetic" },
    })
    const attempt = yield* integrations.oauth.connect(input)
    expect((yield* Effect.promise(() => fetch(callback(attempt)))).status).toBe(400)
    expect((yield* settled({ integrationID: input.integrationID, attemptID: attempt.attemptID })).status).toBe("failed")
    expect(yield* credentials.list(input.integrationID)).toEqual([old])
    yield* Effect.yieldNow
    const replacement = yield* integrations.oauth.connect(input)
    yield* integrations.oauth.cancel({ integrationID: input.integrationID, attemptID: replacement.attemptID })
  }),
)

it.live("fixed callback port conflict is explicit and leaves the unrelated listener alive", () =>
  Effect.gen(function* () {
    const unrelated = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("unrelated-fixture") })),
      (server) => Effect.promise(() => server.stop(true)),
    )
    const server = yield* endpoint()
    const { mcp } = yield* instance()
    yield* mcp.add("docs", {
      type: "remote",
      url: server.url,
      disabled: true,
      oauth: { client_id: "fixture", callback_port: unrelated.port },
    })
    const integrations = yield* Integration.Service
    const input = yield* method(mcp)
    const result = yield* integrations.oauth.connect(input).pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* Effect.promise(async () => (await fetch(unrelated.url)).text())).toBe("unrelated-fixture")
    expect(server.counts.discovery).toBe(0)
  }),
)

it.effect("rejects revoked credential creation without changing the active account", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const integrationID = Integration.ID.make("f014-guard")
    const old = yield* credentials.create({ integrationID, value: { type: "key", key: "old-synthetic" } })
    const result = yield* credentials
      .create({ integrationID, value: { type: "key", key: "obsolete-synthetic" }, valid: () => false })
      .pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* credentials.list(integrationID)).toEqual([old])
  }),
)

it.live("reserves explicit ownership before discovery and releases it on interrupted start", () =>
  Effect.gen(function* () {
    const reload = yield* LocationReload.Service
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const server = yield* endpoint({ entered, release })
    const { mcp } = yield* instance()
    yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } })
    const integrations = yield* Integration.Service
    const input = yield* method(mcp)
    const start = yield* integrations.oauth.connect(input).pipe(Effect.forkScoped)
    yield* Deferred.await(entered)
    expect((yield* reload.exclusive(Effect.void))._tag).toBe("None")
    const before = server.counts.requests
    expect((yield* mcp.ensureConnected("docs")).status.status).toBe("needs_auth")
    expect(server.counts.requests).toBe(before)
    const second = yield* integrations.oauth.connect(input).pipe(Effect.exit)
    expect(Exit.isFailure(second)).toBe(true)
    yield* Fiber.interrupt(start)
    yield* Deferred.succeed(release, undefined)
    const replacement = yield* integrations.oauth.connect(input)
    expect((yield* reload.exclusive(Effect.void))._tag).toBe("None")
    yield* integrations.oauth.cancel({ integrationID: input.integrationID, attemptID: replacement.attemptID })
    expect((yield* reload.exclusive(Effect.void))._tag).toBe("Some")
  }),
)

it.live("disconnect revokes a pending callback without deleting canonical credentials", () =>
  Effect.gen(function* () {
    const server = yield* endpoint()
    const { mcp } = yield* instance()
    yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } })
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const input = yield* method(mcp)
    const old = yield* credentials.create({
      integrationID: input.integrationID,
      label: "existing",
      value: {
        type: "oauth",
        methodID: input.methodID,
        access: "old-synthetic",
        refresh: "old-refresh",
        expires: 0,
        metadata: { serverUrl: server.url },
      },
    })
    const attempt = yield* integrations.oauth.connect(input)
    const redirect = callback(attempt)
    yield* mcp.disconnect("docs")
    const result = yield* Effect.tryPromise(() => fetch(redirect)).pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* credentials.list(input.integrationID)).toEqual([old])
    expect((yield* mcp.servers())[0]?.status.status).toBe("disabled")
    expect(server.counts.exchange).toBe(0)
  }),
)
;(["disconnect", "remove", "remove-auth", "same-url", "changed-url", "finalize"] as const).forEach((operation) =>
  it.live(`revokes an exchanging owner on ${operation} without committing its account`, () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const server = yield* endpoint(undefined, { entered, release })
      const { mcp, scope } = yield* instance()
      yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } })
      const integrations = yield* Integration.Service
      const credentials = yield* Credential.Service
      const input = yield* method(mcp)
      const old = yield* credentials.create({
        integrationID: input.integrationID,
        label: "existing",
        value: {
          type: "oauth",
          methodID: input.methodID,
          access: "old-synthetic",
          refresh: "old-refresh",
          expires: 0,
          metadata: { serverUrl: server.url },
        },
      })
      const attempt = yield* integrations.oauth.connect(input)
      const response = yield* Effect.tryPromise(() => fetch(callback(attempt))).pipe(Effect.exit, Effect.forkScoped)
      yield* Deferred.await(entered)
      if (operation === "disconnect") yield* mcp.disconnect("docs")
      if (operation === "remove") yield* mcp.remove("docs")
      if (operation === "remove-auth") yield* integrations.connection.remove(old.id)
      if (operation === "same-url" || operation === "changed-url")
        yield* mcp.add("docs", {
          type: "remote",
          url: operation === "changed-url" ? `${server.url}replacement` : server.url,
          disabled: true,
          oauth: { client_id: "replacement" },
        })
      if (operation === "finalize") yield* Scope.close(scope, Exit.void)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(response)
      expect((yield* settled({ integrationID: input.integrationID, attemptID: attempt.attemptID })).status).toBe(
        "failed",
      )
      expect(yield* credentials.list(input.integrationID)).toEqual(operation === "remove-auth" ? [] : [old])
      expect(server.counts.exchange).toBe(1)
    }),
  ),
)
;(["disconnect", "cancel", "expire", "remove", "same-url", "changed-url", "finalize"] as const).forEach((operation) =>
  (operation === "expire" ? it.effect : it.live)(
    `revokes credentials waiting for the native SQL transaction on ${operation} before commit`,
    () =>
      Effect.gen(function* () {
        const server = yield* endpoint()
        const { mcp, scope } = yield* instance()
        yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } })
        const integrations = yield* Integration.Service
        const credentials = yield* Credential.Service
        const { db } = yield* Database.Service
        const input = yield* method(mcp)
        const old = yield* credentials.create({
          integrationID: input.integrationID,
          value: { type: "key", key: "old-synthetic" },
        })
        const attempt = yield* integrations.oauth.connect(input)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const transaction = yield* db
          .transaction(() => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
          .pipe(Effect.forkScoped)
        yield* Deferred.await(entered)
        expect((yield* Effect.promise(() => fetch(callback(attempt)))).status).toBe(200)
        if (operation === "disconnect") yield* mcp.disconnect("docs")
        if (operation === "remove") yield* mcp.remove("docs")
        if (operation === "same-url" || operation === "changed-url")
          yield* mcp.add("docs", {
            type: "remote",
            url: operation === "changed-url" ? `${server.url}replacement` : server.url,
            disabled: true,
            oauth: { client_id: "replacement" },
          })
        if (operation === "finalize") yield* Scope.close(scope, Exit.void)
        if (operation === "cancel")
          yield* integrations.oauth.cancel({ integrationID: input.integrationID, attemptID: attempt.attemptID })
        if (operation === "expire") {
          yield* TestClock.adjust("10 minutes")
          yield* integrations.oauth.status({ integrationID: input.integrationID, attemptID: attempt.attemptID })
        }
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(transaction)
        expect((yield* settled({ integrationID: input.integrationID, attemptID: attempt.attemptID })).status).toBe(
          "failed",
        )
        expect(yield* credentials.list(input.integrationID)).toEqual([old])
      }),
  ),
)

it.live("keeps independent same-name Location flows and their committed accounts", () =>
  Effect.gen(function* () {
    const server = yield* endpoint()
    const a = yield* instance("/f014/a", true)
    const b = yield* instance("/f014/b", true)
    const config = { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } } as const
    yield* a.mcp.add("docs", config)
    yield* b.mcp.add("docs", config)
    const credentials = yield* Credential.Service
    const input = yield* method(a.mcp).pipe(Effect.provideService(Integration.Service, a.integrations))
    const obsolete = yield* a.integrations.oauth.connect({ ...input, label: "obsolete" })
    const first = yield* b.integrations.oauth.connect({ ...input, label: "first" })
    expect(new URL(obsolete.url).searchParams.get("state")).not.toBe(new URL(first.url).searchParams.get("state"))
    yield* a.mcp.disconnect("docs")
    expect((yield* Effect.promise(() => fetch(callback(first)))).status).toBe(200)
    expect(
      (yield* settled({ integrationID: input.integrationID, attemptID: first.attemptID }).pipe(
        Effect.provideService(Integration.Service, b.integrations),
      )).status,
    ).toBe("complete")
    const second = yield* a.integrations.oauth.connect({ ...input, label: "second" })
    expect((yield* Effect.promise(() => fetch(callback(second)))).status).toBe(200)
    expect(
      (yield* settled({ integrationID: input.integrationID, attemptID: second.attemptID }).pipe(
        Effect.provideService(Integration.Service, a.integrations),
      )).status,
    ).toBe("complete")
    expect((yield* credentials.list(input.integrationID)).map((row) => row.label)).toEqual(["first", "second"])
    const database = yield* Database.Service
    const rows = yield* database.db.select().from(CredentialTable).all()
    expect(
      rows.map((row) => ({ label: row.label, active: row.active })).sort((a, b) => a.label.localeCompare(b.label)),
    ).toEqual([
      { label: "first", active: false },
      { label: "second", active: true },
    ])
  }),
)
;(["remove", "finalize"] as const).forEach((operation) =>
  it.live(`one Location's ${operation} preserves another same-name pending flow`, () =>
    Effect.gen(function* () {
      const server = yield* endpoint()
      const a = yield* instance("/f014/a", true)
      const b = yield* instance("/f014/b", true)
      const config = { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } } as const
      yield* a.mcp.add("docs", config)
      yield* b.mcp.add("docs", config)
      const input = yield* method(a.mcp).pipe(Effect.provideService(Integration.Service, a.integrations))
      const old = yield* a.integrations.oauth.connect(input)
      const current = yield* b.integrations.oauth.connect(input)
      if (operation === "remove") yield* a.mcp.remove("docs")
      if (operation === "finalize") yield* Scope.close(a.scope, Exit.void)
      expect(Exit.isFailure(yield* Effect.tryPromise(() => fetch(callback(old))).pipe(Effect.exit))).toBe(true)
      expect((yield* Effect.promise(() => fetch(callback(current)))).status).toBe(200)
      expect(
        (yield* settled({ integrationID: input.integrationID, attemptID: current.attemptID }).pipe(
          Effect.provideService(Integration.Service, b.integrations),
        )).status,
      ).toBe("complete")
      const credentials = yield* Credential.Service
      expect(yield* credentials.list(input.integrationID)).toHaveLength(1)
    }),
  ),
)
;(["disconnect", "remove", "same-url", "changed-url"] as const).forEach((operation) =>
  it.live(`revokes discovery on ${operation} and keeps replacement ownership`, () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const server = yield* endpoint({ entered, release })
      const { mcp } = yield* instance()
      const config = { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } } as const
      yield* mcp.add("docs", config)
      const integrations = yield* Integration.Service
      const input = yield* method(mcp)
      const obsolete = yield* integrations.oauth.connect(input).pipe(Effect.exit, Effect.forkScoped)
      yield* Deferred.await(entered)
      if (operation === "disconnect") yield* mcp.disconnect("docs")
      if (operation === "remove") yield* mcp.remove("docs")
      yield* mcp.add("docs", {
        ...config,
        url: operation === "changed-url" ? `${server.url}replacement` : server.url,
        oauth: { client_id: "replacement" },
      })
      const current = yield* method(mcp)
      const replacement = yield* integrations.oauth.connect(current)
      yield* Deferred.succeed(release, undefined)
      expect(Exit.isFailure(yield* Fiber.join(obsolete))).toBe(true)
      expect((yield* Effect.promise(() => fetch(callback(replacement)))).status).toBe(200)
      expect((yield* settled({ integrationID: current.integrationID, attemptID: replacement.attemptID })).status).toBe(
        "complete",
      )
      expect((yield* mcp.servers())[0]?.status.status).toBe("disabled")
    }),
  ),
)

it.live("stale callback and explicit finish cannot consume a replacement attempt", () =>
  Effect.gen(function* () {
    const server = yield* endpoint()
    const { mcp } = yield* instance()
    yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } })
    const integrations = yield* Integration.Service
    const input = yield* method(mcp)
    const old = yield* integrations.oauth.connect(input)
    yield* integrations.oauth.cancel({ integrationID: input.integrationID, attemptID: old.attemptID })
    const replacement = yield* integrations.oauth.connect(input)
    const wrong = callback(replacement)
    wrong.searchParams.set("state", new URL(old.url).searchParams.get("state") ?? "")
    expect((yield* Effect.promise(() => fetch(wrong))).status).toBe(400)
    expect(
      Exit.isFailure(
        yield* integrations.oauth
          .complete({ integrationID: input.integrationID, attemptID: old.attemptID, code: "stale" })
          .pipe(Effect.exit),
      ),
    ).toBe(true)
    expect(server.counts.exchange).toBe(0)
    expect((yield* Effect.promise(() => fetch(callback(replacement)))).status).toBe(200)
    expect((yield* settled({ integrationID: input.integrationID, attemptID: replacement.attemptID })).status).toBe(
      "complete",
    )
  }),
)

it.live("different names retain independent states and canonical identities", () =>
  Effect.gen(function* () {
    const server = yield* endpoint()
    const { mcp } = yield* instance()
    const config = { type: "remote", url: server.url, disabled: true, oauth: { client_id: "fixture" } } as const
    yield* mcp.add("a", config)
    yield* mcp.add("b", config)
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const ids = (yield* mcp.servers()).map((entry) => entry.integrationID)
    const attempts = yield* Effect.forEach(
      ids,
      (id) => {
        if (!id) throw new Error("Missing fixture identity")
        return integrations.oauth
          .connect({ integrationID: id, methodID: Integration.MethodID.make(id) })
          .pipe(Effect.map((attempt) => ({ ...attempt, integrationID: id })))
      },
      { concurrency: "unbounded" },
    )
    expect(new Set(attempts.map((attempt) => new URL(attempt.url).searchParams.get("state"))).size).toBe(2)
    yield* Effect.forEach(attempts, (attempt) =>
      Effect.gen(function* () {
        expect((yield* Effect.promise(() => fetch(callback(attempt)))).status).toBe(200)
        expect((yield* settled(attempt)).status).toBe("complete")
        expect(yield* credentials.list(attempt.integrationID)).toHaveLength(1)
      }),
    )
  }),
)
