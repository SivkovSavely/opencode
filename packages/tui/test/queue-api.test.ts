import { expect, test } from "bun:test"
import { createQueueAPI } from "../src/queue/api"
import { createApi, createFetch, json } from "./fixture/tui-client"
import { OpenCode } from "@opencode/client"
import { Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"

test("queue operations refresh owning placement and remove ambient routing headers", async () => {
  let directory = "/fixture/first"
  const scopes: unknown[] = []
  const calls = createFetch(async (url, request) => {
    if (url.pathname === "/api/session/ses_owner")
      return json({ data: { id: "ses_owner", projectID: "owner-project", location: { directory } } })
    if (url.pathname.startsWith("/api/experimental/queue")) {
      expect(request.headers.has("x-opencode-directory")).toBe(false)
      expect(request.headers.has("x-opencode-workspace")).toBe(false)
      expect(request.headers.get("authorization")).toBe("Bearer synthetic-only")
      scopes.push(request.method === "GET" ? Object.fromEntries(url.searchParams) : (await request.json()).scope)
      if (request.method === "POST" && url.pathname === "/api/experimental/queue")
        return json({
          data: {
            id: "request",
            sessionID: "ses_owner",
            state: "pending",
            delivery: "queue",
            created: 0,
            position: 0,
            payload: { kind: "compact", agent: "build", model: { providerID: "fake", id: "fake" } },
          },
        })
      return json({ data: { sessionID: "ses_owner", revision: 0, paused: true, blocked: false, items: [] } })
    }
    return undefined
  })
  const api = OpenCode.make({
    baseUrl: "http://fixture",
    fetch: calls.fetch,
    headers: {
      "x-opencode-directory": "/wrong/startup",
      "x-opencode-workspace": "wrong-workspace",
      authorization: "Bearer synthetic-only",
    },
  })
  const queue = createQueueAPI(() => api)
  await queue.list("ses_owner")
  directory = "/fixture/moved"
  await queue.submit(
    "ses_owner",
    Schema.decodeUnknownSync(SessionQueue.Submit)({
      id: "request",
      payload: { kind: "compact", agent: "build", model: { providerID: "fake", id: "fake" } },
    }),
  )
  await queue.update("ses_owner", { revision: 0, mutation: { action: "pause", paused: true } })
  await queue.flush("ses_owner", 0)
  await queue.list("ses_owner")
  expect(scopes).toEqual([
    { sessionID: "ses_owner", projectID: "owner-project", directory: "/fixture/first" },
    { sessionID: "ses_owner", projectID: "owner-project", directory: "/fixture/moved" },
    { sessionID: "ses_owner", projectID: "owner-project", directory: "/fixture/moved" },
    { sessionID: "ses_owner", projectID: "owner-project", directory: "/fixture/moved" },
    { sessionID: "ses_owner", projectID: "owner-project", directory: "/fixture/moved" },
  ])
})

test("a transport replacement cannot acknowledge the old origin", async () => {
  const response = Promise.withResolvers<Response>()
  const entered = Promise.withResolvers<void>()
  const first = createApi(
    createFetch((url) => {
      if (url.pathname === "/api/session/ses_owner")
        return json({ data: { id: "ses_owner", projectID: "owner-project", location: { directory: "/fixture" } } })
      if (url.pathname === "/api/experimental/queue") {
        entered.resolve()
        return response.promise
      }
      return undefined
    }).fetch,
  )
  let active = first
  const queue = createQueueAPI(() => active)
  const request = queue.list("ses_owner")
  await entered.promise
  active = createApi(createFetch().fetch)
  response.resolve(json({ data: { sessionID: "ses_owner", revision: 1, paused: true, blocked: false, items: [] } }))
  await expect(request).rejects.toThrow("origin changed")
})
