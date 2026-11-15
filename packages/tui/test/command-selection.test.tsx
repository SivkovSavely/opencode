import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"

test("Recurring schedules is reachable from its distinct command and closing unavailable capability does not mutate", async () => {
  await using state = await tmpdir()
  const session = {
    id: "ses_schedules_ui",
    projectID: "project",
    title: "Schedules",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const mutations: string[] = []
  const scheduleRead = Promise.withResolvers<void>()
  await using setup = await createAppFixture({
    state: state.path,
    width: 44,
    height: 28,
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (!url.pathname.startsWith("/api/experimental/automation/recurring")) return
      scheduleRead.resolve()
      if (request.method !== "GET") mutations.push(url.pathname)
      return json({ _tag: "ForbiddenError", message: "experimental.schedules is not enabled" }, { status: 403 })
    },
  })
  await setup.ready
  await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  await setup.mockInput.typeText("/recurring")
  await setup.waitForFrame((frame) => frame.includes("/recurring") && frame.includes("Recurring schedul"))
  setup.mockInput.pressEnter()
  await scheduleRead.promise
  await setup.waitForFrame((frame) => frame.includes("Schedules are unavailable"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  expect(mutations).toEqual([])
})

test("full-screen registry discovers both runtime slash commands and keeps app exit separate", async () => {
  await using state = await tmpdir()
  const mutations: string[] = []
  let target = ""
  await using setup = await createAppFixture({
    state: state.path,
    width: 100,
    height: 34,
    fetch: async (url, request) => {
      if (!url.pathname.startsWith("/api/experimental/runtime")) return
      target = url.origin
      if (request.method === "POST") mutations.push(url.pathname)
      return json({
        data: {
          phase: "running",
          available: true,
          restartSupported: true,
          lineage: "fixture",
          instance: "fixture",
          active: 0,
          parked: 0,
          settlementFailures: 0,
        },
      })
    },
  })
  await setup.ready
  for (const action of ["restart", "shutdown"] as const) {
    const heading = action === "restart" ? "Restart server when safe" : "Shut down server when safe"
    await setup.waitForFrame(() => setup.renderer.currentFocusedRenderable instanceof TextareaRenderable)
    await setup.mockInput.typeText(`/${action}-server`)
    await setup.waitForFrame((frame) => frame.includes(heading))
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes(heading) && frame.includes("Press Enter to confirm"))
    expect(setup.captureCharFrame()).toContain(target)
    expect(setup.captureCharFrame()).toContain("This is not app exit")
    setup.mockInput.pressEscape()
    await setup.waitForFrame(
      (frame) => !frame.includes(heading) && setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    )
  }
  expect(mutations).toEqual([])
  await setup.mockInput.typeText("/exit")
  await setup.waitForFrame((frame) => frame.includes("Exit the app"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.renderer.isDestroyed)
  expect(mutations).toEqual([])
})

test("custom commands commit the captured agent, model and variant before execution", async () => {
  await using state = await tmpdir()
  const agent = Promise.withResolvers<Response>()
  const model = Promise.withResolvers<Response>()
  const mutations: { type: string; body: unknown }[] = []
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const session = {
    id: `ses_${crypto.randomUUID()}`,
    projectID: "project",
    title: "Command selection fixture",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  await using setup = await createAppFixture({
    state: state.path,
    config: {
      animations: false,
      keybinds: { "agent.cycle": "f6", "variant.cycle": "f7", "model.list": "f8" },
    },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: ["build", "plan"].map((id) => ({ id, mode: "primary", hidden: false, permissions: [] })),
        })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: ["first", "second"].map((id) => ({
            id,
            providerID: "demo",
            name: `${id} model`,
            variants: [{ id: "low" }, { id: "high" }],
            cost: [],
            time: { released: 0 },
          })),
        })
      if (url.pathname === "/api/command")
        return json({ location, data: [{ name: "review", description: "Review the input" }] })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      const type = url.pathname.match(/^\/api\/session\/[^/]+\/(agent|model|command)$/)?.[1]
      if (!type) return
      mutations.push({ type, body: await request.json() })
      return type === "agent" ? agent.promise : type === "model" ? model.promise : new Response(null, { status: 204 })
    },
  })
  try {
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Build · first model"))
    setup.mockInput.pressKey("F6")
    await setup.waitForFrame((frame) => frame.includes("Plan ·"))
    setup.mockInput.pressKey("F8")
    await setup.waitForFrame(
      (frame) => frame.includes("Select model") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
    await setup.mockInput.typeText("second")
    await setup.renderOnce()
    setup.mockInput.pressEnter()
    // DialogSelect focuses its filter on a timer; typing earlier is dropped and Enter picks "Default".
    await setup.waitForFrame(
      (frame) =>
        frame.includes("Select variant") &&
        frame.includes("low") &&
        setup.renderer.currentFocusedRenderable instanceof InputRenderable,
    )
    await setup.mockInput.typeText("low")
    await setup.renderOnce()
    setup.mockInput.pressEnter()
    await setup.waitForFrame(
      (frame) =>
        frame.includes("Plan · second model Demo · low") &&
        setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
    )
    await setup.mockInput.typeText("/review selected input")
    setup.mockInput.pressEscape()
    setup.mockInput.pressEnter()
    await setup.waitFor(() => mutations.length > 0)
    expect(mutations).toEqual([{ type: "agent", body: { agent: "plan" } }])

    // A later local edit must not change the in-flight command's selection.
    await waitForFrame(setup, (frame) => frame.includes("Plan · second model Demo · low"))
    setup.mockInput.pressKey("F7")
    await waitForFrame(setup, (frame) => frame.includes("high"))
    agent.resolve(new Response(null, { status: 204 }))
    await setup.waitFor(() => mutations.length === 2)
    expect(mutations[1]).toEqual({
      type: "model",
      body: { model: { providerID: "demo", id: "second", variant: "low" } },
    })
    model.resolve(new Response(null, { status: 204 }))
    await setup.waitFor(() => mutations.length === 3)
    expect(mutations[2]).toEqual({
      type: "command",
      body: { name: "review", text: "selected input", files: [], agents: [], delivery: "steer" },
    })
  } finally {
    agent.resolve(new Response(null, { status: 204 }))
    model.resolve(new Response(null, { status: 204 }))
  }
})

async function waitForFrame(setup: Awaited<ReturnType<typeof createAppFixture>>, matches: (frame: string) => boolean) {
  const started = Date.now()
  while (!matches(setup.captureCharFrame())) {
    if (Date.now() - started > 2_000) throw new Error("Timed out waiting for command selection frame")
    await Bun.sleep(10)
  }
}
