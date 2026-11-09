import { expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { OpenCode } from "@opencode/client"
import { Database } from "../../core/src/database/database"
import { ProjectTable } from "../../core/src/project/sql"
import { SessionTable } from "../../core/src/session/sql"
import { Project } from "@opencode/schema/project"
import { SessionID } from "@opencode/schema/session-id"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionQueue } from "@opencode/schema/session-queue"
import { ServerFetch } from "@opencode/server/fetch"
import { Global } from "@opencode/util/global"
import { testEffect } from "../../core/test/lib/effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { createQueueAPI } from "../../tui/src/queue/api"
import { createQueueController } from "../../tui/src/queue/controller"

const it = testEffect(Layer.empty)

it.live(
  "TUI acknowledges native authenticated Entry receipts through the generated client",
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const path = `${directory.path}/queue.db`
    const sessionID = SessionID.make("ses_tui_http_receipt")
    yield* Effect.scoped(
      Effect.gen(function* () {
        const database = yield* Database.Service
        yield* database.db.insert(ProjectTable).values({
          id: Project.ID.global,
          worktree: AbsolutePath.make(directory.path),
          sandboxes: [],
        })
        yield* database.db.insert(SessionTable).values({
          id: sessionID,
          project_id: Project.ID.global,
          directory: directory.path,
          slug: "receipt",
          version: "fixture",
        })
      }).pipe(
        Effect.provide(Database.layer({ path })),
        Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      ),
    )
    const handler = yield* ServerFetch.make({
      app: { version: "fixture" },
      database: { path },
      config: { directory: directory.path, project: false },
      models: { fetch: false },
      fs: { filewatcher: false },
      password: "synthetic-tui-only",
    })
    const requests: { method: string; path: string }[] = []
    const receipts: unknown[] = []
    let failRead = false
    const api = OpenCode.make({
      baseUrl: "http://opencode.local",
      headers: {
        authorization: `Basic ${btoa("opencode:synthetic-tui-only")}`,
        "x-opencode-directory": "/wrong/startup",
      },
      fetch: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          const url = new URL(request.url)
          requests.push({ method: request.method, path: url.pathname })
          if (url.pathname === "/api/experimental/queue" && request.method === "GET" && failRead)
            return new Response("Synthetic snapshot outage", { status: 503 })
          // Admit-only fixture: exercise the real authenticated handler without scheduling model execution.
          const response = await handler(
            url.pathname === "/api/experimental/queue" && request.method === "POST"
              ? new Request(request, { body: JSON.stringify({ ...(await request.json()), wake: false }) })
              : request,
          )
          if (url.pathname === "/api/experimental/queue" && request.method === "POST")
            receipts.push(await response.clone().json())
          return response
        },
        { preconnect() {} },
      ),
    })
    const queue = createQueueController(createQueueAPI(() => api))
    yield* Effect.addFinalizer(() => Effect.sync(queue.dispose))
    const input = Schema.decodeUnknownSync(SessionQueue.Submit)({
      id: "native-receipt",
      payload: { kind: "compact", agent: "build", model: { providerID: "fake", id: "fake", variant: "default" } },
    })
    const acknowledged = yield* Effect.promise(() => queue.submit(sessionID, input))
    expect(receipts[0]).toMatchObject({ data: { id: input.id, sessionID, state: "pending" } })
    expect(receipts[0]).not.toHaveProperty("data.revision")
    expect(acknowledged).toBe(true)
    expect(queue.pending(sessionID).map((item) => item.id)).toEqual([input.id])
    expect(yield* Effect.promise(() => queue.update(sessionID, { action: "delete", id: input.id }))).toBe(true)
    failRead = true
    expect(yield* Effect.promise(() => queue.submit(sessionID, input))).toBe(true)
    expect(receipts[1]).toMatchObject({ data: { id: input.id, sessionID, state: "deleted" } })
    expect(queue.pending(sessionID)).toEqual([])
    expect(queue.data.errors[sessionID]).toBeTruthy()
    failRead = false
    yield* Effect.promise(() => queue.refresh(sessionID))
    expect(queue.pending(sessionID)).toEqual([])
    expect(requests.filter((item) => item.method === "POST")).toHaveLength(2)
  }),
)
