import { expect, test, type Page } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const directory = "C:/OpenCode/draft-title-project"
const sandbox = `${directory}-existing`
const projectID = "proj_draft_title"
const draftID = "draft_title_active"
const sessionID = "ses_draft_title_existing"
const session = {
  id: sessionID,
  slug: "draft-title-existing",
  projectID,
  directory,
  title: "Existing session",
  version: "dev",
  time: { created: 1, updated: 1 },
}
const project = {
  id: projectID,
  worktree: directory,
  vcs: "git",
  name: "draft-title-project",
  time: { created: 1, updated: 1 },
  sandboxes: [sandbox],
}

async function open(page: Page, options: { locale?: string; tabPosition?: "top" | "left"; width?: number } = {}) {
  await page.setViewportSize({ width: options.width ?? 1440, height: 900 })
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project,
    sessions: [],
    provider: {
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: { "claude-opus-4-6": { id: "claude-opus-4-6", name: "Test Model", limit: { context: 200_000 } } },
        },
      ],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "claude-opus-4-6" },
    },
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/worktree(?:\?.*)?$/, (route) =>
    route.fulfill({ json: [sandbox], headers: { "access-control-allow-origin": "*" } }),
  )
  await page.route(/\/api\/(health|location|model\/default)(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 404, json: {}, headers: { "access-control-allow-origin": "*" } }),
  )
  await page.route(/\/session(?:\/[^/]+)?(?:\/prompt_async)?(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url())
    if (route.request().method() === "POST" && url.pathname === "/session") {
      return route.fulfill({
        json: {
          ...session,
          id: "ses_promoted_draft",
          title: "API session title",
          directory: url.searchParams.get("directory"),
        },
        headers: { "access-control-allow-origin": "*" },
      })
    }
    if (route.request().method() === "POST" && url.pathname.endsWith("/prompt_async"))
      return route.fulfill({ json: {}, headers: { "access-control-allow-origin": "*" } })
    return route.fallback()
  })
  await page.addInitScript(
    ({ server, directory, draftID, locale, tabPosition }) => {
      if (localStorage.getItem("settings.v3")) return
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({
          general: { newLayoutDesigns: true, shouldDisplayTabsToast: false },
          appearance: { tabPosition, tabContent: "two-line" },
        }),
      )
      if (locale) localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale }))
      localStorage.setItem("opencode.settings.dat:defaultServerUrl", JSON.stringify(server))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          list: [server],
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify([{ type: "draft", draftID, server, directory }]),
      )
    },
    {
      server,
      directory,
      draftID,
      locale: options.locale,
      tabPosition: options.tabPosition ?? "top",
    },
  )
  await page.goto(`/new-session?draftId=${draftID}`)
  const input = page.locator('[data-component="prompt-input"][contenteditable]')
  await expect(input).toBeEditable()
  await expect(page.locator('[data-component="prompt-input-v2"]')).toHaveCount(1)
  return input
}

function draftTab(page: Page, id = draftID) {
  return page.locator(`[data-titlebar-tab-slot][data-tab-key="draft:${id}"]`)
}

async function expectDraftSaved(page: Page, title: string) {
  await expect
    .poll(async () => {
      const state = await page.context().storageState({ indexedDB: true })
      return state.origins
        .flatMap((origin) => origin.indexedDB ?? [])
        .filter((database) => database.name === "opencode-drafts")
        .flatMap((database) =>
          database.stores
            .filter((store) => store.name === "documents")
            .flatMap((store) => store.records)
            .flatMap((record) => {
              if (typeof record.value !== "string") return []
              return JSON.parse(record.value).prompt.flatMap((part: { content?: string }) =>
                typeof part.content === "string" ? [part.content] : [],
              )
            }),
        )
    })
    .toContain(title)
}

test("uses the localized new-session label for blank, cleared, and whitespace drafts", async ({ page }) => {
  const input = await open(page, { locale: "ru" })
  const title = draftTab(page).locator("[data-titlebar-tab-title]")
  await expect(title).toHaveText("Новая сессия")

  await input.fill("temporary title")
  await expect(title).toHaveText("temporary title")
  await input.fill("")
  await expect(title).toHaveText("Новая сессия")
  await input.fill(" \n  \t ")
  await expect(title).toHaveText("Новая сессия")
})

test("updates immediately for replacement text and normalizes multiline prompt titles", async ({ page }) => {
  const input = await open(page)
  const title = draftTab(page).locator("[data-titlebar-tab-title]")
  await input.fill("Original draft title")
  await expect(title).toHaveText("Original draft title")
  await input.fill("Replace this\nwith a second line\n and a third")
  await expect(title).toHaveText("Replace this with a second line and a third")
})

test("keeps independent draft titles visible after switching and reloading without opening an inactive draft", async ({
  page,
}) => {
  const input = await open(page)
  await input.fill("First inactive draft")
  const firstDraft = await draftTab(page).getAttribute("data-tab-key")
  if (!firstDraft) throw new Error("First draft tab has no key")

  const secondRoute = page.waitForURL(
    (url) => url.pathname === "/new-session" && url.searchParams.get("draftId") !== draftID,
  )
  await page.getByRole("banner").getByRole("button", { name: "New session", exact: true }).click()
  await secondRoute
  const secondID = new URL(page.url()).searchParams.get("draftId")
  if (!secondID) throw new Error("New draft route has no draft ID")
  const secondInput = page.locator('[data-component="prompt-input"][contenteditable]')
  await expect(secondInput).toBeEditable()
  await secondInput.fill("Second active draft")
  await expect(draftTab(page, secondID).locator("[data-titlebar-tab-title]")).toHaveText("Second active draft")
  await expectDraftSaved(page, "First inactive draft")
  await expectDraftSaved(page, "Second active draft")
  await expect
    .poll(() =>
      page.evaluate(() => {
        const tabs = JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs") ?? "[]") as Array<{
          draftID?: string
        }>
        return tabs.flatMap((tab) => (tab.draftID ? [tab.draftID] : []))
      }),
    )
    .toEqual(expect.arrayContaining([draftID, secondID]))

  await draftTab(page).locator("[data-titlebar-tab-title]").click()
  await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftID}$`))
  await page.reload()
  await expect(draftTab(page, firstDraft.slice("draft:".length)).locator("[data-titlebar-tab-title]")).toHaveText(
    "First inactive draft",
  )
  await expect(draftTab(page, secondID).locator("[data-titlebar-tab-title]")).toHaveText("Second active draft")
  await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftID}$`))
})

test("restores a deep-linked draft prompt and its title", async ({ page }) => {
  const input = await open(page)
  await input.fill("Restore this deep-linked draft")
  await expect(draftTab(page).locator("[data-titlebar-tab-title]")).toHaveText("Restore this deep-linked draft")
  await page.goto(`/new-session?draftId=${draftID}`)
  await expect(page.locator('[data-component="prompt-input"][contenteditable]')).toHaveText(
    "Restore this deep-linked draft",
  )
  await expect(draftTab(page).locator("[data-titlebar-tab-title]")).toHaveText("Restore this deep-linked draft")
})

test("keeps the preview title when the selected workspace changes", async ({ page }) => {
  const input = await open(page)
  const title = draftTab(page).locator("[data-titlebar-tab-title]")
  await input.fill("Keep this preview during workspace selection")
  await page.getByRole("button", { name: "Local", exact: true }).click()
  await page.getByRole("menuitem", { name: "Workspace…", exact: true }).click()
  await page.getByRole("menuitem", { name: "draft-title-project-existing", exact: true }).click()
  await expect(title).toHaveText("Keep this preview during workspace selection")
  await expect(page.getByRole("button", { name: "draft-title-project-existing", exact: true })).toBeVisible()
})

test("uses the API session title after draft promotion instead of keeping its preview", async ({ page }) => {
  const input = await open(page)
  await input.fill("Preview title must not win after promotion")
  const created = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === "/session",
  )
  await input.press("Enter")
  await created
  const promotedTab = page
    .locator("[data-titlebar-tab-slot]")
    .filter({ has: page.locator('[data-titlebar-tab-link][href$="/session/ses_promoted_draft"]') })
  await expect(promotedTab.locator("[data-titlebar-tab-title]")).toHaveText("API session title")
})

test("retains the preview title when session creation fails", async ({ page }) => {
  const input = await open(page)
  await page.route(/\/session(?:\?.*)?$/, async (route) => {
    if (route.request().method() === "POST" && new URL(route.request().url()).pathname === "/session")
      return route.fulfill({ status: 500, json: { error: "Session creation failed" } })
    return route.fallback()
  })
  await input.fill("Retained after failed creation")
  const creating = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === "/session",
  )
  await input.press("Enter")
  await creating
  await expect(page.getByText("Failed to create session", { exact: true })).toBeVisible()
  await expect(page.locator('[data-action="prompt-submit"]')).toHaveAccessibleName("Send")
  await expect(draftTab(page).locator("[data-titlebar-tab-title]")).toHaveText("Retained after failed creation")
  await expect(input).toHaveText("Retained after failed creation")
})

for (const tabPosition of ["top", "left"] as const) {
  test(`keeps title clipping and tab sizing coherent with ${tabPosition} tabs`, async ({ page }) => {
    const input = await open(page, { tabPosition, width: 1000 })
    const value = "A".repeat(300)
    await input.fill(value)
    const title = draftTab(page).locator("[data-titlebar-tab-title]")
    await expect(title).toHaveText("A".repeat(250))
    if (tabPosition === "top") {
      await expect(draftTab(page).locator("[data-titlebar-tab]")).toHaveAttribute("data-title-overflow", "true")
      await expect
        .poll(() => draftTab(page).evaluate((element) => element.getBoundingClientRect().width))
        .toBeGreaterThan(27)
    } else {
      await expect(draftTab(page).locator("[data-titlebar-tab]")).not.toHaveAttribute("data-title-overflow", "true")
      await expect(draftTab(page).locator("[data-titlebar-tab]")).toBeVisible()
    }
  })
}

test("redistributes horizontal width to a long draft title before shrinking a short one", async ({ page }) => {
  const input = await open(page, { width: 1600 })
  await input.pressSequentially("A".repeat(250))
  const longDraft = await draftTab(page).getAttribute("data-tab-key")
  if (!longDraft) throw new Error("Long draft tab has no key")
  const longID = longDraft.slice("draft:".length)

  const nextRoute = page.waitForURL(
    (url) => url.pathname === "/new-session" && url.searchParams.get("draftId") !== longID,
  )
  await page.getByRole("banner").getByRole("button", { name: "New session", exact: true }).click()
  await nextRoute
  const shortID = new URL(page.url()).searchParams.get("draftId")
  if (!shortID) throw new Error("Short draft route has no draft ID")
  await input.pressSequentially("Short title")
  const longTab = draftTab(page, longID)
  const shortTab = draftTab(page, shortID)
  const longBefore = await longTab.evaluate((element) => element.getBoundingClientRect().width)
  const shortBefore = await shortTab.evaluate((element) => element.getBoundingClientRect().width)

  await page.setViewportSize({ width: 900, height: 900 })
  await expect
    .poll(() => longTab.evaluate((element) => element.getBoundingClientRect().width))
    .toBeLessThan(longBefore - 5)
  await expect
    .poll(() => shortTab.evaluate((element) => element.getBoundingClientRect().width))
    .toBeCloseTo(shortBefore, 0)
})
