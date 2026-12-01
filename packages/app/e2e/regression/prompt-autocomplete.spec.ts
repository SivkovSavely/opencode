import { expect, test, type Page } from "@playwright/test"
import { sessionID } from "../performance/timeline-stability/fixture"
import { openComposer } from "../utils/prompt-composer"

async function open(page: Page, newLayoutDesigns: boolean, enterNewline: boolean) {
  return openComposer(page, newLayoutDesigns, {
    enterNewline,
    routes: async () => {
      const headers = { "access-control-allow-origin": "*" }
      await page.route(
        (url) => url.pathname === "/agent",
        (route) =>
          route.fulfill({
            headers,
            json: [
              { name: "build", mode: "primary" },
              { name: "explore", mode: "subagent" },
            ],
          }),
      )
      await page.route(
        (url) => url.pathname === "/command",
        (route) =>
          route.fulfill({
            headers,
            json: [{ name: "audit-draft", template: "Audit $ARGUMENTS", hints: [], source: "command" }],
          }),
      )
    },
  })
}

test("legacy: moving past an inline slash command leaves Enter available for newline", async ({ page }) => {
  const { input, posts } = await open(page, false, true)
  await input.pressSequentially(" keep this")
  await input.press("Home")
  await input.pressSequentially("/mod")
  await expect(page.getByRole("button", { name: /\/model\b/ })).toBeVisible()
  await input.press("End")
  await input.press("Enter")
  await page.keyboard.type("next")
  await expect(input).toHaveJSProperty("innerText", "/mod keep this\nnext")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  expect(posts).toEqual([])
})

test("new: Enter after undoing a pasted slash command keeps the restored draft", async ({ page }) => {
  const { input, posts } = await open(page, true, true)
  await input.pressSequentially("keep this")
  await input.press("ControlOrMeta+a")
  await input.evaluate((element) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData("text/plain", "/mod")
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
  })
  await expect(page.getByRole("button", { name: /\/model\b/ })).toBeVisible()
  await input.press("ControlOrMeta+z")
  await expect(input).toHaveJSProperty("innerText", "keep this")
  await input.press("Enter")
  await page.keyboard.type("next")
  await expect(input).toHaveJSProperty("innerText", "keep this\nnext")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  expect(posts).toEqual([])
})

for (const design of [true, false]) {
  for (const newline of [true, false]) {
    test.describe(`V1 ${design ? "new" : "legacy"} layout, Enter ${newline ? "inserts newline" : "sends"}`, () => {
      for (const query of ["/mod", "/model"]) {
        test(`fast ${query} + Enter opens the model chooser without submitting`, async ({ page }) => {
          const { input, posts } = await open(page, design, newline)
          // Do not wait for a suggestion between the last character and Enter.
          await input.pressSequentially(query)
          await page.keyboard.press("Enter")
          await expect(page.getByRole("dialog").getByText("Test Model", { exact: true })).toBeVisible()
          await expect(input).toHaveText("")
          expect(posts).toEqual([])
        })
      }

      test("Enter completes a custom command and leaves the caret ready for arguments", async ({ page }) => {
        const { input, posts } = await open(page, design, newline)
        await input.pressSequentially("/audit")
        await expect(page.getByRole("button", { name: /\/audit-draft/ })).toBeVisible()
        await page.keyboard.press("Enter")
        await page.keyboard.type("changed files")
        await expect(input).toHaveJSProperty("innerText", "/audit-draft changed files")
        expect(posts).toEqual([])
      })

      test("Enter with no match never submits the draft by accident", async ({ page }) => {
        const { input, posts } = await open(page, design, newline)
        const query = "/zzzzzz"
        await input.pressSequentially(query)
        const empty = page.getByText(design ? "No matching items" : "No matching commands", { exact: true })
        await expect(empty).toBeVisible()
        await page.keyboard.press("Enter")
        if (newline) {
          await page.keyboard.type("next")
          await expect(input).toHaveJSProperty("innerText", `${query}\nnext`)
          expect(posts).toEqual([])
          await page.keyboard.press("Shift+Enter")
        } else {
          await expect(input).toHaveJSProperty("innerText", query)
          await expect(empty).toBeVisible()
          expect(posts).toEqual([])
          await page.keyboard.press("Escape")
          await expect(empty).toBeHidden()
          await page.keyboard.press("Enter")
        }
        await expect
          .poll(() => posts)
          .toMatchObject([
            {
              path: `/session/${sessionID}/prompt_async`,
              body: { parts: [{ type: "text", text: newline ? `${query}\nnext` : query }] },
            },
          ])
      })

      test("ArrowDown + Tab accepts the second namespace, then Enter inserts the agent", async ({ page }) => {
        const { input, posts } = await open(page, design, newline)
        await input.pressSequentially("@")
        await expect(page.getByRole("button", { name: "@agent:", exact: true })).toBeVisible()
        await page.keyboard.press("ArrowDown")
        await page.keyboard.press("Tab")
        await expect(input).toHaveJSProperty("innerText", "@agent:")
        await expect(page.getByRole("button", { name: /explore/ })).toBeVisible()
        await page.keyboard.press("Enter")
        await expect(input.locator('[contenteditable="false"]')).toHaveText(design ? "@explore" : "@agent:explore")
        expect(posts).toEqual([])
      })
    })
  }
}
