import { expect, test, type Page } from "@playwright/test"
import { execFileSync } from "node:child_process"
import { watch } from "node:fs"
import { access, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

const required = (key: string) => {
  const value = process.env[key]
  if (!value) throw new Error(`The isolated full-stack runner did not set ${key}`)
  return value
}
const root = required("OPENCODE_E2E_ROOT")
const baseURL = required("OPENCODE_E2E_BASE_URL")
const serverURL = required("OPENCODE_E2E_SERVER_URL")
const controlURL = required("OPENCODE_E2E_FAKE_LLM_CONTROL_URL")
const gitBinary = required("OPENCODE_E2E_REAL_GIT")

const gateArmed = path.join(root, "gate.armed")
const gateEntered = path.join(root, "gate.entered")
const gateFIFO = path.join(root, "gate.fifo")
const failGit = path.join(root, "git.fail")
const failedGit = path.join(root, "git.failed")
const backendOrigin = new URL(serverURL).origin
const frontendOrigin = new URL(baseURL).origin

function withinTestRoot(target: string) {
  const relative = path.relative(root, target)
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

type APIMessage = {
  info?: { role?: string }
  role?: string
  parts?: Array<{ type?: string; tool?: string; state?: { input?: { command?: string }; output?: string } }>
}

async function waitForFile(file: string) {
  const exists = () =>
    access(file).then(
      () => true,
      () => false,
    )
  if (await exists()) return
  let resolve!: VoidFunction
  let reject!: (error: Error) => void
  const changed = new Promise<void>((done, fail) => {
    resolve = done
    reject = fail
  })
  const watcher = watch(path.dirname(file), (_event, filename) => {
    if (filename && filename.toString() !== path.basename(file)) return
    void exists().then((found) => {
      if (found) resolve()
    })
  })
  watcher.once("error", reject)
  try {
    if (await exists()) return
    await changed
  } finally {
    watcher.close()
  }
}

async function releaseBoot() {
  const writer = await open(gateFIFO, "w")
  try {
    await writer.writeFile("continue\n")
  } finally {
    await writer.close()
  }
}

async function control(endpoint: string, value?: unknown) {
  const response = await fetch(`${controlURL}/${endpoint}`, {
    method: value === undefined ? "GET" : "POST",
    headers: value === undefined ? undefined : { "content-type": "application/json" },
    body: value === undefined ? undefined : JSON.stringify(value),
  })
  if (!response.ok) throw new Error(`Fake LLM control ${endpoint} returned ${response.status}`)
  return response.json() as Promise<Record<string, unknown>>
}

async function createProject(name: string, versionControl: "git" | "none" = "git") {
  const directory = path.join(root, "home", name)
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, "baseline.txt"), "main-checkout-baseline\n")
  await writeFile(
    path.join(directory, "opencode.json"),
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      model: "test/test-model",
      formatter: false,
      lsp: false,
      agent: { build: { permission: { "*": "allow", bash: "allow", edit: "allow", apply_patch: "allow" } } },
      provider: {
        test: {
          name: "Isolated E2E",
          id: "test",
          env: [],
          npm: "@ai-sdk/openai-compatible",
          models: {
            "test-model": {
              id: "test-model",
              name: "Isolated E2E Model",
              attachment: false,
              reasoning: false,
              temperature: false,
              tool_call: true,
              release_date: "2025-01-01",
              limit: { context: 100_000, output: 10_000 },
              cost: { input: 1, output: 1 },
              options: {},
            },
          },
          options: { apiKey: "isolated-test-key", baseURL: `${controlURL.replace(/\/__test$/, "")}/v1` },
        },
      },
    }),
  )
  if (versionControl === "git") {
    for (const args of [
      ["init", "-b", "main"],
      ["config", "core.fsmonitor", "false"],
      ["config", "commit.gpgsign", "false"],
      ["config", "user.email", "e2e@opencode.test"],
      ["config", "user.name", "OpenCode E2E"],
      ["add", "baseline.txt", "opencode.json"],
      ["commit", "-m", "isolated E2E baseline"],
    ]) {
      execFileSync(gitBinary, args, { cwd: directory, env: process.env, stdio: "pipe" })
    }
  }

  const current = new URL("/project/current", serverURL)
  current.searchParams.set("directory", directory)
  const response = await fetch(current)
  expect(response.status).toBe(200)
  if (versionControl === "none") expect((await response.json()).vcs).not.toBe("git")
  const providers = new URL("/provider", serverURL)
  providers.searchParams.set("directory", directory)
  const providerResponse = await fetch(providers)
  const providerData = await providerResponse.json()
  if (!providerResponse.ok || !JSON.stringify(providerData).includes("test-model")) {
    throw new Error(`Temporary project did not expose the scripted provider: ${JSON.stringify(providerData)}`)
  }
  return directory
}

async function createLinkedWorktree(directory: string, branch: string) {
  const linked = path.join(root, "home", `${path.basename(directory)}-${branch}`)
  await writeFile(path.join(directory, "canonical.txt"), "canonical commit A\n")
  await git(directory, "add", "canonical.txt")
  await git(directory, "commit", "-m", "canonical commit A")
  await git(directory, "worktree", "add", "-b", branch, linked)
  await writeFile(path.join(linked, "linked.txt"), "linked worktree commit B\n")
  await git(linked, "add", "linked.txt")
  await git(linked, "commit", "-m", "linked worktree commit B")
  return linked
}

function observeRealServer(page: Page) {
  const invalid: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    const api =
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/session/") ||
      url.pathname.startsWith("/experimental/") ||
      url.pathname === "/global/event" ||
      url.pathname === "/event"
    if (api && url.origin !== backendOrigin) invalid.push(url.href)
    if (api && url.port === "4096") invalid.push(url.href)
    if (url.origin !== backendOrigin && url.origin !== frontendOrigin) invalid.push(url.href)
  })
  return () => expect(invalid, "browser requests must stay on the owned Vite and OpenCode listeners").toEqual([])
}

async function openNewSession(page: Page, directory: string) {
  await page.goto(baseURL)
  const addProject = page.locator('[data-action="home-add-project"]')
  await expect(addProject).toBeVisible()
  await addProject.click()
  const folder = page.locator(`[data-directory-path="${directory}"]`)
  await expect(folder).toBeVisible()
  await folder.click()

  const project = page
    .locator('[data-component="home-project-row"]')
    .filter({ has: page.getByText(path.basename(directory), { exact: true }) })
  await expect(project).toBeVisible()
  await project.click()
  const newSession = page.locator('[data-action="home-new-session"]')
  await expect(newSession).toBeVisible()
  await newSession.click()
  await expect(page.locator('[data-component="session-new-design"]')).toBeVisible()
}

async function openRestoredDraft(page: Page, draftID: string, directory: string, projects: string[]) {
  // The disposable backend is shared by the tests, unlike browser storage.
  const endpoint = `${backendOrigin}/global/projects`
  const previous = await fetch(endpoint)
  expect(previous.ok).toBe(true)
  const update = (operation: { type: "remove"; directory: string } | { type: "merge"; projects: string[] }) =>
    fetch(endpoint, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(operation),
    })
  for (const directory of (await previous.json()).projects as string[]) {
    expect((await update({ type: "remove", directory })).ok).toBe(true)
  }
  const seeded = await update({ type: "merge", projects })
  expect(seeded.ok).toBe(true)
  expect(await seeded.json()).toEqual({ projects })
  await page.addInitScript(
    ({ draft, projects }) => {
      localStorage.setItem("opencode.settings.dat:defaultServerUrl", JSON.stringify(draft.server))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          list: [draft.server],
          projects: { local: projects.map((worktree) => ({ worktree, expanded: true })) },
        }),
      )
      localStorage.setItem("opencode.window.browser.dat:tabs", JSON.stringify([draft]))
    },
    { draft: { type: "draft", draftID, server: backendOrigin, directory }, projects },
  )
  await page.goto(`${baseURL}/new-session?draftId=${draftID}`)
}

async function chooseWorktreeAndModel(page: Page) {
  await page.getByRole("button", { name: "Local", exact: true }).click()
  await page.getByRole("menuitem", { name: /New workspace/i }).click()
  await expect(page.locator('[data-action="prompt-model"]')).toContainText("Isolated E2E Model")
}

async function submit(page: Page, prompt: string) {
  const editor = page.locator('[data-component="prompt-input-v2"] [data-component="prompt-input"]')
  await expect(editor).toBeEditable()
  await editor.fill(prompt)
  await page.locator('[data-component="prompt-input-v2"]').getByRole("button", { name: "Send" }).click()
  return editor
}

function sessionID(page: Page) {
  const match = new URL(page.url()).pathname.match(/\/session\/(ses_[^/]+)$/)
  if (!match) throw new Error(`Expected a promoted session route, received ${page.url()}`)
  return match[1]!
}

async function sessionInfo(id: string, directory: string) {
  const response = await fetch(new URL(`/api/session/${id}`, serverURL), {
    headers: { "x-opencode-directory": directory },
  })
  type SessionData = { id?: string; directory?: string; location?: { directory?: string } }
  type SessionResponse = { data?: SessionData } | SessionData
  const value: SessionResponse = response.ok
    ? ((await response.json()) as { data?: SessionData })
    : await fetch(new URL(`/session/${id}?directory=${encodeURIComponent(directory)}`, serverURL)).then(
        (result) => result.json() as Promise<SessionData>,
      )
  const info = ("data" in value ? value.data : undefined) ?? (value as SessionData)
  const sessionDirectory = info.location?.directory ?? info.directory
  if (!info.id || !sessionDirectory) throw new Error(`Session ${id} did not expose its persisted directory`)
  return { data: { id: info.id, location: { directory: sessionDirectory } } }
}

async function sessionMessages(id: string, directory: string) {
  const response = await fetch(new URL(`/api/session/${id}/message`, serverURL), {
    headers: { "x-opencode-directory": directory },
  })
  if (response.ok) {
    const value = (await response.json()) as { data?: APIMessage[] }
    if (value.data?.length) return { data: value.data }
  }
  const legacy = await fetch(new URL(`/session/${id}/message?directory=${encodeURIComponent(directory)}`, serverURL))
  if (!legacy.ok) throw new Error(`Session ${id} messages returned ${legacy.status}`)
  const value = (await legacy.json()) as APIMessage[] | { data?: APIMessage[] }
  return { data: Array.isArray(value) ? value : (value.data ?? []) }
}

async function worktrees(directory: string) {
  const url = new URL("/experimental/worktree", serverURL)
  url.searchParams.set("directory", directory)
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Worktree listing returned ${response.status}`)
  return (await response.json()) as string[]
}

async function sessions(directory: string) {
  const url = new URL("/api/session", serverURL)
  url.searchParams.set("directory", directory)
  const response = await fetch(url, { headers: { "x-opencode-directory": directory } })
  if (response.ok) {
    const value = (await response.json()) as { data?: Array<{ id: string; location: { directory: string } }> }
    if (value.data) return value as { data: Array<{ id: string; location: { directory: string } }> }
  }
  const legacyURL = new URL("/session", serverURL)
  legacyURL.searchParams.set("directory", directory)
  const legacy = await fetch(legacyURL)
  if (!legacy.ok) throw new Error(`Session listing for ${directory} returned ${legacy.status}`)
  const value = (await legacy.json()) as
    | Array<{ id: string; directory?: string; location?: { directory?: string } }>
    | { data?: Array<{ id: string; directory?: string; location?: { directory?: string } }> }
  const rows = Array.isArray(value) ? value : (value.data ?? [])
  return {
    data: rows.map((item) => ({
      id: item.id,
      location: { directory: item.location?.directory ?? item.directory ?? directory },
    })),
  }
}

async function providerCounts() {
  return (await control("state")).counts as Record<string, number>
}

async function assertCompletedSession(input: {
  id: string
  main: string
  worktree: string
  prompt: string
  label: string
}) {
  await expect
    .poll(async () => {
      const info = await sessionInfo(input.id, input.main).catch(() => undefined)
      const messages = await sessionMessages(input.id, input.main).catch(() => undefined)
      return (
        !!info &&
        info.data.location.directory === input.worktree &&
        JSON.stringify(messages).includes("WORKTREE_" + input.label.toUpperCase() + "_COMPLETE")
      )
    })
    .toBe(true)

  const info = await sessionInfo(input.id, input.main)
  expect(info.data.location.directory).toBe(input.worktree)
  expect(path.resolve(info.data.location.directory)).toBe(path.resolve(input.worktree))
  const messages = (await sessionMessages(input.id, input.main)).data
  const serialized = JSON.stringify(messages)
  const userMessages = messages.filter(
    (message) => (message.info?.role ?? message.role) === "user" && JSON.stringify(message).includes(input.prompt),
  )
  const toolCalls = messages
    .flatMap((message) => message.parts ?? [])
    .filter((part) => part.type === "tool")
    .map((part) => part.tool)
  expect(userMessages).toHaveLength(1)
  expect(toolCalls).toEqual(["bash", "edit"])
  expect(serialized).toContain(`WORKTREE_${input.label.toUpperCase()}_COMPLETE`)
  expect(serialized).toContain("bash")
  expect(serialized).toContain("edit")
  expect(serialized).toContain(input.worktree)
}

async function git(cwd: string, ...args: string[]) {
  if (!withinTestRoot(cwd)) throw new Error(`Not an isolated Git checkout: ${cwd}`)
  return execFileSync(gitPath(), args, { cwd, env: process.env, encoding: "utf8" }).trim()
}

function gitPath() {
  return gitBinary
}

async function assertWorktreeFiles(input: { main: string; worktree: string; label: string }) {
  const shell = await readFile(path.join(input.worktree, `${input.label}-shell.txt`), "utf8")
  expect(shell.trim().split("\n")).toEqual([input.worktree, input.worktree, `shell-${input.label}`])
  const edit = path.join(input.worktree, `${input.label}-edit.txt`)
  if (
    !(await access(edit).then(
      () => true,
      () => false,
    ))
  ) {
    const mainEdit = await access(path.join(input.main, `${input.label}-edit.txt`)).then(
      () => true,
      () => false,
    )
    const provider = await control("state")
    throw new Error(
      `Relative edit missing; main checkout has edit=${mainEdit}, worktree status=${await git(input.worktree, "status", "--porcelain=v1", "--untracked-files=all")}; provider=${JSON.stringify(provider.calls)}`,
    )
  }
  expect(await readFile(edit, "utf8")).toContain(`edit-${input.label}`)
  expect(await git(input.worktree, "status", "--porcelain=v1", "--untracked-files=all")).toBe(
    `?? ${input.label}-edit.txt\n?? ${input.label}-shell.txt`,
  )
  expect(
    await access(path.join(input.main, `${input.label}-shell.txt`)).then(
      () => true,
      () => false,
    ),
  ).toBe(false)
  expect(
    await access(path.join(input.main, `${input.label}-edit.txt`)).then(
      () => true,
      () => false,
    ),
  ).toBe(false)
}

test.beforeEach(async ({ context }) => {
  await control("reset", {})
  await context.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  })
})

test("runs a session in the selected non-Git project instead of the filesystem root", async ({ page }) => {
  const first = await createProject("plain-first", "none")
  const selected = await createProject("plain-selected", "none")
  const check = observeRealServer(page)
  await openRestoredDraft(page, "draft_non_git", first, [first, selected])
  const titlebar = page.locator("[data-titlebar-tabs-host]")

  const trigger = page.locator('[data-action="prompt-project"]')
  await expect(trigger.getByText("plain-first", { exact: true })).toBeVisible()
  await trigger.click()
  await page.getByRole("menuitemradio").filter({ has: page.getByText("plain-selected", { exact: true }) }).click()
  await expect(trigger.getByText("plain-selected", { exact: true })).toBeVisible()
  await expect(page.locator('[data-component="prompt-git-status"]')).toHaveText("No Git")
  await expect(page.locator('[data-action="prompt-model"]')).toContainText("Isolated E2E Model")

  const [created] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url())
      return (
        url.origin === backendOrigin &&
        /^\/(?:api\/)?session$/.test(url.pathname) &&
        response.request().method() === "POST"
      )
    }),
    submit(page, "Non-Git project cwd regression"),
  ])
  expect(created.ok()).toBe(true)
  const body = await created.json()
  const id = (body.data ?? body).id as string
  expect(id).toMatch(/^ses_/)
  // The pre-fix session can be created at `/`. Do not send a shell command until placement is verified.
  expect((await sessionInfo(id, selected)).data).toEqual({ id, location: { directory: selected } })
  await expect(page).toHaveURL(new RegExp(`/session/${id}$`))
  await expect(page.getByText("Unmatched fake-provider request", { exact: true })).toBeVisible()

  const composer = page.locator('[data-component="prompt-input-v2"]')
  const editor = composer.locator('[data-component="prompt-input"]')
  await expect(composer.getByRole("button", { name: "Stop", exact: true })).toBeHidden()
  await expect(editor).toBeEditable()
  await editor.press("Control+Shift+x")
  await expect(composer.getByText(/^Enter shell command/)).toBeVisible()
  const command = "pwd -P"
  await submit(page, command)
  await expect
    .poll(async () => {
      const messages = (await sessionMessages(id, selected)).data
      return messages
        .flatMap((message) => message.parts ?? [])
        .filter((part) => part.type === "tool" && part.tool === "bash" && part.state?.input?.command === command)
        .map((part) => part.state?.output?.trim())
    })
    .toEqual([selected])

  const activeTab = titlebar.locator('[data-titlebar-tab-slot][data-active="true"]')
  await expect(activeTab.locator("[data-titlebar-tab-link]")).toHaveAttribute(
    "href",
    new RegExp(`/session/${id}(?:[?#]|$)`),
  )
  await titlebar.getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(trigger.getByText("plain-selected", { exact: true })).toBeVisible()
  check()
})

test("prepares a named workspace in the owning repository of a linked draft", async ({ page }) => {
  const main = await createProject("linked-draft-owner")
  const linked = await createLinkedWorktree(main, "linked-draft")
  const mainHead = await git(main, "rev-parse", "HEAD")
  expect(await git(linked, "rev-parse", "HEAD")).not.toBe(mainHead)

  const check = observeRealServer(page)
  await openRestoredDraft(page, "draft_linked_owner", linked, [main])
  await page.getByRole("button", { name: path.basename(linked), exact: true }).click()
  await page.getByRole("menuitem", { name: "New workspace", exact: true }).click()
  const naming = page.getByRole("dialog", { name: "New workspace" })
  await naming.getByRole("textbox", { name: "Workspace name" }).fill("Owning repo")
  await naming.getByRole("button", { name: "Create", exact: true }).click()
  await expect(page.getByRole("button", { name: "owning-repo", exact: true })).toBeVisible()
  await expect(page.locator('[data-action="prompt-model"]')).toContainText("Isolated E2E Model")

  await submit(page, "E2E_CANONICAL_HEAD")
  await expect(page).toHaveURL(/\/session\/ses_[^/]+$/)
  const { data } = await sessionInfo(sessionID(page), main)
  expect(data.location.directory).not.toBe(main)
  expect(data.location.directory).not.toBe(linked)
  expect(await git(data.location.directory, "rev-parse", "HEAD")).toBe(mainHead)
  check()
})

test("creates a New workspace from the canonical HEAD when its draft starts in a linked worktree", async ({ page }) => {
  const main = await createProject("canonical-head-project")
  const linked = await createLinkedWorktree(main, "linked-session")
  const canonicalHead = await git(main, "rev-parse", "HEAD")
  const linkedHead = await git(linked, "rev-parse", "HEAD")
  expect(canonicalHead).not.toBe(linkedHead)
  const projectURL = new URL("/project/current", serverURL)
  projectURL.searchParams.set("directory", linked)
  const project = await fetch(projectURL)
  expect(project.status).toBe(200)
  expect(await project.json()).toMatchObject({ worktree: main, sandboxes: [linked] })

  const check = observeRealServer(page)
  const draftID = "draft_linked_checkout"
  // Seed the draft context that the titlebar inherits from a linked session.
  await page.addInitScript(
    ({ draft, main }) => {
      localStorage.setItem("opencode.settings.dat:defaultServerUrl", JSON.stringify(draft.server))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          list: [draft.server],
          projects: { local: [{ worktree: main, expanded: true }] },
          lastProject: { local: main },
        }),
      )
      localStorage.setItem("opencode.window.browser.dat:tabs", JSON.stringify([draft]))
    },
    { draft: { type: "draft", draftID, server: backendOrigin, directory: linked }, main },
  )
  await page.goto(`${baseURL}/new-session?draftId=${draftID}`)

  const gitStatus = page.locator('[data-component="prompt-git-status"]')
  await expect(gitStatus).toHaveText(`linked-session (${linkedHead.slice(0, 10)})`)
  await page.getByRole("button", { name: path.basename(linked), exact: true }).click()
  await page.getByRole("menuitem", { name: "New workspace", exact: true }).click()
  await expect(gitStatus).toHaveText(`main (${canonicalHead.slice(0, 10)})`)
  await git(main, "commit", "--allow-empty", "-m", "same-branch advance after draft open")
  const next = await git(main, "rev-parse", "HEAD")
  const label = `main (${next.slice(0, 10)})`
  await expect(gitStatus).toHaveText(label)
  await gitStatus.hover()
  await expect(page.getByRole("tooltip")).toHaveText(label)
  const fits = () => gitStatus.locator("bdi").evaluate((element) => element.scrollWidth <= element.clientWidth)
  await expect.poll(fits).toBe(true)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(fits).toBe(true)
  await page.setViewportSize({ width: 1280, height: 720 })

  await expect(page.locator('[data-action="prompt-model"]')).toContainText("Isolated E2E Model")
  await git(main, "commit", "--allow-empty", "-m", "latest at submission")
  const latest = await git(main, "rev-parse", "HEAD")
  const editor = await submit(page, "E2E_CANONICAL_HEAD")
  await expect(page).toHaveURL(/\/session\/ses_[^/]+$/)
  const id = sessionID(page)
  const info = await sessionInfo(id, main)

  expect(await git(info.data.location.directory, "rev-parse", "HEAD")).toBe(latest)
  await expect(editor).toHaveText("")
  check()
})

test("creates concurrent New Workspace sessions and runs relative tools only in their real worktrees", async ({
  page,
  context,
}) => {
  const main = await createProject("concurrent-project")
  const checkA = observeRealServer(page)
  await control("hold", { labels: ["alpha", "beta"] })
  await openNewSession(page, main)
  await chooseWorktreeAndModel(page)
  await rm(gateEntered, { force: true })
  await writeFile(gateArmed, "pause first bootstrap")
  const editorA = await submit(page, "E2E_WORKTREE_ALPHA")
  await waitForFile(gateEntered)
  await expect(page.locator('[data-component="prompt-input-v2"]').getByRole("button", { name: "Stop" })).toBeVisible()
  await expect(editorA).toHaveText("E2E_WORKTREE_ALPHA")
  expect((await sessions(main)).data).toHaveLength(0)
  expect(await providerCounts()).toEqual({})
  await releaseBoot()
  await expect(page).toHaveURL(/\/session\/ses_[^/]+$/)
  const idA = sessionID(page)

  const pageB = await context.newPage()
  const checkB = observeRealServer(pageB)
  await openNewSession(pageB, main)
  await chooseWorktreeAndModel(pageB)
  await submit(pageB, "E2E_WORKTREE_BETA")
  await expect(pageB).toHaveURL(/\/session\/ses_[^/]+$/)
  const idB = sessionID(pageB)
  await expect
    .poll(async () => (await control("state")).firstRequests)
    .toEqual(expect.arrayContaining(["alpha", "beta"]))
  await control("release", {})

  await expect(page.getByText("WORKTREE_ALPHA_COMPLETE", { exact: true })).toBeVisible()
  await expect(pageB.getByText("WORKTREE_BETA_COMPLETE", { exact: true })).toBeVisible()
  await expect(page.locator('[data-component="prompt-input-v2"]').getByRole("button", { name: "Send" })).toBeVisible()
  await expect(pageB.locator('[data-component="prompt-input-v2"]').getByRole("button", { name: "Send" })).toBeVisible()

  const [infoA, infoB] = await Promise.all([sessionInfo(idA, main), sessionInfo(idB, main)])
  const worktreeA = infoA.data.location.directory
  const worktreeB = infoB.data.location.directory
  expect(worktreeA).not.toBe(main)
  expect(worktreeB).not.toBe(main)
  expect(worktreeA).not.toBe(worktreeB)
  expect(withinTestRoot(worktreeA)).toBe(true)
  expect(withinTestRoot(worktreeB)).toBe(true)
  expect(await worktrees(main)).toEqual(expect.arrayContaining([worktreeA, worktreeB]))

  await Promise.all([
    assertCompletedSession({ id: idA, main, worktree: worktreeA, prompt: "E2E_WORKTREE_ALPHA", label: "alpha" }),
    assertCompletedSession({ id: idB, main, worktree: worktreeB, prompt: "E2E_WORKTREE_BETA", label: "beta" }),
    assertWorktreeFiles({ main, worktree: worktreeA, label: "alpha" }),
    assertWorktreeFiles({ main, worktree: worktreeB, label: "beta" }),
  ])
  expect(await git(main, "status", "--porcelain=v1", "--untracked-files=all")).toBe("")
  expect(await providerCounts()).toMatchObject({ alpha: 3, beta: 3 })
  expect((await control("state")).models).toMatchObject({ alpha: "test-model", beta: "test-model" })
  const providerCalls = (await control("state")).calls as Array<{ label: string; history: unknown[] }>
  const alphaCalls = providerCalls.filter((call) => call.label === "alpha")
  const betaCalls = providerCalls.filter((call) => call.label === "beta")
  expect(alphaCalls).toHaveLength(3)
  expect(betaCalls).toHaveLength(3)
  const alphaHistory = JSON.stringify(alphaCalls.map((call) => call.history))
  const betaHistory = JSON.stringify(betaCalls.map((call) => call.history))
  for (const call of alphaCalls) {
    expect(JSON.stringify(call.history)).toContain("E2E_WORKTREE_ALPHA")
    expect(JSON.stringify(call.history)).not.toContain("E2E_WORKTREE_BETA")
  }
  for (const call of betaCalls) {
    expect(JSON.stringify(call.history)).toContain("E2E_WORKTREE_BETA")
    expect(JSON.stringify(call.history)).not.toContain("E2E_WORKTREE_ALPHA")
  }
  expect(alphaHistory).toContain(worktreeA)
  expect(alphaHistory).toContain("shell-alpha")
  expect(alphaHistory).not.toContain(worktreeB)
  expect(alphaHistory).not.toContain("shell-beta")
  expect(betaHistory).toContain(worktreeB)
  expect(betaHistory).toContain("shell-beta")
  expect(betaHistory).not.toContain(worktreeA)
  expect(betaHistory).not.toContain("shell-alpha")

  await Promise.all([page.reload(), pageB.reload()])
  await expect(page.getByText("E2E_WORKTREE_ALPHA", { exact: true })).toBeVisible()
  await expect(page.getByText("WORKTREE_ALPHA_COMPLETE", { exact: true })).toBeVisible()
  await expect(pageB.getByText("E2E_WORKTREE_BETA", { exact: true })).toBeVisible()
  await expect(pageB.getByText("WORKTREE_BETA_COMPLETE", { exact: true })).toBeVisible()
  await Promise.all([
    assertCompletedSession({ id: idA, main, worktree: worktreeA, prompt: "E2E_WORKTREE_ALPHA", label: "alpha" }),
    assertCompletedSession({ id: idB, main, worktree: worktreeB, prompt: "E2E_WORKTREE_BETA", label: "beta" }),
  ])
  checkA()
  checkB()
})

test("keeps the first prompt after a failed worktree bootstrap without creating a session", async ({ page }) => {
  const main = await createProject("bootstrap-failure-project")
  const check = observeRealServer(page)
  await openNewSession(page, main)
  await chooseWorktreeAndModel(page)
  await writeFile(failGit, "fail next checkout")
  const editor = await submit(page, "E2E_WORKTREE_GAMMA")
  await waitForFile(failedGit)
  await expect(editor).toHaveText("E2E_WORKTREE_GAMMA")
  await expect(page.getByText(/controlled worktree bootstrap failure/i)).toBeVisible()
  expect((await sessions(main)).data).toHaveLength(0)
  expect(await worktrees(main)).toHaveLength(0)
  expect(await providerCounts()).not.toHaveProperty("gamma")
  check()
})

test("retries the first prompt through the real backend after its first request fails", async ({ page }) => {
  const main = await createProject("prompt-retry-project")
  const check = observeRealServer(page)
  await openNewSession(page, main)
  await chooseWorktreeAndModel(page)
  const prompt = "E2E_WORKTREE_GAMMA"
  const editor = page.locator('[data-component="prompt-input-v2"] [data-component="prompt-input"]')
  await editor.fill(prompt)

  let failures = 0
  await page.route(
    (url) =>
      url.origin === backendOrigin &&
      (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname) || /^\/session\/[^/]+\/prompt_async$/.test(url.pathname)),
    async (route) => {
      failures++
      if (failures === 1) {
        await route.abort("failed")
        return
      }
      await route.continue()
    },
  )
  const failedRequest = page.waitForEvent("requestfailed", (request) => {
    const url = new URL(request.url())
    return (
      url.pathname.match(/^\/api\/session\/[^/]+\/prompt$/) !== null ||
      url.pathname.match(/^\/session\/[^/]+\/prompt_async$/) !== null
    )
  })
  await page.locator('[data-component="prompt-input-v2"]').getByRole("button", { name: "Send" }).click()
  await failedRequest
  await expect(editor).toHaveText(prompt)

  await page.locator('[data-component="prompt-input-v2"]').getByRole("button", { name: "Send" }).click()
  await expect(page).toHaveURL(/\/session\/ses_[^/]+$/)
  const id = sessionID(page)
  await expect(page.getByText("WORKTREE_GAMMA_COMPLETE", { exact: true })).toBeVisible()
  const info = await sessionInfo(id, main)
  await assertCompletedSession({ id, main, worktree: info.data.location.directory, prompt, label: "gamma" })
  expect(await worktrees(main)).toHaveLength(1)
  expect(await providerCounts()).toMatchObject({ gamma: 3 })
  expect((await control("state")).models).toMatchObject({ gamma: "test-model" })
  check()
})

test("keeps a named-workspace draft when its registered path is replaced before retry", async ({ page }) => {
  const main = await createProject("stale-workspace-retry-project")
  const check = observeRealServer(page)
  await openRestoredDraft(page, "draft_stale_workspace_retry", main, [main])
  await page.getByRole("button", { name: "Local", exact: true }).click()
  await page.getByRole("menuitem", { name: "New workspace", exact: true }).click()
  const naming = page.getByRole("dialog", { name: "New workspace" })
  await naming.getByRole("textbox", { name: "Workspace name" }).fill("Retry target")
  await naming.getByRole("button", { name: "Create", exact: true }).click()
  await expect(page.getByRole("button", { name: "retry-target", exact: true })).toBeVisible()
  await expect(page.locator('[data-action="prompt-model"]')).toContainText("Isolated E2E Model")

  const prompt = "E2E_STALE_WORKSPACE_RETRY"
  const admissionPath = /\/session\/(ses_[^/]+)\/prompt_async$/
  let firstSession: string | undefined
  const admissions: string[] = []
  await page.route(
    (url) => url.origin === backendOrigin && admissionPath.test(url.pathname),
    async (route) => {
      const request = route.request()
      if (request.method() !== "POST") return route.continue()
      const id = admissionPath.exec(new URL(request.url()).pathname)![1]!
      admissions.push(id)
      if (firstSession) return route.continue()
      firstSession = id
      await route.fulfill({ status: 503, json: { message: "retry admission" }, headers: { "access-control-allow-origin": "*" } })
    },
  )
  const failedAdmission = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.origin === backendOrigin && admissionPath.test(url.pathname) && response.status() === 503
  })
  const editor = await submit(page, prompt)
  await failedAdmission
  const send = page.locator('[data-component="prompt-input-v2"]').getByRole("button", { name: "Send", exact: true })
  await expect(send).toBeVisible()
  await expect(editor).toHaveText(prompt)

  expect(firstSession).toMatch(/^ses_/)
  const created = (await sessionInfo(firstSession!, main)).data.location.directory
  expect(created).not.toBe(main)
  expect(withinTestRoot(created)).toBe(true)
  const renamed = path.join(root, "home", "stale-workspace-original")
  await rename(created, renamed) // Leave the original Git registration pointing at the old path.
  await mkdir(created)
  await git(created, "init", "-b", "main")

  const retryRequests: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.origin === backendOrigin) retryRequests.push(`${request.method()} ${url.pathname}`)
  })
  await send.click()
  await expect(page.getByText(/Could not verify the previous submission/)).toBeVisible()
  await expect(editor).toHaveText(prompt)
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  expect(admissions).toEqual([firstSession])
  expect(retryRequests.filter((request) => /^(POST \/(?:api\/)?session$|DELETE .*\/worktree$)/.test(request))).toEqual([])

  await rename(created, `${renamed}-replacement`)
  await rename(renamed, created)
  await git(main, "commit", "--allow-empty", "-m", "ordinary HEAD change before retry")
  await send.click()
  await expect(page).toHaveURL(new RegExp(`/session/${firstSession}$`))
  expect(admissions).toEqual([firstSession, firstSession])
  expect((await sessionInfo(firstSession!, main)).data.location.directory).toBe(created)

  check()
})

test("does not navigate back to a new session when preparation completes after a remount", async ({ page }) => {
  const main = await createProject("navigation-project")
  const check = observeRealServer(page)
  await openNewSession(page, main)
  await chooseWorktreeAndModel(page)
  await rm(gateEntered, { force: true })
  await writeFile(gateArmed, "pause navigation bootstrap")
  await submit(page, "E2E_WORKTREE_GAMMA")
  await waitForFile(gateEntered)
  await page.getByRole("button", { name: "Home", exact: true }).click()
  await releaseBoot()

  let found: { id: string; location: { directory: string } } | undefined
  await expect
    .poll(async () => {
      const directories = await worktrees(main)
      const rows = await Promise.all(directories.map(async (directory) => (await sessions(directory)).data))
      found = rows.flat().find((session) => session.location.directory !== main)
      return found?.id ?? ""
    })
    .not.toBe("")
  await expect(page).not.toHaveURL(/\/session\/ses_[^/]+$/)
  await assertCompletedSession({
    id: found!.id,
    main,
    worktree: found!.location.directory,
    prompt: "E2E_WORKTREE_GAMMA",
    label: "gamma",
  })
  await expect(page).not.toHaveURL(/\/session\/ses_[^/]+$/)
  expect(await providerCounts()).toMatchObject({ gamma: 3 })
  expect((await control("state")).models).toMatchObject({ gamma: "test-model" })
  check()
})
