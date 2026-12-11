import { expect, test } from "@playwright/test"
import {
  assistantMessage,
  directory,
  historyMessages,
  partUpdated,
  projectID,
  setupTimeline,
  textPart,
  userMessage,
} from "./fixture"

for (const mode of ["paused", "near-bottom-paused", "following"] as const) {
  test(`composer resizing preserves the timeline while ${mode}`, async ({ page, context, baseURL }) => {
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

    const id = "prt_composer_scroll_output"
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
    const grip = page.locator('[data-component="composer-resize-handle"]')
    const editor = page.locator('[data-component="prompt-input"][contenteditable]')
    const jump = page.getByRole("button", { name: /jump to latest/i })
    await expect(editor).toBeEditable()
    await expect(grip).toBeVisible()
    await expect(page.getByText("Streaming begins")).toBeVisible()
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(1000)
    await jump.click()
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(3)

    if (mode !== "following") {
      await scroller.hover()
      const start = await scroller.evaluate((el) => el.scrollTop)
      await page.mouse.wheel(0, mode === "paused" ? -700 : -5)
      if (mode === "paused") {
        await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(start - 300)
        await expect(jump).toBeVisible()
      } else {
        await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(start - 5)
      }
    }

    const anchor = await scroller.evaluate((el) => {
      const view = el.getBoundingClientRect()
      const row = [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")].find((item) => {
        const rect = item.getBoundingClientRect()
        return rect.top >= view.top && rect.bottom <= view.bottom
      })
      return row ? { key: row.dataset.timelineKey, top: row.getBoundingClientRect().top - view.top } : undefined
    })
    if (mode !== "following") expect(anchor?.key).toBeTruthy()

    for (const [index, delta] of [-100, 100].entries()) {
      const heightBeforeResize = await scroller.evaluate((el) => el.clientHeight)
      const box = await grip.boundingBox()
      expect(box).toBeTruthy()
      if (!box) throw new Error("Resize handle has no bounds")
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + delta, { steps: 8 })
      await page.mouse.up()
      if (delta < 0) {
        await expect.poll(() => scroller.evaluate((el) => el.clientHeight)).toBeLessThan(heightBeforeResize - 50)
      } else {
        await expect.poll(() => scroller.evaluate((el) => el.clientHeight)).toBeGreaterThan(heightBeforeResize + 50)
      }

      if (mode !== "following") {
        const row = scroller.locator(`[data-timeline-key="${anchor!.key}"]`)
        await expect(row).toHaveCount(1)
        const top = await row.evaluate(
          (el) => el.getBoundingClientRect().top - el.closest(".scroll-view__viewport")!.getBoundingClientRect().top,
        )
        expect(Math.abs(top - anchor!.top), `anchor moved after resize ${index}`).toBeLessThan(20)
      } else {
        const distance = await scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
        expect(distance, `distance from bottom after resize ${index}`).toBeLessThan(3)
      }

      const height = await scroller.evaluate((el) => el.scrollHeight)
      await timeline.send(partUpdated(textPart(id, `Resize stream ${index}\n\n${"Growing content. ".repeat(500 * (index + 1))}`)))
      await expect(page.getByText(`Resize stream ${index}`, { exact: false })).toHaveCount(1)
      await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(height + 50)
      if (mode !== "following") {
        const row = scroller.locator(`[data-timeline-key="${anchor!.key}"]`)
        const top = await row.evaluate(
          (el) => el.getBoundingClientRect().top - el.closest(".scroll-view__viewport")!.getBoundingClientRect().top,
        )
        expect(Math.abs(top - anchor!.top), `anchor moved after stream ${index}`).toBeLessThan(20)
        if (mode === "paused") await expect(jump).toBeVisible()
      } else {
        const distance = await scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
        expect(distance, `distance from bottom after stream ${index}`).toBeLessThan(3)
      }
    }
  })
}
