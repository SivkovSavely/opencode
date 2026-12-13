import { expect, test, type Page } from "@playwright/test"
import { Schema } from "effect"
import { MockServiceUnavailable } from "../utils/mock-api"
import {
  NO_PROVIDER,
  REMOTE_SERVER,
  SERVER,
  T0,
  expectPath,
  holdRoute,
  project,
  seed,
  session,
  sessionHref,
  type TabSeed,
} from "../utils/app"
import { mockServers, type MockServerConfig } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"
import { openNativeSession, startTranscriptServer } from "../utils/transcript"

test("F020 native process restart rehydrates the same mounted page without refreshing", async ({ page }, testInfo) => {
  await using backend = await startTranscriptServer({ modelName: "F020 Before" })
  const requests: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())

    if (url.origin === backend.origin) requests.push(url.pathname)
  })
  const view = await openNativeSession(page, backend)
  await expectSessionTitle(page, "F020 native session")
  await expect(page.locator('[data-timeline-row="UserMessage"]')).toContainText("F020 original native prompt")
  await expect(page.locator('[data-action="composer-model"]')).toContainText("F020 Before")
  const draft = "Keep  this exact\nF020 draft  "
  await view.editor.fill(draft)
  await expect(view.editor).toHaveJSProperty("innerText", draft)
  await page.evaluate(() => {
    const marker = document.createElement("meta")
    marker.name = "f020-page-identity"
    marker.content = "same-document"
    document.head.append(marker)
  })
  const firstPID = backend.pid()
  const before = requests.length
  await backend.stop()
  await expect(page.locator('[data-action="composer-submit"]')).toBeDisabled()
  await view.editor.press("Enter")
  await expect(view.editor).toHaveJSProperty("innerText", draft)
  await expect(page.locator('[data-timeline-row="UserMessage"]')).toHaveCount(1)
  expect(requests.slice(before)).not.toContain(`/api/session/${view.session.id}/prompt`)

  await backend.restart({
    modelName: "F020 After",
    prepare: {
      sessionID: view.session.id,
      title: "F020 recovered native session",
      text: "F020 missed while offline",
      running: true,
    },
  })
  expect(backend.pid()).not.toBe(firstPID)
  await expectSessionTitle(page, "F020 recovered native session")
  await expect(page.locator('[data-timeline-row="UserMessage"]')).toHaveCount(2)
  await expect(
    page.locator('[data-timeline-row="UserMessage"]').filter({ hasText: "F020 missed while offline" }),
  ).toBeVisible()
  await expect(page.locator('[data-action="composer-model"]')).toContainText("F020 After")
  await expect(page.locator('[data-action="composer-submit"]')).toBeEnabled()
  await expect(view.editor).toHaveJSProperty("innerText", draft)
  const active = await view.api.session.active()
  expect(Object.hasOwn(active, view.session.id)).toBe(true)
  await view.editor.fill("")
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Stop", exact: true }).click()
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0)
  await view.api.experimental.session.wait({ sessionID: view.session.id })
  expect(Object.hasOwn(await view.api.session.active(), view.session.id)).toBe(false)
  await view.editor.fill(draft)
  await expect(page.locator('meta[name="f020-page-identity"]')).toHaveAttribute("content", "same-document")
  await expect(page.locator('[data-titlebar-tab-slot][data-active="true"]')).toContainText(
    "F020 recovered native session",
  )
  await page.getByRole("button", { name: "More options", exact: true }).click()
  await expect(page.getByRole("menuitem", { name: /Manage queue/ })).toBeVisible()
  await page.keyboard.press("Escape")
  await page.locator('[data-action="composer-model"]').click()
  await expect(page.getByRole("dialog").getByText("F020 After", { exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  const recovered = requests.slice(before)
  expect(recovered).toContain("/api/session/active")
  expect(recovered).toContain("/api/provider")
  expect(recovered).toContain("/api/model")
  expect(recovered).toContain("/api/location")
  expect(requests.filter((path) => !path.startsWith("/api/"))).toEqual([])
  await testInfo.attach("native-process-restart", {
    body: JSON.stringify({ origin: backend.origin, firstPID, secondPID: backend.pid(), active, recovered }),
    contentType: "application/json",
  })
})

test("F020 a failed native reconnect bootstrap keeps content and offers an in-page retry", async ({ page }) => {
  await using backend = await startTranscriptServer({ modelName: "F020 Before" })
  const view = await openNativeSession(page, backend)
  await expectSessionTitle(page, "F020 native session")
  await expect(page.locator('[data-timeline-row="UserMessage"]')).toContainText("F020 original native prompt")
  await expect(page.locator('[data-action="composer-model"]')).toContainText("F020 Before")
  await view.editor.fill("Keep draft through failed bootstrap")
  await backend.stop()
  await expect(page.locator('[data-action="composer-submit"]')).toBeDisabled()
  // The unscoped Location read is owned by the global bootstrap. A scoped read also serves the mounted Location.
  const locationURL = `${backend.origin}/api/location`
  const appOrigin = new URL(page.url()).origin
  let recovering = false
  await page.route(locationURL, (route) => {
    if (route.request().method() !== "GET" || recovering) return route.fallback()

    return route.fulfill({
      status: 503,
      headers: { "access-control-allow-origin": appOrigin },
      json: Schema.encodeSync(MockServiceUnavailable)(
        new MockServiceUnavailable({ message: "F020 transient bootstrap failure" }),
      ),
    })
  })

  const failed = page.waitForResponse(
    (response) => response.url() === locationURL && response.request().method() === "GET" && response.status() === 503,
  )

  await backend.restart({ modelName: "F020 After" })
  expect(await (await failed).json()).toMatchObject({ message: "F020 transient bootstrap failure" })

  // GET /api/location does not declare 503, so the client reports the status without exposing the response body.
  const toast = page
    .locator('[data-testid^="toast-v2-"]')
    .filter({ hasText: `Failed to reload ${backend.origin}` })
    .filter({ hasText: "UnexpectedStatus: 503" })

  await expect(toast).toBeVisible()
  await expect(toast).not.toContainText("F020 transient bootstrap failure")
  await expect(page.locator('[data-timeline-row="UserMessage"]')).toContainText("F020 original native prompt")
  await expect(view.editor).toHaveText("Keep draft through failed bootstrap")

  const retried = page.waitForResponse(
    (response) => response.url() === locationURL && response.request().method() === "GET" && response.ok(),
  )

  recovering = true
  await toast.getByRole("button", { name: "Try again", exact: true }).click()
  await retried
  await expect(toast).toHaveCount(0)
  await expect(page.locator('[data-action="composer-model"]')).toContainText("F020 After")
  await expect(page.locator('[data-action="composer-submit"]')).toBeEnabled()
  await expect(view.editor).toHaveText("Keep draft through failed bootstrap")
})

const directoryA = "C:/server-a"

const directoryB = "/home/server-b"

const sessionA = session({ id: "ses_server_a", directory: directoryA, title: "Server A session" })

const childA = session({
  id: "ses_server_a_child",
  directory: directoryA,
  title: "Server A child",
  parentID: sessionA.id,
})

const sessionB = session({ id: "ses_server_b", directory: directoryB, title: "Server B session" })

type Reply = { origin: string; sessionID: string; permissionID: string; body: unknown }

test.use({ serviceWorkers: "block" })

function pending(id: string, sessionID: string) {
  return { id, sessionID, action: "shell", resources: ["git status"], metadata: {}, save: [] }
}

async function setup(
  page: Page,
  input: { tabs: TabSeed[]; a?: Partial<MockServerConfig>; b?: Partial<MockServerConfig> },
) {
  const replies: Reply[] = []
  const lists: URL[] = []
  const sessionGets: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())

    if (url.pathname === "/api/permission/request") lists.push(url)
  })

  const config = (origin: string, name: string, directory: string, sessions: ReturnType<typeof session>[]) => {
    const id = name.toLowerCase().replace(" ", "-")

    return {
      directory,
      project: project({ id: `proj_${id}`, directory }),
      provider: {
        all: [{ id, name: `${name} Provider`, models: { [id]: { id, name: `${name} Model` } } }],
        connected: [id],
        default: { providerID: id, modelID: id },
      },
      sessions,
      pageMessages: () => ({ items: [] }),
      sessionStatus: Object.fromEntries(sessions.map((item) => [item.id, { type: "running" }])),
      strictDirectory: true,
      onPermissionReply: (reply: Omit<Reply, "origin">) => replies.push({ origin, ...reply }),
    }
  }

  const servers = await mockServers(page, {
    [SERVER]: {
      ...config(SERVER, "Server A", directoryA, [sessionA, childA]),
      eventRetry: 20,
      onSession: (id) => sessionGets.push(id),
      ...input.a,
    },
    [REMOTE_SERVER]: { ...config(REMOTE_SERVER, "Server B", directoryB, [sessionB]), ...input.b },
  })

  await seed(page, { servers: [REMOTE_SERVER], tabs: input.tabs })

  const listed = (origin: string, directory: string) =>
    expect
      .poll(() =>
        lists.some((url) => url.origin === origin && url.searchParams.get("location[directory]") === directory),
      )
      .toBe(true)

  return {
    replies,
    sessionGets,
    transport: servers[SERVER]!.transport,
    remote: servers[REMOTE_SERVER]!.transport,
    listed,
    enableAutoAccept: () => enableAutoAccept(page),
  }
}

async function enableAutoAccept(page: Page) {
  await page.keyboard.press("Control+,")
  const autoAccept = page.getByTestId("settings-screen").locator('[data-action="settings-auto-accept-permissions"]')
  await autoAccept.locator('[data-slot="switch-control"]').click()
  await expect(autoAccept.getByRole("switch")).toBeChecked()
}

async function chooseProjectAutoAccept(page: Page, project: string, current: string, choice: "On" | "Off") {
  const settings = page.getByTestId("settings-screen")
  await settings.getByRole("tab", { name: "Projects", exact: true }).click()
  await settings.getByRole("button", { name: project, exact: true }).click()
  const autoAccept = settings.locator('[data-action="settings-project-auto-accept-permissions"]')
  await expect(autoAccept).toHaveText(current)
  await autoAccept.click()
  await page.getByRole("option", { name: choice, exact: true }).click()
  await expect(autoAccept).toHaveText(choice)
  await settings.getByRole("button", { name: "Back to projects", exact: true }).click()
}

const reply = (sessionID: string, permissionID: string) => ({
  origin: SERVER,
  sessionID,
  permissionID,
  body: { decision: "once" },
})

test("settings opened from a remote session sweep every server and keep the remote scope", async ({ page }) => {
  // Server A has no tab and is never visited: its pending request proves one toggle sweeps every connected server.
  const view = await setup(page, { tabs: [], a: { permissions: [pending("permission-pending-a", sessionA.id)] } })
  await page.goto(sessionHref(sessionB.id, REMOTE_SERVER))
  await expectSessionTitle(page, sessionB.title)

  await view.enableAutoAccept()
  const settings = page.getByTestId("settings-screen")
  await expect(page).toHaveURL("/settings")
  await expect(page.locator('[data-titlebar-tab][data-active="true"]')).toHaveCount(0)
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await view.listed(REMOTE_SERVER, directoryB)
  await expect.poll(() => view.replies).toEqual([reply(sessionA.id, "permission-pending-a")])

  // Per-server pages start on the server of the tab settings opened from.
  await settings.getByRole("tab", { name: "Models", exact: true }).click()
  await expect(settings.getByRole("button", { name: "Server 127.0.0.1:4097", exact: true })).toBeVisible()
  await expect(settings.getByRole("switch", { name: "Server B Model" })).toBeEnabled()
  await expect(settings.getByRole("switch", { name: "Server A Model" })).toHaveCount(0)
  await settings.getByRole("button", { name: "Back to app" }).click()
  await expect(settings).toBeHidden()
  await expectPath(page, sessionHref(sessionB.id, REMOTE_SERVER))
  await expect(page.locator('[data-titlebar-tab][data-active="true"]')).toContainText(sessionB.title)
  await page.keyboard.press("Control+]")
  await expect(page).toHaveURL("/settings?tab=models")
  await expect(settings.getByRole("tab", { name: "Models", exact: true })).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press("Escape")
  await expectPath(page, sessionHref(sessionB.id, REMOTE_SERVER))
  await expectSessionTitle(page, sessionB.title)
})

test("a remote session whose server signed the app out asks to sign in again, then opens", async ({ page }) => {
  // The saved password is stale; the server's pairing link signs the app in again at the same address.
  await setup(page, {
    tabs: [],
    b: { password: "session-token", pairing: { code: "one-time-code", token: "session-token" } },
  })
  await seed(page, {
    storage: {
      "opencode.global.dat:server": {
        list: [{ type: "http", http: { url: REMOTE_SERVER, password: "old-password" } }],
      },
    },
  })
  await page.goto(sessionHref(sessionB.id, REMOTE_SERVER))

  const signedOut = page.getByText("Signed out of this server", { exact: true })
  await expect(signedOut).toBeVisible()
  await page.getByRole("button", { name: "Sign in again", exact: true }).click()
  const editor = page.getByRole("dialog", { name: "Edit server" })

  // An empty address explains itself instead of closing the dialog.
  await editor.getByRole("button", { name: "Use password", exact: true }).click()
  await editor.getByLabel("Server address", { exact: true }).fill("")
  await editor.getByRole("button", { name: "Save", exact: true }).click()
  await expect(editor.getByRole("alert")).toHaveText("Enter a valid HTTP or HTTPS server address.")
  await editor.getByRole("button", { name: "Use pairing link", exact: true }).click()

  await editor.getByLabel("Pairing link", { exact: true }).fill(`${REMOTE_SERVER}/auth/connect/one-time-code`)
  await editor.getByRole("button", { name: "Save", exact: true }).click()

  await expect(editor).toHaveCount(0)
  await expectSessionTitle(page, sessionB.title)
  await expect(signedOut).toHaveCount(0)
})

// How often the app checks each server's health.
const SERVER_HEALTH_POLL_MS = 10_000

test("F020 offline editing and a single bootstrap retry stay scoped to the disconnected server", async ({ page }) => {
  const outage = { active: false }

  const view = await setup(page, {
    tabs: [sessionA.id, { session: sessionB.id, server: REMOTE_SERVER }],
    a: { eventRetry: 10_000, bootstrapUnavailable: () => outage.active, sessionStatus: {} },
    b: { sessionStatus: {} },
  })

  await page.clock.install()
  await page.goto(sessionHref(sessionA.id))
  await expectSessionTitle(page, sessionA.title)
  const editor = page.locator('[data-component="composer-editor"]')
  const send = page.locator('[data-action="composer-submit"]')
  await editor.fill("A before outage")
  await expect(send).toBeEnabled()
  const posts: string[] = []
  const reads: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/session")) {
      posts.push(request.url())
    }

    if (request.url() === `${SERVER}/api/location`) reads.push(request.url())
  })
  outage.active = true
  await view.transport.disconnect()
  await expect(send).toBeDisabled()
  await editor.fill("A offline")
  await editor.press("Enter")
  await expect(editor).toHaveText("A offline")
  await page.locator(`[data-titlebar-tab-slot]:has(a[href="${sessionHref(sessionB.id, REMOTE_SERVER)}"])`).click()
  await expectSessionTitle(page, sessionB.title)
  await expect(editor).toHaveText("")
  await editor.fill("B online")
  await expect(send).toBeEnabled()
  await page.locator(`[data-titlebar-tab-slot]:has(a[href="${sessionHref(sessionA.id)}"])`).click()
  await expect(editor).toHaveText("A offline")
  await page.clock.fastForward(10_000)
  const toast = page.locator('[data-testid^="toast-v2-"]').filter({ hasText: `Failed to reload ${SERVER}` })
  await expect(toast).toContainText("503")
  // The client retries transient GET failures before offering manual recovery.
  const before = reads.length
  expect(before).toBeGreaterThan(0)
  outage.active = false
  const recovered = page.waitForResponse((r) => r.url() === `${SERVER}/api/location` && r.ok())
  await toast.getByRole("button", { name: "Try again", exact: true }).click()
  await recovered
  await expect(toast).toHaveCount(0)
  await expect(send).toBeEnabled()
  await expect(editor).toHaveText("A offline")
  expect(reads).toHaveLength(before + 1)
  expect(await view.transport.connections()).toHaveLength(2)
  expect(posts).toEqual([])
})

for (const scenario of [
  { name: "restore the same account's draft", before: "owner-a", after: "owner-a", restore: true },
  { name: "isolate a different account's draft", before: "owner-a", after: "owner-b", restore: false },
  { name: "isolate an unverified draft", before: undefined, after: undefined, restore: false },
]) {
  test(`F020 replacement credentials survive a late rejection and ${scenario.name}`, async ({ page }) => {
    const { editor, file } = await replaceCredentials(page, scenario.before, scenario.after)

    if (scenario.restore) {
      await expect(editor).toHaveText("Private unsent draft")
      await expect(file).toBeVisible()

      return
    }

    await expect(editor).toHaveText("")
    await expect(file).toHaveCount(0)
  })
}

async function replaceCredentials(page: Page, before: string | undefined, after: string | undefined) {
  const account = { password: "original", owner: before }
  const writes: { path: string; directory: string; body: string }[] = []

  const view = await setup(page, {
    tabs: [sessionA.id, { session: sessionB.id, server: REMOTE_SERVER }],
    b: {
      password: () => account.password,
      draftOwner: () => account.owner,
      sessionStatus: {},
      onFileWrite: (write) => void writes.push(write),
    },
  })

  await seed(page, {
    storage: {
      "opencode.global.dat:server": {
        list: [{ type: "http", displayName: "Remote", http: { url: REMOTE_SERVER, password: account.password } }],
      },
    },
  })
  await page.clock.install()
  await page.goto(sessionHref(sessionB.id, REMOTE_SERVER))
  await expectSessionTitle(page, sessionB.title)
  const editor = page.locator('[data-component="composer-editor"]')
  const attachments = page.locator('[data-component="composer-attachments"]')
  await editor.fill("Private unsent draft")
  await page.locator('input[type="file"]').setInputFiles({
    name: "private.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("private attachment"),
  })
  const file = attachments.filter({ hasText: "private.txt" })

  await expect.poll(() => writes).toEqual([
    { path: expect.stringMatching(/\/uploads\/[^/]+\/private\.txt$/), directory: directoryB, body: "private attachment" },
  ])
  await expect(page.locator('[data-component="upload-progress"]')).toHaveCount(0)
  await expect(file).toBeVisible()
  await page.getByRole("button", { name: "Home", exact: true }).click()
  const remote = page.locator("[data-home-row]").filter({ hasText: "Remote" })
  await remote.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Edit server" })
  await dialog.getByPlaceholder("password").fill("replacement")

  const old = await holdRoute(
    page,
    (url) => account.password === "original" && url.href === `${REMOTE_SERVER}/api/info`,
    { method: "GET" },
  )

  await page.clock.fastForward(SERVER_HEALTH_POLL_MS)
  const probe = await old.arrived
  account.password = "replacement"
  account.owner = after
  const bootstrap = page.waitForResponse((r) => r.url() === `${REMOTE_SERVER}/api/location` && r.status() === 200)
  await dialog.getByRole("button", { name: "Save", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await page.locator(`[data-titlebar-tab-slot]:has(a[href="${sessionHref(sessionB.id, REMOTE_SERVER)}"])`).click()
  await bootstrap
  await expectSessionTitle(page, sessionB.title)
  const rejected = page.waitForResponse((r) => r.request() === probe)
  old.release()
  expect((await rejected).status()).toBe(401)
  await expect(editor).toBeEditable()
  expect((await view.remote.connections()).filter((c) => !c.endedBy)).toHaveLength(1)

  return { editor, file }
}

// The inbox shows what it has once this long passes, even while a server still has not answered.
const INBOX_SETTLE_TIMEOUT_MS = 10_000

test("one server that never answers the inbox index does not hide the other server's sessions", async ({ page }) => {
  await setup(page, { tabs: [] })
  await seed(page, { settings: { appearance: { tabLayout: "inbox" } } })

  const index = await holdRoute(page, new RegExp(`^${REMOTE_SERVER}/api/session\\?(.*&)?order=desc`), {
    method: "GET",
  })

  await page.clock.install()
  await page.goto("/")
  await index.arrived

  const inbox = page.locator('[data-slot="sidebar-inbox"]')
  const row = inbox.locator('[data-slot="sidebar-inbox-item"]').filter({ hasText: sessionA.title })
  await expect(inbox).toHaveAttribute("aria-busy", "true")
  await expect(row).toHaveCount(0)

  await page.clock.fastForward(INBOX_SETTLE_TIMEOUT_MS)
  await expect(inbox).toHaveAttribute("aria-busy", "false")
  await expect(row).toBeVisible()
})

test("adding a new server sets its own inbox cutoff so its older sessions do not flood the inbox", async ({ page }) => {
  const localOld = session({
    id: "ses_local_old",
    directory: directoryA,
    title: "Local existing session",
    time: { created: T0, updated: T0, idle: T0, viewed: T0 },
  })

  const remoteOldSettled = session({
    id: "ses_remote_old_settled",
    directory: directoryB,
    title: "Old remote settled session",
    time: { created: T0, updated: T0, idle: T0, viewed: T0 },
  })

  const remoteOldArchived = session({
    id: "ses_remote_old_archived",
    directory: directoryB,
    title: "Old remote archived session",
    time: { created: T0, updated: T0, idle: T0, viewed: T0, archived: T0 },
  })

  const remoteWorking = session({
    id: "ses_remote_working",
    directory: directoryB,
    title: "Remote working session",
    time: { created: T0, updated: T0 + 1, busy: T0 },
  })

  const remoteWaiting = session({
    id: "ses_remote_waiting",
    directory: directoryB,
    title: "Remote waiting session",
    time: { created: T0, updated: T0 + 2, busy: T0 },
  })

  await mockServers(page, {
    [SERVER]: {
      directory: directoryA,
      project: project({ id: "proj_local_cutoff", directory: directoryA }),
      provider: NO_PROVIDER,
      sessions: [localOld],
      pageMessages: () => ({ items: [] }),
    },
    [REMOTE_SERVER]: {
      directory: directoryB,
      project: project({ id: "proj_remote_cutoff", directory: directoryB }),
      provider: NO_PROVIDER,
      sessions: [remoteOldSettled, remoteOldArchived, remoteWorking, remoteWaiting],
      pageMessages: () => ({ items: [] }),
      sessionStatus: {
        [remoteWorking.id]: { type: "running" },
        [remoteWaiting.id]: { type: "running" },
      },
      sessionPermissions: {
        [remoteWaiting.id]: [pending("perm_remote_cutoff", remoteWaiting.id)],
      },
    },
  })

  // Start with only the local server connected.
  await seed(page, {
    settings: { appearance: { tabLayout: "inbox" } },
    tabs: [],
    storage: { "opencode.global.dat:sidebar.inbox": { workingExpanded: true } },
  })

  await page.goto("/")

  const inbox = page.locator('[data-slot="sidebar-inbox"]')
  const rows = inbox.locator('[data-slot="sidebar-inbox-item"]')
  await expect(rows).toHaveText([/Local existing session/])

  // Add the remote server through Settings → Server.
  await page.keyboard.press("Control+,")
  const settings = page.getByTestId("settings-screen")
  await settings.getByRole("tab", { name: /^Servers?$/ }).click()
  await settings.getByRole("button", { name: "Add server" }).click()
  const editor = page.getByRole("dialog", { name: "Add server" })
  await editor.getByRole("button", { name: "Use password", exact: true }).click()
  await editor.getByLabel("Server address", { exact: true }).fill(REMOTE_SERVER)
  await editor.getByRole("button", { name: "Add server", exact: true }).click()
  await expect(editor).toHaveCount(0)

  // Close settings and return to Home.
  await settings.getByRole("button", { name: "Back to app", exact: true }).click()
  await expect(settings).toHaveCount(0)

  // Working and Needs attention sessions from the new server appear, while its older settled and archived ones do not.
  const needs = inbox.getByRole("group", { name: "Needs attention", exact: true }).locator('[data-slot="sidebar-inbox-item"]')
  const recent = inbox.getByRole("group", { name: "Recent", exact: true }).locator('[data-slot="sidebar-inbox-item"]')
  const shelf = inbox.locator('[data-slot="sidebar-inbox-working"] [data-slot="sidebar-inbox-item"]')

  await expect(needs).toHaveText([/Remote waiting session/])
  await expect(shelf).toHaveText([/Remote working session/])
  await expect(recent).toHaveText([/Local existing session/])
  await expect(rows.filter({ hasText: "Old remote settled session" })).toHaveCount(0)
  await expect(inbox.getByRole("button", { name: "Archived", exact: true })).toHaveCount(0)

  // Reloading keeps the persisted per-server cutoff.
  await page.reload()
  await expect(needs).toHaveText([/Remote waiting session/])
  await expect(shelf).toHaveText([/Remote working session/])
  await expect(recent).toHaveText([/Local existing session/])
  await expect(rows.filter({ hasText: "Old remote settled session" })).toHaveCount(0)

  // Opening an older session from the new server still shows it while selected.
  await page.goto(sessionHref(remoteOldSettled.id, REMOTE_SERVER))
  await expectSessionTitle(page, remoteOldSettled.title)
  await expect(rows.filter({ hasText: "Old remote settled session" })).toHaveCount(1)
})

test("an open session stays visible while its server stops answering", async ({ page }) => {
  const late = session({ id: "ses_server_a_late", directory: directoryA, title: "Late session" })
  await setup(page, { tabs: [sessionA.id, late.id], a: { sessions: [sessionA] } })
  await holdRoute(page, new RegExp(`/api/session/${late.id}(\\?|$)`), { method: "GET" })
  await page.clock.install()
  await page.goto(sessionHref(sessionA.id))
  await expectSessionTitle(page, sessionA.title)

  await page.route(`${SERVER}/api/info`, (route) => route.fulfill({ status: 503, body: "" }))
  await page.clock.fastForward(SERVER_HEALTH_POLL_MS)
  const unreachable = page.getByText("Can't reach this server", { exact: true })

  // An uncached session on the same server proves the app now considers the server down.
  await page.locator(`[data-titlebar-tab-slot]:has(a[href="${sessionHref(late.id)}"])`).click()
  await expect(unreachable).toBeVisible()

  await page.locator(`[data-titlebar-tab-slot]:has(a[href="${sessionHref(sessionA.id)}"])`).click()
  await expectSessionTitle(page, sessionA.title)
  await expect(unreachable).toHaveCount(0)
})

test("auto-accept responds for an unfocused server session and its child", async ({ page }) => {
  const view = await setup(page, { tabs: [sessionA.id, { session: sessionB.id, server: REMOTE_SERVER }] })
  await page.goto(sessionHref(sessionA.id))
  await expectSessionTitle(page, sessionA.title)
  await view.enableAutoAccept()
  await view.listed(SERVER, directoryA)
  await page.keyboard.press("Escape")

  await page.locator(`[data-titlebar-tab-slot]:has(a[href="${sessionHref(sessionB.id, REMOTE_SERVER)}"])`).click()
  await expectSessionTitle(page, sessionB.title)
  await view.transport.waitForConnection()

  for (const [index, item] of [sessionA, childA].entries()) {
    await view.transport.send({
      id: `evt_permission_background_${index}`,
      created: 1700000001000 + index,
      type: "permission.asked",
      location: { directory: directoryA },
      data: { ...pending(`permission-background-${index}`, item.id) },
    })
  }

  await expect
    .poll(() => view.replies)
    .toEqual([reply(sessionA.id, "permission-background-0"), reply(childA.id, "permission-background-1")])
})

test("auto-accept sweeps again after a reconnect and resyncs active sessions", async ({ page }) => {
  const queued: ReturnType<typeof pending>[] = []
  const failures = { next: 0 }

  const view = await setup(page, {
    tabs: [sessionA.id],
    a: {
      permissions: () => queued,
      permissionListFailures: () => failures.next-- > 0,
    },
  })

  await page.goto(sessionHref(sessionA.id))
  await expectSessionTitle(page, sessionA.title)
  const first = await view.transport.waitForConnection()
  await view.enableAutoAccept()
  await view.listed(SERVER, directoryA)
  await page.keyboard.press("Escape")

  // Asked while the client is disconnected, so only a reconnect sweep finds it. The first listing after the
  // reconnect fails, so only the bounded sweep retry can deliver the reply.
  queued.push(pending("permission-offline-a", sessionA.id))
  failures.next = 1
  const before = view.sessionGets.length
  await view.transport.disconnect()
  await view.transport.waitForConnection({ after: first.id })

  await expect.poll(() => view.replies).toEqual([reply(sessionA.id, "permission-offline-a")])
  expect(view.sessionGets.slice(before)).toContain(sessionA.id)
})

test("auto-accept approves a request discovered by opening a session", async ({ page }) => {
  // Served only by the per-session permission list, never by a location sweep or an event.
  const view = await setup(page, {
    tabs: [sessionA.id],
    a: { sessionPermissions: { [sessionA.id]: [pending("permission-synced-a", sessionA.id)] } },
  })

  await page.goto(sessionHref(sessionA.id))
  await expectSessionTitle(page, sessionA.title)
  await view.enableAutoAccept()
  await expect.poll(() => view.replies).toEqual([reply(sessionA.id, "permission-synced-a")])
})

test("a project's auto-accept choice overrides the default in both directions", async ({ page }) => {
  const api = session({ id: "ses_project_api", directory: "/work/api", title: "API session", projectID: "proj_api" })
  const web = session({ id: "ses_project_web", directory: "/work/web", title: "Web session", projectID: "proj_web" })
  const requests = { [api.id]: [pending("permission-api", api.id)], [web.id]: [pending("permission-web", web.id)] }
  const replies: string[] = []
  await mockServers(page, {
    [SERVER]: {
      directory: "/work/api",
      project: project({ id: "proj_api", directory: "/work/api" }),
      projects: [
        project({ id: "proj_api", directory: "/work/api" }),
        project({ id: "proj_web", directory: "/work/web" }),
      ],
      provider: { all: [], connected: [], default: {} },
      sessions: [api, web],
      pageMessages: () => ({ items: [] }),
      sessionStatus: { [api.id]: { type: "running" }, [web.id]: { type: "running" } },
      permissions: () => Object.values(requests).flat(),
      sessionPermissions: requests,
      onPermissionReply: (reply) => replies.push(reply.permissionID),
    },
  })
  await seed(page, { tabs: [api.id, web.id], usedProjects: { local: ["proj_api", "proj_web"] } })
  const dock = page.locator('[data-component="dock-prompt"][data-kind="permission"]')
  const settings = page.getByTestId("settings-screen")

  await page.goto(sessionHref(web.id))
  await expectSessionTitle(page, web.title)
  await expect(dock.getByText("git status")).toBeVisible()

  // On for api while the default is off; off for web before the default turns on.
  await page.keyboard.press("Control+,")
  await chooseProjectAutoAccept(page, "api", "Use default (Off)", "On")
  await expect.poll(() => replies).toEqual(["permission-api"])
  await chooseProjectAutoAccept(page, "web", "Use default (Off)", "Off")
  await settings.getByRole("tab", { name: "Preferences", exact: true }).click()
  const autoAccept = settings.locator('[data-action="settings-auto-accept-permissions"]')
  await autoAccept.locator('[data-slot="switch-control"]').click()
  await expect(autoAccept.getByRole("switch")).toBeChecked()
  await settings.getByRole("button", { name: "Back to app" }).click()

  await expectSessionTitle(page, web.title)
  await expect(dock.getByText("git status")).toBeVisible()
  expect(replies).toEqual(["permission-api"])

  // Back on the default, web follows it.
  await page.keyboard.press("Control+,")
  await settings.getByRole("tab", { name: "Projects", exact: true }).click()
  await settings.getByRole("button", { name: "web", exact: true }).click()
  await settings.locator('[data-action="settings-project-auto-accept-permissions"]').click()
  await page.getByRole("option", { name: "Use default (On)" }).click()
  await expect.poll(() => replies).toEqual(["permission-api", "permission-web"])
})

test("customized vertical sidebar merges a project across servers and narrows it with the view menu", async ({
  page,
}) => {
  // The same repo on two machines shares its project ID, so both servers' sessions share one group.
  const shared = (directory: string) => project({ id: "proj_shared", directory, name: "shared" })

  const local = session({ id: "ses_local_open", directory: directoryA, title: "Local open", projectID: "proj_shared" })

  const recent = session({
    id: "ses_local_recent",
    directory: directoryA,
    title: "Local recent",
    projectID: "proj_shared",
    created: T0 - 60_000,
  })

  const remote = session({
    id: "ses_remote_open",
    directory: directoryB,
    title: "Remote open",
    projectID: "proj_shared",
  })

  const config = (directory: string, sessions: ReturnType<typeof session>[]) => ({
    directory,
    project: shared(directory),
    provider: { all: [], connected: [], default: {} },
    sessions,
    pageMessages: () => ({ items: [] }),
  })

  await mockServers(page, {
    [SERVER]: config(directoryA, [local, recent]),
    [REMOTE_SERVER]: config(directoryB, [remote]),
  })
  await seed(page, {
    servers: [REMOTE_SERVER],
    tabs: [local.id, { session: remote.id, server: REMOTE_SERVER }],
    settings: { appearance: { tabLayout: "vertical" }, general: { sidebarOrganize: "customize" } },
  })
  await page.goto(sessionHref(local.id))
  await expectSessionTitle(page, local.title)

  const sidebar = page.locator('[data-slot="vertical-tabs"]')

  const groups = sidebar.locator("[data-sidebar-group]")

  const titles = sidebar.locator("[data-titlebar-tab-slot] [data-titlebar-tab-title]")

  await expect(groups).toHaveText([/shared$/])
  await expect(titles).toHaveText([local.title, remote.title])
  // Only the tab from the other machine names its server.
  await expect(sidebar.locator('[data-slot="tab-label"]')).toHaveCount(1)
  await expect(sidebar.getByRole("button", { name: recent.title })).toBeVisible()

  // Collapsing the group that holds the current session keeps only that session below it.
  const header = groups.first().locator("button[aria-expanded]:not([aria-haspopup])")

  await header.click()
  await expect(header).toHaveAttribute("aria-expanded", "false")
  // Only a collapsed group counts its open tabs.
  await expect(groups).toHaveText([/shared\s*2$/])
  await expect(titles).toHaveText([local.title])
  await expect(sidebar.getByRole("button", { name: recent.title })).toHaveCount(0)
  await header.click()
  await expect(titles).toHaveText([local.title, remote.title])

  const menu = page.getByRole("menu")

  await page.getByRole("button", { name: "View options" }).click()

  // Moving between submenu triggers swaps the open submenu instead of stacking them.
  for (const [name, item] of [
    [/^Group by/, "Server → Project"],
    [/^Sort by/, "Attention"],
  ] as const) {
    const box = await menu.getByRole("menuitem", { name }).boundingBox()

    if (!box) throw new Error(`no ${name} trigger`)
    await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 12 })
    await expect(menu.last()).toContainText(item)
  }

  await expect(menu).toHaveCount(2)
  await menu.getByRole("menuitem", { name: /^Group by/ }).click()
  await page.getByRole("menuitemradio", { name: "Server → Project" }).click()
  await page.keyboard.press("Escape")
  await expect(groups).toHaveCount(4)
  await expect(sidebar.locator('[data-slot="tab-label"]')).toHaveCount(0)

  // A server filter hides the other server's rows, but never the active tab.
  await page.getByRole("button", { name: "View options" }).click()
  await page.getByRole("menuitem", { name: /^Server/ }).click()
  await page.getByRole("menuitemcheckbox").last().click()
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await expect(titles).toHaveText([local.title, remote.title])
  await expect(sidebar.getByRole("button", { name: recent.title })).toHaveCount(0)
  await page.getByRole("button", { name: "View options" }).click()
  await menu.getByRole("menuitem", { name: "Reset filters" }).click()
  await expect(sidebar.getByRole("button", { name: recent.title })).toBeVisible()
})

test("deleting a session's tab in the customized sidebar removes it from the list too", async ({ page }) => {
  const first = session({ id: "ses_delete_first", directory: directoryA, title: "Delete me" })

  const second = session({ id: "ses_delete_second", directory: directoryA, title: "Keep me" })

  await mockServers(page, {
    [SERVER]: {
      directory: directoryA,
      project: project({ id: "proj_delete", directory: directoryA }),
      provider: { all: [], connected: [], default: {} },
      sessions: [first, second],
      pageMessages: () => ({ items: [] }),
    },
  })
  await seed(page, {
    tabs: [first.id, second.id],
    settings: { appearance: { tabLayout: "vertical" }, general: { sidebarOrganize: "customize" } },
  })
  await page.goto(sessionHref(first.id))
  await expectSessionTitle(page, first.title)

  const sidebar = page.locator('[data-slot="vertical-tabs"]')

  await sidebar.locator("[data-titlebar-tab-title]", { hasText: first.title }).click({ button: "right" })
  await page.getByRole("menuitem", { name: "Delete…", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Delete session", exact: true }).click()
  await expectSessionTitle(page, second.title)
  // The session the app had loaded must not come back as a recent row, which would open a missing session.
  await expect(sidebar.getByText(first.title)).toHaveCount(0)
})
