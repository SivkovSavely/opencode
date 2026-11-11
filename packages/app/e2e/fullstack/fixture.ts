import { test, chromium, expect } from "@playwright/test"
import { mkdir } from "node:fs/promises"
import { OpenCode } from "@opencode/client/promise"
import { initGit } from "../../../core/test/fixture/git"
import { draftHref, sessionHref, seed } from "../utils/app"

// Attached only to the disposable browser launched by our pidfd-owning runner.
export const fullstackTest = test.extend({
  browser: async ({}, use) => {
    const browser = await chromium.connectOverCDP(process.env.OPENCODE_E2E_CDP!, { noDefaults: true })
    await use(browser)
    await browser.close()
  },
})

export { expect } from "@playwright/test"

export function api() {
  return OpenCode.make({
    baseUrl: process.env.OPENCODE_E2E_BACKEND!,
    headers: { authorization: `Basic ${btoa("opencode:synthetic-f023")}` },
  })
}

export async function projectFixture(content = "MAIN\n") {
  const root = process.env.OPENCODE_E2E_ROOT

  if (!root || !process.env.OPENCODE_E2E_TOKEN) throw new Error("Use the isolated worktree runner, not the mock suite")
  const key = crypto.randomUUID().replaceAll("-", "")
  const directory = `${root}/project-${key}`
  await mkdir(directory)
  await initGit(directory)
  // Project identity derives from the root commit, so parallel fixtures need distinct root trees.
  await Promise.all([Bun.write(`${directory}/target.txt`, content), Bun.write(`${directory}/fixture-id.txt`, key)])
  const git = Bun.spawn(["git", "add", "."], { cwd: directory, stdout: "pipe", stderr: "pipe" })
  expect(await new Response(git.stderr).text()).toBe("")
  expect(await git.exited).toBe(0)
  const commit = Bun.spawn(["git", "commit", "-m", "fixture"], { cwd: directory, stdout: "pipe", stderr: "pipe" })
  expect(await new Response(commit.stderr).text()).toBe("")
  expect(await commit.exited).toBe(0)
  const location = await api().location.get({ location: { directory } })

  return { key, directory, projectID: location.project.id }
}

export async function openComposer(
  page: Parameters<typeof seed>[0],
  target: { session: string } | { directory: string; worktree?: string },
) {
  const origin = process.env.OPENCODE_E2E_BACKEND!

  const tab =
    "session" in target
      ? { type: "session" as const, sessionId: target.session, server: origin }
      : {
          type: "draft" as const,
          draftID: crypto.randomUUID(),
          server: origin,
          directory: target.directory,
          worktree: target.worktree ?? target.directory,
        }

  await page.context().route(/^(?:https?|wss?):\/\//, (route) => {
    const url = new URL(route.request().url())

    return url.hostname === "127.0.0.1" ? route.continue() : route.abort("blockedbyclient")
  })
  await seed(page, {
    settings: { workspaces: { defaultDestination: "local" } },
    storage: {
      "opencode.global.dat:server": { list: [{ type: "http", http: { url: origin, password: "synthetic-f023" } }] },
      "opencode.window.browser.dat:tabs": [tab],
    },
  })
  await page.goto(tab.type === "session" ? sessionHref(tab.sessionId, origin) : draftHref(tab.draftID))
  const editor = page.locator('[data-component="composer-editor"]')
  await expect(editor).toBeEditable()
  await expect(
    page.getByRole("button", { name: "F023 offline deterministic model / F023 Native", exact: true }),
  ).toBeVisible()

  if (tab.type === "draft") {
    // Corrupting HEAD before native VCS/bootstrap completes tests setup, not checkout failure.
    await expect(page.locator('[data-action="prompt-worktree"]')).toContainText("New worktree")
    await expect(page.getByRole("button", { name: /^from / })).toBeVisible()
  }

  return { editor, submit: page.locator('[data-action="composer-submit"]') }
}
