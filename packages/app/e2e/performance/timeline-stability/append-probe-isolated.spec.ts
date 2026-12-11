import { expect, test, type Locator, type Page } from "@playwright/test"
import {
  assistantMessage,
  directory,
  historyMessages,
  partUpdated,
  projectID,
  setupTimeline,
  shell,
  textPart,
  userMessage,
} from "./fixture"

declare global {
  interface Window {
    heldTimelineFrames: () => number
    releaseTimelineFrames: () => Promise<void>
  }
}

test.beforeEach(async ({ page, context, baseURL }) => {
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort(),
  )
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
})

for (const distance of [50, 5]) {
  test(`paused append at ${distance}px`, async ({ page }) => {
    const timeline = await setupTimeline(page, {
      messages: [
        ...historyMessages(24),
        userMessage(),
        assistantMessage([textPart("prt_probe_initial", "Initial probe output")], { completed: false }),
      ],
      viewport: { width: 1400, height: 700 },
      reducedMotion: true,
      protocol: "v2",
    })
    const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
    await expect(page.getByText("Initial probe output")).toBeVisible()
    await page.getByRole("button", { name: /jump to latest/i }).click()
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
    await expect(scroller.locator('[data-timeline-key*="msg_00020_history_b_assistant"]')).toHaveCount(1)
    await expectMeasuredRows(scroller)
    await scroller.hover()
    await page.mouse.wheel(0, -distance)
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeGreaterThan(distance - 2)
    const before = await scroller.evaluate((el) => {
      const view = el.getBoundingClientRect()
      const row = [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")].find(
        (item) => item.getBoundingClientRect().top >= view.top && item.getBoundingClientRect().bottom <= view.bottom,
      )
      return {
        top: el.scrollTop,
        height: el.scrollHeight,
        distance: el.scrollHeight - el.clientHeight - el.scrollTop,
        key: row?.dataset.timelineKey,
        rowTop: row ? row.getBoundingClientRect().top - view.top : null,
        rows: el.querySelectorAll("[data-timeline-key]").length,
      }
    })
    expect(before.distance).toBeGreaterThan(0)
    expect(before.distance).toBeLessThan(distance + 2)
    expect(before.key).toBeTruthy()
    expect(before.rowTop).not.toBeNull()
    await timeline.send(
      partUpdated(textPart(`prt_probe_new_${distance}`, "Appended probe row " + "new output ".repeat(80))),
    )
    await expect(page.getByText("Appended probe row", { exact: false })).toHaveCount(1)
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(before.height)
    await expectMeasuredRows(scroller)
    const after = await scroller.evaluate((el, key) => {
      const view = el.getBoundingClientRect()
      const row = [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")].find(
        (item) => item.dataset.timelineKey === key,
      )
      return {
        top: el.scrollTop,
        height: el.scrollHeight,
        distance: el.scrollHeight - el.clientHeight - el.scrollTop,
        rowTop: row ? row.getBoundingClientRect().top - view.top : null,
        rows: el.querySelectorAll("[data-timeline-key]").length,
      }
    }, before.key)
    expect(after.height).toBeGreaterThan(before.height)
    expect(after.rowTop).not.toBeNull()
    expect(Math.abs(after.rowTop! - before.rowTop!)).toBeLessThan(3)
  })
}

test("an unowned native scroll event pauses following without a recent gesture marker", async ({ page }) => {
  const timeline = await setupTimeline(page, {
    messages: [
      ...historyMessages(24),
      userMessage(),
      assistantMessage([textPart("prt_native_initial", "Native initial output")], { completed: false }),
    ],
    viewport: { width: 1400, height: 700 },
    reducedMotion: true,
    protocol: "v2",
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await page.getByRole("button", { name: /jump to latest/i }).click()
  await expect(scroller.locator('[data-timeline-key*="msg_00020_history_b_assistant"]')).toHaveCount(1)
  await expectMeasuredRows(scroller)
  await scroller.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true })
        el.scrollTop -= 400
      }),
  )
  // This deliberately has no wheel/key/pointer marker: observe the native scroll event itself.
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeGreaterThan(390)
  await expectMeasuredRows(scroller)
  const before = await scroller.evaluate((el) => {
    const view = el.getBoundingClientRect()
    const row = [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")].find(
      (row) => row.getBoundingClientRect().top >= view.top && row.getBoundingClientRect().bottom <= view.bottom,
    )!
    return { key: row.dataset.timelineKey!, top: row.getBoundingClientRect().top, height: el.scrollHeight }
  })
  await timeline.send(partUpdated(textPart("prt_native_new", "Native appended row " + "new output ".repeat(80))))
  await expect(page.getByText("Native appended row", { exact: false })).toHaveCount(1)
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(before.height)
  await expectMeasuredRows(scroller)
  expect(
    Math.abs(
      (await scroller.locator(`[data-timeline-key="${before.key}"]`).evaluate((el) => el.getBoundingClientRect().top)) -
        before.top,
    ),
  ).toBeLessThan(3)
})

test("user wheel cancels an end-scroll retry before a delayed row resize", async ({ page }) => {
  const id = "prt_retry_initial"
  const timeline = await setupTimeline(page, {
    messages: [
      ...historyMessages(24),
      userMessage(),
      assistantMessage([textPart(id, "Retry initial output")], { completed: false }),
    ],
    viewport: { width: 1400, height: 700 },
    reducedMotion: true,
    protocol: "v2",
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await expect(page.getByText("Retry initial output")).toBeVisible()
  await page.getByRole("button", { name: /jump to latest/i }).click()
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
  await scroller.hover()
  await page.mouse.wheel(0, -200)
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeGreaterThan(100)
  await holdTimelineFrames(page)
  // Hold reconciliation, not browser input or ResizeObserver delivery.
  await page.getByRole("button", { name: /jump to latest/i }).evaluate((el) => (el as HTMLButtonElement).click())
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
  await expect.poll(() => page.evaluate(() => window.heldTimelineFrames())).toBeGreaterThan(0)
  await page.mouse.wheel(0, -50)
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeGreaterThan(40)
  const before = await scroller.evaluate((el) => ({ top: el.scrollTop, height: el.scrollHeight }))
  await timeline.send(partUpdated(textPart(id, "Retry grown output " + "new output ".repeat(150))))
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(before.height + 50)
  await page.evaluate(() => window.releaseTimelineFrames())
  expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - before.top)).toBeLessThan(3)
})

test("deliberate search navigation stays available while bottom following is paused", async ({ page }) => {
  const history = historyMessages(24)
  const timeline = await setupTimeline(page, {
    messages: [
      ...history,
      userMessage(),
      assistantMessage([textPart("prt_search_tail", "Search tail")], { completed: false }),
    ],
    viewport: { width: 1400, height: 700 },
    reducedMotion: true,
    protocol: "v2",
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await page.getByRole("button", { name: /jump to latest/i }).click()
  await expectMeasuredRows(scroller)
  const target = history.find((message) => message.info.role === "assistant" && message.info.id.includes("00010_"))!
  await holdTimelineFrames(page)
  await page.evaluate(() => {
    // Unrelated app animation must not become part of navigation completion.
    const animate = () => requestAnimationFrame(animate)
    requestAnimationFrame(animate)
  })
  await page.evaluate(
    (hash) => {
      window.location.hash = hash
    },
    `search:${encodeURIComponent(JSON.stringify({ messageID: target.info.id }))}`,
  )
  const response = scroller.getByText("Historical response 10.", { exact: false })
  await expect.poll(() => page.evaluate(() => window.heldTimelineFrames())).toBeGreaterThan(0)
  await page.evaluate(() => window.releaseTimelineFrames())
  await expect(response).toBeVisible()
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeGreaterThan(1000)
  await expectMeasuredRows(scroller)
  const before = await response.evaluate((el) => el.getBoundingClientRect().top)
  const height = await scroller.evaluate((el) => el.scrollHeight)
  await timeline.send(partUpdated(textPart("prt_search_new", "Search appended row " + "new output ".repeat(80))))
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(height)
  await expectMeasuredRows(scroller)
  expect(Math.abs((await response.evaluate((el) => el.getBoundingClientRect().top)) - before)).toBeLessThan(3)
})

for (const contained of [false, true]) {
  test(`nested CSS wheel ${contained ? "contained at inner boundary" : "consumed by outer ancestor"} preserves navigation`, async ({ page }) => {
    const history = historyMessages(24)
    await setupTimeline(page, {
      messages: [...history, userMessage(), assistantMessage([textPart("prt_nested_tail", "Nested wheel tail")])],
      viewport: { width: 1400, height: 700 },
      reducedMotion: true,
      protocol: "v2",
    })
    const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
    await page.getByRole("button", { name: /jump to latest/i }).click()
    await expectMeasuredRows(scroller)
    await scroller.evaluate((root, contained) => {
      const outer = document.createElement("div")
      outer.dataset.testNestedOuter = ""
      outer.style.cssText = "position:fixed;top:150px;left:300px;width:200px;height:100px;overflow-y:auto;z-index:9999"
      const inner = document.createElement("div")
      inner.dataset.scrollable = ""
      inner.dataset.testNestedInner = ""
      inner.style.cssText = `height:80px;overflow-y:auto;overscroll-behavior-y:${contained ? "contain" : "auto"}`
      const content = document.createElement("div")
      content.style.height = contained ? "200px" : "20px"
      inner.append(content)
      const spacer = document.createElement("div")
      spacer.style.height = "300px"
      outer.append(inner, spacer)
      root.append(outer)
      root.addEventListener(
        "wheel",
        (event) => root.setAttribute("data-test-wheel-observed", String(inner.contains(event.target as Node))),
        { once: true },
      )
    }, contained)
    const outer = scroller.locator("[data-test-nested-outer]")
    await outer.evaluate((el) => (el.scrollTop = 40))
    const box = await outer.boundingBox()
    if (!box) throw new Error("Nested scroller is not visible")
    await page.mouse.move(box.x + 50, box.y + 20)
    const target = history.find((message) => message.info.role === "assistant" && message.info.id.includes("00010_"))!
    await holdTimelineFrames(page)
    await page.evaluate(
      (hash) => (window.location.hash = hash),
      `search:${encodeURIComponent(JSON.stringify({ messageID: target.info.id }))}`,
    )
    await expect.poll(() => page.evaluate(() => window.heldTimelineFrames())).toBeGreaterThan(0)
    await page.mouse.wheel(0, -20)
    await expect(scroller).toHaveAttribute("data-test-wheel-observed", "true")
    if (contained) {
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      expect(await outer.evaluate((el) => el.scrollTop)).toBe(40)
    } else {
      await expect.poll(() => outer.evaluate((el) => el.scrollTop)).toBeLessThan(40)
    }
    expect(await page.evaluate(() => window.heldTimelineFrames())).toBeGreaterThan(0)
    await page.evaluate(() => window.releaseTimelineFrames())
    const response = scroller.getByText("Historical response 10.", { exact: false })
    await expect(response).toBeVisible()
    await expect(response).toBeInViewport()
  })
}

async function holdTimelineFrames(page: Page) {
  await page.evaluate(() => {
    const request = window.requestAnimationFrame.bind(window)
    const cancel = window.cancelAnimationFrame.bind(window)
    const pending = new Map<number, { callback: FrameRequestCallback; native: number; ready: boolean }>()
    let held = true
    let running = false
    let completed: (() => void) | undefined
    const finish = () => {
      if (held || pending.size || !completed) return
      window.requestAnimationFrame = request
      window.cancelAnimationFrame = cancel
      completed()
    }
    const run = (id: number, time: number) => {
      const entry = pending.get(id)
      if (!entry) return
      if (held) {
        entry.ready = true
        return
      }
      pending.delete(id)
      running = true
      entry.callback(time)
      // Reconciliation schedules its continuation before returning. Include
      // microtask-scheduled work too before declaring the operation drained.
      queueMicrotask(() => {
        running = false
        finish()
      })
    }
    window.requestAnimationFrame = (callback) => {
      // Pinned virtual-core 3.17.3 schedules this callback for reconciliation.
      // Leave unrelated app animation loops alone, but retain descendants of
      // the actual reconciliation callback until its operation drains.
      if (!running && !/\bthis\.reconcileScroll\s*\(/.test(Function.prototype.toString.call(callback))) {
        return request(callback)
      }
      const id = request((time) => run(id, time))
      pending.set(id, { callback, native: id, ready: false })
      return id
    }
    window.cancelAnimationFrame = (id) => {
      const entry = pending.get(id)
      cancel(entry?.native ?? id)
      if (!entry) return
      pending.delete(id)
      queueMicrotask(finish)
    }
    Object.assign(window, {
      heldTimelineFrames: () => [...pending.values()].filter((entry) => entry.ready).length,
      releaseTimelineFrames: () =>
        new Promise<void>((resolve) => {
          completed = resolve
          held = false
          pending.forEach((entry, id) => {
            if (entry.ready) entry.native = request((time) => run(id, time))
          })
          queueMicrotask(finish)
        }),
    })
  })
}

test("paused reading still compensates for a measured row growing above the viewport", async ({ page }) => {
  const messages = [
    ...historyMessages(24).map((message) =>
      message.info.role === "assistant"
        ? assistantMessage([shell(`prt_reading_${message.info.id}`, "completed", "Short historical output")], {
            id: message.info.id,
            parentID: message.info.parentID,
            created: message.info.time.created,
          })
        : message,
    ),
    userMessage(),
    assistantMessage([textPart("prt_reading_tail", "Reading tail")]),
  ]
  const timeline = await setupTimeline(page, {
    messages,
    settings: { shellToolPartsExpanded: true },
    viewport: { width: 1400, height: 700 },
    reducedMotion: true,
    protocol: "v2",
  })
  const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  await page.getByRole("button", { name: /jump to latest/i }).click()
  await expectMeasuredRows(scroller)
  await scroller.hover()
  await page.mouse.wheel(0, -50)
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeGreaterThan(40)
  const before = await scroller.evaluate((el) => {
    const view = el.getBoundingClientRect()
    const rows = [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")]
    const anchor = rows.find(
      (row) => row.getBoundingClientRect().top >= view.top && row.getBoundingClientRect().bottom <= view.bottom,
    )!
    const preceding = rows.findLast(
      (row) =>
        row.getBoundingClientRect().bottom < view.top && row.querySelector('[data-timeline-part-id^="prt_reading_"]'),
    )!
    return {
      key: anchor.dataset.timelineKey!,
      rowTop: anchor.getBoundingClientRect().top - view.top,
      scrollTop: el.scrollTop,
      part: preceding.querySelector<HTMLElement>('[data-timeline-part-id^="prt_reading_"]')!.dataset.timelinePartId!,
    }
  })
  const message = messages.find((message) => message.parts.some((part) => part.id === before.part))!
  await timeline.send(
    partUpdated({
      ...shell(before.part, "completed", "Expanded preceding response\n" + "reading correction\n".repeat(15)),
      messageID: message.info.id,
      sessionID: message.info.sessionID,
    }),
  )
  await expect(page.getByText("Expanded preceding response", { exact: false })).toHaveCount(1)
  await expectMeasuredRows(scroller)
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(before.scrollTop + 50)
  const after = await scroller
    .locator(`[data-timeline-key="${before.key}"]`)
    .evaluate(
      (el) => el.getBoundingClientRect().top - el.closest(".scroll-view__viewport")!.getBoundingClientRect().top,
    )
  expect(Math.abs(after - before.rowTop)).toBeLessThan(3)
})

async function expectMeasuredRows(scroller: Locator) {
  await expect
    .poll(() =>
      scroller.evaluate((el) =>
        [...el.querySelectorAll<HTMLElement>("[data-timeline-key]")].every(
          (row) =>
            Math.abs(
              row.getBoundingClientRect().height -
                row.querySelector<HTMLElement>("[data-index]")!.getBoundingClientRect().height,
            ) < 1,
        ),
      ),
    )
    .toBe(true)
}
