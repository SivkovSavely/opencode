import { expect, jest, test } from "bun:test"
import { agent, model, renderLocal, session } from "../fixture/local"
import { json } from "../fixture/tui-client"
import path from "node:path"

test.each([249, 250])("graceful exit fences a captured model and variant at %sms", async (elapsed) => {
  const response = Promise.withResolvers<Response>()
  const models = [model("first"), model("second", ["high"])]
  await using setup = await renderLocal({
    models,
    fetch(url, request) {
      if (url.pathname === "/api/session" && request.method === "POST") return response.promise
    },
  })
  setup.local.model.set({ providerID: "provider", modelID: "second" })
  setup.local.model.variant.set("high")
  const created = setup.data.session.create({ agent: "build" })
  setup.local.model.set({ providerID: "provider", modelID: "first" })
  await setup.renderer.destroy()
  jest.useFakeTimers()
  const saving = setup.local.model.flush()
  try {
    jest.advanceTimersByTime(elapsed)
  } finally {
    jest.useRealTimers()
  }
  if (elapsed === 250) await expect(saving).rejects.toThrow("creation did not finish")
  response.resolve(json({ data: session(created.id) }))
  await expect(created.request).rejects.toThrow("closed")
  if (elapsed === 249) await saving
  await setup.local.model.flush()
  const preferences = await Bun.file(path.join(setup.state, "model.json")).json()
  if (elapsed === 250) return expect(JSON.stringify(preferences)).not.toContain(created.id)
  await using restored = await renderLocal({ models, sessions: [session(created.id)], preferences })
  await restored.data.session.sync(created.id)
  restored.route.navigate({ type: "session", sessionID: created.id })
  expect(restored.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
})

test("an uncached session saves its latest pick when its project arrives after navigation", async () => {
  const models = [model("first"), model("second", ["high"])]
  const sessions = [session("ses_late", { providerID: "provider", id: "first" })]
  await using setup = await renderLocal({ models, sessions })
  setup.route.navigate({ type: "session", sessionID: "ses_late" })
  expect(setup.data.session.get("ses_late")).toBeUndefined()
  setup.local.model.set({ providerID: "provider", modelID: "second" })
  setup.local.model.variant.set("high")
  setup.local.model.variant.set(undefined)
  setup.route.navigate({ type: "home" })
  await setup.data.session.sync("ses_late")
  await setup.local.model.flush()

  const preferences = await Bun.file(path.join(setup.state, "model.json")).json()
  await using restored = await renderLocal({ models, sessions, preferences })
  await restored.data.session.sync("ses_late")
  restored.route.navigate({ type: "session", sessionID: "ses_late" })
  expect(restored.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "default" })
})

test("graceful disposal joins a pending creation without releasing its send gate or losing a later pick", async () => {
  const response = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    fetch(url, request) {
      if (url.pathname !== "/api/session" || request.method !== "POST") return
      started.resolve()
      return response.promise
    },
  })
  setup.local.model.set({ providerID: "provider", modelID: "first" })
  const created = setup.data.session.create({ agent: "build" })
  await started.promise
  setup.route.navigate({ type: "session", sessionID: created.id })
  setup.local.model.set({ providerID: "provider", modelID: "second" })
  setup.renderer.destroy()
  const saving = setup.local.model.flush()
  response.resolve(json({ data: session(created.id) }))
  await expect(created.request).rejects.toThrow("closed")
  await saving
  const preferences = await Bun.file(path.join(setup.state, "model.json")).json()
  await using restored = await renderLocal({
    models: [model("first"), model("second")],
    sessions: [session(created.id)],
    preferences,
  })
  await restored.data.session.sync(created.id)
  restored.route.navigate({ type: "session", sessionID: created.id })
  expect(restored.local.model.current()?.modelID).toBe("second")
})

test("restores explicit Default and named picks only for the matching server, project and session", async () => {
  const models = [model("first", ["high"]), model("second", ["high"])]
  const sessions = [session("ses_one"), session("ses_two")]
  await using setup = await renderLocal({
    models,
    sessions,
    url: "https://user:secret@example.invalid/base/?key=private",
  })
  for (const item of sessions) {
    await setup.data.session.sync(item.id)
    setup.route.navigate({ type: "session", sessionID: item.id })
    setup.local.model.set({ providerID: "provider", modelID: item.id === "ses_one" ? "second" : "first" })
    setup.local.model.variant.set(item.id === "ses_one" ? undefined : "high")
  }
  await setup.local.model.flush()
  const file = Bun.file(path.join(setup.state, "model.json"))
  expect(await file.text()).not.toMatch(/secret|private|user:/)
  const preferences = await file.json()
  await using restored = await renderLocal({ models, sessions, preferences, url: "https://example.invalid/base" })
  for (const item of sessions) {
    await restored.data.session.sync(item.id)
    restored.route.navigate({ type: "session", sessionID: item.id })
    expect(restored.local.model.selection()).toEqual({
      providerID: "provider",
      modelID: item.id === "ses_one" ? "second" : "first",
      variant: item.id === "ses_one" ? "default" : "high",
    })
  }
  for (const [url, projectID] of [
    ["https://example.invalid/other", "project"],
    ["https://example.invalid/base", "other"],
  ]) {
    await using other = await renderLocal({
      models,
      sessions: [{ ...session("ses_one"), projectID }],
      preferences,
      url,
    })
    await other.data.session.sync("ses_one")
    other.route.navigate({ type: "session", sessionID: "ses_one" })
    expect(other.local.model.current()?.modelID).toBe("first")
  }
})

test("cycles all recent models in a stable order in both directions", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second"), model("third")],
    preferences: { recent: ["first", "second", "third"].map((modelID) => ({ providerID: "provider", modelID })) },
  })
  expect(setup.local.model.current()?.modelID).toBe("first")
  for (const id of ["second", "third", "first"]) {
    setup.local.model.cycle(1)
    expect(setup.local.model.current()?.modelID).toBe(id)
  }
  for (const id of ["third", "second", "first"]) {
    setup.local.model.cycle(-1)
    expect(setup.local.model.current()?.modelID).toBe(id)
  }
})

test("uses the last configured model and variant ahead of recents", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second", ["low", "high"]), model("third")],
    preferences: { recent: [{ providerID: "provider", modelID: "third" }] },
    fetch: (url) => {
      if (url.pathname === "/api/config")
        return json([
          { type: "document", info: { model: "provider/first" } },
          { type: "document", info: { model: { providerID: "provider", model: "second", variant: "high" } } },
          { type: "document", info: {} },
        ])
    },
  })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "high" })
})

test("switching agents restores their model and variant within the session", async () => {
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second", ["low", "high"]), model("third", ["low", "high"])],
    agents: [
      agent("build", { providerID: "provider", id: "first", variant: "high" }),
      agent("plan", { providerID: "provider", id: "second", variant: "low" }),
    ],
    sessions: [session("ses_first", { providerID: "provider", id: "first", variant: "low" })],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
  setup.local.agent.move(1)
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "second", variant: "low" })
  setup.local.model.set({ providerID: "provider", modelID: "third" })
  setup.local.model.variant.set("high")
  setup.local.agent.move(-1)
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
  setup.local.agent.set("plan")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "third", variant: "high" })
})

test("agent and model drafts are isolated across sessions and survive navigation", async () => {
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second", ["low", "high"])],
    agents: [agent("build"), agent("plan", { providerID: "provider", id: "second" })],
    sessions: [
      session("ses_first", { providerID: "provider", id: "first", variant: "low" }),
      session("ses_second", { providerID: "provider", id: "second", variant: "high" }, "plan"),
    ],
  })
  await Promise.all([setup.data.session.sync("ses_first"), setup.data.session.sync("ses_second")])
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.variant.set("low")
  setup.route.navigate({ type: "session", sessionID: "ses_second" })
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.variant.current()).toBe("high")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("plan")
  expect(setup.local.model.variant.current()).toBe("low")
  setup.local.agent.set("build")
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "first", variant: "low" })
})

test("retains an unavailable saved session model instead of selecting a fallback", async () => {
  const selected = { providerID: "provider", id: "missing", variant: "high" }
  await using setup = await renderLocal({
    models: [model("first", ["low", "high"]), model("second")],
    agents: [agent("build", { providerID: "provider", id: "first", variant: "low" })],
    sessions: [session("ses_first", selected)],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.model.selection()).toEqual({ providerID: "provider", modelID: "missing", variant: "high" })
  expect(setup.local.model.available()).toBe(false)
  expect(setup.data.session.get("ses_first")?.model).toEqual(selected)
})

test("new-session fallback still skips unavailable CLI and recent models", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    args: { model: "provider/missing-cli" },
    preferences: {
      recent: [
        { providerID: "provider", modelID: "missing-recent" },
        { providerID: "provider", modelID: "second" },
      ],
    },
  })
  expect(setup.local.model.current()?.modelID).toBe("second")
  expect(setup.local.model.available()).toBe(true)
})

test("a manual agent switch supersedes the CLI agent after its commit", async () => {
  await using setup = await renderLocal({
    args: { agent: "build" },
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  await publishSelection(setup, "plan", "first")
  expect(setup.local.agent.current()?.id).toBe("plan")
  setup.route.navigate({ type: "home" })
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("plan")
})

test("a session switched to a hidden agent reports it as current without listing it", async () => {
  await using setup = await renderLocal({
    agents: [agent("build"), agent("plan"), { ...agent("helper"), hidden: true }],
    sessions: [session("ses_first", { providerID: "provider", id: "first" }, "helper")],
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  expect(setup.local.agent.current()?.id).toBe("helper")
  expect(setup.local.agent.list().map((item) => item.id)).toEqual(["build", "plan"])
  setup.local.agent.move(1)
  expect(setup.local.agent.current()?.id).toBe("build")
})

test("a late inactive-agent acknowledgment preserves its choice after the active agent commits", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second"), model("third")],
    agents: [agent("build"), agent("plan", { providerID: "provider", id: "second" })],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.set({ providerID: "provider", modelID: "third" })
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "third" }, "plan")
  setup.local.agent.set("build")
  await publishSelection(setup, "plan", "third")
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "first" }, "build")
  await publishSelection(setup, "build", "first")
  setup.local.agent.set("plan")
  expect(setup.local.model.current()?.modelID).toBe("third")
})

test("same-model agent switches clear drafts without a model acknowledgment", async () => {
  await using setup = await renderLocal({
    models: [model("first"), model("second")],
    agents: [agent("build"), agent("plan")],
    sessions: [session("ses_first", { providerID: "provider", id: "first" })],
    fetch: selectionMessage,
  })
  await setup.data.session.sync("ses_first")
  setup.route.navigate({ type: "session", sessionID: "ses_first" })
  setup.local.agent.set("plan")
  setup.local.model.trackSessionCommit("ses_first", { providerID: "provider", id: "first" }, "plan")
  await publishSelection(setup, "plan", "first", false)
  await publishSelection(setup, "plan", "second")
  expect(setup.local.model.current()?.modelID).toBe("second")
})

async function publishSelection(
  setup: Awaited<ReturnType<typeof renderLocal>>,
  agent: string,
  modelID: string,
  changed = true,
) {
  setup.events.emit({
    id: `evt_${crypto.randomUUID()}`,
    type: "session.agent.selected",
    created: 1,
    durable: { aggregateID: "ses_first", seq: 1, version: 1 },
    data: { sessionID: "ses_first", agent },
  })
  if (changed)
    setup.events.emit({
      id: `evt_${crypto.randomUUID()}_${modelID}`,
      type: "session.model.selected",
      created: 2,
      durable: { aggregateID: "ses_first", seq: 2, version: 1 },
      data: { sessionID: "ses_first", model: { providerID: "provider", id: modelID } },
    })
  await setup.waitFor(async () => {
    await Bun.sleep(10)
    const session = setup.data.session.get("ses_first")
    return session?.agent === agent && session.model?.id === modelID
  })
}

function selectionMessage(url: URL) {
  if (!url.pathname.includes("/message/")) return
  const id = url.pathname.split("/").at(-1)!
  return json({
    data: {
      id,
      type: "model-switched",
      model: { providerID: "provider", id: id.split("_").at(-1) },
      time: { created: 2 },
    },
  })
}
