import { expect, test, type Locator, type Page } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const directory = "C:/OpenCode/ModelCatalog"
const draftID = "draft-model-catalog"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const model = { providerID: "anthropic", modelID: "alpha" }
const time = { created: 1_700_000_000_000, updated: 1_700_000_000_000 }
const legacyModelPreferences = {
  user: [{ providerID: "away", modelID: "away-model", visibility: "hide", favorite: true }],
  recent: [{ providerID: "away", modelID: "away-model" }],
  variant: { "away/away-model": "high" },
}

function provider(id: string, name: string, entries: Record<string, string>) {
  return {
    id,
    name,
    models: Object.fromEntries(
      Object.entries(entries).map(([id, name]) => [
        id,
        { id, name, cost: { input: 1, output: 1 }, limit: { context: 200_000, output: 4_096 } },
      ]),
    ),
  }
}

const catalog = [
  provider("anthropic", "Anthropic", { alpha: "Alpha Standard", needle: "Needle Sonnet" }),
  provider("openai", "OpenAI", { alpha: "Alpha Alternate", oracle: "Oracle Mini" }),
]
const tail = Array.from({ length: 18 }, (_, index) => {
  const number = String(index + 1).padStart(2, "0")
  return provider(`fixture-${number}`, `Fixture ${number}`, { model: `Fixture ${number} Model` })
})

test.use({ locale: "en-US", serviceWorkers: "block", viewport: { width: 1100, height: 650 } })

const trigger = (page: Page) => page.locator('[data-action="prompt-model"]')
const editor = (page: Page) => page.locator('[data-component="prompt-input"][contenteditable="true"]')
const manageGroups = (dialog: Locator) => dialog.locator("[data-provider-id]")
const manageGroup = (dialog: Locator, id: string) => dialog.locator(`[data-provider-id="${id}"]`)
const groups = (selector: Locator) => selector.locator("[data-catalog-group]")
const group = (selector: Locator, id: string) => selector.locator(`[data-catalog-group="${id}"]`)
const disclosure = (group: Locator) => group.locator("button[aria-expanded]")
const reorder = (dialog: Locator, name: string) =>
  dialog.getByRole("button", { name: `Reorder ${name} (use Up and Down arrow keys)`, exact: true })
const search = (surface: Locator) => surface.getByPlaceholder("Search models", { exact: true })
const manageDialog = (page: Page) =>
  page.getByRole("dialog", { name: "Manage models", exact: true, includeHidden: true })

async function expectOrder(items: Locator, attribute: string, expected: string[]) {
  await expect
    .poll(() => items.evaluateAll((elements, name) => elements.map((el) => el.getAttribute(name)), attribute))
    .toEqual(expected)
}

async function openSelector(page: Page, modern: boolean) {
  await trigger(page).click()
  const selector = modern ? page.getByRole("menu") : page.getByRole("dialog", { name: "Select model" })
  await expect(search(selector)).toBeFocused()
  return selector
}

async function openManage(page: Page, modern: boolean) {
  return openManageFromSelector(page, await openSelector(page, modern), modern)
}

async function openGroup(group: Locator) {
  const toggle = disclosure(group)
  await expect(toggle).toBeVisible()
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
}

for (const modern of [false, true]) {
  test.describe(modern ? "new layout" : "legacy layout", () => {
    const modelName = (name: string) => (modern ? name : `Saved: ${name}`)

    async function prepare(page: Page, tags: string[]) {
      // The legacy layout setting is only honored before its retirement date.
      await page.clock.setFixedTime(new Date("2026-09-01T12:00:00Z"))
      await installSseTransport(page, { server })
      const providers = tags.includes("@large-catalog")
        ? [...catalog, ...tail]
        : tags.includes("@long-provider")
          ? [
              provider("anthropic", "Anthropic", {
                alpha: "Alpha Standard",
                ...Object.fromEntries(tail.map((item) => [item.id, item.name])),
              }),
              catalog[1],
            ]
          : catalog
      await mockOpenCodeServer(page, {
        protocol: "v1",
        directory,
        project: {
          id: "proj_model_catalog",
          worktree: directory,
          vcs: "git",
          name: "Model Catalog",
          time,
          sandboxes: [],
        },
        provider: { all: providers, connected: providers.map((item) => item.id), default: model },
        sessions: [],
        pageMessages: () => ({ items: [] }),
      })
      await page.route(
        (url) => url.origin === server && /^\/api\/(health|location|model\/default)$/.test(url.pathname),
        (route) => route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" } }),
      )
      await page.addInitScript(
        ({ modern, directory, draftID, server, legacy }) => {
          window.addEventListener("storage", (event) => {
            if (event.key === "opencode.global.dat:model" && sessionStorage.getItem("delay-model-storage")) {
              event.stopImmediatePropagation()
            }
          })
          if (localStorage.getItem("settings.v3")) return
          if (legacy) localStorage.setItem("model.v1", JSON.stringify(legacy))
          localStorage.setItem(
            "settings.v3",
            JSON.stringify({ general: { newLayoutDesigns: modern, shouldDisplayTabsToast: false } }),
          )
          localStorage.setItem("app-version.v1", JSON.stringify({ version: "1.17.20" }))
          localStorage.setItem(
            "opencode.global.dat:server",
            JSON.stringify({
              projects: { local: [{ worktree: directory, expanded: true }] },
              lastProject: { local: directory },
            }),
          )
          if (modern) {
            localStorage.setItem(
              "opencode.window.browser.dat:tabs",
              JSON.stringify([{ type: "draft", draftID, server, directory }]),
            )
          }
        },
        { modern, directory, draftID, server, legacy: tags.includes("@old-preferences") && legacyModelPreferences },
      )
      await page.goto(
        modern ? `/new-session?draftId=${draftID}` : `/${Buffer.from(directory).toString("base64url")}/session`,
        {
          waitUntil: "domcontentloaded",
        },
      )
      await expect(page.locator('[data-component="prompt-input-v2"]')).toHaveCount(modern ? 1 : 0)
      await expect(trigger(page)).toHaveText(modelName("Alpha Standard"))
      if (modern) await expect(editor(page)).toBeFocused()
    }

    test.beforeEach(async ({ baseURL, context, page }, info) => {
      if (!baseURL) throw new Error("The catalog spec needs a local frontend base URL")
      const frontend = new URL(baseURL)
      if (frontend.hostname !== "127.0.0.1" && frontend.hostname !== "localhost") {
        throw new Error("The catalog spec may only run against a loopback frontend")
      }
      // Only the frontend can reach the network. The page-level API routes are fulfilled before this fallback.
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === frontend.origin ? route.continue() : route.abort(),
      )
      await prepare(page, info.tags)
    })

    if (modern) {
      test(
        "keeps the active search result in view and navigates it after Tab",
        { tag: "@long-provider" },
        async ({ page }) => {
          const selector = await openSelector(page, true)
          const first = selector.getByRole("menuitemradio", { name: "Alpha Standard", exact: true })
          await selector.getByRole("menuitemradio", { name: "Fixture 18", exact: true }).scrollIntoViewIfNeeded()
          await expect(first).not.toBeInViewport()
          await search(selector).fill("Anthropic")
          await expect(first).toHaveAttribute("data-active", "true")
          await expect(first).toBeInViewport({ ratio: 1 })

          await page.keyboard.press("Tab")
          await expect(selector.getByRole("button", { name: "Clear", exact: true })).toBeFocused()
          await page.keyboard.press("ArrowDown")
          await expect(selector.getByRole("menuitemradio", { name: "Fixture 01", exact: true })).toHaveAttribute(
            "data-active",
            "true",
          )
          await page.keyboard.press("Enter")
          await expect(trigger(page)).toHaveText("Fixture 01")
          await expect(editor(page)).toBeFocused()
        },
      )

      test(
        "keeps edits from both tabs and preserves legacy preferences",
        { tag: "@old-preferences" },
        async ({ page, context }) => {
          const other = await context.newPage()
          await prepare(other, [])
          const otherDialog = await openManage(other, true)
          const dialog = await openManage(page, true)
          // Leave one tab's rendered order stale until its next edit refreshes the storage snapshot.
          await page.evaluate(() => sessionStorage.setItem("delay-model-storage", "true"))
          await dialog.getByRole("button", { name: "Add Needle Sonnet to favorites", exact: true }).click()
          await reorder(otherDialog, "OpenAI").press("ArrowUp")
          await expectOrder(manageGroups(otherDialog), "data-provider-id", ["openai", "anthropic"])
          await expectOrder(manageGroups(dialog), "data-provider-id", ["anthropic", "openai"])
          await reorder(dialog, "OpenAI").press("ArrowUp")

          await page.reload({ waitUntil: "domcontentloaded" })
          const selector = await openSelector(page, true)
          await expectOrder(groups(selector), "data-catalog-group", [
            "favorites",
            "provider:openai",
            "provider:anthropic",
          ])
          await expect(group(selector, "favorites").getByRole("menuitemradio", { name: /Needle Sonnet/ })).toBeVisible()
          const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("opencode.global.dat:model")!))
          expect(saved).toMatchObject(legacyModelPreferences)
        },
      )
    }

    if (!modern) {
      test("changes visibility from legacy Manage search with arrows and Enter", async ({ page }) => {
        const dialog = await openManage(page, false)
        const input = search(dialog)
        const needle = dialog.getByRole("switch", { name: "Needle Sonnet", exact: true })
        const alpha = dialog.getByRole("switch", { name: "Alpha Standard", exact: true })
        await input.fill("Anthropic")
        await expect(alpha).toBeChecked()
        await expect(needle).toBeChecked()
        await input.press("ArrowDown")
        await input.press("Enter")
        await expect(needle).not.toBeChecked()
        await expect(alpha).toBeChecked()

        await input.fill("Needle Sonnet")
        await input.press("Enter")
        await expect(needle).toBeChecked()
        await expect(input).toBeFocused()

        await dialog.getByText("Needle Sonnet", { exact: true }).click()
        await expect(needle).not.toBeChecked()
        await expect(dialog.getByRole("button", { name: /Add Needle Sonnet to favorites/ })).toHaveAttribute(
          "aria-pressed",
          "false",
        )
      })

      test("keeps the active row below the sticky Manage header", { tag: "@long-provider" }, async ({ page }) => {
        const dialog = await openManage(page, false)
        const input = search(dialog)
        await input.fill("Anthropic")
        await input.press("ArrowUp") // Wrap to the last result before navigating upwards.
        for (let index = 0; index < 17; index++) await input.press("ArrowUp")
        const active = dialog.locator(".manage-models-legacy-row[data-active]")
        await expect(active).toHaveText("Fixture 01")
        const header = manageGroup(dialog, "anthropic").locator(".manage-models-legacy-header")
        const headerBounds = (await header.boundingBox())!
        expect((await active.boundingBox())!.y).toBeGreaterThanOrEqual(headerBounds.y + headerBounds.height)
      })
    }

    test("reveals the current model after clearing search", { tag: "@long-provider" }, async ({ page }) => {
      let selector = await openSelector(page, modern)
      await search(selector).fill("Fixture 18")
      await page.keyboard.press("Enter")
      await expect(trigger(page)).toHaveText(modelName("Fixture 18"))

      selector = await openSelector(page, modern)
      await search(selector).fill("Alpha Standard")
      await search(selector).clear()
      const current = selector.getByRole(modern ? "menuitemradio" : "button", { name: "Fixture 18", exact: true })
      await expect(current).toHaveAttribute("data-active", "true")
      await expect(current).toBeInViewport({ ratio: 1 })
    })

    test("reorders providers with the keyboard and keeps the order through search and reload", async ({ page }) => {
      const dialog = await openManage(page, modern)
      const handle = reorder(dialog, "OpenAI")
      await expect(handle).toBeVisible()
      await expectOrder(manageGroups(dialog), "data-provider-id", ["anthropic", "openai"])
      await handle.focus()
      await expect(handle).toBeFocused()
      await page.keyboard.press("ArrowUp")
      await expectOrder(manageGroups(dialog), "data-provider-id", ["openai", "anthropic"])
      await expect(handle).toBeFocused()
      await page.keyboard.press("ArrowDown")
      await expectOrder(manageGroups(dialog), "data-provider-id", ["anthropic", "openai"])
      await expect(handle).toBeFocused()
      await page.keyboard.press("ArrowUp")
      await expectOrder(manageGroups(dialog), "data-provider-id", ["openai", "anthropic"])

      await search(dialog).fill("Needle Sonnet")
      await expectOrder(manageGroups(dialog), "data-provider-id", ["anthropic"])
      await expect(dialog.getByText("Needle Sonnet", { exact: true })).toBeVisible()
      await search(dialog).clear()
      await expectOrder(manageGroups(dialog), "data-provider-id", ["openai", "anthropic"])

      await page.reload({ waitUntil: "domcontentloaded" })
      if (modern) await expect(editor(page)).toBeFocused()
      const selector = await openSelector(page, modern)
      await expectOrder(groups(selector), "data-catalog-group", ["provider:openai", "provider:anthropic"])
      await page.keyboard.press("Escape")
      await expect(selector).toBeHidden()
      await expect(editor(page)).toBeFocused()
      const reopened = await openManage(page, modern)
      await expectOrder(manageGroups(reopened), "data-provider-id", ["openai", "anthropic"])

      // Check the Settings surface from a fresh composer, without a closing dialog consuming the shortcut.
      await page.reload({ waitUntil: "domcontentloaded" })
      await expect(trigger(page)).toHaveText(modelName("Alpha Standard"))
      await trigger(page).press("Control+,")
      const models = page.getByRole("dialog").getByRole("tab", { name: "Models", exact: true })
      await expect(models).toBeVisible()
      await models.click()
      await expect(models).toHaveAttribute("aria-selected", "true")
      await expectOrder(manageGroups(page.getByRole("tabpanel", { name: "Models", exact: true })), "data-provider-id", [
        "openai",
        "anthropic",
      ])
    })

    test("toggles model and provider visibility independently of favorites", async ({ page }) => {
      const dialog = await openManage(page, modern)
      const anthropic = manageGroup(dialog, "anthropic")
      const openai = manageGroup(dialog, "openai")
      await openGroup(anthropic)
      await openGroup(openai)

      const toggleAll = openai.getByRole("switch", { name: "OpenAI", exact: true })
      const alternate = openai.getByRole("switch", { name: "Alpha Alternate", exact: true })
      const oracle = openai.getByRole("switch", { name: "Oracle Mini", exact: true })
      const needle = anthropic.getByRole("switch", { name: "Needle Sonnet", exact: true })
      const star = anthropic.getByRole("button", { name: /favorite.*Needle Sonnet|Needle Sonnet.*favorite/i })
      await expect(toggleAll).toBeChecked()
      await toggleAll.click()
      await expect(alternate).not.toBeChecked()
      await expect(oracle).not.toBeChecked()
      await expect(needle).toBeChecked()
      await alternate.click()
      await expect(alternate).toBeChecked()
      await expect(oracle).not.toBeChecked()
      await expect(toggleAll).not.toBeChecked()
      await expect(star).toHaveAttribute("aria-pressed", "false")
      await star.click()
      await expect(star).toHaveAttribute("aria-pressed", "true")
      await expect(needle).toBeChecked()
      await needle.click()
      await expect(needle).not.toBeChecked()
      await expect(star).toHaveAttribute("aria-pressed", "true")

      await page.reload({ waitUntil: "domcontentloaded" })
      if (modern) await expect(editor(page)).toBeFocused()
      const selector = await openSelector(page, modern)
      await expectOrder(groups(selector), "data-catalog-group", ["provider:anthropic", "provider:openai"])
      const favorites = group(selector, "favorites")
      await search(selector).fill("Needle Sonnet")
      await expect(selector.getByText("No model results", { exact: true })).toBeVisible()
      await search(selector).clear()
      const openAIModels = group(selector, "provider:openai")
      await openGroup(openAIModels)
      await expect(openAIModels.getByText("Alpha Alternate", { exact: true })).toBeVisible()
      await expect(selector.getByText("Oracle Mini", { exact: true })).toHaveCount(0)

      const reopened = await openManageFromSelector(page, selector, modern)
      const reopenedGroup = manageGroup(reopened, "anthropic")
      await openGroup(reopenedGroup)
      const persistedStar = reopenedGroup.getByRole("button", {
        name: /favorite.*Needle Sonnet|Needle Sonnet.*favorite/i,
      })
      await expect(persistedStar).toHaveAttribute("aria-pressed", "true")
      await expect(needle).not.toBeChecked()
      await needle.click()
      await expect(needle).toBeChecked()
      await expect(persistedStar).toHaveAttribute("aria-pressed", "true")
      await page.keyboard.press("Escape")
      await expect(reopened).toHaveCount(0)

      await openSelector(page, modern)
      const ids = ["favorites", "provider:anthropic", "provider:openai"]
      await expectOrder(groups(selector), "data-catalog-group", ids)
      const favorite = favorites.getByRole(modern ? "menuitemradio" : "button", { name: /Needle Sonnet.*Anthropic/ })
      await expect(favorite).toBeVisible()
      await expect(selector.getByText("Needle Sonnet", { exact: true })).toHaveCount(1)

      // Shift-click follows the clicked group's state, including the synthetic Favorites group.
      await disclosure(openAIModels).click()
      await expect(disclosure(openAIModels)).toHaveAttribute("aria-expanded", "false")
      await expect(disclosure(favorites)).toHaveAttribute("aria-expanded", "true")
      await disclosure(favorites).click({ modifiers: ["Shift"] })
      await expectOrder(groups(selector).locator("button[aria-expanded]"), "aria-expanded", ["false", "false", "false"])
      await expect(favorite).toBeHidden()
      await disclosure(openAIModels).click({ modifiers: ["Shift"] })
      await expectOrder(groups(selector).locator("button[aria-expanded]"), "aria-expanded", ["true", "true", "true"])
      await favorite.click()
      await expect(selector).toBeHidden()
      await expect(trigger(page)).toHaveText(modelName("Needle Sonnet"))

      const unstar = await openManage(page, modern)
      await openGroup(manageGroup(unstar, "anthropic"))
      await persistedStar.click()
      await expect(persistedStar).toHaveAttribute("aria-pressed", "false")
      await expect(needle).toBeChecked()
      await page.keyboard.press("Escape")
      await expect(unstar).toHaveCount(0)
      await openSelector(page, modern)
      await expectOrder(groups(selector), "data-catalog-group", ids.slice(1))
      await expect(group(selector, "provider:anthropic").getByText("Needle Sonnet", { exact: true })).toBeVisible()
    })

    test("keeps Manage collapse independent and restores it when search is cleared", async ({ page }) => {
      const selector = await openSelector(page, modern)
      const selectorAnthropic = group(selector, "provider:anthropic")
      await expect(disclosure(selectorAnthropic)).toHaveAttribute("aria-expanded", "true")
      const dialog = await openManageFromSelector(page, selector, modern)
      const anthropic = manageGroup(dialog, "anthropic")
      const toggle = disclosure(anthropic)
      const providerSwitch = anthropic.getByRole("switch", { name: "Anthropic", exact: true })
      const needle = anthropic.getByRole("switch", { name: "Needle Sonnet", exact: true })
      await expect(needle).toBeChecked()
      await toggle.click()
      await expect(toggle).toHaveAttribute("aria-expanded", "false")
      await expect(needle).toBeHidden()
      await expect(disclosure(manageGroup(dialog, "openai"))).toHaveAttribute("aria-expanded", "true")

      await search(dialog).fill("  NEEDLE  /  sonnet  ")
      await expectOrder(manageGroups(dialog), "data-provider-id", ["anthropic"])
      await expect(toggle).toHaveAttribute("aria-expanded", "true")
      await expect(needle).toBeChecked()
      await search(dialog).clear()
      await expect(toggle).toHaveAttribute("aria-expanded", "false")
      await expect(needle).toBeHidden()
      await page.keyboard.press("Escape")
      await expect(dialog).toHaveCount(0)
      await openSelector(page, modern)
      await expect(disclosure(selectorAnthropic)).toHaveAttribute("aria-expanded", "true")
      await expect(selectorAnthropic.getByText("Needle Sonnet", { exact: true })).toBeVisible()
      await openManageFromSelector(page, selector, modern)
      await expect(toggle).toHaveAttribute("aria-expanded", "false")

      await search(dialog).fill("Needle Sonnet")
      await expect(needle).toBeChecked()
      await expect(providerSwitch).toBeEnabled()
      await providerSwitch.click()
      await expect(needle).not.toBeChecked()
      await search(dialog).clear()
      await expect(toggle).toHaveAttribute("aria-expanded", "false")
      await toggle.click()
      await expect(anthropic.getByRole("switch", { name: "Alpha Standard", exact: true })).not.toBeChecked()
    })

    test("searches collapsed groups and returns focus to the composer on Escape and Enter", async ({ page }) => {
      const selector = await openSelector(page, modern)
      const openai = group(selector, "provider:openai")
      await openGroup(openai)
      const toggle = disclosure(openai)
      await toggle.press("Enter")
      await expect(toggle).toHaveAttribute("aria-expanded", "false")
      await expect(openai.getByText("Oracle Mini", { exact: true })).toBeHidden()
      await search(selector).fill("   ORACLE___ /  mini   ")
      await expect(selector.getByText("Oracle Mini", { exact: true })).toBeVisible()
      await expect(selector.getByText("Alpha Standard", { exact: true })).toHaveCount(0)
      await search(selector).press("Escape")
      await expect(selector).toBeHidden()
      await expect(editor(page)).toBeFocused()
      await expect(trigger(page)).toHaveText(modelName("Alpha Standard"))

      await trigger(page).press("Enter")
      await expect(search(selector)).toBeFocused()
      await expect(search(selector)).toHaveValue("")
      await search(selector).fill("OpenAI")
      await expect(openai.getByText("Alpha Alternate", { exact: true })).toBeVisible()
      await expect(openai.getByText("Oracle Mini", { exact: true })).toBeVisible()
      await page.keyboard.press("ArrowDown")
      await page.keyboard.press("Enter")
      await expect(selector).toBeHidden()
      await expect(trigger(page)).toHaveText(modelName("Oracle Mini"))
      await expect(editor(page)).toBeFocused()
    })

    test("uses the same favorites, order, and keyboard navigation in the full model dialog", async ({ page }) => {
      const manage = await openManage(page, modern)
      await manage.getByRole("button", { name: "Add Needle Sonnet to favorites", exact: true }).click()
      await reorder(manage, "OpenAI").press("ArrowUp")
      await page.keyboard.press("Escape")
      await expect(manage).toHaveCount(0)

      await editor(page).pressSequentially("/model")
      await page.keyboard.press("Enter")
      const dialog = page.getByRole("dialog", { name: "Select model", exact: true })
      const input = search(dialog)
      await expect(input).toBeFocused()
      await expectOrder(groups(dialog), "data-catalog-group", ["favorites", "provider:openai", "provider:anthropic"])
      const active = dialog.locator('[data-active="true"][data-slot="list-item"]')
      await expect(active).toContainText("Alpha Standard")
      await input.press("ArrowDown")
      await expect(active).toContainText("Needle Sonnet")
      await input.press("ArrowDown")
      await expect(active).toContainText("Alpha Alternate")
      await disclosure(group(dialog, "provider:openai")).click()
      await expect(active).toContainText("Alpha Standard")
      await input.press("ArrowDown")
      await expect(active).toContainText("Needle Sonnet")
      await input.press("Enter")
      await expect(dialog).toHaveCount(0)
      await expect(trigger(page)).toHaveText(modelName("Needle Sonnet"))
      await expect(editor(page)).toBeFocused()
    })

    test(
      "cancels a pointer drag and then drops below the fold by scrolling the dialog",
      { tag: "@large-catalog" },
      async ({ page }) => {
        const dialog = await openManage(page, modern)
        const scroll = dialog.locator('[data-slot="manage-models-scroll"]')
        const initial = ["anthropic", "openai", ...tail.map((item) => item.id)]
        const source = reorder(dialog, "Anthropic")
        const next = reorder(dialog, "OpenAI")
        const last = reorder(dialog, "Fixture 18")
        await expect(source).toBeVisible()
        await expectOrder(manageGroups(dialog), "data-provider-id", initial)
        await expect(dialog).toBeInViewport({ ratio: 1 })
        await expect
          .poll(() => scroll.evaluate((element) => element.scrollHeight - element.clientHeight))
          .toBeGreaterThan(0)

        await source.hover()
        const start = await center(source)
        const second = await center(next)
        await page.mouse.down()
        await page.mouse.move(second.x, second.y, { steps: 12 })
        await page.keyboard.press("Escape")
        await page.mouse.up()
        await expect(dialog).toBeVisible()
        await expectOrder(manageGroups(dialog), "data-provider-id", initial)

        // A non-handle drag does nothing, and a drop in the search bar is invalid.
        const row = await center(manageGroup(dialog, "anthropic").getByText("Alpha Standard", { exact: true }))
        await page.mouse.move(row.x, row.y)
        await page.mouse.down()
        await page.mouse.move(second.x, second.y, { steps: 12 })
        await page.mouse.up()
        await expectOrder(manageGroups(dialog), "data-provider-id", initial)
        await source.hover()
        await page.mouse.down()
        await page.mouse.move(second.x, second.y, { steps: 12 })
        const outside = await center(search(dialog))
        await page.mouse.move(outside.x, outside.y, { steps: 8 })
        await page.mouse.up()
        await expectOrder(manageGroups(dialog), "data-provider-id", initial)

        const toggle = disclosure(manageGroup(dialog, "anthropic"))
        await toggle.click()
        await expect(toggle).toHaveAttribute("aria-expanded", "false")
        await source.hover()
        const bounds = await scroll.boundingBox()
        if (!bounds) throw new Error("Manage models scroll bounds are unavailable")
        await expect(last).not.toBeInViewport()
        await page.mouse.down()
        await page.mouse.move(start.x, bounds.y + bounds.height - 4, { steps: 12 })
        // The pointer is held at the lower edge; do not programmatically scroll the drop target into view.
        await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
        await expect(last).toBeInViewport({ ratio: 1 })
        await expect(search(dialog)).toBeInViewport({ ratio: 1 })
        const end = await center(last)
        await page.mouse.move(end.x, end.y + 5, { steps: 4 })
        await page.mouse.up()
        await expectOrder(manageGroups(dialog), "data-provider-id", [...initial.slice(1), "anthropic"])
        await expect(search(dialog)).toBeEditable()
        await page.reload({ waitUntil: "domcontentloaded" })
        const reopened = await openManage(page, modern)
        await expectOrder(manageGroups(reopened), "data-provider-id", [...initial.slice(1), "anthropic"])
        await expect(disclosure(manageGroup(reopened, "anthropic"))).toHaveAttribute("aria-expanded", "false")
      },
    )
  })
}

async function openManageFromSelector(page: Page, selector: Locator, modern: boolean) {
  await selector.getByRole(modern ? "menuitem" : "button", { name: "Manage models", exact: true }).click()
  const dialog = manageDialog(page)
  await expect(search(dialog)).toBeEditable()
  return dialog
}

async function center(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error(`No pointer target bounds: ${locator}`)
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}
