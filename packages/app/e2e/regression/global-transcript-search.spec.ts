import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer, type MockServerConfig } from "../utils/mock-server"
import {
  assistantMessage,
  directory,
  projectID,
  sessionID,
  session,
  textPart,
  title,
  toolPart,
  userMessage,
  userText,
} from "../performance/timeline-stability/fixture"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const readyIndex = { ready: true, backfillCursor: "" }
const emptyFacets = {
  projects: [],
  agents: [],
  providers: [],
  models: [],
  tools: [],
  agentDetails: [],
  providerDetails: [],
  modelDetails: [],
  toolDetails: [],
  modelIdentities: [],
  projectDetails: [],
  truncated: false,
}
const emptyPage = {
  hits: [],
  scanned: 0,
  complete: true,
  scanLimit: 500,
  contentLimit: 65536,
  scanLimited: false,
  truncatedDocuments: 0,
  status: readyIndex,
}
const cors = { "access-control-allow-origin": "*" }

async function openSearchHarness(
  page: Page,
  options: {
    newLayoutDesigns?: boolean
    messages?: MockServerConfig["pageMessages"]
    startAtSession?: boolean
    provider?: MockServerConfig["provider"]
  } = {},
) {
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: { id: projectID, worktree: directory, time: { created: 1, updated: 1 }, sandboxes: [] },
    provider: options.provider ?? { all: [], default: {}, connected: [] },
    sessions: options.messages ? [session()] : [],
    pageMessages: options.messages ?? (() => ({ items: [] })),
  })
  await page.route(
    (url) => url.origin === server && /^\/api\/(location|project|model\/default)$/.test(url.pathname),
    (route) => route.fulfill({ status: 404, json: {}, headers: cors }),
  )
  await page.route(/\/global\/transcript\/search(?:\/status|\/facets|\/backfill)?$/, (route) => {
    const path = new URL(route.request().url()).pathname
    return route.fulfill({
      json: path.endsWith("/facets") ? emptyFacets : path.endsWith("/search") ? emptyPage : readyIndex,
      headers: cors,
    })
  })
  await page.addInitScript((newLayoutDesigns) => {
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { shouldDisplayTabsToast: false, newLayoutDesigns } }),
    )
  }, options.newLayoutDesigns ?? true)
  if (options.messages) {
    await page.addInitScript(
      ({ directory, server, sessionID }) => {
        localStorage.setItem(
          "opencode.global.dat:server",
          JSON.stringify({
            projects: { local: [{ worktree: directory, expanded: true }] },
            lastProject: { local: directory },
          }),
        )
        localStorage.setItem(
          "opencode.window.browser.dat:tabs",
          JSON.stringify([{ type: "session", server, sessionId: sessionID }]),
        )
      },
      { directory, server, sessionID },
    )
  }
  await page.goto(options.startAtSession ? `/server/${base64Encode(server)}/session/${sessionID}` : "/")
}

test("keeps filter labels compact while retaining searchable and accessible identities", async ({
  page,
  browser,
}, testInfo) => {
  const projectPath = `/home/example/${"very-long-monorepo-name/".repeat(8)}packages/application/worktree`
  const projectID = "project_hash_0123456789abcdef"
  const provider = {
    all: [
      {
        id: "anthropic",
        name: "Anthropic",
        models: {
          "claude-sonnet-4-5": { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
        },
      },
    ],
    default: {},
    connected: [],
  }
  const openOptions = async (target: Page, dark = false) => {
    if (dark) await target.addInitScript(() => localStorage.setItem("opencode-color-scheme", "dark"))
    await openSearchHarness(target, { provider })
    await target.route(/\/global\/transcript\/search\/facets$/, (route) =>
      route.fulfill({
        json: {
          ...emptyFacets,
          agentDetails: [{ value: "historical-agent", lastUsed: 1 }],
          modelIdentities: [{ providerID: "anthropic", modelID: "claude-sonnet-4-5", lastUsed: 1 }],
          projectDetails: [
            { id: projectID, path: projectPath, lastUsed: 1 },
            {
              id: "project_hash_fedcba9876543210",
              path: `/home/example/${"another-long-repository/".repeat(8)}packages/application/worktree`,
              lastUsed: 1,
            },
          ],
        },
        headers: cors,
      }),
    )
    await target.getByRole("button", { name: "Search transcripts", exact: true }).click()
    const dialog = target.getByRole("dialog", { name: "Search transcripts" })
    await dialog.getByRole("button", { name: "Project", exact: true }).click()
    const checkbox = dialog.getByRole("checkbox", { name: new RegExp(`${projectPath}.*${projectID}`) })
    await expect(checkbox).toBeVisible()
    return { dialog, checkbox }
  }

  await page.setViewportSize({ width: 880, height: 760 })
  const desktop = await openOptions(page)
  const query = desktop.dialog.getByRole("combobox", { name: "Search transcripts" })
  await expect(query).toHaveAttribute("placeholder", "Search transcripts")
  await expect(desktop.dialog.getByText("Use /pattern/flags for regular expressions.", { exact: true })).toBeVisible()
  await expect(desktop.dialog.getByText("worktree", { exact: true })).toHaveCount(2)
  await expect(desktop.dialog.getByText(projectID, { exact: true })).toHaveCount(0)
  await expect(desktop.dialog.getByText(projectPath, { exact: true })).toBeVisible()
  await expect(desktop.dialog).toBeInViewport()
  await desktop.dialog.screenshot({ path: testInfo.outputPath("filter-labels-desktop-880.png") })

  await desktop.dialog.getByRole("searchbox", { name: "Search filter values" }).fill(projectID)
  await expect(desktop.checkbox).toBeVisible()
  await desktop.dialog.getByRole("button", { name: "Model", exact: true }).click()
  const model = desktop.dialog.getByRole("checkbox", { name: /anthropic.*claude-sonnet-4-5/ })
  await expect(desktop.dialog.getByText("Claude Sonnet 4.5", { exact: true })).toBeVisible()
  await expect(desktop.dialog.getByText("anthropic\/claude-sonnet-4-5", { exact: true })).toHaveCount(0)
  await expect(model).toBeVisible()
  await desktop.dialog.getByRole("searchbox", { name: "Search filter values" }).fill("claude-sonnet-4-5")
  await expect(model).toBeVisible()
  await desktop.dialog.getByRole("button", { name: "Agent", exact: true }).click()
  await expect(desktop.dialog.getByRole("checkbox", { name: /historical-agent/ })).toBeVisible()
  await expect(desktop.dialog.getByText("historical-agent", { exact: true })).toBeVisible()

  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1.25,
    colorScheme: "dark",
  })
  try {
    const mobilePage = await mobileContext.newPage()
    const mobile = await openOptions(mobilePage, true)
    await mobilePage.evaluate(() => (document.documentElement.dir = "rtl"))
    await mobile.dialog.locator(".transcript-search-panel").evaluate((element) => (element.scrollTop = 0))
    await expect(mobile.dialog).toBeInViewport()
    await expect(mobile.dialog.getByRole("combobox", { name: "Search transcripts" })).toBeInViewport()
    await expect(mobile.checkbox).toBeInViewport()
    await expect(
      mobile.dialog.getByRole("checkbox", {
        name: new RegExp("another-long-repository.*project_hash_fedcba9876543210"),
      }),
    ).toBeInViewport()
    expect(await mobile.dialog.evaluate((element) => element.scrollWidth <= window.innerWidth)).toBe(true)
    await mobile.dialog.screenshot({ path: testInfo.outputPath("filter-labels-mobile-rtl-dark-125.png") })
  } finally {
    await mobileContext.close()
  }
})

test("index status can become ready without repeating backfill or replacing the current search", async ({
  page,
}, testInfo) => {
  await openSearchHarness(page)
  const ready = Promise.withResolvers<void>()
  let statusCalls = 0
  let backfillCalls = 0
  let searchCalls = 0
  let facetCalls = 0
  await page.route(/\/global\/transcript\/search\/facets$/, (route) => {
    facetCalls++
    return route.fulfill({ json: emptyFacets, headers: cors })
  })
  await page.route(/\/global\/transcript\/search(?:\/status|\/backfill)?$/, async (route) => {
    const path = new URL(route.request().url()).pathname
    const headers = { "access-control-allow-origin": "*" }
    if (path.endsWith("/status")) {
      const call = ++statusCalls
      if (call >= 2) await ready.promise
      return route.fulfill({ json: { ready: call >= 2, backfillCursor: "" }, headers })
    }
    if (path.endsWith("/backfill")) {
      backfillCalls++
      return route.fulfill({ json: { ready: false, backfillCursor: "" }, headers })
    }
    searchCalls++
    return route.fulfill({
      json: {
        hits: [],
        scanned: 0,
        complete: false,
        scanLimit: 500,
        contentLimit: 65536,
        scanLimited: false,
        truncatedDocuments: 0,
        status: { ready: false, backfillCursor: "" },
      },
      headers,
    })
  })

  await page.getByRole("button", { name: "Search transcripts", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Search transcripts" })
  const search = dialog.getByRole("combobox", { name: "Search transcripts" })
  const results = dialog.getByRole("listbox", { name: "Search transcripts" })
  const indexing = dialog.getByText(/Indexing historical transcripts/)
  try {
    expect([statusCalls, backfillCalls, searchCalls, facetCalls]).toEqual([0, 0, 0, 0])
    const response = page.waitForResponse(/\/global\/transcript\/search$/)
    await search.fill("needle")
    await response
    await expect(results).toHaveAttribute("aria-busy", "false")
    await expect.poll(() => statusCalls).toBe(2)
    await expect(indexing).toBeVisible()
  } finally {
    ready.resolve()
  }
  await expect(indexing).toBeHidden()
  await expect(dialog.getByText(/These results cover only part of transcript history/)).toBeVisible()
  await expect(dialog.getByText(/The indexed search range is complete/)).toHaveCount(0)
  await expect(dialog.getByRole("button", { name: "Search again", exact: true })).toBeVisible()
  await dialog.screenshot({ path: testInfo.outputPath("partial-index-light.png") })
  expect(backfillCalls).toBe(1)
  expect(searchCalls).toBe(1)
  expect(facetCalls).toBe(0)
})

test("repokes a bounded backfill window only while a valid search is active", async ({ page }) => {
  await page.clock.install()
  await openSearchHarness(page)
  let backfills = 0
  let reads = 0
  const indexing = { ready: false, backfillCursor: "durable:1" }
  await page.route(/\/global\/transcript\/search(?:\/status|\/backfill)?$/, (route) => {
    const url = route.request().url()
    if (url.endsWith("/backfill")) backfills++
    if (url.endsWith("/status")) reads++
    return route.fulfill({
      json: url.endsWith("/search") ? { ...emptyPage, complete: false, status: indexing } : indexing,
      headers: cors,
    })
  })
  await page.getByRole("button", { name: "Search transcripts", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Search transcripts" })
  const query = dialog.getByRole("combobox", { name: "Search transcripts" })
  await query.fill("a")
  await page.clock.fastForward(30_000)
  expect(reads).toBe(0)
  expect(backfills).toBe(0)
  await query.fill("needle")
  await expect.poll(() => backfills).toBe(1)
  await expect(dialog.getByText(/These results cover only part of transcript history/)).toBeVisible()
  const firstPoll = page.waitForResponse(/\/global\/transcript\/search\/status$/)
  await page.clock.fastForward(12_000)
  await firstPoll
  expect(backfills).toBe(1)
  await page.clock.fastForward(19_000)
  await expect.poll(() => backfills).toBe(2)
  await dialog.getByRole("button", { name: "Stop", exact: true }).click()
  await expect(dialog.getByText(/Search stopped/)).toBeVisible()
  const stoppedReads = reads
  await page.clock.fastForward(60_000)
  expect(reads).toBe(stoppedReads)
  expect(backfills).toBe(2)
  await query.fill("")
  await page.clock.fastForward(60_000)
  expect(reads).toBe(stoppedReads)
  expect(backfills).toBe(2)
})

test.describe("dark theme at 125% effective zoom", () => {
  test.use({ viewport: { width: 520, height: 480 }, deviceScaleFactor: 1.25 })

  test("historical facets load on demand, cache across dialogs and cancel expired refreshes", async ({
    page,
  }, testInfo) => {
    const now = new Date("2026-02-01T10:00:00Z")
    await page.addInitScript(() => localStorage.setItem("opencode-color-scheme", "dark"))
    await page.clock.setFixedTime(now)
    await openSearchHarness(page)
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
    const release = Promise.withResolvers<void>()
    let requests = 0
    await page.route(/\/global\/transcript\/search\/facets$/, async (route) => {
      if (++requests > 1) await release.promise
      await route.fulfill({
        json: { ...emptyFacets, agentDetails: [{ value: "historical-agent", lastUsed: now.valueOf() }] },
        headers: cors,
      })
    })
    const open = page.getByRole("button", { name: "Search transcripts", exact: true })
    const dialog = page.getByRole("dialog", { name: "Search transcripts" })
    const agent = dialog.getByRole("button", { name: "Agent", exact: true })
    const historical = dialog.getByRole("checkbox", { name: /historical-agent/ })
    try {
      await open.click()
      await dialog.getByRole("button", { name: "Date", exact: true }).click()
      await expect(dialog.getByRole("radio", { name: "All time", exact: true })).toBeVisible()
      expect(requests).toBe(0)
      await agent.click()
      await expect(historical).toBeVisible()
      await page.keyboard.press("Escape")
      await page.keyboard.press("Escape")
      await open.click()
      await agent.click()
      await expect(historical).toBeVisible()
      expect(requests).toBe(1)
      await dialog.getByRole("combobox", { name: "Search transcripts" }).fill("needle")
      await page.keyboard.press("Escape")
      await page.clock.setFixedTime(new Date(now.valueOf() + 31_000))
      const refreshed = page.waitForRequest(/\/global\/transcript\/search\/facets$/)
      await agent.click()
      await refreshed
      await expect(historical).toBeVisible()
      await expect(dialog.getByText("Loading historical filters…")).toBeInViewport({ ratio: 1 })
      await expect(dialog.getByRole("combobox", { name: "Search transcripts" })).toBeInViewport({ ratio: 1 })
      await expect(dialog).toBeInViewport({ ratio: 1 })
      await dialog.screenshot({ path: testInfo.outputPath("facet-refresh-dark-125.png") })
      await dialog.getByRole("button", { name: "Agent", exact: true }).click()
      await dialog.getByRole("button", { name: "Model", exact: true }).click()
      await expect(dialog.getByRole("searchbox", { name: "Search filter values" })).toBeFocused()
      expect(requests).toBe(2)
      const canceled = page.waitForEvent("requestfailed", {
        predicate: (request) => request.url().endsWith("/facets"),
        timeout: 1000,
      })
      await dialog.getByRole("button", { name: "Clear", exact: true }).click()
      expect((await canceled).failure()?.errorText).toBe("net::ERR_ABORTED")
      await expect(dialog.getByRole("combobox", { name: "Search transcripts" })).toHaveValue("")
      expect(requests).toBe(2)
    } finally {
      release.resolve()
    }
  })

  test("rechecks expired historical facets when switching directly between filter panels", async ({ page }) => {
    const now = new Date("2026-02-01T10:00:00Z")
    await page.clock.setFixedTime(now)
    await openSearchHarness(page)
    let requests = 0
    await page.route(/\/global\/transcript\/search\/facets$/, async (route) => {
      requests++
      await route.fulfill({
        json: {
          ...emptyFacets,
          projectDetails: [{ id: "historical-project", lastUsed: now.valueOf() }],
        },
        headers: cors,
      })
    })

    const open = page.getByRole("button", { name: "Search transcripts", exact: true })
    const dialog = page.getByRole("dialog", { name: "Search transcripts" })
    await open.click()
    const loaded = page.waitForResponse(/\/global\/transcript\/search\/facets$/)
    await dialog.getByRole("button", { name: "Project", exact: true }).click()
    await loaded
    await expect(dialog.getByRole("checkbox", { name: /historical-project/ })).toBeVisible()
    await expect.poll(() => requests).toBe(1)
    await page.clock.setFixedTime(new Date(now.valueOf() + 31_000))
    const refreshed = page.waitForRequest(/\/global\/transcript\/search\/facets$/)
    await dialog.getByRole("button", { name: "Model", exact: true }).click()
    await refreshed
    expect(requests).toBe(2)
  })
})

test("Stop cancels a held search and ignores the delayed page", async ({ page }) => {
  await openSearchHarness(page)
  const release = Promise.withResolvers<void>()
  await page.route(/\/global\/transcript\/search$/, async (route) => {
    await release.promise
    await route.abort()
  })
  await page.getByRole("button", { name: "Search transcripts", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Search transcripts" })
  const request = page.waitForRequest(/\/global\/transcript\/search$/)
  await dialog.getByRole("combobox", { name: "Search transcripts" }).fill("needle")
  await request
  try {
    const failed = page.waitForEvent("requestfailed", {
      predicate: (event) => event.url().endsWith("/transcript/search"),
    })
    await dialog.getByRole("button", { name: "Stop", exact: true }).click({ timeout: 5000 })
    expect((await failed).failure()?.errorText).toBe("net::ERR_ABORTED")
    await expect(dialog.getByText(/Search stopped/)).toBeVisible()
    await expect(dialog.getByRole("alert")).toHaveCount(0)
  } finally {
    release.resolve()
  }
})

const hit = (excerpt: string, timeCreated: number) => ({
  documentID: `doc-${timeCreated}`,
  messageID: `msg-${timeCreated}`,
  sessionID,
  projectID,
  title,
  directory,
  role: "user",
  type: "text",
  category: "text",
  archived: false,
  timeCreated,
  excerpt,
  excerptOffset: 0,
  offset: 0,
  matchLength: 6,
  truncated: false,
})

test("query changes and dialog close abort the previous request", async ({ page }) => {
  await openSearchHarness(page)
  const release = Promise.withResolvers<void>()
  await page.route(/\/global\/transcript\/search$/, async (route) => {
    const { query } = route.request().postDataJSON()
    if (query !== "current") await release.promise
    await route.fulfill({ json: { ...emptyPage, hits: [hit(query, 42)] }, headers: cors })
  })
  const open = page.getByRole("button", { name: "Search transcripts", exact: true })
  const dialog = page.getByRole("dialog", { name: "Search transcripts" })
  const query = dialog.getByRole("combobox", { name: "Search transcripts" })
  const rows = dialog.getByRole("listbox").getByRole("option")
  const posted = (value: string) =>
    page.waitForRequest(
      (request) => request.url().endsWith("/transcript/search") && request.postDataJSON()?.query === value,
    )
  const aborted = (value: string) =>
    page.waitForEvent("requestfailed", {
      predicate: (request) => request.url().endsWith("/transcript/search") && request.postDataJSON()?.query === value,
    })
  try {
    await open.click()
    const previous = posted("previous")
    await query.fill("previous")
    await previous
    const replaced = aborted("previous")
    await query.fill("current")
    expect((await replaced).failure()?.errorText).toBe("net::ERR_ABORTED")
    await expect(rows).toHaveText(/current/)
    const closing = posted("closing")
    await query.fill("closing")
    await closing
    const dismissed = aborted("closing")
    await query.press("Escape")
    expect((await dismissed).failure()?.errorText).toBe("net::ERR_ABORTED")
    await expect(dialog).toHaveCount(0)
  } finally {
    release.resolve()
  }
  await open.click()
  await expect(query).toHaveValue("")
  await expect(rows).toHaveCount(0)
})

test("stale pagination offers a fresh search without tabbing through result rows", async ({ page }) => {
  await openSearchHarness(page)
  const cursors: (string | undefined)[] = []
  await page.route(/\/global\/transcript\/search$/, (route) => {
    const { cursor } = route.request().postDataJSON()
    cursors.push(cursor)
    return route.fulfill(
      cursor
        ? {
            status: 400,
            json: { _tag: "InvalidRequestError", message: "Invalid cursor or changed search parameters" },
            headers: cors,
          }
        : {
            json:
              cursors.length === 1
                ? {
                    ...emptyPage,
                    complete: false,
                    nextCursor: "stale",
                    hits: Array.from({ length: 40 }, (_, i) => hit(`needle old ${i}`, 100 - i)),
                  }
                : { ...emptyPage, hits: [hit("needle refreshed", 200)] },
            headers: cors,
          },
    )
  })
  await page.getByRole("button", { name: "Search transcripts", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Search transcripts" })
  await dialog.getByRole("combobox", { name: "Search transcripts" }).fill("needle")
  const loadMore = dialog.getByRole("button", { name: "Load more" })
  await expect(loadMore).toBeVisible()
  await dialog.getByRole("button", { name: "Reset search and filters", exact: true }).focus()
  await page.keyboard.press("Tab")
  await expect(loadMore).toBeFocused({ timeout: 5000 })
  await page.keyboard.press("Enter")
  await expect(dialog.getByRole("alert")).toContainText(/results can no longer be continued/)
  await expect(dialog.getByRole("listbox").getByRole("option").first()).toContainText("needle old 0")
  await expect(dialog.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0)
  await dialog.getByRole("button", { name: "Search again", exact: true }).click()
  await expect(dialog.getByRole("listbox").getByRole("option")).toHaveText(/needle refreshed/)
  expect(cursors).toEqual([undefined, "stale", undefined])
})

test("ordered merge keeps its safe prefix while retrying the failed cursor", async ({ page }, testInfo) => {
  const second = "http://merge.example.test"
  await page.addInitScript(
    (list) => {
      localStorage.setItem("opencode.global.dat:server", JSON.stringify({ list }))
    },
    [server, second],
  )
  await openSearchHarness(page)
  let attempts = 0
  const requests: { origin: string; cursor?: string }[] = []
  await page.route(/\/global\/transcript\/search$/, async (route) => {
    const headers = { ...cors, "access-control-allow-headers": "*" }
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers })
    const origin = new URL(route.request().url()).origin
    const { cursor } = route.request().postDataJSON()
    requests.push({ origin, cursor })
    if (origin === second) return route.fulfill({ json: { ...emptyPage, hits: [hit("needle middle", 20)] }, headers })
    if (!cursor) {
      return route.fulfill({
        json: { ...emptyPage, complete: false, hits: [hit("needle first", 30)], nextCursor: "local-next" },
        headers,
      })
    }
    if (!attempts++) {
      return route.fulfill({ status: 504, json: { _tag: "TimeoutError", operation: "search" }, headers })
    }
    return route.fulfill({ json: { ...emptyPage, hits: [hit("needle last", 10)] }, headers })
  })

  await page.getByRole("button", { name: "Search transcripts", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Search transcripts" })
  const serverFilter = dialog.getByRole("button", { name: /^Server/ })
  await serverFilter.click()
  await dialog.getByRole("checkbox", { name: /merge\.example\.test/ }).check()
  await page.keyboard.press("Escape")
  await dialog.getByRole("combobox", { name: "Search transcripts" }).fill("needle")
  await expect(dialog.getByRole("alert")).toHaveText(/Search timed out/)
  const results = dialog.getByRole("option").filter({ hasText: "needle" })
  await expect(results).toHaveCount(1)
  await expect(results.first()).toContainText("needle first")
  await dialog.getByRole("button", { name: "Retry", exact: true }).click()
  await expect(results).toHaveCount(3)
  await expect(results.nth(1)).toContainText("needle middle")
  await expect(results.nth(2)).toContainText("needle last")
  await expect
    .poll(() =>
      results.evaluateAll((elements) => {
        const bounds = elements.map((element) => element.getBoundingClientRect())
        return bounds.map((current, index) => index === 0 || current.top >= bounds[index - 1]!.bottom - 1)
      }),
    )
    .toEqual([true, true, true])
  await dialog.screenshot({ path: testInfo.outputPath("results.png") })
  expect(requests.map(({ cursor }) => cursor)).toEqual([undefined, undefined, "local-next", "local-next"])
})

for (const layout of [
  { name: "legacy desktop", newLayoutDesigns: false, viewport: undefined },
  { name: "V2 mobile", newLayoutDesigns: true, viewport: { width: 390, height: 844 } },
]) {
  test(`opens global transcript search from the ${layout.name} titlebar and command`, async ({ page }) => {
    if (layout.viewport) await page.setViewportSize(layout.viewport)
    await openSearchHarness(page, { newLayoutDesigns: layout.newLayoutDesigns })

    const open = page.getByRole("button", { name: "Search transcripts", exact: true })
    await expect(open).toBeVisible()
    await page.keyboard.press("ControlOrMeta+Shift+f")
    await expect(page.getByRole("dialog").getByRole("heading", { name: "Search transcripts" })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await open.click()

    const dialog = page.getByRole("dialog")
    await expect(dialog.getByRole("heading", { name: "Search transcripts" })).toBeVisible()
    const search = dialog.getByRole("combobox", { name: "Search transcripts" })
    await expect(search).toBeFocused()
    for (const name of ["Project", "Model", "Agent", "Date", "More"]) {
      await expect(dialog.getByRole("button", { name, exact: true })).toBeVisible()
    }
    await expect(dialog.getByRole("combobox", { name: "Sort" })).toBeVisible()
    if (layout.viewport) {
      expect(await dialog.evaluate((element) => element.scrollWidth <= window.innerWidth)).toBe(true)
    }

    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
  })
}

for (const viewport of [
  { width: 880, height: 760, dir: "ltr" },
  { width: 1200, height: 800, dir: "ltr" },
  { width: 360, height: 420, dir: "rtl" },
]) {
  test(`keeps one keyboard-accessible filter panel inside the ${viewport.width}px ${viewport.dir} viewport`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport)
    await openSearchHarness(page)
    await page.evaluate((dir) => (document.documentElement.dir = dir), viewport.dir)
    await page.getByRole("button", { name: "Search transcripts", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Search transcripts" })
    const search = dialog.getByRole("combobox", { name: "Search transcripts" })
    const project = dialog.getByRole("button", { name: "Project", exact: true })
    const model = dialog.getByRole("button", { name: "Model", exact: true })
    await project.focus()
    await page.keyboard.press("Enter")
    const options = dialog.getByRole("searchbox", { name: "Search filter values" })
    await expect(options).toBeFocused()
    await model.click()
    await expect(project).toHaveAttribute("aria-expanded", "false")
    await expect(model).toHaveAttribute("aria-expanded", "true")
    await expect(options).toHaveCount(1)
    await expect(options).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(model).toBeFocused()
    await expect(search).toBeInViewport({ ratio: 1 })
    const more = dialog.getByRole("button", { name: "More", exact: true })
    await more.click()
    const toolStatus = dialog.getByRole("checkbox", { name: "Interrupted" })
    await toolStatus.check()
    await expect(toolStatus).toBeInViewport({ ratio: 1 })
    await expect(search).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole("combobox", { name: "Sort" })).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: testInfo.outputPath("filters.png") })
    await search.click()
    await expect(dialog.getByRole("button", { name: /^More/ })).toHaveAttribute("aria-expanded", "false")
    await expect(search).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
  })
}

test("excludes search failures without excluding servers with metadata failures", async ({ page }) => {
  const metadataServer = "http://metadata.example.test"
  const failedServer = "http://failed.example.test"
  await page.addInitScript(
    (servers) => {
      localStorage.setItem("opencode.global.dat:server", JSON.stringify({ list: servers }))
    },
    [server, metadataServer, failedServer],
  )
  await openSearchHarness(page)

  let metadataAttempts = 0
  await page.route("**/global/transcript/search**", async (route) => {
    const url = new URL(route.request().url())
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "*",
    }
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers })
    if (url.pathname.endsWith("/facets")) {
      if (url.origin === metadataServer && ++metadataAttempts === 1) {
        return route.fulfill({
          status: 503,
          json: { _tag: "ServiceUnavailableError", service: "transcript-search" },
          headers,
        })
      }
      return route.fulfill({
        json: {
          projects: [],
          agents: [],
          providers: [],
          models: [],
          tools: [],
          agentDetails: [],
          providerDetails: [],
          modelDetails: [],
          toolDetails: [],
          modelIdentities: [],
          projectDetails: [],
          truncated: false,
        },
        headers,
      })
    }
    if (url.pathname.endsWith("/status")) return route.fulfill({ json: { ready: true, backfillCursor: "" }, headers })
    if (!url.pathname.endsWith("/search")) return route.fallback()
    if (url.origin === failedServer)
      return route.fulfill({
        status: 503,
        json: { _tag: "ServiceUnavailableError", service: "transcript-search" },
        headers,
      })
    return route.fulfill({
      json: {
        hits: [],
        scanned: 0,
        complete: true,
        scanLimit: 500,
        contentLimit: 65536,
        scanLimited: false,
        truncatedDocuments: 0,
        status: { ready: true, backfillCursor: "" },
      },
      headers,
    })
  })

  await page.getByRole("button", { name: "Search transcripts", exact: true }).click()
  const dialog = page.getByRole("dialog")
  const serverFilter = dialog.getByRole("button", { name: /^Server/ })
  await serverFilter.click()
  const metadata = dialog.getByRole("checkbox", { name: /metadata\.example\.test/ })
  const failed = dialog.getByRole("checkbox", { name: /failed\.example\.test/ })
  await failed.check()
  await metadata.check()
  await serverFilter.click()
  await dialog.getByRole("combobox", { name: "Search transcripts" }).fill("needle")
  const exclude = dialog.getByRole("button", { name: "Search available servers only" })
  await expect(exclude).toBeEnabled()
  await dialog.getByRole("button", { name: "Agent", exact: true }).click()
  const retryFacets = dialog.getByRole("button", { name: "Retry historical filters" })
  await expect(retryFacets).toBeVisible()
  await retryFacets.click()
  await expect(retryFacets).toBeHidden()
  expect(metadataAttempts).toBe(2)
  await page.keyboard.press("Escape")
  await exclude.click()
  await serverFilter.click()
  await expect(metadata).toBeChecked()
  await expect(failed).not.toBeChecked()
})

test("opens exact user, assistant, tool, and message-error search targets", async ({ page }) => {
  const userID = "msg_search_user"
  const assistantID = "msg_search_assistant"
  const duplicateAssistantID = "msg_search_assistant_duplicate"
  const errorID = "msg_search_error"
  const userPartID = "prt_search_user"
  const assistantPartID = "prt_search_assistant"
  const inputPartID = "prt_search_input"
  const duplicateInputPartID = "prt_search_second_input"
  const errorPartID = "prt_search_tool_error"
  const messages = [
    userMessage([userText("needle user source", { id: userPartID })], { id: userID }),
    assistantMessage(
      [
        textPart(
          assistantPartID,
          `needle assistant source\n\n${"Long assistant response for scrolling.\n\n".repeat(50)}`,
        ),
        toolPart(inputPartID, "bash", "completed", { command: "needle tool input" }, { output: "needle tool output" }),
        toolPart(errorPartID, "bash", "error", { command: "failing command" }, { error: "needle tool error" }),
      ],
      { id: assistantID, parentID: userID },
    ),
    assistantMessage(
      [
        toolPart(
          duplicateInputPartID,
          "bash",
          "completed",
          { command: "needle second tool input" },
          { output: "second output" },
        ),
      ],
      { id: duplicateAssistantID, parentID: userID },
    ),
    assistantMessage([], {
      id: errorID,
      parentID: userID,
      error: { name: "MessageAbortedError", data: { message: "needle assistant error" } },
    }),
  ]
  await openSearchHarness(page, { messages: () => ({ items: messages }) })
  await page.route("**/global/transcript/search**", async (route) => {
    const path = new URL(route.request().url()).pathname
    const fulfill = (json: unknown) => route.fulfill({ json, headers: { "access-control-allow-origin": "*" } })
    if (path.endsWith("/facets"))
      return fulfill({
        projects: [],
        agents: [],
        providers: [],
        models: [],
        tools: [],
        agentDetails: [],
        providerDetails: [],
        modelDetails: [],
        toolDetails: [],
        modelIdentities: [],
        projectDetails: [],
        truncated: false,
      })
    if (path.endsWith("/status")) return fulfill({ ready: true, backfillCursor: "" })
    if (!path.endsWith("/search")) return route.fallback()
    const source = [
      [userID, userPartID, "text", "user", "needle user source"],
      [assistantID, assistantPartID, "text", "assistant", "needle assistant source"],
      [assistantID, inputPartID, "tool-input", "assistant", "needle tool input"],
      [assistantID, inputPartID, "tool-output", "assistant", "needle tool output"],
      [duplicateAssistantID, duplicateInputPartID, "tool-input", "assistant", "needle second tool input"],
      [assistantID, errorPartID, "tool-error", "assistant", "needle tool error"],
      [errorID, undefined, "assistant-error", "assistant", "needle assistant error"],
    ] as const
    const hits = source.map(([messageID, partID, category, role, excerpt], index) => ({
      ...(partID ? { partID } : {}),
      documentID: `doc-${index}`,
      messageID,
      sessionID,
      projectID,
      projectPath: directory,
      title,
      directory,
      role,
      type: category === "assistant-error" ? "error" : category === "text" ? "text" : "tool",
      category,
      agent: "build",
      providerID: "opencode",
      modelID: "claude-opus-4-6",
      ...(category.startsWith("tool-")
        ? { toolName: "bash", toolStatus: category === "tool-error" ? "error" : "completed" }
        : {}),
      archived: false,
      timeCreated: index + 1,
      excerpt,
      excerptOffset: 0,
      offset: 0,
      matchLength: 6,
      truncated: false,
    }))
    return fulfill({
      hits,
      scanned: hits.length,
      complete: true,
      scanLimit: 500,
      contentLimit: 65536,
      scanLimited: false,
      truncatedDocuments: 0,
      status: { ready: true, backfillCursor: "" },
    })
  })

  const open = page.getByRole("button", { name: "Search transcripts", exact: true })
  let previousSelector: string | undefined
  const search = async (excerpt: string, target: string, messageID: string, messageOnly = false) => {
    await open.click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("combobox", { name: "Search transcripts" }).fill("needle")
    const result = dialog.getByRole("option").filter({ hasText: excerpt })
    await expect(result).toBeVisible()
    await result.click()
    const selector = messageOnly
      ? `[data-search-message-id="${target}"]`
      : `[data-timeline-message-id="${messageID}"][data-timeline-part-id="${target}"]`
    await expect(page.locator(selector)).toHaveClass(/timeline-search-target/)
    if (previousSelector && previousSelector !== selector)
      await expect(page.locator(previousSelector)).not.toHaveClass(/timeline-search-target/)
    previousSelector = selector
    await expect(page).toHaveURL(/#search:/)
  }

  await search("needle user source", userPartID, userID)
  await search("needle assistant source", assistantPartID, assistantID)
  await search("needle tool input", inputPartID, assistantID)
  const toolURL = page.url()
  const toolTarget = page.locator(`[data-timeline-message-id="${assistantID}"][data-timeline-part-id="${inputPartID}"]`)
  await expect(toolTarget).toBeInViewport()
  await expect(toolTarget).not.toHaveClass(/timeline-search-target/)
  const scroller = page
    .getByRole("region", { name: "scrollable content" })
    .filter({ has: page.getByRole("heading", { name: title }) })
  await scroller.hover({ position: { x: 20, y: 20 } })
  await page.mouse.wheel(0, -10000)
  await expect(toolTarget).not.toBeInViewport()
  await expect(page).toHaveURL(toolURL)
  await search("needle tool input", inputPartID, assistantID)
  await expect(toolTarget).toBeInViewport()
  await expect(page).toHaveURL(toolURL)
  await expect(toolTarget).not.toHaveClass(/timeline-search-target/)
  await search("needle tool output", inputPartID, assistantID)
  await expect(page).toHaveURL(toolURL)
  await search("needle second tool input", duplicateInputPartID, duplicateAssistantID)
  await search("needle tool output", inputPartID, assistantID)
  await search("needle tool error", errorPartID, assistantID)
  await search("needle assistant error", errorID, errorID, true)
})

test("reselecting a search target retries history loading after a failed request", async ({ page }) => {
  const messageID = "msg_search_history_target"
  const target = `search:${encodeURIComponent(JSON.stringify({ messageID }))}`
  await openSearchHarness(page, {
    startAtSession: true,
    messages: () => ({ items: [], cursor: "older" }),
  })

  let requests = 0
  let recovered = false
  await page.route("**/session/*/message?**", async (route) => {
    const params = new URL(route.request().url()).searchParams
    if (!params.has("cursor") && !params.has("before")) return route.fallback()
    requests++
    if (!recovered) return route.fulfill({ status: 500, json: { error: "History unavailable" } })
    await route.fulfill({ json: [userMessage([userText("Recovered history")], { id: messageID })] })
  })

  await page.evaluate((hash) => {
    window.location.hash = hash
  }, target)
  await expect.poll(() => requests).toBeGreaterThanOrEqual(1)

  recovered = true
  await page.evaluate(() => window.dispatchEvent(new Event("opencode:repeat-search-navigation")))
  await expect.poll(() => requests).toBeGreaterThanOrEqual(2)
  await expect(page.getByText("Recovered history")).toBeVisible()
})
