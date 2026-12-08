import { expect, test, type Page, type Request } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const root = "C:/OpenCode/workspace-draft-project"
const sandbox = `${root}-existing`
const draftIDs = ["draft_workspace_local", "draft_workspace_existing", "draft_workspace_created"]
const sessionID = "ses_workspace_regression"
const project = {
  id: "proj_workspace_regression",
  worktree: root,
  vcs: "git",
  name: "workspace-draft-project",
  time: { created: 1, updated: 1 },
  sandboxes: [],
}

test("moves edits made during admission into the promoted background session", async ({ page }) => {
  const input = await open(page, { drafts: 2 })
  const admission = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(/\/prompt_async(?:\?.*)?$/, async (route) => {
    admission.resolve()
    await release.promise
    await route.fallback()
  })
  try {
    await input.fill("submitted prompt")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await admission.promise
    await input.fill("later unsent edit")
    await switchDraft(page, draftIDs[1]!)
    await input.fill("other draft")
    release.resolve()
    const accepted = page.locator('[data-titlebar-tab-link][href$="/session/ses_created_local"]')
    await expect(accepted).toHaveCount(1)
    await expect(input).toHaveText("other draft")
    await accepted.click()
    await expect(input).toHaveText("later unsent edit")
  } finally {
    release.resolve()
  }
})
const otherProject = {
  id: "proj_workspace_regression_other",
  worktree: `${root}-other-project`,
  vcs: "git",
  name: "workspace-draft-other-project",
  time: { created: 1, updated: 1 },
  sandboxes: [],
}
const session = {
  id: sessionID,
  slug: "workspace-regression",
  projectID: project.id,
  directory: root,
  title: "Existing session",
  version: "dev",
  time: { created: 1, updated: 1 },
}
const pathname = (url: string) => new URL(url).pathname
const createsWorktree = (request: Request) =>
  request.method() === "POST" && pathname(request.url()) === "/experimental/worktree"

async function open(
  page: Page,
  options: {
    worktree?: string
    directory?: string
    registeredRoot?: string
    projects?: (typeof project)[]
    worktrees?: string[]
    refreshedWorktrees?: string[]
    discoveryFails?: boolean
    refreshFails?: boolean
    menuFails?: boolean
    drafts?: number
    vcs?: (directory: string | null) => Promise<{ branch: string; commit?: string }>
    discoveryGate?: { attempt?: number; started: (attempt: number) => void; release: Promise<void> }
  } = {},
) {
  const registered = options.registeredRoot
    ? { ...project, worktree: options.registeredRoot, sandboxes: [root] }
    : undefined
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory: options.directory ?? root,
    project: registered ?? (options.directory === sandbox ? { ...project, sandboxes: [sandbox] } : project),
    sessions: [session],
    provider: {
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: { "claude-opus-4-6": { id: "claude-opus-4-6", name: "Test Model", limit: { context: 200_000 } } },
        },
      ],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "claude-opus-4-6" },
    },
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/path(?:\?.*)?$/, (route) => {
    const directory = new URL(route.request().url()).searchParams.get("directory") ?? root
    return route.fulfill({
      json: {
        home: "C:/",
        state: "",
        config: "",
        directory,
        worktree: registered?.worktree ?? root,
        gitCheckouts: { primary: root, linked: [sandbox] },
      },
      headers: { "access-control-allow-origin": "*" },
    })
  })
  await page.route(/\/vcs(?:\?.*)?$/, async (route) => {
    const query = new URL(route.request().url()).searchParams
    if (query.get("checkoutRoot") !== "true") return route.fallback()
    const json = options.vcs ? await options.vcs(query.get("directory")) : { branch: "main", checkoutRoot: true }
    await route.fulfill({ json, headers: { "access-control-allow-origin": "*" } })
  })
  if (options.projects) {
    await page.route(/\/(api\/)?project(?:\?.*)?$/, (route) =>
      route.fulfill({ json: options.projects, headers: { "access-control-allow-origin": "*" } }),
    )
    await page.route(/\/project\/current(?:\?.*)?$/, (route) => {
      const request = route.request()
      const directory =
        new URL(request.url()).searchParams.get("directory") ??
        decodeURIComponent(request.headers()["x-opencode-directory"] ?? "")
      return route.fulfill({
        json: options.projects?.find((item) => item.worktree === directory) ?? project,
        headers: { "access-control-allow-origin": "*" },
      })
    })
  }
  let discoveryAttempts = 0
  let worktreeCreates = 0
  await page.route(/\/worktree(?:\?.*)?$/, async (route) => {
    if (route.request().method() === "POST")
      return route.fulfill({
        json: {
          directory: ++worktreeCreates === 1 ? `${root}-created` : `${root}-created-${worktreeCreates}`,
          ready: true,
        },
        headers: { "access-control-allow-origin": "*" },
      })
    const attempt = ++discoveryAttempts
    if (
      route.request().method() === "GET" &&
      options.discoveryGate &&
      (!options.discoveryGate.attempt || options.discoveryGate.attempt === attempt)
    ) {
      options.discoveryGate.started(attempt)
      await options.discoveryGate.release
    }
    if (route.request().method() === "GET" && attempt === 1 && options.discoveryFails)
      return route.fulfill({ status: 500, json: { error: "Worktree discovery failed" } })
    if (route.request().method() === "GET" && attempt === 2 && options.refreshFails)
      return route.fulfill({ status: 500, json: { error: "Worktree refresh failed" } })
    if (route.request().method() === "GET" && attempt >= 3 && options.menuFails)
      return route.fulfill({ status: 500, json: { error: "Worktree menu failed" } })
    if (route.request().method() === "GET")
      return route.fulfill({
        json: (attempt > 1 ? options.refreshedWorktrees : undefined) ?? options.worktrees ?? [sandbox],
        headers: { "access-control-allow-origin": "*" },
      })
    return route.fallback()
  })
  await page.route(/\/api\/(health|location|model\/default)(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 404, json: {}, headers: { "access-control-allow-origin": "*" } }),
  )
  await page.route(/\/session(?:\/[^/]+)?(?:\/prompt_async)?(?:\?.*)?$/, async (route) => {
    const path = pathname(route.request().url())
    if (route.request().method() === "POST" && path === "/session") {
      const directory = new URL(route.request().url()).searchParams.get("directory") ?? root
      return route.fulfill({
        json: {
          ...session,
          id: `ses_created_${directory === root ? "local" : directory === sandbox ? "existing" : worktreeCreates}`,
          directory,
        },
        headers: { "access-control-allow-origin": "*" },
      })
    }
    if (route.request().method() === "POST" && path.endsWith("/prompt_async"))
      return route.fulfill({ json: {}, headers: { "access-control-allow-origin": "*" } })
    return route.fallback()
  })
  await page.addInitScript(
    ({ server, root, sessionID, directory, worktree, drafts, projects }) => {
      if (localStorage.getItem("settings.v3")) return
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({
          general: { newLayoutDesigns: true, shouldDisplayTabsToast: false },
          appearance: { tabPosition: "top", tabContent: "two-line" },
        }),
      )
      localStorage.setItem("opencode.settings.dat:defaultServerUrl", JSON.stringify(server))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          list: [server],
          projects: { local: projects.map((item) => ({ worktree: item.worktree, name: item.name, expanded: true })) },
          lastProject: { local: root },
        }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify(
          [
            { type: "draft", draftID: "draft_workspace_local", server, directory, worktree },
            { type: "draft", draftID: "draft_workspace_existing", server, directory, worktree },
            { type: "draft", draftID: "draft_workspace_created", server, directory, worktree },
          ]
            .slice(0, drafts)
            .concat([{ type: "session", server, sessionId: sessionID }]),
        ),
      )
    },
    {
      server,
      root,
      sessionID,
      directory: options.directory ?? root,
      worktree: options.worktree,
      drafts: options.drafts ?? 1,
      projects: options.projects ?? [project],
    },
  )
  await page.goto(`/new-session?draftId=${draftIDs[0]}`)
  const input = page.locator('[data-component="prompt-input"][contenteditable]')
  await expect(input).toBeEditable()
  await expect(page.locator('[data-component="prompt-input-v2"]')).toHaveCount(1)
  return input
}

function draftTab(page: Page, draftID = draftIDs[0]!) {
  return page.locator(`[data-titlebar-tab-slot][data-tab-key="draft:${draftID}"]`)
}

async function switchDraft(page: Page, draftID: string) {
  await draftTab(page, draftID).locator("[data-titlebar-tab-link]").click()
  await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftID}$`))
}

async function expectDraftPersisted(page: Page, text: string) {
  await expect
    .poll(() =>
      page.evaluate(async (text) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open("opencode-drafts")
          request.addEventListener("success", () => resolve(request.result))
          request.addEventListener("error", () => reject(request.error))
        })
        const values = await new Promise<string[]>((resolve, reject) => {
          const request = db.transaction("documents").objectStore("documents").getAll()
          request.addEventListener("success", () => resolve(request.result as string[]))
          request.addEventListener("error", () => reject(request.error))
        })
        db.close()
        return values.some((value) => value.includes(text))
      }, text),
    )
    .toBe(true)
}

async function submittedDirectory(page: Page, text: string) {
  const request = page.waitForRequest((item) => item.method() === "POST" && pathname(item.url()) === "/session")
  const prompt = page.waitForRequest(
    (item) => item.method() === "POST" && pathname(item.url()).endsWith("/prompt_async"),
  )
  await page.getByRole("button", { name: "Send", exact: true }).click()
  const created = await request
  expect(new URL(created.url()).searchParams.get("directory")).toBeTruthy()

  const promptRequest = await prompt
  expect(promptRequest.postDataJSON()).toMatchObject({ parts: [{ type: "text", text }] })
  return new URL(created.url()).searchParams.get("directory")
}

const namingDialog = (page: Page) => page.getByRole("dialog", { name: "New workspace" })
const workspaceNameField = (page: Page) => namingDialog(page).getByRole("textbox", { name: "Workspace name" })
const workspaceButton = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

async function openWorkspaceName(page: Page, selection: string) {
  await workspaceButton(page, selection).click()
  await page.getByRole("menuitem", { name: "New workspace", exact: true }).click()
  const field = workspaceNameField(page)
  await expect(field).toBeFocused()
  return field
}

async function nameWorkspace(page: Page, selection: string, value: string) {
  const field = await openWorkspaceName(page, selection)
  await field.fill(value)
  await namingDialog(page).getByRole("button", { name: "Create", exact: true }).click()
  await expect(page.locator('[data-component="dialog"]')).toHaveCount(0)
}

test("names a new workspace without creating it until submission", async ({ page }) => {
  const input = await open(page)
  const writes: string[] = []
  page.on("request", (request) => {
    if (createsWorktree(request) || (request.method() === "POST" && pathname(request.url()) === "/session"))
      writes.push(pathname(request.url()))
  })
  const name = await openWorkspaceName(page, "Local")
  const dialog = namingDialog(page)
  await expect(name).toHaveValue("")
  const generated = (await name.getAttribute("placeholder"))!
  expect(generated).toMatch(/^[a-z]+-[a-z]+$/)
  await name.fill("!!!")
  await name.press("Enter")
  await expect(dialog.getByRole("button", { name: "Create", exact: true })).toBeDisabled()
  await name.fill("a".repeat(101))
  await expect(dialog.getByRole("button", { name: "Create", exact: true })).toBeDisabled()
  await name.fill("Feature/API")
  await expect(dialog.getByText("Workspace will be named feature-api.")).toBeVisible()
  await name.clear()
  await expect(name).toHaveAttribute("placeholder", generated)
  await name.press("Enter")
  await expect(page.locator('[data-component="dialog"]')).toHaveCount(0)
  await expect(page.getByRole("button", { name: generated, exact: true })).toBeVisible()
  await expect(draftTab(page).locator('[data-slot="tab-project"]')).toHaveText(`workspace-draft-project · ${generated}`)
  expect(writes).toEqual([])
  const creation = page.waitForRequest(createsWorktree)
  await input.fill("use the displayed fallback")
  expect(await submittedDirectory(page, "use the displayed fallback")).toBe(`${root}-created`)
  expect((await creation).postDataJSON()).toMatchObject({ name: generated, waitUntilReady: true })
})

test("edits a confirmed name and preserves the generated fallback on cancel and Escape", async ({ page }) => {
  await open(page)
  let field = await openWorkspaceName(page, "Local")
  await field.fill("not selected")
  await namingDialog(page).getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(workspaceButton(page, "Local")).toBeVisible()
  field = await openWorkspaceName(page, "Local")
  const initial = await field.getAttribute("placeholder")
  await field.fill("BRQ-6282 AML")
  await field.press("Enter")
  await expect(workspaceButton(page, "brq-6282-aml")).toBeVisible()
  field = await openWorkspaceName(page, "brq-6282-aml")
  await expect(field).toHaveValue("brq-6282-aml")
  await expect(field).toHaveAttribute("placeholder", initial!)
  await field.fill("discard this")
  await field.press("Escape")
  await expect(workspaceButton(page, "brq-6282-aml")).toBeVisible()
  await nameWorkspace(page, "brq-6282-aml", "Fix Authentication")
  await expect(workspaceButton(page, "fix-authentication")).toBeVisible()
  await workspaceButton(page, "fix-authentication").click()
  await page.getByRole("menuitem", { name: "Local repository" }).click()
  field = await openWorkspaceName(page, "Local")
  await expect(field).toHaveValue("")
})

test("dismisses workspace naming when the submitting draft is promoted", async ({ page }) => {
  const input = await open(page)
  const admitted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(/\/prompt_async(?:\?.*)?$/, async (route) => {
    admitted.resolve()
    await release.promise
    await route.fallback()
  })

  try {
    await input.fill("promote this draft")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await admitted.promise
    const field = await openWorkspaceName(page, "Local")
    await field.fill("not for the promoted session")
    release.resolve()
    await expect(page).toHaveURL(/\/session\/ses_created_local$/)
    await expect(namingDialog(page)).toHaveCount(0)
  } finally {
    release.resolve()
  }
})

test("keeps three independent workspace drafts through Home, session navigation, and persisted reload", async ({
  page,
}) => {
  const input = await open(page, { drafts: 3, directory: sandbox })
  const writes: string[] = []
  page.on("request", (request) => {
    const path = pathname(request.url())
    if (createsWorktree(request) || (request.method() === "POST" && path === "/session")) writes.push(path)
  })
  await page.getByRole("button", { name: "workspace-draft-project-existing", exact: true }).click()
  await page.getByRole("menuitem", { name: "Local repository" }).click()
  await input.fill("local workspace draft")
  await expect(draftTab(page, draftIDs[0]).locator("[data-titlebar-tab-title]")).toHaveText("local workspace draft")
  await expectDraftPersisted(page, "local workspace draft")
  await switchDraft(page, draftIDs[1]!)
  const discovery = page.waitForResponse(
    (response) => response.url().includes("/worktree") && response.request().method() === "GET" && response.ok(),
  )
  await page.getByRole("button", { name: "workspace-draft-project-existing", exact: true }).click()
  await discovery
  await expect(page.getByRole("menuitem", { name: "Workspace…" })).toBeVisible()
  await page.getByRole("menuitem", { name: "Workspace…" }).click()
  await page.getByRole("menuitem", { name: "workspace-draft-project-existing" }).click()
  await page.locator('[data-component="prompt-input"][contenteditable]').fill("existing workspace draft")
  await expect(draftTab(page, draftIDs[1]).locator("[data-titlebar-tab-title]")).toHaveText("existing workspace draft")
  await expectDraftPersisted(page, "existing workspace draft")
  await switchDraft(page, draftIDs[2]!)
  await nameWorkspace(page, "workspace-draft-project-existing", "API Debugging")
  await page.locator('[data-component="prompt-input"][contenteditable]').fill("created workspace draft")
  await expect(draftTab(page, draftIDs[2]).locator("[data-titlebar-tab-title]")).toHaveText("created workspace draft")
  await expectDraftPersisted(page, "created workspace draft")
  for (const [index, title] of [
    "workspace-draft-project",
    "workspace-draft-project · workspace-draft-project-existing",
    "workspace-draft-project · api-debugging",
  ].entries()) {
    await expect(draftTab(page, draftIDs[index]).locator('[data-slot="tab-project"]')).toHaveText(title)
  }
  await page.getByRole("button", { name: "Home" }).click()
  await expect(page).toHaveURL(/\/$/)
  await page.locator(`[data-titlebar-tab-link][href$="/session/${sessionID}"]`).click()
  await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
  const sessionHeading = page.getByRole("heading", { name: session.title })
  await expect(sessionHeading).toBeVisible()
  await page.reload()
  await expect(sessionHeading).toBeVisible()
  const choices = ["Local", "workspace-draft-project-existing", "api-debugging"]
  for (const [index, text] of [
    "local workspace draft",
    "existing workspace draft",
    "created workspace draft",
  ].entries()) {
    await expect(draftTab(page, draftIDs[index]).locator("[data-titlebar-tab-title]")).toHaveText(text)
    await switchDraft(page, draftIDs[index]!)
    await expect(input).toHaveText(text)
    await expect(page.getByRole("button", { name: choices[index], exact: true })).toBeVisible()
  }
  expect(writes).toEqual([])
})

test("three drafts retain and submit independent New workspace selections", async ({ page }) => {
  const input = await open(page, { drafts: 3 })
  for (const [index, id] of draftIDs.entries()) {
    await switchDraft(page, id)
    await nameWorkspace(page, "Local", `Draft Name ${index + 1}`)
  }
  await page.reload()
  await expect(workspaceButton(page, `draft-name-${draftIDs.length}`)).toBeVisible()
  for (const [index, id] of draftIDs.entries()) {
    await switchDraft(page, id)
    const name = `draft-name-${index + 1}`
    await expect(workspaceButton(page, name)).toBeVisible()
    const text = `send draft ${index + 1} to its own workspace`
    const creation = page.waitForRequest(createsWorktree)
    await input.fill(text)
    expect(await submittedDirectory(page, text)).toBe(index === 0 ? `${root}-created` : `${root}-created-${index + 1}`)
    expect((await creation).postDataJSON()).toMatchObject({ name })
    await expect(draftTab(page, id)).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`/session/ses_created_${index + 1}$`))
    await expect(page.getByRole("heading", { name: session.title })).toBeVisible()
  }
})

test("persists an existing worktree selection and submits the draft to that directory", async ({ page }) => {
  const input = await open(page, { worktree: sandbox, worktrees: [sandbox] })
  await expect(page.getByRole("button", { name: "workspace-draft-project-existing" })).toBeVisible()
  await input.fill("send to existing workspace")
  expect(await submittedDirectory(page, "send to existing workspace")).toBe(sandbox)
})

test("ignores a stale workspace Git response and renders branch-only V1 responses", async ({ page }) => {
  let started!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => (started = resolve))
  const held = new Promise<void>((resolve) => (release = resolve))
  const settled = page.waitForEvent("requestfailed", {
    predicate: (request) => {
      const url = new URL(request.url())
      return (
        url.pathname === "/vcs" &&
        url.searchParams.get("checkoutRoot") === "true" &&
        url.searchParams.get("directory") === sandbox
      )
    },
  })
  // The pending request may reject if test setup fails before the selection is changed.
  void settled.catch(() => {})
  await open(page, {
    vcs: async (directory) => {
      if (directory !== sandbox) return { branch: "legacy-main" }
      started()
      await held
      return { branch: "linked", commit: "1234567890abcdef1234567890abcdef12345678" }
    },
  })
  try {
    await page.getByRole("button", { name: "Local", exact: true }).click()
    await page.getByRole("menuitem", { name: "Workspace…" }).click()
    await page.getByRole("menuitem", { name: "workspace-draft-project-existing" }).click()
    await entered
    const status = page.locator('[data-component="prompt-git-status"]')
    await expect(status).toHaveCount(0)
    await page.getByRole("button", { name: "workspace-draft-project-existing", exact: true }).click()
    await page.getByRole("menuitem", { name: "Local repository" }).click()
    await expect(status).toHaveText("legacy-main")
    release()
    await settled
    await status.hover()
    await expect(page.getByRole("tooltip")).toHaveText("legacy-main")
  } finally {
    release()
  }
})

test("keeps local and create workspace choices available when discovery fails", async ({ page }) => {
  await open(page, { discoveryFails: true })
  await page.getByRole("button", { name: "Local" }).click()
  await expect(page.getByRole("menuitem", { name: "Local repository" })).toBeVisible()
  await expect(page.getByRole("menuitem", { name: "New workspace" })).toBeVisible()
  await expect(page.getByRole("menuitem", { name: "Workspace…" })).toHaveCount(0)
})

test("removing a pending session's workspace requires explicitly choosing Local", async ({ page }) => {
  const input = await open(page, { worktree: sandbox, worktrees: [sandbox], refreshedWorktrees: [] })
  let admissions = 0
  await page.route(/\/prompt_async(?:\?.*)?$/, async (route) => {
    if (++admissions > 1) return route.fallback()
    await route.fulfill({ status: 503, json: { error: "Offline" }, headers: { "access-control-allow-origin": "*" } })
  })
  const creates: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && pathname(request.url()) === "/session")
      creates.push(new URL(request.url()).searchParams.get("directory") ?? "")
  })
  const text = "keep the workspace destination on retry"
  await input.fill(text)
  await input.press("Enter")
  await expect.poll(() => admissions).toBe(1)
  await expect(page.locator('[data-action="prompt-submit"]')).toHaveAccessibleName("Send")
  const removed = page.waitForResponse(
    (response) => pathname(response.url()).endsWith("/worktree") && response.request().method() === "GET" && response.ok(),
  )
  await workspaceButton(page, "workspace-draft-project-existing").click()
  expect(await (await removed).json()).toEqual([])
  await page.keyboard.press("Escape")
  await input.press("Enter")
  await expect(page.getByText(/^Could not verify the previous submission/)).toBeVisible()
  await expect(input).toHaveText(text)
  expect(creates).toEqual([sandbox])
  expect(admissions).toBe(1)

  await workspaceButton(page, "workspace-draft-project-existing").click()
  await page.getByRole("menuitem", { name: "Local repository" }).click()
  await expect(workspaceButton(page, "Local")).toBeVisible()
  expect(await submittedDirectory(page, text)).toBe(root)
})

test("retries failed workspace discovery after the pending request completes", async ({ page }) => {
  let startDiscovery!: () => void
  let releaseDiscovery!: () => void
  const started = new Promise<void>((resolve) => (startDiscovery = resolve))
  const release = new Promise<void>((resolve) => (releaseDiscovery = resolve))
  const input = await open(page, {
    worktree: sandbox,
    discoveryFails: true,
    discoveryGate: { started: startDiscovery, release },
  })
  await started
  const creates: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && pathname(request.url()) === "/session") creates.push(request.url())
  })
  await input.fill("retry after workspace discovery failed")
  await input.press("Enter")
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
  expect(creates).toEqual([])
  releaseDiscovery()
  await expect(page.locator('[data-action="prompt-submit"]')).toHaveAccessibleName("Send")
  await expect(page.getByRole("button", { name: "workspace-draft-project-existing" })).toBeVisible()
  expect(creates).toEqual([])
  expect(await submittedDirectory(page, "retry after workspace discovery failed")).toBe(sandbox)
})

test("submits once after discovery completes across draft switches and retry", async ({ page }) => {
  let markStarted!: (attempt: number) => void
  const nextStarted = new Promise<number>((resolve) => (markStarted = resolve))
  let releaseDiscovery!: () => void
  const release = new Promise<void>((resolve) => (releaseDiscovery = resolve))
  const input = await open(page, {
    drafts: 2,
    worktree: sandbox,
    discoveryGate: { started: markStarted, release },
  })
  await nextStarted
  await input.fill("submit after workspace discovery")
  const creates: string[] = []
  const prompts: string[] = []
  page.on("request", (request) => {
    if (request.method() !== "POST") return
    const path = pathname(request.url())
    if (path === "/session") creates.push(path)
    if (path.endsWith("/prompt_async")) prompts.push(path)
  })
  await input.press("Enter")
  await switchDraft(page, draftIDs[1]!)
  await switchDraft(page, draftIDs[0]!)
  await input.press("Enter")
  expect(creates).toEqual([])
  expect(prompts).toEqual([])

  releaseDiscovery()
  await expect.poll(() => creates).toHaveLength(1)
  await expect.poll(() => prompts).toHaveLength(1)
})

test("Stop releases a submitting draft and retry joins held discovery", async ({ page }) => {
  let startDiscovery!: () => void
  let releaseDiscovery!: () => void
  const started = new Promise<void>((resolve) => (startDiscovery = resolve))
  const release = new Promise<void>((resolve) => (releaseDiscovery = resolve))
  const input = await open(page, { worktree: sandbox, discoveryGate: { started: startDiscovery, release } })
  await started
  await input.fill("retry after stopping discovery")
  await input.press("Enter")
  await page.getByRole("button", { name: "Stop" }).click()
  await expect(input).toHaveText("retry after stopping discovery")
  await expect(input).toBeEditable()
  await expect(page.locator('[data-action="prompt-submit"]')).toHaveAccessibleName("Send")
  await input.press("Enter")
  releaseDiscovery()
  await expect(page).toHaveURL(/\/session\/ses_created_existing$/)
})

test("does not submit a removed worktree while refreshing its draft directory", async ({ page }) => {
  let startRefresh!: () => void
  let releaseRefresh!: () => void
  const refreshStarted = new Promise<void>((resolve) => (startRefresh = resolve))
  const refreshRelease = new Promise<void>((resolve) => (releaseRefresh = resolve))
  const input = await open(page, {
    directory: sandbox,
    worktree: sandbox,
    worktrees: [sandbox],
    refreshedWorktrees: [],
    discoveryGate: { attempt: 2, started: () => startRefresh(), release: refreshRelease },
  })
  await page.getByRole("button", { name: "workspace-draft-project-existing" }).click()
  await refreshStarted
  await page.keyboard.press("Escape")
  await input.fill("submit after removed workspace refresh")
  const creates: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && pathname(request.url()) === "/session") creates.push(request.url())
  })
  await input.press("Enter")
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
  expect(creates).toEqual([])
  releaseRefresh()
  await expect(workspaceButton(page, "workspace-draft-project-existing")).toBeVisible()
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible()
  await expect(input).toHaveText("submit after removed workspace refresh")
  expect(creates).toEqual([])
  await workspaceButton(page, "workspace-draft-project-existing").click()
  await page.getByRole("menuitem", { name: "Local repository" }).click()
  await expect(workspaceButton(page, "Local")).toBeVisible()
  await input.press("Enter")
  await expect.poll(() => creates).toHaveLength(1)
  expect(new URL(creates[0]!).searchParams.get("directory")).toBe(root)
  await expect(page).toHaveURL(/\/session\/ses_created_local$/)
})

test("submits to the local project when local is selected", async ({ page }) => {
  const input = await open(page, { directory: sandbox, worktree: sandbox, worktrees: [sandbox] })
  await page.getByRole("button", { name: "workspace-draft-project-existing" }).click()
  await page.getByRole("menuitem", { name: "Local repository" }).click()
  await expect(page.getByRole("button", { name: "Local" })).toBeVisible()
  await input.fill("send to local workspace")
  expect(await submittedDirectory(page, "send to local workspace")).toBe(root)
})

test("shows and submits to a linked checkout when V1 registered it as Local", async ({ page }) => {
  const input = await open(page, { worktree: "main", registeredRoot: sandbox })
  await expect(workspaceButton(page, "Local")).toBeVisible()
  await expect(draftTab(page).locator('[data-slot="tab-project"]')).toHaveText(
    `${project.name} \u00b7 workspace-draft-project-existing`,
  )
  const text = "send to the registered Local checkout"
  await input.fill(text)
  expect(await submittedDirectory(page, text)).toBe(sandbox)
})

test("uses the independent repository when another project still lists it as a sandbox", async ({ page }) => {
  const nested = { ...otherProject, worktree: `${root}/nested` }
  const input = await open(page, {
    directory: nested.worktree,
    worktree: "main",
    projects: [{ ...project, sandboxes: [nested.worktree] }, nested],
  })
  await expect(page.locator('[data-action="prompt-project"]').getByText(nested.name, { exact: true })).toBeVisible()
  const text = "send to the independent nested repository"
  await input.fill(text)
  expect(await submittedDirectory(page, text)).toBe(nested.worktree)
})

test("reselecting the same project does not clear the workspace selection", async ({ page }) => {
  await open(page, {
    directory: sandbox,
    worktree: sandbox,
    projects: [{ ...project, sandboxes: [sandbox] }, otherProject],
  })
  await page.locator('[data-action="prompt-project"]').click()
  const selected = page.getByRole("menuitemradio", { name: project.name, exact: true })
  await expect(selected).toBeChecked()
  await selected.click()
  await expect(page.getByRole("menuitemradio", { name: project.name, exact: true })).toBeHidden()
  await expect(page.getByRole("button", { name: "workspace-draft-project-existing", exact: true })).toBeVisible()
  await nameWorkspace(page, "workspace-draft-project-existing", "Keep this name")
  await page.locator('[data-action="prompt-project"]').click()
  await selected.click()
  await expect(selected).toBeHidden()
  await expect(workspaceButton(page, "keep-this-name")).toBeVisible()
})

test("does not show an independent clone as the project of a linked checkout", async ({ page }) => {
  const clone = { ...otherProject, id: project.id, sandboxes: [sandbox] }
  await open(page, { directory: sandbox, projects: [clone] })
  const trigger = page.locator('[data-action="prompt-project"]')
  await expect(trigger).toHaveText(sandbox)
  await trigger.click()
  await expect(page.getByRole("menuitemradio", { name: clone.name })).toBeVisible()
  await expect(page.getByRole("menuitemradio", { checked: true })).toHaveCount(0)
})

test("shows no selected project for an unmatched draft until the first project is chosen", async ({ page }) => {
  const directory = `${root}-unopened`
  const input = await open(page, { directory, projects: [project, otherProject] })
  const trigger = page.locator('[data-action="prompt-project"]')
  await expect(trigger).toHaveText(directory)
  await trigger.click()
  const checked = page.getByRole("menuitemradio", { checked: true })
  const first = page.getByRole("menuitemradio", { name: project.name, exact: true })
  await expect(first).toBeVisible()
  await expect(checked).toHaveCount(0)
  await first.click()
  await expect(trigger.getByText(project.name, { exact: true })).toBeVisible()
  await trigger.click()
  await expect(checked).toHaveAccessibleName(project.name)
  await page.keyboard.press("Escape")
  const text = "send after explicitly choosing the first project"
  await input.fill(text)
  expect(await submittedDirectory(page, text)).toBe(root)
})

test("switches projects without carrying the prior project's workspace selection", async ({ page }) => {
  const input = await open(page, { worktree: sandbox, worktrees: [sandbox], projects: [project, otherProject] })
  await expect(workspaceButton(page, "workspace-draft-project-existing")).toBeVisible()
  await input.fill("keep this draft when changing projects")
  await page.locator('[data-action="prompt-project"]').click()
  await page.getByRole("menuitemradio", { name: "workspace-draft-other-project" }).click()
  await expect(draftTab(page).locator('[data-slot="tab-project"]')).toHaveText("workspace-draft-other-project")
  await expect(page.getByRole("button", { name: "workspace-draft-project-existing", exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Local", exact: true })).toBeVisible()
  await expect(draftTab(page).locator("[data-titlebar-tab-title]")).toHaveText("keep this draft when changing projects")
})

test("switching projects clears a confirmed workspace name without clearing draft text", async ({ page }) => {
  const input = await open(page, { projects: [project, otherProject] })
  await nameWorkspace(page, "Local", "Project Only")
  await input.fill("keep this named draft when changing projects")
  await page.locator('[data-action="prompt-project"]').click()
  await page.getByRole("menuitemradio", { name: otherProject.name, exact: true }).click()
  await expect(draftTab(page).locator('[data-slot="tab-project"]')).toHaveText(otherProject.name)
  await expect(workspaceButton(page, "Local")).toBeVisible()
  await expect(input).toHaveText("keep this named draft when changing projects")
  await expect(await openWorkspaceName(page, "Local")).toHaveValue("")
})

test("submits an older draft with an unnamed create selection", async ({ page }) => {
  const input = await open(page, { worktree: "create" })
  const creation = page.waitForRequest(createsWorktree)
  await input.fill("send to new workspace")
  expect(await submittedDirectory(page, "send to new workspace")).toBe(`${root}-created`)
  expect((await creation).postDataJSON()).not.toHaveProperty("name")
})

test("reuses a created workspace when a switched draft's session creation fails", async ({ page }) => {
  const input = await open(page, { drafts: 2 })
  await nameWorkspace(page, "Local", "Original workspace")
  await input.fill("retain the original workspace draft")

  const release = Promise.withResolvers<void>()
  let worktreeCreates = 0
  let sessionCreates = 0
  await page.route(/\/path(?:\?.*)?$/, (route) => {
    if (!worktreeCreates) return route.fallback()
    return route.fulfill({
      json: {
        home: "C:/",
        state: "",
        config: "",
        directory: root,
        worktree: root,
        gitCheckouts: { primary: root, linked: [sandbox, `${root}-created`] },
      },
      headers: { "access-control-allow-origin": "*" },
    })
  })
  await page.route(/\/worktree(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    worktreeCreates++
    return route.fulfill({
      json: { directory: `${root}-created`, ready: true },
      headers: { "access-control-allow-origin": "*" },
    })
  })
  await page.route(/\/session(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    sessionCreates++
    if (sessionCreates === 1) {
      await release.promise
      return route.fulfill({
        status: 500,
        json: { message: "delayed session failure" },
        headers: { "access-control-allow-origin": "*" },
      })
    }
    return route.fulfill({
      json: { ...session, id: "ses_created_workspace_retry", directory: `${root}-created` },
      headers: { "access-control-allow-origin": "*" },
    })
  })

  const firstCreate = page.waitForRequest(
    (request) => request.method() === "POST" && pathname(request.url()) === "/session",
  )
  await page.getByRole("button", { name: "Send" }).click()
  expect(new URL((await firstCreate).url()).searchParams.get("directory")).toBe(`${root}-created`)
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
  await expect.poll(() => sessionCreates).toBe(1)
  await switchDraft(page, draftIDs[1]!)
  await switchDraft(page, draftIDs[0]!)
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
  await input.press("Enter")
  expect(worktreeCreates).toBe(1)
  expect(sessionCreates).toBe(1)

  release.resolve()
  await expect(page.getByText("Failed to create session", { exact: true })).toBeVisible()
  await expect(input).toHaveText("retain the original workspace draft")
  await switchDraft(page, draftIDs[1]!)
  await switchDraft(page, draftIDs[0]!)
  await expect(workspaceButton(page, "original-workspace")).toBeVisible()
  await expect(input).toHaveText("retain the original workspace draft")

  const retry = page.waitForRequest((request) => request.method() === "POST" && pathname(request.url()) === "/session")
  const retryPrompt = page.waitForRequest(
    (request) => request.method() === "POST" && pathname(request.url()).endsWith("/prompt_async"),
  )
  await input.press("Enter")
  const retried = await retry
  expect(new URL(retried.url()).searchParams.get("directory")).toBe(`${root}-created`)
  expect((await retryPrompt).postDataJSON()).toMatchObject({
    parts: [{ type: "text", text: "retain the original workspace draft" }],
  })
  await expect.poll(() => worktreeCreates).toBe(1)
  await expect.poll(() => sessionCreates).toBe(2)
  await expect(page).toHaveURL(/\/session\/ses_created_workspace_retry$/)
})

test("prepares a fresh worktree when a name is confirmed again after choosing Local", async ({ page }) => {
  const input = await open(page)
  await nameWorkspace(page, "Local", "Fresh attempt")
  await page.route(
    /\/prompt_async(?:\?.*)?$/,
    (route) =>
      route.fulfill({
        status: 500,
        json: { message: "admission failed" },
        headers: { "access-control-allow-origin": "*" },
      }),
    { times: 1 },
  )
  await input.fill("submit with a fresh workspace")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(page.getByText("admission failed", { exact: true })).toBeVisible()
  await workspaceButton(page, "fresh-attempt").click()
  await page.getByRole("menuitem", { name: "Local repository" }).click()
  await nameWorkspace(page, "Local", "Fresh attempt")

  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(page).toHaveURL(/\/session\/ses_created_2$/)
})

test("revalidates an external workspace after its sending-time refresh fails", async ({ page }) => {
  let markRefreshStarted!: () => void
  let releaseRefresh!: () => void
  const refreshStarted = new Promise<void>((resolve) => (markRefreshStarted = resolve))
  const refreshRelease = new Promise<void>((resolve) => (releaseRefresh = resolve))
  const input = await open(page, {
    worktree: sandbox,
    worktrees: [sandbox],
    refreshedWorktrees: [],
    refreshFails: true,
    discoveryGate: { attempt: 2, started: () => markRefreshStarted(), release: refreshRelease },
  })
  await expect(page.getByRole("button", { name: "workspace-draft-project-existing" })).toBeVisible()
  const failedRefresh = page.waitForResponse(
    (response) =>
      response.url().includes("/worktree") && response.request().method() === "GET" && response.status() === 500,
  )
  await page.getByRole("button", { name: "workspace-draft-project-existing" }).click()
  await refreshStarted
  await page.keyboard.press("Escape")
  await input.fill("do not send to a stale external workspace")
  await input.press("Enter")
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
  releaseRefresh()
  await failedRefresh
  await expect(page.locator('[data-action="prompt-submit"]')).toHaveAccessibleName("Send")

  const creates: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && pathname(request.url()) === "/session") creates.push(request.url())
  })
  const retryDiscovery = page.waitForResponse(
    (response) =>
      response.url().includes("/worktree") && response.request().method() === "GET" && response.status() === 200,
  )
  await input.press("Enter")
  await retryDiscovery
  await expect(workspaceButton(page, "workspace-draft-project-existing")).toBeVisible()
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible()
  await expect(input).toHaveText("do not send to a stale external workspace")
  expect(creates).toEqual([])
  await workspaceButton(page, "workspace-draft-project-existing").click()
  await page.getByRole("menuitem", { name: "Local repository" }).click()
  await expect(workspaceButton(page, "Local")).toBeVisible()
  await input.press("Enter")
  await expect.poll(() => creates).toHaveLength(1)
  expect(new URL(creates[0]!).searchParams.get("directory")).toBe(root)
  await expect(page).toHaveURL(/\/session\/ses_created_local$/)
})

test("a delayed session creation failure leaves both drafts' selections and prompts intact", async ({ page }) => {
  const input = await open(page, { drafts: 2, worktree: "create" })
  const release = Promise.withResolvers<void>()
  await page.route(/\/session(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    await release.promise
    await route.fulfill({
      status: 500,
      json: { message: "delayed failure" },
      headers: { "access-control-allow-origin": "*" },
    })
  })
  await input.fill("first draft while preparing")
  const creating = page.waitForRequest(
    (request) => request.method() === "POST" && pathname(request.url()) === "/session",
  )
  await input.press("Enter")
  const request = await creating
  expect(new URL(request.url()).searchParams.get("directory")).toBe(`${root}-created`)

  await switchDraft(page, draftIDs[1]!)
  await page.getByRole("button", { name: "New workspace", exact: true }).click()
  await page.getByRole("menuitem", { name: "Local repository" }).click()
  await input.fill("second draft while first is preparing")
  release.resolve()
  await expect(page.getByText("Failed to create session", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "Local", exact: true })).toBeVisible()
  await expect(input).toHaveText("second draft while first is preparing")
  await switchDraft(page, draftIDs[0]!)
  await expect(page.getByRole("button", { name: "New workspace", exact: true })).toBeVisible()
  await expect(input).toHaveText("first draft while preparing")
})

test("restores the in-flight lock when a draft returns to its original project", async ({ page }) => {
  const input = await open(page, { projects: [project, otherProject], worktree: sandbox })
  const release = Promise.withResolvers<void>()
  const admission = Promise.withResolvers<void>()
  const admit = Promise.withResolvers<void>()
  let sessionCreates = 0
  const prompts: string[] = []
  await page.route(/\/session(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    sessionCreates++
    await release.promise
    const directory = new URL(route.request().url()).searchParams.get("directory") ?? root
    return route.fulfill({
      json: { ...session, id: "ses_created_existing", directory },
      headers: { "access-control-allow-origin": "*" },
    })
  })
  page.on("request", (request) => {
    if (request.method() === "POST" && pathname(request.url()).endsWith("/prompt_async")) prompts.push(request.url())
  })
  await page.route(/\/prompt_async(?:\?.*)?$/, async (route) => {
    admission.resolve()
    await admit.promise
    await route.fallback()
  })

  await input.fill("one send while switching projects and back")
  const creating = page.waitForRequest(
    (request) => request.method() === "POST" && pathname(request.url()) === "/session",
  )
  await input.press("Enter")
  expect(new URL((await creating).url()).searchParams.get("directory")).toBe(sandbox)
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
  const projectPicker = page.locator('[data-action="prompt-project"]')
  for (const directory of [otherProject.worktree, root]) {
    await projectPicker.click()
    const option = page.locator(`[data-option-key="project::${encodeURIComponent(directory)}"]`)
    await option.click()
    await expect(option).toBeHidden()
    await expect
      .poll(() =>
        page.evaluate((id) => {
          const tabs = JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs") ?? "[]")
          return tabs.find((tab: { draftID?: string }) => tab.draftID === id)?.directory
        }, draftIDs[0]),
      )
      .toBe(directory)
    if (directory === otherProject.worktree) {
      await expect(page.getByRole("button", { name: "Send" })).toBeVisible()
      release.resolve()
      await admission.promise
    }
  }
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
  await input.press("Enter")
  expect(sessionCreates).toBe(1)
  expect(prompts).toHaveLength(1)
  admit.resolve()
  await expect(page).toHaveURL(/\/session\/ses_created_existing$/)
  await expect.poll(() => prompts).toHaveLength(1)
  expect(sessionCreates).toBe(1)
})

test("Stop cancels a held existing-worktree submission after switching drafts", async ({ page }) => {
  const input = await open(page, { drafts: 2, worktree: sandbox, worktrees: [sandbox] })
  const release = Promise.withResolvers<void>()
  let sessionCreates = 0
  const prompts: string[] = []
  await page.route(/\/session(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    sessionCreates++
    await release.promise
    return route.fulfill({
      json: { ...session, id: "ses_created_existing", directory: sandbox },
      headers: { "access-control-allow-origin": "*" },
    })
  })
  page.on("request", (request) => {
    if (request.method() === "POST" && pathname(request.url()).endsWith("/prompt_async")) prompts.push(request.url())
  })

  await input.fill("keep this stopped worktree draft")
  const creating = page.waitForRequest(
    (request) => request.method() === "POST" && pathname(request.url()) === "/session",
  )
  await input.press("Enter")
  await creating
  await switchDraft(page, draftIDs[1]!)
  await switchDraft(page, draftIDs[0]!)
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
  await page.getByRole("button", { name: "Stop" }).click()
  await expect(input).toHaveText("keep this stopped worktree draft")
  await expect(page.getByRole("button", { name: "workspace-draft-project-existing", exact: true })).toBeVisible()

  const removed = page.waitForRequest(
    (request) => pathname(request.url()) === "/session/ses_created_existing" && request.method() === "DELETE",
  )
  release.resolve()
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible()
  await removed
  expect(sessionCreates).toBe(1)
  expect(prompts).toEqual([])
  await expect(input).toHaveText("keep this stopped worktree draft")
  await expect(page.getByRole("button", { name: "workspace-draft-project-existing", exact: true })).toBeVisible()
})

test("a failed menu refresh after worktree removal still permits choosing Local", async ({ page }) => {
  const input = await open(page, {
    directory: sandbox,
    worktree: sandbox,
    worktrees: [sandbox],
    refreshedWorktrees: [],
    menuFails: true,
  })
  const removed = page.waitForResponse(
    (response) => response.url().includes("/worktree") && response.request().method() === "GET" && response.ok(),
  )
  await page.getByRole("button", { name: "workspace-draft-project-existing", exact: true }).click()
  expect(await removed.then((response) => response.json())).toEqual([])
  await page.keyboard.press("Escape")

  const failedMenu = page.waitForResponse(
    (response) =>
      response.url().includes("/worktree") && response.request().method() === "GET" && response.status() === 500,
  )
  await workspaceButton(page, "workspace-draft-project-existing").click()
  await failedMenu
  await page.getByRole("menuitem", { name: "Local repository" }).click()
  await expect(page.getByRole("button", { name: "Local", exact: true })).toBeVisible()

  await input.fill("submit with intentional Local after menu failure")
  expect(await submittedDirectory(page, "submit with intentional Local after menu failure")).toBe(root)
})

test("shows the existing draft workspace in its two-line subtitle", async ({ page }) => {
  await open(page, { worktree: sandbox, projects: [{ ...project, sandboxes: [sandbox] }] })
  const slot = draftTab(page)
  await expect(slot.locator("[data-titlebar-tab-title]")).toHaveText("New session")
  await expect(slot.locator('[data-slot="tab-project"]')).toHaveText(
    "workspace-draft-project · workspace-draft-project-existing",
  )
})

for (const selection of ["New", "Local", "existing"] as const) {
  test(`keeps the active draft stable while ${selection} workspace admission is held`, async ({ page }) => {
    const input = await open(page, { drafts: 2, worktrees: [sandbox] })
    if (selection === "New") await nameWorkspace(page, "Local", "Admission Workspace")
    if (selection === "existing") {
      await workspaceButton(page, "Local").click()
      await page.getByRole("menuitem", { name: "Workspace…", exact: true }).click()
      await page.getByRole("menuitem", { name: "workspace-draft-project-existing", exact: true }).click()
    }

    const admission = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    await page.route(/\/prompt_async(?:\?.*)?$/, async (route) => {
      admission.resolve()
      await release.promise
      await route.fallback()
    })

    const submitted = "submit draft A once"
    const edits = "unsent edits for draft B"
    const acceptedID =
      selection === "New" ? "ses_created_1" : selection === "existing" ? "ses_created_existing" : "ses_created_local"
    const acceptedTab = page.locator("[data-titlebar-tab-slot]").filter({
      has: page.locator(`[data-titlebar-tab-link][href$="/session/${acceptedID}"]`),
    })
    const creates: string[] = []
    const prompts: string[] = []
    page.on("request", (request) => {
      if (request.method() !== "POST") return
      const path = pathname(request.url())
      if (path === "/session") creates.push(request.url())
      if (path.endsWith("/prompt_async")) prompts.push(request.url())
    })

    try {
      await input.fill(submitted)
      await page.getByRole("button", { name: "Send", exact: true }).click()
      await admission.promise
      await expect(page.getByRole("button", { name: "Stop" })).toBeVisible()
      await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftIDs[0]}$`))
      await expect(draftTab(page, draftIDs[0]!)).toHaveCount(1)
      expect(creates).toHaveLength(1)
      expect(prompts).toHaveLength(1)

      await switchDraft(page, draftIDs[1]!)
      await input.fill("draft B stays independent")
      await expect(input).toBeFocused()
      await expect(workspaceButton(page, "Local")).toBeVisible()
      await switchDraft(page, draftIDs[0]!)
      await expect(input).toHaveText(submitted)
      await switchDraft(page, draftIDs[1]!)
      await input.fill(edits)
      await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftIDs[1]}$`))
      await expect(input).toHaveText(edits)
      await expect(input).toBeFocused()
      await expect(workspaceButton(page, "Local")).toBeVisible()

      release.resolve()
      await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftIDs[1]}$`))
      await expect(draftTab(page, draftIDs[0]!)).toHaveCount(0)
      await expect(acceptedTab).toHaveCount(1)
      await expect(acceptedTab.locator("[data-titlebar-tab-title]")).toHaveText(session.title)
      await expect.poll(() => prompts).toHaveLength(1)
      expect(
        JSON.parse(await page.evaluate(() => localStorage.getItem("opencode.window.browser.dat:tabs")!)),
      ).toContainEqual(expect.objectContaining({ type: "session", sessionId: acceptedID }))

      await expect(input).toHaveText(edits)
      await expect(input).toBeFocused()
      await expect(workspaceButton(page, "Local")).toBeVisible()
      await expect(acceptedTab).toHaveCount(1)
      expect(creates).toHaveLength(1)
      expect(prompts).toHaveLength(1)
      expect(new URL(creates[0]!).searchParams.get("directory")).toBe(
        selection === "existing" ? sandbox : selection === "New" ? `${root}-created` : root,
      )
    } finally {
      release.resolve()
    }
  })
}

test("does not restore a submitted draft closed before admission completes", async ({ page }) => {
  const input = await open(page, { drafts: 2 })
  const admission = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(/\/prompt_async(?:\?.*)?$/, async (route) => {
    admission.resolve()
    await release.promise
    await route.fallback()
  })
  const creates: string[] = []
  const prompts: Request[] = []
  page.on("request", (request) => {
    if (request.method() !== "POST") return
    const path = pathname(request.url())
    if (path === "/session") creates.push(request.url())
    if (path.endsWith("/prompt_async")) prompts.push(request)
  })

  try {
    await input.fill("submit before closing draft")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await admission.promise
    await draftTab(page).locator("[data-titlebar-tab-link]").click({ button: "right" })
    await page.getByRole("menuitem", { name: "Close tab", exact: true }).click()
    await expect(draftTab(page)).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftIDs[1]}$`))

    const accepted = page.waitForResponse(
      (response) => pathname(response.url()).endsWith("/prompt_async") && response.status() === 200,
    )
    release.resolve()
    await accepted
    await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftIDs[1]}$`))
    await expect(draftTab(page, draftIDs[1]!)).toHaveCount(1)
    await expect(draftTab(page)).toHaveCount(0)
    await expect
      .poll(() =>
        page.evaluate(() =>
          JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs")!).map(
            (tab: { type: string; draftID?: string; sessionId?: string }) =>
              tab.type === "draft" ? `draft:${tab.draftID}` : `session:${tab.sessionId}`,
          ),
        ),
      )
      .toEqual([`draft:${draftIDs[1]}`, `session:${sessionID}`])
    await expect(input).toHaveText("")
    expect(creates).toHaveLength(1)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.postDataJSON()).toMatchObject({ parts: [{ type: "text", text: "submit before closing draft" }] })
  } finally {
    release.resolve()
  }
})

test("promotes a submitted draft after returning to its project during held admission", async ({ page }) => {
  const input = await open(page, { drafts: 2, projects: [project, otherProject] })
  const admission = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(/\/prompt_async(?:\?.*)?$/, async (route) => {
    admission.resolve()
    await release.promise
    await route.fallback()
  })

  try {
    await input.fill("keep draft A after changing projects")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await admission.promise
    const picker = page.locator('[data-action="prompt-project"]')
    for (const target of [otherProject, project]) {
      await picker.click()
      const option = page.locator(`[data-option-key="project::${encodeURIComponent(target.worktree)}"]`)
      await option.click()
      await expect(picker.getByText(target.name, { exact: true })).toBeVisible()
    }
    await expect(draftTab(page).locator('[data-slot="tab-project"]')).toHaveText(project.name)

    const accepted = page.waitForResponse(
      (response) => pathname(response.url()).endsWith("/prompt_async") && response.status() === 200,
    )
    release.resolve()
    await accepted
    await expect(page).toHaveURL(/\/session\/ses_created_local$/)
    await expect(draftTab(page, draftIDs[0]!)).toHaveCount(0)
    await expect(input).toHaveText("")
  } finally {
    release.resolve()
  }
})

test("merges held-admission edits into an already-open destination session", async ({ page }) => {
  const input = await open(page, { drafts: 2 })
  await page.route(/\/session(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    return route.fulfill({ json: session, headers: { "access-control-allow-origin": "*" } })
  })
  const admission = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(/\/prompt_async(?:\?.*)?$/, async (route) => {
    admission.resolve()
    await release.promise
    await route.fallback()
  })

  try {
    await input.fill("submitted prompt")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await admission.promise
    await input.fill("later source edit")
    await page.locator(`[data-titlebar-tab-link][href$="/session/${sessionID}"]`).click()
    const destination = page.locator('[data-component="prompt-input"][contenteditable]')
    await expect(destination).toBeEditable()
    await destination.fill("later destination edit")
    await page.locator(`[data-titlebar-tab-link][href$="/session/${sessionID}"]`).click({ button: "right" })
    await page.getByRole("menuitem", { name: "Close tab", exact: true }).click()
    await expect(page.locator(`[data-titlebar-tab-link][href$="/session/${sessionID}"]`)).toHaveCount(0)
    await page.getByRole("button", { name: "Home", exact: true }).click()
    const sessionRow = page.locator('[data-component="home-session-row"]').filter({ hasText: session.title })
    await expect(sessionRow).toBeVisible()
    await sessionRow.click()
    const reopened = page.locator('[data-component="prompt-input"][contenteditable]')
    await expect(reopened).toBeEditable()
    await expect(reopened).toHaveText("later destination edit")

    release.resolve()
    await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
    await expect(reopened).toHaveText("later destination edit\n\nlater source edit")
  } finally {
    release.resolve()
  }
})

test("replaces an inactive draft in its collapsed group after background admission", async ({ page }) => {
  const input = await open(page, { drafts: 2 })
  await page.evaluate((ids) => {
    const key = "opencode.window.browser.dat:tabs"
    const tabs = JSON.parse(localStorage.getItem(key)!)
    localStorage.setItem(
      key,
      JSON.stringify([
        {
          type: "group",
          id: "group:workspace-drafts",
          name: "Workspace drafts",
          color: "blue",
          collapsed: true,
          tabs: tabs.slice(0, 2),
        },
        tabs[2],
      ]),
    )
    history.replaceState(null, "", `/new-session?draftId=${ids[0]}`)
  }, draftIDs)
  await page.reload()
  await expect(page).toHaveURL(new RegExp(`/new-session\\?draftId=${draftIDs[0]}$`))
  const group = page.locator('[data-titlebar-tab-group][data-group-id="group:workspace-drafts"]')
  await expect(group).toBeVisible()
  await expect(group.locator("[data-titlebar-tab-group-toggle]")).toHaveAttribute("aria-expanded", "false")

  const admission = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(/\/prompt_async(?:\?.*)?$/, async (route) => {
    admission.resolve()
    await release.promise
    await route.fallback()
  })
  const creates: string[] = []
  const prompts: Request[] = []
  page.on("request", (request) => {
    if (request.method() !== "POST") return
    const path = pathname(request.url())
    if (path === "/session") creates.push(request.url())
    if (path.endsWith("/prompt_async")) prompts.push(request)
  })

  try {
    await input.fill("accepted from collapsed group")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await admission.promise
    await page.locator(`[data-titlebar-tab-link][href$="/session/${sessionID}"]`).click()
    await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
    const admitted = page.waitForResponse(
      (response) => pathname(response.url()).endsWith("/prompt_async") && response.status() === 200,
    )
    release.resolve()
    await admitted

    const accepted = page.locator('[data-titlebar-tab-slot][data-group-id="group:workspace-drafts"]').filter({
      has: page.locator('[data-titlebar-tab-link][href$="/session/ses_created_local"]'),
    })
    await expect(accepted).toHaveCount(1)
    await expect(draftTab(page, draftIDs[0]!)).toHaveCount(0)
    await expect(draftTab(page, draftIDs[1]!)).toHaveAttribute("data-group-id", "group:workspace-drafts")
    await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
    await expect(group.locator("[data-titlebar-tab-group-toggle]")).toHaveAttribute("aria-expanded", "false")
    await expect
      .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs")!)))
      .toEqual([
        expect.objectContaining({
          type: "group",
          id: "group:workspace-drafts",
          collapsed: true,
          tabs: [
            expect.objectContaining({ type: "session", sessionId: "ses_created_local" }),
            expect.objectContaining({ type: "draft", draftID: draftIDs[1] }),
          ],
        }),
        expect.objectContaining({ type: "session", sessionId: sessionID }),
      ])
    expect(creates).toHaveLength(1)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.postDataJSON()).toMatchObject({
      parts: [{ type: "text", text: "accepted from collapsed group" }],
    })
  } finally {
    release.resolve()
  }
})
