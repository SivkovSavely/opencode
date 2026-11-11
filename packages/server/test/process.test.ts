import { expect } from "bun:test"
import { createConnection } from "node:net"
import path from "node:path"
import { existsSync } from "node:fs"
import { Effect, Schema } from "effect"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HangDiagnostics } from "@opencode/core/hang-diagnostics"
import { Global } from "@opencode/util/global"
import { it } from "../../core/test/lib/effect"
import { ServerAuth } from "../src/auth"
import { ServerProcess } from "../src/process"
it.live("keeps native HTTP SSE stream IDs and records private fanout only when enabled", () =>
  Effect.gen(function* () {
    HangDiagnostics.diagnostics.sample()
    const directory = path.join(Global.Path.log, "hang-diagnostics")
    const files = () =>
      existsSync(directory) ? Array.from(new Bun.Glob("*.jsonl").scanSync({ cwd: directory, absolute: true })) : []
    const before = new Set(files())
    yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* ServerProcess.start<never, never>({
          hostname: "127.0.0.1",
          port: 0,
          password: "F022_SYNTHETIC_AUTH_SECRET",
          app: { version: "f022-native-test" },
          database: { path: ":memory:" },
          config: { project: false, claude: false, content: "{}" },
          models: { fetch: false },
          fs: { filewatcher: false },
          fetch: () => {
            throw new Error("Unexpected outbound request")
          },
        })
        const subscribe = Effect.acquireRelease(
          Effect.promise(async () => {
            const response = await fetch(new URL("/api/event", HttpServer.formatAddress(server.address)), {
              headers: { authorization: `Basic ${btoa("opencode:F022_SYNTHETIC_AUTH_SECRET")}` },
            })
            expect(response.status).toBe(200)
            if (!response.body) throw new Error("Event response has no body")
            return response.body.getReader()
          }),
          (reader) => Effect.promise(() => reader.cancel()),
        )
        const first = yield* subscribe
        const second = yield* subscribe
        const connected = yield* Effect.promise(() =>
          Promise.all([readUntil(first, "server.connected"), readUntil(second, "server.connected")]),
        )
        const streams = connected.map((text) => /"stream":"([0-9a-f-]{36})"/u.exec(text)?.[1])
        expect(streams).toEqual([expect.any(String), expect.any(String)])
        expect(new Set(streams).size).toBe(2)
        yield* server.updateAvailable("F022_PAYLOAD_SECRET_" + "\u00e9".repeat(140_000))
        yield* Effect.promise(() =>
          Promise.all([
            readUntil(first, "installation.update-available"),
            readUntil(second, "installation.update-available"),
          ]),
        )
      }),
    )
    const created = files().filter((file) => !before.has(file))
    if (!HangDiagnostics.diagnostics.enabled) {
      expect(created).toHaveLength(0)
      return
    }
    expect(created).toHaveLength(1)
    const text = yield* Effect.promise(() => Bun.file(created[0]).text())
    expect(text).not.toContain("F022_PAYLOAD_SECRET_")
    expect(text).not.toContain("F022_SYNTHETIC_AUTH_SECRET")
    expect(text).not.toContain(btoa("opencode:F022_SYNTHETIC_AUTH_SECRET"))
    const decode = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          kind: Schema.String,
          events: Schema.optionalKey(
            Schema.Struct({
              types: Schema.Array(
                Schema.Struct({
                  type: Schema.String,
                  publications: Schema.Number,
                  encodes: Schema.Number,
                  offers: Schema.Number,
                  drains: Schema.Number,
                  encodedChars: Schema.Number,
                  encodedBytes: Schema.Number,
                }),
              ),
            }),
          ),
          subscribers: Schema.optionalKey(
            Schema.Struct({ active: Schema.Number, connected: Schema.Number, disconnected: Schema.Number }),
          ),
        }),
      ),
    )
    const rows = text
      .trim()
      .split("\n")
      .map((line) => decode(line))
    const updates = rows
      .flatMap((row) => row.events?.types ?? [])
      .filter((row) => row.type === "installation.update-available")
    expect(updates.reduce((count, row) => count + row.publications, 0)).toBe(1)
    expect(updates.reduce((count, row) => count + row.encodes, 0)).toBe(1)
    expect(updates.reduce((count, row) => count + row.offers, 0)).toBe(2)
    expect(updates.reduce((count, row) => count + row.drains, 0)).toBe(2)
    expect(updates.reduce((count, row) => count + row.encodedBytes - row.encodedChars, 0)).toBe(140_000)
    const connected = rows.flatMap((row) => row.events?.types ?? []).filter((row) => row.type === "server.connected")
    expect(connected.reduce((count, row) => count + row.publications, 0)).toBe(0)
    expect(connected.reduce((count, row) => count + row.encodes, 0)).toBe(2)
    expect(connected.reduce((count, row) => count + row.offers, 0)).toBe(2)
    expect(connected.reduce((count, row) => count + row.drains, 0)).toBe(2)
    expect(rows.reduce((count, row) => count + (row.subscribers?.connected ?? 0), 0)).toBe(2)
    expect(rows.reduce((count, row) => count + (row.subscribers?.disconnected ?? 0), 0)).toBe(2)
    expect(rows.at(-1)).toMatchObject({ kind: "shutdown", subscribers: { active: 0 } })
  }),
)

it.live("authenticates API requests behind the frontend transform while allowing browser preflight", () =>
  Effect.gen(function* () {
    const fallback = "fallback".repeat(256)
    const server = yield* ServerProcess.start<never, never>(
      {
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        cors: ["http://192.168.1.10:3001", "https://example.com"],
        app: { version: "test-version" },
        database: { path: ":memory:" },
      },
      undefined,
      (api) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const url = new URL(request.url, "http://localhost")
          if (url.pathname === "/api" || url.pathname.startsWith("/api/") || url.pathname === "/openapi.json")
            return yield* api
          return HttpServerResponse.raw(fallback, { contentType: "text/plain" })
        }),
    )
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:3000",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      }),
    )

    expect(response.status).toBe(204)
    expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:3000")
    expect(response.headers.get("access-control-allow-headers")).toBe("authorization")

    const status = yield* Effect.promise(() =>
      fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
        headers: {
          authorization: `Basic ${btoa("opencode:secret")}`,
          origin: "http://localhost:3000",
        },
      }),
    )

    expect(status.status).toBe(200)
    expect(status.headers.get("access-control-allow-origin")).toBe("http://localhost:3000")
    expect(yield* Effect.promise(() => status.json())).toMatchObject({ version: "test-version" })

    yield* Effect.forEach(
      ["http://192.168.1.10:3001", "https://example.com", "https://untrusted.example.com"],
      (origin) =>
        Effect.gen(function* () {
          const allowed = origin === "https://untrusted.example.com" ? null : origin
          const preflight = yield* Effect.promise(() =>
            fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
              method: "OPTIONS",
              headers: {
                origin,
                "access-control-request-method": "GET",
                "access-control-request-headers": "authorization",
              },
            }),
          )
          expect(preflight.status).toBe(204)
          expect(preflight.headers.get("access-control-allow-origin")).toBe(allowed)

          const status = yield* Effect.promise(() =>
            fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), {
              headers: { origin, authorization: `Basic ${btoa("opencode:secret")}` },
            }),
          )
          expect(status.status).toBe(200)
          expect(status.headers.get("access-control-allow-origin")).toBe(allowed)
          yield* Effect.promise(() => status.arrayBuffer())

          const denied = yield* Effect.promise(() =>
            fetch(new URL("/api/info", HttpServer.formatAddress(server.address)), { headers: { origin } }),
          )
          expect(denied.status).toBe(401)
          expect(denied.headers.get("access-control-allow-origin")).toBe(allowed)
          yield* Effect.promise(() => denied.arrayBuffer())
        }),
    )

    const event = yield* Effect.promise(() =>
      fetch(new URL("/api/event", HttpServer.formatAddress(server.address)), {
        headers: {
          "accept-encoding": "br",
          authorization: `Basic ${btoa("opencode:secret")}`,
        },
      }),
    )
    expect(event.status).toBe(200)
    expect(event.headers.get("content-encoding")).toBeNull()
    const body = event.body
    if (!body) return yield* Effect.die(new Error("Event response has no body"))
    const reader = body.getReader()
    yield* Effect.promise(() => readUntil(reader, "server.connected"))
    yield* server.updateAvailable("2.0.0")
    yield* Effect.promise(() => readUntil(reader, "installation.update-available"))
    yield* server.updated("2.0.0")
    yield* Effect.promise(() => readUntil(reader, "installation.updated"))
    yield* Effect.promise(() => reader.cancel())

    const missing = yield* Effect.promise(() =>
      fetch(new URL("/missing", HttpServer.formatAddress(server.address)), {
        headers: {
          "accept-encoding": "br",
          authorization: `Basic ${btoa("opencode:secret")}`,
        },
      }),
    )
    expect(missing.status).toBe(200)
    expect(missing.headers.get("content-encoding")).toBe("br")
    expect(missing.headers.get("content-type")).toBe("text/plain")
    expect(missing.headers.get("vary")?.toLowerCase()).toContain("accept-encoding")
    expect(yield* Effect.promise(() => missing.text())).toBe(fallback)

    yield* Effect.forEach(["/api", "/api/missing", "/openapi.json"], (pathname) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => fetch(new URL(pathname, HttpServer.formatAddress(server.address))))
        expect(response.status).toBe(401)
        expect(yield* Effect.promise(() => response.json())).toEqual({
          _tag: "UnauthorizedError",
          message: "Authentication required",
        })
      }),
    )

    yield* Effect.forEach(["/", "/workspace/example", "/_assets/app.js", "/icons/icon.svg", "/sw.js"], (pathname) =>
      Effect.gen(function* () {
        yield* Effect.forEach(["GET", "HEAD"], (method) =>
          Effect.gen(function* () {
            yield* Effect.forEach([undefined, `Basic ${btoa("opencode:wrong")}`], (authorization) =>
              Effect.gen(function* () {
                const response = yield* Effect.promise(() =>
                  fetch(new URL(pathname, HttpServer.formatAddress(server.address)), {
                    method,
                    headers: authorization ? { authorization } : undefined,
                  }),
                )
                expect(response.status).toBe(200)
                expect(response.headers.get("www-authenticate")).toBeNull()
                expect(yield* Effect.promise(() => response.text())).toBe(method === "HEAD" ? "" : fallback)
              }),
            )
            const response = yield* Effect.promise(() =>
              fetch(new URL(pathname, HttpServer.formatAddress(server.address)), {
                method,
                headers: { authorization: `Basic ${btoa("opencode:secret")}` },
              }),
            )
            expect(response.status).toBe(200)
            expect(yield* Effect.promise(() => response.text())).toBe(method === "HEAD" ? "" : fallback)
          }),
        )
      }),
    )
  }),
)

it.live("pairing links sign in browsers with a cookie and API clients with a token", () =>
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test-version" },
      database: { path: ":memory:" },
      // Pairing reads managed policy, which loads config.
      models: { fetch: false },
    })
    const base = HttpServer.formatAddress(server.address)
    const request = (pathname: string, init?: RequestInit) =>
      Effect.promise(() => fetch(new URL(pathname, base), { redirect: "manual", ...init }))
    const pair = Effect.gen(function* () {
      const response = yield* request("/api/pair", {
        method: "POST",
        headers: { authorization: `Basic ${btoa("opencode:secret")}` },
      })
      expect(response.status).toBe(200)
      return (yield* Effect.promise(() => response.json())) as { code: string; expires_in: number }
    })

    const rejected = yield* request("/api/pair", { method: "POST" })
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get("www-authenticate")).toBe('Basic realm="Secure Area"')
    // A Basic challenge on fetch makes browsers show a native prompt instead of the app's sign-in screen.
    const fetched = yield* request("/api/info", { headers: { "sec-fetch-mode": "cors" } })
    expect(fetched.status).toBe(401)
    expect(fetched.headers.get("www-authenticate")).toBeNull()

    const browser = yield* pair
    expect(browser.expires_in).toBe(300)
    const redirect = yield* request(`/auth/connect/${browser.code}`, { headers: { accept: "text/html" } })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get("location")).toBe("/")
    const setCookie = redirect.headers.get("set-cookie") ?? ""
    expect(setCookie).toContain(`opencode_session_${new URL(base).port}=`)
    expect(setCookie).toContain("HttpOnly")
    expect(setCookie).toContain("SameSite=Lax")
    expect(setCookie).toContain(`Max-Age=${ServerAuth.SESSION_COOKIE_SECONDS}`)
    const cookie = setCookie.split(";")[0]

    const reused = yield* request(`/auth/connect/${browser.code}`, { headers: { accept: "text/html" } })
    expect(reused.status).toBe(401)
    expect(yield* Effect.promise(() => reused.text())).toContain("opencode pair")

    expect((yield* request("/api/info", { headers: { cookie } })).status).toBe(200)
    expect((yield* request("/api/info", { headers: { cookie, origin: base } })).status).toBe(200)
    expect((yield* request("/api/info", { headers: { cookie, origin: "http://127.0.0.1:1" } })).status).toBe(401)
    expect((yield* request("/api/info", { headers: { cookie: `${cookie}x` } })).status).toBe(401)

    const client = yield* pair
    const redeemed = yield* request(`/auth/connect/${client.code}`)
    expect(redeemed.status).toBe(200)
    const session = (yield* Effect.promise(() => redeemed.json())) as { token: string }
    expect(
      (yield* request("/api/info", { headers: { authorization: `Basic ${btoa(`opencode:${session.token}`)}` } }))
        .status,
    ).toBe(200)
    expect((yield* request(`/auth/connect/${client.code}`)).status).toBe(401)
    expect((yield* request("/auth/connect/unknown")).status).toBe(401)
  }),
)

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, expected: string) {
  const decoder = new TextDecoder()
  let text = ""
  while (true) {
    const next = await reader.read()
    if (next.done) throw new Error(`Event stream ended before ${expected}`)
    text += decoder.decode(next.value, { stream: true })
    if (text.includes(expected) && text.endsWith("\n\n")) return text
  }
}

it.live("server info lists remote URLs alongside local addresses while they are available", () =>
  Effect.gen(function* () {
    const remote = { urls: ["https://example.opentunnel.xyz"] as ReadonlyArray<string> }
    const server = yield* ServerProcess.start<never, never>(
      { hostname: "127.0.0.1", port: 0, password: "secret", database: { path: ":memory:" } },
      undefined,
      undefined,
      () => remote.urls,
    )
    const base = HttpServer.formatAddress(server.address)
    const info = () =>
      Effect.promise(() =>
        fetch(new URL("/api/info", base), { headers: { authorization: `Basic ${btoa("opencode:secret")}` } }).then(
          (response) => response.json() as Promise<{ urls: ReadonlyArray<string> }>,
        ),
      )

    expect((yield* info()).urls).toEqual([base, "https://example.opentunnel.xyz"])
    remote.urls = []
    expect((yield* info()).urls).toEqual([base])
  }),
)

function rawHttpStatus(port: number, rawTarget: string, extraHeaders = "") {
  return new Promise<number>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    let data = ""
    socket.on("connect", () => {
      socket.write(`GET ${rawTarget} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${extraHeaders}Connection: close\r\n\r\n`)
    })
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8")
    })
    socket.on("end", () => {
      const match = /^HTTP\/1\.1 (\d{3})/.exec(data)
      if (!match) return reject(new Error(`Unexpected HTTP response: ${JSON.stringify(data.slice(0, 200))}`))
      resolve(Number(match[1]))
    })
    socket.on("error", reject)
  })
}

it.live("rejects raw path-traversal ticket smuggling, //api cross-site bypass, and malformed //host URLs cleanly", () =>
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      database: { path: ":memory:" },
    })
    const port = Number(new URL(HttpServer.formatAddress(server.address)).port)
    const auth = `Authorization: Basic ${btoa("opencode:secret")}\r\n`

    expect(
      yield* Effect.promise(() =>
        rawHttpStatus(port, "/api/experimental/machine/file/read;path=gpu%3A%2Fetc%2Fpasswd&a=/../read?ticket=1"),
      ),
    ).toBe(401)
    expect(
      yield* Effect.promise(() =>
        rawHttpStatus(port, "/x/%2e%2e/api/experimental/machine/file/read?path=gpu%3A%2Fetc%2Fpasswd&ticket=1"),
      ),
    ).toBe(401)
    expect(yield* Effect.promise(() => rawHttpStatus(port, "//a:b/api/info"))).toBe(401)
    expect(yield* Effect.promise(() => rawHttpStatus(port, "//a:b/api/info", auth))).toBe(404)
    expect(
      yield* Effect.promise(() =>
        rawHttpStatus(
          port,
          "//api/info",
          `${auth}Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\n`,
        ),
      ),
    ).toBe(403)
  }),
)
