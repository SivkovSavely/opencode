import { expect, test } from "@playwright/test"
import {
  assistantMessage,
  partUpdated,
  setupTimeline,
  status,
  textPart,
  userMessage,
  type TimelineMessage,
} from "../performance/timeline-stability/fixture"

test("keeps wheel scrolling paused after the mobile timeline is replaced", async ({ page }) => {
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === "/api/location" || path === "/api/model/default")
        return Promise.resolve(new Response(null, { status: 404 }))
      return fetch(request)
    }
  })
  const history: TimelineMessage[] = Array.from({ length: 80 }, (_, index) => {
    const userID = `msg_${String(index).padStart(4, "0")}_wheel_user`
    return [
      userMessage(undefined, { id: userID, created: 1690000000000 + index * 10_000 }),
      assistantMessage([textPart(`prt_${String(index).padStart(4, "0")}_wheel`, `History ${index}. ${"content ".repeat(30)}`)], {
        id: `msg_${String(index).padStart(4, "0")}_wheel_assistant`,
        parentID: userID,
        created: 1690000001000 + index * 10_000,
      }),
    ]
  }).flat()
  const streamID = "prt_wheel_stream"
  const timeline = await setupTimeline(page, {
    messages: [...history, userMessage(), assistantMessage([textPart(streamID, "Streaming")], { completed: false })],
    viewport: { width: 390, height: 844 },
    settings: { shouldDisplayTabsToast: false },
    reducedMotion: true,
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-virtual-content]") })
  await expect(scroller).toBeVisible()
  const old = await scroller.elementHandle()
  await page.getByRole("tab", { name: "Context", exact: true }).click()
  await expect(scroller).toHaveCount(0)
  await page.getByRole("tab", { name: "Session", exact: true }).click()
  await expect(scroller).toBeVisible()
  expect(await old!.evaluate((element) => element.isConnected)).toBe(false)
  const stream = scroller.locator(`[data-timeline-part-id="${streamID}"]`)
  const distance = () => scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
  const height = () => stream.evaluate((element) => element.getBoundingClientRect().height)
  const latest = page.getByRole("button", { name: "Jump to latest" })
  const wrapper = latest.locator("..")
  await expect(stream).toContainText("Streaming")
  await expect.poll(distance).toBeLessThan(5)
  await expect(wrapper).toHaveCSS("opacity", "0")
  const stop = page.getByRole("button", { name: "Stop", exact: true })
  await expect(stop).toBeVisible()
  await scroller.hover()
  for (let index = 0; index < 12; index++) {
    const top = await scroller.evaluate((element) => element.scrollTop)
    await page.mouse.wheel(0, -450)
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeLessThan(top)
  }
  await expect.poll(distance).toBeGreaterThan(1000)
  await expect(wrapper).toHaveCSS("opacity", "1")
  const anchor = await scroller.evaluate((element) => {
    const view = element.getBoundingClientRect()
    const row = [...element.querySelectorAll<HTMLElement>("[data-timeline-key]")].find((item) => {
      const rect = item.getBoundingClientRect()
      return rect.top >= view.top && rect.bottom <= view.bottom && item.textContent
    })
    if (!row) throw new Error("No visible history row")
    return { key: row.dataset.timelineKey, top: row.getBoundingClientRect().top }
  })
  const content = `Streaming ${"new content ".repeat(200)}`
  await timeline.send(partUpdated(textPart(streamID, content)))
  // The latest row can be virtualized away. Observe the next SSE event in the composer.
  await timeline.send(status("idle"))
  await expect(stop).toBeHidden()
  await expect(wrapper).toHaveCSS("opacity", "1")
  const row = scroller.locator(`[data-timeline-key="${anchor.key}"]`)
  await expect(row).toBeInViewport()
  expect(Math.abs((await row.evaluate((element) => element.getBoundingClientRect().top)) - anchor.top)).toBeLessThan(2)
  await latest.click()
  await expect(stream).toContainText("new content")
  await expect(wrapper).toHaveCSS("opacity", "0")
  await expect.poll(distance).toBeLessThan(5)
  const resumed = await height()
  await timeline.send(status("busy"))
  await expect(stop).toBeVisible()
  await timeline.send(partUpdated(textPart(streamID, `${content}\n\n${"following ".repeat(150)}Still following`)))
  await expect(stream).toContainText("Still following")
  await expect.poll(height).toBeGreaterThan(resumed)
  await expect.poll(distance).toBeLessThan(5)
  await expect(wrapper).toHaveCSS("opacity", "0")
})
