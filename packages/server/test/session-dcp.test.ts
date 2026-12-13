import { expect } from "bun:test"
import { NodeHttpServer } from "@effect/platform-node"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { AbsolutePath } from "@opencode/schema/schema"
import { Workspace } from "@opencode/schema/workspace"
import { Context, Effect } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { rename, symlink } from "node:fs/promises"
import { createServer, request } from "node:http"
import path from "node:path"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const options = {
  database: { path: ":memory:" },
  models: { fetch: false },
  fs: { filewatcher: false },
  config: { project: false, claude: false },
  password: "synthetic-origin",
}
const authorization = `Basic ${btoa(`opencode:${options.password}`)}`
const route = (id: string) => `/api/experimental/session/${id}/dcp`
const save = (root: string, id: string, totalPruneTokens: number) =>
  Effect.promise(() =>
    Bun.write(
      path.join(root, "opencode/storage/plugin/dcp", `${id}.json`),
      JSON.stringify({ prune: {}, stats: { totalPruneTokens } }),
    ),
  )

it.live("DCP authenticates before lookup and serves only the selected local session without caching", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const directory = (yield* tmpdirScoped()).path
    const alias = path.join(root, "alias;#")
    yield* Effect.promise(() => symlink(directory, alias))
    const server = yield* ServerFetch.makeWithContext(options)
    const sessions = Context.get(server.context, Session.Service)
    const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
    const get = (url: string, headers: Record<string, string> = {}) =>
      withEnv({ XDG_DATA_HOME: root }, () =>
        Effect.promise(() => server.handler(new Request(`http://local.invalid${url}`, { headers }))),
      )
    const missing = route(Session.ID.create())
    const unauthorized = yield* get(missing)
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get("cache-control")).toBe("no-store")
    const notFound = yield* get(missing, { authorization })
    expect(notFound.status).toBe(404)
    expect(notFound.headers.get("cache-control")).toBe("no-store")
    const url = route(session.id)
    const disabled = yield* Effect.promise(() =>
      server.handler(
        new Request("http://local.invalid/api/experimental/workspace/wrk_disabled/dispatch", {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ method: "GET", path: url, headers: {} }),
        }),
      ),
    )
    expect(disabled.status).toBe(403)
    expect(disabled.headers.get("cache-control")).toBe("no-store")
    const absent = yield* get(url, { authorization })
    expect(absent.status).toBe(200)
    expect(absent.headers.get("cache-control")).toBe("no-store")
    expect(yield* Effect.promise(() => absent.json())).toMatchObject({
      data: { sessionID: session.id, state: "absent" },
    })
    yield* save(root, session.id, 12)
    const read = yield* get(`${url}?directory=${encodeURIComponent(alias)}`, {
      authorization,
      "x-opencode-directory": alias,
    })
    expect(read.status).toBe(200)
    expect(yield* Effect.promise(() => read.json())).toMatchObject({
      data: { sessionID: session.id, stats: { historicalRemovedTokens: 12 } },
    })
    expect((yield* get(url, { authorization, "x-opencode-directory": root })).status).toBe(403)
    expect((yield* get(url, { authorization, "x-opencode-workspace": "wrk_other" })).status).toBe(403)
    expect((yield* get(url, { authorization, "x-opencode-directory": "%ZZ" })).status).toBe(400)
    const malformed = yield* get(`${url}?directory=%FF`, { authorization })
    expect(malformed.status).toBe(400)
    expect(malformed.headers.get("cache-control")).toBe("no-store")
  }),
)

it.live("DCP checks every scope hint before dispatch and reads only the authorized prefixed backend", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const remote = (yield* tmpdirScoped()).path
    const directory = AbsolutePath.make(path.join(remote, "project, feature"))
    const workspaceID = Workspace.ID.make("wrk_remote")
    const target = yield* ServerFetch.makeWithContext({ ...options, password: "synthetic-backend" })
    const sessions = Context.get(target.context, Session.Service)
    yield* Effect.promise(() => Bun.write(path.join(directory, "marker"), "remote"))
    const session = yield* sessions.create({ location: { directory } })
    const hidden = path.join(remote, "backend-only")
    yield* Effect.promise(() => rename(directory, hidden))
    const url = route(session.id)
    yield* save(root, session.id, 12)
    yield* save(remote, session.id, 321)
    const seen: Request[] = []
    const run = Effect.runPromiseWith(yield* Effect.context())
    const backend = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            seen.push(req)
            if (seen.length === 1) await rename(hidden, directory)
            const address = new URL(req.url)
            if (!address.pathname.startsWith("/adapter/")) return new Response(null, { status: 404 })
            address.pathname = address.pathname.slice("/adapter".length)
            return run(
              withEnv({ XDG_DATA_HOME: remote }, () =>
                Effect.promise(() => target.handler(new Request(address, { headers: req.headers }))),
              ),
            )
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    )
    const origin = yield* ServerFetch.makeWithContext({
      ...options,
      experimental: {
        workspaceTargets: [
          {
            id: workspaceID,
            url: `http://127.0.0.1:${backend.port}/adapter/`,
            password: "synthetic-backend",
            directory,
            operations: ["experimental.session.dcp"],
          },
        ],
      },
    })
    const db = Context.get(origin.context, Database.Service).db
    const local = Context.get(origin.context, Session.Service)
    const parent = yield* local.create({ location: { directory: AbsolutePath.make(root) } })
    yield* db
      .insert(SessionTable)
      .values({
        id: session.id,
        project_id: parent.projectID,
        directory,
        workspace_id: workspaceID,
        slug: "remote",
        version: "test",
      })
    const node = createServer()
    const http = yield* NodeHttpServer.make(() => node, { port: 0, host: "127.0.0.1" })
    yield* Effect.addFinalizer(() => Effect.sync(() => node.closeAllConnections()))
    yield* http
      .serve(Context.get(origin.context, HttpRouter.HttpRouter).asHttpEffect())
      .pipe(Effect.provide(NodeHttpServer.layerHttpServices))
    const address = new URL(url, HttpServer.formatAddress(http.address))
    const get = (headers: string[], query = "") =>
      withEnv({ XDG_DATA_HOME: root }, () =>
        Effect.promise(
          () =>
            new Promise<Response>((resolve, reject) => {
              const client = request(
                address.href + query,
                { headers: ["Host", address.host, "Authorization", authorization, ...headers], agent: false },
                (res) => {
                  const chunks: Buffer[] = []
                  res.on("data", (chunk) => chunks.push(chunk))
                  res.once("error", reject)
                  res.once("end", () =>
                    resolve(
                      new Response(Buffer.concat(chunks), {
                        status: res.statusCode,
                        headers: { "cache-control": res.headers["cache-control"] ?? "" },
                      }),
                    ),
                  )
                },
              )
              client.once("error", reject)
              client.end()
            }),
        ),
      )
    const key = "x-opencode-directory"
    const ws = "x-opencode-workspace"
    const encoded = encodeURIComponent(directory)
    for (const suffix of [";workspaceID=wrk_other", `;directory=${root}`, "?note=x;workspaceID=wrk_other"]) {
      const ambiguous = yield* get([], suffix)
      expect(ambiguous.status).toBe(400)
      expect(ambiguous.headers.get("cache-control")).toBe("no-store")
    }
    for (const headers of [
      [key, path.join(remote, "project"), key, "feature"],
      [key, directory, key, directory],
      [ws, workspaceID, ws, workspaceID],
      [ws, "wrk_other"],
      [key, root],
    ]) {
      expect((yield* get(headers, `?directory=${encoded}&workspaceID=${workspaceID}`)).status).toBe(403)
    }
    for (const query of [
      `directory=${encoded}&directory=${root}`,
      `workspaceID=wrk_other&workspaceID=${workspaceID}`,
      `location[directory]=${root}`,
      "workspace=wrk_other",
    ]) {
      expect((yield* get([key, directory, ws, workspaceID], `?${query}`)).status).toBe(403)
    }
    const dispatch = (suffix: string) =>
      Effect.promise(() =>
        origin.handler(
          new Request(`http://local.invalid/api/experimental/workspace/${workspaceID}/dispatch`, {
            method: "POST",
            headers: { authorization, "content-type": "application/json" },
            body: JSON.stringify({ method: "GET", path: url + suffix, headers: {} }),
          }),
        ),
      )
    for (const suffix of ["?note=x;workspaceID=wrk_other", "#workspaceID=wrk_other"]) {
      const ambiguous = yield* dispatch(suffix)
      expect(ambiguous.status).toBe(400)
      expect(ambiguous.headers.get("cache-control")).toBe("no-store")
    }
    const conflict = yield* dispatch(`?location[workspaceID]=wrk_other`)
    expect(conflict.status).toBe(409)
    expect(conflict.headers.get("cache-control")).toBe("no-store")
    expect((yield* dispatch(`?location[Directory]=${root}`)).status).toBe(409)
    expect(seen).toHaveLength(0)
    const read = yield* get(
      [key, directory, ws, workspaceID, "cookie", "origin=private"],
      `?directory=${encoded}&directory=${encoded}&workspaceID=${workspaceID}`,
    )
    expect(read.status).toBe(200)
    expect(read.headers.get("cache-control")).toBe("no-store")
    expect(yield* Effect.promise(() => read.json())).toMatchObject({
      data: { sessionID: session.id, stats: { historicalRemovedTokens: 321 } },
    })
    expect(seen.length).toBeGreaterThan(0)
    const dispatched = yield* dispatch("")
    expect(dispatched.status).toBe(200)
    expect(yield* Effect.promise(() => dispatched.json())).toMatchObject({
      data: { sessionID: session.id, stats: { historicalRemovedTokens: 321 } },
    })
    for (const req of seen) {
      expect(req.headers.has(ws)).toBe(false)
      expect(req.headers.has("cookie")).toBe(false)
      expect(req.url).not.toContain(workspaceID)
    }
    yield* Context.get(target.context, Database.Service)
      .db.update(SessionTable)
      .set({ directory: AbsolutePath.make(root) })
    const moved = yield* get([])
    expect(moved.status).toBe(403)
    expect(moved.headers.get("cache-control")).toBe("no-store")
    yield* Effect.promise(() => backend.stop(true))
    for (const failed of [yield* get([]), yield* dispatch("")]) {
      expect(failed.status).toBe(503)
      expect(failed.headers.get("cache-control")).toBe("no-store")
    }
  }),
)
