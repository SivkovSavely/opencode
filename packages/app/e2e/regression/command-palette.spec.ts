import type { OpenCodeEvent } from "@opencode/client/promise"
import { expect, test } from "@playwright/test"
import {
  captureConsoleWarnings,
  openCommandPalette,
  openPaletteWorkspace,
  openRuntimeWorkspace,
  openSessionSearch,
  observeStalePreview,
  paletteSession,
} from "../utils/command-palette"
import { REMOTE_SERVER, SERVER, sessionHref } from "../utils/app"
import { mockRemoteServer, mockWorkspace } from "../utils/workspace"
import { scheduleBackend } from "../utils/schedule-backend"
import { scheduleMock } from "../utils/schedule-mock"
import { UnauthorizedError } from "../../../protocol/src/errors"

test.use({ serviceWorkers: "block", permissions: ["clipboard-read", "clipboard-write"] })

test("mock schedule manager preserves selection and ignores stale preview during create edit history and delete", async ({
  page,
}) => {
  const mock = scheduleMock()
  await observeStalePreview(page, "stale preview")
  const view = await openRuntimeWorkspace(page, mock.fetch)

  try {
    await page.keyboard.press("Control+Shift+P")
    await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
    await page.getByRole("option", { name: "Session schedules", exact: true }).click()
    const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })

    const record = (name: string) =>
      manager.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) })

    await manager.getByRole("button", { name: "New schedule", exact: true }).click()
    await manager.getByLabel("Name", { exact: true }).fill("record A")
    await manager.getByLabel("IANA time zone", { exact: true }).fill("UTC")
    await manager.getByLabel("Prompt", { exact: true }).fill("A input")
    await manager.getByRole("button", { name: "Preview on server", exact: true }).click()
    await expect(manager.getByRole("list", { name: "Preview on server" }).getByRole("listitem")).toHaveText([
      "2026-03-10T09:00:00.000Z",
    ])
    await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
    await expect(record("record A")).toBeVisible()
    await manager.getByRole("button", { name: "New schedule", exact: true }).click()
    await manager.getByLabel("Name", { exact: true }).fill("record B")
    await manager.getByLabel("Prompt", { exact: true }).fill("B input")
    await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
    await expect(record("record B")).toBeVisible()
    await record("record A").getByRole("button", { name: "Occurrence history", exact: true }).click()
    await expect(manager.getByText("mock audit", { exact: true })).toBeVisible()
    await record("record B").getByRole("button", { name: "Edit", exact: true }).click()
    await manager.getByLabel("Prompt", { exact: true }).fill("B edited")
    mock.holdPreview()
    await manager.getByRole("button", { name: "Preview on server", exact: true }).click()
    await mock.arrived
    await manager.getByLabel("Prompt", { exact: true }).fill("B newer draft")
    const received = page.waitForResponse(/\/api\/experimental\/automation\/recurring\/preview/)
    mock.release()
    expect((await received).status()).toBe(401)
    await page.waitForFunction(() => document.documentElement.dataset.stalePreviewProcessed === "true")
    await expect(manager.getByRole("alert")).toHaveCount(0)
    await expect(manager.getByRole("list", { name: "Preview on server" }).getByRole("listitem")).toHaveCount(0)
    await expect(manager.getByLabel("Prompt", { exact: true })).toHaveValue("B newer draft")
    await record("record A").getByRole("button", { name: "Delete schedule", exact: true }).click()
    await manager.getByRole("alertdialog").getByRole("button", { name: "Confirm deletion", exact: true }).click()
    await expect(record("record A")).toHaveCount(0)
    await expect(manager.getByLabel("Prompt", { exact: true })).toHaveValue("B newer draft")
    await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
    await expect(manager.getByLabel("Prompt", { exact: true })).toHaveCount(0)
    await record("record B").getByRole("button", { name: "Edit", exact: true }).click()
    await expect(manager.getByLabel("Prompt", { exact: true })).toHaveValue("B newer draft")
    expect(mock.calls.filter((call) => call.method === "PATCH").map((call) => call.path)).toEqual([
      "/api/experimental/automation/recurring/sch_mock_2",
    ])
    expect(mock.calls.filter((call) => call.path.endsWith("/history")).map((call) => call.path)).toEqual([
      "/api/experimental/automation/recurring/sch_mock_1/history",
    ])
  } finally {
    mock.release()
    view.release()
  }
})

test("native TUI calendar input rejects incomplete clock text and preserves valid create and edit controls", async () => {
  await using backend = await scheduleBackend()
  const target = await backend.api.session.create({ location: { directory: backend.directory } })
  await backend.tui(target.id, "clock-input")
})

for (const action of ["selection-local", "selection-remote"] as const)
  test(`native TUI ${action} deletion reconciles selection without opening an implicit new editor`, async () => {
    await using backend = await scheduleBackend()
    const target = await backend.api.session.create({ location: { directory: backend.directory } })
    await backend.api.experimental.automation.recurring.create({
      sessionID: target.id,
      name: "record A",
      prompt: "A input",
      when: { type: "interval", amount: 15, unit: "minutes", immediate: false, tz: "UTC" },
    })
    await backend.tui(target.id, "seed")
    await backend.api.experimental.automation.recurring.create({
      sessionID: target.id,
      name: "record B",
      prompt: "B input",
      when: { type: "interval", amount: 15, unit: "minutes", immediate: false, tz: "UTC" },
    })
    await backend.tui(target.id, action)
    expect(await backend.api.experimental.automation.recurring.list({ sessionID: target.id })).toEqual([])
  })

test("a pending schedule error cannot retarget or close the next server's production manager", async ({ page }) => {
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const mutations: { server: string; sessionID: string }[] = []

  const view = await openRuntimeWorkspace(page, async (server, request) => {
    if (request.method === "GET") return Response.json({ data: [] })

    if (new URL(request.url).pathname.endsWith("/preview")) return Response.json({ data: [60000] })
    mutations.push({ server, sessionID: (await request.json()).sessionID })
    arrived.resolve()
    await release.promise

    return Response.json(new UnauthorizedError({ message: "old server authentication failure" }), { status: 401 })
  })

  try {
    await page.keyboard.press("Control+Shift+P")
    await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
    await page.getByRole("option", { name: "Session schedules", exact: true }).click()
    const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })
    await manager.getByRole("button", { name: "New schedule", exact: true }).click()
    await manager.getByLabel("Prompt", { exact: true }).fill("server A input")
    await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
    await arrived.promise
    await page
      .locator(`a[href="${sessionHref(view.b.id, REMOTE_SERVER)}"]`)
      .evaluate((link: HTMLAnchorElement) => link.click())
    await expect(page).toHaveURL(sessionHref(view.b.id, REMOTE_SERVER))
    await expect(manager).toHaveCount(0)
    await page.keyboard.press("Control+Shift+P")
    await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
    await page.getByRole("option", { name: "Session schedules", exact: true }).click()
    await manager.getByRole("button", { name: "New schedule", exact: true }).click()
    await manager.getByLabel("Prompt", { exact: true }).fill("server B draft")

    const oldResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === "/api/experimental/automation/recurring",
    )

    release.resolve()
    await oldResponse
    await expect(manager.getByLabel("Prompt", { exact: true })).toHaveValue("server B draft")
    await expect(manager.getByRole("alert")).toHaveCount(0)
    expect(mutations).toEqual([{ server: SERVER, sessionID: view.a.id }])
    await page.keyboard.press("Escape")
  } finally {
    release.resolve()
    view.release()
  }
})

test("Web DST preview displays the exact native server spring-gap calculation", async ({ page }) => {
  await using backend = await scheduleBackend({ now: Date.parse("2026-03-07T08:00:00Z") })
  const target = await backend.open(page)
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
  await page.getByRole("option", { name: "Session schedules", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })
  await manager.getByRole("button", { name: "New schedule", exact: true }).click()
  await manager.getByRole("combobox", { name: "Timing", exact: true }).selectOption("daily")
  await manager.getByLabel("IANA time zone", { exact: true }).fill("America/New_York")
  await manager.getByLabel("Local time", { exact: true }).fill("02:30")

  const response = page.waitForResponse(
    (value) =>
      new URL(value.url()).pathname === "/api/experimental/automation/recurring/preview" &&
      value.request().postDataJSON().when.type === "calendar",
  )

  await manager.getByRole("button", { name: "Preview on server", exact: true }).click()
  const wire = await (await response).json()

  const native = await backend.api.experimental.automation.recurring.preview({
    sessionID: target.id,
    when: { type: "calendar", rule: { type: "daily" }, hour: 2, minute: 30, tz: "America/New_York" },
    count: 5,
  })

  expect(wire.data).toEqual(native)
  expect(native.map((value) => new Date(value).toISOString())).toEqual([
    "2026-03-09T06:30:00.000Z",
    "2026-03-10T06:30:00.000Z",
    "2026-03-11T06:30:00.000Z",
    "2026-03-12T06:30:00.000Z",
    "2026-03-13T06:30:00.000Z",
  ])
  await expect(manager.getByRole("list", { name: "Preview on server" }).getByRole("listitem")).toHaveText(
    native.map((value) => {
      const iso = new Date(value).toISOString()

      return `${iso.slice(0, 10)} 02:30:00 America/New_York · ${iso}`
    }),
  )
  await page.keyboard.press("Escape")
  await page.unrouteAll({ behavior: "wait" })
})

test("calendar and cron forms use server preview and stale preview errors cannot replace an edited draft", async ({
  page,
}) => {
  await observeStalePreview(page, "late preview auth failure")
  await using backend = await scheduleBackend()
  const target = await backend.open(page)
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
  await page.getByRole("option", { name: "Session schedules", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })

  for (const kind of ["daily", "weekdays", "monthday", "lastday", "cron"]) {
    await manager.getByRole("button", { name: "New schedule", exact: true }).click()
    await manager.getByLabel("Name", { exact: true }).fill(kind)
    await manager.getByLabel("Prompt", { exact: true }).fill(`input ${kind}`)
    await manager.getByRole("combobox", { name: "Timing", exact: true }).selectOption(kind)
    await manager.getByLabel("IANA time zone", { exact: true }).fill("UTC")
    await manager.getByRole("button", { name: "Preview on server", exact: true }).click()
    await expect(manager.getByRole("list", { name: "Preview on server" }).getByRole("listitem")).toHaveCount(5)
    await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
    await expect(manager.getByLabel("Prompt", { exact: true })).toHaveCount(0)
  }

  const rows = await backend.api.experimental.automation.recurring.list({ sessionID: target.id })
  expect(rows).toHaveLength(5)

  for (const kind of ["daily", "weekdays", "monthday", "lastday"])
    expect(rows.find((row) => row.name === kind)?.when).toMatchObject({
      type: "calendar",
      rule: { type: kind },
      tz: "UTC",
    })
  expect(rows.find((row) => row.name === "cron")?.when).toMatchObject({ type: "cron", cron: "0 9 * * *", tz: "UTC" })
  await manager.getByRole("button", { name: "New schedule", exact: true }).click()

  const barrier = backend.holdResponse(
    "preview",
    Response.json(new UnauthorizedError({ message: "late preview auth failure" }), { status: 401 }),
  )

  await manager.getByRole("button", { name: "Preview on server", exact: true }).click()
  await barrier.arrived
  await manager.getByLabel("Prompt", { exact: true }).fill("newer draft")
  const received = page.waitForResponse(/\/api\/experimental\/automation\/recurring\/preview/)
  barrier.release()
  await received
  await page.waitForFunction(() => document.documentElement.dataset.stalePreviewProcessed === "true")
  await expect(manager.getByLabel("Prompt", { exact: true })).toHaveValue("newer draft")
  await expect(manager.getByRole("alert")).toHaveCount(0)
  await expect(manager.getByRole("list", { name: "Preview on server" }).getByRole("listitem")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.unrouteAll({ behavior: "wait" })
})

test("native advanced edits preserve conditions and paged audit remains visible after TUI deletion", async ({
  page,
}) => {
  await using backend = await scheduleBackend()
  const target = await backend.open(page)

  const original = await backend.api.experimental.automation.recurring.create({
    sessionID: target.id,
    prompt: "advanced input",
    when: { every: "15 minutes" },
    if: { run: "false" },
    ends: { times: 7 },
  })

  await backend.tui(target.id, "seed")
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
  await page.getByRole("option", { name: "Session schedules", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })
  await manager.getByRole("button", { name: "Edit", exact: true }).click()
  await manager.getByLabel("Name", { exact: true }).fill("web advanced")
  await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
  await expect(manager.getByLabel("Prompt", { exact: true })).toHaveCount(0)
  expect(await backend.api.experimental.automation.recurring.get({ scheduleID: original.id })).toMatchObject({
    when: original.when,
    if: original.if,
    remainingRuns: 7,
  })

  const staleHistory = backend.holdResponse(
    "history",
    Response.json(new UnauthorizedError({ message: "disposed history response" }), { status: 401 }),
  )

  await manager.getByRole("button", { name: "Occurrence history", exact: true }).click()
  await staleHistory.arrived
  await page.keyboard.press("Escape")
  await expect(manager).toHaveCount(0)
  const historyResponse = page.waitForResponse(/\/api\/experimental\/automation\/recurring\/[^/]+\/history/)
  staleHistory.release()
  await historyResponse
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
  await page.getByRole("option", { name: "Session schedules", exact: true }).click()
  await expect(manager.getByRole("alert")).toHaveCount(0)
  await manager.getByRole("button", { name: "Occurrence history", exact: true }).click()
  await expect(manager.getByText("captured audit 20", { exact: true })).toBeVisible()
  await manager.getByRole("button", { name: "Older occurrences", exact: true }).click()
  await expect(manager.getByText("captured audit 0", { exact: true })).toBeVisible()
  await backend.tui(target.id, "advanced")
  await expect(manager.getByText("No schedules for this Session.", { exact: true })).toBeVisible()
  await expect(manager.getByText("captured audit 0", { exact: true })).toBeVisible()
  expect(await backend.api.experimental.automation.recurring.list({ sessionID: target.id })).toEqual([])
  await page.keyboard.press("Escape")
  await page.unrouteAll({ behavior: "wait" })
})

for (const surface of ["Web", "TUI"] as const)
  test(`post-save reload cannot retarget the ${surface} editor from B back to A`, async ({ page }) => {
    await using backend = await scheduleBackend()
    const target = await backend.open(page)

    const a = await backend.api.experimental.automation.recurring.create({
      sessionID: target.id,
      name: "record A",
      when: { every: "15 minutes" },
      prompt: "A input",
    })

    const b = await backend.api.experimental.automation.recurring.create({
      sessionID: target.id,
      name: "record B",
      when: { every: "15 minutes" },
      prompt: "B input",
    })

    if (surface === "TUI") {
      await backend.tui(target.id, "editor-switch")
    }

    if (surface === "Web") {
      await page.keyboard.press("Control+Shift+P")
      await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
      await page.getByRole("option", { name: "Session schedules", exact: true }).click()
      const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })

      const record = (name: string) =>
        manager.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) })

      await record("record A").getByRole("button", { name: "Edit", exact: true }).click()
      const barrier = backend.holdReload()
      await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
      await barrier.arrived
      await record("record B").getByRole("button", { name: "Edit", exact: true }).click()
      await manager.getByLabel("Prompt", { exact: true }).fill("B next update")
      barrier.release()
      await expect(manager.getByRole("button", { name: "New schedule", exact: true })).toBeEnabled()
      await expect(manager.getByLabel("Prompt", { exact: true })).toHaveValue("B next update")
      await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
      await expect(manager.getByLabel("Prompt", { exact: true })).toHaveCount(0)
      await page.keyboard.press("Escape")
    }

    expect((await backend.api.experimental.automation.recurring.get({ scheduleID: a.id })).action.prompt).toBe("A input")
    expect((await backend.api.experimental.automation.recurring.get({ scheduleID: b.id })).action.prompt).toContain("B next update")
    await page.unrouteAll({ behavior: "wait" })
  })

test("weekday blanks remain visible without mutation in both production managers", async ({ page }) => {
  await using backend = await scheduleBackend()
  const target = await backend.open(page)
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
  await page.getByRole("option", { name: "Session schedules", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })
  await manager.getByRole("button", { name: "New schedule", exact: true }).click()
  await manager.getByLabel("Prompt", { exact: true }).fill("weekday draft")
  await manager.getByRole("combobox", { name: "Timing", exact: true }).selectOption("weekdays")
  await manager.getByLabel("Weekdays (0 Sunday through 6 Saturday, comma separated)", { exact: true }).fill("1,,3")
  await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
  await expect(manager.getByRole("alert")).toContainText("Weekdays must not contain empty entries")
  await expect(manager.getByLabel("Prompt", { exact: true })).toHaveValue("weekday draft")
  expect(await backend.api.experimental.automation.recurring.list({ sessionID: target.id })).toEqual([])
  await backend.tui(target.id, "weekday-invalid")
  await page.keyboard.press("Escape")
  await page.unrouteAll({ behavior: "wait" })
})

test("another-client deletion renders a resource error without disabling schedule capability", async ({ page }) => {
  await using backend = await scheduleBackend()
  const target = await backend.open(page)

  const stale = await backend.api.experimental.automation.recurring.create({
    sessionID: target.id,
    when: { every: "15 minutes" },
    prompt: "web input",
  })

  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
  await page.getByRole("option", { name: "Session schedules", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })
  await manager.getByRole("button", { name: "Edit", exact: true }).click()
  await backend.api.experimental.automation.recurring.delete({ scheduleID: stale.id })
  await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
  await expect(manager.getByRole("alert")).toContainText("Schedule not found")
  await expect(manager.getByRole("alert")).not.toContainText("Schedules are unavailable")
  await expect(manager.getByRole("button", { name: "New schedule", exact: true })).toBeEnabled()
  await backend.api.experimental.automation.recurring.create({
    sessionID: target.id,
    when: { every: "15 minutes" },
    prompt: "web input",
  })
  await backend.tui(target.id, "resource-error")
  expect(await backend.api.experimental.automation.recurring.list({ sessionID: target.id })).toEqual([])
  await page.keyboard.press("Escape")
  await page.unrouteAll({ behavior: "wait" })
})

test("native deletion invalidation preserves the resource alert during and after automatic reload", async ({
  page,
}) => {
  await using backend = await scheduleBackend()
  const target = await backend.open(page)
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
  await page.getByRole("option", { name: "Session schedules", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })
  await expect(manager.getByRole("button", { name: "New schedule", exact: true })).toBeEnabled()
  await expect(manager.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0)
  const creation = backend.holdScheduleChanged(target.id)

  const row = await backend.api.experimental.automation.recurring.create({
    sessionID: target.id,
    when: { every: "15 minutes" },
    prompt: "retained input",
  })

  await creation.arrived
  creation.release()
  await creation.forwarded
  await manager.getByRole("button", { name: "Edit", exact: true }).click()
  await expect(manager.getByRole("button", { name: "Save schedule", exact: true })).toBeEnabled()
  const invalidation = backend.holdScheduleChanged(target.id)
  const reload = backend.holdReload()
  const patches: string[] = []
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname.endsWith(`/${row.id}`))
      patches.push(request.url())
  })

  try {
    await backend.api.experimental.automation.recurring.delete({ scheduleID: row.id })
    await invalidation.arrived

    const failed = page.waitForResponse(
      (response) => response.request().method() === "PATCH" && new URL(response.url()).pathname.endsWith(`/${row.id}`),
    )

    await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
    expect((await failed).status()).toBe(404)
    await expect(manager.getByRole("alert")).toContainText(`Schedule not found: ${row.id}`)
    invalidation.release()
    await invalidation.forwarded
    await reload.arrived
    await expect(manager.getByRole("button", { name: "New schedule", exact: true })).toBeDisabled()
    await expect(manager.getByRole("alert")).toContainText(`Schedule not found: ${row.id}`)
    reload.release()
    await expect(manager.getByRole("button", { name: "New schedule", exact: true })).toBeEnabled()
    await expect(manager.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0)
    await expect(manager.getByRole("alert")).toContainText(`Schedule not found: ${row.id}`)
    await expect(manager.getByRole("alert")).not.toContainText("Schedules are unavailable")
    await expect(manager.getByLabel("Prompt", { exact: true })).toHaveValue("retained input")
    expect(patches).toHaveLength(1)
    expect(await backend.api.experimental.automation.recurring.list({ sessionID: target.id })).toEqual([])
  } finally {
    invalidation.release()
    reload.release()
    await page.keyboard.press("Escape")
    await page.unrouteAll({ behavior: "wait" })
  }
})

test("schedule acknowledgment preserves input edited while the native create response is held", async ({ page }) => {
  await using backend = await scheduleBackend()
  const target = await backend.open(page)
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
  await page.getByRole("option", { name: "Session schedules", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })
  await manager.getByRole("button", { name: "New schedule", exact: true }).click()
  await manager.getByLabel("Prompt", { exact: true }).fill("first input")
  const barrier = backend.holdMutation()
  await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
  await barrier.arrived
  await manager.getByLabel("Prompt", { exact: true }).fill("edited while saving")
  barrier.release()
  await expect(manager.getByRole("button", { name: "Save schedule", exact: true })).toBeEnabled()
  await expect(manager.getByLabel("Prompt", { exact: true })).toHaveValue("edited while saving")
  const first = await backend.api.experimental.automation.recurring.list({ sessionID: target.id })
  expect(first).toHaveLength(1)
  expect(first[0].action.prompt).toBe("first input")
  await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
  await expect(manager.getByLabel("Prompt", { exact: true })).toHaveCount(0)
  const final = await backend.api.experimental.automation.recurring.list({ sessionID: target.id })
  expect(final).toHaveLength(1)
  expect(final[0]).toMatchObject({ id: first[0].id, action: { prompt: "edited while saving" } })
  await page.keyboard.press("Escape")
  await page.unrouteAll({ behavior: "wait" })
})

test("Web and full-screen TUI manage the same native schedule in both directions", async ({ page }) => {
  await using backend = await scheduleBackend()
  const target = await backend.open(page)
  await page.keyboard.press("Control+Shift+P")
  await page.getByRole("dialog").getByRole("combobox").fill("Session schedules")
  await page.getByRole("option", { name: "Session schedules", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })
  await manager.getByRole("button", { name: "New schedule", exact: true }).click()
  await manager.getByLabel("Prompt", { exact: true }).fill("web input")
  await manager.getByLabel("IANA time zone", { exact: true }).fill("UTC")
  await manager.getByLabel("Actual delivered-message limit (empty means unlimited)", { exact: true }).fill("2")
  await manager.getByRole("button", { name: "Preview on server", exact: true }).click()
  await expect(manager.getByRole("list", { name: "Preview on server" }).getByRole("listitem")).toHaveCount(5)
  await manager.getByRole("button", { name: "Save schedule", exact: true }).click()

  const record = manager
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: "web input", exact: true }) })

  await expect(record).toBeVisible()
  const original = await backend.api.experimental.automation.recurring.list({ sessionID: target.id })
  expect(original).toHaveLength(1)
  expect(original[0]).toMatchObject({
    limit: 2,
    sessionState: "always",
    when: { type: "interval", amount: 15, unit: "minutes", immediate: false, tz: "UTC" },
  })
  await backend.tui(target.id, "watch", async () => {
    await record.getByRole("button", { name: "Pause", exact: true }).click()
    await expect(record).toContainText("Paused")
  })
  await record.getByRole("button", { name: "Resume", exact: true }).click()
  await expect(record).toContainText("Active")
  await backend.tui(target.id, "pause")
  await expect(record).toContainText("Paused")
  expect(await backend.api.experimental.automation.recurring.get({ scheduleID: original[0].id })).toMatchObject({
    id: original[0].id,
    sessionState: "busy",
    status: "paused",
    limit: 2,
  })
  await record.getByRole("button", { name: "Delete schedule", exact: true }).click()
  await manager.getByRole("alertdialog").getByRole("button", { name: "Confirm deletion", exact: true }).click()
  await expect(record).toHaveCount(0)
  await backend.tui(target.id, "create")
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator("html").evaluate((element) => element.setAttribute("dir", "rtl"))

  const reverse = manager
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: "tui input second line", exact: true }) })

  await expect(reverse).toBeVisible()
  await reverse.getByRole("button", { name: "Edit", exact: true }).click()
  await manager.getByLabel("Session state at admission").selectOption("idle")
  await manager.getByLabel("Defer the original slot until idle").check()
  await manager.getByRole("button", { name: "Save schedule", exact: true }).click()
  await expect(manager.getByLabel("Prompt", { exact: true })).toHaveCount(0)
  const remaining = await backend.api.experimental.automation.recurring.list({ sessionID: target.id })
  expect(remaining).toHaveLength(1)
  expect(remaining[0]).toMatchObject({
    action: { prompt: "tui input\nsecond line" },
    sessionState: "idle",
    deferUntilIdle: true,
  })
  await page.keyboard.press("Escape")
  await expect(manager).toHaveCount(0)
  await page.unrouteAll({ behavior: "wait" })
})

test("Session schedules opens the production manager and reports unavailable capability without a mutation", async ({
  page,
}) => {
  const { dialog, input } = await openCommandPalette(page)
  await input.fill("Session schedules")
  await dialog.getByRole("option", { name: "Session schedules", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Session schedules", exact: true })
  await expect(manager).toBeVisible()
  await expect(manager.getByRole("alert")).toContainText("Schedules are unavailable")
  await expect(manager.getByRole("button", { name: "Save schedule", exact: true })).toBeDisabled()
})

test("runtime palette command captures server A before status awaits even when its tab changes to B", async ({
  page,
}) => {
  const view = await openRuntimeWorkspace(page)

  try {
    await page.keyboard.press("ControlOrMeta+Shift+P")
    const palette = page.getByRole("dialog")
    const input = palette.getByRole("combobox")
    await expect(input).toBeFocused()
    await input.fill("restart server")
    const option = palette.getByRole("option", { name: "Restart server when safe", exact: true })
    await expect(option).toHaveAttribute("aria-selected", "true")
    await input.press("Enter")
    const confirmation = page.getByRole("dialog", { name: "Restart server when safe", exact: true })
    const confirm = confirmation.getByRole("button", { name: "Restart server when safe", exact: true })
    await expect(confirmation.getByRole("status")).toContainText("Checking")
    await expect(confirm).toBeDisabled()
    expect(await view.arrived).toBe(SERVER)
    // The modal traps input; simulate the tab changing independently of user input in the dialog.
    await page
      .locator(`a[href="${sessionHref(view.b.id, REMOTE_SERVER)}"]`)
      .evaluate((link: HTMLAnchorElement) => link.click())
    await expect(page).toHaveURL(sessionHref(view.b.id, REMOTE_SERVER))
    view.release()
    await expect(confirm).toBeEnabled()
    await expect(confirmation.getByText(SERVER, { exact: true })).toBeVisible()
    await expect(confirmation).not.toContainText(REMOTE_SERVER)
    expect(view.mutations).toEqual([])
    await confirm.click()
    await expect(confirmation.getByRole("status")).toContainText("Effective action: restart")
    expect(view.mutations).toEqual([{ server: SERVER, action: "restart" }])
  } finally {
    view.release()
  }
})

test("runtime shutdown slash command opens confirmation and cancellation sends no mutation", async ({ page }) => {
  const view = await openRuntimeWorkspace(page)
  view.release()
  const editor = page.locator('[data-component="composer-editor"]')
  await editor.fill("/shutdown-server")
  await expect(page.getByRole("option", { name: "/shutdown-server", exact: true })).toBeVisible()
  await editor.press("Enter")
  const confirmation = page.getByRole("dialog", { name: "Shut down server when safe", exact: true })
  await expect(confirmation.getByRole("button", { name: "Shut down server when safe", exact: true })).toBeEnabled()
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(confirmation).toHaveCount(0)
  await expect(editor).toBeFocused()
  expect(view.mutations).toEqual([])
})

test("copies the session ID while file and session searches are still pending", async ({ page }) => {
  const warnings = captureConsoleWarnings(page)
  const { dialog, input } = await openCommandPalette(page)
  const release = Promise.withResolvers<void>()
  await page.route(/\/api\/(session\?|fs\/find\?)/, async (route) => {
    await release.promise
    await route.fallback()
  })
  await input.pressSequentially("copy session")
  const copy = dialog.getByRole("option", { name: "Copy Session ID", exact: true })
  await expect(copy).toHaveAttribute("aria-selected", "true")
  await input.press("Enter")
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(paletteSession.id)
  await expect(page.locator('[data-testid^="toast-v2-"] [data-slot="icon-svg"]')).toBeVisible()
  expect(warnings).toEqual([])
  release.resolve()
})

test("home commands do not wait for session search", async ({ page }) => {
  const { dialog, input } = await openCommandPalette(page, true)
  const release = Promise.withResolvers<void>()
  await page.route("**/api/session?*", async (route) => {
    await release.promise
    await route.fallback()
  })
  await input.fill("open settings")
  await expect(dialog.getByRole("option")).toHaveText([/^Open settings/, /^Open settings in new window/])
  await expect(dialog.getByRole("option").first()).toHaveAttribute("aria-selected", "true")
  await input.press("Enter")
  await expect(page).toHaveURL("/settings")
  await expect(page.getByTestId("settings-screen").getByRole("tab", { name: "Preferences", exact: true })).toBeVisible()
  release.resolve()
})

test("finds a setting and opens Settings with its row in view and highlighted", async ({ page }) => {
  await openPaletteWorkspace(page)
  await page.keyboard.press("Control+K")
  const dialog = page.getByRole("dialog")
  const input = dialog.getByRole("combobox")
  await expect(input).toBeFocused()
  await input.fill("theme")
  await expect(dialog.getByRole("option", { name: /^Theme/ })).toHaveAttribute("aria-selected", "true")

  // Settings list after commands, and the keyboard walks rows in their visual order.
  const searched = Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/session"),
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/fs/find"),
  ])

  await input.fill("model")
  await searched
  const titles = dialog.locator('[data-slot="search-list-header"]')
  await expect(titles.first()).toHaveText("Commands")
  await expect(titles.last()).toHaveText("Settings")
  const options = dialog.getByRole("option")

  for (const index of Array.from({ length: await options.count() }, (_, index) => index)) {
    await expect(options.nth(index)).toHaveAttribute("aria-selected", "true")
    await input.press("ArrowDown")
  }

  await input.fill("theme")
  await expect(dialog.getByRole("option", { name: /^Theme/ })).toHaveAttribute("aria-selected", "true")
  await input.press("Enter")
  await expect(page).toHaveURL("/settings?tab=appearance")
  const row = page.getByTestId("settings-screen").locator('[data-search-target="row"]')
  await expect(row).toContainText("Theme")
  await expect(row).toBeInViewport()
})

test("opens from the Settings page and finds another setting", async ({ page }) => {
  await openPaletteWorkspace(page, true)
  await page.keyboard.press("ControlOrMeta+,")
  await expect(page).toHaveURL("/settings")
  const screen = page.getByTestId("settings-screen")
  await expect(screen.getByRole("tab", { name: "Preferences", exact: true })).toBeVisible()

  await page.keyboard.press("ControlOrMeta+K")
  const dialog = page.getByRole("dialog")
  const input = dialog.getByRole("combobox")
  await expect(input).toBeFocused()
  await input.fill("theme")
  await expect(dialog.getByRole("option", { name: /^Theme/ })).toHaveAttribute("aria-selected", "true")
  await input.press("Enter")
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL("/settings?tab=appearance")
  const row = screen.locator('[data-search-target="row"]')
  await expect(row).toContainText("Theme")
  await expect(row).toBeInViewport()
})

test("lists recent sessions before a query is entered", async ({ page }) => {
  const { dialog } = await openCommandPalette(page, true)
  const session = dialog.getByRole("option", { name: /Palette fixture session/ })
  await expect(dialog.getByText("Recent sessions", { exact: true })).toBeVisible()
  await expect(session).toHaveAttribute("aria-selected", "false")
  await session.click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole("heading", { name: paletteSession.title, exact: true })).toBeVisible()
})

test("Search sessions lists recent sessions and opens the typed match", async ({ page }) => {
  await openPaletteWorkspace(page, true)
  const dialog = await openSessionSearch(page)
  const input = dialog.getByRole("combobox")
  await expect(input).toBeFocused()
  await expect(input).toHaveAttribute("placeholder", "Search sessions")
  await expect(dialog.getByText("Recent sessions", { exact: true })).toBeHidden()
  await expect(dialog.getByRole("option", { name: /Palette fixture session/ })).toHaveAttribute("aria-selected", "true")
  // Session search lists sessions only, never commands.
  await input.fill("settings")
  await expect(dialog.getByText("No results found", { exact: true })).toBeVisible()
  await input.fill("Palette fixture")
  await expect(dialog.getByRole("option")).toHaveCount(1)
  await input.press("Enter")
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole("heading", { name: paletteSession.title, exact: true })).toBeVisible()
})

test("Search sessions finds archived sessions dimmed but keeps them out of recent sessions", async ({ page }) => {
  const archived = {
    ...paletteSession,
    id: "ses_command_palette_archived",
    title: "Palette archived session",
    time: { ...paletteSession.time, updated: paletteSession.time.updated + 1, archived: 1700000000500 },
  }

  await openPaletteWorkspace(page, true, [paletteSession, archived])
  const dialog = await openSessionSearch(page)
  const input = dialog.getByRole("combobox")
  const row = dialog.getByRole("option", { name: /Palette archived session/ })
  await expect(dialog.getByRole("option", { name: /Palette fixture session/ })).toBeVisible()
  await expect(row).toHaveCount(0)
  await input.fill("Palette")
  await expect(dialog.getByRole("option")).toHaveCount(2)
  await expect(row.locator(".command-palette-title")).toHaveClass(/opacity-70/)
  await expect(
    dialog.getByRole("option", { name: /Palette fixture session/ }).locator(".command-palette-title"),
  ).not.toHaveClass(/opacity-70/)
  await row.click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole("heading", { name: archived.title, exact: true })).toBeVisible()
})

test("Search sessions asks for one bounded active and one bounded archived result set after a pause in typing", async ({
  page,
}) => {
  await openPaletteWorkspace(page, true)
  const dialog = await openSessionSearch(page)
  const searches: URL[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())

    if (request.method() !== "GET" || url.pathname !== "/api/session") return

    if (!url.searchParams.get("search")) return

    searches.push(url)
  })
  const input = dialog.getByRole("combobox")
  await expect(dialog.getByRole("option", { name: /Palette fixture session/ })).toHaveAttribute("aria-selected", "true")

  const searched = page.waitForRequest((request) => {
    const url = new URL(request.url())

    return (
      request.method() === "GET" &&
      url.pathname === "/api/session" &&
      url.searchParams.get("search") === "Palette fixture"
    )
  })

  // A burst of input in one task is one pause: every keystroke must supersede the last, and only the pause searches.
  await input.evaluate((element) => {
    // SAFETY: the dialog's combobox is SearchList's own text input, which is an HTMLInputElement.
    const field = element as HTMLInputElement
    const value = "Palette fixture"

    for (let index = 1; index <= value.length; index++) {
      field.value = value.slice(0, index)
      field.dispatchEvent(new InputEvent("input", { bubbles: true }))
    }
  })

  await searched
  await expect(dialog.getByRole("option", { name: /Palette fixture session/ })).toBeVisible()
  await expect.poll(() => searches.length).toBe(2)
  expect(searches.map((url) => url.searchParams.get("archived")).toSorted()).toEqual(["false", "true"])

  for (const url of searches) {
    expect(url.searchParams.get("search")).toBe("Palette fixture")
    expect(url.searchParams.get("limit")).toBe("50")
    expect(url.searchParams.get("parentID")).toBe("null")
    expect(url.searchParams.get("cursor")).toBeNull()
  }
})

test("Search sessions shows one server's matches while another server's search fails", async ({ page }) => {
  await mockRemoteServer(page, { name: "Remote" })
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // Only typed searches fail, so the remote server still lists its recent sessions.
  await page.route(new RegExp(`^${escape(REMOTE_SERVER)}/api/session\\?.*search=[^&]`), (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          status: 500,
          json: { message: "Search failed" },
          headers: { "access-control-allow-origin": "*" },
        })
      : route.fallback(),
  )
  await openPaletteWorkspace(page, true)
  // The server matches more than titles, so only its answer can list this session. Registered after the local mock so
  // this route answers first.
  await page.route(new RegExp(`^${escape(SERVER)}/api/session\\?.*search=[^&]`), (route) =>
    route.fulfill({
      json: {
        data: [
          {
            ...paletteSession,
            id: "ses_palette_found",
            location: { directory: paletteSession.directory },
            title: "Matched on the server",
          },
        ],
      },
    }),
  )
  const dialog = await openSessionSearch(page)
  await dialog.getByRole("combobox").fill("needle")
  await expect(dialog.getByRole("option")).toHaveText([/Matched on the server/])
  await expect(dialog.getByText("Request failed", { exact: true })).toHaveCount(0)
})

test("a working session keeps its project avatar in Search sessions and shows its activity ring in place of its age", async ({
  page,
}) => {
  const working = { id: "ses_palette_working", title: "Working session" }
  const idle = { id: "ses_palette_idle", title: "Idle session" }
  await mockWorkspace(page, {
    name: "PaletteActivity",
    sessions: [working, idle],
    sessionStatus: { [working.id]: { type: "running" } },
  })
  await page.goto("/")
  const dialog = await openSessionSearch(page)
  const workingRow = dialog.getByRole("option", { name: /Working session/ })
  const idleRow = dialog.getByRole("option", { name: /Idle session/ })
  await expect(workingRow.locator('[data-component="activity-ring"]')).toBeVisible()
  await expect(workingRow.locator('[data-component="project-avatar-v2"]')).toBeVisible()
  await expect(workingRow.locator(".command-palette-meta")).toHaveText("Working")
  await expect(idleRow.locator('[data-component="activity-ring"]')).toHaveCount(0)
  await expect(idleRow.locator('[data-component="project-avatar-v2"]')).toBeVisible()
  await expect(idleRow.locator(".command-palette-meta")).not.toHaveText("Working")
})

test("Search commands lists only commands and runs the chosen one", async ({ page }) => {
  const { dialog, input } = await openCommandPalette(page, true)
  await input.fill("search commands")
  await dialog.getByRole("option", { name: /^Search commands/ }).click()
  const search = page.getByRole("dialog").getByRole("combobox")
  await expect(search).toHaveAttribute("placeholder", "Search commands")
  await expect(search).toBeFocused()
  await expect(page.getByRole("dialog").getByRole("option", { name: /^Open settings/ }).first()).toBeVisible()
  await search.fill("Palette fixture")
  await expect(page.getByRole("dialog").getByText("No results found", { exact: true })).toBeVisible()
  await search.fill("open settings")
  await expect(page.getByRole("dialog").getByRole("option")).toHaveText([
    /^Open settings/,
    /^Open settings in new window/,
  ])
  await search.press("Enter")
  await expect(page).toHaveURL("/settings")
})

test("Search projects opens the full location picker from a session, draft, and Home", async ({ page }) => {
  const editor = page.locator('[data-component="composer-editor"]')
  const picker = page.getByRole("combobox", { name: "Search projects", exact: true })
  await openPaletteWorkspace(page)
  const shortcut = (await page.evaluate(() => navigator.platform.includes("Mac"))) ? "Meta+Shift+O" : "Control+Shift+O"
  await page.keyboard.press(shortcut)
  await expect(page).toHaveURL(/\/new-session\?draftId=.+$/)
  await expect(picker).toBeFocused()
  const projects = page.getByRole("dialog").getByRole("option")
  await expect(projects.filter({ hasText: "Add project" })).toBeVisible()
  await picker.fill("command-palette")
  await expect(projects).toHaveCount(2)
  await expect(projects.getByRole("button", { name: "Worktrees", exact: true })).toBeVisible()
  await picker.press("ArrowRight")
  await expect(page.getByRole("option", { name: /^New worktree/ })).toBeVisible()
  await page.getByRole("combobox").press("Escape")
  await picker.press("Escape")
  await expect(picker).toHaveCount(0)
  await expect(editor).toBeFocused()

  await page.keyboard.press(shortcut)
  await expect(picker).toBeFocused()
  await expect(projects.filter({ hasText: "Add project" })).toBeVisible()
  await picker.press("Escape")

  await page.goto("/")
  await expect(
    page.getByRole("region", { name: "Recent sessions" }).getByRole("button", { name: /Palette fixture session/ }),
  ).toBeEnabled()
  await page.keyboard.press(shortcut)
  await expect(page).toHaveURL(/\/new-session\?draftId=.+$/)
  await expect(picker).toBeFocused()
  await expect(projects.filter({ hasText: "Add project" })).toBeVisible()
})

declare global {
  interface Window {
    __paletteOrders?: string[][]
  }
}

test("Search sessions keeps recent order stable across agent steps", async ({ page }) => {
  const busy = { ...paletteSession, time: { ...paletteSession.time } }

  const fresh = {
    ...paletteSession,
    id: "ses_command_palette_fresh",
    title: "Fresh fixture session",
    time: { created: 1700000001000, updated: 1700000001000 },
  }

  const mock = await openPaletteWorkspace(page, true, [busy, fresh])
  // A step bumps the busy session's time on the server, but only a finished run reorders recent sessions.
  busy.time.updated = 1700000002000
  // SAFETY: a step in a session whose transcript is not open; only its session ID and time matter here.
  await mock.push([
    {
      id: "evt_busy_step",
      created: busy.time.updated,
      type: "session.step.started",
      durable: { aggregateID: busy.id, seq: 1, version: 1 },
      location: { directory: busy.directory },
      data: {
        sessionID: busy.id,
        assistantMessageID: "msg_busy_step",
        agent: "build",
        model: { providerID: "test", id: "test" },
        started: busy.time.updated,
      },
    } as OpenCodeEvent,
  ])
  const home = page.getByRole("region", { name: "Recent sessions" }).getByRole("button", { name: /fixture session/ })
  await expect(home).toHaveText([/Fresh fixture session/, /Palette fixture session/])

  await page.evaluate(() => {
    const seen: string[][] = []
    window.__paletteOrders = seen

    new MutationObserver(() => {
      const order = [
        ...document.querySelectorAll('[role="dialog"].command-palette-bare [role="option"] .command-palette-title'),
      ].map((title) => title.textContent ?? "")

      if (order.length > 0 && order.join() !== seen.at(-1)?.join()) seen.push(order)
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  })

  const openAndClose = async () => {
    const listed = page.waitForResponse((response) => {
      const url = new URL(response.url())

      return (
        url.pathname === "/api/session" &&
        url.searchParams.get("limit") === "50" &&
        url.searchParams.get("archived") === "true" &&
        !url.searchParams.get("search")
      )
    })

    const dialog = await openSessionSearch(page)
    await listed
    await expect(dialog.getByRole("option")).toHaveText([/Fresh fixture session/, /Palette fixture session/])
    await dialog.getByRole("combobox").press("Escape")
    await expect(dialog).toHaveCount(0)
  }

  await openAndClose()
  await openAndClose()

  expect(await page.evaluate(() => window.__paletteOrders)).toEqual([[fresh.title, paletteSession.title]])
})

const olderSession = {
  ...paletteSession,
  id: "ses_command_palette_older",
  title: "Older fixture session",
  time: { created: 1699999999000, updated: 1699999999000 },
}

test("Search sessions drops a recent session deleted while it is open", async ({ page }) => {
  const mock = await openPaletteWorkspace(page, true, [paletteSession, olderSession])
  const dialog = await openSessionSearch(page)
  const options = dialog.getByRole("option")
  await expect(options).toHaveText([/Palette fixture session/, /Older fixture session/])
  await mock.push([
    {
      id: "evt_older_deleted",
      created: 1700000003000,
      type: "session.deleted",
      durable: { aggregateID: olderSession.id, seq: 1, version: 2 },
      location: { directory: olderSession.directory },
      data: { sessionID: olderSession.id },
    },
  ])
  await expect(options).toHaveText([/Palette fixture session/])
})

test("reopens from its shortcut as soon as it closes", async ({ page }) => {
  const { dialog, input } = await openCommandPalette(page)
  await input.press("Escape")
  await expect(dialog).toHaveCount(0)
  // A closed dialog stops blocking shortcuts when it leaves the screen, not when it is disposed afterwards.
  await page.keyboard.press("ControlOrMeta+Shift+P")
  await expect(dialog.getByRole("combobox")).toBeFocused()
})

test("appends search results without resetting the selected command", async ({ page }) => {
  const { dialog, input } = await openCommandPalette(page)
  const files = Promise.withResolvers<void>()
  const sessions = Promise.withResolvers<void>()
  await page.route("**/api/fs/find?*", async (route) => {
    await files.promise
    await route.fulfill({ json: { data: [{ path: "copy.txt", type: "file" }] } })
  })
  await page.route("**/api/session?*", async (route) => {
    await sessions.promise
    // Like the server, only a matching title answers, so the session leaves the results for "copy session".
    const search = new URL(route.request().url()).searchParams.get("search") ?? ""
    await route.fulfill({
      json: {
        data: "copy fixture".includes(search.toLowerCase())
          ? [{ ...paletteSession, location: { directory: paletteSession.directory }, title: "Copy fixture" }]
          : [],
      },
    })
  })
  await input.fill("copy")
  const project = dialog.getByRole("option", { name: "Copy Project ID", exact: true })
  await expect(project).toBeVisible()
  // Select a non-first command with the keyboard before remote results arrive.
  await input.press("ArrowDown")
  await expect(project).toHaveAttribute("aria-selected", "true")
  files.resolve()
  await expect(dialog.getByRole("option", { name: "/ copy.txt", exact: true })).toBeVisible()
  await expect(project).toHaveAttribute("aria-selected", "true")
  // File results are usable even while sessions are still pending.
  sessions.resolve()
  await expect(dialog.getByRole("option", { name: /Copy fixture/ })).toBeVisible()
  await expect(project).toHaveAttribute("aria-selected", "true")
  await input.fill("copy session")
  await expect(dialog.getByRole("option", { name: "Copy Session ID", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(dialog.getByRole("option", { name: "Copy Project ID", exact: true })).toHaveCount(0)
})

test("lists commands above matching sessions and jumps between sections with Alt and the arrows", async ({ page }) => {
  const { dialog, input } = await openCommandPalette(page)
  await page.route("**/api/session?*", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            ...paletteSession,
            id: "ses_palette_copy",
            location: { directory: paletteSession.directory },
            title: "Copy fixture",
          },
        ],
      },
    }),
  )
  await input.fill("copy")
  const session = dialog.getByRole("option", { name: /Copy fixture/ })
  await expect(session).toBeVisible()
  const commands = dialog.getByRole("group", { name: "Commands", exact: true }).getByRole("option")
  await expect(commands.first()).toHaveAttribute("aria-selected", "true")
  await expect(dialog.locator('[data-slot="search-list-header"]').first()).toHaveText("Commands")
  await input.press("Alt+ArrowDown")
  await expect(session).toHaveAttribute("aria-selected", "true")
  await input.press("Alt+ArrowUp")
  await expect(commands.first()).toHaveAttribute("aria-selected", "true")
  await input.press("ArrowDown")
  await input.press("Alt+ArrowUp")
  await expect(commands.first()).toHaveAttribute("aria-selected", "true")
})

test("selects the first session when it arrives above automatically selected files", async ({ page }) => {
  const { dialog, input } = await openCommandPalette(page)
  const sessions = Promise.withResolvers<void>()
  await page.route("**/api/fs/find?*", (route) =>
    route.fulfill({ json: { data: [{ path: "README.md", type: "file" }] } }),
  )
  await page.route("**/api/session?*", async (route) => {
    await sessions.promise
    await route.fulfill({
      json: {
        data: Array.from({ length: 18 }, (_, index) => ({
          ...paletteSession,
          id: index === 0 ? paletteSession.id : `ses_palette_readme_${index}`,
          location: { directory: paletteSession.directory },
          title: `README work ${index + 1}`,
        })),
      },
    })
  })
  await input.fill("README")
  await expect(dialog.getByRole("option", { name: "/ README.md", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  )
  sessions.resolve()
  const first = dialog.getByRole("option", { name: /README work 1 command-palette/ })
  const second = dialog.getByRole("option", { name: /README work 2 command-palette/ })
  await expect(first).toHaveAttribute("aria-selected", "true")
  await expect(first).toBeInViewport()
  await input.press("ArrowDown")
  await expect(second).toHaveAttribute("aria-selected", "true")
  await expect(second).toBeInViewport()
  await input.press("ArrowUp")
  await expect(first).toHaveAttribute("aria-selected", "true")
  await input.press("Enter")
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole("heading", { name: paletteSession.title, exact: true })).toBeVisible()
})

test("keeps a keyboard-selected file when session results arrive later", async ({ page }) => {
  const warnings = captureConsoleWarnings(page)
  const { dialog, input } = await openCommandPalette(page)
  const sessions = Promise.withResolvers<void>()
  await page.route("**/api/fs/find?*", (route) =>
    route.fulfill({
      json: {
        data: [
          { path: "README.txt", type: "file" },
          { path: "README.md", type: "file" },
        ],
      },
    }),
  )
  await page.route("**/api/session?*", async (route) => {
    await sessions.promise
    await route.fulfill({
      json: {
        data: [{ ...paletteSession, location: { directory: paletteSession.directory }, title: "README work" }],
      },
    })
  })
  await input.fill("README")
  const file = dialog.getByRole("option", { name: "/ README.md", exact: true })
  await expect(dialog.getByRole("option", { name: "/ README.txt", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await input.press("ArrowDown")
  await expect(file).toHaveAttribute("aria-selected", "true")
  sessions.resolve()
  await expect(dialog.getByRole("option", { name: /README work/ })).toBeVisible()
  await expect(file).toHaveAttribute("aria-selected", "true")
  await input.press("Enter")
  await expect(dialog).toHaveCount(0)
  const tab = page.getByRole("tab", { name: "README.md", exact: true })
  await expect(tab).toBeVisible()
  await expect(page.getByRole("heading", { name: paletteSession.title, exact: true })).toBeVisible()
  await page
    .getByRole("complementary", { name: "Review and files" })
    .getByRole("button", { name: "Close tab", exact: true })
    .click()
  await expect(tab).toHaveCount(0)
  await expect(page.getByRole("heading", { name: paletteSession.title, exact: true })).toBeVisible()
  // The duplicate command ID warning is DEV-only, so only dev-server runs can catch duplicate tab commands here.
  expect(warnings).toEqual([])
})

test("navigation replaces commands without retaining disposed owners", async ({ page }) => {
  const warnings = captureConsoleWarnings(page)
  const palette = await openCommandPalette(page, true)
  await palette.input.press("Escape")
  await expect(palette.dialog).toHaveCount(0)
  await page
    .getByRole("region", { name: "Recent sessions" })
    .getByRole("button", { name: /Palette fixture session/ })
    .click()
  const editor = page.locator('[data-component="composer-editor"]')
  await expect(editor).toBeEditable()
  await page.keyboard.press("ControlOrMeta+t")
  await expect(page).toHaveURL(/\/new-session\?/)
  await expect(editor).toBeEditable()
  await editor.blur()
  await page.keyboard.press("Control+l")
  await expect(editor).toBeFocused()
  await page.keyboard.press("ControlOrMeta+Shift+P")
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("combobox")).toBeFocused()
  await expect(dialog.getByRole("combobox")).toHaveAttribute("placeholder", "Search files, commands, and sessions")
  await dialog.getByRole("combobox").fill("copy session")
  await expect(dialog.getByRole("option", { name: "Copy Session ID", exact: true })).toHaveCount(0)
  await dialog.getByRole("combobox").press("Escape")
  await expect(dialog).toHaveCount(0)
  const tabs = page.locator("[data-titlebar-tab-link]")
  await tabs.filter({ hasText: paletteSession.title }).click()
  await expect(page.getByRole("heading", { name: paletteSession.title, exact: true })).toBeVisible()

  for (const count of [3, 4]) {
    await page.getByRole("button", { name: "New session", exact: true }).click()
    await expect(tabs).toHaveCount(count)
    await expect(editor).toBeEditable()
  }

  await page.setViewportSize({ width: 600, height: 800 })
  await page.locator('[data-slot="mobile-tabs-trigger"]').click()
  await expect(page.locator('[data-slot="mobile-tabs-drawer"] [data-titlebar-tab-link]')).toHaveCount(4)
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-link]')).toHaveCount(4)
  const active = new URL(page.url())
  const closing = page.locator(`[data-titlebar-tab-link][href="${active.pathname}${active.search}"]`)
  await expect(closing).toHaveCount(1)
  await page.keyboard.press("ControlOrMeta+w")
  await expect(tabs).toHaveCount(3)
  await expect(closing).toHaveCount(0)
  await expect(tabs.filter({ hasText: paletteSession.title })).toHaveCount(1)
  await tabs.filter({ hasText: paletteSession.title }).click()
  await expect(page.getByRole("heading", { name: paletteSession.title, exact: true })).toBeVisible()
  await page.keyboard.press("ControlOrMeta+Shift+P")
  await expect(dialog.getByRole("combobox")).toBeFocused()
  await dialog.getByRole("combobox").fill("copy session")
  await expect(dialog.getByRole("option", { name: "Copy Session ID", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  )
  expect(warnings).toEqual([])
})

test("keeps matching session and file results steady across keystrokes while searches are pending", async ({
  page,
}) => {
  await openPaletteWorkspace(page)
  const mac = await page.evaluate(() => /(Mac|iPod|iPhone|iPad)/.test(navigator.platform))
  await page.keyboard.press(mac ? "Meta+Shift+P" : "Control+Shift+P")
  const dialog = page.getByRole("dialog")
  const input = dialog.getByRole("combobox")
  await expect(input).toBeFocused()
  const sessionOption = dialog.getByRole("option", { name: /Palette fixture session/ })
  const matchingFile = dialog.getByRole("option", { name: "packages/desktop/ palette.ts", exact: true })
  const nonMatchingFile = dialog.getByRole("option", { name: "src/app/ other.ts", exact: true })
  await expect(sessionOption).toBeVisible()

  const pendingFiles = Promise.withResolvers<void>()
  const pendingSessions = Promise.withResolvers<void>()

  await page.route("**/api/fs/find?*", async (route) => {
    const query = new URL(route.request().url()).searchParams.get("query") ?? ""

    if (query !== "p") await pendingFiles.promise
    await route.fulfill({
      json: {
        data:
          query === "p"
            ? [
                { path: "packages/desktop/palette.ts", type: "file" },
                { path: "src/app/other.ts", type: "file" },
              ]
            : [{ path: "packages/desktop/palette.ts", type: "file" }],
      },
    })
  })

  await page.route("**/api/session?*", async (route) => {
    await pendingSessions.promise
    await route.fulfill({
      json: {
        data: [{ ...paletteSession, location: { directory: paletteSession.directory } }],
      },
    })
  })

  await input.press("p")
  await expect(matchingFile).toBeVisible()
  await expect(nonMatchingFile).toBeVisible()
  await expect(sessionOption).toBeVisible()

  const probe = await page.evaluateHandle(() => {
    const results = document.querySelector('[role="dialog"] [data-slot="search-list-scroll"]')!

    const state = {
      emptyFrames: 0,
      initialSessionEl:
        Array.from(results.querySelectorAll('[role="option"]')).find((el) =>
          el.textContent?.includes("Palette fixture session"),
        ) ?? null,
      initialFileEl:
        Array.from(results.querySelectorAll('[role="option"]')).find((el) => el.textContent?.includes("palette.ts")) ??
        null,
    }

    const observer = new MutationObserver(() => {
      if (
        results.querySelectorAll('[role="option"]').length === 0 ||
        results.querySelector('[data-slot="search-list-empty"]')
      ) {
        state.emptyFrames++
      }
    })

    observer.observe(results, { childList: true, subtree: true })

    return {
      finish() {
        observer.disconnect()

        const currentSessionEl = Array.from(results.querySelectorAll('[role="option"]')).find((el) =>
          el.textContent?.includes("Palette fixture session"),
        )

        const currentFileEl = Array.from(results.querySelectorAll('[role="option"]')).find((el) =>
          el.textContent?.includes("palette.ts"),
        )

        return {
          emptyFrames: state.emptyFrames,
          sameSessionNode: Boolean(state.initialSessionEl && state.initialSessionEl === currentSessionEl),
          sameFileNode: Boolean(state.initialFileEl && state.initialFileEl === currentFileEl),
        }
      },
    }
  })

  for (const key of "alette") {
    await input.press(key)
    await expect(sessionOption).toBeVisible()
    await expect(matchingFile).toBeVisible()
    await expect(nonMatchingFile).toHaveCount(0)
  }

  await expect(sessionOption).toHaveAttribute("aria-selected", "true")

  pendingFiles.resolve()
  pendingSessions.resolve()

  await expect(sessionOption).toBeVisible()
  await expect(matchingFile).toBeVisible()

  const stability = await probe.evaluate((tracker) => tracker.finish())

  expect(stability).toEqual({
    emptyFrames: 0,
    sameSessionNode: true,
    sameFileNode: true,
  })
})

test("Search sessions shrinks with results while its field stays anchored through scrolling", async ({ page }) => {
  await openPaletteWorkspace(page, true, [
    { ...paletteSession, time: { ...paletteSession.time } },
    ...Array.from({ length: 23 }, (_, index) => ({
      ...paletteSession,
      id: `ses_compact_palette_${index}`,
      title: index === 0 ? "Compact keeper needle" : `Compact keeper result ${index}`,
      time: { created: 1700000000000 - index - 1, updated: 1700000000000 - index - 1 },
    })),
  ])
  const dialog = await openSessionSearch(page)
  const input = dialog.getByRole("combobox")
  const options = dialog.getByRole("option")
  const container = page.locator('[data-component="dialog-v2"] [data-slot="dialog-container"]')

  const geometry = () =>
    container.evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      inputTop: element.querySelector('[role="combobox"]')!.getBoundingClientRect().top,
    }))

  await expect(input).toBeFocused()
  await expect(options).toHaveCount(10)
  // Hover waits for the field's opening animation to settle before taking the reference position.
  await input.hover()
  const initial = await geometry()
  expect(initial.height).toBeGreaterThan(200)

  await input.fill("Compact keeper needle")
  await expect(options).toHaveText([/Compact keeper needle/])
  await expect.poll(async () => (await geometry()).height).toBeLessThan(initial.height - 100)
  await expect.poll(async () => (await geometry()).inputTop).toBeCloseTo(initial.inputTop, 0)

  await input.clear()
  await expect(options).toHaveCount(10)
  await expect.poll(geometry).toEqual({
    height: expect.closeTo(initial.height, 0),
    inputTop: expect.closeTo(initial.inputTop, 0),
  })

  // A broader query exposes more than the recent-session limit and must scroll below the field.
  await input.fill("Compact keeper")
  await expect(options).toHaveCount(23)
  const scroll = dialog.locator('[data-slot="search-list-scroll"]')
  await expect.poll(() => scroll.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0)
  await expect.poll(async () => (await geometry()).height).toBeLessThanOrEqual(600)
  const last = dialog.getByRole("option", { name: /Compact keeper result 22/ })
  await expect(last).not.toBeInViewport()
  await scroll.hover()
  await page.mouse.wheel(0, 2000)
  await expect(last).toBeInViewport()
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await expect.poll(async () => (await geometry()).inputTop).toBeCloseTo(initial.inputTop, 0)
  await expect(input).toBeFocused()
})

test("command palette finds and opens a session by ID across servers from Home and from a session", async ({
  page,
}) => {
  const remoteID = "ses_dc99b02a4ffewLjRLvd2CpSsmr"
  await mockRemoteServer(page, {
    name: "Remote",
    sessions: [
      {
        id: remoteID,
        title: "Remote server session",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
  })
  await openPaletteWorkspace(page, true)

  const shortcut = (await page.evaluate(() => /(Mac|iPod|iPhone|iPad)/.test(navigator.platform)))
    ? "Meta+Shift+P"
    : "Control+Shift+P"

  await page.keyboard.press(shortcut)
  const dialog = page.getByRole("dialog")
  const input = dialog.getByRole("combobox")
  await expect(input).toBeFocused()
  await expect(input).toHaveAttribute("placeholder", "Search commands and sessions")

  await input.fill(remoteID)
  const remoteOption = dialog.getByRole("option", { name: /Remote server session/ })
  await expect(remoteOption).toHaveAttribute("aria-selected", "true")
  await expect(remoteOption).toContainText("· Remote")
  await input.press("Enter")
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole("heading", { name: "Remote server session", exact: true })).toBeVisible()
  await expect(page.locator('[data-component="composer-editor"]')).toBeEditable()

  await page.keyboard.press(shortcut)
  await expect(input).toBeFocused()
  await expect(input).toHaveAttribute("placeholder", "Search files, commands, and sessions")
  await input.fill(paletteSession.id)
  const localOption = dialog.getByRole("option", { name: /Palette fixture session/ })
  await expect(localOption).toHaveAttribute("aria-selected", "true")
  await expect(localOption).not.toContainText("Remote")
  await input.press("Enter")
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole("heading", { name: paletteSession.title, exact: true })).toBeVisible()
})
