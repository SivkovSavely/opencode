import { mockOpenCodeServer } from "../utils/mock-server"
import { benchmark, expect } from "./benchmark"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const directory = "C:/OpenCode/draft-title-benchmark"
const draftID = "draft_title_benchmark_start"
const sessionID = "ses_draft_title_benchmark_existing"
const count = Number(process.env.DRAFT_TITLE_BENCHMARK_DRAFTS ?? 20)

benchmark("profiles typing and switching across many draft tabs", async ({ page, report }) => {
  benchmark.setTimeout(180_000)
  await page.setViewportSize({ width: 1800, height: 1000 })
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: {
      id: "proj_draft_title_benchmark",
      worktree: directory,
      vcs: "git",
      name: "draft-title-benchmark",
      time: { created: 1, updated: 1 },
      sandboxes: [],
    },
    sessions: [
      {
        id: sessionID,
        slug: "draft-title-benchmark-existing",
        projectID: "proj_draft_title_benchmark",
        directory,
        title: "Existing benchmark session",
        version: "dev",
        time: { created: 1, updated: 1 },
      },
    ],
    provider: { all: [], connected: [], default: {} },
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/api\/(health|location|model\/default)(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 404, json: {}, headers: { "access-control-allow-origin": "*" } }),
  )
  await page.addInitScript(
    ({ server, directory, draftID, sessionID }) => {
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({ general: { newLayoutDesigns: true, shouldDisplayTabsToast: false } }),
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
          { type: "draft", draftID, server, directory },
          { type: "session", server, sessionId: sessionID },
        ]),
      )
    },
    { server, directory, draftID, sessionID },
  )

  await page.goto(`/new-session?draftId=${draftID}`)
  const input = page.locator('[data-component="prompt-input"][contenteditable]')
  await expect(input).toBeEditable()
  const draftIDs = [draftID]
  const typingStarted = performance.now()
  for (let index = 0; index < count; index++) {
    const previousID = draftIDs.at(-1)
    const newRoute = page.waitForURL(
      (url) => url.pathname === "/new-session" && url.searchParams.get("draftId") !== previousID,
    )
    await page.getByRole("banner").getByRole("button", { name: "New session", exact: true }).click()
    await newRoute
    const id = new URL(page.url()).searchParams.get("draftId")
    if (!id) throw new Error("New draft route has no draft ID")
    draftIDs.push(id)
    const text = `Draft ${index + 1} has an independent preview title`
    await input.pressSequentially(text)
    await expect(
      page.locator(`[data-titlebar-tab-slot][data-tab-key="draft:${id}"] [data-titlebar-tab-title]`),
    ).toHaveText(text)
  }
  const typingMs = performance.now() - typingStarted

  const switchingStarted = performance.now()
  for (const [index, id] of draftIDs.entries()) {
    const tab = page.locator(`[data-titlebar-tab-slot][data-tab-key="draft:${id}"]`)
    await tab.locator("[data-titlebar-tab-link]").click({ position: { x: 8, y: 14 } })
    await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${id}$`))
    if (index > 0) await expect(input).toHaveText(`Draft ${index} has an independent preview title`)
  }
  const switchingMs = performance.now() - switchingStarted

  report({ drafts: draftIDs.length, draftWrites: count, draftSwitches: draftIDs.length, typingMs, switchingMs })
})
