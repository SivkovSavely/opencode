import { expect, story } from "../../stories/playwright/story"

const status = {
  phase: "running",
  available: true,
  restartSupported: true,
  lineage: "fixture",
  instance: "instance-a",
  active: 1,
  parked: 0,
  settlementFailures: 0,
}

story(
  "confirmation keeps captured A, is single-flight, and reports the effective opposite action",
  async ({ mount, page }) => {
    const reply = Promise.withResolvers<void>()
    const mutations: string[] = []
    await page.route("http://f010-*.invalid/**", async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { data: status } })
      mutations.push(route.request().url())
      await reply.promise
      await route.fulfill({ json: { data: { ...status, phase: "draining", action: "shutdown" } } })
    })
    await mount("app-runtime-lifecycle--confirmation")
    await page.getByRole("button", { name: "Open confirmation" }).click()
    const dialog = page.getByRole("dialog")
    await expect(dialog.getByText("Server A (http://f010-a.invalid)", { exact: true })).toBeVisible()
    const confirm = dialog.getByRole("button", { name: "Restart server when safe", exact: true })
    await expect(confirm).toBeEnabled()
    // Change the selection while the portaled confirmation remains open.
    await page
      .getByRole("button", { name: "Select server B", includeHidden: true })
      .evaluate((button: HTMLButtonElement) => button.click())
    await expect(page.getByText("Selected server: b")).toBeAttached()
    await confirm.click()
    await expect(confirm).toBeDisabled()
    await expect(dialog.getByRole("status")).toContainText("Waiting for acknowledgment")
    expect(mutations).toEqual(["http://f010-a.invalid/api/experimental/runtime/restart"])
    reply.resolve()
    await expect(dialog.getByRole("status")).toContainText("Effective action: shutdown")
    await expect(dialog.getByRole("status")).toContainText("not yet complete")
  },
)

for (const action of ["restart", "shutdown"]) {
  story(`cancel ${action} has no mutation and narrow RTL stays within the viewport`, async ({ mount, page }) => {
    const mutations: string[] = []
    await page.route("http://f010-*.invalid/**", async (route) => {
      if (route.request().method() !== "GET") mutations.push(route.request().url())
      await route.fulfill({ json: { data: status } })
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await mount("app-runtime-lifecycle--confirmation", { args: { action }, globals: { direction: "rtl" } })
    await page.getByRole("button", { name: "Open confirmation" }).click()
    const dialog = page.getByRole("dialog")
    await expect(
      dialog.getByRole("button", {
        name: action === "restart" ? "Restart server when safe" : "Shut down server when safe",
        exact: true,
      }),
    ).toBeEnabled()
    const box = await dialog.boundingBox()
    if (!box) throw new Error("Lifecycle dialog has no viewport box")
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(dialog).not.toBeVisible()
    expect(mutations).toEqual([])
  })
}

for (const outcome of ["unavailable", "rejected", "lost", "missing", "status-failed"]) {
  story(`confirmation handles ${outcome} truthfully`, async ({ mount, page }) => {
    let mutations = 0
    await page.route("http://f010-*.invalid/**", async (route) => {
      if (route.request().method() === "GET")
        return route.fulfill({
          status: outcome === "status-failed" ? 401 : 200,
          json:
            outcome === "status-failed"
              ? { _tag: "UnauthorizedError" }
              : { data: { ...status, available: outcome !== "unavailable" } },
        })
      mutations++
      if (outcome === "lost") return route.abort("connectionreset")
      await route.fulfill({
        status: outcome === "rejected" ? 400 : 200,
        json: outcome === "rejected" ? { _tag: "InvalidRequestError", message: "Unsupported" } : {},
      })
    })
    await mount("app-runtime-lifecycle--confirmation")
    await page.getByRole("button", { name: "Open confirmation" }).click()
    const dialog = page.getByRole("dialog")
    const confirm = dialog.getByRole("button", { name: "Restart server when safe", exact: true })
    if (outcome === "unavailable" || outcome === "status-failed") {
      await expect(dialog.getByRole("status")).toContainText(
        outcome === "unavailable" ? "does not support" : "No lifecycle request was sent",
      )
      await expect(confirm).toBeDisabled()
      expect(mutations).toBe(0)
      return
    }
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expect(dialog.getByRole("status")).toContainText(
      outcome === "rejected" ? "rejected" : "may already be draining",
    )
    await expect(confirm).toBeDisabled()
    expect(mutations).toBe(1)
  })
}
