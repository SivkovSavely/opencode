import { expect, story } from "../../stories/playwright/story"

for (const preview of [false, true]) {
  story(`explains a safety-skipped patch in ${preview ? "file preview" : "inline review"}`, async ({ mount, page }) => {
    const root = await mount("components-session-review--safety-skipped", { args: { preview, reason: "both" } })
    const notice = root.locator('[data-slot="session-review-patch-skipped"]')
    await expect(notice).toContainText("Patch omitted by the safety limit")
    await expect(notice).toContainText("file exceeds 2 MiB")
    await expect(notice).toContainText("more than 20,000 changed lines")
    await expect(root.getByText("large.txt", { exact: true })).toBeVisible()
    await expect(root.getByRole("button", { name: "Render anyway" })).toHaveCount(0)
    await expect(root.locator('[data-line-type="change-addition"]')).toHaveCount(0)
    const counts = preview ? root : root.getByRole("button", { name: /large.txt/ })
    await expect(counts.getByText("+12001", { exact: true })).toBeVisible()
    await expect(counts.getByText("-12000", { exact: true })).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(notice).toBeVisible()
  })
}

story("keeps a zero-count binary safety skip explicit and expandable", async ({ mount }) => {
  const root = await mount("components-session-review--safety-skipped", { args: { binary: true } })
  const file = root.getByRole("button", { name: /large\.txt/ })
  const notice = root.locator('[data-slot="session-review-patch-skipped"]')

  await expect(file).toBeEnabled()
  await expect(notice).toContainText("file exceeds 2 MiB")
  await root.getByRole("button", { name: "Collapse all", exact: true }).click()
  await expect(notice).toBeHidden()
  await root.getByRole("button", { name: "Expand all", exact: true }).click()
  await expect(notice).toBeVisible()
})
