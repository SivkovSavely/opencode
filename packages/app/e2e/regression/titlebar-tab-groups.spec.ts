import { expect, test, type Locator, type Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const directory = "C:/tab-groups-project"
const project = {
  id: "project-tab-groups",
  name: "Project Research",
  icon: { color: "purple" },
  worktree: directory,
  vcs: "git",
  time: { created: 1, updated: 1 },
  sandboxes: [],
}
const groupID = "group:research"
const groups = [{ type: "group", id: groupID, name: "Research", color: "blue", collapsed: false, tabs: [] }]
const sessions = ["ses_groups_alpha", "ses_groups_beta", "ses_groups_gamma", "ses_groups_delta"].map((id, index) => ({
  id,
  slug: `groups-${index}`,
  projectID: project.id,
  directory,
  title: ["Alpha", "Beta", "Gamma", "Delta"][index],
  version: "dev",
  time: { created: index + 1, updated: index + 1 },
}))
const tabs = [
  { type: "session", server, sessionId: sessions[0].id },
  { type: "session", server, sessionId: sessions[1].id },
  { type: "session", server, sessionId: sessions[2].id },
  { type: "session", server, sessionId: sessions[3].id },
]

async function open(
  page: Page,
  orientation: "horizontal" | "vertical" = "horizontal",
  secondGroup = false,
  activity: { busy?: boolean; attention?: boolean; unread?: boolean } = {},
) {
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === server ? route.abort() : route.fallback(),
  )
  await mockOpenCodeServer(page, {
    protocol: "v1",
    sessions,
    sessionStatus: activity.busy ? { [sessions[0].id]: { type: "busy" } } : {},
    questions: activity.attention
      ? [
          {
            id: "que_beta",
            sessionID: sessions[1].id,
            questions: [{ header: "Beta", question: "Proceed?", options: [] }],
          },
        ]
      : [],
    directory,
    project,
    provider: {
      all: [{ id: "opencode", name: "OpenCode", models: { test: { id: "test", name: "Test model" } } }],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "test" },
    },
    pageMessages: () => ({ items: [] }),
  })
  await page.route(/\/pty\/shells(?:\?.*)?$/, (route) =>
    route.fulfill({ json: [], headers: { "access-control-allow-origin": "*" } }),
  )
  await page.route(/\/api\/(location|model\/default)$/, (route) =>
    route.fulfill({ status: 404, json: {}, headers: { "access-control-allow-origin": "*" } }),
  )
  await page.addInitScript(
    ({ server, directory, tabs, groups, orientation, secondGroup, unread }) => {
      if (localStorage.getItem("settings.v3")) return
      if (unread) {
        localStorage.setItem(
          "opencode.global.dat:notification",
          JSON.stringify({
            list: [{ directory, session: tabs[1].sessionId, type: "turn-complete", viewed: false, time: Date.now() }],
          }),
        )
      }
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({
          general: { newLayoutDesigns: true, shouldDisplayTabsToast: false },
          appearance: orientation === "vertical" ? { tabPosition: "left", tabContent: "two-line" } : {},
        }),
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
          { ...groups[0], tabs: tabs.slice(0, 2) },
          ...(secondGroup
            ? [{ ...groups[0], id: "group:planning", name: "Planning", tabs: tabs.slice(2) }]
            : tabs.slice(2)),
        ]),
      )
    },
    { server, directory, tabs, groups, orientation, secondGroup, unread: activity.unread },
  )
  await page.goto(`/server/${base64Encode(server)}/session/${sessions[0].id}`)
  const strip = page.locator('[data-slot="titlebar-tabs"]')
  await expect(strip).toHaveAttribute("data-orientation", orientation)
  await expect(group(page)).toBeVisible()
  for (const session of sessions) await expect(tab(page, session.id)).toBeVisible()
  await expect(member(page, sessions[0].id)).toBeVisible()
  await expect(member(page, sessions[1].id)).toBeVisible()
}

function tab(page: Page, id: string) {
  return page
    .locator("[data-titlebar-tab-slot]:not([inert])")
    .filter({ has: page.locator(`a[data-titlebar-tab-link][href$="/session/${id}"]`) })
}

function member(page: Page, id: string) {
  return page.locator(`[data-titlebar-tab-slot][data-group-id="${groupID}"]`).filter({
    has: page.locator(`a[data-titlebar-tab-link][href$="/session/${id}"]`),
  })
}

function group(page: Page) {
  return page.locator(`[data-titlebar-tab-group][data-group-id="${groupID}"]`)
}

async function bounds(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error("Missing tab bounds")
  return box
}

async function boundaryGeometry(boundary: Locator, orientation: "horizontal" | "vertical") {
  return boundary.evaluate((line, vertical) => {
    const list = line.parentElement!
    const rect = line.getBoundingClientRect()
    const strip = list.getBoundingClientRect()
    const members = Array.from(list.querySelectorAll<HTMLElement>("[data-titlebar-tab-slot]:not([hidden])")).filter(
      (row) => row.dataset.groupId === (line as HTMLElement).dataset.groupId,
    )
    const origin = vertical ? strip.top - list.scrollTop : strip.left - list.scrollLeft
    const start = (row: HTMLElement) => (vertical ? row.offsetTop : row.offsetLeft)
    const end = (row: HTMLElement) => start(row) + (vertical ? row.offsetHeight : row.offsetWidth)
    const rtl = !vertical && getComputedStyle(list).direction === "rtl"
    const carried = members.find((row) => row.hasAttribute("data-tab-carried"))
    const carriedRect = carried?.getBoundingClientRect()
    return {
      error: Math.max(
        Math.abs(
          (vertical ? rect.top : rect.left) - origin - Math.min(...members.map(start)) + (vertical ? 4 : rtl ? 0 : 6),
        ),
        Math.abs((vertical ? rect.bottom : rect.right) - origin - Math.max(...members.map(end)) - (rtl ? 6 : 0)),
      ),
      carriedOffset:
        carried && carriedRect ? (vertical ? carriedRect.top : carriedRect.left) - origin - start(carried) : 0,
    }
  }, orientation === "vertical")
}

async function dragHeld(page: Page, source: Locator, target: Locator, orientation: "horizontal" | "vertical") {
  const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
  const end = await bounds(target)
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + (orientation === "horizontal" ? 8 : 0), y + (orientation === "vertical" ? 8 : 0))
  await expect(source.locator("[data-titlebar-tab]")).toHaveAttribute("data-dragging", "true")
  await page.mouse.move(
    orientation === "horizontal" ? end.x + end.width * 0.65 : x,
    orientation === "vertical" ? end.y + end.height * 0.65 : y,
    { steps: 12 },
  )
}

for (const orientation of ["horizontal", "vertical"] as const) {
  test(`previews and commits a ${orientation} drop after a single pointer move`, async ({ page }) => {
    await open(page, orientation)
    const source = tab(page, sessions[3].id)
    const row = source.locator("[data-titlebar-tab]")
    const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
    const end = await bounds(member(page, sessions[1].id))
    const original = await bounds(row)
    const x = start.x + start.width / 2
    const y = start.y + start.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(
      orientation === "horizontal" ? end.x + end.width * 0.65 : x,
      orientation === "vertical" ? end.y + end.height * 0.65 : y,
    )

    await expect(source).toHaveAttribute("data-group-id", groupID)
    await expect(row).toHaveAttribute("data-dragging", "true")
    const held = await bounds(row)
    expect(orientation === "horizontal" ? held.x : held.y).toBeLessThan(
      (orientation === "horizontal" ? original.x : original.y) - 8,
    )
    await page.mouse.up()
    await page.reload()
    await expect(member(page, sessions[3].id)).toBeVisible()
  })

  test(`keeps group membership, neighboring order, and colored boundary live during ${orientation} drag`, async ({
    page,
  }) => {
    await open(page, orientation)
    const source = tab(page, sessions[3].id)
    const target = member(page, sessions[1].id)
    const row = source.locator("[data-titlebar-tab]")
    const neighbor = tab(page, sessions[2].id)
    const original = await bounds(row)
    const neighborBefore = await bounds(neighbor)
    await dragHeld(page, source, target, orientation)

    await expect(source).toHaveAttribute("data-group-id", groupID)
    if (orientation === "vertical") {
      await expect.poll(async () => (await bounds(row)).x).toBeGreaterThan(original.x + 8)
      const current = await bounds(row)
      expect(current.width).toBeLessThan(original.width - 8)
      expect(current.x + current.width).toBeCloseTo(original.x + original.width)
      await expect.poll(async () => (await bounds(neighbor)).y).toBeGreaterThan(neighborBefore.y + 8)
    } else await expect.poll(async () => (await bounds(neighbor)).x).toBeGreaterThan(neighborBefore.x + 8)
    expect(await source.evaluate((el) => getComputedStyle(el, "::after").backgroundColor)).toBe(
      await target.evaluate((el) => getComputedStyle(el, "::after").backgroundColor),
    )
    await expect
      .poll(() => page.locator("[data-titlebar-tab-slot]:not([inert]) [data-titlebar-tab-title]").allTextContents())
      .toEqual(["Alpha", "Beta", "Delta", "Gamma"])
    await test.info().attach(`${orientation}-held-drag`, { body: await page.screenshot(), contentType: "image/png" })

    await page.mouse.up()
    await expect(source).toHaveAttribute("data-group-id", groupID)
    await expect(group(page).locator("[data-titlebar-tab-group-toggle]")).toBeVisible()
  })
}

test("Escape cancels a held drop into a group without changing its membership or order", async ({ page }) => {
  await open(page)
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, member(page, sessions[1].id), "horizontal")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await page.keyboard.press("Escape")
  await page.mouse.up()
  await expect(source).not.toHaveAttribute("data-group-id", groupID)
  await expect
    .poll(() => page.locator("[data-titlebar-tab-slot]:not([inert]) [data-titlebar-tab-title]").allTextContents())
    .toEqual(["Alpha", "Beta", "Gamma", "Delta"])
})

test("animates the projected boundary extent when a held tab joins a group", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await open(page)
  const boundary = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
  const first = await bounds(member(page, sessions[0].id))
  const last = await bounds(member(page, sessions[1].id))
  const originalExtent = last.x + last.width - first.x + 6
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, member(page, sessions[1].id), "horizontal")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await expect.poll(() => boundary.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0)
  const { extent, targetExtent } = await boundary.evaluate((el) => {
    const animation = el.getAnimations()[0]
    animation.pause()
    animation.currentTime = Number(animation.effect!.getTiming().duration) / 2
    return { extent: el.getBoundingClientRect().width, targetExtent: parseFloat(getComputedStyle(el).width) }
  })
  expect(extent).toBeGreaterThan(Math.min(originalExtent, targetExtent))
  expect(extent).toBeLessThan(Math.max(originalExtent, targetExtent))
  await page.mouse.up()
})

for (const orientation of ["horizontal", "vertical"] as const) {
  test(`keeps a continuous ${orientation} boundary at the projected group during a held drag`, async ({ page }) => {
    await open(page, orientation)
    const source = tab(page, sessions[3].id)
    await dragHeld(page, source, member(page, sessions[1].id), orientation)
    await expect(source).toHaveAttribute("data-group-id", groupID)
    const boundary = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
    await expect(boundary).toBeVisible()
    await expect.poll(async () => (await boundaryGeometry(boundary, orientation)).error).toBeLessThan(1)
    expect(Math.abs((await boundaryGeometry(boundary, orientation)).carriedOffset)).toBeGreaterThan(8)
    await test
      .info()
      .attach(`${orientation}-boundary-held`, { body: await page.screenshot(), contentType: "image/png" })
    await page.mouse.up()
    await expect(boundary).toHaveCount(0)
    const first = await bounds(member(page, sessions[0].id))
    const last = await bounds(member(page, sessions[1].id))
    const committed = await member(page, sessions[0].id).evaluate((el) => {
      const style = getComputedStyle(el, "::after")
      return {
        display: style.display,
        left: parseFloat(style.left),
        right: parseFloat(style.right),
        top: parseFloat(style.top),
        bottom: parseFloat(style.bottom),
      }
    })
    expect(committed.display).not.toBe("none")
    if (orientation === "horizontal") {
      expect(first.x + committed.left).toBeCloseTo(first.x - 6, 0)
      expect(last.x + last.width - committed.right).toBeCloseTo(last.x + last.width, 0)
    } else {
      expect(first.y + committed.top).toBeCloseTo(first.y - 4, 0)
      expect(last.y + last.height - committed.bottom).toBeCloseTo(last.y + last.height, 0)
    }
  })
}

test("keeps the projected boundary through an early release FLIP before revealing the committed edge", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await open(page)
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, member(page, sessions[1].id), "horizontal")
  const boundary = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
  const list = page.locator("[data-titlebar-tab-list]")
  await expect(boundary).toBeVisible()
  await page.mouse.up()
  await expect(boundary).toHaveCount(1)
  await expect(list).toHaveAttribute("data-tab-group-dragging", "")
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          Array.from(document.querySelectorAll<HTMLElement>("[data-titlebar-tab-slot]")).filter((element) =>
            element.getAnimations().some((animation) => animation.playState === "running"),
          ).length,
      ),
    )
    .toBeGreaterThan(0)
  await expect
    .poll(() => member(page, sessions[0].id).evaluate((el) => getComputedStyle(el, "::after").display))
    .toBe("none")
  await test
    .info()
    .attach("early-release-boundary-settling", { body: await page.screenshot(), contentType: "image/png" })
  await expect(boundary).toHaveCount(0)
  await expect(list).not.toHaveAttribute("data-tab-group-dragging")
  const first = await bounds(member(page, sessions[0].id))
  const last = await bounds(member(page, sessions[1].id))
  const style = await member(page, sessions[0].id).evaluate((el) => getComputedStyle(el, "::after"))
  expect(style.display).not.toBe("none")
  expect(first.x + parseFloat(style.left)).toBeCloseTo(first.x - 6, 0)
  expect(last.x + last.width - parseFloat(style.right)).toBeCloseTo(last.x + last.width, 0)
})

test("starts the restored boundary and row settlement on the same release snapshot", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await open(page)
  const header = group(page)
  const boundary = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
  const source = tab(page, sessions[3].id)
  const start = await bounds(header)
  const target = await bounds(source)
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
  await page.mouse.down()
  await page.mouse.move(start.x + start.width / 2 + 8, start.y + start.height / 2)
  await expect(header).toHaveAttribute("data-tab-carried", "")
  await page.mouse.move(target.x + target.width * 0.8, start.y + start.height / 2, { steps: 12 })
  await expect(header).toHaveAttribute("data-tab-carried", "")
  await page.mouse.up()
  await expect
    .poll(() =>
      page.evaluate(() => {
        const line = document.querySelector<HTMLElement>('[data-titlebar-tab-boundary][data-group-id="group:research"]')
        const lineAnimation = line?.getAnimations()[0]
        const rowAnimations = Array.from(
          document.querySelectorAll<HTMLElement>('[data-tab-row][data-group-id="group:research"]'),
        ).flatMap((row) => row.getAnimations())
        if (!lineAnimation || !rowAnimations.length) return false
        return rowAnimations.some(
          (animation) => Math.abs(Number(animation.currentTime) - Number(lineAnimation.currentTime)) < 20,
        )
      }),
    )
    .toBe(true)
  await expect(boundary).toHaveCount(1)
})

test("paints the horizontal boundary above overlapping carried rows", async ({ page }) => {
  await open(page)
  const header = group(page)
  const target = await bounds(tab(page, sessions[3].id))
  const start = await bounds(header)
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
  await page.mouse.down()
  await page.mouse.move(start.x + start.width / 2 + 8, start.y + start.height / 2)
  await expect(header).toHaveAttribute("data-tab-carried", "")
  await page.mouse.move(target.x + target.width * 0.8, start.y + start.height / 2, { steps: 12 })
  const boundary = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
  const carried = member(page, sessions[0].id)
  await expect(carried).toHaveAttribute("data-tab-carried", "")
  await expect
    .poll(async () => {
      const line = await bounds(boundary)
      const row = await bounds(carried)
      const layers = await boundary.evaluate((element) => ({
        boundary: Number(getComputedStyle(element).zIndex),
        carried: Number(getComputedStyle(document.querySelector<HTMLElement>("[data-tab-carried]")!).zIndex),
      }))
      return line.y >= row.y && line.y <= row.y + row.height && layers.boundary > layers.carried
    })
    .toBe(true)
  await page.mouse.up()
})

test("restores the boundary when Escape rolls back the projected last group member", async ({ page }) => {
  await open(page)
  await member(page, sessions[1].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Remove from group", exact: true }).click()
  const source = tab(page, sessions[0].id)
  await dragHeld(page, source, tab(page, sessions[3].id), "horizontal")
  await expect(source).not.toHaveAttribute("data-group-id", groupID)
  const boundary = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
  await expect(boundary).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await expect(boundary).toBeVisible()
  await page.mouse.up()
})

test("animates vertical indentation when a projected group drop is cancelled", async ({ page }) => {
  await open(page, "vertical")
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, member(page, sessions[1].id), "vertical")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await expect.poll(() => source.evaluate((el) => getComputedStyle(el).paddingInlineStart)).toBe("12px")
  await page.evaluate(() => {
    document.addEventListener("transitionrun", (event) => {
      if (event.propertyName.startsWith("padding")) document.documentElement.dataset.paddingTransition = "running"
    })
  })
  await page.keyboard.press("Escape")
  await expect(page.locator("html")).toHaveAttribute("data-padding-transition", "running")
  await page.mouse.up()
})

test("preserves the same padding animation when Gamma is dropped at the end of Research", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await open(page, "vertical")
  const source = tab(page, sessions[2].id)
  const target = member(page, sessions[1].id)
  const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
  const end = await bounds(target)
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x, y + 8)
  await expect(source.locator("[data-titlebar-tab]")).toHaveAttribute("data-dragging", "true")
  await page.mouse.move(x, end.y + end.height * 0.8, { steps: 12 })
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await expect
    .poll(() => page.locator("[data-titlebar-tab-slot]:not([inert]) [data-titlebar-tab-title]").allTextContents())
    .toEqual(["Alpha", "Beta", "Gamma", "Delta"])
  await expect.poll(() => source.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0)

  await source.evaluate((el) => {
    const transition = el
      .getAnimations()
      .find((item) =>
        (item.effect as KeyframeEffect)
          .getKeyframes()
          .some((frame) => "paddingInlineStart" in frame || "padding-inline-start" in frame || "paddingLeft" in frame),
      )!
    transition.pause()
    transition.currentTime = Number(transition.effect!.getTiming().duration) / 2
    Object.assign(el, { paddingAnimation: transition })
  })
  const midpointPadding = await source.evaluate((el) => parseFloat(getComputedStyle(el).paddingInlineStart))
  expect(midpointPadding).toBeGreaterThan(0)
  expect(midpointPadding).toBeLessThan(12)
  await page.mouse.up()
  expect(
    await source.evaluate((el) => {
      const transition = Reflect.get(el, "paddingAnimation") as Animation
      return transition.playState === "paused" && el.getAnimations().includes(transition)
    }),
  ).toBe(true)
  await source.evaluate((el) => (Reflect.get(el, "paddingAnimation") as Animation).play())
  await expect(source).not.toHaveAttribute("data-tab-padding-transition")
})

for (const movement of ["enter", "leave"] as const) {
  test(`finishes vertical indentation after a successful mouseup during ${movement}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" })
    await open(page, "vertical")
    const source = tab(page, movement === "enter" ? sessions[3].id : sessions[0].id)
    const target = movement === "enter" ? member(page, sessions[1].id) : tab(page, sessions[3].id)
    const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
    const end = await bounds(target)
    const x = start.x + start.width / 2
    const y = start.y + start.height / 2
    const row = source.locator("[data-titlebar-tab]")
    const original = await bounds(row)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y + 8)
    await expect(source.locator("[data-titlebar-tab]")).toHaveAttribute("data-dragging", "true")
    await source.evaluate((el) => Reflect.set(window, "dragSourceRow", el))
    await page.mouse.move(x, movement === "enter" ? end.y + end.height * 0.65 : end.y + end.height * 0.8)
    if (movement === "enter") await expect(source).toHaveAttribute("data-group-id", groupID)
    else await expect(source).not.toHaveAttribute("data-group-id", groupID)
    await expect.poll(() => source.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0)
    await source.evaluate((el) => {
      const animation = el
        .getAnimations()
        .find((item) => (item.effect as KeyframeEffect).getKeyframes().some((frame) => "paddingInlineStart" in frame))!
      animation.pause()
      animation.currentTime = Number(animation.effect!.getTiming().duration) / 2
      Object.assign(el, { paddingAnimation: animation })
    })
    const midpoint = await bounds(row)
    const delta = movement === "enter" ? 12 : -12
    expect((midpoint.x - original.x) / delta).toBeGreaterThan(0)
    expect((midpoint.x - original.x) / delta).toBeLessThan(1)
    expect(midpoint.x + midpoint.width).toBeCloseTo(original.x + original.width)
    await test.info().attach(`${movement}-midpoint`, { body: await page.screenshot(), contentType: "image/png" })
    await page.mouse.up()
    if (movement === "enter") await expect(source).toHaveAttribute("data-group-id", groupID)
    else await expect(source).not.toHaveAttribute("data-group-id", groupID)
    expect(
      await source.evaluate((el) => {
        const animation = Reflect.get(el, "paddingAnimation") as Animation
        return (
          el === Reflect.get(window, "dragSourceRow") &&
          animation.playState === "paused" &&
          el.getAnimations().includes(animation)
        )
      }),
    ).toBe(true)
    const released = await bounds(row)
    expect(released.x).toBeCloseTo(midpoint.x)
    expect(released.x + released.width).toBeCloseTo(original.x + original.width)
    await expect
      .poll(() =>
        page.evaluate(
          ({ groupID, id }) => {
            const stored = JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs")!)
            const group = stored.find((entry: { id?: string }) => entry.id === groupID)
            return group.tabs.some((entry: { sessionId?: string }) => entry.sessionId === id)
          },
          { groupID, id: movement === "enter" ? sessions[3].id : sessions[0].id },
        ),
      )
      .toBe(movement === "enter")
    await source.evaluate((el) => (Reflect.get(el, "paddingAnimation") as Animation).play())
    await expect
      .poll(async () => {
        const current = await bounds(row)
        return { x: current.x, right: current.x + current.width }
      })
      .toEqual({ x: original.x + (movement === "enter" ? 12 : -12), right: original.x + original.width })
    await expect(source).not.toHaveAttribute("data-tab-padding-transition")
    const screenshot = await page.screenshot()
    await test.info().attach(`${movement}-mouseup.png`, { body: screenshot, contentType: "image/png" })
  })
}

test("keeps an empty group after its last tab is removed, moves it live and restores it", async ({ page }) => {
  await open(page)
  await member(page, sessions[0].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Remove from group", exact: true }).click()
  await member(page, sessions[1].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Remove from group", exact: true }).click()
  await expect(group(page)).toBeVisible()
  await expect(page.locator(`[data-tab-key][data-group-id="${groupID}"]`)).toHaveCount(0)
  await expect(page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)).toHaveCount(0)
  const before = await bounds(group(page).locator("[data-titlebar-tab-group-toggle]"))
  const target = await bounds(tab(page, sessions[3].id))
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width * 0.8, before.y + before.height / 2, { steps: 12 })
  await expect(page.locator("[data-tab-row]").last()).toHaveAttribute("data-group-id", groupID)
  await page.mouse.up()
  await page.reload()
  await expect(page.locator("[data-tab-row]").last()).toHaveAttribute("data-group-id", groupID)
  await expect(group(page)).toBeVisible()
})

test("creates a named group from the session menu and persists its editor changes across reload", async ({ page }) => {
  await open(page)
  await tab(page, sessions[2].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Add tab to group", exact: true }).hover()
  await page.getByRole("menuitem", { name: "New group", exact: true }).click()
  const editor = page.locator("[data-titlebar-tab-group-editor]")
  await expect(editor).toBeVisible()
  await editor.getByRole("textbox").fill("Planning")
  await editor.getByRole("button", { name: "Save", exact: true }).click()
  const created = page.locator('[data-titlebar-tab-group][data-group-id^="group:"]').filter({ hasText: "Planning" })
  await expect(created).toBeVisible()
  await expect(tab(page, sessions[2].id)).toHaveAttribute("data-group-id", /group:/)
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs")!)))
    .toContainEqual(expect.objectContaining({ type: "group", name: "Planning" }))
  await page.reload()
  await expect(page.locator("[data-titlebar-tab-group]").filter({ hasText: "Planning" })).toBeVisible()
  await expect(tab(page, sessions[2].id)).toHaveAttribute("data-group-id", /group:/)
})

test("groups tabs by project and lets the user add a draft from the group menu", async ({ page }) => {
  await open(page)
  await group(page).locator("[data-titlebar-tab-group-toggle]").click()
  await expect(member(page, sessions[0].id)).toBeHidden()
  await expect(page).toHaveURL(/\/session\/ses_groups_alpha$/)
  await group(page).locator("[data-titlebar-tab-group-toggle]").click()
  await tab(page, sessions[0].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await expect(page.getByRole("menuitem", { name: "Group by project", exact: true })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await tab(page, sessions[2].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Group by project", exact: true }).click()
  const created = page.locator("[data-titlebar-tab-group]").filter({ hasText: project.name })
  await expect(created).toHaveCount(1)
  await expect(created).toHaveCSS("--tab-group-color", /.+/)
  const id = await created.getAttribute("data-group-id")
  await expect(tab(page, sessions[2].id)).toHaveAttribute("data-group-id", id!)
  await expect(tab(page, sessions[3].id)).toHaveAttribute("data-group-id", id!)
  await expect(member(page, sessions[0].id)).toBeVisible()
  await created.locator("[data-titlebar-tab-group-toggle]").click({ button: "right" })
  await page
    .locator("[data-titlebar-tab-group-editor]")
    .getByRole("button", { name: "New tab in group", exact: true })
    .click()
  const draft = page.locator('[data-titlebar-tab-slot][data-tab-key^="draft:"]')
  await expect(draft).toHaveAttribute("data-group-id", id!)
  await expect(draft.locator("[data-titlebar-tab-title]")).toHaveText("New session")
})

test("groups drafts by their directory instead of worktree selections", async ({ page }) => {
  const otherDirectory = "C:/tab-groups-other-project"
  const workspace = "C:/tab-groups-project/workspaces/external"
  const secondary = new URL(server)
  secondary.hostname = "localhost"
  const otherProject = {
    ...project,
    id: "project-tab-groups-other",
    name: "Other Project",
    worktree: otherDirectory,
  }
  const groupedProject = { ...project, sandboxes: [workspace] }
  await open(page)
  await page.route(/\/(?:api\/)?project(?:\/current)?(?:\?.*)?$/, (route) =>
    route.fulfill({
      json: new URL(route.request().url()).pathname.endsWith("/current")
        ? groupedProject
        : [groupedProject, otherProject],
      headers: { "access-control-allow-origin": "*" },
    }),
  )
  await page.evaluate(
    ({ server, directory, workspace, otherDirectory, secondary }) => {
      const key = "opencode.window.browser.dat:tabs"
      const stored = JSON.parse(localStorage.getItem(key)!)
      stored.push(
        { type: "draft", draftID: "group-local", server, directory, worktree: "main" },
        { type: "draft", draftID: "group-new", server, directory },
        { type: "draft", draftID: "group-default", server, directory, worktree: "create" },
        { type: "draft", draftID: "group-existing", server, directory, worktree: workspace },
        { type: "draft", draftID: "group-external", server, directory: workspace, worktree: workspace },
        { type: "draft", draftID: "group-other-project", server, directory: otherDirectory },
        { type: "draft", draftID: "group-other-server", server: secondary, directory },
      )
      localStorage.setItem(key, JSON.stringify(stored))
      const stateKey = "opencode.global.dat:server"
      const state = JSON.parse(localStorage.getItem(stateKey)!)
      state.list.push(secondary)
      localStorage.setItem(stateKey, JSON.stringify(state))
    },
    { server, directory, workspace, otherDirectory, secondary: secondary.toString() },
  )
  await page.reload()
  const draft = (id: string) => page.locator(`[data-tab-key="draft:group-${id}"]`)

  await expect(draft("local")).toBeVisible()
  await draft("existing").locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Group by project", exact: true }).click()
  const created = page.locator("[data-titlebar-tab-group]").filter({ hasText: project.name })
  await expect(created).toHaveCount(1)
  const id = await created.getAttribute("data-group-id")
  for (const draftID of ["local", "new", "default", "existing", "external"]) {
    await expect(draft(draftID)).toHaveAttribute("data-group-id", id!)
  }
  await expect(draft("other-server")).not.toHaveAttribute("data-group-id", id!)

  await draft("other-project").locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Group by project", exact: true }).click()
  const otherGroup = page.locator("[data-titlebar-tab-group]").filter({ hasText: otherProject.name })
  await expect(otherGroup).toHaveCount(1)
  await expect(draft("other-project")).toHaveAttribute("data-group-id", await otherGroup.getAttribute("data-group-id"))
  await expect(draft("local")).not.toHaveAttribute("data-group-id", await otherGroup.getAttribute("data-group-id"))
})

for (const modifier of ["Control", "Meta", "Shift"] as const) {
  test(`${modifier} selects tabs on mouse down without navigating`, async ({ page }) => {
    await open(page)
    const target = tab(page, sessions[2].id)
    const box = await bounds(target.locator("[data-titlebar-tab-link]"))
    await page.keyboard.down(modifier)
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await expect(target.locator("[data-titlebar-tab]")).toHaveAttribute("data-group-selected", "true")
    await expect(page).toHaveURL(/\/session\/ses_groups_alpha$/)
    if (modifier === "Shift") {
      await expect(tab(page, sessions[0].id).locator("[data-titlebar-tab]")).toHaveAttribute(
        "data-group-selected",
        "true",
      )
      await expect(tab(page, sessions[1].id).locator("[data-titlebar-tab]")).toHaveAttribute(
        "data-group-selected",
        "true",
      )
    }
    await page.mouse.up()
    await page.keyboard.up(modifier)
    await expect(page).toHaveURL(/\/session\/ses_groups_alpha$/)
  })
}

test("keyboard submenu moves selected tabs while an unrelated context target acts alone", async ({ page }) => {
  await open(page)
  await tab(page, sessions[2].id)
    .locator("[data-titlebar-tab-link]")
    .click({ modifiers: ["Control"] })
  await tab(page, sessions[3].id)
    .locator("[data-titlebar-tab-link]")
    .click({ modifiers: ["Control"] })
  await tab(page, sessions[2].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  const submenu = page.getByRole("menuitem", { name: "Add tabs to group", exact: true })
  await submenu.focus()
  await page.keyboard.press("ArrowRight")
  await expect(page.getByRole("menuitem", { name: "Research", exact: true })).toBeVisible()
  await page.keyboard.press("ArrowLeft")
  await expect(submenu).toHaveAttribute("aria-expanded", "false")
  await submenu.focus()
  await page.keyboard.press("ArrowRight")
  await page.getByRole("menuitem", { name: "Research", exact: true }).click()
  await expect(member(page, sessions[2].id)).toBeVisible()
  await expect(member(page, sessions[3].id)).toBeVisible()

  await member(page, sessions[0].id).locator("[data-titlebar-tab-link]").click({ button: "right" })
  await page.getByRole("menuitem", { name: "Remove from group", exact: true }).click()
  await expect(tab(page, sessions[0].id)).not.toHaveAttribute("data-group-id", groupID)
  await expect(member(page, sessions[1].id)).toBeVisible()
  await expect(member(page, sessions[2].id)).toBeVisible()
  await expect(member(page, sessions[3].id)).toBeVisible()
})

for (const dismiss of ["Escape", "outside click"] as const) {
  test(`${dismiss} dismisses a multi-selection and resets the context target`, async ({ page }) => {
    await open(page, dismiss === "Escape" ? "horizontal" : "vertical")
    const gamma = tab(page, sessions[2].id).locator("[data-titlebar-tab-link]")
    const delta = tab(page, sessions[3].id).locator("[data-titlebar-tab-link]")
    const selected = page.locator('[data-titlebar-tab][data-group-selected="true"]')
    await gamma.click({ modifiers: ["Control"] })
    await delta.click({ modifiers: ["Control"] })
    await expect(selected).toHaveCount(2)

    if (dismiss === "Escape") {
      await gamma.click({ button: "right" })
      await expect(page.getByRole("menuitem", { name: "Add tabs to group", exact: true })).toBeVisible()
      await page.keyboard.press("Escape")
    } else await page.locator("body").click({ position: { x: 1000, y: 450 } })

    await expect(selected).toHaveCount(0, { timeout: 3000 })
    await gamma.click({ button: "right" })
    await expect(page.getByRole("menuitem", { name: "Add tab to group", exact: true })).toBeVisible()
  })
}

for (const orientation of ["horizontal", "vertical"] as const) {
  test(`keeps both ${orientation} boundaries distinct while dragging between groups`, async ({ page }) => {
    await open(page, orientation, true)
    const source = tab(page, sessions[0].id)
    const destination = tab(page, sessions[3].id)
    await dragHeld(page, source, destination, orientation)
    await expect(source).toHaveAttribute("data-group-id", "group:planning")
    await expect(member(page, sessions[1].id)).toBeVisible()
    const research = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
    const planning = page.locator('[data-titlebar-tab-boundary][data-group-id="group:planning"]')
    await expect(research).toBeVisible()
    await expect(planning).toBeVisible()
    await expect
      .poll(async () => {
        const geometry = await Promise.all([research, planning].map((line) => boundaryGeometry(line, orientation)))
        return Math.max(...geometry.map(({ error }) => error))
      })
      .toBeLessThan(1)
    await test.info().attach("between-groups-held", { body: await page.screenshot(), contentType: "image/png" })
    await page.mouse.up()
    await expect(source).toHaveAttribute("data-group-id", "group:planning")
  })
}

test("animates group boundary shifts in physical coordinates in RTL", async ({ page }) => {
  await open(page, "horizontal", true)
  await page.locator("[data-titlebar-tab-list]").evaluate((el) => ((el as HTMLElement).dir = "rtl"))
  const source = member(page, sessions[0].id)
  await dragHeld(page, source, tab(page, sessions[3].id), "horizontal")
  await expect(tab(page, sessions[0].id)).not.toHaveAttribute("data-group-id", groupID)
  const research = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
  await expect(research).toBeVisible()
  await expect.poll(() => research.evaluate((el) => getComputedStyle(el).transformOrigin)).toBe("0px 0px")
  await expect.poll(() => research.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0)
  await page.mouse.up()
  await expect(research).toHaveCount(0)
})

test("projects a tab into an empty group while held", async ({ page }) => {
  await open(page)
  for (const session of sessions.slice(0, 2)) {
    await member(page, session.id).locator("[data-titlebar-tab-link]").click({ button: "right" })
    await page.getByRole("menuitem", { name: "Remove from group", exact: true }).click()
  }
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, group(page).locator("[data-titlebar-tab-group-toggle]"), "horizontal")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await page.mouse.up()
  await expect(member(page, sessions[3].id)).toBeVisible()
})

test("keeps an authoritative new tab ungrouped when it cancels a held projection", async ({ page }) => {
  await open(page)
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, member(page, sessions[1].id), "horizontal")
  await page.keyboard.press("Control+t")
  const added = page.locator('[data-titlebar-tab-slot][data-tab-key^="draft:"]')
  await expect(added).toBeVisible()
  await expect(added).not.toHaveAttribute("data-group-id", groupID)
  await expect(source).not.toHaveAttribute("data-group-id", groupID)
  await expect(page.locator("[data-titlebar-tab-boundary], [data-tab-carried]")).toHaveCount(0)
  await page.keyboard.press("Control+w")
  await expect(added).toHaveCount(0)
  await page.mouse.up()
  await expect(source).not.toHaveAttribute("data-group-id", groupID)
  await expect(added).toHaveCount(0)
})

test("keeps the carried tab closed when removal cancels a held projection", async ({ page }) => {
  await open(page)
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, member(page, sessions[1].id), "horizontal")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await expect(page).toHaveURL(new RegExp(`/session/${sessions[3].id}$`))
  await page.keyboard.press("Control+w")
  await expect(source).toHaveCount(0)
  await expect(page.locator("[data-titlebar-tab-boundary], [data-tab-carried]")).toHaveCount(0)
  await page.mouse.up()
  await page.reload()
  await expect(source).toHaveCount(0)
  await expect(member(page, sessions[0].id)).toBeVisible()
  await expect(member(page, sessions[1].id)).toBeVisible()
})

test("cancels a held projection when settings change the tab orientation", async ({ page }) => {
  await open(page)
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, member(page, sessions[1].id), "horizontal")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  await page.keyboard.press("Control+Comma")
  await expect(page.locator(".settings-v2-dialog")).toBeVisible()
  const position = page
    .locator('.settings-v2-dialog [data-component="settings-v2-row"]')
    .filter({ has: page.getByText("Tab position", { exact: true }) })
    .getByRole("button")
  await position.focus()
  await page.keyboard.press("Enter")
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  await expect(page.locator('[data-slot="titlebar-tabs"]')).toHaveAttribute("data-orientation", "vertical")
  await expect(source).not.toHaveAttribute("data-group-id", groupID)
  await expect(
    page.locator("[data-titlebar-tab-boundary], [data-tab-carried], [data-tab-padding-transition]"),
  ).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.mouse.up()
  await expect(source).not.toHaveAttribute("data-group-id", groupID)
})

test("promotes the active draft from a group with the submitted prompt", async ({ page }) => {
  await open(page)
  const prompts: string[] = []
  await page.route(/\/session(?:\/[^/]+)?(?:\/prompt_async)?(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url())
    if (route.request().method() === "POST" && url.pathname === "/session")
      return route.fulfill({
        json: { ...sessions[0], id: "ses_groups_promoted", title: "Promoted draft" },
        headers: { "access-control-allow-origin": "*" },
      })
    if (route.request().method() === "POST" && url.pathname.endsWith("/prompt_async")) {
      prompts.push(route.request().postDataJSON().parts[0].text)
      return route.fulfill({ json: {}, headers: { "access-control-allow-origin": "*" } })
    }
    return route.fallback()
  })
  await group(page).locator("[data-titlebar-tab-group-toggle]").click({ button: "right" })
  await page
    .locator("[data-titlebar-tab-group-editor]")
    .getByRole("button", { name: "New tab in group", exact: true })
    .click()
  const draft = page.locator('[data-titlebar-tab-slot][data-tab-key^="draft:"]')
  await expect(draft).toHaveAttribute("data-group-id", groupID)
  await expect(page.locator('[data-component="prompt-input"]')).toBeEditable()
  await page.locator('[data-component="prompt-input"]').fill("Promote this grouped draft")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(page).toHaveURL(/\/session\/ses_groups_promoted$/)
  await expect.poll(() => prompts).toEqual(["Promote this grouped draft"])
  await expect(draft).toHaveCount(0)
  await expect(tab(page, "ses_groups_promoted")).toHaveCount(1)
  await expect
    .poll(() =>
      page.evaluate((id) => {
        const entries = JSON.parse(localStorage.getItem("opencode.window.browser.dat:tabs")!)
        return entries
          .find((entry: { id?: string }) => entry.id === id)
          ?.tabs.map((entry: { sessionId?: string; draftID?: string }) => entry.sessionId ?? entry.draftID)
      }, groupID),
    )
    .toEqual([sessions[0].id, sessions[1].id, "ses_groups_promoted"])
  await page.reload()
  await expect(page).toHaveURL(/\/session\/ses_groups_promoted$/)
  await expect(tab(page, "ses_groups_promoted")).toHaveAttribute("data-group-id", groupID)
  await expect(member(page, "ses_groups_promoted")).toBeVisible()
})

for (const orientation of ["horizontal", "vertical"] as const) {
  test(`${orientation} group header toggles members independently of its editor`, async ({ page }) => {
    await open(page, orientation)
    const header = group(page)
    const toggle = header.getByRole("button", { name: "Toggle Research, 2 tabs", exact: true })
    const chevron = toggle.locator("[data-group-chevron]")
    const plus = header.getByRole("button", { name: "New tab in group", exact: true })
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(chevron.locator("svg")).toBeVisible()
    await expect(plus.locator("svg")).toBeVisible()
    await expect(chevron).toHaveCSS("rotate", "180deg")
    const controls = [
      toggle.locator("[data-group-status]"),
      toggle.getByText("Research", { exact: true }),
      toggle.getByText("2", { exact: true }),
      chevron,
      plus,
    ]
    await expect
      .poll(async () => {
        const boxes = await Promise.all(controls.map(bounds))
        return boxes.every(
          (box, i) =>
            box.width > 0 &&
            (!i || box.x >= boxes[i - 1].x + boxes[i - 1].width) &&
            Math.abs(box.y + box.height / 2 - boxes[0].y - boxes[0].height / 2) <= 1,
        )
      })
      .toBe(true)
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(chevron).toHaveCSS("rotate", "none")
    for (const session of sessions.slice(0, 2)) await expect(member(page, session.id)).toBeHidden()
    await toggle.press("Shift+F10")
    const editor = page.locator("[data-titlebar-tab-group-editor]")
    await expect(editor.getByRole("textbox")).toHaveValue("Research")
    await expect(editor.getByRole("textbox")).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(editor).toBeHidden()
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await toggle.press("Enter")
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(chevron).toHaveCSS("rotate", "180deg")
    for (const session of sessions.slice(0, 2)) await expect(member(page, session.id)).toBeVisible()
  })
}

test("group header plus creates a draft in its own group", async ({ page }) => {
  await open(page, "horizontal", true)
  await group(page).getByRole("button", { name: "New tab in group", exact: true }).click()
  const draft = page.locator('[data-titlebar-tab-slot][data-tab-key^="draft:"]')
  await expect(draft).toHaveAttribute("data-group-id", groupID)
  await expect(draft.locator("[data-titlebar-tab-title]")).toHaveText("New session")
  await expect(group(page).getByRole("button", { name: "Toggle Research, 3 tabs", exact: true })).toHaveAttribute(
    "aria-expanded",
    "true",
  )
})

for (const activity of [
  { busy: false, unread: false, attention: true, description: "" },
  { busy: true, unread: false, description: "Sessions running" },
  { busy: false, unread: true, description: "Unread session completions" },
  { busy: true, unread: true, description: "Sessions running and unread session completions" },
]) {
  test(`group header: ${activity.description || "attention alone shows no glyph"}`, async ({ page }) => {
    const colorScheme = activity.unread ? "dark" : "light"
    await page.emulateMedia({ colorScheme })
    await open(page, "horizontal", true, activity)
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", colorScheme)
    if (activity.attention)
      await expect(member(page, sessions[1].id).locator('[data-slot="project-avatar-unread-dot"]')).toBeVisible()
    const toggle = group(page).getByRole("button", { name: "Toggle Research, 2 tabs", exact: true })
    const status = toggle.locator("[data-group-status]")
    await expect(status).toBeVisible()
    for (const expanded of [true, false]) {
      if (!expanded) await toggle.click()
      await expect(toggle).toHaveAttribute("aria-expanded", String(expanded))
      await expect(toggle).toHaveAccessibleDescription(activity.description)
      await expect(status.locator("svg circle")).toBeVisible({ visible: activity.busy })
      await expect(status.locator("span")).toBeVisible({ visible: activity.unread })
    }
  })
}

test("group header ring stays visible with reduced motion and animates with normal motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await open(page, "horizontal", false, { busy: true })
  const ring = group(page).locator("[data-group-status] svg")
  const spinning = () =>
    ring.evaluate((el) => el.getAnimations().some((animation) => animation.playState === "running"))
  await expect(ring.locator("circle")).toBeVisible()
  await expect.poll(spinning).toBe(false)
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await expect.poll(spinning).toBe(true)
})

test("moves a collapsed group as a whole while held", async ({ page }) => {
  await open(page)
  const toggle = group(page).locator("[data-titlebar-tab-group-toggle]")
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  const start = await bounds(toggle)
  const target = await bounds(tab(page, sessions[3].id))
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width * 0.8, start.y + start.height / 2, { steps: 12 })
  await expect(page.locator("[data-tab-row]").last()).toHaveAttribute("data-group-id", groupID)
  await expect(page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)).toHaveCount(0)
  await page.mouse.up()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await toggle.click()
  await expect(member(page, sessions[0].id)).toBeVisible()
  await expect(member(page, sessions[1].id)).toBeVisible()
})

for (const orientation of ["horizontal", "vertical"] as const) {
  test(`carries an expanded group together on the ${orientation} axis and settles it`, async ({ page }) => {
    await open(page, orientation)
    const header = group(page)
    const members = [member(page, sessions[0].id), member(page, sessions[1].id)]
    const source = await bounds(header)
    const target = await bounds(tab(page, sessions[3].id))
    const start = { x: source.x + source.width / 2, y: source.y + source.height / 2 }
    const original = await Promise.all([header, ...members].map(bounds))
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(
      start.x + (orientation === "horizontal" ? 8 : 0),
      start.y + (orientation === "vertical" ? 8 : 0),
    )
    await expect(header).toHaveAttribute("data-tab-carried", "")
    await page.mouse.move(
      orientation === "horizontal" ? target.x + target.width * 0.8 : start.x,
      orientation === "vertical" ? target.y + target.height * 0.8 : start.y,
      { steps: 12 },
    )

    const axisPosition = (box: { x: number; y: number }) => (orientation === "horizontal" ? box.x : box.y)
    await expect.poll(async () => axisPosition(await bounds(header))).toBeGreaterThan(axisPosition(original[0]) + 20)
    for (const [index, row] of [header, ...members].entries()) {
      await expect(row).toHaveAttribute("data-tab-carried", "")
      expect(axisPosition(await bounds(row))).toBeGreaterThan(axisPosition(original[index]) + 20)
    }
    const boundary = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
    await expect(boundary).toBeVisible()
    const line = await bounds(boundary)
    const first = await bounds(members[0])
    const last = await bounds(members[1])
    if (orientation === "horizontal") {
      expect(line.x).toBeCloseTo(first.x - 6, 0)
      expect(line.x + line.width).toBeCloseTo(last.x + last.width, 0)
    } else {
      expect(line.y).toBeCloseTo(first.y - 4, 0)
      expect(line.y + line.height).toBeCloseTo(last.y + last.height, 0)
    }
    await test
      .info()
      .attach(`${orientation}-expanded-group-held`, { body: await page.screenshot(), contentType: "image/png" })

    await page.mouse.up()
    await expect.poll(() => page.evaluate(() => document.querySelectorAll("[data-tab-carried]").length)).toBe(0)
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            Array.from(
              document.querySelectorAll<HTMLElement>("[data-titlebar-tab-group], [data-titlebar-tab-slot]"),
            ).filter((element) => element.getAnimations().length > 0).length,
        ),
      )
      .toBe(0)
    await expect
      .poll(() => page.locator("[data-titlebar-tab-slot]:not([inert]) [data-titlebar-tab-title]").allTextContents())
      .toEqual(["Gamma", "Delta", "Alpha", "Beta"])
    await test
      .info()
      .attach(`${orientation}-expanded-group-settled`, { body: await page.screenshot(), contentType: "image/png" })
  })
}

test("pointer cancellation with reduced motion discards the projection and boundary", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await open(page)
  const source = tab(page, sessions[3].id)
  await dragHeld(page, source, member(page, sessions[1].id), "horizontal")
  await expect(source).toHaveAttribute("data-group-id", groupID)
  const boundary = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
  await expect(boundary).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          Array.from(document.querySelectorAll<HTMLElement>("[data-titlebar-tab-slot]")).flatMap((element) =>
            element.getAnimations(),
          ).length,
      ),
    )
    .toBe(0)
  await page.evaluate(() => document.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 1 })))
  await expect(source).not.toHaveAttribute("data-group-id", groupID)
  await expect(boundary).toHaveCount(0)
  await expect(page.locator("[data-tab-carried]")).toHaveCount(0)
})

test("auto-scrolls a carried vertical group through overflowing members", async ({ page }) => {
  await open(page, "vertical")
  await page.setViewportSize({ width: 1600, height: 520 })
  await page.evaluate(
    ({ groupID, server, directory }) => {
      const key = "opencode.window.browser.dat:tabs"
      const stored = JSON.parse(localStorage.getItem(key)!)
      stored
        .find((entry: { id?: string }) => entry.id === groupID)
        .tabs.push(
          ...Array.from({ length: 16 }, (_, index) => ({
            type: "draft",
            draftID: `overflow-${index}`,
            server,
            directory,
          })),
        )
      localStorage.setItem(key, JSON.stringify(stored))
    },
    { groupID, server, directory },
  )
  await page.reload()
  await expect(page.locator('[data-tab-key="draft:overflow-15"]')).toBeVisible()
  const header = group(page)
  const start = await bounds(header)
  const scroll = page.locator('[data-slot="titlebar-tabs-scroll"]')
  const viewport = await bounds(scroll)
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
  await page.mouse.down()
  await page.mouse.move(start.x + 8, start.y)
  await expect(header).toHaveAttribute("data-tab-carried", "")
  await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height - 2, { steps: 20 })
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await expect(header).toHaveAttribute("data-tab-carried", "")
  const boundary = page.locator(`[data-titlebar-tab-boundary][data-group-id="${groupID}"]`)
  await expect(boundary).toBeVisible()
  await expect
    .poll(async () => {
      const line = await bounds(boundary)
      const first = await bounds(member(page, sessions[0].id))
      const last = await bounds(page.locator('[data-tab-key="draft:overflow-15"]'))
      return line.y <= first.y && line.y + line.height >= last.y + last.height
    })
    .toBe(true)
  await page.mouse.up()
})

test("closes a group from its header and reopens its tabs", async ({ page }) => {
  await open(page)
  await group(page).locator("[data-titlebar-tab-group-toggle]").click({ button: "right" })
  await page.getByRole("button", { name: "Close group", exact: true }).click()
  await expect(group(page)).toHaveCount(0)
  await expect(tab(page, sessions[0].id)).toHaveCount(0)
  await expect(tab(page, sessions[1].id)).toHaveCount(0)
  await page.keyboard.press("Control+Shift+t")
  await expect(tab(page, sessions[1].id)).toBeVisible()
  await page.keyboard.press("Control+Shift+t")
  await expect(tab(page, sessions[0].id)).toBeVisible()
  await expect(group(page)).toHaveCount(0)
})

test("targets the shifted group member when reversing direction during a drag", async ({ page }) => {
  await open(page, "horizontal", true)
  const source = member(page, sessions[1].id)
  const gamma = tab(page, sessions[2].id)
  const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
  const y = start.y + start.height / 2
  const original = await bounds(gamma)
  const strip = await bounds(page.locator('[data-slot="titlebar-tabs-scroll"]'))
  await page.mouse.move(start.x + start.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(strip.x + strip.width + 12, y, { steps: 12 })
  const carried = tab(page, sessions[1].id)
  await expect(carried).not.toHaveAttribute("data-group-id", /.+/)
  await expect.poll(async () => (await bounds(gamma)).x).toBeLessThan(original.x - 20)
  const shifted = await bounds(gamma)
  await page.mouse.move(shifted.x + shifted.width * 0.6, y)
  await expect(carried).toHaveAttribute("data-group-id", "group:planning")
  const planning = page.locator('[data-tab-key][data-group-id="group:planning"] [data-titlebar-tab-title]')
  await expect(planning).toHaveText(["Gamma", "Beta", "Delta"])
  await page.mouse.up()
  await expect(planning).toHaveText(["Gamma", "Beta", "Delta"])
})

test("keeps the carried tab within the titlebar strip outside either drag boundary", async ({ page }) => {
  await open(page)
  const source = member(page, sessions[1].id)
  const carried = tab(page, sessions[1].id)
  const view = await bounds(page.locator('[data-slot="titlebar-tabs-scroll"]'))
  const start = await bounds(source.locator("[data-titlebar-tab-icon]"))
  const y = start.y + start.height / 2
  await page.mouse.move(start.x + start.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(view.x + view.width + 150, y, { steps: 8 })
  await expect(carried.locator("[data-titlebar-tab]")).toHaveAttribute("data-dragging", "true")
  await expect
    .poll(async () => {
      const box = await bounds(carried)
      return box.x + box.width
    })
    .toBeLessThanOrEqual(view.x + view.width + 1)
  await page.mouse.move(view.x - 150, y, { steps: 8 })
  await expect.poll(async () => (await bounds(carried)).x).toBeGreaterThanOrEqual(view.x - 1)
  await page.mouse.up()
})

test("shows the entire group name when there is room for the name and header controls", async ({ page }) => {
  await open(page)
  const name = group(page).locator("[data-titlebar-tab-group-toggle]").getByText("Research", { exact: true })
  await expect.poll(() => name.evaluate((el) => el.clientWidth - el.scrollWidth)).toBeGreaterThanOrEqual(0)
  await expect.poll(async () => (await bounds(name)).width).toBeGreaterThan(20)
})
