import { expect, test } from "@playwright/test"
import {
  assistantMessage,
  directory,
  historyMessages,
  messageUpdated,
  partDelta,
  partUpdated,
  projectID,
  setupTimeline,
  textPart,
  userMessage,
} from "./fixture"

test("keeps the reading position while streaming content grows after scrolling up", async ({
  page,
  context,
  baseURL,
}) => {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin === baseURL && !url.pathname.startsWith("/api/")) return route.continue()
    return route.abort()
  })
  await page.addInitScript(
    ({ directory, projectID }) => {
      const fetch = window.fetch.bind(window)
      const mockFetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const path = new URL(request.url).pathname
        if (path === "/api/location")
          return Promise.resolve(Response.json({ directory, project: { id: projectID, directory } }))
        if (path === "/api/model/default") return Promise.resolve(Response.json({ data: null }))
        return fetch(request)
      }
      Object.defineProperty(window, "fetch", { configurable: true, writable: true, value: mockFetch })
    },
    { directory, projectID },
  )

  const id = "prt_reading_stream_output"
  const timeline = await setupTimeline(page, {
    messages: [
      ...historyMessages(24),
      userMessage(),
      assistantMessage([textPart(id, "Streaming begins")], { completed: false }),
    ],
    viewport: { width: 1400, height: 700 },
    reducedMotion: true,
    protocol: "v2",
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await expect(page.getByText("Streaming begins")).toBeVisible()
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000)
  await page.getByRole("button", { name: /jump to latest/i }).click()
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(10)
  await scroller.hover()
  const start = await scroller.evaluate((el) => el.scrollTop)
  await page.mouse.wheel(0, -600)
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(start - 200)
  await expect(page.getByRole("button", { name: /jump to latest/i })).toBeVisible()

  for (let index = 1; index <= 3; index++) {
    const value = `Scrolling update ${index}\n\n${"Growing streamed content. ".repeat(index * 100)}`
    await timeline.send(partUpdated(textPart(id, value)))
    await expect(page.getByText(`Scrolling update ${index}`, { exact: false })).toHaveCount(1)
    const previous = await scroller.evaluate((el) => el.scrollTop)
    await page.mouse.wheel(0, -250)
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(previous - 100)
  }

  const anchor = await scroller.evaluate((el) => {
    const view = el.getBoundingClientRect()
    const row = [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")].find((item) => {
      const rect = item.getBoundingClientRect()
      return rect.top >= view.top && rect.bottom <= view.bottom
    })
    return row ? { key: row.dataset.timelineKey, top: row.getBoundingClientRect().top - view.top } : undefined
  })
  expect(anchor?.key).toBeTruthy()
  if (!anchor?.key) return

  const height = await scroller.evaluate((el) => el.scrollHeight)
  for (let index = 1; index <= 8; index++) {
    const value = `Streaming update ${index}\n\n${"Growing streamed content. ".repeat(index * 100)}`
    await timeline.send(partUpdated(textPart(id, value)))
    await expect(page.getByText(`Streaming update ${index}`, { exact: false })).toHaveCount(1)
  }
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(height + 50)

  const row = scroller.locator(`[data-timeline-key="${anchor.key}"]`)
  await expect(row).toHaveCount(1)
  const top = await row.evaluate(
    (el) => el.getBoundingClientRect().top - el.closest(".scroll-view__viewport")!.getBoundingClientRect().top,
  )
  expect(Math.abs(top - anchor.top)).toBeLessThan(20)
  await expect(page.getByRole("button", { name: /jump to latest/i })).toBeVisible()
})

test("keeps a reader's position as new message and part rows stream during scrolling", async ({
  page,
  context,
  baseURL,
}) => {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin === baseURL && !url.pathname.startsWith("/api/")) return route.continue()
    return route.abort()
  })
  await page.addInitScript(
    ({ directory, projectID }) => {
      const fetch = window.fetch.bind(window)
      const mockFetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const path = new URL(request.url).pathname
        if (path === "/api/location")
          return Promise.resolve(Response.json({ directory, project: { id: projectID, directory } }))
        if (path === "/api/model/default") return Promise.resolve(Response.json({ data: null }))
        return fetch(request)
      }
      Object.defineProperty(window, "fetch", { configurable: true, writable: true, value: mockFetch })
    },
    { directory, projectID },
  )

  const timeline = await setupTimeline(page, {
    messages: [
      ...historyMessages(24),
      userMessage(),
      assistantMessage([textPart("prt_initial_stream", "Initial response")]),
    ],
    viewport: { width: 1400, height: 700 },
    reducedMotion: true,
    protocol: "v2",
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await expect(page.getByText("Initial response")).toBeVisible()
  await page.getByRole("button", { name: /jump to latest/i }).click()
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(10)
  await scroller.hover()
  const start = await scroller.evaluate((el) => el.scrollTop)
  const next = assistantMessage([], { id: "msg_1002_streamed_assistant", completed: false })
  await Promise.all([page.mouse.wheel(0, -600), timeline.send(messageUpdated(next.info))])
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(start - 200)
  const anchor = await scroller.evaluate((el) => {
    const view = el.getBoundingClientRect()
    const row = [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")].find((item) => {
      const rect = item.getBoundingClientRect()
      return rect.top >= view.top && rect.bottom <= view.bottom
    })
    return row ? { key: row.dataset.timelineKey, top: row.getBoundingClientRect().top - view.top } : undefined
  })
  expect(anchor?.key).toBeTruthy()
  if (!anchor?.key) throw new Error("No visible timeline anchor")

  const id = "prt_new_streamed_row"
  await timeline.send(
    partUpdated({ ...textPart(id, "New streamed row"), sessionID: next.info.sessionID, messageID: next.info.id }),
  )
  await expect(page.getByText("New streamed row", { exact: false })).toHaveCount(1)
  await timeline.send(partDelta(id, ` ${"new text ".repeat(200)}`, next.info.id))
  await expect(page.getByText("New streamed row new text", { exact: false })).toHaveCount(1)
  const row = scroller.locator(`[data-timeline-key="${anchor.key}"]`)
  await expect(row).toHaveCount(1)
  await expect
    .poll(() =>
      row.evaluate(
        (el) => el.getBoundingClientRect().top - el.closest(".scroll-view__viewport")!.getBoundingClientRect().top,
      ),
    )
    .toBeCloseTo(anchor.top, 0)
  await expect(page.getByRole("button", { name: /jump to latest/i })).toBeVisible()
})
