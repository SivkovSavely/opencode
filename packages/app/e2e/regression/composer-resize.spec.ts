import { base64Encode } from "@opencode-ai/core/util/encode"
import { expect, test, type Locator, type Page } from "@playwright/test"
import {
  directory,
  historyMessages,
  model,
  project,
  session,
  sessionID,
} from "../performance/timeline-stability/fixture"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const draftID = "draft_composer_resize"
const draftRoute = `/new-session?draftId=${draftID}`
const sessionRoute = `/${base64Encode(directory)}/session/${sessionID}`
const promptPath = `/session/${sessionID}/prompt_async`
const cors = { "access-control-allow-origin": "*" }
const attachment = {
  name: "resize-proof.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvXkAAAAASUVORK5CYII=",
    "base64",
  ),
}

test.use({ viewport: { width: 1440, height: 1000 }, locale: "en-US", contextOptions: { reducedMotion: "reduce" } })

test("resizes the session editor upward without losing focus, selection, or the attached image", async ({ page }) => {
  await setup(page)
  await page.route(
    (url) => url.pathname === promptPath,
    (route) => route.fulfill({ status: 204, headers: cors }),
  )
  await page.goto(sessionRoute)
  await expectSessionTitle(page, session().title)
  const { card, editor, grip } = await composer(page)

  await card.locator("..").locator('input[type="file"]').setInputFiles(attachment)
  const preview = card.getByRole("img", { name: attachment.name, exact: true })
  await expect(preview).toBeVisible()
  await expect(preview).toHaveJSProperty("naturalWidth", 1)

  await editor.fill("keep this draft")
  await editor.press("End")
  for (const _ of "draft") await editor.press("Shift+ArrowLeft")
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("draft")
  const original = await editor.evaluateHandle((node) => node)
  const before = await bounds(card)
  const height = await editorHeight(editor)

  await drag(grip, -80)

  await expect.poll(() => editorHeight(editor)).toBe(height + 80)
  await expect
    .poll(() => bounds(card))
    .toMatchObject({
      x: expect.closeTo(before.x, 0),
      width: expect.closeTo(before.width, 0),
      bottom: expect.closeTo(before.bottom, 0),
      y: expect.closeTo(before.y - 80, 0),
    })
  await expect(editor).toHaveCount(1)
  expect(await editor.evaluate((node, previous) => node === previous, original)).toBe(true)
  await original.dispose()
  await expect(editor).toBeFocused()
  await expect(editor).toHaveText("keep this draft")
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("draft")
  await expect(preview).toBeVisible()
  await expect(preview).toHaveJSProperty("naturalWidth", 1)

  await page.keyboard.insertText("selection")
  await expect(editor).toHaveText("keep this selection")
  const request = page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname === promptPath)
  await page.keyboard.press("Enter")
  expect((await request).postDataJSON()).toMatchObject({
    parts: [
      { type: "text", text: "keep this selection" },
      { type: "file", filename: attachment.name, mime: attachment.mimeType },
    ],
  })
  await expect(editor).toHaveText("")
  await expect.poll(() => editorHeight(editor)).toBe(height + 80)
})

test("grows and shrinks the new-session editor without clipping its controls", async ({ page }) => {
  await setup(page)
  await page.goto(draftRoute)
  const { card, editor, grip } = await composer(page)

  const before = await bounds(card)
  const height = await editorHeight(editor)
  await drag(grip, -50)

  await expect.poll(() => editorHeight(editor)).toBe(height + 100)
  await expect
    .poll(() => bounds(card))
    .toMatchObject({
      x: expect.closeTo(before.x, 0),
      width: expect.closeTo(before.width, 0),
      y: expect.closeTo(before.y - 50, 0),
      bottom: expect.closeTo(before.bottom + 50, 0),
    })
  await expect(card.getByRole("button", { name: "Add images and files", exact: true })).toBeInViewport({ ratio: 1 })

  const resized = await bounds(card)
  await editor.click({ position: { x: 30, y: 120 } })
  await expect(editor).toBeFocused()
  await editor.fill(Array.from({ length: 60 }, (_, i) => `Line ${i}`).join("\n"))
  await expect.poll(() => editor.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
  expect.soft(await editorHeight(editor)).toBe(height + 100)
  expect.soft((await bounds(card)).y).toBeCloseTo(resized.y, 0)
  await editor.clear()
  await expect(editor).toHaveText("")
  await expect.poll(() => editorHeight(editor)).toBe(height + 100)
  expect((await bounds(card)).y).toBeCloseTo(resized.y, 0)

  await drag(grip, 50)
  await expect.poll(() => editorHeight(editor)).toBe(height)

  await drag(grip, -50)
  await expect.poll(() => savedHeight(page, "draftComposerHeight")).toBe(height + 100)
  await editor.fill("One\nTwo\nThree\nFour")
  await grip.press("Enter")
  await expect.poll(() => editorHeight(editor)).toBeGreaterThan(height)
  const automaticHeight = await editorHeight(editor)
  const automatic = await bounds(card)
  await drag(grip, -30)
  await expect.poll(() => editorHeight(editor)).toBe(automaticHeight + 60)
  expect((await bounds(card)).y).toBeCloseTo(automatic.y - 30, 0)
})

test("stops draft growth before it can move only the bottom edge", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1400 })
  await setup(page)
  await page.goto(draftRoute)
  const { card, editor, grip } = await composer(page)
  const before = await bounds(card)

  await drag(grip, -420)
  await expect.poll(() => editorHeight(editor)).toBeGreaterThan(600)
  const after = await bounds(card)
  expect(after.y + after.bottom).toBeCloseTo(before.y + before.bottom, 0)
  const panel = page.locator('[data-component="session-new-design"]')
  const wordmark = panel.locator('svg[viewBox="0 0 720 129"]')
  await expect(wordmark).toBeInViewport({ ratio: 1 })
  expect((await bounds(wordmark)).bottom).toBeLessThan(after.y)
  const projectControl = panel.getByRole("button", { name: /timeline-stability/ })
  await expect(projectControl).toBeInViewport({ ratio: 1 })
  expect((await bounds(projectControl)).y).toBeGreaterThan(after.bottom)
  await expect(panel.getByRole("button", { name: "Local", exact: true })).toBeInViewport({ ratio: 1 })
})

test("dragging up on a compact automatic draft never collapses the editor", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 390 })
  await setup(page)
  await page.goto(draftRoute)
  const { editor, grip } = await composer(page)
  const prompt = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n")
  await editor.fill(prompt)
  await expect.poll(() => editor.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
  const before = await editorHeight(editor)

  await drag(grip, -8)

  expect(await editorHeight(editor)).toBeGreaterThanOrEqual(before)
  await expect(editor).toHaveText(prompt)
  expect(await savedHeight(page, "draftComposerHeight")).toBeUndefined()
})

test("a multiline draft gets the same viewport clamp before and after reload", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 })
  await setup(page)
  await page.goto(draftRoute)
  const { card, editor, grip } = await composer(page)
  const prompt = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n")
  await editor.fill(prompt)
  await expect.poll(() => editorHeight(editor)).toBe(180)
  const initial = await bounds(card)
  await drag(grip, -40)
  await expect.poll(() => editorHeight(editor)).toBe(260)
  expect((await bounds(card)).y).toBeCloseTo(initial.y - 40, 0)
  await page.setViewportSize({ width: 1440, height: 700 })
  await expect.poll(() => editorHeight(editor)).toBeLessThan(260)
  const clamped = await editorHeight(editor)
  const before = await bounds(card)

  await page.reload()

  await expect(editor).toHaveText(prompt)
  await expect.poll(() => editorHeight(editor)).toBe(clamped)
  await expect.poll(() => bounds(card)).toMatchObject({ y: expect.closeTo(before.y, 0) })
  expect(await savedHeight(page, "draftComposerHeight")).toBe(260)

  await editor.clear()
  await expect(editor).toHaveText("")
  expect.soft(await editorHeight(editor)).toBe(clamped)
  expect.soft((await bounds(card)).y).toBeCloseTo(before.y, 0)
  await editor.fill(prompt)
  await expect(editor).toHaveText(prompt)
  expect(await editorHeight(editor)).toBe(clamped)
  expect((await bounds(card)).y).toBeCloseTo(before.y, 0)
})

test("reanchors a manually resized draft when the viewport width changes its line wrapping", async ({ page }) => {
  await setup(page)
  await page.goto(draftRoute)
  const { card, editor, grip } = await composer(page)
  const prompt = "A sentence that wraps in a narrow composer. ".repeat(7).trim()
  await editor.fill(prompt)
  const height = await editorHeight(editor)
  await drag(grip, -50)
  await expect.poll(() => editorHeight(editor)).toBe(height + 100)
  const wide = await bounds(card)

  await page.setViewportSize({ width: 600, height: 1000 })

  await expect.poll(async () => (await bounds(card)).width).toBeLessThan(wide.width)
  expect(await editorHeight(editor)).toBe(height + 100)
  const narrow = await bounds(card)
  await page.reload()
  await expect(editor).toHaveText(prompt)
  await expect.poll(() => editorHeight(editor)).toBe(height + 100)
  expect((await bounds(card)).y).toBeCloseTo(narrow.y, 0)
})

test("clearing a multiline draft at its height limit does not shrink or move the editor", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1400 })
  await setup(page)
  await page.goto(draftRoute)
  const { card, editor, grip } = await composer(page)
  await editor.fill(Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n"))
  await expect.poll(() => editorHeight(editor)).toBe(180)
  await drag(grip, -700)
  const height = await editorHeight(editor)
  expect(height).toBeGreaterThan(600)
  const before = await bounds(card)

  await editor.clear()

  await expect(editor).toHaveText("")
  await expect.poll(() => editorHeight(editor)).toBe(height)
  expect((await bounds(card)).y).toBeCloseTo(before.y, 0)
})

test("shrinking the editor keeps a visible caret in the internal scrollport", async ({ page }) => {
  await setup(page, [], { appearance: { draftComposerHeight: 160, sessionComposerHeight: 376 } })
  await page.goto(sessionRoute)
  const { editor, grip } = await composer(page)
  const prompt = Array.from({ length: 60 }, (_, i) => `Line ${i}`).join("\n")
  await editor.fill(prompt)
  await editor.press("Control+End")
  await expect.poll(() => caretPixelsBelowEditor(editor)).toBeLessThanOrEqual(1)

  await drag(grip, 300)

  await expect.poll(() => editorHeight(editor)).toBe(76)
  await expect(editor).toBeFocused()
  await expect.poll(() => caretPixelsBelowEditor(editor)).toBeLessThanOrEqual(1)
  await page.keyboard.insertText("!")
  await expect(editor).toHaveText(`${prompt}!`)
})

test("manual resizing caps the slash menu only when it runs out of space", async ({ page }) => {
  await setup(page)
  await page.goto(sessionRoute)
  const { editor, grip } = await composer(page)
  const choices = page.locator("[data-suggestion-id]")
  const menu = choices
    .first()
    .locator("..")
    .filter({ has: choices.nth(10) })
  await editor.press("/")
  await expect(menu).toBeVisible()
  const before = await editorHeight(menu)
  expect(before).toBeGreaterThan(104)

  await drag(grip, -16)
  await expect.poll(() => editorHeight(menu)).toBe(before)

  await drag(grip, -1000)
  await expect.poll(() => editorHeight(menu)).toBeLessThan(before)
  await expect(menu).toBeInViewport({ ratio: 1 })
})

test("draft suggestions stay visible after scrolling a compact draft", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 280 })
  await setup(page)
  await page.goto(draftRoute)
  const { editor } = await composer(page)
  const workspace = page.getByRole("button", { name: "Local", exact: true })
  await workspace.scrollIntoViewIfNeeded()
  await expect(workspace).toBeInViewport({ ratio: 1 })
  await expect(editor).toBeInViewport()

  await editor.press("/")

  const choice = page.locator("[data-suggestion-id]").first()
  await expect(choice).toBeInViewport({ ratio: 1 })
  await choice.click()
  await expect(choice).toHaveCount(0)
})

test("resizing a session preserves the timeline's follow mode and its scrolled position", async ({ page }) => {
  await setup(page, historyMessages(30))
  await page.goto(sessionRoute)
  const { editor, grip } = await composer(page)
  const timeline = page.getByRole("region", { name: "scrollable content" }).filter({ hasText: "Historical response" })
  const latest = timeline.getByText(/^Historical response 29\./)
  await expect(latest).toBeInViewport()
  await expect.poll(() => timeline.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(500)
  await expect.poll(() => distanceFromBottom(timeline)).toBeLessThanOrEqual(2)

  const height = await editorHeight(editor)
  const timelineHeight = await editorHeight(timeline)
  await drag(grip, -80)
  await expect.poll(() => editorHeight(editor)).toBeGreaterThan(height + 40)
  await expect.poll(() => editorHeight(timeline)).toBeLessThan(timelineHeight - 40)
  await expect.poll(() => distanceFromBottom(timeline)).toBeLessThanOrEqual(2)
  await expect(latest).toBeInViewport()

  await timeline.hover()
  await page.mouse.wheel(0, -600)
  await expect.poll(() => distanceFromBottom(timeline)).toBeGreaterThan(400)
  const scrolled = await timeline.evaluate((el) => el.scrollTop)
  const grown = await editorHeight(editor)
  await drag(grip, 80)
  await expect.poll(() => editorHeight(editor)).toBeLessThan(grown - 40)
  await expect.poll(() => timeline.evaluate((el) => el.scrollTop)).toBeCloseTo(scrolled, 0)
  await expect.poll(() => distanceFromBottom(timeline)).toBeGreaterThan(200)
})

test("clamps the draft on a short viewport and restores both saved heights", async ({ page }) => {
  const appearance = { draftComposerHeight: 420, sessionComposerHeight: 450 }
  await setup(page, [], { appearance })
  await page.goto(draftRoute)
  const { card, editor, grip } = await composer(page)
  await expect.poll(() => editorHeight(editor)).toBe(420)
  await page.setViewportSize({ width: 1440, height: 390 })
  await expect.poll(() => editorHeight(editor)).toBeLessThan(260)
  await expect(card.getByRole("button", { name: "Add images and files", exact: true })).toBeInViewport({ ratio: 1 })
  const clampedDraft = await editorHeight(editor)
  await drag(grip, -20)
  await grip.press("ArrowUp")
  await expect.poll(() => editorHeight(editor)).toBe(clampedDraft)
  await expect.poll(() => savedHeight(page, "draftComposerHeight")).toBe(420)
  await page.reload()
  await expect.poll(() => editorHeight(editor)).toBeLessThan(260)
  await page.goto(sessionRoute)
  await expect.poll(() => editorHeight(editor)).toBeLessThan(260)
  const clampedSession = await editorHeight(editor)
  await drag(grip, -20)
  await grip.press("End")
  await expect.poll(() => editorHeight(editor)).toBe(clampedSession)
  await expect.poll(() => savedHeight(page, "sessionComposerHeight")).toBe(450)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await expect.poll(() => editorHeight(editor)).toBe(450)
  await page.goto(draftRoute)
  await expect.poll(() => editorHeight(editor)).toBe(420)
})

test("resizes the editable region in legacy sessions", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-09-01T12:00:00Z"))
  await setup(page, [], { newLayoutDesigns: false })
  await page.goto(sessionRoute)
  const editor = page.locator('[data-component="prompt-input"][contenteditable]')
  const grip = page.locator('[data-component="composer-resize-handle"]')
  await expect(editor).toBeEditable()
  await expect(page.locator('[data-component="prompt-input-v2"]')).toHaveCount(0)
  const before = await bounds(editor)
  const height = await editorHeight(editor)
  await drag(grip, -100)
  await expect.poll(() => editorHeight(editor)).toBe(height + 100)
  await expect.poll(() => bounds(editor)).toMatchObject({ bottom: expect.closeTo(before.bottom, 0) })
  await editor.fill("Legacy prompt")
  await editor.clear()
  await expect.poll(() => editorHeight(editor)).toBe(height + 100)
  await grip.dblclick()
  await expect.poll(() => editorHeight(editor)).toBe(height)
})

test("shrinking the legacy editor keeps a visible caret inside its scrollport", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-09-01T12:00:00Z"))
  await setup(page, [], {
    newLayoutDesigns: false,
    appearance: { draftComposerHeight: 160, sessionComposerHeight: 376 },
  })
  await page.goto(sessionRoute)
  const editor = page.locator('[data-component="prompt-input"][contenteditable]')
  const scrollport = editor.locator("..")
  const grip = page.getByRole("separator").and(page.locator('[data-component="composer-resize-handle"]'))
  await expect(page.locator('[data-component="prompt-input-v2"]')).toHaveCount(0)
  const prompt = Array.from({ length: 60 }, (_, i) => `Line ${i}`).join("\n")
  await editor.fill(prompt)
  await editor.press("Control+Home")
  for (let i = 0; i < 10; i++) await editor.press("ArrowDown")
  await editor.press("End")
  await scrollport.evaluate(async (node) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    node.scrollTop = 0
  })
  await expect.poll(() => caretPixelsBelowEditor(scrollport, 56)).toBeLessThanOrEqual(1)

  await drag(grip, 290, 1)

  await expect.poll(() => editorHeight(scrollport)).toBe(86)
  await expect(editor).toBeFocused()
  await expect.poll(() => caretPixelsBelowEditor(scrollport, 56)).toBeLessThanOrEqual(1)
  await page.keyboard.insertText("!")
  await expect(editor).toHaveText(prompt.replace("Line 10\n", "Line 10!\n"), { useInnerText: true })
})

test("already-mounted editors share live previews without writing their own clamps", async ({ page }) => {
  await page.goto("/e2e/fixtures/composer-resize.html")
  const draft = page.getByRole("region", { name: "Tall draft" })
  const shortDraft = page.getByRole("region", { name: "Short draft" }).getByRole("textbox")
  const session = page.getByRole("region", { name: "Tall session" })
  const shortSession = page.getByRole("region", { name: "Short session" }).getByRole("textbox")
  const editor = draft.getByRole("textbox")
  const original = await shortDraft.evaluateHandle((node) => node)
  const grip = draft.getByRole("separator")
  const point = await gripPoint(grip)

  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  await page.mouse.move(point.x, point.y - 60)
  await expect.poll(() => editorHeight(editor)).toBe(180)
  await expect.poll(() => editorHeight(shortDraft)).toBe(142)
  await expect.poll(() => editorHeight(shortSession)).toBe(60)
  expect(await shortDraft.evaluate((node, previous) => node === previous, original)).toBe(true)
  await original.dispose()
  expect(await savedHeight(page, "draftComposerHeight")).toBeUndefined()
  await page.mouse.up()
  await expect.poll(() => savedHeight(page, "draftComposerHeight")).toBe(180)

  const sessionGrip = session.getByRole("separator")
  const sessionPoint = await gripPoint(sessionGrip)
  await page.mouse.move(sessionPoint.x, sessionPoint.y)
  await page.mouse.down()
  await page.mouse.move(sessionPoint.x, sessionPoint.y - 80)
  await expect.poll(() => editorHeight(shortSession)).toBeGreaterThan(60)
  await expect.poll(() => editorHeight(session.getByRole("textbox"))).toBe(140)
  await expect.poll(() => editorHeight(shortDraft)).toBe(142)
  await page.mouse.up()
  await expect.poll(() => savedHeight(page, "sessionComposerHeight")).toBe(140)
  await expect.poll(() => savedHeight(page, "draftComposerHeight")).toBe(180)
  await sessionGrip.press("Home")
  await expect.poll(() => editorHeight(session.getByRole("textbox"))).toBe(60)
  await sessionGrip.press("End")
  const limit = Number(await sessionGrip.getAttribute("aria-valuemax"))
  await expect.poll(() => editorHeight(session.getByRole("textbox"))).toBe(limit)
  await drag(sessionGrip, -80)
  await expect.poll(() => editorHeight(session.getByRole("textbox"))).toBe(limit)

  const next = await gripPoint(grip)
  await page.mouse.move(next.x, next.y)
  await page.mouse.down()
  await page.mouse.move(next.x, next.y - 25)
  await expect.poll(() => editorHeight(editor)).toBe(230)
  await expect.poll(() => page.evaluate(() => document.body.style.userSelect)).toBe("none")
  await draft.getByRole("button", { name: "Unmount editor" }).press("Enter")
  await expect(grip).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => document.body.style.userSelect)).toBe("")
  await page.mouse.up()
  await expect.poll(() => savedHeight(page, "draftComposerHeight")).toBe(180)
})

function savedHeight(page: Page, key: string) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem("settings.v3") ?? "{}").appearance?.[key], key)
}

async function setup(
  page: Page,
  history: ReturnType<typeof historyMessages> = [],
  settings: {
    newLayoutDesigns?: boolean
    appearance?: { draftComposerHeight: number; sessionComposerHeight: number }
  } = {},
) {
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: project(),
    sessions: [session()],
    sessionStatus: { [sessionID]: { type: "idle" } },
    pageMessages: (id) => ({ items: id === sessionID ? history : [] }),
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
  })
  await page.route(/\/api\/(health|location|model\/default)(?:\?|$)/, (route) =>
    route.fulfill({ status: 404, headers: cors }),
  )
  await page.addInitScript(
    ({ directory, server, draftID, settings }) => {
      if (!sessionStorage.getItem("resize-fixture-ready"))
        localStorage.setItem(
          "settings.v3",
          JSON.stringify({
            general: { newLayoutDesigns: settings.newLayoutDesigns ?? true, shouldDisplayTabsToast: false },
            appearance: settings.appearance,
          }),
        )
      sessionStorage.setItem("resize-fixture-ready", "true")
      localStorage.setItem("app-version.v1", JSON.stringify({ version: "1.17.20" }))
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem(
        "opencode.window.browser.dat:tabs",
        JSON.stringify([{ type: "draft", draftID, server, directory }]),
      )
    },
    { directory, server, draftID, settings },
  )
}

async function composer(page: Page) {
  const card = page.locator('[data-component="prompt-input-v2"]')
  const editor = card.locator('[data-component="prompt-input"][contenteditable]')
  const grip = page.getByRole("separator").and(page.locator('[data-component="composer-resize-handle"]'))
  await expect(editor).toBeEditable()
  await expect(grip).toBeVisible()
  return { card, editor, grip }
}

async function bounds(locator: Locator) {
  return locator.evaluate((element) => {
    const { x, y, width, height, bottom } = element.getBoundingClientRect()
    return { x, y, width, height, bottom }
  })
}

function editorHeight(editor: Locator) {
  return editor.evaluate((element) => element.clientHeight)
}

function caretPixelsBelowEditor(editor: Locator, bottomInset = 0) {
  return editor.evaluate((element, bottomInset) => {
    const selection = getSelection()
    if (!selection?.rangeCount || !selection.isCollapsed || !element.contains(selection.anchorNode)) return Infinity
    const rect = selection.getRangeAt(0).getBoundingClientRect()
    if (!rect.height) return Infinity
    return rect.bottom - element.getBoundingClientRect().bottom + bottomInset
  }, bottomInset)
}

async function drag(grip: Locator, delta: number, steps = 8) {
  const { x, y } = await gripPoint(grip)
  const mouse = grip.page().mouse
  await mouse.move(x, y)
  await mouse.down()
  try {
    await mouse.move(x, y + delta, { steps })
  } finally {
    await mouse.up()
  }
}

async function gripPoint(grip: Locator) {
  await grip.hover()
  const { x, y, width, height } = await bounds(grip)
  return { x: x + width / 2, y: y + height / 2 }
}

function distanceFromBottom(timeline: Locator) {
  return timeline.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
}
