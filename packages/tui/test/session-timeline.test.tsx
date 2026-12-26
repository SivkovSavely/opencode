import { expect, test } from "bun:test"
import { InputRenderable, ScrollBoxRenderable, TextareaRenderable, type Renderable } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { timelinePrompts } from "../src/routes/session/dialog-timeline"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

test("timeline excludes pending prompts and uses IDs only for an unloaded revert boundary", () => {
  const messages = ["d", "a", "b", "c"].map((id) => ({ id, type: "user" as const, text: id, time: { created: 0 } }))
  const pending = new Set(["a"])
  expect(timelinePrompts(messages, pending, "b").map((row) => row.id)).toEqual(["d"])
  expect(timelinePrompts(messages, pending, "bb").map((row) => row.id)).toEqual(["b"])
})

function awaitSignal(promise: Promise<void>, label: string, ms = 5000) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

async function setupTimeline(options: { failPaged?: boolean } = {}) {
  const session = {
    id: "ses_timeline",
    title: "Paginated timeline",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages: SessionMessageInfo[] = Array.from({ length: 260 }, (_, index) => ({
    type: "user" as const,
    id: `msg_${String(index).padStart(3, "0")}`,
    text: `History prompt ${String(index).padStart(3, "0")}`,
    time: { created: index * 10 },
  }))
  const pages: { cursor: string | null }[] = []
  const pagedRequested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const app = await createAppFixture({
    width: 100,
    height: 30,
    targetFps: 240,
    maxFps: 1000,
    args: { sessionID: session.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      keybinds: { "session.timeline": "f5", "session.line.up": "f6" },
    },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) {
        const cursor = url.searchParams.get("cursor")
        const end = Number(cursor ?? messages.length)
        const start = Math.max(0, end - Number(url.searchParams.get("limit")))
        pages.push({ cursor })
        if (cursor) {
          request.signal.addEventListener("abort", () => aborted.resolve(), { once: true })
          pagedRequested.resolve()
          await release.promise
          if (request.signal.aborted) return json({ message: "aborted" }, { status: 499 })
          if (options.failPaged) return json({ message: "timeline offline" }, { status: 503 })
        }
        return json({ data: messages.slice(start, end).toReversed(), cursor: start ? { next: String(start) } : {} })
      }
      if (url.pathname.endsWith("/inbox") || url.pathname.endsWith("/permission")) return json({ data: [] })
    },
  })
  const dispose = async () => {
    release.resolve()
    await app[Symbol.asyncDispose]()
  }
  await app.ready
    .then(() => app.waitForFrame((frame) => frame.includes("History prompt 259")))
    .then(() => app.waitFor(() => app.renderer.currentFocusedEditor instanceof TextareaRenderable))
    .catch(async (error) => {
      await dispose()
      throw error
    })
  const scrollBox = (root: Renderable): ScrollBoxRenderable | undefined =>
    root instanceof ScrollBoxRenderable && Boolean(root.getRenderable("msg_259"))
      ? root
      : root.getChildren().map(scrollBox).find(Boolean)
  const anchor = () => {
    const scroll = scrollBox(app.renderer.root)
    const node = scroll?.getChildren().find((child) => child.height > 0 && child.y + child.height > scroll.viewport.y)
    return scroll && node ? { id: node.id, offset: node.y - scroll.viewport.y } : undefined
  }
  const open = async () => {
    app.mockInput.pressKey("F5")
    await app.waitForFrame((frame) => frame.includes("Timeline") && frame.includes("Loading session history…"))
    await app.waitFor(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
    await awaitSignal(pagedRequested.promise, "paged timeline request")
  }
  return {
    app,
    pages,
    release,
    aborted,
    anchor,
    open,
    mountedRows: () => scrollBox(app.renderer.root)?.getChildren().length ?? 0,
    [Symbol.asyncDispose]: dispose,
  }
}

// Whole-app fixture needs the package 30s budget for the cold app import.
test("timeline loads paginated history, preserves scrolled window, and jumps to an older prompt", async () => {
  await using fixture = await setupTimeline()
  fixture.app.mockInput.pressKey("F6")
  await fixture.app.waitForFrame((frame) => frame.includes("Jump to latest"))
  await fixture.app.waitForVisualIdle()
  const before = fixture.anchor()
  expect(before).toBeDefined()
  await fixture.open()
  expect(fixture.app.captureCharFrame()).toContain("History prompt 259")
  expect(fixture.app.captureCharFrame()).not.toContain("History prompt 000")
  fixture.release.resolve()
  await fixture.app.waitForFrame((frame) => frame.includes("Timeline") && !frame.includes("Loading session history…"))
  await fixture.app.waitForVisualIdle({ quietFrames: 3 })
  expect(fixture.pages.filter((page) => page.cursor !== null).length).toBeGreaterThanOrEqual(2)
  expect(fixture.anchor()).toEqual(before)
  expect(fixture.mountedRows()).toBeLessThanOrEqual(45)
  expect(fixture.app.renderer.currentFocusedRenderable instanceof InputRenderable).toBe(true)
  await fixture.app.mockInput.typeText("History prompt 000")
  await fixture.app.waitForFrame((frame) => frame.includes("History prompt 000"))
  fixture.app.mockInput.pressEnter()
  await fixture.app.waitForFrame((frame) => !frame.includes("Timeline") && frame.includes("History prompt 000"))
  await fixture.app.waitFor(() => fixture.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
}, 30000)

test("timeline searches loaded prompts literally and reveals the match while paging", async () => {
  await using fixture = await setupTimeline()
  const { app } = fixture
  await fixture.open()
  await app.mockInput.typeText("hstry")
  await app.waitForFrame((frame) => frame.includes("No matches yet"))
  for (const _ of "hstry") app.mockInput.pressBackspace()
  await app.mockInput.typeText("ORY  prompt 230")
  await app.waitForFrame((frame) => frame.includes("History prompt 230"))
  await app.waitFor(() => fixture.anchor()?.id === "msg_230")
  expect(app.renderer.currentFocusedRenderable instanceof InputRenderable).toBe(true)
  app.mockInput.pressEnter()
  await awaitSignal(fixture.aborted.promise, "aborted timeline request")
  await app.waitForFrame((frame) => !frame.includes("Timeline") && frame.includes("History prompt 230"))
  await app.waitFor(() => app.renderer.currentFocusedEditor instanceof TextareaRenderable)
}, 30000)

test("a match arriving during pagination does not preview without a query edit", async () => {
  await using fixture = await setupTimeline()
  await fixture.open()
  await fixture.app.mockInput.typeText("000")
  await fixture.app.waitForFrame((frame) => frame.includes("No matches yet"))
  await fixture.app.waitForVisualIdle()
  const before = fixture.anchor()
  expect(before).toBeDefined()
  fixture.release.resolve()
  await fixture.app.waitForFrame((frame) => frame.includes("History prompt 000") && !frame.includes("Loading session"))
  await fixture.app.waitForVisualIdle()
  expect(fixture.anchor()).toEqual(before)
}, 30000)

test("timeline aborts in-flight pagination on close and restores focus", async () => {
  await using fixture = await setupTimeline()
  await fixture.open()
  fixture.app.mockInput.pressEscape()
  await awaitSignal(fixture.aborted.promise, "aborted timeline request")
  fixture.release.resolve()
  await fixture.app.waitForFrame((frame) => !frame.includes("Timeline"))
  await fixture.app.waitFor(() => fixture.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
  expect(fixture.pages.filter((page) => page.cursor !== null)).toHaveLength(1)
}, 30000)

test("timeline reports load errors without retrying and stays usable", async () => {
  await using fixture = await setupTimeline({ failPaged: true })
  await fixture.open()
  fixture.release.resolve()
  await fixture.app.waitForFrame(
    (frame) => frame.includes("Timeline") && !frame.includes("Loading session history…") && frame.includes("503"),
  )
  await fixture.app.waitForVisualIdle({ quietFrames: 3 })
  expect(fixture.app.renderer.currentFocusedRenderable instanceof InputRenderable).toBe(true)
  expect(fixture.app.captureCharFrame()).toContain("History prompt 259")
  expect(fixture.pages.filter((page) => page.cursor !== null)).toHaveLength(1)
}, 30000)
