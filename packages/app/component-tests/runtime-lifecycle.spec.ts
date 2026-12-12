import { Schema } from "effect"
import { expect, test } from "../../lab/playwright/test"

const unauthorized = Schema.TaggedStruct("UnauthorizedError", {})

const rejected = Schema.TaggedStruct("InvalidRequestError", { message: Schema.String })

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

test("confirmation submits once and reports the effective opposite action", async ({ mount, page }) => {
  const reply = Promise.withResolvers<void>()
  const mutations: string[] = []
  await page.route(/\/api\/experimental\/runtime(?:\/restart)?$/, async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { data: status } })
    mutations.push(route.request().url())
    await reply.promise
    await route.fulfill({ json: { data: { ...status, phase: "draining", action: "shutdown" } } })
  })
  await mount("app-runtime-lifecycle--confirmation")
  await page.getByRole("button", { name: "Open confirmation" }).click()
  const dialog = page.getByRole("dialog", { name: "Restart server when safe" })
  await expect(dialog).toHaveAccessibleDescription(
    /^Server A \(http:\/\/f010-a\.invalid\) This affects the named server, not just this session\./,
  )
  const confirm = dialog.getByRole("button", { name: "Restart server when safe", exact: true })
  await expect(confirm).toBeEnabled()

  try {
    await confirm.evaluate((button: HTMLButtonElement) => {
      // Deliver both activations in one task, including one already queued before the button disables.
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    await expect(confirm).toBeDisabled()
    await expect(dialog.getByRole("status")).toContainText("Waiting for acknowledgment")
    await expect.poll(() => mutations).toEqual(["http://f010-a.invalid/api/experimental/runtime/restart"])
  } finally {
    reply.resolve()
  }

  await expect(dialog.getByRole("status")).toContainText("Effective action: shutdown")
  await expect(dialog.getByRole("status")).toContainText("not yet complete")
  expect(mutations).toEqual(["http://f010-a.invalid/api/experimental/runtime/restart"])
})

for (const action of ["restart", "shutdown"]) {
  test(`cancel ${action} has no mutation`, async ({ mount, page }) => {
    const mutations: string[] = []
    await page.route(/\/api\/experimental\/runtime(?:\/(?:restart|shutdown))?$/, async (route) => {
      if (route.request().method() !== "GET") mutations.push(route.request().url())
      await route.fulfill({ json: { data: status } })
    })

    if (action === "shutdown") await page.setViewportSize({ width: 390, height: 340 })
    await mount("app-runtime-lifecycle--confirmation", {
      args: { action },
      globals: { direction: action === "shutdown" ? "rtl" : "ltr" },
    })
    const opener = page.getByRole("button", { name: "Open confirmation" })
    await opener.press("Enter")
    const dialog = page.getByRole("dialog")
    await expect(
      dialog.getByRole("button", {
        name: action === "restart" ? "Restart server when safe" : "Shut down server when safe",
        exact: true,
      }),
    ).toBeEnabled()
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true })
    await expect(cancel).toBeFocused()

    if (action === "shutdown") {
      await expect(dialog).toBeInViewport({ ratio: 1 })
      await expect(cancel).toBeInViewport({ ratio: 1 })
    }

    await cancel.press("Enter")
    await expect(dialog).not.toBeVisible()
    await expect(opener).toBeFocused()
    expect(mutations).toEqual([])
  })
}

for (const outcome of ["unavailable", "restart-unsupported", "rejected", "lost", "missing", "status-failed"]) {
  test(`confirmation handles ${outcome} truthfully`, async ({ mount, page }) => {
    let mutations = 0
    await page.route(/\/api\/experimental\/runtime(?:\/restart)?$/, async (route) => {
      if (route.request().method() === "GET")
        return route.fulfill({
          status: outcome === "status-failed" ? 401 : 200,
          json:
            outcome === "status-failed"
              ? unauthorized.make({})
              : {
                  data: {
                    ...status,
                    available: outcome !== "unavailable",
                    restartSupported: outcome !== "restart-unsupported",
                  },
                },
        })
      mutations++

      if (outcome === "lost") return route.abort("connectionreset")
      await route.fulfill({
        status: outcome === "rejected" ? 400 : 200,
        json: outcome === "rejected" ? rejected.make({ message: "Unsupported" }) : {},
      })
    })
    await mount("app-runtime-lifecycle--confirmation")
    await page.getByRole("button", { name: "Open confirmation" }).click()
    const dialog = page.getByRole("dialog")
    const confirm = dialog.getByRole("button", { name: "Restart server when safe", exact: true })

    if (outcome === "unavailable" || outcome === "restart-unsupported" || outcome === "status-failed") {
      await expect(dialog.getByRole("status")).toContainText(
        outcome === "status-failed" ? "No lifecycle request was sent" : "does not support",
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
