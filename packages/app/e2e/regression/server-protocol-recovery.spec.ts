import { expect, test, type Page } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"

const local = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const remote = "http://127.0.0.1:39843"
const directory = "/tmp/protocol-recovery"
const project = { id: "global", worktree: directory, time: { created: 1, updated: 1 }, sandboxes: [] }
const draft = { type: "draft", draftID: "draft_protocol_recovery", directory }
const href = `/new-session?draftId=${draft.draftID}`
const cors = { "access-control-allow-origin": "*" }

test.use({ locale: "en-US" })

test.beforeEach(async ({ context, page, baseURL }) => {
  const origin = new URL(baseURL!).origin
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  await mockOpenCodeServer(page, {
    directory,
    project,
    provider: { all: [], connected: [], default: {} },
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.origin === local && url.pathname === "/api/location",
    (route) => route.fulfill({ json: { directory, project: { id: project.id, directory } }, headers: cors }),
  )
})

test("shows a protocol error without replacing the draft and automatically recovers", async ({ page }) => {
  let restored = false
  await page.route(
    (url) => url.origin === local && url.pathname === "/api/model/default",
    (route) =>
      route.fulfill(
        restored
          ? { status: 404, json: {}, headers: cors }
          : { contentType: "text/html", body: "<html>Not the API</html>", headers: cors },
      ),
  )
  const entries = await seed(page, local)
  await page.clock.install()
  await page.goto(href)

  const notice = page.locator('[role="alert"]').filter({ hasText: "Could not verify the OpenCode API" })
  await expect(notice).toContainText(new URL(local).host)
  const retry = page.getByRole("button", { name: "Retry connection", exact: true })
  await expect(retry).toBeEnabled()
  const chrome = page.getByRole("banner")
  await expect(chrome.getByRole("button", { name: "Toggle Recovery group, 1 tab", exact: true })).toHaveAttribute(
    "aria-expanded",
    "true",
  )
  const tab = chrome.locator(`[data-titlebar-tab-link][href="${href}"]`)
  await expect(tab).toBeVisible()
  const tabNode = await tab.elementHandle()

  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 10)
  const probe = page.waitForRequest((request) => request.url() === `${local}/global/health`)
  await retry.click()
  await probe
  const bootstrap = page.waitForResponse((response) => response.url() === `${local}/path` && response.ok())
  restored = true
  await page.clock.runFor(10_000)
  await bootstrap
  await expect(notice).toHaveCount(0)
  await expect(page.locator('[data-component="prompt-input-v2"] [data-component="prompt-input"]')).toBeEditable()
  await expect(page).toHaveURL(new URL(href, page.url()).href)
  expect(await tab.evaluate((node, before) => node === before, tabNode)).toBe(true)
  await tabNode?.dispose()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs")!))).toEqual(
    entries,
  )
})

test("recovers after editing credentials for the same server without replacing the draft", async ({ page }) => {
  const auth = `Basic ${Buffer.from("opencode:correct").toString("base64")}`
  let required = `Basic ${Buffer.from("opencode:wrong").toString("base64")}`
  const requests: { path: string; auth?: string }[] = []
  await page.route(
    (url) => url.origin === local,
    (route) => {
      const request = route.request()
      if (request.method() === "OPTIONS")
        return route.fulfill({
          status: 204,
          headers: { ...cors, "access-control-allow-headers": "*", "access-control-allow-methods": "*" },
        })
      const authorization = request.headers().authorization
      requests.push({ path: new URL(request.url()).pathname, auth: authorization })
      if (authorization !== required) return route.fulfill({ status: 401, headers: cors })
      if (new URL(request.url()).pathname === "/api/model/default") return route.fulfill({ status: 404, headers: cors })
      return route.fallback()
    },
  )
  await seed(page, local, [{ type: "http", http: { url: local, password: "wrong" } }])
  await page.goto(href)
  await expect(page.locator('[data-component="prompt-input-v2"] [data-component="prompt-input"]')).toBeEditable()
  required = auth
  const notice = page.locator('[role="alert"]').filter({ hasText: "Could not verify the OpenCode API" })
  await expect(notice).toBeVisible()
  const tab = page.locator(`[data-titlebar-tab-link][href="${href}"]`)
  const tabNode = await tab.elementHandle()
  await page.keyboard.press("Control+,")
  const settings = page.locator(".settings-v2-dialog")
  await settings.getByRole("tab", { name: "Servers" }).click()
  await settings
    .locator(".settings-v2-servers-row")
    .filter({ hasText: new URL(local).host })
    .getByRole("button")
    .click()
  await page.locator('[role="menuitem"]').filter({ hasText: "Edit" }).click()
  const dialog = page.getByRole("dialog").filter({ hasText: "Edit server" })
  await dialog.getByPlaceholder("password", { exact: true }).fill("correct")
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(notice).toHaveCount(0)
  await expect(page.locator('[data-component="prompt-input-v2"] [data-component="prompt-input"]')).toBeEditable()
  await expect.poll(() => requests.some((request) => request.path === "/path" && request.auth === auth)).toBe(true)
  await expect
    .poll(() => requests.some((request) => request.path === "/global/event" && request.auth === auth))
    .toBe(true)
  expect(await tab.evaluate((node, before) => node === before, tabNode)).toBe(true)
  await tabNode?.dispose()
})

test("scopes the protocol error to the draft's server and leaves a healthy server usable", async ({ page }) => {
  await page.route(
    (url) => url.origin === local && url.pathname === "/api/model/default",
    (route) => route.fulfill({ status: 404, headers: cors }),
  )
  await page.route(
    (url) => url.origin === remote,
    (route) => route.fulfill({ status: 401, headers: cors }),
  )
  await seed(page, remote)
  await page.goto(`/new-session/?draftId=${draft.draftID}`)

  const notice = page.getByRole("alert").filter({ hasText: "Could not verify the OpenCode API" })
  await expect(notice).toContainText("127.0.0.1:39843")
  await page.getByRole("banner").getByRole("button", { name: "Home", exact: true }).click()
  await expect(page).toHaveURL(new URL("/", page.url()).href)
  await expect(notice).toHaveCount(0)

  await page.getByRole("banner").getByRole("link", { name: "New session", exact: true }).press("Enter")
  await expect(page).toHaveURL(new URL(href, page.url()).href)
  await expect(notice).toContainText("127.0.0.1:39843")
})

test("keeps draft text and the editor mounted when protocol validation fails on reconnect", async ({ page }) => {
  let outage = false
  let failedReconnect = false
  await page.route(
    (url) => url.origin === local && url.pathname === "/global/event",
    (route) => {
      if (!outage) return route.fallback()
      failedReconnect = true
      return route.fulfill({ status: 503, headers: cors })
    },
  )
  await page.route(
    (url) => url.origin === local && url.pathname === "/api/model/default",
    (route) => route.fulfill({ status: outage && failedReconnect ? 503 : 404, headers: cors }),
  )
  await seed(page, local)
  const connected = page.waitForResponse((response) => response.url() === `${local}/global/event` && response.ok())
  await page.goto(href)
  await connected

  const prompt = "Keep this unsent draft"
  const editor = page.locator('[data-component="prompt-input-v2"] [data-component="prompt-input"]')
  await editor.fill(prompt)
  await expect(editor).toHaveText(prompt)
  const editorNode = await editor.elementHandle()

  outage = true
  const notice = page.getByRole("alert").filter({ hasText: "Could not verify the OpenCode API" })
  await expect(notice).toBeVisible()
  await expect(editor).toHaveText(prompt)

  const reconnected = page.waitForResponse((response) => response.url() === `${local}/global/event` && response.ok())
  outage = false
  await expect(notice).toHaveCount(0)
  await reconnected
  await expect(editor).toHaveText(prompt)
  expect(await editor.evaluate((node, before) => node === before, editorNode)).toBe(true)
  await editorNode?.dispose()

  await expect
    .poll(async () => {
      const state = await page.context().storageState({ indexedDB: true })
      return state.origins
        .flatMap((origin) => origin.indexedDB ?? [])
        .filter((db) => db.name === "opencode-drafts")
        .flatMap((db) => db.stores.filter((store) => store.name === "documents").flatMap((store) => store.records))
        .flatMap((row) => (typeof row.value === "string" ? [JSON.parse(row.value).prompt] : []))
    })
    .toContainEqual([{ type: "text", content: prompt, start: 0, end: prompt.length }])
})

async function seed(page: Page, server: string, list: unknown[] = server === local ? [] : [server]) {
  const entries = [
    {
      type: "group",
      id: "group:protocol",
      name: "Recovery group",
      color: "blue",
      collapsed: false,
      tabs: [{ ...draft, server }],
    },
  ]
  await page.addInitScript(
    ({ entries, list, directory }) => {
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({ general: { newLayoutDesigns: true, shouldDisplayTabsToast: false } }),
      )
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({ list, projects: { local: [{ worktree: directory, expanded: true }] } }),
      )
      localStorage.setItem("opencode.window.browser.dat:tabs", JSON.stringify(entries))
    },
    { entries, list, directory },
  )
  return entries
}
