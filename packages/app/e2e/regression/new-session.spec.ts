import { expect, test, type Locator, type Page } from "@playwright/test"
import type { OpenCodeEvent, WorktreeDirectory } from "@opencode/client/promise"
import {
  draftHref,
  expectPath,
  holdRoute,
  NO_PROVIDER,
  project,
  provider,
  seed,
  sessionHref,
  SERVER,
  T0,
} from "../utils/app"
import { mockOpenCodeServer } from "../utils/mock-server"
import { queueFixture } from "../utils/queue"
import {
  newSessionLocation,
  newSessionWorktree,
  openDraft,
  mockRemoteServer,
  mockWorkspace,
  openSession,
  openWorktreeDraft,
  type WorkspaceInput,
} from "../utils/workspace"

const directory = "C:/OpenCode/WorkspacePending"

const workspace = "C:/OpenCode/pending-workspace"

const projectID = "proj_workspace_pending"

const draftID = "draft_workspace_pending"

const otherID = "ses_workspace_pending_other"

const text = "Create the workspace, then explain the pending session."

const followUp = "Then explain the setup scripts.\nInclude the install command."

const headers = { "access-control-allow-origin": "*" }

const editor = (page: Page) => page.locator('[data-component="composer-editor"]')

const submit = (page: Page) => page.locator('[data-action="composer-submit"]')

const tabLink = (page: Page, sessionID: string) =>
  page.locator(`[data-titlebar-tab-link][href="${sessionHref(sessionID)}"]`)

// A draft on the local project (C:/OpenCode/WorkspacePending) beside one other session tab.
const pendingDraft = {
  name: "WorkspacePending",
  draftID,
  project: { id: projectID, name: "workspace-pending" },
  provider: provider({ id: "pending-model", name: "Pending Model" }),
  sessions: [{ id: otherID, title: "Other session" }],
  createdSessionTitle: "Created workspace session",
} satisfies WorkspaceInput & { draftID: string }

const failFirstCreate: NonNullable<WorkspaceInput["onSessionCreate"]> = (_body, attempt) =>
  attempt === 1 ? { status: 500, body: { message: "Session creation failed in the fixture" } } : undefined

test.use({
  serviceWorkers: "block",
  viewport: { width: 1280, height: 900 },
  permissions: ["clipboard-read", "clipboard-write"],
})

test("the new session screen does not show session details", async ({ page }) => {
  await openDraft(page, { name: "Summary" })
  await expect(page.getByRole("button", { name: "Session details", exact: true })).toHaveCount(0)
})

for (const reversed of [false, true]) {
  test(`F017 exact added directory wins over shared sandbox metadata (${reversed ? "worktree first" : "parent first"})`, async ({
    page,
  }) => {
    const root = "C:/OpenCode/ExactDirectory"
    const worktree = `${root}/worktree`
    const draft = "draft_exact_directory"
    const locations: unknown[] = []
    const metadata = project({
      id: "proj_exact_directory",
      directory: root,
      name: "ExactDirectory",
      sandboxes: [worktree],
    })
    const view = await openDraft(page, {
      name: "ExactDirectory",
      directory: worktree,
      draftID: draft,
      project: metadata,
      projects: () => [metadata],
      worktrees: () => [{ directory: root }, { directory: worktree, strategy: "git" }],
      seed: {
        legacyProjects: { local: (reversed ? [worktree, root] : [root, worktree]).map((worktree) => ({ worktree })) },
        settings: { workspaces: { defaultDestination: "local" } },
        storage: {
          "opencode.window.browser.dat:tabs": [
            { type: "draft", draftID: draft, server: SERVER, directory: worktree, worktree },
          ],
        },
      },
      onSessionCreate: (body) => {
        locations.push(body.location)
      },
    })
    const path = page.locator('[data-slot="new-session-location-path"]')
    await expect(path).toHaveText(worktree)
    await newSessionWorktree(page).click()
    await expect(page.getByRole("option", { name: `ExactDirectory ${root}`, exact: true })).toBeVisible()
    await page.getByRole("combobox", { name: "Search worktrees", exact: true }).press("Escape")
    await newSessionLocation(page).click()
    const dialog = page.getByRole("dialog")
    await dialog
      .getByRole("option")
      .filter({ has: page.getByText(root, { exact: true }) })
      .click()
    await expect(dialog).toHaveCount(0)
    await expect(path).toHaveText(root)
    await expect(view.editor).toBeEditable()
    await view.editor.fill("Use the explicitly selected parent directory")
    await submit(page).click()
    await expect.poll(() => locations).toEqual([{ directory: root }])
  })
}

test("the location shortcuts choose worktrees from every state and keep cycling", async ({ page }) => {
  const existing = "C:/OpenCode/LocationShortcut/.worktrees/quiet-river"

  const view = await openDraft(page, {
    name: "LocationShortcut",
    worktrees: () => [{ directory: "C:/OpenCode/LocationShortcut" }, { directory: existing, strategy: "git" }],
  })

  const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))

  const path = page.locator('[data-slot="new-session-location-path"]')

  const search = page.getByRole("combobox", { name: "Search worktrees", exact: true })

  await expect(path).toHaveText(view.directory)
  await view.editor.press(`${modifier}+Alt+KeyO`)
  await expect(search).toBeFocused()
  await page.getByRole("option", { name: /^quiet-river / }).click()
  await expect(view.editor).toBeFocused()
  await expect(path).toHaveText(existing)
  await expect(page.locator('[data-slot="new-session-location-icon"]')).toHaveCount(0)
  await view.editor.press(`${modifier}+Alt+KeyO`)
  await expect(search).toBeFocused()
  await page.getByRole("option", { name: /LocationShortcut C:\/OpenCode\/LocationShortcut$/ }).click()
  await view.editor.press(`${modifier}+Alt+KeyL`)
  await expect(newSessionWorktree(page)).toContainText("New worktree")
  await view.editor.press(`${modifier}+Alt+KeyO`)
  await expect(search).toBeFocused()
  await page.getByRole("option", { name: /^quiet-river / }).click()
  await expect(path).toHaveText(existing)
  await expect(view.editor).toBeFocused()
})

for (const binding of ["custom", "none"]) {
  test(`the picker tooltips reflect ${binding} shortcuts`, async ({ page }) => {
    const view = await openDraft(page, {
      name: "PickerShortcuts",
      seed: {
        settings: {
          keybinds: {
            "project.select": binding === "custom" ? "mod+alt+p" : "none",
            "session.location.select": binding === "custom" ? "mod+alt+x" : "none",
            "session.location.cycle": binding === "custom" ? "mod+alt+k" : "none",
          },
        },
      },
    })

    const tooltip = page.getByRole("tooltip").and(page.locator("[data-expanded]"))

    const keys = tooltip.locator('[data-component="keybind-v2"]')

    await newSessionLocation(page).hover()
    await expect(tooltip).toContainText("Choose project")

    await expect(keys).toHaveText(binding === "custom" ? [/P$/] : [])
    await newSessionWorktree(page).hover()
    await expect(tooltip).toContainText("Isolate sessions with worktrees")

    await expect(keys).toHaveText(binding === "custom" ? [/X$/] : [])

    const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))

    if (binding === "none") {
      await view.editor.press(`${modifier}+Alt+o`)
      await expect(page.getByRole("dialog")).toHaveCount(0)
      await expect(newSessionWorktree(page)).toHaveText("Local")

      return
    }

    await view.editor.press(`${modifier}+Alt+k`)
    await expect(newSessionWorktree(page)).toContainText("New worktree")
    await view.editor.press(`${modifier}+Alt+x`)
    const search = page.getByRole("combobox", { name: "Search worktrees", exact: true })

    await expect(search).toBeFocused()
    await search.press("Escape")
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(newSessionWorktree(page)).toContainText("New worktree")
    await expect(view.editor).toBeFocused()
    await view.editor.press(`${modifier}+Alt+p`)
    await expect(page.getByRole("combobox", { name: "Search projects", exact: true })).toBeFocused()
  })
}

test("the worktree picker shortcut is disabled for non-Git projects", async ({ page }) => {
  const view = await openDraft(page, { name: "NoWorktrees", project: { vcs: undefined } })

  const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))

  await expect(newSessionWorktree(page)).toHaveCount(0)
  await view.editor.press(`${modifier}+Alt+o`)
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await view.editor.fill("Keep working locally")
  await expect(view.editor).toHaveText("Keep working locally")
})

test("picker scrollbars overlay full-width rows and support dragging", async ({ page }) => {
  const root = "C:/OpenCode/OverlayMenus"

  await openDraft(page, {
    name: "OverlayMenus",
    worktrees: () => [
      { directory: root },
      ...Array.from({ length: 24 }, (_, index) => ({
        directory: `${root}/worktree-${index}`,
        strategy: "git" as const,
      })),
    ],
  })
  await newSessionWorktree(page).click()
  await expect(page.getByRole("combobox", { name: "Search worktrees", exact: true })).toBeFocused()

  const menu = page.locator('[data-component="menu-scroll"]')

  const viewport = menu.locator('[data-slot="menu-scroll-viewport"]')

  const thumb = menu.locator('[data-slot="menu-scroll-thumb"]')

  await menu.hover()
  await expect(thumb).toHaveCSS("opacity", "1")
  await expect.poll(() => viewport.evaluate((el) => el.getBoundingClientRect().width - el.clientWidth)).toBe(0)

  const track = (await menu.boundingBox())!

  const handle = (await thumb.boundingBox())!

  await thumb.hover()
  await page.mouse.down()
  await page.mouse.move(handle.x + handle.width / 2, track.y + track.height - 4)
  await page.mouse.up()
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop > 0)).toBe(true)
  await expect(page.getByRole("option", { name: /^worktree-23 / })).toBeInViewport()
})

for (const row of [
  {
    name: "POSIX",
    directory: "/Users/alice/.local/share/opencode/worktree/123456/my-project",
    pattern: /^\/Users\/.*…\/123456\/my-project$/,
  },
  {
    name: "Windows",
    directory: "C:\\Users\\alice\\Documents\\opencode\\worktree\\123456\\my-project",
    pattern: /^C:\\.*…\\123456\\my-project$/,
  },
]) {
  test(`the location path keeps its start and final two segments on ${row.name}`, async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 700 })
    await openDraft(page, { name: "A project with a long name", directory: row.directory })
    const path = page.locator('[data-slot="new-session-location-path"]')
    await expect(path).toHaveText(row.pattern)
    await expect.poll(() => path.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await path.hover()
    await expect(page.getByRole("tooltip")).toHaveText(row.directory)

    if (row.name !== "POSIX") return
    await expect(path).toHaveCSS("user-select", "text")
    await path.click()
    await path.evaluate((element) => {
      const range = document.createRange()

      range.selectNodeContents(element)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
    })
    const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))

    await page.keyboard.press(`${modifier}+c`)
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(row.directory)
  })
}

test("the combined location picker shows checkout branches and chooses the base for a new worktree", async ({
  page,
}) => {
  const listed = Promise.withResolvers<string[]>()
  const searches: { directory: string; search?: string; limit?: number }[] = []
  const existing = "C:/OpenCode/BranchContext/.worktrees/stellar-orchid"

  const view = await openWorktreeDraft(page, {
    name: "BranchContext",
    project: { name: "Custom project" },
    vcs: (directory) => ({
      current: directory === existing ? "model-picker-dialog" : "timeline-quotes",
      default: "main",
    }),
    worktrees: () => [{ directory: "C:/OpenCode/BranchContext" }, { directory: existing, strategy: "git" }],
    branches: (input) => {
      searches.push(input)

      return listed.promise
    },
  })

  const screen = page.locator('[data-component="new-session"]')
  const base = screen.getByRole("button", { name: "from timeline-quotes", exact: true })
  await expect(base).toBeVisible()
  await expect.poll(() => searches).toEqual([{ directory: view.directory, search: "", limit: 50 }])
  await base.click()
  const search = page.getByRole("combobox", { name: "Search branches", exact: true })
  await expect(search).toHaveCount(0)
  await expect(newSessionLocation(page)).toBeVisible()
  listed.resolve(["timeline-quotes", "release/base", "origin/dev"])
  await expect(search).toBeFocused()
  await expect(search).toHaveAttribute("aria-busy", "false")
  await expect(page.getByRole("option", { name: "release/base", exact: true })).toBeVisible()
  await search.fill("release")
  await expect(search).toHaveAttribute("aria-busy", "false")
  await expect(page.getByRole("option")).toHaveText(["release/base"])
  await page.getByRole("option", { name: "release/base", exact: true }).click()
  const selected = screen.getByRole("button", { name: "from release/base", exact: true })
  await expect(selected).toBeVisible()
  await expect(view.editor).toBeFocused()
  expect(searches).toEqual([
    { directory: view.directory, search: "", limit: 50 },
    { directory: view.directory, search: "release", limit: 50 },
  ])

  await selected.click()
  await expect(search).toBeFocused()
  await expect(search).toHaveValue("")
  await expect(page.getByRole("option")).toHaveCount(3)
  // Reopening revalidates the branch list.
  expect(searches).toHaveLength(3)
  await page.getByRole("option", { name: "release/base", exact: true }).click()
  await expect(view.editor).toBeFocused()

  await page.setViewportSize({ width: 390, height: 844 })
  await expect
    .poll(async () => {
      const location = await newSessionLocation(page).boundingBox()
      const branch = await selected.boundingBox()

      return !!location && !!branch && branch.y >= location.y + location.height
    })
    .toBe(true)

  const select = async (name: RegExp) => {
    await newSessionLocation(page).click()
    await page.getByRole("combobox", { name: "Search projects", exact: true }).press("ArrowRight")
    await page.getByRole("option", { name }).click()
    await expect(view.editor).toBeFocused()
  }

  await select(/^stellar-orchid /)
  await expect(screen.getByText("model-picker-dialog", { exact: true })).toBeVisible()
  await expect(screen.getByRole("button", { name: /from / })).toHaveCount(0)
  await newSessionLocation(page).click()
  await page.getByRole("combobox", { name: "Search projects", exact: true }).press("ArrowRight")
  await page.getByRole("combobox", { name: "Search worktrees", exact: true }).fill("Custom project")
  await expect(page.getByRole("option")).toHaveCount(1)
  await page.getByRole("option", { name: /Custom project C:\/OpenCode\/BranchContext/ }).click()
  await expect(view.editor).toBeFocused()
  await expect(screen.getByRole("button", { name: "Local", exact: true })).toBeVisible()
  // The local checkout's branch is context, not a control: the app cannot switch it.
  await expect(screen.getByText("timeline-quotes", { exact: true })).toBeVisible()
  await expect(screen.getByRole("button", { name: "timeline-quotes", exact: true })).toHaveCount(0)
  await expect(screen.getByRole("button", { name: /from / })).toHaveCount(0)
  await select(/^New worktree/)
  await expect(base).toBeVisible()
  await base.click()
  await expect(search).toBeFocused()
  await page.getByRole("option", { name: "origin/dev", exact: true }).click()
  await expect(screen.getByRole("button", { name: "from origin/dev", exact: true })).toBeVisible()
  await view.editor.fill("Use the selected base")
  await submit(page).click()
  await expect
    .poll(() => view.worktreeRequests.map((request) => request.body))
    .toEqual([expect.objectContaining({ from: view.directory, branch: "origin/dev" })])
  view.worktree.resolve({ status: 200, json: { directory: existing } })
  await expect
    .poll(() => view.prompts)
    .toEqual([expect.objectContaining({ body: expect.objectContaining({ text: "Use the selected base" }) })])
})

test("the worktree trigger opens the current project's worktree step", async ({ page }) => {
  const existing = "C:/OpenCode/BranchWorktrees/.worktrees/quiet-river"

  const view = await openDraft(page, {
    name: "BranchWorktrees",
    vcs: (directory) => ({ current: directory === existing ? "quiet-river-branch" : "dev", default: "main" }),
    worktrees: () => [{ directory: "C:/OpenCode/BranchWorktrees" }, { directory: existing, strategy: "git" }],
  })

  const screen = page.locator('[data-component="new-session"]')
  // The app cannot switch the checkout branch, so the local checkout names the mode instead of "dev".
  const local = newSessionWorktree(page)
  const dialog = page.getByRole("dialog")
  const search = dialog.getByRole("combobox", { name: "Search worktrees", exact: true })
  const options = dialog.getByRole("option")
  const back = dialog.getByRole("button", { name: "Back to projects", exact: true })

  await local.click()
  await expect(search).toBeFocused()
  await expect(back).toHaveText("Run session in")
  await expect(options.locator(".command-palette-title")).toHaveText(["BranchWorktrees", "New worktree", "quiet-river"])
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true")

  // Stepping back lands on the projects step with the drilled project active, as after drilling in with →.
  await search.press("Backspace")
  const projects = dialog.getByRole("combobox", { name: "Search projects", exact: true })
  await expect(projects).toBeFocused()
  await expect(back).toHaveCount(0)
  await expect(options.filter({ hasText: "BranchWorktrees" })).toHaveAttribute("aria-selected", "true")
  await projects.press("ArrowRight")
  await expect(search).toBeFocused()
  await search.press("Escape")
  await expect(projects).toBeFocused()
  await projects.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(view.editor).toBeFocused()

  // A directly opened worktree picker closes on Escape without showing projects first.
  await local.focus()
  await page.keyboard.press("Enter")
  await expect(search).toBeFocused()
  await search.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(view.editor).toBeFocused()

  // Drilling in from the project picker still makes Escape step back.
  await newSessionLocation(page).click()
  await expect(projects).toBeFocused()
  await projects.press("ArrowRight")
  await expect(search).toBeFocused()
  await search.press("Escape")
  await expect(projects).toBeFocused()
  await projects.press("Escape")
  await expect(dialog).toHaveCount(0)

  await local.click()
  await options.filter({ hasText: "quiet-river" }).click()
  await expect(dialog).toHaveCount(0)
  await expect(newSessionWorktree(page)).toContainText("quiet-river")
  await expect(screen.getByText("quiet-river-branch", { exact: true })).toBeVisible()
  await expect(view.editor).toBeFocused()
})

test("F015 an unsaved linked-context draft defaults to that checkout, not the primary", async ({ page }) => {
  const root = "C:/OpenCode/LinkedDefault"
  const linked = `${root}/.worktrees/current`
  const locations: unknown[] = []
  const view = await openDraft(page, {
    name: "LinkedDefault",
    directory: linked,
    project: project({ id: "proj_linked_default", directory: root, sandboxes: [linked] }),
    worktrees: () => [{ directory: root }, { directory: linked }],
    seed: { settings: { workspaces: { defaultDestination: "local" } } },
    onSessionCreate: (body) => {
      locations.push(body.location)
    },
  })
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(linked)
  await view.editor.fill("Use this linked checkout")
  await submit(page).click()
  await expect.poll(() => locations).toEqual([{ directory: linked }])
})

test("F015 reopening the production picker discovers external changes without an event or reload", async ({ page }) => {
  const root = "C:/OpenCode/ExternalDiscovery"
  const inventory: WorktreeDirectory[] = [{ directory: root }]
  const view = await openDraft(page, {
    name: "ExternalDiscovery",
    worktrees: () => inventory,
    seed: { settings: { workspaces: { defaultDestination: "local" } } },
  })
  await newSessionWorktree(page).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("option", { name: /^external / })).toHaveCount(0)
  await dialog.getByRole("combobox").press("Escape")
  await expect(dialog).toHaveCount(0)
  inventory.push({ directory: `${root}/.worktrees/external` })
  await newSessionWorktree(page).click()
  await dialog.getByRole("option", { name: /^external / }).click()
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(`${root}/.worktrees/external`)
  await expect(view.editor).toBeEditable()
})

test("F015 a pending metadata context keeps the selected checkout through submission", async ({ page }) => {
  const root = "C:/OpenCode/ContextInventory"
  const linked = `${root}/.worktrees/selected`
  const metadata = project({ id: "proj_context_inventory", directory: root })
  const locations: unknown[] = []
  const view = await openDraft(page, {
    name: "ContextInventory",
    project: metadata,
    worktrees: () => [{ directory: root }, { directory: linked }],
    onSessionCreate: (body) => {
      locations.push(body.location)
    },
  })
  await newSessionWorktree(page).click()
  await page.getByRole("option", { name: /^selected / }).click()
  const path = page.locator('[data-slot="new-session-location-path"]')
  await expect(path).toHaveText(linked)
  const inventory = await holdRoute(page, /\/api\/worktree\?/, { method: "GET" })
  try {
    await view.push([
      {
        id: "evt_context_inventory",
        created: T0 + 1,
        type: "project.updated",
        data: { ...metadata, sandboxes: [`${root}/.worktrees/new-context`] },
      },
    ])
    await inventory.arrived
    await expect(path).toHaveText(linked)
    await view.editor.fill("Keep the selected checkout while discovery is pending")
    await submit(page).click()
    await expect.poll(() => locations).toEqual([{ directory: linked }])
  } finally {
    inventory.release()
  }
})

test("a saved worktree remains the submission destination during the first inventory", async ({ page }) => {
  const root = "C:/OpenCode/InitialInventory"
  const linked = `${root}/.worktrees/saved`
  const draft = "draft_initial_inventory"
  const locations: unknown[] = []

  await mockWorkspace(page, {
    name: "InitialInventory",
    sessions: [],
    worktrees: () => [{ directory: root }, { directory: linked }],
    seed: {
      storage: {
        "opencode.window.browser.dat:tabs": [
          { type: "draft", draftID: draft, server: SERVER, directory: root, worktree: linked },
        ],
      },
    },
    onSessionCreate: (body) => {
      locations.push(body.location)
    },
  })

  const inventory = await holdRoute(page, /\/api\/worktree\?/, { method: "GET" })
  const returned = page.waitForResponse(/\/api\/worktree\?/)

  try {
    await page.goto(draftHref(draft))
    await inventory.arrived
    await expect(editor(page)).toBeEditable()
    await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(linked)
    await editor(page).fill("Use the saved worktree")
    await submit(page).click()
    await expect.poll(() => locations).toEqual([{ directory: linked }])
  } finally {
    inventory.release()
  }

  expect((await returned).ok()).toBe(true)
  await expect.poll(() => locations).toEqual([{ directory: linked }])
})

test("F015 a late drilled-project inventory cannot replace the current rendered picker", async ({ page }) => {
  const root = "C:/OpenCode/PickerContext"
  const other = "C:/OpenCode/PickerOther"
  const projects = [
    project({ id: "proj_picker_context", directory: root }),
    project({ id: "proj_picker_other", directory: other }),
  ]

  const locations: unknown[] = []

  const view = await openDraft(page, {
    name: "PickerContext",
    project: projects[0],
    projects: () => projects,
    worktrees: (projectID) =>
      projectID === "proj_picker_other"
        ? [{ directory: other }, { directory: `${other}/.worktrees/other-only` }]
        : [{ directory: root }],
    seed: { usedProjects: { local: projects.map((item) => item.id) } },
    onSessionCreate: (body) => {
      locations.push(body.location)
    },
  })
  const late = await holdRoute(page, /\/api\/worktree\?projectID=proj_picker_other/, { method: "GET" })
  const dialog = page.getByRole("dialog")
  try {
    await newSessionLocation(page).click()
    await dialog
      .getByRole("option")
      .filter({ hasText: other })
      .getByRole("button", { name: "Worktrees", exact: true })
      .click()
    await late.arrived
    await dialog.getByRole("button", { name: "Back to projects", exact: true }).click()
    await dialog
      .getByRole("option")
      .filter({ hasText: root })
      .getByRole("button", { name: "Worktrees", exact: true })
      .click()
    const main = dialog.getByRole("option").filter({ has: page.getByText(root, { exact: true }) })
    await expect(main).toBeVisible()
    const returned = page.waitForResponse(/\/api\/worktree\?projectID=proj_picker_other/)
    late.release()
    await returned
    await expect(dialog.getByRole("option", { name: /^other-only / })).toHaveCount(0)
    await main.click()
    await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(root)
    await view.editor.fill("Use the current project")
    await submit(page).click()
    await expect.poll(() => locations).toEqual([{ directory: root }])
  } finally {
    late.release()
  }
})

test("F015 acknowledged preparation reuses the Session only for the unchanged destination", async ({ page }) => {
  const root = "C:/OpenCode/PreparedDestination"
  const linked = `${root}/.worktrees/selected`
  const queue = queueFixture("ses_unused_seed")
  queue.controls.submitAnswer = { status: 503, body: { message: "Synthetic admission refusal" } }
  const creates: { id: unknown; location: unknown }[] = []
  const attempts: string[] = []
  const view = await openDraft(page, {
    name: "PreparedDestination",
    worktrees: () => [{ directory: root }, { directory: linked }],
    onSessionCreate: (body) => {
      creates.push({ id: body.id, location: body.location })
    },
    queue: (input) => {
      if (input.action === "submit") attempts.push(input.sessionID)
      return queue.handle(input)
    },
  })
  await view.editor.fill("/queue Retry this captured destination")
  await view.editor.press("Enter")
  await expect(page.getByText("Failed to send prompt", { exact: true })).toBeVisible()
  await expect.poll(() => attempts.length).toBe(1)
  await expect(view.editor).toHaveText("/queue Retry this captured destination")
  await view.editor.press("Enter")
  await expect.poll(() => attempts.length).toBe(2)
  expect(creates).toHaveLength(1)
  expect(attempts[1]).toBe(attempts[0])
  const branch = await holdRoute(page, /\/api\/vcs\?/, { method: "GET" })
  await newSessionWorktree(page).click()
  await page.getByRole("option", { name: /^selected / }).click()
  await branch.arrived
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  queue.controls.beforeSubmit = () => {
    arrived.resolve()
    return release.promise
  }
  delete queue.controls.submitAnswer
  try {
    await view.editor.press("Enter")
    await arrived.promise
    const loaded = page.waitForResponse(/\/api\/vcs\?/)
    branch.release()
    await loaded
    await expect(page.locator('[data-component="new-session"]').getByText("main", { exact: true })).toBeVisible()
    release.resolve()
  } finally {
    branch.release()
    release.resolve()
  }
  await expect.poll(() => queue.entries.length).toBe(1)
  expect(creates).toEqual([
    { id: attempts[0], location: { directory: root } },
    { id: attempts[2], location: { directory: linked } },
  ])
  expect(attempts[2]).not.toBe(attempts[0])
  await expectPath(page, sessionHref(attempts[2]!))
})

for (const cancel of [false, true])
  test(
    cancel
      ? "F015 Stop cancels only the current preparation after a foreign late acknowledgement"
      : "F015 a late ordinary Session acknowledgement cannot be reused by another destination",
    async ({ page }) => {
      const root = "C:/OpenCode/LateAcknowledgement"
      const linked = `${root}/.worktrees/second`
      const creates: { id: unknown; location: unknown }[] = []
      const prompts: { sessionID: string; text: unknown }[] = []
      const interrupts: string[] = []
      page.on("request", (request) => {
        const id = new URL(request.url()).pathname.match(/\/session\/([^/]+)\/interrupt$/)?.[1]
        if (request.method() === "POST" && id) interrupts.push(id)
      })
      const view = await openDraft(page, {
        name: "LateAcknowledgement",
        worktrees: () => [{ directory: root }, { directory: linked }],
        seed: { settings: { workspaces: { defaultDestination: "local" } } },
        onSessionCreate: (body) => {
          creates.push({ id: body.id, location: body.location })
        },
        onPrompt: (input) => {
          prompts.push({ sessionID: input.sessionID, text: input.body.text })
        },
      })
      const first = await holdRoute(page, /\/api\/fs\/list\?/, { method: "GET" })
      const creation = await holdRoute(page, /\/api\/session(?:\?|$)/, { method: "POST" })
      let second: Awaited<ReturnType<typeof holdRoute>> | undefined
      try {
        await view.editor.fill("Captured first destination")
        await view.editor.press("Enter")
        await first.arrived
        await newSessionWorktree(page).click()
        await page.getByRole("option", { name: /^second / }).click()
        first.release()
        await creation.arrived
        await expect(submit(page)).toHaveAccessibleName("Send")
        second = await holdRoute(page, /\/api\/fs\/list\?/, { method: "GET" })
        await view.editor.fill("Captured second destination")
        await view.editor.press("Enter")
        await second.arrived
        creation.release()
        await expect.poll(() => prompts.length).toBe(1)
        if (cancel) {
          await view.editor.fill("")
          await expect(submit(page)).toHaveAccessibleName("Stop")
          await submit(page).click()
          second.release()
          await expect(submit(page)).toHaveAccessibleName("Send")
          expect(interrupts).toEqual([])
          expect(creates).toHaveLength(1)
          expect(prompts).toEqual([{ sessionID: creates[0]!.id, text: "Captured first destination" }])
          return
        }
        second.release()
        await expect.poll(() => prompts.length).toBe(2)
        expect(creates.map((item) => item.location)).toEqual([{ directory: root }, { directory: linked }])
        expect(prompts).toEqual([
          { sessionID: creates[0]!.id, text: "Captured first destination" },
          { sessionID: creates[1]!.id, text: "Captured second destination" },
        ])
        expect(creates[1]!.id).not.toBe(creates[0]!.id)
        expect(interrupts).toEqual([])
      } finally {
        first.release()
        second?.release()
        creation.release()
      }
    },
  )

for (const [mode, variant] of [
  ["prompt", "high"],
  ["prompt", "default"],
  ["prompt", "unset"],
  ["command", "high"],
  ["shell", "high"],
  ["queue", "high"],
] as const) {
  test(`F015 promotion preserves a newer explicit selection (${mode}/${variant})`, async ({ page }) => {
    const prompts: unknown[] = []
    const creates: unknown[] = []
    const requests: { kind: string; body: unknown }[] = []
    const queue = queueFixture("ses_f015_selection")
    page.on("request", (request) => {
      const kind = new URL(request.url()).pathname.match(/\/session\/[^/]+\/(prompt|command|shell)$/)?.[1]
      if (request.method() === "POST" && kind) requests.push({ kind, body: request.postDataJSON() })
    })
    const view = await openDraft(page, {
      name: "NewerSelection",
      provider: provider({ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta", variants: { high: {} } }),
      agents: ["build", "plan"].map((id) => ({
        id,
        name: id,
        mode: "primary",
        hidden: false,
        request: { settings: {}, headers: {}, body: {} },
        permissions: [],
        ...(id === "plan" ? { model: { id: "beta", providerID: "opencode", variant: "high" } } : {}),
      })),
      commands: [{ name: "review", template: "Review" }],
      onCommand: () => undefined,
      queue: queue.handle,
      seed: { settings: { general: { showCustomAgents: true }, workspaces: { defaultDestination: "local" } } },
      onSessionCreate: (body) => {
        creates.push(body)
      },
      onPrompt: ({ body }) => {
        prompts.push(body)
      },
    })
    const model = page.locator('[data-action="composer-model"]')
    await model.click()
    await page
      .getByRole("dialog", { name: "Select model" })
      .getByRole("button", { name: "Alpha Free", exact: true })
      .click()
    const available = await holdRoute(page, /\/api\/fs\/list\?/, { method: "GET" })
    try {
      if (mode === "shell") await view.editor.press("!")
      await view.editor.fill(
        mode === "command"
          ? "/review First uses captured Alpha"
          : mode === "queue"
            ? "/queue First uses captured Alpha"
            : "First uses captured Alpha",
      )
      await view.editor.press("Enter")
      await available.arrived
      if (mode === "shell") {
        await view.editor.fill("")
        await view.editor.press("Backspace")
      }
      await page.getByRole("button", { name: "Choose agent", exact: true }).click()
      await page.getByRole("menuitemradio", { name: "plan", exact: true }).click()
      await model.click()
      await page
        .getByRole("dialog", { name: "Select model" })
        .getByRole("button", { name: "Beta Free", exact: true })
        .click()
      if (variant !== "unset") {
        await view.editor.hover()
        await page.getByRole("button", { name: "Choose model variant", exact: true }).click()
        await page.getByRole("menuitemradio", { name: variant, exact: true }).click()
      }
      available.release()
      if (mode === "queue") await expect.poll(() => queue.entries.length).toBe(1)
      else await expect.poll(() => requests.length).toBe(1)
      await expect(model).toHaveText("Beta")
      await expect(page.getByRole("button", { name: "Choose model variant", exact: true })).toHaveText(
        variant === "default" ? "default" : "high",
      )
      await expect(page.getByRole("button", { name: "Choose agent", exact: true })).toHaveText("plan")
      await editor(page).fill("Next uses the newer selection")
      await editor(page).press("Enter")
      await expect.poll(() => prompts.length).toBe(mode === "prompt" ? 2 : 1)
      expect(creates).toMatchObject([{ agent: "build", model: { id: "alpha", providerID: "opencode" } }])
      if (mode === "prompt")
        expect(prompts[0]).toMatchObject({
          metadata: { agent: "build", model: { modelID: "alpha", providerID: "opencode" } },
          text: "First uses captured Alpha",
        })
      if (mode === "command")
        expect(requests[0]).toMatchObject({
          kind: "command",
          body: { name: "review", text: "First uses captured Alpha" },
        })
      if (mode === "shell")
        expect(requests[0]).toMatchObject({ kind: "shell", body: { command: "First uses captured Alpha" } })
      if (mode === "queue")
        expect(queue.entries[0]).toMatchObject({
          payload: { agent: "build", model: { id: "alpha", providerID: "opencode", variant: "default" } },
        })
      expect(prompts.at(-1)).toMatchObject({
        metadata: {
          agent: "plan",
          model: { modelID: "beta", providerID: "opencode", ...(variant === "default" ? {} : { variant: "high" }) },
        },
        text: "Next uses the newer selection",
      })
      expect(prompts.at(-1)).toHaveProperty("metadata.model", {
        modelID: "beta",
        providerID: "opencode",
        ...(variant === "default" ? {} : { variant: "high" }),
      })
      if (mode === "prompt" && variant === "high") {
        await page.getByRole("button", { name: "Choose agent", exact: true }).click()
        await page.getByRole("menuitemradio", { name: "build", exact: true }).click()
        await expect(model).toHaveText("Alpha")
        await page.getByRole("button", { name: "Choose agent", exact: true }).click()
        await page.getByRole("menuitemradio", { name: "plan", exact: true }).click()
        await expect(model).toHaveText("Beta")
        await expect(page.getByRole("button", { name: "Choose model variant", exact: true })).toHaveText("high")
      }
    } finally {
      available.release()
    }
  })
}

test("F015 ordinary preparation transfers newer same-context text without resending it", async ({ page }) => {
  const prompts: unknown[] = []
  const view = await openDraft(page, {
    name: "OrdinaryNewerEdit",
    seed: { settings: { workspaces: { defaultDestination: "local" } } },
    onPrompt: (input) => {
      prompts.push(input.body.text)
    },
  })
  const available = await holdRoute(page, /\/api\/fs\/list\?/, { method: "GET" })
  try {
    await view.editor.fill("Send only this original text")
    await view.editor.press("Enter")
    await available.arrived
    await view.editor.fill("Keep this newer follow-up unsent")
    available.release()
    await expect.poll(() => prompts).toEqual(["Send only this original text"])
    await expect(editor(page)).toHaveText("Keep this newer follow-up unsent")
  } finally {
    available.release()
  }
})

for (const mode of ["prompt", "command", "shell"] as const) {
  test(`F015 stale ordinary ${mode} completion preserves the remounted draft`, async ({ page }) => {
    const remote = "http://f015-stale.test:4096"
    const remoteRoot = "/remote/f015-stale"
    const foreign: unknown[] = []
    await mockRemoteServer(page, {
      server: remote,
      name: "f015-stale",
      directory: remoteRoot,
      project: project({ id: "proj_f015_stale", directory: remoteRoot, name: "StaleRemote" }),
      provider: provider({ id: "test", name: "Test", capabilities: { input: ["text", "image"], output: ["text"] } }),
      onFileWrite: () => undefined,
      onSessionCreate: (body) => {
        foreign.push(body)
      },
      onPrompt: (body) => {
        foreign.push(body)
      },
    })
    const requests: { server: string; path: string; body: unknown }[] = []
    const creates: { id: unknown; location: unknown }[] = []
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        /\/api\/session\/[^/]+\/(prompt|command|shell)$/.test(new URL(request.url()).pathname)
      )
        requests.push({
          server: new URL(request.url()).origin,
          path: new URL(request.url()).pathname,
          body: request.postDataJSON(),
        })
    })
    const view = await openDraft(page, {
      name: "StaleOrdinary",
      seed: { settings: { workspaces: { defaultDestination: "local" } } },
      commands: [
        { name: "review", description: "Review synthetic files", template: "Review $ARGUMENTS", source: "command" },
      ],
      onCommand: () => {
        throw new Error("Synthetic captured command failure")
      },
      onSessionCreate: (body) => {
        creates.push({ id: body.id, location: body.location })
      },
    })
    const available = await holdRoute(page, /\/api\/fs\/list\?/, { method: "GET" })
    try {
      if (mode === "shell") await view.editor.press("!")
      await view.editor.fill(mode === "command" ? "/review captured" : "Captured on the original server")
      await view.editor.press("Enter")
      await available.arrived
      await newSessionLocation(page).click()
      await page
        .getByRole("dialog")
        .getByRole("option", { name: /^Other projects/ })
        .click()
      await page
        .getByRole("dialog")
        .getByRole("option")
        .filter({ hasText: remoteRoot })
        .getByRole("button", { name: "Worktrees", exact: true })
        .click()
      await page
        .getByRole("dialog")
        .getByRole("option")
        .filter({ has: page.getByText(remoteRoot, { exact: true }) })
        .click()
      await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(remoteRoot)
      await expect(editor(page)).toBeEditable()
      if (mode === "shell") {
        await editor(page).fill("")
        await editor(page).press("Backspace")
      }
      await expect(page.getByRole("button", { name: "Add images and files", exact: true })).toBeEnabled()
      await editor(page).fill("Keep newer text on the second server")
      await page.locator('input[type="file"]').setInputFiles({
        name: "newer-context.png",
        mimeType: "image/png",
        buffer: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4VQAAAAASUVORK5CYII=",
          "base64",
        ),
      })
      const attachment = page
        .locator('[data-component="composer-attachments"]')
        .getByRole("img", { name: "newer-context.png", exact: true })
      await expect(attachment).toBeVisible()
      const newer = await editor(page).innerText()
      available.release()
      await expect.poll(() => requests.length).toBe(1)
      if (mode === "command") await expect(page.getByText("Failed to send command", { exact: true })).toBeVisible()
      await expectPath(page, draftHref(view.draftID))
      await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(remoteRoot)
      await expect(editor(page)).toHaveJSProperty("innerText", newer)
      await expect(attachment).toBeVisible()
      await expect(page.getByRole("button", { name: "Test", exact: true })).toBeVisible()
      expect(foreign).toEqual([])
      expect(creates).toEqual([{ id: expect.any(String), location: { directory: view.directory } }])
      expect(requests[0]!.server).toBe(new URL(page.url()).origin)
      expect(requests[0]!.path).toContain(`/session/${String(creates[0]!.id)}/`)
      expect(requests[0]!.body).toMatchObject(
        mode === "command"
          ? { name: "review", text: "captured" }
          : mode === "shell"
            ? { command: "Captured on the original server" }
            : { text: "Captured on the original server" },
      )
      expect(requests[0]!.path).toMatch(new RegExp(`/${mode === "prompt" ? "prompt" : mode}$`))
    } finally {
      available.release()
    }
  })
}

test("the workspace selector recovers after inventory removal and submits to Local", async ({ page }) => {
  const root = "C:/OpenCode/InventoryRecovery"
  const removed = `${root}/.worktrees/removed`
  const added = `${root}/.worktrees/added`
  const inventory: WorktreeDirectory[] = [{ directory: root }, { directory: removed, strategy: "git" }]
  const locations: unknown[] = []
  const prompts: unknown[] = []

  const view = await openDraft(page, {
    name: "InventoryRecovery",
    project: { sandboxes: [removed], worktrees: [{ directory: root }, { directory: removed, strategy: "git" }] },
    worktrees: () => inventory,
    vcs: (directory) => ({
      current: directory === root ? "main" : `branch-${directory.split("/").at(-1)}`,
      default: "main",
    }),
    seed: { settings: { workspaces: { defaultDestination: "local" } } },
    onSessionCreate: (body) => {
      locations.push(body.location)
    },
    onPrompt: (input) => {
      prompts.push(input.body.text)
    },
  })

  const screen = page.locator('[data-component="new-session"]')
  const path = screen.locator('[data-slot="new-session-location-path"]')

  await newSessionWorktree(page).click()
  await page.getByRole("option", { name: /^removed / }).click()
  await expect(path).toHaveText(removed)
  await expect(screen.getByText("branch-removed", { exact: true })).toBeVisible()

  const cached = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/worktree" && response.request().method() === "GET",
  )

  await view.push([
    { id: "evt_inventory_cached", created: T0, type: "worktree.updated", data: { projectID: view.projectID } },
  ])
  expect((await cached).ok()).toBe(true)
  inventory.splice(1, 1, { directory: added, strategy: "git" })
  const refresh = await holdRoute(page, /\/api\/worktree\?/, { method: "GET" })

  try {
    await view.push([
      { id: "evt_inventory_recovery", created: T0 + 1, type: "worktree.updated", data: { projectID: view.projectID } },
    ])
    await refresh.arrived
    await expect(path).toHaveText(removed)
    await expect(view.editor).toBeEditable()
  } finally {
    refresh.release()
  }

  await expect(newSessionWorktree(page)).toHaveText("Local")
  await expect(path).toHaveText(root)
  await expect(screen.getByText("main", { exact: true })).toBeVisible()

  await page.keyboard.press("ControlOrMeta+Alt+l")
  await expect(newSessionWorktree(page)).toContainText("New worktree")
  await page.keyboard.press("ControlOrMeta+Alt+l")
  await expect(newSessionWorktree(page)).toHaveText("Local")
  await expect(path).toHaveText(root)

  await newSessionWorktree(page).click()
  await expect(page.getByRole("option", { name: /^removed / })).toHaveCount(0)
  await page.getByRole("option", { name: /^added / }).click()
  await expect(path).toHaveText(added)
  await expect(screen.getByText("branch-added", { exact: true })).toBeVisible()
  await newSessionWorktree(page).click()
  await page.getByRole("option", { name: /InventoryRecovery C:/ }).click()
  await expect(newSessionWorktree(page)).toHaveText("Local")
  await expect(view.editor).toBeEditable()
  await view.editor.fill("Use Local after inventory recovery")
  await submit(page).click()
  await expect.poll(() => locations).toEqual([{ directory: root }])
  await expect.poll(() => prompts).toEqual(["Use Local after inventory recovery"])
})

test("a created session retains its worktree when a later draft selects another", async ({ page }) => {
  const root = "C:/OpenCode/SessionDestination"
  const first = `${root}/.worktrees/first`
  const second = `${root}/.worktrees/second`
  const creates: { id: unknown; location: unknown }[] = []
  const prompts: { sessionID: string; text: unknown }[] = []

  const view = await openDraft(page, {
    name: "SessionDestination",
    worktrees: () => [{ directory: root }, { directory: first }, { directory: second }],
    onSessionCreate: (body) => {
      creates.push({ id: body.id, location: body.location })
    },
    onPrompt: (input) => {
      prompts.push({ sessionID: input.sessionID, text: input.body.text })
    },
  })

  await newSessionWorktree(page).click()
  await page.getByRole("option", { name: /^first / }).click()
  await view.editor.fill("Start in first")
  await submit(page).click()
  await expect.poll(() => prompts.length).toBe(1)
  const id = prompts[0]!.sessionID
  expect(creates).toEqual([{ id, location: { directory: first } }])
  await expectPath(page, sessionHref(id))
  await page.getByRole("button", { name: "New session", exact: true }).click()
  await expect(view.editor).toBeEditable()
  await newSessionWorktree(page).click()
  await page.getByRole("option", { name: /^second / }).click()
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(second)
  await tabLink(page, id).click()
  await expectPath(page, sessionHref(id))
  await expect(view.editor).toBeEditable()
  await view.editor.fill("Continue in first")
  await submit(page).click()
  await expect
    .poll(() => prompts)
    .toEqual([
      { sessionID: id, text: "Start in first" },
      { sessionID: id, text: "Continue in first" },
    ])
  expect(view.sessions.find((session) => session.id === id)).toMatchObject({ location: { directory: first } })
})

test("a late branch response cannot retarget the newly selected Local destination", async ({ page }) => {
  const root = "C:/OpenCode/LateBranch"
  const linked = `${root}/.worktrees/old`
  const locations: unknown[] = []

  const view = await openDraft(page, {
    name: "LateBranch",
    worktrees: () => [{ directory: root }, { directory: linked }],
    vcs: (directory) => ({ current: directory === linked ? "old-branch" : "local-branch", default: "main" }),
    onSessionCreate: (body) => {
      locations.push(body.location)
    },
  })

  const late = await holdRoute(page, /\/api\/vcs\?/, { method: "GET" })

  try {
    await newSessionWorktree(page).click()
    await page.getByRole("option", { name: /^old / }).click()
    await late.arrived
    await newSessionWorktree(page).click()
    await page.getByRole("option", { name: /LateBranch C:/ }).click()
    const returned = page.waitForResponse(/\/api\/vcs\?/)
    late.release()
    await returned
    await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(root)
    await expect(
      page.locator('[data-component="new-session"]').getByText("local-branch", { exact: true }),
    ).toBeVisible()
    await view.editor.fill("Use local after the old branch")
    await submit(page).click()
    await expect.poll(() => locations).toEqual([{ directory: root }])
  } finally {
    late.release()
  }
})

test("a detached Git checkout keeps the worktree selector usable", async ({ page }) => {
  const root = "C:/OpenCode/DetachedWorkspace"
  const existing = `${root}/.worktrees/existing`

  const view = await openDraft(page, {
    name: "DetachedWorkspace",
    vcs: { current: "", default: "main" },
    worktrees: () => [{ directory: root }, { directory: existing }],
  })

  await expect(newSessionWorktree(page)).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  await newSessionWorktree(page).click()
  await page.getByRole("option", { name: /^existing / }).click()
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(existing)
  await expect(view.editor).toBeEditable()
})

test("the workspace selector remembers destination kind across new drafts and reload", async ({ page }) => {
  const root = "C:/OpenCode/RememberedWorkspace"
  const existing = `${root}/.worktrees/remembered`

  const view = await openDraft(page, {
    name: "RememberedWorkspace",
    worktrees: () => [{ directory: root }, { directory: existing, strategy: "git" }],
    seed: { settings: { workspaces: { defaultDestination: "last-used" } } },
  })

  await newSessionWorktree(page).click()
  await page.getByRole("option", { name: /^remembered / }).click()
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(existing)
  await page.reload()
  await expect(view.editor).toBeEditable()
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(existing)

  const existingDraft = new URL(page.url()).searchParams.get("draftId")

  await view.editor.fill("Keep the existing-worktree draft")
  await page.getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL((url) => {
    const next = url.searchParams.get("draftId")

    return !!next && next !== existingDraft
  })
  await expect(view.editor).toBeEditable()
  await expect(view.editor).toBeEmpty()
  await expect(newSessionWorktree(page)).toContainText("New worktree")
  await newSessionWorktree(page).click()
  await page.getByRole("option", { name: /RememberedWorkspace C:/ }).click()
  await expect(newSessionWorktree(page)).toHaveText("Local")

  const workspaceDraft = new URL(page.url()).searchParams.get("draftId")

  await view.editor.fill("Keep the Local draft")
  await page.getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL((url) => {
    const next = url.searchParams.get("draftId")

    return !!next && next !== workspaceDraft
  })
  await expect(view.editor).toBeEditable()
  await expect(view.editor).toBeEmpty()
  await expect(newSessionWorktree(page)).toHaveText("Local")
})

test("the branch shortcut chooses a base branch and stays inactive on Local", async ({ page }) => {
  const view = await openWorktreeDraft(page, {
    name: "BranchShortcut",
    vcs: () => ({ current: "dev", default: "dev" }),
    branches: () => ["dev", "release/base"],
  })

  const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))

  const shortcut = `${modifier}+Alt+KeyB`

  const base = page.getByRole("button", { name: "from dev", exact: true })

  const search = page.getByRole("combobox", { name: "Search branches", exact: true })

  await base.hover()
  await expect(page.getByRole("tooltip")).toContainText("Choose base branch")
  await expect(page.getByRole("tooltip").locator('[data-component="keybind-v2"]')).toContainText("B")
  await expect(view.editor).toBeFocused()
  await view.editor.press(shortcut)
  await expect(search).toBeFocused()
  await search.fill("release/base")
  await expect(page.getByRole("option")).toHaveText(["release/base"])
  await search.press("Enter")
  await expect(page.getByRole("button", { name: "from release/base", exact: true })).toBeVisible()
  await expect(view.editor).toBeFocused()

  await view.editor.press(shortcut)
  await expect(search).toBeFocused()
  await search.press(shortcut)
  await expect(search).toHaveCount(0)
  await expect(view.editor).toBeFocused()

  await view.editor.press(`${modifier}+Alt+KeyL`)
  await expect(newSessionWorktree(page)).toHaveText("Local")
  await view.editor.press(shortcut)
  await expect(search).toHaveCount(0)
  await expect(view.editor).toBeFocused()
})

test("a pending branch picker can be dismissed before its results arrive", async ({ page }) => {
  const listed = Promise.withResolvers<string[]>()

  const view = await openWorktreeDraft(page, {
    name: "BranchDismiss",
    vcs: () => ({ current: "dev", default: "dev" }),
    branches: () => listed.promise,
  })

  const base = page.getByRole("button", { name: "from dev", exact: true })
  const search = page.getByRole("combobox", { name: "Search branches", exact: true })
  await base.click()
  await expect(base).toHaveAttribute("aria-expanded", "true")
  await expect(search).toHaveCount(0)
  await view.editor.click()
  await expect(base).toHaveAttribute("aria-expanded", "false")
  await base.click()
  await base.press("Escape")
  await expect(base).toHaveAttribute("aria-expanded", "false")
  await base.click()
  await base.click()
  await expect(base).toHaveAttribute("aria-expanded", "false")
  listed.resolve(["dev", "origin/dev"])
  await expect(base).toHaveAttribute("aria-busy", "false")
  await expect(search).toHaveCount(0)
  await base.click()
  await expect(search).toBeFocused()
  await expect(page.getByRole("option")).toHaveText(["dev", "origin/dev"])
})

test("reopening the branch picker shows branches created since it last opened", async ({ page }) => {
  let created = false

  await openWorktreeDraft(page, {
    name: "BranchRefresh",
    vcs: () => ({ current: "dev", default: "dev" }),
    branches: () => (created ? ["dev", "feature/new"] : ["dev"]),
  })

  const base = page.getByRole("button", { name: "from dev", exact: true })
  await base.click()
  await expect(page.getByRole("option")).toHaveText(["dev"])
  created = true
  await base.click()
  await expect(page.getByRole("combobox", { name: "Search branches", exact: true })).toHaveCount(0)
  await base.click()
  await expect(page.getByRole("option")).toHaveText(["dev", "feature/new"])
})

test("branch search keeps results on screen while a query is pending", async ({ page }) => {
  const held = Promise.withResolvers<string[]>()

  await openWorktreeDraft(page, {
    name: "BranchPending",
    vcs: () => ({ current: "dev", default: "dev" }),
    branches: (input) => (input.search ? held.promise : ["dev", "release/base", "release/next", "timeline-quotes"]),
  })

  await page.getByRole("button", { name: "from dev", exact: true }).click()
  const search = page.getByRole("combobox", { name: "Search branches", exact: true })
  const options = page.getByRole("option")
  await expect(options).toHaveCount(4)
  // Record any moment the list renders without rows, however brief.
  await page.getByRole("listbox").evaluate((list) => {
    const observer = new MutationObserver(() => {
      if (!list.querySelector('[role="option"]')) list.setAttribute("data-emptied", "")
    })

    observer.observe(list, { childList: true, subtree: true })
  })

  const next = page.getByRole("option", { name: "release/next", exact: true })
  await search.press("ArrowDown")
  await search.press("ArrowDown")
  await expect(next).toHaveAttribute("aria-selected", "true")
  await search.pressSequentially("release")
  await expect(search).toHaveAttribute("aria-busy", "true")
  await expect(options).toHaveText(["release/base", "release/next"])
  await expect(next).toHaveAttribute("aria-selected", "true")
  await search.press("ControlOrMeta+a")
  await search.press("Backspace")
  await expect(options).toHaveCount(4)
  await search.pressSequentially("quotes")
  await expect(options).toHaveText(["timeline-quotes"])
  await search.pressSequentially("-missing")
  await expect(options).toHaveText(["timeline-quotes"])
  await expect(page.getByRole("listbox")).not.toHaveAttribute("data-emptied")

  held.resolve([])
  await expect(page.getByText("No results found", { exact: true })).toBeVisible()
  await expect(search).toHaveAttribute("aria-busy", "false")
})

test("the empty branch search state is as tall as a single result", async ({ page }) => {
  await openWorktreeDraft(page, {
    name: "BranchEmptyHeight",
    vcs: () => ({ current: "dev", default: "dev" }),
    branches: () => ["dev"],
  })

  await page.getByRole("button", { name: "from dev", exact: true }).click()
  await expect(page.getByRole("option")).toHaveCount(1)
  const panel = page.getByRole("dialog")
  // Measured on open, before any search animates the panel.
  const single = await panel.evaluate((element) => element.getBoundingClientRect().height)

  await page.getByRole("combobox", { name: "Search branches", exact: true }).fill("missing")
  await expect(page.getByText("No results found", { exact: true })).toBeVisible()
  await expect.poll(() => panel.evaluate((element) => element.getBoundingClientRect().height)).toBe(single)
})

test("backspacing keeps confirmed branch results until the broader search answers", async ({ page }) => {
  const broader = Promise.withResolvers<string[]>()
  const closed = ["closed-search-beta", "closed-session-search", "reopen-closed-tab", "recently-closed-projects"]

  await openWorktreeDraft(page, {
    name: "BranchBackspace",
    vcs: () => ({ current: "dev", default: "dev" }),
    branches: (input) => {
      if (input.search === "clo") return broader.promise

      if (input.search) return closed

      return [...closed, "origin/cloudflare-run-images", "origin/cloudflare-run-functions"]
    },
  })

  await page.getByRole("button", { name: "from dev", exact: true }).click()
  const search = page.getByRole("combobox", { name: "Search branches", exact: true })
  const options = page.getByRole("option")
  await expect(options).toHaveCount(6)
  await search.fill("closed")
  await expect(search).toHaveAttribute("aria-busy", "false")
  await expect(options).toHaveText(closed)
  await search.press("Backspace")
  await search.press("Backspace")
  await search.press("Backspace")
  await expect(search).toHaveValue("clo")
  await expect(search).toHaveAttribute("aria-busy", "true")
  await expect(options).toHaveText(closed)
  broader.resolve([...closed, "clover-fix"])
  await expect(search).toHaveAttribute("aria-busy", "false")
  await expect(options).toHaveText([...closed, "clover-fix"])
})

test("the dark new session panel exposes no lighter background at its rounded corners", async ({ page }) => {
  await page.setViewportSize({ width: 935, height: 522 })
  await openDraft(page, { name: "PanelCorner", seed: { theme: { id: "oc-2", scheme: "dark" } } })
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  const box = await page.locator('[data-component="new-session"]').boundingBox()

  if (!box) throw new Error("New-session panel bounds are unavailable")
  const screenshot = await page.screenshot()

  // Sample the four corner pixels, which lie outside the rounded panel.
  const corners = await page.evaluate(
    async ({ source, points }) => {
      const image = new Image()
      image.src = source
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context = canvas.getContext("2d")!
      context.drawImage(image, 0, 0)

      return points.map((point) => Array.from(context.getImageData(point.x, point.y, 1, 1).data))
    },
    {
      source: `data:image/png;base64,${screenshot.toString("base64")}`,
      points: [
        { x: Math.floor(box.x), y: Math.floor(box.y) },
        { x: Math.ceil(box.x + box.width) - 1, y: Math.floor(box.y) },
        { x: Math.floor(box.x), y: Math.ceil(box.y + box.height) - 1 },
        { x: Math.ceil(box.x + box.width) - 1, y: Math.ceil(box.y + box.height) - 1 },
      ],
    },
  )

  expect(corners.filter(([red, green, blue, alpha]) => red > 8 || green > 8 || blue > 8 || alpha !== 255)).toEqual([])
})

test("a pending worktree session shows immediately, keeps its draft, and hands off to the created session", async ({
  page,
}) => {
  const mock = await openWorktreeDraft(page, { ...pendingDraft, createdSessionTitle: "" })
  const label = page.locator('[data-titlebar-tab-slot][data-active="true"] [data-titlebar-tab-title]')
  await expect(label).toHaveText("Session")
  const pending = await submitPending(page, mock)

  const spinner = page.locator(
    `[data-titlebar-tab-slot]:has(a[href="${sessionHref(pending.sessionID)}"]) [data-component="activity-ring"]`,
  )

  await expect(spinner).toBeVisible()
  await expect(label).toHaveText("Session")

  await draftFollowUp(page)
  await expect(submit(page)).toBeEnabled()
  await expect(submit(page)).toHaveAccessibleName("Stop")
  await editor(page).press("Enter")
  await editor(page).press("ControlOrMeta+Enter")
  await page.locator('[data-component="composer"]').dispatchEvent("submit")
  await expect(editor(page)).toHaveText(followUp)
  expect(mock.worktreeRequests.map((request) => request.body)).toEqual([expect.objectContaining({ from: directory })])

  await tabLink(page, otherID).click()
  await expectPath(page, sessionHref(otherID))
  await expect(pending.shimmer).toBeHidden()
  await expect(spinner).toBeVisible()
  await tabLink(page, pending.sessionID).click()
  await expect(page).toHaveURL(pending.url)
  await expect(pending.message).toHaveAttribute("data-timeline-part-id", `${pending.messageID}:text:0`)
  await expect(pending.shimmer).toHaveAttribute("data-active", "true")
  await expect(editor(page)).toHaveText(followUp)

  await tabLink(page, otherID).click()
  await expectPath(page, sessionHref(otherID))
  await editor(page).fill("Keep focus in this other session")
  await expect(editor(page)).toBeFocused()
  expect(mock.calls).toEqual(["worktree"])
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })
  await expect
    .poll(() => mock.prompts)
    .toEqual([{ sessionID: pending.sessionID, body: expect.objectContaining({ id: pending.messageID, text }) }])
  expect(mock.creates).toEqual([expect.objectContaining({ id: pending.sessionID, location: { directory: workspace } })])
  expect(mock.calls).toEqual(["worktree", "session", "prompt"])
  await expectPath(page, sessionHref(otherID))
  await expect(editor(page)).toHaveText("Keep focus in this other session")
  await expect(editor(page)).toBeFocused()

  await tabLink(page, pending.sessionID).click()
  await expect(pending.shimmer).toHaveCount(0)
  await expect(pending.message.locator('[data-slot="user-message-text"]')).toHaveText(text)
  await expect(editor(page)).toHaveText(followUp)
  await expect(label).toHaveText("Session")
  await submit(page).click()
  await expect
    .poll(() => mock.prompts)
    .toEqual([
      { sessionID: pending.sessionID, body: expect.objectContaining({ id: pending.messageID, text }) },
      { sessionID: pending.sessionID, body: expect.objectContaining({ text: followUp }) },
    ])

  await mock.push([renamed(pending.sessionID)])
  await expect(label).toHaveText("Generated session title")
})

test("a pending worktree session keeps Session as its mobile title until the generated title arrives", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const mock = await openWorktreeDraft(page, { ...pendingDraft, createdSessionTitle: "" })
  const label = page.locator('[data-slot="mobile-tab-title"]')
  await expect(label).toHaveText("Session")
  const pending = await submitPending(page, mock)
  await expect(page.locator('[data-slot="mobile-tabs-trigger"] [data-component="activity-ring"]')).toBeVisible()
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })
  await expect(pending.shimmer).toHaveCount(0)
  await expect(submit(page)).toBeEnabled()
  await expect(label).toHaveText("Session")
  await mock.push([renamed(pending.sessionID)])
  await expect(label).toHaveText("Generated session title")
})

test("the title and message stay stable through worktree creation", async ({ page }) => {
  const mock = await openWorktreeDraft(page, pendingDraft)
  const pending = await submitPending(page, mock)
  await draftFollowUp(page)
  await editor(page).press("ControlOrMeta+Home")
  const title = page.locator("[data-session-title]").getByRole("heading", { level: 1 })
  const before = await title.boundingBox()
  const messageBefore = await pending.message.boundingBox()

  // Observe painted frames during the handoff, without using frame counts to wait for readiness.
  const observation = await page.evaluateHandle(() => {
    const frames: { title: string | null; message: boolean; spinner: boolean; draft: string | null }[] = []
    let frame = 0

    const visible = (element: Element | null) =>
      !!element?.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })

    const sample = () => {
      const title = document.querySelector<HTMLElement>("[data-session-title] h1")
      const editor = document.querySelector('[data-component="composer-editor"]')
      frames.push({
        title: visible(title) ? title!.textContent : null,
        message: visible(document.querySelector('[data-component="user-message"]')),
        spinner: visible(
          document.querySelector('[data-titlebar-tab-slot][data-active="true"] [data-component="activity-ring"]'),
        ),
        draft: visible(editor) ? editor!.textContent : null,
      })
      frame = requestAnimationFrame(sample)
    }

    sample()

    return {
      // A frame painted after the synchronous first sample that already shows the created session's title.
      handedOff: () => frames.slice(1).some((frame) => frame.title === "Created workspace session"),
      stop: () => {
        cancelAnimationFrame(frame)

        return frames
      },
    }
  })

  mock.worktree.resolve({ status: 200, json: { directory: workspace } })

  await expect(title).toHaveText("Created workspace session")
  await expect(pending.shimmer).toHaveCount(0)
  await expect(pending.message.locator('[data-slot="user-message-text"]')).toHaveText(text)
  await expect(editor(page)).toHaveText(followUp)
  await expect(editor(page)).toBeFocused()
  // The DOM can reach the final state before the sampler's next frame; wait until a sample has observed it.
  await expect.poll(() => observation.evaluate((observation) => observation.handedOff())).toBe(true)
  const frames = await observation.evaluate((observation) => observation.stop())
  await observation.dispose()
  // At least one painted frame after the handoff, beyond the synchronous first sample.
  expect(frames.slice(1).some((frame) => frame.title === "Created workspace session")).toBe(true)
  expect(
    frames.filter(
      (frame) =>
        !frame.message ||
        !frame.spinner ||
        frame.draft !== followUp ||
        !["Session", "Created workspace session"].includes(frame.title ?? ""),
    ),
  ).toEqual([])
  const after = await title.boundingBox()
  expect(after?.y).toBe(before?.y)
  expect(after?.height).toBe(before?.height)
  expect(await pending.message.boundingBox()).toEqual(messageBefore)
  await editor(page).pressSequentially("Also: ")
  await expect(editor(page)).toHaveText(`Also: ${followUp}`)
  await expect.poll(() => mock.calls).toEqual(["worktree", "session", "prompt"])
})

for (const row of [
  { failure: "worktree", followUp: true, calls: ["worktree"] },
  { failure: "session", followUp: true, calls: ["worktree", "session"] },
  { failure: "prompt", followUp: true, calls: ["worktree", "session", "prompt", "prompt"] },
  { failure: "worktree", followUp: false, calls: ["worktree"] },
]) {
  test(`a ${row.failure} failure restores the draft (follow-up: ${row.followUp})`, async ({ page }) => {
    const mock = await openWorktreeDraft(page, {
      ...pendingDraft,
      onSessionCreate: row.failure === "session" ? failFirstCreate : undefined,
    })

    const pending = await submitPending(page, mock)

    if (row.followUp) await draftFollowUp(page)

    if (row.failure === "prompt")
      await page.route(`**/api/session/${pending.sessionID}/prompt`, (route) =>
        route.fulfill({ status: 500, json: { message: "Prompt admission failed" }, headers }),
      )

    mock.worktree.resolve(
      row.failure === "worktree"
        ? { status: 500, json: { message: "Worktree creation failed" } }
        : { status: 200, json: { directory: workspace } },
    )

    if (row.failure !== "prompt") await expectPath(page, draftHref(draftID))
    await expect(editor(page)).toHaveText(row.followUp ? `${text}\n\n${followUp}` : text)
    await expect(submit(page)).toBeEnabled()
    await expect(pending.shimmer).toHaveCount(0)
    await expect.poll(() => mock.calls).toEqual(row.calls)
    expect(mock.prompts).toEqual([])

    if (row.followUp) return
    await expect(page.getByText("Failed to create worktree", { exact: true })).toBeVisible()
    await expect(newSessionWorktree(page)).toContainText("New worktree")
    await expect(pending.message).toHaveCount(0)
    await expect(tabLink(page, pending.sessionID)).toHaveCount(0)
    expect(mock.creates).toEqual([])
  })
}

test("F015 Stop prevents late preparation dispatch and removes only its acknowledged new worktree", async ({
  page,
}) => {
  const removals: unknown[] = []
  const mock = await openWorktreeDraft(page, {
    ...pendingDraft,
    onWorktreeRemove: (input) => {
      removals.push(input)
    },
  })
  await submitPending(page, mock)
  await submit(page).click()
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })
  await expectPath(page, draftHref(draftID))
  await expect(editor(page)).toHaveText(text)
  await expect.poll(() => removals).toEqual([{ projectID, directory: workspace, force: false }])
  expect(mock.creates).toEqual([])
  expect(mock.prompts).toEqual([])
})

test("F015 Stop after prompt acknowledgement interrupts only the admitted Session without replay", async ({ page }) => {
  const interrupts: string[] = []
  page.on("request", (request) => {
    const match = new URL(request.url()).pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/)
    if (request.method() === "POST" && match) interrupts.push(match[1]!)
  })
  const mock = await openWorktreeDraft(page, pendingDraft)
  const pending = await submitPending(page, mock)
  const acknowledged = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/api/session/${pending.sessionID}/prompt` && response.ok(),
  )
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })
  await acknowledged
  await expect(pending.shimmer).toHaveCount(0)
  await expect(editor(page)).toHaveText("")
  await mock.push([
    {
      id: "evt_f015_admitted_running",
      created: T0 + 1,
      type: "session.execution.started",
      durable: { aggregateID: pending.sessionID, seq: 1, version: 1 },
      data: { sessionID: pending.sessionID },
    } as OpenCodeEvent,
  ])
  await expect(submit(page)).toHaveAccessibleName("Stop")
  await submit(page).click()
  await expect.poll(() => interrupts).toEqual([pending.sessionID])
  expect(mock.prompts).toEqual([
    { sessionID: pending.sessionID, body: expect.objectContaining({ id: pending.messageID, text }) },
  ])
  expect(mock.creates).toHaveLength(1)
})

test("F015 pending preparation stays on its original server after the draft switches server", async ({ page }) => {
  const remote = "http://f015-other.test:4096"
  const remoteRoot = "/remote/f015-other"
  const foreign: unknown[] = []
  await mockRemoteServer(page, {
    server: remote,
    name: "f015-other",
    directory: remoteRoot,
    project: project({ id: "proj_f015_other", directory: remoteRoot, name: "OtherProject" }),
    provider: provider(),
    onSessionCreate: (input) => {
      foreign.push(input)
    },
    onPrompt: (input) => {
      foreign.push(input)
    },
  })
  const queue = queueFixture("ses_unused_seed")
  const admissions: { server: string; sessionID: string }[] = []
  const mock = await openWorktreeDraft(page, {
    ...pendingDraft,
    queue: (input) => {
      if (input.action === "submit") admissions.push({ server: SERVER, sessionID: input.sessionID })
      return queue.handle(input)
    },
  })
  await editor(page).fill("/queue Captured on the first server")
  await editor(page).press("Enter")
  await expect.poll(() => mock.worktreeRequests.length).toBe(1)
  await newSessionLocation(page).click()
  await page
    .getByRole("dialog")
    .getByRole("option", { name: /^Other projects/ })
    .click()
  await page
    .getByRole("dialog")
    .getByRole("option")
    .filter({ hasText: remoteRoot })
    .getByRole("button", { name: "Worktrees", exact: true })
    .click()
  await page
    .getByRole("dialog")
    .getByRole("option")
    .filter({ has: page.getByText(remoteRoot, { exact: true }) })
    .click()
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(remoteRoot)
  await expect(editor(page)).toBeEditable()
  await editor(page).fill("Keep the second-server draft")
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })
  await expect.poll(() => admissions.length).toBe(1)
  expect(mock.creates).toHaveLength(1)
  expect(mock.creates[0]).toMatchObject({ id: admissions[0]!.sessionID, location: { directory: workspace } })
  expect(foreign).toEqual([])
  await expectPath(page, draftHref(draftID))
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(remoteRoot)
  await expect(editor(page)).toHaveText("Keep the second-server draft")
  await submit(page).click()
  await expect.poll(() => foreign.length).toBe(2)
  expect(foreign[0]).toMatchObject({ location: { directory: remoteRoot } })
  expect(foreign[1]).toMatchObject({ body: { text: "Keep the second-server draft" } })
})

test("a late inventory from the old server cannot retarget the new server draft", async ({ page }) => {
  const remote = "http://f019-other.test:4096"
  const remoteRoot = "/remote/f019-other"
  const locations: unknown[] = []
  await mockRemoteServer(page, {
    server: remote,
    name: "f019-other",
    directory: remoteRoot,
    project: project({ id: "proj_f019_other", directory: remoteRoot, name: "OtherProject" }),
    provider: provider(),
    onSessionCreate: (body) => {
      locations.push(body.location)
    },
  })
  const view = await openDraft(page, { name: "OldServerInventory" })
  const late = await holdRoute(page, /\/api\/worktree\?projectID=proj_oldserverinventory/, { method: "GET" })

  try {
    await view.push([
      { id: "evt_old_server_inventory", created: T0, type: "worktree.updated", data: { projectID: view.projectID } },
    ])
    await late.arrived
    await newSessionLocation(page).click()
    await page.getByRole("option", { name: /^Other projects/ }).click()
    await page.getByRole("option").filter({ hasText: remoteRoot }).click()
    await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(remoteRoot)
    const returned = page.waitForResponse(/\/api\/worktree\?projectID=proj_oldserverinventory/)
    late.release()
    expect((await returned).ok()).toBe(true)
    await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(remoteRoot)
    await editor(page).fill("Use the second server")
    await submit(page).click()
    await expect.poll(() => locations).toEqual([{ directory: remoteRoot }])
  } finally {
    late.release()
  }
})

test("retains the draft and reuses the created workspace after session creation fails", async ({ page }) => {
  const mock = await openWorktreeDraft(page, { ...pendingDraft, onSessionCreate: failFirstCreate })
  const pending = await submitPending(page, mock)

  mock.worktree.resolve({ status: 200, json: { directory: workspace } })

  await expectPath(page, draftHref(draftID))
  await expect(page.getByText("Failed to create session", { exact: true })).toBeVisible()
  await expect(editor(page)).toHaveText(text)
  await expect(submit(page)).toBeEnabled()
  await expect(newSessionWorktree(page)).toContainText("pending-workspace")
  await expect(pending.shimmer).toHaveCount(0)
  await expect(pending.message).toHaveCount(0)
  expect(mock.creates).toEqual([expect.objectContaining({ id: pending.sessionID, location: { directory: workspace } })])
  expect(mock.calls).toEqual(["worktree", "session"])
  expect(mock.prompts).toEqual([])

  await submit(page).click()

  await expect.poll(() => mock.prompts.length).toBe(1)
  expect(mock.creates).toHaveLength(2)
  expect(mock.creates[1]).toMatchObject({ location: { directory: workspace } })
  expect(mock.prompts[0]).toMatchObject({ sessionID: mock.creates[1]!.id, body: { text } })
  expect(mock.calls).toEqual(["worktree", "session", "session", "prompt"])
  await expectPath(page, sessionHref(String(mock.creates[1]!.id)))
  await expect(page.locator('[data-component="user-message"] [data-slot="user-message-text"]')).toHaveText(text)
})

test("restores the draft after closing and revisiting a pending session that fails", async ({ page }) => {
  const mock = await openWorktreeDraft(page, pendingDraft)
  const pending = await submitPending(page, mock)
  await draftFollowUp(page)
  const tab = tabLink(page, pending.sessionID)

  await page.locator("[data-titlebar-tab-slot]").filter({ has: tab }).locator('[data-slot="tab-close"] button').click()

  await expectPath(page, sessionHref(otherID))
  await expect(editor(page)).toBeEditable()
  await expect(tab).toHaveCount(0)
  await expect(pending.shimmer).toHaveCount(0)

  await page.goBack()

  await expect(page).toHaveURL(pending.url)
  await expect(tab).toBeVisible()
  await expect(pending.message.locator('[data-slot="user-message-text"]')).toHaveText(text)
  await expect(pending.message).toHaveAttribute("data-timeline-part-id", `${pending.messageID}:text:0`)
  await expect(pending.shimmer).toContainText("Creating worktree")
  await expect(pending.shimmer).toHaveAttribute("data-active", "true")
  await expect(editor(page)).toHaveText(followUp)
  expect(mock.calls).toEqual(["worktree"])

  mock.worktree.resolve({ status: 500, json: { message: "Worktree creation failed after revisiting the session" } })

  await expectPath(page, draftHref(draftID))
  await expect(page.getByText("Failed to create worktree", { exact: true })).toBeVisible()
  await expect(editor(page)).toHaveText(`${text}\n\n${followUp}`)
  await expect(submit(page)).toBeEnabled()
  await expect(newSessionWorktree(page)).toContainText("New worktree")
  await expect(page.locator(`[data-titlebar-tab-link][href="${draftHref(draftID)}"]`)).toHaveCount(1)
  await expect(tab).toHaveCount(0)
  await expect(pending.message).toHaveCount(0)
  expect(mock.calls).toEqual(["worktree"])
  expect(mock.creates).toEqual([])
  expect(mock.prompts).toEqual([])
})

test("executes a selected slash command after creating its worktree", async ({ page }) => {
  const commands: { sessionID: string; body: unknown }[] = []

  const mock = await openWorktreeDraft(page, {
    ...pendingDraft,
    commands: [{ name: "review", description: "Review changes" }],
    onCommand: (input) => commands.push(input),
  })

  const expanded =
    "Review the latest commit for correctness and regressions. Check the relevant tests and report actionable findings."

  await editor(page).fill("/review")
  const suggestion = page.getByRole("button", { name: "/review Review changes", exact: true })
  await suggestion.click()
  await expect(editor(page)).toHaveText("/review")
  const pending = await submitPending(page, mock, "/review latest commit")
  await draftFollowUp(page)

  mock.worktree.resolve({ status: 200, json: { directory: workspace } })

  await expect
    .poll(() => commands)
    .toEqual([
      {
        sessionID: pending.sessionID,
        body: { name: "review", text: "latest commit", files: [], agents: [], skills: [], delivery: "steer" },
      },
    ])
  // The server owns command expansion; the client receives the expanded inbox item.
  // SAFETY: the fixture event matches the generated OpenCodeEvent shape for its type.
  await mock.push([
    {
      id: "evt_workspace_review",
      type: "session.inbox.enqueued",
      created: Date.now(),
      durable: { aggregateID: pending.sessionID, seq: 1, version: 1 },
      data: {
        sessionID: pending.sessionID,
        inboxID: "msg_workspace_review",
        item: { type: "user", payload: { text: expanded }, delivery: "steer" },
      },
    } as OpenCodeEvent,
  ])
  await expect(pending.shimmer).toHaveCount(0)
  await expect(page.locator('[data-slot="user-message-text"]')).toHaveText(expanded)
  await expect(editor(page)).toHaveText(followUp)
  await expect(submit(page)).toBeEnabled()
  expect(mock.creates).toEqual([expect.objectContaining({ id: pending.sessionID, location: { directory: workspace } })])
  expect(mock.prompts).toEqual([])
})

test("the location dialog separates added projects from server projects and tags the remote ones", async ({ page }) => {
  const apollo = "http://apollo.test:4096"

  const entry = (id: string, directory: string, active: number) =>
    project({ id, directory, time: { created: T0, updated: T0, active: T0 + active } })

  const remote = entry("proj_apollo_opencode", "/home/dax/opencode", 4)
  const files: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())

    if (url.origin === apollo && url.pathname === "/api/fs/list") files.push(url.pathname)
  })
  await mockOpenCodeServer(page, {
    server: apollo,
    directory: remote.worktree,
    project: remote,
    projects: () => [remote, entry("proj_apollo_sst", "/home/dax/sst", 3)],
    worktrees: () => [{ directory: remote.worktree }, { directory: "/home/dax/opencode-beta", strategy: "git" }],
    provider: NO_PROVIDER,
    sessions: [],
    pageMessages: () => ({ items: [] }),
    fileList: () => [],
  })
  // romulus is listed but unreachable, so it contributes no projects and cannot take a new one.
  await seed(page, {
    servers: [
      { url: apollo, name: "apollo" },
      { url: "http://127.0.0.1:4999", name: "romulus" },
    ],
    usedProjects: { [apollo]: [remote.id] },
  })
  const local = entry("proj_opencode", "C:/work/opencode", 2)
  await openDraft(page, {
    name: "opencode",
    hostname: "hailmary",
    directory: local.worktree,
    project: { time: local.time },
    projects: () => [local, entry("proj_console", "C:/work/console", 9)],
  })

  await newSessionLocation(page).click()
  const dialog = page.getByRole("dialog")
  const search = dialog.getByRole("combobox")
  await expect(search).toBeFocused()
  const options = dialog.getByRole("option")
  const add = options.filter({ hasText: "Add project" })
  await expect(add.locator('[data-component="keybind-v2"]')).toContainText("O")
  const rows = options.filter({ has: page.locator(".new-session-location-name") })
  const names = options.locator(".new-session-location-name")
  const paths = options.locator(".command-palette-description")
  const back = dialog.getByRole("button", { name: "Back to projects", exact: true })
  // Added directories keep their explicit per-server order; inventory-only projects remain discoverable.
  await expect(names).toHaveText(["opencode", "opencodeapollo"])
  await expect(paths).toHaveText(["C:/work/opencode", "/home/dax/opencode"])
  const others = options.filter({ hasText: "Other projects" })
  await expect(others).toBeVisible()
  await expect(others.locator(".new-session-location-count")).toHaveText("2")
  await expect(dialog.locator(".command-palette-group-title")).toHaveCount(0)
  await expect(options.locator(".command-palette-title")).toHaveText([
    "opencode",
    "opencode",
    "Other projects",
    "Add project",
  ])
  // It opens on the first row of the explicit list.
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true")

  // The picker shares the palette's full-width search, compact rows, and single-line titles.
  await expect(options.nth(0)).toHaveCSS("height", "28px")
  await expect(dialog.locator(".palette-menu-search [data-component='text-input-v2']")).toHaveCSS("height", "28px")
  await expect(dialog.locator(".new-session-location-hints")).toHaveCount(0)
  await expect(dialog.locator("..")).toHaveCSS("width", "480px")
  await expect(options.nth(0)).toHaveCSS("display", "flex")
  await expect(names.nth(0).locator(".command-palette-title")).toHaveCSS("font-size", "13px")
  await expect(names.nth(0).locator(".command-palette-title")).toHaveCSS("white-space", "nowrap")
  await expect(rows.nth(0)).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  // "Add project" shares the project rows' width and icon column.
  await expect
    .poll(async () => {
      const field = await dialog.locator('[data-component="text-input-v2"]').boundingBox()
      const row = await rows.nth(0).boundingBox()
      const first = await add.boundingBox()
      const icon = await add.locator(".command-palette-row-icon").boundingBox()
      const avatar = await rows.nth(0).locator('[data-component="project-avatar-v2"]').boundingBox()

      return field && row && first && icon && avatar
        ? Math.max(Math.abs(field.width - row.width), Math.abs(first.width - row.width), Math.abs(icon.x - avatar.x))
        : Infinity
    })
    .toBeLessThanOrEqual(1)

  await others.click()
  await expect(names).toHaveText(["console", "sstapollo"])
  await expect(back).toHaveText("Other projects")
  await search.fill("no-project-matches")
  await expect(options).toHaveCount(0)
  await expect(back).toBeVisible()
  await search.fill("")
  await expect(names).toHaveText(["console", "sstapollo"])
  await search.press("ArrowLeft")
  await expect(names).toHaveText(["opencode", "opencodeapollo"])
  await search.press("ArrowRight")
  await expect(names).toHaveText(["console", "sstapollo"])
  await search.press("Backspace")
  await search.press("Enter")
  await expect(names).toHaveText(["console", "sstapollo"])
  await search.press("Escape")
  await expect(names).toHaveText(["opencode", "opencodeapollo"])
  await others.click()
  await back.click()
  await expect(names).toHaveText(["opencode", "opencodeapollo"])

  await search.fill("apollo")
  await expect(names).toHaveText(["opencodeapollo", "sstapollo"])
  await expect(dialog.locator(".command-palette-group-title")).toHaveText("Other projects")

  // The worktree step keeps the project's avatar and server tag in its main-checkout row.
  await search.fill("opencode")
  await expect(paths).toHaveText(["C:/work/opencode", "/home/dax/opencode"])
  await search.press("ArrowDown")
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press("ArrowRight")
  // The worktree step has no "Add project".
  await expect(add).toHaveCount(0)
  await expect(back).toHaveText("Run session in")
  await expect(options.nth(0).locator('[data-component="tag"]')).toHaveText("apollo")
  await expect(options.locator(".command-palette-title")).toHaveText(["opencode", "New worktree", "opencode-beta"])
  await expect(dialog.getByRole("separator")).toHaveCount(1)
  await search.fill("opencode-beta")
  await expect(options).toHaveCount(1)
  await expect(dialog.getByRole("separator")).toHaveCount(0)
  await search.fill("no-worktree-matches")
  await expect(options).toHaveCount(0)
  await expect(dialog.getByRole("separator")).toHaveCount(0)
  await search.fill("")
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press("Backspace")
  await expect(search).toHaveValue("opencode")
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true")

  // Adding a project picks one of the ready servers first, then browses that server.
  await search.fill("")
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press("ArrowUp")
  await page.keyboard.press("ArrowUp")
  await expect(options.nth(3)).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press((await page.evaluate(() => navigator.platform.includes("Mac"))) ? "Meta+o" : "Control+o")
  await expect(back).toHaveText("Servers")
  // The server the app runs beside shows its hostname and "This computer" instead of its address.
  await expect(options).toHaveText(["hailmaryThis computer", "apollo"])
  await back.click()
  await options.filter({ hasText: "Add project" }).click()
  await expect(options).toHaveText(["hailmaryThis computer", "apollo"])
  await options.filter({ hasText: "apollo" }).click()
  await expect(page.getByRole("button", { name: "Select folder", exact: true })).toBeEnabled()
  await expect.poll(() => files.length).toBeGreaterThan(0)
})

for (const binding of ["mod+alt+p", "none"]) {
  test(`the location dialog honors the Open project shortcut override: ${binding}`, async ({ page }) => {
    await openDraft(page, {
      name: "ProjectShortcut",
      fileList: () => [],
      seed: { settings: { keybinds: { "project.open": binding } } },
    })
    await newSessionLocation(page).click()
    const search = page.getByRole("combobox", { name: "Search projects", exact: true })
    await expect(search).toBeFocused()
    const keys = page.getByRole("option", { name: /^Add project/ }).locator('[data-component="keybind-v2"]')

    if (binding === "none") await expect(keys).toHaveCount(0)

    if (binding !== "none") await expect(keys).toContainText("P")

    const modifier = (await page.evaluate(() => navigator.platform.includes("Mac"))) ? "Meta" : "Control"
    await search.press(`${modifier}+o`)
    await search.fill("still searching")
    await expect(search).toHaveValue("still searching")

    if (binding === "none") return

    await search.press(`${modifier}+Alt+p`)
    await expect(page.getByRole("button", { name: "Select folder", exact: true })).toBeEnabled()
  })
}

const accentRoot = "C:/OpenCode/WorkspaceAccent"

const accentWorkspace = `${accentRoot}/.worktrees/feature`

for (const row of [
  { name: "a managed worktree", directory: accentWorkspace, accent: true },
  {
    name: "the main root written with Windows case and separators",
    directory: "c:\\OPENCODE\\workspaceaccent\\",
    accent: false,
  },
]) {
  test(`keeps the user message grey for ${row.name}`, async ({ page }) => {
    const inventory: WorktreeDirectory[] = [{ directory: accentRoot }, { directory: accentWorkspace, strategy: "git" }]

    const listed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/worktree" &&
        new URL(response.url()).searchParams.get("projectID") === "proj_workspaceaccent" &&
        response.request().method() === "GET",
    )

    const view = await openSession(page, {
      name: "WorkspaceAccent",
      // The mock answers every location with the session directory while the project stays rooted at main.
      directory: row.directory,
      project: { worktree: accentRoot, canonical: accentRoot },
      provider: provider({ id: "accent-model", name: "Accent Model" }),
      sessions: [
        {
          id: "ses_workspace_accent",
          title: "Workspace accent",
          model: { id: "accent-model", providerID: "opencode" },
        },
      ],
      pageMessages: () => ({
        items: [
          { id: "msg_workspace_accent", type: "user", text: "Check this fixture workspace.", time: { created: 1 } },
        ],
      }),
      worktrees: () => inventory,
      seed: { theme: { id: "oc-2", scheme: "light" } },
    })

    expect((await listed).ok()).toBe(true)
    const composer = page.locator('[data-component="composer"]')
    const send = composer.getByRole("button", { name: "Send", exact: true })
    await expect(composer.locator('[data-action="composer-model"]')).toHaveText("Accent Model")
    await view.editor.fill("Inspect this fixture workspace.")
    await expect(send).toBeEnabled()
    await expectBackground(send, "icon-button-contrast")
    await send.hover()
    await expectBackground(send, "icon-button-contrast")
    await composer.locator('[data-action="composer-model"]').press("Tab")
    await expect(send).toBeFocused()
    await expectBackground(send, "icon-button-contrast")
    const message = page.locator('[data-slot="user-message-text"]')
    await expect(message).toHaveText("Check this fixture workspace.")
    await expectToken(message, "background-color", "--v2-background-bg-layer-02")
    await expectToken(message, "color", "--v2-text-text-base")

    if (!row.accent) return

    const url = page.url()

    const refreshed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/worktree" && response.request().method() === "GET",
    )

    // SAFETY: the fixture event matches the generated OpenCodeEvent shape for its type.
    await view.push([
      {
        id: "evt_accent_inventory",
        created: 1700000001000,
        type: "worktree.updated",
        data: { projectID: "proj_workspaceaccent" },
      },
    ] as OpenCodeEvent[])
    expect((await refreshed).ok()).toBe(true)
    await expect(page).toHaveURL(url)
    await expect(view.editor).toHaveText("Inspect this fixture workspace.")
    await expectBackground(send, "icon-button-contrast")
    // SAFETY: the fixture event matches the generated OpenCodeEvent shape for its type.
    await view.push([
      {
        id: "evt_accent_running",
        created: 1700000002000,
        type: "session.execution.started",
        durable: { aggregateID: "ses_workspace_accent", seq: 1, version: 1 },
        data: { sessionID: "ses_workspace_accent" },
      },
    ] as OpenCodeEvent[])
    await view.editor.fill("")
    const stop = composer.getByRole("button", { name: "Stop", exact: true })
    await expect(stop).toBeEnabled()
    await expectBackground(stop, "icon-button-contrast")
  })
}

function renamed(sessionID: string) {
  // SAFETY: the fixture event matches the generated OpenCodeEvent shape for its type.
  return {
    id: "evt_generated_title",
    type: "session.renamed",
    created: Date.now(),
    location: { directory: workspace },
    durable: { aggregateID: sessionID, seq: 1, version: 1 },
    data: { sessionID, title: "Generated session title" },
  } as OpenCodeEvent
}

async function draftFollowUp(page: Page) {
  await editor(page).pressSequentially("!")
  await expect(editor(page)).toHaveText("!")
  await expect(editor(page)).toHaveAttribute("dir", "auto")
  await editor(page).fill("")
  await page.evaluate((text) => navigator.clipboard.writeText(text), followUp)
  await editor(page).press("ControlOrMeta+V")
  await expect(editor(page)).toHaveText(followUp)
}

async function submitPending(page: Page, mock: Awaited<ReturnType<typeof openWorktreeDraft>>, prompt = text) {
  await editor(page).fill(prompt)
  await expect(submit(page)).toBeEnabled()
  await submit(page).click()
  const sessionPath = sessionHref("")
  await expect(page).toHaveURL((url) => url.pathname.startsWith(sessionPath) && /\/ses_[^/]+$/.test(url.pathname))
  const url = page.url()
  const sessionID = new URL(url).pathname.slice(sessionPath.length)
  const preparing = page.locator('[data-component="session-preparing"]')
  const message = page.locator('[data-component="user-message"]')
  const shimmer = preparing.getByRole("status").locator('[data-component="text-shimmer"]')
  await expect(preparing.getByRole("heading", { level: 1 })).toHaveText("Session")
  await expect(editor(page)).toBeEditable()
  await expect(submit(page)).toBeEnabled()
  await expect(submit(page)).toHaveAccessibleName("Stop")
  await expect(preparing.locator('[data-component="user-message"]')).toHaveCount(1)
  await expect(message.locator('[data-slot="user-message-text"]')).toHaveText(prompt)
  await expect(message).toHaveAttribute("data-timeline-part-id", /^.+:text:0$/)
  const messageID = (await message.getAttribute("data-timeline-part-id"))!.replace(/:text:0$/, "")
  await expect(shimmer).toContainText("Creating worktree")
  await expect(shimmer).toHaveAttribute("data-active", "true")
  await expect.poll(() => mock.calls).toEqual(["worktree"])
  // Worktrees are created by project, without a location.
  expect(mock.worktreeRequests.map((request) => request.url.searchParams.has("location[directory]"))).toEqual([false])
  expect(mock.worktreeRequests.map((request) => request.body)).toEqual([expect.objectContaining({ projectID })])
  expect(mock.creates).toEqual([])
  expect(mock.prompts).toEqual([])

  return { url, sessionID, messageID, message, shimmer }
}

// Resolves semantic colors through the browser, without reproducing the button's gradient.
async function expectBackground(element: Locator, token: string) {
  const color = await element.evaluate((element, token) => {
    const probe = document.createElement("span")
    probe.hidden = true
    probe.style.backgroundColor = `var(--v2-background-bg-${token})`
    element.append(probe)
    const color = getComputedStyle(probe).backgroundColor
    probe.remove()

    return color
  }, token)

  await expect(element).toHaveCSS("background-image", new RegExp(color.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
}

async function expectToken(element: Locator, property: string, token: string) {
  const color = await element.evaluate((element, token) => {
    const probe = document.createElement("span")
    probe.hidden = true
    probe.style.color = `var(${token})`
    element.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()

    return color
  }, token)

  await expect(element).toHaveCSS(property, color)
}
