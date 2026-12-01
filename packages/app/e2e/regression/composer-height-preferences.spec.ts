import { base64Encode } from "@opencode-ai/core/util/encode"
import { expect, test, type Page } from "@playwright/test"
import { directory, model, project, session } from "../performance/timeline-stability/fixture"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const worktree = "C:/OpenCode/ComposerHeightWorktree"
const main = session({ id: "ses_height_main", title: "Main workspace session" })
const other = session({ id: "ses_height_worktree", directory: worktree, title: "Other workspace session" })
const created = session({ id: "ses_height_created", title: "Session from draft" })
const otherDraft = "draft_height_worktree"
const otherDraftHref = `/new-session?draftId=${otherDraft}`
const defaults = { draftComposerHeight: 124, sessionComposerHeight: 188 }

test.use({ viewport: { width: 1440, height: 1000 }, locale: "en-US", contextOptions: { reducedMotion: "reduce" } })

test("shares independent composer heights across app tabs and workspaces", async ({ page }) => {
  await open(page)
  await expectHeight(page, 188)
  await grip(page).press("ArrowUp")
  await expectHeight(page, 204)
  await expect.poll(() => heights(page)).toEqual({ draftComposerHeight: 124, sessionComposerHeight: 204 })

  await selectTab(page, sessionHref(other.id))
  await expectSessionTitle(page, other.title)
  await expectHeight(page, 204)
  await page.reload()
  await expectSessionTitle(page, other.title)
  await expectHeight(page, 204)

  await selectTab(page, otherDraftHref)
  await expectHeight(page, 124)
  await grip(page).press("ArrowUp")
  await expectHeight(page, 140)
  await expect.poll(() => heights(page)).toEqual({ draftComposerHeight: 140, sessionComposerHeight: 204 })

  await selectTab(page, sessionHref(main.id))
  await expectSessionTitle(page, main.title)
  await expectHeight(page, 204)
  await newDraft(page)
  await expect(page).not.toHaveURL(otherDraftHref)
  await expectHeight(page, 140)

  await selectTab(page, sessionHref(main.id))
  await expectSessionTitle(page, main.title)
  await grip(page).dblclick()
  await expectHeight(page, 60)
  await expect.poll(async () => (await heights(page)).draftComposerHeight).toBe(140)
  await selectTab(page, sessionHref(other.id))
  await expectSessionTitle(page, other.title)
  await expectHeight(page, 60)
})

test("a promoted draft uses the session height, which survives resetting the draft height", async ({ page }) => {
  await open(page)
  await newDraft(page)
  const input = editor(page)
  await input.fill("Create a session from this draft")
  const send = page.getByRole("button", { name: "Send", exact: true })
  await expect(send).toBeEnabled()
  const draftHeight = await input.evaluate((element) => element.clientHeight)
  await send.click()
  await expectSessionTitle(page, created.title)
  await expect(page).toHaveURL(sessionHref(created.id))
  expect(draftHeight).toBe(124)
  await expectHeight(page, 188)
  await expect.poll(() => heights(page)).toEqual(defaults)

  await newDraft(page)
  await expectHeight(page, 124)
  await grip(page).dblclick()
  await expectHeight(page, 60)
  await expect.poll(async () => (await heights(page)).sessionComposerHeight).toBe(188)
  await expect.poll(async () => (await heights(page)).draftComposerHeight).not.toBe(124)
  await page.reload()
  await expectHeight(page, 60)
  await selectTab(page, sessionHref(created.id))
  await expectSessionTitle(page, created.title)
  await expectHeight(page, 188)
})

async function open(page: Page) {
  const sessions = [main, other]
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: { ...project(), sandboxes: [worktree] },
    sessions,
    provider: {
      all: [
        {
          id: model.providerID,
          name: "OpenCode",
          models: { [model.modelID]: { id: model.modelID, name: "Test Model", limit: { context: 200_000 } } },
        },
      ],
      connected: [model.providerID],
      default: model,
    },
    pageMessages: () => ({ items: [] }),
  })
  const headers = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "POST, OPTIONS",
  }
  await page.route(/\/api\/(health|location|model\/default)(?:\?|$)/, (route) =>
    route.fulfill({ status: 404, headers }),
  )
  await page.route(
    (url) => url.pathname === "/session",
    (route) => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers })
      if (route.request().method() !== "POST") return route.fallback()
      sessions.push(created)
      return route.fulfill({ json: created, headers })
    },
  )
  await page.route(
    (url) => url.pathname === `/session/${created.id}/prompt_async`,
    (route) => route.fulfill({ status: 204, headers }),
  )
  await page.addInitScript(
    ({ server, directory, sessions, worktree, otherDraft, appearance }) => {
      if (localStorage.getItem("settings.v3")) return
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({ general: { newLayoutDesigns: true, shouldDisplayTabsToast: false }, appearance }),
      )
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify([
          ...sessions.map((sessionId) => ({ type: "session", server, sessionId })),
          { type: "draft", draftID: otherDraft, server, directory: worktree },
        ]),
      )
    },
    { server, directory, sessions: sessions.map((item) => item.id), worktree, otherDraft, appearance: defaults },
  )
  await page.goto(sessionHref(main.id))
  await expectSessionTitle(page, main.title)
}

function sessionHref(id: string) {
  return `/server/${base64Encode(server)}/session/${id}`
}

async function selectTab(page: Page, href: string) {
  await page.getByRole("banner").locator(`a[href="${href}"]`).click()
  await expect(page).toHaveURL(href)
}

async function newDraft(page: Page) {
  await page.getByRole("banner").getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=[^&]+$/)
  await expect(editor(page)).toBeEditable()
}

function editor(page: Page) {
  return page.locator('[data-component="prompt-input"][contenteditable]')
}

function grip(page: Page) {
  return page.getByRole("separator").and(page.locator('[data-component="composer-resize-handle"]'))
}

async function expectHeight(page: Page, height: number) {
  await expect(editor(page)).toBeEditable()
  await expect.poll(() => editor(page).evaluate((element) => element.clientHeight)).toBe(height)
}

function heights(page: Page) {
  return page.evaluate(() => {
    const appearance = JSON.parse(localStorage.getItem("settings.v3") ?? "{}").appearance
    return {
      draftComposerHeight: appearance?.draftComposerHeight,
      sessionComposerHeight: appearance?.sessionComposerHeight,
    }
  })
}
