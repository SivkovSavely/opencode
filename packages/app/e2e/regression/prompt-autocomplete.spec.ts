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
            json: [
              { name: "audit-draft", template: "Audit $ARGUMENTS", hints: ["$ARGUMENTS"], source: "command" },
              { name: "goal", template: "", hints: [], source: "command" },
              { name: "compare", template: "", hints: ["$1", "$2"], source: "mcp" },
              { name: "swap", template: "Swap $2 with $1, then check $2", hints: [], source: "command" },
              { name: "explain", template: "Explain this", hints: [], source: "skill" },
            ],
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
  test.describe(`${design ? "new" : "legacy"} layout command arguments`, () => {
    test("Space reveals goal forms without changing the draft or intercepting Enter", async ({ page }) => {
      const { input, posts } = await open(page, design, false)
      const hints = page.getByRole("status", { name: "Command arguments" })
      await input.pressSequentially("/goal")
      await expect(page.getByRole("button", { name: /\/goal\b/ })).toBeVisible()
      await expect(hints).toBeHidden()
      await input.press("Space")
      await expect(hints).toBeVisible()
      await expect(hints.getByRole("code")).toHaveText([
        "<objective>",
        "edit <objective>",
        "pause",
        "resume",
        "cancel",
        "-- <objective>",
      ])
      await expect(input).toBeFocused()
      await input.press("Backspace")
      await expect(hints).toBeHidden()
      await input.pressSequentially(" edit Use JWT")
      await expect(input).toHaveText("/goal edit Use JWT")
      await input.press("Enter")
      await expect
        .poll(() => posts)
        .toMatchObject([
          { path: `/session/${sessionID}/command`, body: { command: "goal", arguments: "edit Use JWT" } },
        ])
      await expect(input).toHaveText("")
      await expect(hints).toBeHidden()
    })

    test("shows MCP positions and derives missing hints from command templates", async ({ page }) => {
      const { input } = await open(page, design, false)
      const hints = page.getByRole("status", { name: "Command arguments" })
      await input.pressSequentially("/compare ")
      await expect(hints.getByRole("code")).toHaveText("$1 $2")
      await input.press("ControlOrMeta+a")
      await input.pressSequentially("/swap ")
      await expect(hints).toContainText("/swap")
      await expect(hints.getByRole("code")).toHaveText("$1 $2")
    })

    test("distinguishes queue options and menu actions from ordinary text", async ({ page }) => {
      const { input } = await open(page, design, false)
      const hints = page.getByRole("status", { name: "Command arguments" })
      await input.pressSequentially("/queue ")
      await expect(hints.getByText("front <message>", { exact: true })).toBeVisible()
      await expect(hints.getByText("clear [numbers]", { exact: true })).toBeVisible()
      await input.press("ControlOrMeta+a")
      await input.pressSequentially("/model ")
      await expect(hints).toContainText("No arguments")
      for (const text of ["/explain ", "/unknown ", "see /goal "]) {
        await input.press("ControlOrMeta+a")
        await input.pressSequentially(text)
        await expect(hints).toBeHidden()
      }
    })
  })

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
        await expect(page.getByRole("status", { name: "Command arguments" })).toContainText("[text]")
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
