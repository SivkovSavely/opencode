import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

test("pending steer undo restores the clicked older prompt without interrupting", async () => {
  const sessionID = "ses_pending"
  const path = `/api/session/${sessionID}`
  const mutations: string[] = []
  await using app = await createAppFixture({
    width: 90,
    height: 30,
    args: { sessionID },
    config: { animations: false, experimental: { "new-designs": false } },
    fetch: (url, request) => {
      if (url.pathname === path)
        return json({
          data: {
            id: sessionID,
            title: "Pending",
            projectID: "proj_test",
            location: { directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      if (url.pathname === `${path}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `${path}/inbox` || url.pathname === `${path}/permission`) return json({ data: [] })
      if (url.pathname.startsWith(`${path}/`) && request.method !== "GET") {
        mutations.push(`${request.method} ${url.pathname}`)
        return new Response(null, { status: 204 })
      }
    },
  })
  await app.ready
  for (const [seq, text] of [[1, "Older steer"], [2, "Latest steer"]] as const) {
    app.events.emit({
      id: `evt_${seq}`,
      created: seq,
      type: "session.inbox.enqueued",
      durable: { aggregateID: sessionID, seq, version: 1 },
      data: { sessionID, inboxID: `msg_${seq}`, item: { type: "user", payload: { text }, delivery: "steer" } },
    })
  }
  await app.waitForFrame((frame) => frame.includes("Older steer") && frame.includes("Latest steer"))
  const rows = app.captureCharFrame().split("\n")
  const y = rows.findIndex((row) => row.includes("Older steer"))
  await app.mockMouse.click(rows[y]!.indexOf("Older steer") + 2, y)
  await app.waitForFrame(
    (frame) => frame.includes("Pending steer") && app.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  expect(app.captureCharFrame()).toContain("Move to queue")
  expect(app.captureCharFrame()).toContain("Delete")
  await app.mockInput.typeText("zzzz")
  await app.waitForFrame((frame) => frame.includes("Pending steer") && !frame.includes("Move to queue") && !frame.includes("Delete"))
  app.mockInput.pressKey("u", { ctrl: true })
  await app.waitFor(() => {
    const input = app.renderer.currentFocusedRenderable
    return input instanceof TextareaRenderable && input.plainText === "Older steer"
  })
  expect(mutations).toEqual([`DELETE ${path}/inbox/msg_1`])
})
