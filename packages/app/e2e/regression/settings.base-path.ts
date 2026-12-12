import { expect, test } from "@playwright/test"
import { SERVER } from "../utils/app"
import { basePath, sessionCookie } from "../utils/base-path"
import { mockWorkspace } from "../utils/workspace"

test("F060 authenticated guide keeps the deployment prefix through selection, refresh and Back", async ({ page }) => {
  const path = "/opencode/fork/features?feature=F001"
  const denied = await page.request.get(path)
  expect(denied.status()).toBe(401)
  expect(denied.headers()["www-authenticate"]).toMatch(/^Basic /)

  await mockWorkspace(page, { name: "Private guide", basePath, seed: { tabs: [] } })
  await page.context().addCookies([sessionCookie(SERVER)])
  const guide = page.getByRole("region", { name: "Fork features" })
  const selected = guide.getByRole("button", { name: /F001/, expanded: true })
  await page.goto(path)
  await expect(selected).toBeVisible()
  await page.goto("/opencode/settings")
  const settings = page.getByTestId("settings-screen")
  await expect(settings.getByRole("tab", { name: "About", exact: true })).toBeEnabled()
  await page.keyboard.press("Control+Shift+P")
  const palette = page.getByRole("dialog")
  await palette.getByRole("combobox").fill("Fork features")
  await palette.getByRole("option", { name: "Fork features" }).click()
  await expect(page).toHaveURL("/opencode/fork/features")
  await guide.getByRole("button", { name: /F001/ }).click()
  await expect(page).toHaveURL(path)
  await expect(selected).toBeVisible()
  await page.reload()
  await expect(page).toHaveURL(path)
  await expect(selected).toBeVisible()
  await guide.getByRole("button", { name: "Back", exact: true }).click()
  await expect(page).toHaveURL("/opencode/settings")
  await expect(settings).toBeVisible()
})
