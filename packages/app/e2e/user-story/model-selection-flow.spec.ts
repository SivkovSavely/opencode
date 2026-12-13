import { expect, type Page, test } from "@playwright/test"
import { project, provider, sessionHref } from "../utils/app"
import { holdModelEvents, modelCatalog } from "../utils/model-catalog"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"
import { openSession } from "../utils/workspace"

const directory = "C:/OpenCode/NewProject"

async function catalog(page: Page, manage = false) {
  const control = page.locator('[data-action="composer-model"]')
  await expect(control).toContainText("Atlas Chat")
  await control.click()
  const search = page.getByPlaceholder("Search models", { exact: true })
  await expect(search).toBeFocused()

  if (manage) await page.getByRole("button", { name: "Manage models", exact: true }).click()

  const dialog = manage ? page.locator('[data-slot="manage-models-scroll"]') : page.getByRole("dialog")
  const groups = dialog.locator("button[aria-expanded]").filter({ hasText: /^(Atlas|Birch|Cedar|Free)$/ })
  await expect(groups.filter({ hasText: "Cedar" })).toBeEnabled()

  return {
    groups,
    control,
    search,
    group: (name: string) => groups.filter({ hasText: name }),
    handle: (name: string) => dialog.getByRole("button", { name: new RegExp(`reorder.*${name}`, "i") }),
  }
}

test("F046 merges delayed tab edits without coupling Manage and picker collapse across two reloads", async ({ page, context }) => {
  const peer = await context.newPage()
  await openSession(page, { name: "Catalog", provider: modelCatalog() })
  await openSession(peer, { name: "Catalog", provider: modelCatalog() })
  const manage = await catalog(page, true)
  const picker = await catalog(peer)
  const delayed = await holdModelEvents(peer)
  await manage.group("Birch").click()
  await expect(manage.group("Birch")).toHaveAttribute("aria-expanded", "false")
  await expect.poll(delayed.count).toBeGreaterThan(0)
  const reverse = await holdModelEvents(page)
  await picker.group("Cedar").click()
  await expect(picker.group("Cedar")).toHaveAttribute("aria-expanded", "false")
  await expect.poll(reverse.count).toBeGreaterThan(0)
  await delayed.release()
  await reverse.release()

  await manage.handle("Cedar").press("ArrowUp")
  await expect(picker.groups).toHaveText(["Atlas", "Cedar", "Birch"])

  for (const tab of [peer, page]) {
    await tab.reload()
    const view = await catalog(tab, tab === page)
    await expect(view.groups).toHaveText(["Atlas", "Cedar", "Birch"])
    await expect(view.group("Birch")).toHaveAttribute("aria-expanded", String(tab === peer))
    await expect(view.group("Cedar")).toHaveAttribute("aria-expanded", String(tab === page))
  }
})

test("F046 picker reorders a custom provider and keeps its handle focused", async ({ page, context }) => {
  const peer = await context.newPage()
  const names = ["Atlas", "Birch", "Cedar", "Free"]
  await openSession(page, { name: "Catalog", provider: modelCatalog(names) })
  await openSession(peer, { name: "Catalog", provider: modelCatalog(names) })
  const picker = await catalog(page)
  const manage = await catalog(peer, true)
  await expect(picker.groups).toHaveText(names)
  await manage.handle("Cedar").press("ArrowUp")
  await expect(manage.groups).toHaveText(["Atlas", "Cedar", "Birch", "Free"])
  await expect(picker.groups).toHaveText(["Atlas", "Cedar", "Birch", "Free"])
  await picker.handle("Free").press("ArrowUp")
  await expect(picker.groups).toHaveText(["Atlas", "Cedar", "Free", "Birch"])
  await expect(picker.handle("Free")).toBeFocused()
  await expect(manage.groups).toHaveText(["Atlas", "Cedar", "Free", "Birch"])
})

test("F046 Manage moves only present providers and retains the missing slot on reconnect", async ({ page, context }) => {
  await openSession(page, { name: "Catalog", provider: modelCatalog() })
  const full = await catalog(page, true)
  await expect(full.groups).toHaveText(["Atlas", "Birch", "Cedar"])
  await full.handle("Birch").press("ArrowDown")
  await expect(full.groups).toHaveText(["Atlas", "Cedar", "Birch"])
  await expect(full.handle("Birch")).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(full.groups).toHaveText(["Atlas", "Cedar", "Birch"])
  await page.keyboard.press("ArrowUp")
  await expect(full.groups).toHaveText(["Atlas", "Birch", "Cedar"])

  const peer = await context.newPage()
  await openSession(peer, { name: "Catalog", provider: modelCatalog(["Atlas", "Cedar"]) })
  const partial = await catalog(peer, true)
  await expect(partial.groups).toHaveText(["Atlas", "Cedar"])
  await partial.handle("Cedar").press("ArrowUp")
  await expect(partial.groups).toHaveText(["Cedar", "Atlas"])
  await expect(full.groups).toHaveText(["Cedar", "Birch", "Atlas"])
  await page.reload()
  await expect((await catalog(page)).groups).toHaveText(["Cedar", "Birch", "Atlas"])
})

test("F046 picker restores collapse after search and submits the rendered provider's exact model", async ({ page }) => {
  const prompts: unknown[] = []

  const { editor } = await openSession(page, {
    name: "Catalog",
    provider: modelCatalog(),
    onPrompt: ({ body }) => prompts.push(body),
  })

  await editor.fill("keep this draft")
  const picker = await catalog(page)
  const names = page.locator('[data-slot="model-dialog-name"]')
  await picker.group("Birch").click()
  await expect(names).toHaveText(["Atlas Chat", "Cedar Chat"])
  await picker.search.fill("  bIrCh  ")
  await expect(names).toHaveText(["Birch Chat"])
  await picker.search.clear()
  await expect(names).toHaveText(["Atlas Chat", "Cedar Chat"])
  await expect(picker.group("Birch")).toHaveAttribute("aria-expanded", "false")
  await picker.search.press("ArrowUp")
  await picker.search.press("Enter")
  await expect(picker.control).toContainText("Cedar Chat")
  await expect(editor).toHaveText("keep this draft")
  expect(prompts).toEqual([])
  await editor.press("Enter")
  await expect.poll(() => prompts).toMatchObject([
    {
      text: "keep this draft",
      selection: { model: { providerID: "cedar", id: "shared" } },
      metadata: { model: { providerID: "cedar", modelID: "shared" } },
    },
  ])
})

test("creates a session in a new project and selects its model", async ({ page }) => {
  // An empty draft must remain usable when the file viewer is unavailable.
  await page.route(/(?:\/_assets\/file-(?!icon-)[^/]+\.js|\/session-ui\/src\/components\/file\.tsx)(?:\?|$)/, (route) =>
    route.abort(),
  )
  const created = project({ id: "proj_model_selection_flow", directory, name: "NewProject" })
  // The server knows no project until the user adds this one.
  const projects: unknown[] = []
  await mockOpenCodeServer(page, {
    directory,
    project: created,
    projects: () => projects,
    // The picker answers with the platform's separators; the server resolves them to its own.
    onLocationGet: (requested) => {
      if (requested.replaceAll("\\", "/") === directory && !projects.includes(created)) projects.push(created)
    },
    provider: () => ({
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: {
            "free-model": {
              id: "free-model",
              name: "Free Model",
              cost: { input: 0, output: 0 },
              limit: { context: 200_000 },
            },
          },
        },
        {
          id: "opencode-go",
          name: "OpenCode Go",
          models: {
            "go-model-1": {
              id: "go-model-1",
              name: "Go Model 1",
              cost: { input: 1, output: 1 },
              limit: { context: 200_000 },
            },
          },
        },
      ],
      connected: ["opencode", "opencode-go"],
      default: { providerID: "opencode", modelID: "free-model" },
    }),
    sessions: [],
    pageMessages: () => ({ items: [] }),
    // Listings are requested by absolute path and returned relative to the stable Location.
    fileList: (path) => (path === "C:/OpenCode" ? [{ path: "./", type: "directory", ignored: false }] : []),
  })
  await page.addInitScript(() => {
    localStorage.setItem(
      "opencode.global.dat:model",
      JSON.stringify({
        user: [
          { providerID: "opencode", modelID: "free-model", visibility: "show" },
          { providerID: "opencode-go", modelID: "go-model-1", visibility: "show" },
        ],
        recent: [{ providerID: "opencode-go", modelID: "go-model-1" }],
        variant: {},
      }),
    )
  })

  await page.goto("/")
  const addProject = page.locator('[data-action="home-add-project-row"]')
  await expectAppVisible(addProject)
  await addProject.click()
  const picker = page.getByRole("dialog", { name: "Open project", exact: true })
  await expect(picker.getByRole("combobox")).toHaveValue("")

  const listing = page.waitForRequest((request) => {
    const url = new URL(request.url())

    return url.pathname === "/api/fs/list" && url.searchParams.get("path") === "C:/OpenCode"
  })

  await picker
    .getByRole("navigation", { name: "Folder path", exact: true })
    .getByRole("button", { name: "OpenCode", exact: true })
    .click()
  expect(new URL((await listing).url()).searchParams.get("location[directory]")).toBe(directory)
  const directoryItem = picker.getByRole("treeitem", { name: "NewProject", exact: true })
  await expect(directoryItem).toBeVisible()
  await directoryItem.click()
  await expect(directoryItem).toHaveAttribute("aria-selected", "true")
  const selectFolder = picker.getByRole("button", { name: "Select folder", exact: true })
  await expect(selectFolder).toBeEnabled()
  await selectFolder.click()
  await expect(picker).toBeHidden()

  await page.locator('[data-action="home-new-session"]').click()
  await expectAppVisible(page.locator('[data-component="composer"]'))

  const modelControl = page.locator('[data-action="composer-model"]')
  await expect(modelControl).toContainText("Go Model 1")
  await modelControl.click()
  const modelSearch = page.getByPlaceholder("Search models", { exact: true })
  await expect(modelSearch).toBeFocused()
  await modelSearch.press("ArrowDown")
  await modelSearch.press("Enter")
  await expect(modelControl).toContainText("Free Model")

  await modelControl.click()
  await expect(modelSearch).toBeFocused()
  await modelSearch.press("ArrowUp")
  await modelSearch.press("Enter")

  await expect(modelControl).toContainText("Go Model 1")
})

test("restores each existing session's model and variant when switching tabs", async ({ page }) => {
  const sessions = ["A", "B"].map((name) => ({
    id: `ses_model_${name}`,
    title: `Model ${name}`,
    model: { id: `model-${name}`, providerID: "opencode", variant: "balanced" },
  }))

  await openSession(page, {
    name: "ModelSelection",
    sessions,
    provider: provider(
      ...sessions.map((session) => ({
        id: session.model.id,
        name: session.title,
        variants: { balanced: {}, high: {} },
      })),
    ),
  })

  const hrefA = sessionHref(sessions[0]!.id)
  const hrefB = sessionHref(sessions[1]!.id)
  const composer = page.locator('[data-component="composer"]')
  const modelControl = composer.locator('[data-action="composer-model"]')
  const variant = composer.getByRole("button", { name: "Choose model variant", exact: true })
  await expect(modelControl).toHaveText("Model AFree")
  await expect(variant).toHaveText("balanced")
  await variant.click()
  await page.getByRole("menuitemradio", { name: "high", exact: true }).click()
  await expect(variant).toHaveText("high")

  await page.locator(`[data-titlebar-tab-link][href="${hrefB}"]`).click()
  await expect(page).toHaveURL(hrefB)
  await expect(modelControl).toHaveText("Model BFree")
  await expect(variant).toHaveText("balanced")
  await variant.click()
  await page.getByRole("menuitemradio", { name: "high", exact: true }).click()
  await expect(variant).toHaveText("high")

  // A new draft starts from the current session's non-default model and chosen variant.
  await page.getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(modelControl).toHaveText("Model BFree")
  await expect(variant).toHaveText("high")

  await page.locator(`[data-titlebar-tab-link][href="${hrefA}"]`).click()
  await expect(page).toHaveURL(hrefA)
  await expect(modelControl).toHaveText("Model AFree")
  await expect(variant).toHaveText("high")
})

test("keeps a variant picked in another directory's session with that session across a reload", async ({ page }) => {
  // The session view stays mounted while its tabs switch between sessions in different directories.
  const sessions = [
    { name: "Home", directory: "C:/OpenCode/ModelHome" },
    { name: "Away", directory: "C:/OpenCode/ModelAway" },
  ].map((item) => ({
    id: `ses_model_${item.name.toLowerCase()}`,
    title: `${item.name} session`,
    directory: item.directory,
    model: { id: `model-${item.name.toLowerCase()}`, providerID: "opencode", variant: "balanced" },
  }))

  await openSession(page, {
    name: "ModelHome",
    sessions,
    provider: provider(
      ...sessions.map((session) => ({
        id: session.model.id,
        name: session.title,
        variants: { balanced: {}, high: {} },
      })),
    ),
  })

  const [home, away] = sessions.map((session) => sessionHref(session.id))
  const composer = page.locator('[data-component="composer"]')
  const modelControl = composer.locator('[data-action="composer-model"]')
  const variant = composer.getByRole("button", { name: "Choose model variant", exact: true })
  await expect(modelControl).toHaveText("Home sessionFree")
  await page.locator(`[data-titlebar-tab-link][href="${away}"]`).click()
  await expect(page).toHaveURL(away!)
  await expect(modelControl).toHaveText("Away sessionFree")
  await expect(variant).toHaveText("balanced")
  await variant.click()
  await page.getByRole("menuitemradio", { name: "high", exact: true }).click()
  await expect(variant).toHaveText("high")

  await page.reload()
  await expect(modelControl).toHaveText("Away sessionFree")
  await expect(variant).toHaveText("high")

  await page.locator(`[data-titlebar-tab-link][href="${home}"]`).click()
  await expect(page).toHaveURL(home!)
  await expect(modelControl).toHaveText("Home sessionFree")
  await expect(variant).toHaveText("balanced")
})
