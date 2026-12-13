import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { createData } from "@opencode/client/solid"
import { createDesktopData } from "@/runtime/server/data"
import { createRoot } from "solid-js"
import { createNewSessionStartStore } from "./composer-adapter"

test.each(["lost", "adopted", "unclaimed", "cancel"])("F015 stalled committed create: %s", async (scenario) => {
  const committed = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const ids: string[] = []
  const removed: string[] = []
  const directory = "/linked"
  const projectID = "proj_linked"

  const api = OpenCode.make({
    baseUrl: "http://fixture.invalid",
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)

        if (request.method === "DELETE") {
          removed.push(new URL(request.url).pathname)

          return new Response(null, { status: 204 })
        }

        const { id } = await request.json()
        ids.push(id)

        if (ids.length === 1) {
          committed.resolve()
          await release.promise

          if (scenario === "lost") throw new Error("lost response")
        }

        return Response.json({ data: { id, projectID, location: { directory }, time: { created: 1, updated: 1 } } })
      },
      { preconnect() {} },
    ),
  })

  await createRoot(async (dispose) => {
    const data = createDesktopData({
      data: createData({ api: () => api, directory, event: { on: () => () => {}, listen: () => () => {} } }),
      remove: (sessionID) => api.session.remove({ sessionID }),
      bookmark: {
        update: (sessionID, bookmarked) => api.session.update({ sessionID, experimental: { bookmarked } }),
        get: (sessionID) => api.session.get({ sessionID }),
      },
    })

    const start = createNewSessionStartStore()

    const send = () => {
      const record = start.preparation.forDestination(directory, api, true)
      const sessionID = record.id
      const signal = new AbortController()
      const done = Promise.withResolvers<void>()
      const workspace = { type: "existing", directory } as const

      start.start({ type: "start", sessionID, workspace, mcp: {}, toggling: false }, () => async (effect) => {
        if (effect.type === "tab.rollback") signal.abort()

        if (effect.type === "session.create")
          done.resolve(
            start.preparation.create(
              record,
              data.session,
              { id: sessionID, location: { directory } },
              projectID,
              signal.signal,
              () => api,
            ),
          )
      })

      return done.promise
    }

    try {
      const first = send()
      await committed.promise
      start.dispatch(
        scenario === "cancel" ? { type: "cancel", attempt: 1 } : { type: "timed-out", attempt: 1, phase: "session" },
      )

      if (scenario === "adopted") await send()
      release.resolve()

      if (scenario === "lost") await expect(first).rejects.toBeDefined()
      else await first

      if (scenario !== "adopted") await send()

      if (scenario === "lost" || scenario === "adopted") {
        expect(ids).toEqual([ids[0], ids[0]])
        expect(removed).toEqual([])
      } else {
        expect(removed).toEqual([`/api/session/${ids[0]}`])
        expect(ids[1]).not.toBe(ids[0])
      }
    } finally {
      release.resolve()
      dispose()
    }
  })
})

test.each(["cancel", "timed-out"] as const)("F015 %s retires only the abandoned pending ID", (type) => {
  createRoot((dispose) => {
    const api = OpenCode.make({ baseUrl: "http://fixture.invalid" })
    const start = createNewSessionStartStore()
    const reserve = () => start.preparation.forDestination("/linked", api, true)
    const sessionID = reserve().id
    const workspace = { type: "existing", directory: "/linked" } as const

    start.start({ type: "start", sessionID, workspace, mcp: {}, toggling: false }, () => async () => {})
    start.dispatch({ type, attempt: 0, phase: "session" })
    expect(reserve().id).toBe(sessionID)
    start.dispatch({ type, attempt: 1, phase: "session" })
    expect(reserve().id).not.toBe(sessionID)
    dispose()
  })
})

test("F015 an ambiguous session create has one reserved ID until the draft changes destination", () => {
  createRoot((dispose) => {
    const api = OpenCode.make({ baseUrl: "http://fixture.invalid" })
    const store = createNewSessionStartStore().preparation
    const original = store.forDestination("/linked", api, true)
    expect(original.id).toBeDefined()
    expect(store.forDestination("/linked", api, true).id).toBe(original.id)
    expect(store.forDestination("/linked", api, false).id).not.toBe(original.id)
    store.invalidate("/other", api)
    expect(store.forDestination("/linked", api, true).id).not.toBe(original.id)
    dispose()
  })
})
