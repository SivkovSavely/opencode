import { expect, test, type Locator, type Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const directory = "C:/tab-groups-project"
const project = {
  id: "project-tab-groups",
  name: "Project Research",
  icon: { color: "purple" },
  worktree: directory,
  vcs: "git",
  time: { created: 1, updated: 1 },
  sandboxes: [],
}
const groupID = "group:research"
const groups = [{ type: "group", id: groupID, name: "Research", color: "blue", collapsed: false, tabs: [] }]
const sessions = ["ses_groups_alpha", "ses_groups_beta", "ses_groups_gamma", "ses_groups_delta"].map((id, index) => ({
  id,
  slug: `groups-${index}`,
  projectID: project.id,
  directory,
  title: ["Alpha", "Beta", "Gamma", "Delta"][index],
  version: "dev",
  time: { created: index + 1, updated: index + 1 },
}))
const tabs = [
  { type: "session", server, sessionId: sessions[0].id },
  { type: "session", server, sessionId: sessions[1].id },
  { type: "session", server, sessionId: sessions[2].id },
  { type: "session", server, sessionId: sessions[3].id },
]

async function open(page: Page, orientation: "horizontal" | "vertical" = "horizontal", secondGroup = false) {
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === server ? route.abort() : route.fallback(),
  )
  await mockOpenCodeServer(page, {
    protocol: "v1",
    sessions,
    directory,
    project,
    provider: { all: [], connected: [], default: {} },
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/api\/(location|model\/default)$/, (route) =>
    route.fulfill({ status: 404, json: {}, headers: { "access-control-allow-origin": "*" } }),
  )
  await page.addInitScript(
    ({ server, directory, tabs, groups, orientation, secondGroup }) => {
      if (localStorage.getItem("settings.v3")) return
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({
          general: { newLayoutDesigns: true, shouldDisplayTabsToast: false },
          appearance: orientation === "vertical" ? { tabPosition: "left", tabContent: "two-line" } : {},
        }),
      )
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
        JSON.stringify([
          { ...groups[0], tabs: tabs.slice(0, 2) },
          ...(secondGroup
            ? [{ ...groups[0], id: "group:planning", name: "Planning", tabs: tabs.slice(2) }]
            : tabs.slice(2)),
        ]),
      )
    },
    { server, directory, tabs, groups, orientation, secondGroup },
  )
  await page.goto(`/server/${base64Encode(server)}/session/${sessions[0].id}`)
  const strip = page.locator('[data-slot="titlebar-tabs"]')
  await expect(strip).toHaveAttribute("data-orientation", orientation)
  await expect(group(page)).toBeVisible()
  for (const session of sessions) await expect(tab(page, session.id)).toBeVisible()
  await expect(member(page, sessions[0].id)).toBeVisible()
  await expect(member(page, sessions[1].id)).toBeVisible()
}

function tab(page: Page, id: string) {
  return page
    .locator("[data-titlebar-tab-slot]:not([inert])")
    .filter({ has: page.locator(`a[data-titlebar-tab-link][href$="/session/${id}"]`) })
}

function member(page: Page, id: string) {
  return page.locator(`[data-titlebar-tab-slot][data-group-id="${groupID}"]`).filter({
    has: page.locator(`a[data-titlebar-tab-link][href$="/session/${id}"]`),
  })
}

function group(page: Page) {
  return page.locator(`[data-titlebar-tab-group][data-group-id="${groupID}"]`)
}

async function bounds(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error("Missing tab bounds")
  return box
}

async function dragHeld(page: Page, source: Locator, target: Locator, orientation: "horizontal" | "vertical") {
  const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
  const end = await bounds(target)
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + (orientation === "horizontal" ? 8 : 0), y + (orientation === "vertical" ? 8 : 0))
  await expect(source.locator("[data-titlebar-tab]")).toHaveAttribute("data-dragging", "true")
  await page.mouse.move(
    orientation === "horizontal" ? end.x + end.width * 0.65 : x,
    orientation === "vertical" ? end.y + end.height * 0.65 : y,
    { steps: 12 },
  )
}

for (const orientation of ["horizontal", "vertical"] as const) {
  test(`previews and commits a ${orientation} drop after a single pointer move`, async ({ page }) => {
    await open(page, orientation)
    const source = tab(page, sessions[3].id)
    const row = source.locator("[data-titlebar-tab]")
    const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
    const end = await bounds(member(page, sessions[1].id))
    const original = await bounds(row)
    const x = start.x + start.width / 2
    const y = start.y + start.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(
      orientation === "horizontal" ? end.x + end.width * 0.65 : x,
      orientation === "vertical" ? end.y + end.height * 0.65 : y,
    )

    await expect(source).toHaveAttribute("data-group-id", groupID)
    await expect(row).toHaveAttribute("data-dragging", "true")
    const held = await bounds(row)
    expect(orientation === "horizontal" ? held.x : held.y).toBeLessThan(
      (orientation === "horizontal" ? original.x : original.y) - 8,
    )
    await page.mouse.up()
    await page.reload()
    await expect(member(page, sessions[3].id)).toBeVisible()
  })

  test(`keeps group membership, neighboring order, and colored boundary live during ${orientation} drag`, async ({
    page,
  }) => {
    await open(page, orientation)
    const source = tab(page, sessions[3].id)
    const target = member(page, sessions[1].id)
    const row = source.locator("[data-titlebar-tab]")
    const neighbor = tab(page, sessions[2].id)
    const original = await bounds(row)
    const neighborBefore = await bounds(neighbor)
    await dragHeld(page, source, target, orientation)

    await expect(source).toHaveAttribute("data-group-id", groupID)
    if (orientation === "vertical") {
      await expect.poll(async () => (await bounds(row)).x).toBeGreaterThan(original.x + 8)
      const current = await bounds(row)
      expect(current.width).toBeLessThan(original.width - 8)
      expect(current.x + current.width).toBeCloseTo(original.x + original.width)
      await expect.poll(async () => (await bounds(neighbor)).y).toBeGreaterThan(neighborBefore.y + 8)
    } else await expect.poll(async () => (await bounds(neighbor)).x).toBeGreaterThan(neighborBefore.x + 8)
    expect(await source.evaluate((el) => getComputedStyle(el, "::after").backgroundColor)).toBe(
      await target.evaluate((el) => getComputedStyle(el, "::after").backgroundColor),
    )
    await expect
      .poll(() => page.locator("[data-titlebar-tab-slot]:not([inert]) [data-titlebar-tab-title]").allTextContents())
      .toEqual(["Alpha", "Beta", "Delta", "Gamma"])
    await test.info().attach(`${orientation}-held-drag`, { body: await page.screenshot(), contentType: "image/png" })

    await page.mouse.up()
    await expect(source).toHaveAttribute("data-group-id", groupID)
    await expect(group(page).locator("[data-titlebar-tab-group-toggle]")).toBeVisible()
  })
}

test("Escape cancels a held drop into a group without changing its membership or order", async ({ page }) => {
  await open(page)
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, member(page, sessions[1].id), "horizontal")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await page.keyboard.press("Escape")
  await page.mouse.up()
  await expect(source).not.toHaveAttribute("data-group-id", groupID)
  await expect
    .poll(() => page.locator("[data-titlebar-tab-slot]:not([inert]) [data-titlebar-tab-title]").allTextContents())
    .toEqual(["Alpha", "Beta", "Gamma", "Delta"])
})

test("keeps an empty group after its last tab is removed, moves it live and restores it", async ({ page }) => {
  await open(page)
  await member(page, sessions[0].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Remove from group", exact: true }).click()
  await member(page, sessions[1].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Remove from group", exact: true }).click()
  await expect(group(page)).toBeVisible()
  await expect(page.locator(`[data-tab-key][data-group-id="${groupID}"]`)).toHaveCount(0)
  const before = await bounds(group(page).locator("[data-titlebar-tab-group-toggle]"))
  const target = await bounds(tab(page, sessions[3].id))
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width * 0.8, before.y + before.height / 2, { steps: 12 })
  await expect(page.locator("[data-tab-row]").last()).toHaveAttribute("data-group-id", groupID)
  await page.mouse.up()
  await page.reload()
  await expect(page.locator("[data-tab-row]").last()).toHaveAttribute("data-group-id", groupID)
  await expect(group(page)).toBeVisible()
})

test("creates a named group from the session menu and persists its editor changes across reload", async ({ page }) => {
  await open(page)
  await tab(page, sessions[2].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Add tab to group", exact: true }).hover()
  await page.getByRole("menuitem", { name: "New group", exact: true }).click()
  const editor = page.locator("[data-titlebar-tab-group-editor]")
  await expect(editor).toBeVisible()
  await editor.getByRole("textbox").fill("Planning")
  await editor.getByRole("button", { name: "Save", exact: true }).click()
  const created = page.locator('[data-titlebar-tab-group][data-group-id^="group:"]').filter({ hasText: "Planning" })
  await expect(created).toBeVisible()
  await expect(tab(page, sessions[2].id)).toHaveAttribute("data-group-id", /group:/)
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs")!)))
    .toContainEqual(expect.objectContaining({ type: "group", name: "Planning" }))
  await page.reload()
  await expect(page.locator("[data-titlebar-tab-group]").filter({ hasText: "Planning" })).toBeVisible()
  await expect(tab(page, sessions[2].id)).toHaveAttribute("data-group-id", /group:/)
})

test("groups tabs by project and lets the user add a draft from the group menu", async ({ page }) => {
  await open(page)
  await group(page).locator("[data-titlebar-tab-group-toggle]").click()
  await expect(member(page, sessions[0].id)).toBeHidden()
  await expect(page).toHaveURL(/\/session\/ses_groups_alpha$/)
  await group(page).locator("[data-titlebar-tab-group-toggle]").click()
  await tab(page, sessions[0].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await expect(page.getByRole("menuitem", { name: "Group by project", exact: true })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await tab(page, sessions[2].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Group by project", exact: true }).click()
  const created = page.locator("[data-titlebar-tab-group]").filter({ hasText: project.name })
  await expect(created).toHaveCount(1)
  await expect(created).toHaveCSS("--tab-group-color", /.+/)
  const id = await created.getAttribute("data-group-id")
  await expect(tab(page, sessions[2].id)).toHaveAttribute("data-group-id", id!)
  await expect(tab(page, sessions[3].id)).toHaveAttribute("data-group-id", id!)
  await expect(member(page, sessions[0].id)).toBeVisible()
  await created.locator("[data-titlebar-tab-group-toggle]").click({ button: "right" })
  await page.getByRole("button", { name: "New tab in group", exact: true }).click()
  const draft = page.locator('[data-titlebar-tab-slot][data-tab-key^="draft:"]')
  await expect(draft).toHaveAttribute("data-group-id", id!)
  await expect(draft.locator("[data-titlebar-tab-title]")).toHaveText("New session")
})

test("groups drafts by their directory instead of worktree selections", async ({ page }) => {
  const otherDirectory = "C:/tab-groups-other-project"
  const workspace = "C:/tab-groups-project/workspaces/external"
  const secondary = new URL(server)
  secondary.hostname = "localhost"
  const otherProject = {
    ...project,
    id: "project-tab-groups-other",
    name: "Other Project",
    worktree: otherDirectory,
  }
  const groupedProject = { ...project, sandboxes: [workspace] }
  await open(page)
  await page.route(/\/(?:api\/)?project(?:\/current)?(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: new URL(route.request().url()).pathname.endsWith("/current")
        ? groupedProject
        : [groupedProject, otherProject],
      headers: { "access-control-allow-origin": "*" },
    }),
  )
  await page.evaluate(
    ({ server, directory, workspace, otherDirectory, secondary }) => {
      const key = "opencode.window.browser.dat:tabs"
      const stored = JSON.parse(localStorage.getItem(key)!)
      stored.push(
        { type: "draft", draftID: "group-local", server, directory, worktree: "main" },
        { type: "draft", draftID: "group-new", server, directory },
        { type: "draft", draftID: "group-default", server, directory, worktree: "create" },
        { type: "draft", draftID: "group-existing", server, directory, worktree: workspace },
        { type: "draft", draftID: "group-external", server, directory: workspace, worktree: workspace },
        { type: "draft", draftID: "group-other-project", server, directory: otherDirectory },
        { type: "draft", draftID: "group-other-server", server: secondary, directory },
      )
      localStorage.setItem(key, JSON.stringify(stored))
      const stateKey = "opencode.global.dat:server"
      const state = JSON.parse(localStorage.getItem(stateKey)!)
      state.list.push(secondary)
      localStorage.setItem(stateKey, JSON.stringify(state))
    },
    { server, directory, workspace, otherDirectory, secondary: secondary.toString() },
  )
  await page.reload()
  const draft = (id: string) => page.locator(`[data-tab-key="draft:group-${id}"]`)

  await expect(draft("local")).toBeVisible()
  await draft("existing").locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Group by project", exact: true }).click()
  const created = page.locator("[data-titlebar-tab-group]").filter({ hasText: project.name })
  await expect(created).toHaveCount(1)
  const id = await created.getAttribute("data-group-id")
  for (const draftID of ["local", "new", "default", "existing", "external"]) {
    await expect(draft(draftID)).toHaveAttribute("data-group-id", id!)
  }
  await expect(draft("other-server")).not.toHaveAttribute("data-group-id", id!)

  await draft("other-project").locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Group by project", exact: true }).click()
  const otherGroup = page.locator("[data-titlebar-tab-group]").filter({ hasText: otherProject.name })
  await expect(otherGroup).toHaveCount(1)
  await expect(draft("other-project")).toHaveAttribute("data-group-id", await otherGroup.getAttribute("data-group-id"))
  await expect(draft("local")).not.toHaveAttribute("data-group-id", await otherGroup.getAttribute("data-group-id"))
})

for (const modifier of ["Control", "Meta", "Shift"] as const) {
  test(`${modifier} selects tabs on mouse down without navigating`, async ({ page }) => {
    await open(page)
    const target = tab(page, sessions[2].id)
    const box = await bounds(target.locator("[data-titlebar-tab-link]"))
    await page.keyboard.down(modifier)
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await expect(target.locator("[data-titlebar-tab]")).toHaveAttribute("data-group-selected", "true")
    await expect(page).toHaveURL(/\/session\/ses_groups_alpha$/)
    if (modifier === "Shift") {
      await expect(tab(page, sessions[0].id).locator("[data-titlebar-tab]")).toHaveAttribute(
        "data-group-selected",
        "true",
      )
      await expect(tab(page, sessions[1].id).locator("[data-titlebar-tab]")).toHaveAttribute(
        "data-group-selected",
        "true",
      )
    }
    await page.mouse.up()
    await page.keyboard.up(modifier)
    await expect(page).toHaveURL(/\/session\/ses_groups_alpha$/)
  })
}

test("keyboard submenu moves selected tabs while an unrelated context target acts alone", async ({ page }) => {
  await open(page)
  await tab(page, sessions[2].id)
    .locator("[data-titlebar-tab-link]")
    .click({ modifiers: ["Control"] })
  await tab(page, sessions[3].id)
    .locator("[data-titlebar-tab-link]")
    .click({ modifiers: ["Control"] })
  await tab(page, sessions[2].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  const submenu = page.getByRole("menuitem", { name: "Add tabs to group", exact: true })
  await submenu.focus()
  await page.keyboard.press("ArrowRight")
  await expect(page.getByRole("menuitem", { name: "Research", exact: true })).toBeVisible()
  await page.keyboard.press("ArrowLeft")
  await expect(submenu).toHaveAttribute("aria-expanded", "false")
  await submenu.focus()
  await page.keyboard.press("ArrowRight")
  await page.getByRole("menuitem", { name: "Research", exact: true }).click()
  await expect(member(page, sessions[2].id)).toBeVisible()
  await expect(member(page, sessions[3].id)).toBeVisible()

  await member(page, sessions[0].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Remove from group", exact: true }).click()
  await expect(tab(page, sessions[0].id)).not.toHaveAttribute("data-group-id", groupID)
  await expect(member(page, sessions[1].id)).toBeVisible()
  await expect(member(page, sessions[2].id)).toBeVisible()
  await expect(member(page, sessions[3].id)).toBeVisible()
})

for (const dismiss of ["Escape", "outside click"] as const) {
  test(`${dismiss} dismisses a multi-selection and resets the context target`, async ({ page }) => {
    await open(page, dismiss === "Escape" ? "horizontal" : "vertical")
    const gamma = tab(page, sessions[2].id).locator("[data-titlebar-tab-link]")
    const delta = tab(page, sessions[3].id).locator("[data-titlebar-tab-link]")
    const selected = page.locator('[data-titlebar-tab][data-group-selected="true"]')
    await gamma.click({ modifiers: ["Control"] })
    await delta.click({ modifiers: ["Control"] })
    await expect(selected).toHaveCount(2)

    if (dismiss === "Escape") {
      await gamma.click({ button: "right" })
      await expect(page.getByRole("menuitem", { name: "Add tabs to group", exact: true })).toBeVisible()
      await page.keyboard.press("Escape")
    } else await page.locator("body").click({ position: { x: 1000, y: 450 } })

    await expect(selected).toHaveCount(0, { timeout: 3000 })
    await gamma.click({ button: "right" })
    await expect(page.getByRole("menuitem", { name: "Add tab to group", exact: true })).toBeVisible()
  })
}

test("projects leaving a group while the drag is held", async ({ page }) => {
  await open(page)
  const source = member(page, sessions[0].id)
  await dragHeld(page, source, tab(page, sessions[3].id), "horizontal")
  await expect(tab(page, sessions[0].id)).not.toHaveAttribute("data-group-id", groupID)
  await expect(member(page, sessions[1].id)).toBeVisible()
  await page.mouse.up()
  await expect(tab(page, sessions[0].id)).not.toHaveAttribute("data-group-id", groupID)
})

test("projects a tab into an empty group while held", async ({ page }) => {
  await open(page)
  for (const session of sessions.slice(0, 2)) {
    await member(page, session.id).locator("[data-titlebar-tab-link]").click({ button: "right" })
    await page.getByRole("menuitem", { name: "Remove from group", exact: true }).click()
  }
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, group(page).locator("[data-titlebar-tab-group-toggle]"), "horizontal")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await page.mouse.up()
  await expect(member(page, sessions[3].id)).toBeVisible()
})

test("moves a collapsed group as a whole while held", async ({ page }) => {
  await open(page)
  const toggle = group(page).locator("[data-titlebar-tab-group-toggle]")
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  const start = await bounds(toggle)
  const target = await bounds(tab(page, sessions[3].id))
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width * 0.8, start.y + start.height / 2, { steps: 12 })
  await expect(page.locator("[data-tab-row]").last()).toHaveAttribute("data-group-id", groupID)
  await page.mouse.up()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await toggle.click()
  await expect(member(page, sessions[0].id)).toBeVisible()
  await expect(member(page, sessions[1].id)).toBeVisible()
})

test("closes a group from its header and reopens its tabs", async ({ page }) => {
  await open(page)
  await group(page).locator("[data-titlebar-tab-group-toggle]").click({ button: "right" })
  await page.getByRole("button", { name: "Close group", exact: true }).click()
  await expect(group(page)).toHaveCount(0)
  await expect(tab(page, sessions[0].id)).toHaveCount(0)
  await expect(tab(page, sessions[1].id)).toHaveCount(0)
  await page.keyboard.press("Control+Shift+t")
  await expect(tab(page, sessions[1].id)).toBeVisible()
  await page.keyboard.press("Control+Shift+t")
  await expect(tab(page, sessions[0].id)).toBeVisible()
  await expect(group(page)).toHaveCount(0)
})

test("targets the shifted group member when reversing direction during a drag", async ({ page }) => {
  await open(page, "horizontal", true)
  const source = member(page, sessions[1].id)
  const gamma = tab(page, sessions[2].id)
  const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
  const y = start.y + start.height / 2
  const original = await bounds(gamma)
  const strip = await bounds(page.locator('[data-slot="titlebar-tabs-scroll"]'))
  await page.mouse.move(start.x + start.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(strip.x + strip.width + 12, y, { steps: 12 })
  const carried = tab(page, sessions[1].id)
  await expect(carried).not.toHaveAttribute("data-group-id", /.+/)
  await expect.poll(async () => (await bounds(gamma)).x).toBeLessThan(original.x - 20)
  const shifted = await bounds(gamma)
  await page.mouse.move(shifted.x + shifted.width * 0.6, y)
  await expect(carried).toHaveAttribute("data-group-id", "group:planning")
  const planning = page.locator('[data-tab-key][data-group-id="group:planning"] [data-titlebar-tab-title]')
  await expect(planning).toHaveText(["Gamma", "Beta", "Delta"])
  await page.mouse.up()
  await expect(planning).toHaveText(["Gamma", "Beta", "Delta"])
})

test("keeps the carried tab within the titlebar strip outside either drag boundary", async ({ page }) => {
  await open(page)
  const source = member(page, sessions[1].id)
  const carried = tab(page, sessions[1].id)
  const view = await bounds(page.locator('[data-slot="titlebar-tabs-scroll"]'))
  const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
  const y = start.y + start.height / 2
  await page.mouse.move(start.x + start.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(view.x + view.width + 150, y, { steps: 8 })
  await expect(carried.locator("[data-titlebar-tab]")).toHaveAttribute("data-dragging", "true")
  await expect
    .poll(async () => {
      const box = await bounds(carried)
      return box.x + box.width
    })
    .toBeLessThanOrEqual(view.x + view.width + 1)
  await page.mouse.move(view.x - 150, y, { steps: 8 })
  await expect.poll(async () => (await bounds(carried)).x).toBeGreaterThanOrEqual(view.x - 1)
  await page.mouse.up()
})

test("shows the entire group name when there is room for the name and header controls", async ({ page }) => {
  await open(page)
  const name = group(page).locator("[data-titlebar-tab-group-toggle]").getByText("Research", { exact: true })
  await expect.poll(() => name.evaluate((el) => el.clientWidth - el.scrollWidth)).toBeGreaterThanOrEqual(0)
  await expect.poll(async () => (await bounds(name)).width).toBeGreaterThan(20)
})
