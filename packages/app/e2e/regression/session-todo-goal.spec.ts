import { expect, test } from "@playwright/test"
import { directory, session, sessionID } from "../performance/timeline-stability/fixture"
import { openComposer } from "../utils/prompt-composer"
import { installSseTransport } from "../utils/sse-transport"

const final =
  "Verify the final release candidate on every supported platform and record all results in the deployment checklist before publishing the signed archive."
const todos = Array.from({ length: 18 }, (_, i) => ({
  id: `todo-${i}`,
  content: i === 17 ? final : `Prepare release step ${i + 1}`,
  status: i === 0 ? "in_progress" : "pending",
  priority: "high",
}))

for (const v2 of [false, true]) {
  test(`goal history shows reasons only on their invalid reviews (${v2 ? "v2" : "legacy"})`, async ({ page }) => {
    const goal = {
      objective: "Ship the release",
      status: "active",
      history: [
        { stage: 1, model: "test", verdict: "invalid", sessionID: "ses_old" },
        { stage: 2, model: "test", verdict: "invalid", sessionID: "ses_empty", reason: "Empty response" },
        { stage: 3, model: "test", verdict: "invalid", sessionID: "ses_bad", reason: "Malformed verdict" },
        { stage: 4, model: "test", verdict: "failed", sessionID: "ses_check", reason: "Reviewer rationale" },
      ],
    }
    await openComposer(page, v2, {
      routes: () => page.route(
        (url) => url.pathname === `/session/${sessionID}/command`,
        (route) => route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          json: { parts: [{ type: "text", text: JSON.stringify(goal) }] },
        }),
      ),
    })

    const panel = page.locator('[data-component="session-prompt-dock"] section').filter({ hasText: goal.objective })
    await panel.getByText("History", { exact: true }).click()
    const rows = panel.locator("details > div")
    await expect(rows.filter({ hasText: "ses_old" })).toBeVisible()
    await expect(rows.filter({ hasText: "ses_empty" }).getByText("Empty response", { exact: true })).toBeVisible()
    await expect(rows.filter({ hasText: "ses_bad" }).getByText("Malformed verdict", { exact: true })).toBeVisible()
    await expect(rows.filter({ hasText: "ses_check" })).toBeVisible()
    await expect(panel).not.toContainText("Reviewer rationale")
  })

  test(`expanded todos scroll clear of goal history (${v2 ? "v2" : "legacy"})`, async ({ page }) => {
    const goal = {
      objective: "Ship the release.\nCheck the deployment report.",
      status: "none",
      history: [{ stage: 1, model: "test", verdict: "failed", sessionID: "ses_check", finding: "Missing report" }],
    }
    const stream = await installSseTransport(page, {
      server: `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`,
    })
    await openComposer(page, v2, {
      routes: async () => {
        const headers = { "access-control-allow-origin": "*" }
        await page.route(
          (url) => url.pathname === "/session/status",
          (route) => route.fulfill({ headers, json: { [sessionID]: { type: "busy" } } }),
        )
        await page.route(
          (url) => url.pathname === `/session/${sessionID}/command`,
          (route) => {
            if (route.request().method() !== "POST") return route.fallback()
            const body = route.request().postDataJSON()
            if (body.command !== "goal" || body.arguments !== "" || body.messageID) return route.fallback()
            return route.fulfill({ headers, json: { parts: [{ type: "text", text: JSON.stringify(goal) }] } })
          },
        )
      },
    })

    const composer = page.locator('[data-component="session-prompt-dock"]')
    const panel = composer.locator("section").filter({ hasText: "/goal active" })
    const list = composer.locator('[data-slot="session-todo-list"]')
    await stream.waitForConnection()
    await stream.send({ directory, payload: { type: "todo.updated", properties: { sessionID, todos } } })
    await expect(list).toHaveCSS("opacity", "1")
    const row = list.locator('[data-component="checkbox"]').filter({ hasText: final })
    const viewport = row.locator("..")
    const check = async () => {
      const bounds = await viewport.evaluate((el) => el.getBoundingClientRect())
      if (goal.status === "active") {
        const limit = await panel.evaluate((el) => el.getBoundingClientRect().top)
        expect(bounds.bottom).toBeLessThanOrEqual(limit)
      }
      const scroll = await viewport.evaluate((el) => {
        el.scrollTop = el.scrollHeight
        return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight }
      })
      expect(scroll.top).toBeGreaterThan(0)
      expect(scroll.top).toBe(scroll.max)
      const checkbox = await row
        .locator('[data-slot="checkbox-checkbox-control"]')
        .evaluate((el) => el.getBoundingClientRect())
      const label = await row
        .locator('[data-component="text-strikethrough"]')
        .evaluate((el) => el.getBoundingClientRect())
      expect(label.height).toBeGreaterThan(checkbox.height * 2)
      expect(Math.min(checkbox.top, label.top)).toBeGreaterThanOrEqual(bounds.top)
      expect(Math.max(checkbox.bottom, label.bottom)).toBeLessThanOrEqual(bounds.bottom - 5)
      // Read-only rows ignore pointer events. Hit-test their scrollport to catch clipping by ancestors.
      const exposed = await viewport.evaluate((el, y) => {
        const box = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(box.x + box.width / 2, y))
      }, label.bottom - 1)
      expect(exposed).toBe(true)
    }
    await check()
    goal.status = "active"
    await stream.send({
      directory,
      payload: { type: "session.updated", properties: { info: session({ metadata: { goalStatus: "active" } }) } },
    })
    await expect(panel).toContainText(goal.objective)
    await check()
    await panel.getByText("History", { exact: true }).click()
    await expect(panel.getByText("Missing report", { exact: true })).toBeVisible()
    await check()
  })
}
