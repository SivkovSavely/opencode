import { expect, test, type Page } from "@playwright/test"
import { assistantMessage, partUpdated, setupTimeline, textPart, userMessage } from "./fixture"

test.beforeEach(async ({ page, context, baseURL }) => {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin === baseURL && !url.pathname.startsWith("/api/")) return route.continue()
    return route.abort()
  })
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window)
    const mockFetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === "/api/location" || path === "/api/model/default")
        return Promise.resolve(new Response(null, { status: 404 }))
      return fetch(request)
    }
    Object.defineProperty(window, "fetch", { configurable: true, writable: true, value: mockFetch })
  })
})

async function setup(page: Page) {
  const messages = [
    ...Array.from({ length: 150 }, (_, index) =>
      userMessage(undefined, {
        id: `msg_old_${String(index).padStart(4, "0")}`,
        created: 1699999000000 + index * 1000,
      }),
    ),
    userMessage(),
    assistantMessage([textPart("prt_jump_follow", "Initial response")], { completed: false }),
  ]
  const timeline = await setupTimeline(page, {
    messages,
    settings: { newLayoutDesigns: true },
    pageMessages: (_id, limit, before) => {
      const end = before ? Number(before) : messages.length
      const start = Math.max(0, end - limit)
      return { items: messages.slice(start, end), cursor: start ? String(start) : undefined }
    },
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await page.getByRole("button", { name: "Jump to latest", exact: true }).click()
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThanOrEqual(2)
  return { timeline, scroller }
}

test("following resumes after history finishes before the jump dialog closes", async ({ page }) => {
  const { timeline, scroller } = await setup(page)
  await page.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Jump to message...", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.locator(".dialog-jump-to-message-count")).toHaveText("151 of 151 messages", { timeout: 60_000 })
  await expect(dialog.locator(".dialog-jump-to-message-status")).toHaveCount(0)
  await dialog.getByRole("button", { name: "Close", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await timeline.send(partUpdated(textPart("prt_jump_follow", `After history\n\n${"Growing response. ".repeat(3000)}`)))
  await expect(page.getByText(/After history/)).toBeAttached()
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThanOrEqual(2)
})

test("newer wheel intent survives history completing after the jump dialog closes", async ({ page }) => {
  const { timeline, scroller } = await setup(page)
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  await page.route("**/session/*/message**", async (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.has("before") || url.searchParams.has("cursor")) await gate
    await route.fallback()
  })
  const match = (url: URL) =>
    url.pathname.includes("/message") && (url.searchParams.has("before") || url.searchParams.has("cursor"))
  const request = page.waitForRequest((value) => match(new URL(value.url())))
  const response = page.waitForResponse((value) => match(new URL(value.url())))
  await page.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Jump to message...", exact: true }).click()
  await request
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: "Close", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await scroller.hover()
  await page.mouse.wheel(0, -500)
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeGreaterThan(100)
  const height = await scroller.evaluate((el) => el.scrollHeight)
  release()
  await response
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(height)
  await timeline.send(partUpdated(textPart("prt_jump_follow", `After history\n\n${"Growing response. ".repeat(3000)}`)))
  await expect(page.getByText(/After history/)).toBeAttached()
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeGreaterThan(100)
})
