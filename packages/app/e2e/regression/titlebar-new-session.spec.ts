import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"

const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const serverA = `http://127.0.0.1:${port}`
const serverB = `http://localhost:${port}`
const sessionID = "ses_titlebar_shared"
const project = {
  id: "project_unrelated",
  name: "Unrelated first project",
  worktree: "/e2e/unrelated-first-project",
  time: { created: 1, updated: 1 },
  sandboxes: [],
}
const sessionA = { title: "Session on A", directory: "/e2e/session-on-a" }
const sessionB = { title: "Session on B", directory: "/e2e/session-on-b" }
const cachedTitleB = "Cached session on B"
const hrefA = `/server/${base64Encode(serverA)}/session/${sessionID}`
const hrefB = `/server/${base64Encode(serverB)}/session/${sessionID}`

test.use({ serviceWorkers: "block" })

test("titlebar plus does not open a draft while the routed session is unresolved", async ({ page, baseURL }) => {
  const lookup = await setup(page, baseURL!)
  const drafts = draftTabs(page)
  const prompt = page.locator('[data-component="prompt-input"][contenteditable]')

  try {
    await page.goto("/")
    await expect(
      page.getByRole("complementary", { name: "Projects" }).getByText(project.name, { exact: true }),
    ).toBeVisible()
    await expect.poll(lookup.started).toBe(true)
    const target = sessionTab(page, hrefB)
    await expect(target.locator("[data-titlebar-tab-title]")).toHaveText(cachedTitleB)
    await target.click()
    await expect(page).toHaveURL(hrefB)
    await expect(drafts).toHaveCount(0)
    await newSession(page).click()
    await expect(page).toHaveURL(hrefB)
    await expect(drafts).toHaveCount(0)
  } finally {
    lookup.release()
  }

  await expect(sessionTab(page, hrefB).locator("[data-titlebar-tab-title]")).toHaveText(sessionB.title)
  await expect(prompt).toBeEditable()
  await expect(page).toHaveURL(hrefB)
  await expect(drafts).toHaveCount(0)
})

test("titlebar plus inherits the resolved session's directory and owning server", async ({ page, baseURL }) => {
  const lookup = await setup(page, baseURL!)
  const target = sessionTab(page, hrefB)
  const active = page.locator('[data-titlebar-tab-slot][data-active="true"] a[data-titlebar-tab-link]')

  try {
    await page.goto(hrefA)
    await expect(sessionTab(page, hrefA).locator("[data-titlebar-tab-title]")).toHaveText(sessionA.title)
    await expect(active).toHaveAttribute("href", hrefA)
    // Both servers have this ID. Resolve A before switching so stale A data cannot satisfy the test.
    await expect(target.locator("[data-titlebar-tab-title]")).toHaveText(cachedTitleB)
    await target.click()
    await expect.poll(lookup.started).toBe(true)
    await expect(page).toHaveURL(hrefB)
    await newSession(page).click()
    await expect(page).toHaveURL(hrefB)
    await expect(draftTabs(page)).toHaveCount(0)
  } finally {
    lookup.release()
  }

  await expect(page).toHaveURL(hrefB)
  await expect(target.locator("[data-titlebar-tab-title]")).toHaveText(sessionB.title)
  await expect(active).toHaveAttribute("href", hrefB)
  await newSession(page).click()

  await expect(page).toHaveURL(/\/new-session\?draftId=[^&]+$/)
  await expect(draftTabs(page)).toHaveCount(1)
  await expect(page.locator('[data-component="prompt-input"][contenteditable]')).toBeEditable()
  await expect
    .poll(() =>
      page.evaluate(() => {
        const draftID = new URLSearchParams(location.search).get("draftId")
        const tabs = JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs") ?? "[]") as Array<{
          type: string
          draftID?: string
          directory?: string
          server: string
        }>
        return tabs
          .filter((tab) => tab.type === "draft")
          .map(({ draftID: id, directory, server }) => ({ active: id === draftID, directory, server }))
      }),
    )
    .toEqual([{ active: true, directory: sessionB.directory, server: serverB }])
})

function newSession(page: Page) {
  return page.getByRole("banner").getByRole("button", { name: "New session", exact: true })
}

function sessionTab(page: Page, href: string) {
  return page.locator(`a[data-titlebar-tab-link][href="${href}"]`)
}

function draftTabs(page: Page) {
  return page.locator('[data-titlebar-tab-slot][data-tab-key^="draft:"]')
}

async function setup(page: Page, baseURL: string) {
  const app = new URL(baseURL).origin
  // All backend requests must be handled by the mocks, never by a running OpenCode server.
  await page.route("**/*", (route) => (new URL(route.request().url()).origin === app ? route.continue() : route.abort()))
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory: project.worktree,
    project,
    sessions: [],
    provider: { all: [], connected: [], default: {} },
    pageMessages: () => ({ items: [] }),
  })
  const isBackend = (url: URL) => url.origin === serverA || url.origin === serverB
  const headers = { "access-control-allow-origin": "*" }
  await page.route(
    (url) =>
      isBackend(url) && ["/api/health", "/api/location", "/api/project", "/api/model/default"].includes(url.pathname),
    (route) => route.fulfill({ status: 404, json: {}, headers }),
  )
  await page.route(
    (url) => isBackend(url) && url.pathname === "/global/projects",
    (route) =>
      route.fulfill({
        json: { projects: new URL(route.request().url()).origin === serverA ? [project.worktree] : [] },
        headers,
      }),
  )
  let started = false
  const release = Promise.withResolvers<void>()
  await page.route(
    (url) => isBackend(url) && url.pathname === `/session/${sessionID}`,
    async (route) => {
      const onB = new URL(route.request().url()).origin === serverB
      if (onB) {
        started = true
        await release.promise
      }
      await route.fulfill({
        json: {
          ...(onB ? sessionB : sessionA),
          id: sessionID,
          slug: sessionID,
          projectID: onB ? "project_b" : "project_a",
          time: project.time,
          version: "dev",
        },
        headers,
      })
    },
  )
  await page.addInitScript(
    ({ serverA, serverB, sessionID, worktree, hrefB, cachedTitleB }) => {
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({
          general: { newLayoutDesigns: true, shouldDisplayTabsToast: false },
          appearance: { tabPosition: "top", tabContent: "one-line" },
        }),
      )
      localStorage.setItem("opencode.settings.dat:defaultServerUrl", serverA)
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({ list: [serverA, serverB], projects: { local: [{ worktree, expanded: true }] } }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify([serverA, serverB].map((server) => ({ type: "session", server, sessionId: sessionID }))),
      )
      // The restored tab is clickable before the server has returned the session itself.
      localStorage.setItem(
        "opencode.window.browser.dat:tabs.info",
        JSON.stringify({ [`${serverB}\n${hrefB}`]: { title: cachedTitleB } }),
      )
    },
    { serverA, serverB, sessionID, worktree: project.worktree, hrefB, cachedTitleB },
  )
  return { started: () => started, release: release.resolve }
}
