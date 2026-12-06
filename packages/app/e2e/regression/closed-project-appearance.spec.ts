import { expect, test } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { ProjectAppearance } from "@opencode-ai/schema/project-appearance"
import { mockOpenCodeServer } from "../utils/mock-server"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const primary = "C:/appearance-repo"
const linked = "C:/appearance-worktree"
const project = {
  id: "project-appearance-regression",
  name: "Repository name",
  worktree: primary,
  vcs: "git",
  time: { created: 1, updated: 1 },
  sandboxes: [],
}
const sharedIcon = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
const session = {
  id: "ses_appearance_linked",
  slug: "appearance-linked",
  projectID: project.id,
  directory: linked,
  title: "Linked session",
  version: "dev",
  time: { created: 1, updated: 1 },
}
const closedSession = {
  ...session,
  id: "ses_appearance_closed",
  slug: "appearance-closed",
  directory: "C:/closed-project",
  title: "Closed session",
}

test("uses closed directory appearance and verified primary appearance for linked sessions", async ({ page }) => {
  const events: { directory: string; payload: Record<string, unknown> }[] = []
  let appearance = {
    revision: 1,
    entries: {
      [primary]: { name: "Saved primary", color: "purple" },
      ["C:/closed-project"]: { name: "Closed exact name", color: "pink" },
    },
  }
  await page.setViewportSize({ width: 1400, height: 800 })
  await mockOpenCodeServer(page, {
    protocol: "v1",
    sessions: [session, closedSession],
    directory: linked,
    project,
    provider: { all: [], connected: [], default: {} },
    pageMessages: () => ({ items: [] }),
    events: () => events.splice(0, 1),
    eventRetry: 16,
  })
  await page.route(/\/path(?:\?.*)?$/, (route) => {
    const directory = new URL(route.request().url()).searchParams.get("directory") ?? linked
    return route.fulfill({
      json: {
        home: "C:/",
        state: "",
        config: "",
        directory,
        worktree: primary,
        gitCheckouts: { primary, linked: [linked] },
      },
      headers: { "access-control-allow-origin": "*" },
    })
  })
  await page.route("**/global/project-appearance", (route) =>
    route.fulfill({
      json: appearance,
      headers: { "access-control-allow-origin": "*" },
    }),
  )
  await page.route(/\/api\/(location|model\/default)$/, (route) =>
    route.fulfill({ status: 404, json: {}, headers: { "access-control-allow-origin": "*" } }),
  )
  await page.addInitScript(
    ({ server, primary }) => {
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({
          general: { newLayoutDesigns: true },
          appearance: { tabPosition: "top", tabContent: "two-line" },
        }),
      )
      localStorage.setItem("opencode.settings.dat:defaultServerUrl", JSON.stringify(server))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          list: [server],
          projects: { local: [{ worktree: primary, expanded: true }] },
          lastProject: { local: primary },
        }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify([
          { type: "session", server, sessionId: "ses_appearance_linked" },
          { type: "session", server, sessionId: "ses_appearance_closed" },
        ]),
      )
    },
    { server, primary },
  )

  await page.goto(`/server/${base64Encode(server)}/session/${session.id}`)

  const linkedTab = page.locator("[data-titlebar-tab-slot]").filter({
    has: page.locator(`a[data-titlebar-tab-link][href$="/session/${session.id}"]`),
  })
  const closedTab = page.locator("[data-titlebar-tab-slot]").filter({
    has: page.locator(`a[data-titlebar-tab-link][href$="/session/${closedSession.id}"]`),
  })
  await expect(linkedTab).toBeVisible()
  await expect(linkedTab.locator('[data-slot="tab-project"]')).toHaveText("Saved primary · appearance-worktree")
  await expect(linkedTab.locator('[data-titlebar-tab-icon] [data-slot="project-avatar-surface"]')).toHaveAttribute(
    "data-variant",
    "purple",
  )
  await expect(closedTab.locator('[data-slot="tab-project"]')).toHaveText("Closed exact name")
  await expect(closedTab.locator('[data-titlebar-tab-icon] [data-slot="project-avatar-surface"]')).toHaveAttribute(
    "data-variant",
    "pink",
  )

  await linkedTab.locator("[data-titlebar-tab-link]").hover()
  const preview = page.locator('[data-component="session-tab-popover"]')
  await expect(preview.locator('[data-slot="title"]')).toHaveText("Linked session")
  await expect(preview.locator('[data-slot="project"]')).toHaveText("Saved primary")

  appearance = {
    revision: 2,
    entries: {
      [primary]: { name: "Renamed primary", color: "mint" },
      ["C:/closed-project"]: { name: "Renamed closed", color: "orange" },
    },
  }
  events.push({
    directory: "global",
    payload: { type: "server.project-appearance.updated", properties: {} },
  })

  await expect(linkedTab.locator('[data-slot="tab-project"]')).toHaveText("Renamed primary · appearance-worktree")
  await expect(linkedTab.locator('[data-titlebar-tab-icon] [data-slot="project-avatar-surface"]')).toHaveAttribute(
    "data-variant",
    "cyan",
  )
  await expect(closedTab.locator('[data-slot="tab-project"]')).toHaveText("Renamed closed")
  await expect(closedTab.locator('[data-titlebar-tab-icon] [data-slot="project-avatar-surface"]')).toHaveAttribute(
    "data-variant",
    "orange",
  )
  await expect(preview.locator('[data-slot="project"]')).toHaveText("Renamed primary")
})

test("previews setting and resetting the repository's inherited swatch as a directory color", async ({ page }) => {
  const events: { directory: string; payload: Record<string, unknown> }[] = []
  await mockOpenCodeServer(page, {
    protocol: "v1",
    sessions: [],
    directory: primary,
    project: { ...project, icon: { override: sharedIcon, color: "pink" } },
    provider: { all: [], connected: [], default: {} },
    events: () => events.splice(0, 1),
    eventRetry: 16,
  })
  await page.route(/\/api\/(location|model\/default)$/, (route) =>
    route.fulfill({ status: 404, json: {}, headers: { "access-control-allow-origin": "*" } }),
  )
  const patches: unknown[] = []
  let appearance: ProjectAppearance.Snapshot = {
    revision: 1,
    entries: {},
  }
  await page.route("**/global/project-appearance", (route) => {
    if (route.request().method() === "PATCH") {
      const patch = route.request().postDataJSON()
      patches.push(patch)
      appearance = {
        revision: appearance.revision + 1,
        entries: { [primary]: { ...appearance.entries[primary], ...patch.appearance } },
      }
    }
    return route.fulfill({ json: appearance, headers: { "access-control-allow-origin": "*" } })
  })
  await page.addInitScript(
    ({ server, primary }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("opencode.settings.dat:defaultServerUrl", JSON.stringify(server))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({ list: [server], projects: { local: [{ worktree: primary, expanded: true }] } }),
      )
    },
    { server, primary },
  )
  await page.goto("/")
  const row = page.locator('[data-component="home-project-row"]')
  await expect(row).toBeVisible()
  const dialog = page.getByRole("dialog", { name: "Edit project", exact: true })
  const name = dialog.getByRole("textbox").first()
  const avatar = dialog.locator('[data-component="project-avatar-v2"]').first()
  const pink = dialog.getByRole("button", { name: "Select pink color", exact: true })
  const open = async () => {
    await row.click({ button: "right" })
    await page.getByRole("menuitem", { name: "Edit project", exact: true }).click()
  }
  const save = async () => {
    await dialog.getByRole("button", { name: "Save", exact: true }).click()
    await expect(dialog).toBeHidden()
  }
  await open()
  await expect(avatar.locator("img")).toHaveAttribute("src", sharedIcon)
  await expect(name).toHaveValue(project.name)
  appearance = { revision: 2, entries: { [primary]: { name: "Renamed elsewhere" } } }
  events.push({ directory: "global", payload: { type: "server.project-appearance.updated", properties: {} } })
  await expect(name).toHaveValue("Renamed elsewhere")
  await pink.click()
  await expect(avatar.locator("img")).toHaveCount(0)
  await save()
  await open()
  await expect(avatar.locator("img")).toHaveCount(0)
  await pink.click()
  await expect(avatar.locator("img")).toHaveAttribute("src", sharedIcon)
  await save()
  expect(patches).toEqual([
    { directory: primary, appearance: { color: "pink" } },
    { directory: primary, appearance: { color: null } },
  ])
})
