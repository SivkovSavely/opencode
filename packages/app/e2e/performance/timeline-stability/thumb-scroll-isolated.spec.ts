import { expect, test, type Locator, type Page } from "@playwright/test"
import { assistantMessage, historyMessages, partUpdated, setupTimeline, shell, textPart, userMessage } from "./fixture"

test.beforeEach(async ({ page, context, baseURL }) => {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin === baseURL && !url.pathname.startsWith("/api/")) return route.continue()
    return route.abort()
  })
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window)
    const mockFetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === "/api/location" || path === "/api/model/default")
        return Promise.resolve(new Response(null, { status: 404 }))
      return fetch(input, init)
    }
    Object.defineProperty(window, "fetch", { configurable: true, writable: true, value: mockFetch })
  })
})

async function setup(page: Page, paginate = false) {
  const messages = [
    ...historyMessages(paginate ? 150 : 24),
    userMessage(),
    assistantMessage([textPart("prt_thumb_stream", "Thumb stream starts")], { completed: false }),
  ]
  const timeline = await setupTimeline(page, {
    messages,
    reducedMotion: true,
    viewport: { width: 1400, height: 700 },
    pageMessages: paginate
      ? (_id, limit, before) => {
          const end = before ? Number(before) : messages.length
          const start = Math.max(0, end - limit)
          return { items: messages.slice(start, end), cursor: start ? String(start) : undefined }
        }
      : undefined,
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await page.getByRole("button", { name: "Jump to latest", exact: true }).click()
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
  const thumb = page.locator(".scroll-view", { has: scroller }).locator(":scope > .scroll-view__thumb")
  await expect(thumb).toHaveCount(1)
  return { timeline, scroller, thumb }
}

const gap = (scroller: Locator) => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)

async function grab(page: Page, thumb: Locator) {
  await thumb.hover()
  await expect(thumb).toHaveAttribute("data-visible", "true")
  const rect = await thumb.boundingBox()
  if (!rect) throw new Error("Transcript thumb has no bounds")
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
  await page.mouse.down()
  await expect(thumb).toHaveAttribute("data-dragging", "true")
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

async function grow(page: Page, timeline: Awaited<ReturnType<typeof setupTimeline>>, scroller: Locator, index: number) {
  const height = await scroller.evaluate((el) => el.scrollHeight)
  await timeline.send(
    partUpdated(textPart("prt_thumb_stream", `Thumb growth ${index}\n\n${"Streamed text. ".repeat(index * 1800)}`)),
  )
  await expect(page.getByText(`Thumb growth ${index}`, { exact: false })).toHaveCount(1)
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(height + 100)
}

async function holdHistory(page: Page) {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  await page.route("**/session/*/message**", async (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.has("before") || url.searchParams.has("cursor")) await gate
    await route.fallback()
  })
  const match = (url: URL) =>
    url.pathname.includes("/message") && (url.searchParams.has("before") || url.searchParams.has("cursor"))
  return {
    release,
    request: page.waitForRequest((value) => match(new URL(value.url()))),
    response: page.waitForResponse((value) => match(new URL(value.url()))),
  }
}

test("actual transcript thumb emits grab before motion and pauses streamed following", async ({ page }) => {
  const { timeline, scroller, thumb } = await setup(page)
  await expect(scroller).toHaveCSS("scrollbar-width", "none")
  expect(await scroller.evaluate((el) => getComputedStyle(el, "::-webkit-scrollbar").display)).toBe("none")
  await scroller.evaluate((el) => {
    el.addEventListener("scrollgrab", () => el.setAttribute("data-grab-top", String(el.scrollTop)), { once: true })
  })
  const start = await scroller.evaluate((el) => el.scrollTop)
  const pointer = await grab(page, thumb)
  await expect(scroller).toHaveAttribute("data-grab-top", String(start))
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(start)
  await page.mouse.move(pointer.x, pointer.y - 60, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => gap(scroller)).toBeGreaterThan(300)
  const top = await scroller.evaluate((el) => el.scrollTop)
  await grow(page, timeline, scroller, 1)
  await expect.poll(() => scroller.evaluate((el, top) => Math.abs(el.scrollTop - top), top)).toBeLessThan(3)
  await expect(page.getByRole("button", { name: "Jump to latest", exact: true })).toBeVisible()
})

test("dragging a paused thumb back to bottom follows subsequent changing measurements", async ({ page }) => {
  const { timeline, scroller, thumb } = await setup(page)
  const pointer = await grab(page, thumb)
  await page.mouse.move(pointer.x, pointer.y - 60, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => gap(scroller)).toBeGreaterThan(300)
  await grow(page, timeline, scroller, 1)
  const next = await grab(page, thumb)
  const viewport = await scroller.boundingBox()
  if (!viewport) throw new Error("Transcript has no bounds")
  await page.mouse.move(next.x, viewport.y + viewport.height - 2, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
  await grow(page, timeline, scroller, 2)
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
  await page.setViewportSize({ width: 1100, height: 620 })
  await grow(page, timeline, scroller, 3)
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
})

test("one downward wheel gesture returns a paused transcript to bottom and resumes streamed following", async ({
  page,
}) => {
  const { timeline, scroller, thumb } = await setup(page)
  const pointer = await grab(page, thumb)
  await page.mouse.move(pointer.x, pointer.y - 60, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => gap(scroller)).toBeGreaterThan(300)
  const top = await scroller.evaluate((el) => el.scrollTop)
  await grow(page, timeline, scroller, 1)
  await expect.poll(() => scroller.evaluate((el, top) => Math.abs(el.scrollTop - top), top)).toBeLessThan(3)
  await scroller.hover()
  await page.mouse.wheel(0, (await gap(scroller)) + 100)
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
  await grow(page, timeline, scroller, 2)
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
  await grow(page, timeline, scroller, 3)
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
})

for (const key of ["PageUp", "ArrowUp"]) {
  test(`real ${key} pauses the transcript and End resumes subsequent streamed following`, async ({ page }) => {
    const { timeline, scroller } = await setup(page)
    await scroller.focus()
    await scroller.evaluate((el) => {
      el.addEventListener("scrollend", () => el.setAttribute("data-up-scroll-ended", "true"), { once: true })
    })
    await scroller.press(key)
    await expect(scroller).toHaveAttribute("data-up-scroll-ended", "true")
    await expect.poll(() => gap(scroller)).toBeGreaterThan(20)
    const top = await scroller.evaluate((el) => el.scrollTop)
    await grow(page, timeline, scroller, 1)
    await expect.poll(() => scroller.evaluate((el, top) => Math.abs(el.scrollTop - top), top)).toBeLessThan(3)
    await scroller.press("End")
    await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
    await grow(page, timeline, scroller, 2)
    await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
    await grow(page, timeline, scroller, 3)
    await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
  })
}

test("grabbing the thumb stops an in-flight keyboard smooth scroll", async ({ page }) => {
  const { timeline, scroller, thumb } = await setup(page)
  await thumb.hover()
  const rect = await thumb.boundingBox()
  if (!rect) throw new Error("Transcript thumb has no bounds")
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
  await scroller.focus()
  const start = await scroller.evaluate((el) => {
    el.addEventListener("scrollgrab", () => el.setAttribute("data-grab-top", String(el.scrollTop)), { once: true })
    return el.scrollTop
  })
  await page.keyboard.press("PageUp")
  await page.mouse.down()
  await expect(thumb).toHaveAttribute("data-dragging", "true")
  const grabbed = Number(await scroller.getAttribute("data-grab-top"))
  expect(grabbed).toBeLessThanOrEqual(start)
  await page.waitForTimeout(500)
  expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - grabbed)).toBeLessThanOrEqual(2)
  await page.mouse.up()
  await grow(page, timeline, scroller, 1)
  await expect.poll(() => scroller.evaluate((el, top) => Math.abs(el.scrollTop - top), grabbed)).toBeLessThanOrEqual(2)
  await expect(page.getByRole("button", { name: "Jump to latest", exact: true })).toBeVisible()
})

test("keyboard scrolling stays with the focused one of multiple nested shell scrollers", async ({ page }) => {
  const ids = ["prt_nested_first", "prt_nested_second"]
  const timeline = await setupTimeline(page, {
    messages: [
      ...historyMessages(24),
      userMessage(),
      assistantMessage(
        [
          ...ids.map((id) =>
            shell(id, "completed", Array.from({ length: 80 }, (_, index) => `${id} line ${index}`).join("\n")),
          ),
          textPart("prt_thumb_stream", "Thumb stream starts"),
        ],
        { completed: false },
      ),
    ],
    settings: { shellToolPartsExpanded: true },
    reducedMotion: true,
    viewport: { width: 1400, height: 1100 },
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await page.getByRole("button", { name: "Jump to latest", exact: true }).click()
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
  const nested = ids.map((id) => scroller.locator(`[data-timeline-part-id="${id}"] [data-slot="bash-scroll"]`))
  for (const [index, owner] of nested.entries()) {
    await expect(owner).toHaveCount(1)
    await expect.poll(() => owner.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(500)
    await owner.focus()
    await expect(owner).toBeFocused()
    const before = await Promise.all(nested.map((item) => item.evaluate((el) => el.scrollTop)))
    const outer = await scroller.evaluate((el) => el.scrollTop)
    await owner.evaluate((el) => {
      el.addEventListener("scrollend", () => el.setAttribute("data-nested-scroll-ended", "true"), { once: true })
    })
    await owner.press("PageDown")
    await expect(owner).toHaveAttribute("data-nested-scroll-ended", "true")
    expect(await owner.evaluate((el) => el.scrollTop)).toBeGreaterThan(before[index] + 20)
    expect(await nested[1 - index].evaluate((el) => el.scrollTop)).toBe(before[1 - index])
    expect(await scroller.evaluate((el) => el.scrollTop)).toBe(outer)
  }
  await grow(page, timeline, scroller, 1)
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
})

test("stationary thumb grab invalidates deferred history navigation without resuming following", async ({ page }) => {
  const { timeline, scroller, thumb } = await setup(page, true)
  const history = await holdHistory(page)
  await page.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Jump to message...", exact: true }).click()
  await history.request
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: "Close", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  const top = await scroller.evaluate((el) => el.scrollTop)
  await grab(page, thumb)
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(top)
  await page.mouse.up()
  const height = await scroller.evaluate((el) => el.scrollHeight)
  history.release()
  await history.response
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(height)
  await grow(page, timeline, scroller, 1)
  await expect.poll(() => gap(scroller)).toBeGreaterThan(100)
  await expect(page.getByRole("button", { name: "Jump to latest", exact: true })).toBeVisible()
})

test("existing Jump to latest resumes streaming when paused at the physical bottom of an overflowing transcript", async ({
  page,
}) => {
  const { timeline, scroller, thumb } = await setup(page, true)
  const history = await holdHistory(page)
  await page.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Jump to message...", exact: true }).click()
  await history.request
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: "Close", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await grab(page, thumb)
  await page.mouse.up()
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000)
  const latest = page.getByRole("button", { name: "Jump to latest", exact: true })
  await expect(latest).toHaveCount(1)
  await expect(latest).toBeVisible()
  await expect(latest.locator("..")).toHaveCSS("opacity", "1")
  await expect(latest).toBeEnabled()
  await latest.click()
  history.release()
  await history.response
  await grow(page, timeline, scroller, 1)
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
  await grow(page, timeline, scroller, 2)
  await expect.poll(() => gap(scroller)).toBeLessThanOrEqual(2)
})

for (const grabbed of [false, true]) {
  test(`deferred search destination ${grabbed ? "is superseded by a stationary thumb grab" : "is reached without newer thumb intent"}`, async ({
    page,
  }) => {
    const { timeline, scroller, thumb } = await setup(page, true)
    const history = await holdHistory(page)
    const target = "msg_00095_history_b_assistant"
    const partID = "prt_00095_history_text"
    const hash = `search:${encodeURIComponent(JSON.stringify({ messageID: target, partID }))}`
    await page.evaluate((hash) => {
      window.location.hash = hash
    }, hash)
    await history.request
    await expect.poll(() => new URL(page.url()).hash).toBe(`#${hash}`)
    const destination = scroller.locator(`[data-timeline-message-id="${target}"][data-timeline-part-id="${partID}"]`)
    await expect(destination).toHaveCount(0)
    if (grabbed) {
      const top = await scroller.evaluate((el) => el.scrollTop)
      await grab(page, thumb)
      expect(await scroller.evaluate((el) => el.scrollTop)).toBe(top)
      await page.mouse.up()
    }
    history.release()
    await history.response
    if (!grabbed) {
      await expect(destination).toContainText("Historical response 95.")
      await expect(destination).toBeInViewport()
      await expect(destination).toHaveClass(/timeline-search-target/)
      return
    }
    await grow(page, timeline, scroller, 1)
    await expect(destination).not.toBeInViewport()
    await expect(scroller.locator(".timeline-search-target")).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Jump to latest", exact: true })).toBeVisible()
  })
}
