import { Schema } from "effect"
import { MockUnauthorized } from "./mock-api"

export function scheduleMock() {
  const rows: Array<{
    id: string
    sessionID: string
    name: string
    when: { type: "interval"; amount: number; unit: "minutes"; immediate: boolean; tz: string }
    tz: string
    action: { type: "prompt"; prompt: string }
    status: "active"
    runCount: number
    revision: number
    anchor: number
    sessionState: "always"
    missed: "latest"
    deferUntilIdle: boolean
    deliveredCount: number
    time: { created: number; updated: number }
  }> = []

  const calls: { method: string; path: string; body?: unknown }[] = []
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let holdPreview = false
  const path = "/api/experimental/automation/recurring"
  const instant = Date.parse("2026-03-10T09:00:00Z")

  return {
    calls,
    arrived: arrived.promise,
    release: release.resolve,
    holdPreview() {
      holdPreview = true
    },
    async fetch(_server: string, request: Request) {
      const url = new URL(request.url)
      const body = request.method === "POST" || request.method === "PATCH" ? await request.json() : undefined
      calls.push({ method: request.method, path: url.pathname, body })

      if (url.pathname === `${path}/preview`) {
        if (holdPreview) {
          holdPreview = false
          arrived.resolve()
          await release.promise

          return Response.json(Schema.encodeSync(MockUnauthorized)(new MockUnauthorized({ message: "stale preview" })), {
            status: 401,
          })
        }

        return Response.json({ data: [instant] })
      }

      if (url.pathname === path && request.method === "GET") return Response.json({ data: rows })

      if (url.pathname === path && request.method === "POST") {
        // SAFETY: both creates in the schedule manager fixture supply a name and prompt and keep the default interval.
        const input = body as Pick<(typeof rows)[number], "sessionID" | "name" | "when"> & { prompt: string }

        const row = {
          id: `sch_mock_${rows.length + 1}`,
          sessionID: input.sessionID,
          name: input.name,
          when: input.when,
          tz: input.when.tz,
          action: { type: "prompt" as const, prompt: input.prompt },
          status: "active" as const,
          runCount: 0,
          revision: 1,
          anchor: instant,
          sessionState: "always" as const,
          missed: "latest" as const,
          deferUntilIdle: false,
          deliveredCount: 0,
          time: { created: instant, updated: instant },
        }

        rows.push(row)

        return Response.json({ data: row })
      }

      const id = url.pathname.slice(path.length + 1).split("/")[0]
      const row = rows.find((item) => item.id === id)

      if (url.pathname.endsWith("/history") && row) {
        return Response.json({
          data: {
            items: [
              {
                id: "occ_mock_1",
                scheduleID: id,
                sessionID: row.sessionID,
                scheduledAt: instant,
                revision: 1,
                status: "delivered",
                text: "mock audit",
                directory: "C:/OpenCode/RuntimeA",
                projectID: `proj_${row.sessionID}`,
                time: { created: instant, updated: instant },
              },
            ],
          },
        })
      }

      if (request.method === "PATCH" && row) {
        Object.assign(row, { name: body.name, action: body.action, revision: row.revision + 1 })

        return Response.json({ data: row })
      }

      if (request.method === "DELETE" && row) {
        rows.splice(rows.indexOf(row), 1)

        return new Response(null, { status: 204 })
      }

      return new Response(null, { status: 404 })
    },
  }
}
