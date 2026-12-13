import { expect, test, type Locator, type Page } from "@playwright/test"
import type { OpenCodeEvent, SessionMessageInfo, WorktreeDirectory } from "@opencode/client/promise"
import { timelinePresets } from "@opencode/session-ui/timeline/detail"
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
  mockRemoteServer,
  mockWorkspace,
  newSessionBaseBranch,
  newSessionLocation,
  newSessionWorktree,
  openDraft,
  openSession,
  openWorktreeDraft,
  type WorkspaceInput,
} from "../utils/workspace"

const directory = "C:/OpenCode/WorkspacePending"

async function openNamedDraft(page: Page, input: Parameters<typeof openWorktreeDraft>[1]) {
  const [view] = await Promise.all([
    openWorktreeDraft(page, input),
    page.getByRole("dialog", { name: "New worktree" }).getByRole("button", { name: "Use name" }).click(),
  ])

  return view
}

const workspace = "C:/OpenCode/pending-workspace"

const projectID = "proj_workspace_pending"

const draftID = "draft_workspace_pending"

const otherID = "ses_workspace_pending_other"

const text = "Create the workspace, then explain the pending session."

const followUp = "Then explain the setup scripts.\nInclude the install command."

const headers = { "access-control-allow-origin": "*" }

const editor = (page: Page) => page.locator('[data-component="composer-editor"]')

const submit = (page: Page) => page.locator('[data-action="composer-submit"]')

const locationPath = (page: Page) => page.locator('[data-slot="new-session-location-path"]')

const checkoutOption = (page: Page, directory: string) =>
  page
    .getByRole("dialog")
    .getByRole("option")
    .filter({ has: page.getByText(directory, { exact: true }) })

const draftTab = (page: Page, draftID: string) => page.locator(`[data-titlebar-tab-link][href="${draftHref(draftID)}"]`)

test("new-session project picker and provider tip show keyboard focus", async ({ page }) => {
  await openDraft(page, { name: "DraftFocus", provider: NO_PROVIDER })
  await expect(page.getByRole("button", { name: "Session details", exact: true })).toHaveCount(0)

  const projectPicker = newSessionLocation(page)

  const tip = page.locator('[data-component="new-session-tip"]')

  const connect = tip.getByRole("button", { name: /Connect to 75\+ providers/ })

  const dismiss = tip.getByRole("button", { name: "Dismiss", exact: true })

  await newSessionWorktree(page).press("Shift+Tab")
  await expect(projectPicker).toBeFocused()
  await expect(projectPicker).toHaveCSS("outline-style", "solid")
  await expect(projectPicker).not.toHaveCSS("transition-property", /\b(all|outline)\b/)

  await expect(connect).toBeVisible()
  await dismiss.press("Shift+Tab")
  await expect(connect).toBeFocused()
  await expect(connect).toHaveCSS("outline-style", "solid")
  await page.keyboard.press("Tab")
  await expect(dismiss).toBeFocused()
  await expect(dismiss).toHaveCSS("outline-style", "solid")
})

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

for (const reversed of [false, true]) {
  test(`F017 exact added directory wins over shared sandbox metadata (${reversed ? "worktree first" : "parent first"})`, async ({
    page,
  }) => {
    const root = "C:/OpenCode/ExactDirectory"
    const worktree = `${root}/worktree`
    const directories = reversed ? [worktree, root] : [root, worktree]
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
        legacyProjects: { local: directories.map((worktree) => ({ worktree })) },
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
    await expect(dialog.getByRole("option").locator(".command-palette-description")).toHaveText(directories)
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
    vcs: (directory) => ({ current: directory === existing ? undefined : "dev", default: "main" }),
    worktrees: () => [{ directory: "C:/OpenCode/LocationShortcut" }, { directory: existing, strategy: "git" }],
  })

  const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))

  const cycle = `${modifier}+Alt+KeyL`

  const worktree = newSessionWorktree(page)

  const base = newSessionBaseBranch(page)

  const path = page.locator('[data-slot="new-session-location-path"]')

  const search = page.getByRole("combobox", { name: "Search worktrees", exact: true })

  await expect(path).toHaveText(view.directory)
  await expect(worktree).toHaveText("dev")
  await view.editor.press(cycle)
  await expect(base).toHaveText("from dev")
  await expect(worktree).toHaveCount(0)
  await expect(page.locator('[data-component="new-session"]').getByText("New worktree", { exact: true })).toHaveCount(0)
  await expect(path).toHaveCount(0)
  await view.editor.press(cycle)
  await expect(worktree).toHaveText("dev")
  await expect(base).toHaveCount(0)
  await expect(path).toHaveText(view.directory)

  await view.editor.press(`${modifier}+Alt+KeyO`)
  await expect(search).toBeFocused()
  await page.getByRole("option", { name: /^quiet-river / }).click()
  await expect(view.editor).toBeFocused()
  await expect(path).toHaveText(existing)
  await expect(worktree).toHaveText("No branch")
  await view.editor.press(`${modifier}+Alt+KeyO`)
  await expect(search).toBeFocused()
  await page.getByRole("option", { name: /LocationShortcut dev C:\/OpenCode\/LocationShortcut$/ }).click()
  await expect(view.editor).toBeFocused()
  await view.editor.press(cycle)
  await expect(base).toHaveText("from dev")
  await view.editor.press(`${modifier}+Alt+KeyO`)
  await expect(search).toBeFocused()
  await page.getByRole("option", { name: /^quiet-river / }).click()
  await expect(path).toHaveText(existing)
  await expect(view.editor).toBeFocused()
})

test("the main checkout shows its branch and is targeted when the draft opened in a worktree", async ({ page }) => {
  const root = "C:/OpenCode/LocalFromWorktree"

  const worktree = `${root}/.worktrees/quiet-river`

  const created: unknown[] = []

  const view = await openDraft(page, {
    name: "LocalFromWorktree",
    directory: worktree,
    project: project({ id: "proj_localfromworktree", directory: root, sandboxes: [worktree] }),
    worktrees: () => [{ directory: worktree, strategy: "git" }, { directory: root }],
    vcs: (directory) =>
      directory === worktree
        ? { current: "worktree-branch", default: "dev" }
        : { current: "checkout-branch", default: "dev" },
    onSessionCreate: (body) => void created.push(body.location),
    seed: { settings: { workspaces: { defaultDestination: "local" } } },
  })

  const screen = page.locator('[data-component="new-session"]')

  await expect(newSessionWorktree(page)).toHaveText("worktree-branch")
  await newSessionWorktree(page).click()
  await checkoutOption(page, root).click()
  await expect(newSessionWorktree(page)).toHaveText("checkout-branch")
  await expect(screen.locator('[data-slot="new-session-location-path"]')).toHaveText(root)
  await expect(screen.getByText("checkout-branch", { exact: true })).toHaveCount(1)
  await expect(screen.getByText("worktree-branch", { exact: true })).toHaveCount(0)
  await view.editor.fill("Run in the main checkout")
  await submit(page).click()
  await expect.poll(() => created).toEqual([{ directory: root }])
})

test("the main checkout trigger holds a placeholder while its branch loads, then reads No branch without one", async ({
  page,
}) => {
  const vcs = Promise.withResolvers<Awaited<ReturnType<typeof holdRoute>>>()

  await openDraft(page, {
    name: "DetachedCheckout",
    vcs: { default: "main" },
    beforeOpen: async () => {
      vcs.resolve(await holdRoute(page, /\/api\/vcs\?/))
    },
  })

  const held = await vcs.promise
  const trigger = newSessionWorktree(page)

  await held.arrived
  await expect(trigger).toHaveAttribute("aria-busy", "true")
  await expect(trigger).toHaveAccessibleName("Choose worktree")
  held.release()
  await expect(trigger).toHaveAttribute("aria-busy", "false")
  await expect(trigger).toHaveText("No branch")
  await expect(trigger).toHaveAccessibleName("No branch")
  await trigger.click()
  await expect(page.getByRole("combobox", { name: "Search worktrees", exact: true })).toBeFocused()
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
      await expect(newSessionWorktree(page)).toHaveText("main")

      return
    }

    await view.editor.press(`${modifier}+Alt+k`)
    await expect(newSessionBaseBranch(page)).toHaveText("from main")
    await newSessionBaseBranch(page).hover()
    await expect(tooltip).toContainText("Choose worktree")
    await expect(keys).toHaveText([/X$/, /B$/])
    await view.editor.press(`${modifier}+Alt+x`)
    const search = page.getByRole("combobox", { name: "Search worktrees", exact: true })

    await expect(search).toBeFocused()
    await search.press("Escape")
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(newSessionBaseBranch(page)).toHaveText("from main")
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
  await newSessionLocation(page).click()
  await expect(page.getByRole("combobox", { name: "Search projects", exact: true })).toBeFocused()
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
  await expect(thumb).toHaveCSS("opacity", "0")
  await page.mouse.wheel(0, 100)
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await expect(thumb).toHaveCSS("opacity", "1")
  await expect(thumb).toHaveCSS("opacity", "0")

  await page.mouse.wheel(0, 100)
  await expect(thumb).toHaveCSS("opacity", "1")
  await thumb.hover()
  await expect(menu).not.toHaveAttribute("data-scrolling")
  await expect(thumb).toHaveCSS("opacity", "1")

  const track = (await menu.boundingBox())!

  const handle = (await thumb.boundingBox())!

  await page.mouse.down()
  await page.mouse.move(handle.x + handle.width / 2, track.y + track.height - 4)
  await page.mouse.up()
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop > 0)).toBe(true)
  await expect(page.getByRole("option", { name: /^worktree-23 / })).toBeInViewport()
  await thumb.hover()
  await page.mouse.down()
  await page.mouse.move(handle.x + handle.width / 2, track.y + 4)
  await page.mouse.up()
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBe(0)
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

test("a new worktree uses the base branch chosen in the draft", async ({ page }) => {
  const listed = Promise.withResolvers<string[]>()

  const searches: { directory: string; search?: string; limit?: number }[] = []

  const view = await openNamedDraft(page, {
    name: "BranchContext",
    vcs: { current: "timeline-quotes", default: "main" },
    branches: (input) => {
      searches.push(input)

      return listed.promise
    },
  })

  const base = newSessionBaseBranch(page)

  const search = page.getByRole("combobox", { name: "Search branches", exact: true })

  await expect(base).toHaveText("from timeline-quotes")
  await expect.poll(() => searches).toEqual([{ directory: view.directory, search: "", limit: 50 }])
  await base.press("Enter")
  await expect(base).toHaveAttribute("aria-expanded", "true")
  await expect(search).toHaveCount(0)
  listed.resolve(["timeline-quotes", "release/base"])
  await expect(search).toBeFocused()
  await expect(search).toHaveAttribute("aria-busy", "false")
  await expect(page.getByRole("option", { name: "release/base", exact: true })).toBeVisible()
  await search.fill("release")
  await expect(search).toHaveAttribute("aria-busy", "false")
  await expect(page.getByRole("option")).toHaveText(["release/base"])
  await page.getByRole("option", { name: "release/base", exact: true }).click()
  await expect(base).toHaveText("from release/base")
  await expect(view.editor).toBeFocused()
  expect(searches).toEqual([
    { directory: view.directory, search: "", limit: 50 },
    { directory: view.directory, search: "release", limit: 50 },
  ])

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(newSessionLocation(page)).toBeInViewport({ ratio: 1 })
  await expect(base).toBeInViewport({ ratio: 1 })

  // Confirming the current destination keeps the chosen base.
  await newSessionLocation(page).click()
  const projects = page.getByRole("combobox", { name: "Search projects", exact: true })
  await expect(projects).toBeFocused()
  await expect(page.getByRole("option", { selected: true })).toContainText("BranchContext")
  await projects.press("ArrowRight")
  await page.getByRole("option", { name: /^New worktree/, selected: true }).click()
  const name = page.getByRole("textbox", { name: "Worktree name", exact: true })

  await expect(name).toBeFocused()
  await name.fill(" API / Debugging ")
  await expect(page.getByText("Created on send: api-debugging", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Use name", exact: true }).click()
  await page.getByRole("button", { name: "api-debugging", exact: true }).click()
  await expect(name).toHaveValue("api-debugging")
  await name.fill("Discard this")
  await page.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(page.getByRole("button", { name: "api-debugging", exact: true })).toBeVisible()
  expect(view.worktreeRequests).toEqual([])
  await expect(base).toHaveText("from release/base")
  await expect(view.editor).toBeFocused()
  await view.editor.fill("Use the selected base")
  await submit(page).click()
  await expect
    .poll(() => view.worktreeRequests.map((request) => request.body))
    .toEqual([expect.objectContaining({ from: view.directory, branch: "release/base", name: "api-debugging" })])
  view.worktree.resolve({ status: 200, json: { directory: `${view.directory}/.worktrees/stellar-orchid` } })
  await expect
    .poll(() => view.prompts)
    .toEqual([expect.objectContaining({ body: expect.objectContaining({ text: "Use the selected base" }) })])
})

test("the checkout branch opens the current project's worktree step", async ({ page }) => {
  const existing = "C:/OpenCode/BranchWorktrees/.worktrees/quiet-river"

  const view = await openDraft(page, {
    name: "BranchWorktrees",
    project: { name: "Custom project" },
    vcs: (directory) => ({ current: directory === existing ? "quiet-river-branch" : "dev", default: "main" }),
    worktrees: () => [{ directory: "C:/OpenCode/BranchWorktrees" }, { directory: existing, strategy: "git" }],
  })

  const screen = page.locator('[data-component="new-session"]')

  const local = newSessionWorktree(page)

  const dialog = page.getByRole("dialog")

  const search = dialog.getByRole("combobox", { name: "Search worktrees", exact: true })

  const options = dialog.getByRole("option")

  const selected = dialog.getByRole("option", { selected: true })

  const main = /Custom project dev C:\/OpenCode\/BranchWorktrees$/

  const create = dialog.getByRole("option", { name: /^New worktree/ })

  const back = dialog.getByRole("button", { name: "Back to projects", exact: true })

  await expect(local).toHaveText("dev")
  await local.click()
  await expect(search).toBeFocused()
  await expect(dialog.getByRole("group", { name: "Run session in", exact: true })).toBeVisible()
  await expect(options.locator(".command-palette-title")).toHaveText(["Custom project", "New worktree", "quiet-river"])
  await search.press("ArrowDown")
  await expect(create).toHaveAttribute("data-active")
  await expect(selected).toHaveAccessibleName(main)
  // "Run session in" is the list's heading, not a Tab stop, and neither are the rows the search field names.
  await search.press("Tab")
  await expect(dialog.getByText("Run session in", { exact: true })).not.toBeFocused()
  await expect(dialog.locator('[role="option"]:focus')).toHaveCount(0)
  // The back arrow in the search field is, and it shows the ring.
  await search.focus()
  await search.press("Shift+Tab")
  await expect(back).toBeFocused()
  await expect(back).toHaveCSS("outline-style", "solid")

  // Stepping back lands on the projects step with the drilled project active, as after drilling in with →.
  await back.click()
  const projects = dialog.getByRole("combobox", { name: "Search projects", exact: true })
  await expect(projects).toBeFocused()
  await expect(selected).toContainText("Custom project")
  await projects.press("ArrowRight")
  await expect(search).toBeFocused()
  await search.press("Escape")
  await expect(projects).toBeFocused()
  await projects.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(view.editor).toBeFocused()

  // A directly opened worktree picker closes on Escape without showing projects first.
  await local.press("Enter")
  await expect(search).toBeFocused()
  await search.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(view.editor).toBeFocused()

  await view.editor.fill("Keep this draft on the main checkout")
  await local.click()
  await options.filter({ hasText: "quiet-river" }).click()
  await expect(dialog).toHaveCount(0)
  await expect(local).toHaveText("quiet-river-branch")
  await expect(screen.getByText("quiet-river", { exact: true })).toHaveCount(0)
  await expect(screen.locator('[data-slot="new-session-location-path"]')).toHaveText(existing)
  await local.click()
  await expect(selected).toHaveAccessibleName(/^quiet-river /)
  await search.fill("Custom project")
  await expect(options).toHaveCount(1)
  await dialog.getByRole("option", { name: main }).click()
  await expect(local).toHaveText("dev")
  await expect(screen.locator('[data-slot="new-session-location-path"]')).toHaveText(view.directory)
  await expect(view.editor).toBeFocused()
  await expect(view.editor).toHaveText("Keep this draft on the main checkout")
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
  const external = "/external/checkouts/topic #1+"
  const sibling = "/mirror/checkouts/topic #1+"
  const inventory: WorktreeDirectory[] = [{ directory: root }, { directory: sibling }]
  const locations: unknown[] = []
  let discovered = false

  const view = await openDraft(page, {
    name: "ExternalDiscovery",
    worktrees: () => inventory,
    onWorktreeRefresh: (projectID) => {
      if (projectID === "proj_externaldiscovery" && discovered && inventory.length === 2) {
        inventory.unshift({ directory: external })
      }
    },
    onSessionCreate: (body) => void locations.push(body.location),
    seed: { settings: { workspaces: { defaultDestination: "local" } } },
  })

  await newSessionWorktree(page).click()
  const dialog = page.getByRole("dialog")
  await expect(checkoutOption(page, root)).toBeVisible()
  await expect(checkoutOption(page, sibling)).toBeVisible()
  await expect(checkoutOption(page, external)).toHaveCount(0)
  await dialog.getByRole("combobox").press("Escape")
  await expect(dialog).toHaveCount(0)

  const refreshed = page.waitForResponse(
    (response) =>
      response.url() === `${SERVER}/api/worktree/refresh` &&
      response.request().method() === "POST" &&
      response.request().postDataJSON().projectID === view.projectID,
  )

  discovered = true
  await newSessionWorktree(page).click()
  expect((await refreshed).status()).toBe(204)
  await checkoutOption(page, external).click()
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(external)
  await view.editor.fill("Use the exact external checkout path")
  await submit(page).click()
  await expect.poll(() => locations).toEqual([{ directory: external }])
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
  await checkoutOption(page, linked).click()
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
  const worktrees = [{ directory: root }, { directory: linked }]
  const locations: unknown[] = []

  await mockWorkspace(page, {
    name: "InitialInventory",
    sessions: [],
    worktrees: () => worktrees,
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

  const inventory = await holdRoute(page, `${SERVER}/api/worktree?projectID=proj_initialinventory`, { method: "GET" })

  try {
    await page.goto(draftHref(draft))
    const request = await inventory.arrived
    await expect(editor(page)).toBeEditable()
    await expect(locationPath(page)).toHaveText(linked)
    await editor(page).fill("Use the saved worktree")
    await submit(page).click()
    await expect.poll(() => locations).toEqual([{ directory: linked }])
    inventory.release()
    const returned = await request.response()
    expect(returned?.ok()).toBe(true)
    expect(await returned?.json()).toEqual(worktrees)
    expect(locations).toEqual([{ directory: linked }])
  } finally {
    inventory.release()
  }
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
      .filter({ has: page.getByText(other, { exact: true }) })
      .getByRole("button", { name: "Worktrees", exact: true })
      .click()
    await late.arrived
    await dialog.getByRole("button", { name: "Back to projects", exact: true }).click()
    await dialog
      .getByRole("option")
      .filter({ has: page.getByText(root, { exact: true }) })
      .getByRole("button", { name: "Worktrees", exact: true })
      .click()
    const main = checkoutOption(page, root)
    await expect(main).toBeVisible()
    const request = await late.arrived
    late.release()
    const returned = await request.response()
    expect(await returned?.json()).toEqual([{ directory: other }, { directory: `${other}/.worktrees/other-only` }])
    await expect(checkoutOption(page, `${other}/.worktrees/other-only`)).toHaveCount(0)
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
    seed: { settings: { workspaces: { defaultDestination: "local" } } },
  })

  const queueResponse = () =>
    page.waitForResponse(
      (response) => response.url() === `${SERVER}/api/experimental/queue` && response.request().method() === "POST",
    )

  await view.editor.fill("/queue Retry this captured destination")
  const first = queueResponse()
  await view.editor.press("Enter")
  expect((await first).status()).toBe(503)
  await expect(page.getByText("Failed to send prompt", { exact: true })).toBeVisible()
  await expect.poll(() => attempts.length).toBe(1)
  await expect(view.editor).toHaveText("/queue Retry this captured destination")
  const second = queueResponse()
  await view.editor.press("Enter")
  expect((await second).status()).toBe(503)
  await expect.poll(() => attempts.length).toBe(2)
  expect(creates).toHaveLength(1)
  expect(attempts[1]).toBe(attempts[0])

  const branch = await holdRoute(
    page,
    /\/api\/vcs\?.*location%5Bdirectory%5D=C%3A%2FOpenCode%2FPreparedDestination%2F\.worktrees%2Fselected(?:&|$)/,
    { method: "GET" },
  )

  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  queue.controls.beforeSubmit = () => {
    arrived.resolve()

    return release.promise
  }

  delete queue.controls.submitAnswer

  try {
    await newSessionWorktree(page).click()
    await checkoutOption(page, linked).click()
    await branch.arrived
    await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(linked)
    const third = queueResponse()
    await view.editor.press("Enter")
    await arrived.promise
    branch.release()
    await expect(newSessionWorktree(page)).toHaveText("main")
    release.resolve()
    expect((await third).ok()).toBe(true)
  } finally {
    branch.release()
    release.resolve()
  }

  await expect.poll(() => queue.entries.length).toBe(1)
  expect(attempts).toEqual([creates[0]?.id, creates[0]?.id, creates[1]?.id])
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
      const linked = "/checkouts/second"
      const firstDraft = "draft_late_first"
      const secondDraft = "draft_late_second"
      const creates: unknown[] = []
      const prompts: { url: string; text: unknown }[] = []
      const interrupts: string[] = []
      page.on("request", (request) => {
        if (request.method() !== "POST") return
        const path = new URL(request.url()).pathname

        if (/^\/api\/session\/[^/]+\/interrupt$/.test(path)) interrupts.push(request.url())

        if (/^\/api\/session\/[^/]+\/prompt$/.test(path))
          prompts.push({ url: request.url(), text: request.postDataJSON().text })
      })
      await openDraft(page, {
        name: "LateAcknowledgement",
        draftID: firstDraft,
        worktrees: () => [{ directory: root }, { directory: linked }],
        seed: {
          tabs: [
            { draft: firstDraft, directory: root },
            { draft: secondDraft, directory: root },
          ],
          settings: { workspaces: { defaultDestination: "local" } },
        },
        onSessionCreate: (body) => {
          creates.push({ id: body.id, location: body.location })
        },
      })
      const first = await holdRoute(page, `${SERVER}/api/session`, { method: "POST" })

      const second = await holdRoute(page, /\/api\/fs\/list\?.*location%5Bdirectory%5D=%2Fcheckouts%2Fsecond(?:&|$)/, {
        method: "GET",
      })

      const firstText = "Captured first destination"
      const secondText = "Captured second destination"

      try {
        await editor(page).fill(firstText)
        await submit(page).click()
        const firstCreate = await first.arrived
        const firstID = firstCreate.postDataJSON().id
        expect(firstCreate.postDataJSON().location).toEqual({ directory: root })
        await expectPath(page, sessionHref(firstID))
        await draftTab(page, secondDraft).click()
        await expectPath(page, draftHref(secondDraft))
        await newSessionWorktree(page).click()
        await checkoutOption(page, linked).click()
        await expect(locationPath(page)).toHaveText(linked)
        await editor(page).fill(secondText)
        await submit(page).click()
        const check = await second.arrived
        const checked = new URL(check.url())
        expect(checked.origin).toBe(SERVER)
        expect(checked.searchParams.get("location[directory]")).toBe(linked)
        await expect(page.locator('[data-component="session-preparing"]')).toBeVisible()
        await expect(submit(page)).toHaveAccessibleName("Stop")
        const pending = new URL(page.url()).pathname
        expect(pending).toMatch(/\/ses_[^/]+$/)
        expect(pending).not.toBe(sessionHref(firstID))
        const firstPrompt = page.waitForResponse(`${SERVER}/api/session/${firstID}/prompt`)
        first.release()
        expect((await firstPrompt).ok()).toBe(true)
        await expectPath(page, pending)
        expect(creates).toEqual([{ id: firstID, location: { directory: root } }])
        expect(prompts).toEqual([{ url: `${SERVER}/api/session/${firstID}/prompt`, text: firstText }])

        if (cancel) {
          await submit(page).click()
          await expectPath(page, draftHref(secondDraft))
          await expect(submit(page)).toHaveAccessibleName("Send")
          await expect(editor(page)).toHaveText(secondText)
          await expect(locationPath(page)).toHaveText(linked)
        }

        second.release()
        expect((await check.response())?.ok()).toBe(true)

        if (cancel) await submit(page).click()
        await expect.poll(() => prompts.length).toBe(2)
        const secondPath = new URL(page.url()).pathname
        const secondID = secondPath.split("/").at(-1)
        expect(secondID).toMatch(/^ses_/)
        expect(secondPath === pending).toBe(!cancel)
        expect(secondID).not.toBe(firstID)
        expect(creates).toEqual([
          { id: firstID, location: { directory: root } },
          { id: secondID, location: { directory: linked } },
        ])
        expect(prompts).toEqual([
          { url: `${SERVER}/api/session/${firstID}/prompt`, text: firstText },
          { url: `${SERVER}/api/session/${secondID}/prompt`, text: secondText },
        ])
        expect(interrupts).toEqual([])
      } finally {
        first.release()
        second.release()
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
  ["queue", "default"],
  ["queue", "unset"],
] as const) {
  const stage = mode === "queue" ? "promotion preserves" : "the active Session accepts"
  test(`F015 ${stage} a newer selection (${mode}/${variant})`, async ({ page }) => {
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
      agents: ["build", "plan"].map((id) => {
        const agent = {
          id,
          name: id,
          mode: "primary",
          hidden: false,
          request: { settings: {}, headers: {}, body: {} },
          permissions: [],
        }

        return id === "plan" ? { ...agent, model: { id: "beta", providerID: "opencode", variant: "high" } } : agent
      }),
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
    const label = model.locator("bdi")
    await model.click()
    await page
      .getByRole("dialog", { name: "Select model" })
      .getByRole("button", { name: "Alpha Free", exact: true })
      .click()

    // Ordinary submissions have a text-only pending composer. Their controls mount on the live Session;
    // the deferred queue still exposes the draft controls before promotion.
    const admission = await holdRoute(
      page,
      mode === "queue" ? /\/api\/experimental\/queue(?:\?|$)/ : new RegExp(`/api/session/[^/]+/${mode}(?:\\?|$)`),
      { method: "POST" },
    )

    try {
      if (mode === "shell") await view.editor.press("!")
      const prefix = { command: "/review ", queue: "/queue ", prompt: "", shell: "" }[mode]
      await view.editor.fill(`${prefix}First uses captured Alpha`)
      await view.editor.press("Enter")
      const request = await admission.arrived
      expect(new URL(request.url()).origin).toBe(SERVER)

      if (mode === "queue") await expectPath(page, draftHref(view.draftID))

      if (mode !== "queue") {
        const sessionID = new URL(request.url()).pathname.split("/").at(-2)!
        expect(creates).toMatchObject([{ id: sessionID }])
        await expectPath(page, sessionHref(sessionID))
        const preview = page.locator('[data-component="session-preparing"]')
        await expect(preview.locator('[data-component="user-message"]')).toContainText("First uses captured Alpha")
        await expect(submit(page)).toHaveAccessibleName("Stop")
        await expect(label).toHaveCount(0)
        admission.release()
        expect((await request.response())?.ok()).toBe(true)
        await expect(page.locator('[data-component="session-preparing"]')).toHaveCount(0)
        await expectPath(page, sessionHref(sessionID))
        await expect(draftTab(page, view.draftID)).toHaveCount(0)
        await expect(label).toHaveText("Alpha")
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

      if (mode === "queue") {
        admission.release()
        expect((await request.response())?.ok()).toBe(true)
        await expect.poll(() => queue.entries.length).toBe(1)
        const sessionID = queue.entries[0]!.sessionID
        await expectPath(page, sessionHref(sessionID))
        await expect(page.locator('[data-component="session-preparing"]')).toHaveCount(0)
      }

      await expect(label).toHaveText("Beta")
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
      const beta = { modelID: "beta", providerID: "opencode" }
      const expectedModel = variant === "default" ? beta : { ...beta, variant: "high" }
      expect(prompts.at(-1)).toMatchObject({
        metadata: { agent: "plan", model: expectedModel },
        text: "Next uses the newer selection",
      })
      expect(prompts.at(-1)).toHaveProperty("metadata.model", expectedModel)

      if (mode === "prompt" && variant === "high") {
        await page.getByRole("button", { name: "Choose agent", exact: true }).click()
        await page.getByRole("menuitemradio", { name: "build", exact: true }).click()
        await expect(label).toHaveText("Alpha")
        await page.getByRole("button", { name: "Choose agent", exact: true }).click()
        await page.getByRole("menuitemradio", { name: "plan", exact: true }).click()
        await expect(label).toHaveText("Beta")
        await expect(page.getByRole("button", { name: "Choose model variant", exact: true })).toHaveText("high")
      }
    } finally {
      admission.release()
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

  const creation = await holdRoute(page, `${SERVER}/api/session`, { method: "POST" })

  try {
    await view.editor.fill("Send only this original text")
    await submit(page).click()
    const request = await creation.arrived
    expect(request.postDataJSON().location).toEqual({ directory: view.directory })
    const sessionID = request.postDataJSON().id
    await expectPath(page, sessionHref(sessionID))
    const preparing = page.locator('[data-component="session-preparing"]')
    await expect(preparing.getByText("Send only this original text", { exact: true })).toBeVisible()
    await editor(page).fill("Keep this newer follow-up unsent")
    const acknowledged = page.waitForResponse(`${SERVER}/api/session/${sessionID}/prompt`)
    creation.release()
    expect((await acknowledged).ok()).toBe(true)
    await expect(preparing).toHaveCount(0)
    await expect.poll(() => prompts).toEqual(["Send only this original text"])
    await expect(editor(page)).toHaveText("Keep this newer follow-up unsent")
  } finally {
    creation.release()
  }
})

for (const mode of ["prompt", "command", "shell"] as const) {
  test(`F015 stale ordinary ${mode} completion preserves the remounted draft`, async ({ page }) => {
    const remote = "http://f015-stale.test:4096"
    const remoteRoot = "/remote/f015-stale"
    const localRoot = "C:/OpenCode/StaleOrdinary"
    const otherDraft = "draft_stale_destination"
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
      draftID: "draft_stale_origin",
      seed: {
        tabs: [
          { draft: "draft_stale_origin", directory: localRoot },
          { draft: otherDraft, directory: localRoot },
        ],
        settings: { workspaces: { defaultDestination: "local" } },
      },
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

    const creation = await holdRoute(page, `${SERVER}/api/session`, { method: "POST" })

    try {
      if (mode === "shell") await view.editor.press("!")
      await view.editor.fill(mode === "command" ? "/review captured" : "Captured on the original server")
      await view.editor.press("Enter")
      const request = await creation.arrived
      const sessionID = request.postDataJSON().id
      await expectPath(page, sessionHref(sessionID))
      await draftTab(page, otherDraft).click()
      await expectPath(page, draftHref(otherDraft))
      await selectRemoteCheckout(page, remoteRoot)
      await expect(page.getByRole("button", { name: "Add images and files", exact: true })).toBeEnabled()
      const newer = "Keep newer text on the second server"
      await editor(page).fill(newer)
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
      const target = `${SERVER}/api/session/${sessionID}/${mode}`
      const finished = page.waitForResponse(target)
      creation.release()
      expect((await finished).ok()).toBe(mode !== "command")

      if (mode === "command") await expect(page.getByText("Failed to send command", { exact: true })).toBeVisible()
      await expectPath(page, draftHref(otherDraft))
      await expect(locationPath(page)).toHaveText(remoteRoot)
      await expect(editor(page)).toHaveJSProperty("innerText", newer)
      await expect(attachment).toBeVisible()
      await expect(page.getByRole("button", { name: "Test Free", exact: true })).toBeVisible()
      expect(foreign).toEqual([])
      expect(creates).toEqual([{ id: sessionID, location: { directory: view.directory } }])
      expect(requests).toEqual([
        {
          server: SERVER,
          path: `/api/session/${sessionID}/${mode}`,
          body: expect.objectContaining(
            {
              command: { name: "review", text: "captured" },
              shell: { command: "Captured on the original server" },
              prompt: { text: "Captured on the original server" },
            }[mode],
          ),
        },
      ])
    } finally {
      creation.release()
    }
  })
}

test("the workspace selector requires reconfirmation after inventory removal and accepts explicit Local", async ({ page }) => {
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
  const inventoryURL = `${SERVER}/api/worktree?projectID=${view.projectID}`

  await newSessionWorktree(page).click()
  await checkoutOption(page, removed).click()
  await expect(path).toHaveText(removed)
  await expect(screen.getByText("branch-removed", { exact: true })).toBeVisible()
  await view.editor.fill("Use Local after inventory recovery")

  const cached = page.waitForResponse(
    (response) => response.url() === inventoryURL && response.request().method() === "GET",
  )

  await view.push([
    { id: "evt_inventory_cached", created: T0, type: "worktree.updated", data: { projectID: view.projectID } },
  ])
  const cachedResponse = await cached
  expect(cachedResponse.ok()).toBe(true)
  expect(await cachedResponse.json()).toEqual(inventory)
  inventory.splice(1, 1, { directory: added, strategy: "git" })
  const refresh = await holdRoute(page, inventoryURL, { method: "GET" })

  try {
    await view.push([
      { id: "evt_inventory_recovery", created: T0 + 1, type: "worktree.updated", data: { projectID: view.projectID } },
    ])
    const request = await refresh.arrived
    await expect(path).toHaveText(removed)
    await expect(view.editor).toBeEditable()
    refresh.release()
    const returned = await request.response()
    expect(returned?.ok()).toBe(true)
    expect(await returned?.json()).toEqual(inventory)
  } finally {
    refresh.release()
  }

  await expect(newSessionWorktree(page)).toHaveText("Choose destination again")
  await expect(path).toHaveText(removed)
  await submit(page).click()
  await expect(checkoutOption(page, added)).toBeVisible()
  await expect(checkoutOption(page, removed)).toHaveCount(0)
  expect(locations).toEqual([])
  await checkoutOption(page, root).click()
  await expect(path).toHaveText(root)
  await expect(screen.getByText("main", { exact: true })).toBeVisible()

  const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))
  const cycle = `${modifier}+Alt+KeyL`

  await view.editor.press(cycle)
  await expect(newSessionBaseBranch(page)).toHaveText("from main")
  await expect(path).toHaveCount(0)
  await view.editor.press(cycle)
  await expect(newSessionWorktree(page)).toHaveText("main")
  await expect(path).toHaveText(root)

  await newSessionWorktree(page).click()
  await expect(checkoutOption(page, removed)).toHaveCount(0)
  await checkoutOption(page, added).click()
  await expect(path).toHaveText(added)
  await expect(screen.getByText("branch-added", { exact: true })).toBeVisible()
  await newSessionWorktree(page).click()
  await checkoutOption(page, root).click()
  await expect(newSessionWorktree(page)).toHaveText("main")
  await expect(view.editor).toBeEditable()
  await expect(view.editor).toHaveJSProperty("innerText", "Use Local after inventory recovery")
  await submit(page).click()
  await expect.poll(() => locations).toEqual([{ directory: root }])
  await expect.poll(() => prompts).toEqual(["Use Local after inventory recovery"])
})

test("a created session retains its worktree when a later draft selects another", async ({ page }) => {
  const root = "C:/OpenCode/SessionDestination"
  const first = `${root}/.worktrees/first`
  const second = `${root}/.worktrees/second`
  const prompts: { sessionID: string; text: unknown }[] = []

  const view = await openDraft(page, {
    name: "SessionDestination",
    worktrees: () => [{ directory: root }, { directory: first }, { directory: second }],
    onPrompt: (input) => {
      prompts.push({ sessionID: input.sessionID, text: input.body.text })
    },
  })

  await newSessionWorktree(page).click()
  await checkoutOption(page, first).click()
  const firstID = await submitAtCheckout(page, SERVER, first, "Start in first")
  await page.getByLabel("New session", { exact: true }).click()
  await expect(view.editor).toBeEditable()
  await newSessionWorktree(page).click()
  await checkoutOption(page, second).click()
  const secondID = await submitAtCheckout(page, SERVER, second, "Start in second")
  expect(secondID).not.toBe(firstID)

  await tabLink(page, firstID).click()
  await expectPath(page, sessionHref(firstID))
  await expect(view.editor).toBeEditable()
  await view.editor.fill("Continue in first")

  const continued = page.waitForResponse(
    (response) =>
      response.url() === `${SERVER}/api/session/${firstID}/prompt` && response.request().method() === "POST",
  )

  await submit(page).click()

  const response = await continued
  expect(response.ok()).toBe(true)
  expect(response.request().postDataJSON().text).toBe("Continue in first")
  expect(prompts).toEqual([
    { sessionID: firstID, text: "Start in first" },
    { sessionID: secondID, text: "Start in second" },
    { sessionID: firstID, text: "Continue in first" },
  ])
  expect(view.sessions.find((session) => session.id === firstID)).toMatchObject({ location: { directory: first } })
  expect(view.sessions.find((session) => session.id === secondID)).toMatchObject({ location: { directory: second } })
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

  const query = new URLSearchParams({ "location[directory]": linked })
  const late = await holdRoute(page, `${SERVER}/api/vcs?${query}`, { method: "GET" })

  try {
    await expect(newSessionWorktree(page)).toHaveText("local-branch")
    await newSessionWorktree(page).click()
    await checkoutOption(page, linked).click()
    const request = await late.arrived
    await expect(locationPath(page)).toHaveText(linked)
    await newSessionWorktree(page).click()
    await checkoutOption(page, root).click()
    await expect(locationPath(page)).toHaveText(root)
    late.release()
    const returned = await request.response()
    expect(returned?.ok()).toBe(true)
    expect((await returned?.json()).data.branch).toEqual({ current: "old-branch", default: "main" })
    await expect(locationPath(page)).toHaveText(root)
    await expect(newSessionWorktree(page)).toHaveText("local-branch")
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
    vcs: (directory) => ({ current: directory === existing ? "existing-branch" : "", default: "main" }),
    worktrees: () => [{ directory: root }, { directory: existing }],
  })

  await expect(newSessionWorktree(page)).toHaveText("No branch")
  await page.setViewportSize({ width: 390, height: 844 })
  await newSessionWorktree(page).click()
  await checkoutOption(page, existing).click()
  await expect(newSessionWorktree(page)).toHaveText("existing-branch")
  await expect(view.editor).toBeEditable()
  await page.setViewportSize({ width: 1280, height: 900 })
  await expect(locationPath(page)).toHaveText(existing)
})

test("the workspace selector remembers destination kind across new drafts and reload", async ({ page }) => {
  const root = "C:/OpenCode/RememberedWorkspace"
  const existing = `${root}/.worktrees/remembered`

  const view = await openDraft(page, {
    name: "RememberedWorkspace",
    vcs: { current: "main", default: "main" },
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
  await expect(newSessionBaseBranch(page)).toHaveText("from main")
  const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))
  await view.editor.press(`${modifier}+Alt+KeyO`)
  await page.getByRole("option", { name: /RememberedWorkspace main C:/ }).click()
  await expect(newSessionWorktree(page)).toHaveText("main")

  const workspaceDraft = new URL(page.url()).searchParams.get("draftId")

  await view.editor.fill("Keep the Local draft")
  await page.getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL((url) => {
    const next = url.searchParams.get("draftId")

    return !!next && next !== workspaceDraft
  })
  await expect(view.editor).toBeEditable()
  await expect(view.editor).toBeEmpty()
  await expect(newSessionWorktree(page)).toHaveText("main")
})

test("the branch shortcut chooses a base branch and stays inactive on the main checkout", async ({ page }) => {
  const view = await openNamedDraft(page, {
    name: "BranchShortcut",
    vcs: { default: "dev" },
    branches: () => ["dev", "release/base"],
  })

  const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))

  const shortcut = `${modifier}+Alt+KeyB`

  const base = newSessionBaseBranch(page)

  const search = page.getByRole("combobox", { name: "Search branches", exact: true })

  await expect(base).toHaveAccessibleName("Choose base branch")
  await base.hover()
  await expect(page.getByRole("tooltip")).toContainText(/Choose worktree.*Choose base branch/)
  await expect(page.getByRole("tooltip").locator('[data-component="keybind-v2"]')).toHaveText([/O$/, /B$/])
  await expect(view.editor).toBeFocused()
  await view.editor.press(shortcut)
  await expect(search).toBeFocused()
  await search.fill("release/base")
  await expect(page.getByRole("option")).toHaveText(["release/base"])
  await search.press("Enter")
  await expect(base).toHaveText("from release/base")
  await expect(view.editor).toBeFocused()

  await view.editor.press(shortcut)
  await expect(search).toBeFocused()
  await search.press(shortcut)
  await expect(search).toHaveCount(0)
  await expect(view.editor).toBeFocused()

  await base.click()
  await page.getByRole("option", { name: "Use main checkout", exact: true }).click()
  await expect(newSessionWorktree(page)).toHaveText("No branch")
  await view.editor.press(shortcut)
  await expect(search).toHaveCount(0)
  await expect(view.editor).toBeFocused()
})

test("a pending branch picker can be dismissed before its results arrive", async ({ page }) => {
  const listed = Promise.withResolvers<string[]>()

  const view = await openNamedDraft(page, {
    name: "BranchDismiss",
    branches: () => listed.promise,
  })

  const base = newSessionBaseBranch(page)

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
  listed.resolve(["main", "origin/dev"])
  await expect(base).toHaveAttribute("aria-busy", "false")
  await expect(search).toHaveCount(0)
  await base.click()
  await expect(search).toBeFocused()
  await expect(page.getByRole("option")).toHaveText([/^Use main checkout/, "main", "origin/dev"])
})

test("reopening the branch picker shows branches created since it last opened", async ({ page }) => {
  let created = false

  await openNamedDraft(page, {
    name: "BranchRefresh",
    branches: () => (created ? ["main", "feature/new"] : ["main"]),
  })

  const base = newSessionBaseBranch(page)
  await base.click()
  await expect(page.getByRole("option")).toHaveText([/^Use main checkout/, "main"])
  await base.click()
  await expect(page.getByRole("combobox", { name: "Search branches", exact: true })).toHaveCount(0)
  created = true
  await base.click()
  await expect(page.getByRole("option")).toHaveText([/^Use main checkout/, "main", "feature/new"])
})

test("branch search keeps results on screen while a query is pending", async ({ page }) => {
  const held = Promise.withResolvers<string[]>()

  await openNamedDraft(page, {
    name: "BranchPending",
    branches: (input) => (input.search ? held.promise : ["release/base", "release/next", "timeline-quotes"]),
  })

  await newSessionBaseBranch(page).click()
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
  await search.fill("")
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
  await openNamedDraft(page, {
    name: "BranchEmptyHeight",
    branches: () => [],
  })

  await newSessionBaseBranch(page).click()
  await expect(page.getByRole("option")).toHaveText([/^Use main checkout/])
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

  await openNamedDraft(page, {
    name: "BranchBackspace",
    branches: (input) => {
      if (input.search === "clo") return broader.promise

      if (input.search) return closed

      return [...closed, "origin/cloudflare-run-images", "origin/cloudflare-run-functions"]
    },
  })

  await newSessionBaseBranch(page).click()
  const search = page.getByRole("combobox", { name: "Search branches", exact: true })

  const options = page.getByRole("option")
  await expect(options).toHaveCount(7)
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
  const mock = await openNamedDraft(page, { ...pendingDraft, createdSessionTitle: "" })
  const label = page.locator('[data-titlebar-tab-slot][data-active="true"] [data-titlebar-tab-title]')
  await expect(label).toHaveText("New session")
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

test("a variant picked on a worktree draft stays with the session it starts, even while another tab is open", async ({
  page,
}) => {
  const mock = await openNamedDraft(page, {
    ...pendingDraft,
    provider: provider({ id: "pending-model", name: "Pending Model", variants: { balanced: {}, high: {} } }),
  })

  const composer = page.locator('[data-component="composer"]')
  const variant = composer.getByRole("button", { name: "Choose model variant", exact: true })

  // The Default variant control shows only while the pointer is over the composer.
  await composer.hover()
  await variant.click()
  await page.getByRole("menuitemradio", { name: "high", exact: true }).click()
  await expect(variant).toHaveText("high")
  const pending = await submitPending(page, mock)

  // The session starts while another tab shows, so nothing shows the worktree when its selection is handed over.
  await tabLink(page, otherID).click()
  await expectPath(page, sessionHref(otherID))
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })
  await expect.poll(() => mock.prompts.map((prompt) => prompt.sessionID)).toEqual([pending.sessionID])
  expect(mock.creates).toEqual([
    expect.objectContaining({
      id: pending.sessionID,
      location: { directory: workspace },
      model: expect.objectContaining({ id: "pending-model", variant: "high" }),
    }),
  ])

  await tabLink(page, pending.sessionID).click()
  await expect(page).toHaveURL(pending.url)
  await expect(pending.message.locator('[data-slot="user-message-text"]')).toHaveText(text)
  await expect(variant).toHaveText("high")
  await page.reload()
  await expect(composer.locator('[data-action="composer-model"]')).toHaveText("Pending ModelFree")
  await expect(variant).toHaveText("high")
})

test("a pending worktree session keeps Session as its mobile title until the generated title arrives", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const mock = await openNamedDraft(page, { ...pendingDraft, createdSessionTitle: "" })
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

test("the title and folded message stay stable through worktree creation", async ({ page }) => {
  const mock = await openNamedDraft(page, {
    ...pendingDraft,
    seed: { settings: { general: { foldUserMessages: true } } },
  })

  const wrappedPrompt = `${text} `.repeat(35).trimEnd()

  const [firstHeight, pending] = await Promise.all([
    page.waitForFunction(() => {
      const message = document.querySelector('[data-component="session-preparing"] [data-component="user-message"]')

      if (message?.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) {
        return message.getBoundingClientRect().height
      }
    }),
    submitPending(page, mock, wrappedPrompt),
  ])

  const readMore = pending.message.getByRole("button", { name: "Read more", expanded: false })
  await expect(readMore).toBeVisible()
  await draftFollowUp(page)
  await editor(page).evaluate((element) => getSelection()!.collapse(element, 0))
  const title = page.locator("[data-session-title]").getByRole("heading", { level: 1 })
  const before = await title.boundingBox()
  const messageBefore = await pending.message.boundingBox()
  expect(await firstHeight.jsonValue()).toBe(messageBefore?.height)

  // Observe painted frames during the handoff, without using frame counts to wait for readiness.
  const observation = await page.evaluateHandle(() => {
    const frames: { title: string | null; messageHeight: number | null; spinner: boolean; draft: string | null }[] = []
    let frame = 0

    const visible = (element: Element | null) =>
      !!element?.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })

    const sample = () => {
      const title = document.querySelector<HTMLElement>("[data-session-title] h1")

      const message = document.querySelector('[data-component="user-message"]')

      const editor = document.querySelector('[data-component="composer-editor"]')
      frames.push({
        title: visible(title) ? title!.textContent : null,
        messageHeight: visible(message) ? message!.getBoundingClientRect().height : null,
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
  await expect(pending.message.locator('[data-slot="user-message-fold"]')).toHaveText(wrappedPrompt)
  await expect(readMore).toBeVisible()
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
        frame.messageHeight !== messageBefore?.height ||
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

test("the created session's composer keeps focus and a caret placed mid-draft", async ({ page }) => {
  const mock = await openNamedDraft(page, pendingDraft)
  const pending = await submitPending(page, mock)
  await draftFollowUp(page)
  // The start of the second line: not where focusing the editor alone would put the caret.
  await editor(page).press("ControlOrMeta+End")
  await editor(page).press("Home")
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })

  await expect(page.locator("[data-session-title]").getByRole("heading", { level: 1 })).toHaveText(
    "Created workspace session",
  )
  await expect(pending.shimmer).toHaveCount(0)
  await expect(editor(page)).toHaveText(followUp)
  await expect(editor(page)).toBeFocused()
  // Types into whatever holds focus, without focusing the editor again.
  await page.keyboard.type("Also: ")
  await expect(editor(page)).toHaveText(followUp.replace("\n", "\nAlso: "))
})

test("a user who leaves the pending composer keeps focus there once the session is created", async ({ page }) => {
  const mock = await openNamedDraft(page, pendingDraft)
  const pending = await submitPending(page, mock)
  await draftFollowUp(page)
  await pending.shimmer.click()
  await expect(editor(page)).not.toBeFocused()
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })

  await expect(page.locator("[data-session-title]").getByRole("heading", { level: 1 })).toHaveText(
    "Created workspace session",
  )
  await expect(pending.shimmer).toHaveCount(0)
  await expect(editor(page)).toHaveText(followUp)
  await expect(submit(page)).toBeEnabled()
  await expect(editor(page)).not.toBeFocused()
  await expect.poll(() => mock.calls).toEqual(["worktree", "session", "prompt"])
  await expect(editor(page)).not.toBeFocused()
})

for (const row of [
  { failure: "worktree", followUp: true, calls: ["worktree"] },
  { failure: "session", followUp: true, calls: ["worktree", "session"] },
  { failure: "prompt", followUp: true, calls: ["worktree", "session", "prompt", "prompt"] },
  { failure: "worktree", followUp: false, calls: ["worktree"] },
]) {
  test(`a ${row.failure} failure restores the draft (follow-up: ${row.followUp})`, async ({ page }) => {
    const mock = await openNamedDraft(page, {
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
    await expect(newSessionBaseBranch(page)).toHaveText("from main")
    await expect(pending.message).toHaveCount(0)
    await expect(tabLink(page, pending.sessionID)).toHaveCount(0)
    expect(mock.creates).toEqual([])
  })
}

test("F015 Stop prevents late preparation dispatch and removes only its acknowledged new worktree", async ({
  page,
}) => {
  const removals: unknown[] = []

  const mock = await openNamedDraft(page, {
    ...pendingDraft,
    worktrees: [{ directory }, { directory: "/checkouts/already-owned" }],
    onWorktreeRemove: (input) => {
      removals.push(input)
    },
  })

  const pending = await submitPending(page, mock)

  const cleanup = page.waitForResponse(
    (response) => response.url() === `${SERVER}/api/worktree` && response.request().method() === "DELETE",
  )

  await submit(page).click()
  await expectPath(page, draftHref(draftID))
  await expect(editor(page)).toHaveText(text)
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })
  const removed = await cleanup
  expect(removed.status()).toBe(204)
  expect(removed.request().postDataJSON()).toEqual({ projectID, directory: workspace, force: false })
  expect(removals).toEqual([{ projectID, directory: workspace, force: false }])
  await expect(tabLink(page, pending.sessionID)).toHaveCount(0)
  expect(mock.calls).toEqual(["worktree"])
  expect(mock.creates).toEqual([])
  expect(mock.prompts).toEqual([])
})

test("F015 Stop after prompt acknowledgement interrupts only the admitted Session without replay", async ({ page }) => {
  const interrupts: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && /^\/api\/session\/[^/]+\/interrupt$/.test(new URL(request.url()).pathname))
      interrupts.push(request.url())
  })
  const running: Record<string, { type: string }> = {}
  const mock = await openNamedDraft(page, { ...pendingDraft, sessionStatus: () => running })
  const pending = await submitPending(page, mock)
  const acknowledged = page.waitForResponse(`${SERVER}/api/session/${pending.sessionID}/prompt`)
  mock.worktree.resolve({ status: 200, json: { directory: workspace } })
  const receipt = await acknowledged
  expect(receipt.ok()).toBe(true)
  expect(receipt.request().postDataJSON()).toMatchObject({ id: pending.messageID, text })
  await expect(pending.shimmer).toHaveCount(0)
  await expect(editor(page)).toBeEditable()
  await expect(editor(page)).toHaveText("")
  running[pending.sessionID] = { type: "running" }
  await mock.push([
    {
      id: "evt_f015_admitted_running",
      created: T0 + 1,
      type: "session.execution.started",
      durable: { aggregateID: pending.sessionID, seq: 1, version: 1 },
      location: { directory: workspace },
      data: { sessionID: pending.sessionID },
    },
  ])
  await expect(submit(page)).toHaveAccessibleName("Stop")
  const target = `${SERVER}/api/session/${pending.sessionID}/interrupt?resume=true`
  const stopped = page.waitForResponse(target)
  await submit(page).click()
  const answer = await stopped
  expect(answer.request().method()).toBe("POST")
  expect(await answer.json()).toEqual({ interrupted: true })
  expect(interrupts).toEqual([target])
  expect(mock.calls).toEqual(["worktree", "session", "prompt"])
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
  const admissions: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/experimental/queue")
      admissions.push(request.url())
  })
  const mock = await openNamedDraft(page, { ...pendingDraft, queue: queue.handle })
  await editor(page).fill("/queue Captured on the first server")
  await editor(page).press("Enter")
  await expect.poll(() => mock.worktreeRequests.length).toBe(1)
  expect(mock.worktreeRequests.map(({ url, body }) => [url.origin, body.projectID])).toEqual([[SERVER, projectID]])
  await selectRemoteCheckout(page, remoteRoot)
  await editor(page).fill("Keep the second-server draft")
  const requested = `${SERVER}/api/experimental/queue`

  const acknowledged = page.waitForResponse(
    (response) => response.url() === requested && response.request().method() === "POST",
  )

  mock.worktree.resolve({ status: 200, json: { directory: workspace } })
  const response = await acknowledged
  expect(response.ok()).toBe(true)
  const admitted = await response.json()
  const sessionID = admitted.data.sessionID
  expect(sessionID).toMatch(/^ses_/)
  const body = response.request().postDataJSON()
  expect(body.scope).toEqual({ sessionID, projectID, directory: workspace })
  expect(body.input).toMatchObject({
    payload: { kind: "prompt", text: "Captured on the first server" },
  })
  expect(admissions).toEqual([requested])
  expect(mock.creates).toMatchObject([{ id: sessionID, location: { directory: workspace } }])
  expect(mock.calls).toEqual(["worktree", "session"])
  expect(foreign).toEqual([])
  await expectPath(page, draftHref(draftID))
  await expect(locationPath(page)).toHaveText(remoteRoot)
  await expect(editor(page)).toHaveText("Keep the second-server draft")
  const remoteID = await submitAtCheckout(page, remote, remoteRoot, "Keep the second-server draft")
  expect(remoteID).not.toBe(sessionID)
  expect(foreign).toEqual([
    expect.objectContaining({ id: remoteID, location: { directory: remoteRoot } }),
    { sessionID: remoteID, body: expect.objectContaining({ text: "Keep the second-server draft" }) },
  ])
  expect(admissions).toEqual([requested])
  expect(mock.calls).toEqual(["worktree", "session", "session", "prompt"])
})

test("a late inventory from the old server cannot retarget the new server draft", async ({ page }) => {
  const remote = "http://f019-other.test:4096"
  const remoteRoot = "/remote/f019-other"
  await mockRemoteServer(page, {
    server: remote,
    name: "f019-other",
    directory: remoteRoot,
    project: project({ id: "proj_f019_other", directory: remoteRoot, name: "OtherProject" }),
    provider: provider(),
  })
  const localRoot = "C:/OpenCode/OldServerInventory"
  const localWorktrees = [{ directory: localRoot }, { directory: `${localRoot}/.worktrees/local-only` }]
  const localCreates: unknown[] = []

  const view = await openDraft(page, {
    name: "OldServerInventory",
    worktrees: () => localWorktrees,
    onSessionCreate: (body) => {
      localCreates.push(body.location)
    },
  })

  const late = await holdRoute(page, `${SERVER}/api/worktree?projectID=${view.projectID}`, { method: "GET" })

  try {
    await view.push([
      { id: "evt_old_server_inventory", created: T0, type: "worktree.updated", data: { projectID: view.projectID } },
    ])
    const request = await late.arrived
    await selectRemoteCheckout(page, remoteRoot)
    late.release()
    const returned = await request.response()
    expect(returned?.ok()).toBe(true)
    expect(await returned?.json()).toEqual(localWorktrees)
    await submitAtCheckout(page, remote, remoteRoot, "Use the second server")
    expect(localCreates).toEqual([])
  } finally {
    late.release()
  }
})

async function selectRemoteCheckout(page: Page, directory: string) {
  await newSessionLocation(page).click()
  await page
    .getByRole("dialog")
    .getByRole("option", { name: /^Other projects/ })
    .click()
  await checkoutOption(page, directory).getByRole("button", { name: "Worktrees", exact: true }).click()
  await checkoutOption(page, directory).click()
  await expect(locationPath(page)).toHaveText(directory)
  await expect(editor(page)).toBeEditable()
}

async function submitAtCheckout(page: Page, server: string, directory: string, text: string) {
  await expect(locationPath(page)).toHaveText(directory)
  await editor(page).fill(text)

  const created = page.waitForResponse(
    (response) => response.url() === `${server}/api/session` && response.request().method() === "POST",
  )

  const prompted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      /^\/api\/session\/[^/]+\/prompt$/.test(new URL(response.url()).pathname),
  )

  await submit(page).click()

  const creation = await created
  expect(creation.ok()).toBe(true)
  const body = creation.request().postDataJSON()
  const sessionID: string = body.id

  expect(sessionID).toMatch(/^ses_/)
  expect(body.location).toEqual({ directory })
  const record = (await creation.json()).data
  expect(record.id).toBe(sessionID)
  expect(record.location).toEqual({ directory })

  const admission = await prompted
  expect(admission.url()).toBe(`${server}/api/session/${sessionID}/prompt`)
  expect(admission.ok()).toBe(true)
  expect(admission.request().postDataJSON().text).toBe(text)
  const receipt = (await admission.json()).data
  expect(receipt.sessionID).toBe(sessionID)
  expect(receipt.payload.text).toBe(text)
  await expectPath(page, sessionHref(sessionID, server))

  return sessionID
}

test("retains the draft and reuses the created workspace after session creation fails", async ({ page }) => {
  const mock = await openNamedDraft(page, { ...pendingDraft, onSessionCreate: failFirstCreate })
  const pending = await submitPending(page, mock)

  mock.worktree.resolve({ status: 200, json: { directory: workspace } })

  await expectPath(page, draftHref(draftID))
  await expect(page.getByText("Failed to create session", { exact: true })).toBeVisible()
  await expect(editor(page)).toHaveText(text)
  await expect(submit(page)).toBeEnabled()
  await expect(page.locator('[data-slot="new-session-location-path"]')).toHaveText(workspace)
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

test("keeps the draft on the main checkout when session creation fails, then retries from it", async ({ page }) => {
  const creates: string[] = []

  const view = await openDraft(page, {
    ...pendingDraft,
    onSessionCreate: (body, attempt) => {
      creates.push(String(body.id))

      return failFirstCreate(body, attempt)
    },
  })

  await view.editor.fill(text)
  await submit(page).click()

  await expect(page.getByText("Failed to create session", { exact: true })).toBeVisible()
  await expectPath(page, draftHref(draftID))
  await expect(view.editor).toHaveText(text)
  await expect(submit(page)).toBeEnabled()
  expect(creates).toHaveLength(1)
  await expect(tabLink(page, creates[0]!)).toHaveCount(0)
  await expect(page.locator('[data-component="user-message"]')).toHaveCount(0)

  await submit(page).click()

  await expect.poll(() => creates.length).toBe(2)
  await expectPath(page, sessionHref(creates[1]!))
  await expect(page.locator('[data-component="user-message"] [data-slot="user-message-text"]')).toHaveText(text)
})

// Before, a create whose response stalled left the pending tab on "Starting session" with the prompt locked.
test("a stalled session create returns to the draft, and the Session it creates later is deleted unused", async ({
  page,
}) => {
  const held = Promise.withResolvers<void>()
  const creates: string[] = []
  const prompts: string[] = []
  await page.clock.install()

  const view = await openDraft(page, {
    ...pendingDraft,
    onPrompt: (prompt) => void prompts.push(prompt.sessionID),
    onSessionCreate: async (body, attempt) => {
      creates.push(String(body.id))

      if (attempt === 1) await held.promise
    },
  })

  await view.editor.fill(text)
  await submit(page).click()
  await expect.poll(() => creates.length).toBe(1)
  const stalled = creates[0]!
  await expectPath(page, sessionHref(stalled))
  await expect(page.locator('[data-component="session-preparing"]').getByRole("status")).toContainText(
    "Starting session",
  )

  // The create phase's time limit, below the request queue's 60 s wait for response headers.
  await page.clock.fastForward(30_000)

  await expectPath(page, draftHref(draftID))
  await expect(page.getByText("Failed to create session", { exact: true })).toBeVisible()
  await expect(
    page.getByText("The server took too long to respond. Send again to retry.", { exact: true }),
  ).toBeVisible()
  await expect(view.editor).toHaveText(text)
  await expect(submit(page)).toBeEnabled()
  await expect(tabLink(page, stalled)).toHaveCount(0)

  const removed = page.waitForRequest(
    (request) => request.method() === "DELETE" && new URL(request.url()).pathname === `/api/session/${stalled}`,
  )

  held.resolve()
  await removed

  await submit(page).click()

  await expect.poll(() => creates.length).toBe(2)
  await expect.poll(() => prompts).toEqual([creates[1]])
  await expectPath(page, sessionHref(creates[1]!))
  await expect(page.locator('[data-component="user-message"] [data-slot="user-message-text"]')).toHaveText(text)
})

test("a new session's first prompt stays once its missed admission echo resyncs the session", async ({ page }) => {
  const messages: SessionMessageInfo[] = []
  const created: string[] = []

  // The mock admits the prompt without its session.inbox.enqueued echo.
  const view = await openDraft(page, {
    ...pendingDraft,
    pageMessages: () => ({ items: messages }),
    onSessionCreate: (body) => void created.push(String(body.id)),
    seed: { settings: { general: { timelineDetail: timelinePresets[0].value } } },
  })

  await view.editor.fill(text)
  await submit(page).click()
  await expect.poll(() => created).toHaveLength(1)
  const sessionID = created[0]!
  await expectPath(page, sessionHref(sessionID))
  const prompt = page.locator('[data-component="user-message"] [data-slot="user-message-text"]')
  await expect(prompt).toHaveText([text])

  // Another client switches the agent. Only its own notice shows: the admitted prompt no longer projects one.
  messages.push({
    id: "msg_first_agent_plan",
    type: "agent-switched",
    agent: "plan",
    previous: "build",
    time: { created: T0 },
  })
  await view.push([
    {
      id: "evt_first_agent_plan",
      type: "session.agent.selected",
      created: T0,
      durable: { aggregateID: sessionID, seq: 1, version: 1 },
      data: { sessionID, agent: "plan" },
    },
  ])
  await expect(page.locator('[data-slot="session-timeline-notice"]')).toHaveText([/^Agent changed\s*Build → Plan$/])
  await expect(prompt).toHaveText([text])
})

test("restores the draft after closing and revisiting a pending session that fails", async ({ page }) => {
  const mock = await openNamedDraft(page, pendingDraft)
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
  await expect(newSessionBaseBranch(page)).toHaveText("from main")
  await expect(page.locator(`[data-titlebar-tab-link][href="${draftHref(draftID)}"]`)).toHaveCount(1)
  await expect(tab).toHaveCount(0)
  await expect(pending.message).toHaveCount(0)
  expect(mock.calls).toEqual(["worktree"])
  expect(mock.creates).toEqual([])
  expect(mock.prompts).toEqual([])
})

test("executes a selected slash command after creating its worktree", async ({ page }) => {
  const commands: { sessionID: string; body: unknown }[] = []

  const mock = await openNamedDraft(page, {
    ...pendingDraft,
    commands: [{ name: "review", description: "Review changes" }],
    onCommand: (input) => commands.push(input),
  })

  const expanded =
    "Review the latest commit for correctness and regressions. Check the relevant tests and report actionable findings."

  await editor(page).fill("/review")
  const suggestion = page.getByRole("option", { name: "/review Review changes", exact: true })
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
    vcs: { current: "apollo-release", default: "main" },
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
  const heading = dialog.getByText("Run session in", { exact: true })
  const back = dialog.getByRole("button", { name: "Back to projects", exact: true })
  const leading = dialog.locator("[data-slot='text-input-v2-leading-icon']")
  const input = dialog.locator("[data-slot='text-input-v2-input']")
  const addedNames = ["opencode", "opencodeapollo"]
  const addedPaths = ["C:/work/opencode", "/home/dax/opencode"]
  // Added directories keep their explicit order, not inventory activity order.
  await expect(names).toHaveText(addedNames)
  await expect(paths).toHaveText(addedPaths)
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

  // The picker shares the palette's full-width search, 32px rows, and single-line titles.
  await expect(options.nth(0)).toHaveCSS("height", "32px")
  await expect(dialog.locator(".palette-menu-search [data-component='text-input-v2']")).toHaveCSS("height", "28px")
  await expect(dialog.locator(".new-session-location-hints")).toHaveCount(0)
  await expect(dialog.locator("..")).toHaveCSS("width", "680px")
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

  await expect(back).toHaveCount(0)
  const leadingBox = await leading.boundingBox()
  const inputBox = await input.boundingBox()
  await others.click()
  await expect(names).toHaveText(["console", "sstapollo"])
  await expect(heading).toHaveCount(0)
  await expect(back).toBeVisible()
  await expect(search).toHaveAttribute("placeholder", "Search other projects")
  expect(await leading.boundingBox()).toEqual(leadingBox)
  expect(await input.boundingBox()).toEqual(inputBox)
  await back.click()
  await expect(names).toHaveText(addedNames)
  await expect(search).toBeFocused()
  await others.click()
  await expect(names).toHaveText(["console", "sstapollo"])
  await search.fill("no-project-matches")
  await expect(options).toHaveCount(0)
  await search.fill("")
  await expect(names).toHaveText(["console", "sstapollo"])
  await search.press("ArrowLeft")
  await expect(names).toHaveText(addedNames)
  await search.press("ArrowRight")
  await expect(names).toHaveText(["console", "sstapollo"])
  await search.press("Backspace")
  await search.press("Enter")
  await expect(names).toHaveText(["console", "sstapollo"])
  await search.press("Escape")
  await expect(names).toHaveText(addedNames)

  await search.fill("apollo")
  await expect(names).toHaveText(["opencodeapollo", "sstapollo"])
  await expect(dialog.locator(".command-palette-group-title")).toHaveText("Other projects")

  // The worktree step keeps the project's avatar and server tag in its main-checkout row.
  await search.fill("opencode")
  await expect(paths).toHaveText(addedPaths)
  await search.press("ArrowDown")
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press("ArrowRight")
  // The worktree step has no "Add project".
  await expect(add).toHaveCount(0)
  await expect(heading).toBeVisible()
  await expect(back).toBeVisible()
  await expect(options.nth(0).locator('[data-component="tag"]')).toHaveText("apollo")
  await expect(dialog.getByRole("option", { selected: true })).toHaveCount(0)
  await search.fill("apollo-release")
  await expect(options).toHaveText([/opencode.*apollo-release.*\/home\/dax\/opencode/])
  await search.fill("")
  await expect(options.locator(".command-palette-title")).toHaveText(["opencode", "New worktree", "opencode-beta"])
  await expect(dialog.getByRole("separator")).toHaveCount(1)
  await search.fill("opencode-beta")
  await expect(options).toHaveCount(1)
  await expect(dialog.getByRole("separator")).toHaveCount(0)
  await search.fill("no-worktree-matches")
  await expect(options).toHaveCount(0)
  await expect(dialog.getByRole("separator")).toHaveCount(0)
  // Open project from the worktree step returns to that step with its search, not to the projects.
  const open = (await page.evaluate(() => navigator.platform.includes("Mac"))) ? "Meta+o" : "Control+o"
  await search.fill("open")
  await page.keyboard.press(open)
  await expect(heading).toHaveCount(0)
  await expect(search).toHaveAttribute("placeholder", "Search servers")
  await expect(search).toHaveValue("")
  await page.keyboard.press("Escape")
  await expect(heading).toBeVisible()
  await expect(search).toHaveValue("open")
  await expect(options.locator(".command-palette-title")).toHaveText(["opencode", "New worktree", "opencode-beta"])
  await expect(options.nth(0)).toHaveAttribute("data-active")
  await search.fill("")
  await expect(options.nth(0)).toHaveAttribute("data-active")
  await page.keyboard.press("Backspace")
  await expect(search).toHaveValue("opencode")
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true")

  // Adding a project picks one of the ready servers first, then browses that server.
  await search.fill("")
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press("ArrowUp")
  await page.keyboard.press("ArrowUp")
  await expect(options.nth(3)).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press(open)
  await expect(heading).toHaveCount(0)
  // The server the app runs beside shows its hostname and "This computer" instead of its address.
  await expect(options).toHaveText(["hailmaryThis computer", "apollo"])
  await search.press("Escape")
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
    await expect(composer.locator('[data-action="composer-model"]')).toHaveText("Accent ModelFree")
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
  await expect(message.getByText(prompt, { exact: true })).toBeVisible()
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
