import { expect, test, type Page } from "@playwright/test"
import { fixture } from "../performance/timeline/session-timeline-stress.fixture"
import {
  installStressSessionTabs,
  installTimelineSettings,
  mockStressTimeline,
  stressSessionHref,
} from "../performance/timeline/timeline-test-helpers"

test.use({ viewport: { width: 1440, height: 900 } })

const viewport = (page: Page) =>
  page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-virtual-content]") })

async function expectLatest(page: Page, id: keyof typeof fixture.messages) {
  const root = viewport(page)
  const part = fixture.messages[id].at(-1)!.parts.at(-1)!
  const latest = root.locator(`[data-timeline-part-id="${part.id}"]`)
  await expect(latest).toBeInViewport()
  await expect.poll(() => root.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(3)
}

test("switches from a subagent and between long root conversations at their latest messages", async ({ page }) => {
  await installTimelineSettings(page)
  await installStressSessionTabs(page)
  await mockStressTimeline(page)
  await page.route("**/global/projects*", (route) => route.fulfill({ json: [] }))
  await page.route(/\/api\/(location|model\/default)(\?|$)/, (route) => route.fulfill({ status: 404 }))
  await page.goto(stressSessionHref(fixture.childID))
  await expectLatest(page, fixture.childID)
  await page.locator(`[data-slot="session-title-parent"][data-session-id="${fixture.sourceID}"]`).click()
  await expectLatest(page, fixture.sourceID)

  const tabs = page.locator('[data-slot="titlebar-tabs"]')
  for (const id of [fixture.targetID, fixture.sourceID, fixture.targetID] as const) {
    await viewport(page).hover()
    await page.mouse.wheel(0, -1600)
    await expect
      .poll(() => viewport(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeGreaterThan(500)
    await tabs.locator(`a[href="${stressSessionHref(id)}"]`).click()
    await expectLatest(page, id)
  }
})
