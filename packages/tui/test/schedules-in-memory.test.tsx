import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import type { ScheduleInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

test("schedule dialog previews, creates, edits, shows history and deletes against an in-memory backend", async () => {
  const session = {
    id: "ses_schedules_ui",
    projectID: "project",
    title: "Schedules",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const rows: ScheduleInfo[] = []
  const writes: string[] = []
  const refreshing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await using setup = await createAppFixture({
    width: 100,
    height: 36,
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (!url.pathname.startsWith("/api/experimental/automation/recurring")) return
      if (url.pathname.endsWith("/preview")) return json({ data: [60000] })
      if (url.pathname.endsWith("/history")) return json({ data: { items: [] } })
      if (request.method === "GET") {
        if (rows.length === 2) {
          refreshing.resolve()
          await release.promise
        }
        return json({ data: rows })
      }
      writes.push(`${request.method} ${url.pathname}`)
      if (request.method === "POST") {
        const body = await request.json()
        const row: ScheduleInfo = {
          id: "sch_fixture", sessionID: session.id, status: "active", when: body.when,
          action: { type: "prompt", prompt: body.prompt }, tz: body.when.tz, anchor: 0, revision: 1,
          runCount: 0, deliveredCount: 0, sessionState: body.sessionState, missed: body.missed,
          deferUntilIdle: body.deferUntilIdle, time: { created: 0, updated: 0 },
        }
        rows.push(row)
        return json({ data: row })
      }
      if (request.method === "PATCH") {
        const body = await request.json()
        rows[0] = { ...rows[0], action: body.action, revision: rows[0].revision + 1 }
        return json({ data: rows[0] })
      }
      if (request.method === "DELETE") {
        const index = rows.findIndex((row) => url.pathname === `/api/experimental/automation/recurring/${row.id}`)
        if (index < 0) return json({ message: "Schedule not found" }, { status: 404 })
        rows.splice(index, 1)
        return new Response(null, { status: 204 })
      }
    },
  })
  await setup.ready
  await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  await setup.mockInput.typeText("/recurring")
  await setup.waitForFrame((frame) => frame.includes("Recurring schedules"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("No schedules") && frame.includes("n new"))
  setup.mockInput.pressKey("n")
  await setup.waitForFrame((frame) => frame.includes("Interval amount"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("1970-01-01T00:01:00.000Z"))
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  const prompt = "first prompt\n\n  second line"
  await setup.mockInput.pasteBracketedText(prompt)
  setup.mockInput.pressEscape()
  setup.mockInput.pressKey("s", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("first prompt") && frame.includes("n new"))
  expect(rows[0].action.prompt).toBe(prompt)
  rows[0] = {
    ...rows[0],
    tz: "America/New_York",
    when: { type: "calendar", rule: { type: "daily" }, hour: 19, minute: 1, tz: "America/New_York" },
    name: "Eastern",
  }
  setup.mockInput.pressKey("r")
  await setup.waitForFrame((frame) => frame.includes("Eastern") && frame.includes("n new"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Prompt: first prompt"))
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("1970-01-01T00:01:00.000Z"))
  expect(setup.captureCharFrame()).toContain("1969-12-31 19:01:00 America/New_York")
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  await setup.mockInput.pasteBracketedText(" edited\nthird line")
  setup.mockInput.pressEscape()
  setup.mockInput.pressKey("s", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Eastern") && frame.includes("n new"))
  expect(rows[0].action.prompt).toBe(`${prompt} edited\nthird line`)
  setup.mockInput.pressKey("h")
  await setup.waitForFrame((frame) => frame.includes("sch_fixture") && frame.includes("m older"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => frame.includes("n new"))
  rows.push({ ...rows[0], id: "sch_other", name: "", action: { type: "prompt", prompt: "other prompt" } })
  setup.mockInput.pressKey("r")
  await refreshing.promise
  try {
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("Refreshing schedules")
    expect(setup.captureCharFrame()).not.toContain("p pause/resume")
  } finally {
    release.resolve()
  }
  await setup.waitForFrame((frame) => frame.includes("other prompt"))
  setup.mockInput.pressKey("d")
  await setup.waitForFrame((frame) => frame.includes("Press Enter to confirm"))
  rows.shift()
  setup.events.emit({ id: "evt_schedule", created: 0, type: "schedule.changed", data: { sessionID: session.id } })
  await setup.waitForFrame((frame) => frame.includes("other prompt") && frame.includes("n new"))
  expect(setup.captureCharFrame()).not.toContain("Press Enter to confirm")
  expect(rows.map((row) => row.id)).toEqual(["sch_other"])
  expect(writes.filter((entry) => entry.startsWith("DELETE "))).toEqual([])
  setup.mockInput.pressKey("d")
  await setup.waitForFrame((frame) => frame.includes("Press Enter to confirm"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("No schedules"))
  expect(rows).toEqual([])
  expect(writes.map((entry) => entry.split(" ")[0])).toEqual(["POST", "PATCH", "DELETE"])
  expect(writes.filter((entry) => entry.startsWith("DELETE "))).toEqual([
    "DELETE /api/experimental/automation/recurring/sch_other",
  ])
})
