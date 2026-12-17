import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"
import { appendToSessionPrompt, takeDraft } from "../src/component/prompt/draft-stash"
import { emptyPrompt } from "../src/prompt/history"
import { Model } from "@opencode/schema/model"
import type { SessionQueueSnapshot } from "@opencode/client"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { Effect } from "effect"
import { testEffect } from "../../core/test/lib/effect"
import { executeCapturedQueue, queueExecutionLayer } from "./fixture/queue-execution"

async function fixture(width = 100, home = false) {
  takeDraft(undefined)
  const sessionID = `ses_queue_${crypto.randomUUID()}`
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const state = {
    snapshot: {
      sessionID,
      revision: 0,
      paused: true,
      blocked: false,
      items: [
        {
          id: "first",
          sessionID,
          delivery: "queue",
          state: "pending",
          position: 0,
          created: 0,
          payload: {
            kind: "prompt",
            text: "Original target",
            agent: "build",
            model: { id: "model", providerID: "demo", variant: "" },
          },
        },
        {
          id: "second",
          sessionID,
          delivery: "queue",
          state: "pending",
          position: 1,
          created: 0,
          payload: {
            kind: "shell",
            command: "second-target",
            agent: "build",
            model: { id: "model", providerID: "demo" },
          },
        },
      ],
    } as SessionQueueSnapshot,
    mutations: [] as unknown[],
    submissions: [] as {
      input: { payload: { kind: string; text?: string; command?: string; model: { variant?: string } }; id: string }
    }[],
    native: [] as { kind?: string; delivery?: string; command?: string }[],
    models: [] as unknown[],
    fail: false,
    failRead: false,
    receipt: undefined as "session" | "item" | "malformed" | undefined,
    gate: undefined as Promise<void> | undefined,
    entered: Promise.withResolvers<void>(),
    creates: 0,
    created: [] as { id: string; location?: { directory: string } }[],
    createGate: undefined as Promise<void> | undefined,
    createEntered: Promise.withResolvers<void>(),
    mutationGate: undefined as Promise<void> | undefined,
    mutationEntered: Promise.withResolvers<void>(),
    preparations: 0,
    prepareFailure: false,
    createFailure: false,
  }
  const info = (id: string) => ({
    id,
    projectID: "project",
    title: "Queue fixture",
    agent: "build",
    model: { providerID: "demo", id: "model" },
    location: state.created.find((item) => item.id === id)?.location ?? { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  })
  const setup = await createAppFixture({
    width,
    height: 26,
    config: {
      animations: false,
      tabs: { mode: "off" },
      keybinds: { "session.new": "f6", "session.move": "f8", "variant.cycle": "f7" },
    },
    args: home ? {} : { sessionID },
    fetch: async (url, request) => {
      const targetLocation = { ...location, directory: url.searchParams.get("location[directory]") ?? directory }
      if (url.pathname === "/api/location") return json(targetLocation)
      if (url.pathname === "/api/fs/find") return json({ location: targetLocation, data: [] })
      if (url.pathname === "/api/worktree" && request.method === "GET")
        return json([{ directory }, { directory: "/fixture/other-destination" }])
      if (url.pathname === "/api/worktree" && request.method === "POST") {
        state.preparations++
        if (state.prepareFailure) return json({ message: "Synthetic worktree preparation failure" }, { status: 503 })
        return json({ directory: "/fixture/new-copy" })
      }
      if (url.pathname === `/api/session/${sessionID}`)
        return json({
          data: {
            id: sessionID,
            projectID: "project",
            title: "Queue fixture",
            agent: "build",
            model: { providerID: "demo", id: "model" },
            location: { directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${sessionID}/inbox` || url.pathname === `/api/session/${sessionID}/permission`)
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({
          location: targetLocation,
          data: [
            {
              id: "build",
              mode: "primary",
              hidden: false,
              permissions: [],
              model: { providerID: "demo", id: "model", variant: "high" },
            },
          ],
        })
      if (url.pathname === "/api/provider")
        return json({ location: targetLocation, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/skill")
        return json({ location: targetLocation, data: [{ id: "sample", description: "Sample skill" }] })
      if (url.pathname === "/api/command")
        return json({ location: targetLocation, data: [{ name: "inspect", model: "demo/configured" }] })
      if (url.pathname === "/api/model")
        return json({
          location: targetLocation,
          data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [{ id: "high" }] }],
        })
      if (url.pathname === "/api/session" && request.method === "POST") {
        state.creates++
        state.created.push(await request.json())
        state.createEntered.resolve()
        await state.createGate
        if (state.createFailure) return json({ message: "Synthetic Session creation failure" }, { status: 503 })
        return json({ data: info(state.created[state.created.length - 1].id) })
      }
      if (/^\/api\/session\/[^/]+$/.test(url.pathname)) return json({ data: info(url.pathname.split("/")[3]) })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${sessionID}/model`) {
        state.models.push(await request.json())
        return new Response(null, { status: 204 })
      }
      if (/^\/api\/session\/[^/]+\/(prompt|shell|command)$/.test(url.pathname) && request.method === "POST") {
        state.native.push({ kind: url.pathname.split("/").at(-1), ...(await request.json()) })
        if (url.pathname.endsWith("/shell")) return new Response(null, { status: 204 })
        return json({ data: {} })
      }
      if (url.pathname === "/api/experimental/queue") {
        expect(request.headers.has("x-opencode-directory")).toBe(false)
        expect(request.headers.has("x-opencode-workspace")).toBe(false)
        if (request.method === "POST") {
          state.submissions.push(await request.json())
          state.entered.resolve()
          await state.gate
          if (state.fail) return new Response("Admission unavailable", { status: 503 })
          const target = state.created[state.created.length - 1]?.id
          if (target) state.snapshot = { ...state.snapshot, sessionID: target, items: [] }
          const submission = state.submissions[state.submissions.length - 1]
          if (state.receipt === "malformed") return json({ data: {} })
          return json({
            data: {
              id: state.receipt === "item" ? "wrong-admission" : submission.input.id,
              sessionID: state.receipt === "session" ? "ses_wrong_receipt" : state.snapshot.sessionID,
              payload: submission.input.payload,
              delivery: "queue",
              state: "pending",
              position: 0,
              created: 0,
            },
          })
        }
        if (request.method === "GET" && state.failRead)
          return json({ message: "Synthetic snapshot outage" }, { status: 503 })
        if (request.method === "PATCH") {
          const body = await request.json()
          state.mutations.push(body)
          state.mutationEntered.resolve()
          await state.mutationGate
          state.snapshot = {
            ...state.snapshot,
            revision: state.snapshot.revision + 1,
            paused: body.input.mutation.action === "pause" ? body.input.mutation.paused : state.snapshot.paused,
            items: state.snapshot.items.filter(
              (item) => body.input.mutation.action !== "delete" || item.id !== body.input.mutation.id,
            ),
          }
        }
        return json({ data: state.snapshot })
      }
      return undefined
    },
  })
  try {
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Demo Model"))
  } catch (error) {
    await setup[Symbol.asyncDispose]()
    throw error
  }
  return {
    ...setup,
    state,
    waitForFrame: (predicate: (frame: string) => boolean) =>
      setup.waitForFrame(
        (frame) => !frame.includes("Refreshing queue...") && !frame.includes("Updating queue...") && predicate(frame),
      ),
  }
}

test.each(["/inspect ", "/queue /inspect "])("defers restored variant-only validation for %s", async (prefix) => {
  await using setup = await fixture()
  const composer = appendToSessionPrompt(setup.state.snapshot.sessionID, emptyPrompt(), setup.renderer.widthMethod)
  if (!composer) throw new Error("missing real registered composer")
  const text = "@variant:deep"
  const mention = { start: prefix.length, end: prefix.length + text.length, text }
  composer.set({
    ...emptyPrompt(),
    text: `${prefix}${text} changes`,
    controls: [{ selection: { variant: Model.VariantID.make("deep") }, mention }],
  })
  setup.mockInput.pressEnter()
  if (prefix.startsWith("/queue")) {
    await setup.state.entered.promise
    expect(setup.state.submissions[0].input).toHaveProperty("selection", { variant: "deep" })
    expect(setup.state.submissions[0].input.payload).toMatchObject({ kind: "command", command: "inspect" })
    return
  }
  await setup.waitForFrame(() => setup.state.native.length === 1)
  expect(setup.state.native[0]).toMatchObject({ kind: "command", name: "inspect" })
  expect(setup.state.native[0]).toHaveProperty("selection", { variant: "deep" })
})

test("a restored invalid inline variant blocks admission without consuming the draft", async () => {
  await using setup = await fixture()
  const composer = appendToSessionPrompt(setup.state.snapshot.sessionID, emptyPrompt(), setup.renderer.widthMethod)
  if (!composer) throw new Error("missing real registered composer")
  const text = "@variant:gone"
  composer.set({
    ...emptyPrompt(),
    text: `${text} keep`,
    controls: [{ selection: { variant: Model.VariantID.make("gone") }, mention: { start: 0, end: text.length, text } }],
  })
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Inline model or variant unavailable"))
  expect(composer.current.text).toBe(`${text} keep`)
  expect(setup.state.native).toHaveLength(0)
  composer.set({ text: `${text} keep $sample`, pasted: [] })
  await setup.waitForFrame((frame) => frame.includes("Sample skill"))
  setup.mockInput.pressEscape()
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.native.length === 1)
  expect(setup.state.native[0]).toMatchObject({ text: `${text} keep $sample` })
  expect(setup.state.native[0]).not.toHaveProperty("skills")
  expect(setup.state.native[0]).not.toHaveProperty("selection")
})

test.each(["high", "default"])("queue shortcut encodes the saved prompt variant %s", async (variant) => {
  await using setup = await fixture()
  setup.mockInput.pressKey("F7")
  await setup.waitForFrame((frame) => frame.includes("Demo · high"))
  if (variant === "default") {
    setup.mockInput.pressKey("F7")
    await setup.waitForFrame((frame) => !frame.includes("Demo · high"))
  }
  await setup.mockInput.typeText("check")
  setup.mockInput.pressKey("x", { ctrl: true })
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.native.length === 1)
  const model = { providerID: "demo", id: "model" }
  expect(setup.state.models).toEqual([{ model: { ...model, variant } }])
  expect(setup.state.native[0]).toMatchObject({
    kind: "prompt",
    delivery: "queue",
    selection: { model, variant: variant === "default" ? null : "high" },
  })
})

test.each([false, true])("queue shortcut keeps command fallback separate from inline Default=%s", async (explicit) => {
  await using setup = await fixture()
  setup.mockInput.pressKey("F7")
  await setup.waitForFrame((frame) => frame.includes("Demo · high"))
  await setup.mockInput.typeText("/inspect check")
  if (explicit) {
    await setup.mockInput.typeText(" @variant:def")
    await setup.waitForFrame((frame) => frame.includes("@variant:default"))
    setup.mockInput.pressEnter()
    await setup.waitForFrame(() => !!setup.renderer.currentFocusedEditor?.plainText.endsWith("@variant:default "))
  }
  setup.mockInput.pressKey("x", { ctrl: true })
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.native.length === 1)
  expect(setup.state.models).toEqual([{ model: { providerID: "demo", id: "model", variant: "high" } }])
  expect(setup.state.native[0]).toMatchObject({ kind: "command", name: "inspect", delivery: "queue" })
  if (explicit) expect(setup.state.native[0]).toHaveProperty("selection", { variant: null })
  else expect(setup.state.native[0]).not.toHaveProperty("selection")
})

test.each(["", "/inspect ", "/queue /inspect "])("inline choices and selected Skill in '%s'", async (prefix) => {
  await using setup = await fixture()
  await setup.mockInput.typeText(prefix + "$sample @variant:high ")
  for (const token of ["@model:demo/model", "@variant:high", "@variant:default", "$sample"]) {
    await setup.mockInput.typeText(token.slice(0, -1))
    await setup.waitForFrame((frame) => frame.includes(token))
    setup.mockInput.pressEnter()
    await setup.waitForFrame(() => !!setup.renderer.currentFocusedEditor?.plainText.endsWith(token + " "))
  }
  expect(setup.state.native).toHaveLength(0)
  setup.mockInput.pressEnter()
  const selection = { model: { providerID: "demo", id: "model" }, variant: null }
  const text = "$sample @variant:high    $sample "
  const skills = [{ id: "sample", mention: { text: "$sample", start: text.lastIndexOf("$"), end: text.length - 1 } }]
  if (prefix.startsWith("/queue")) {
    await setup.state.entered.promise
    expect(setup.state.submissions[0].input).toMatchObject({ selection, payload: { arguments: text, skills } })
    expect(setup.state.submissions[0].input.payload).not.toHaveProperty("selection")
    return
  }
  await setup.waitForFrame(() => setup.state.native.length === 1)
  expect(setup.state.native[0]).toMatchObject({ kind: prefix ? "command" : "prompt", selection, text, skills })
})

test.each([
  [false, "session"],
  [false, "item"],
  [false, "malformed"],
  [true, "session"],
  [true, "item"],
  [true, "malformed"],
] as const)("Home=%s invalid %s Entry receipt retains the actual prompt and retry identity", async (home, receipt) => {
  await using setup = await fixture(100, home)
  setup.state.receipt = receipt
  await setup.mockInput.typeText("/queue receipt-bound draft")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Failed to queue"))
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue receipt-bound draft")
  expect(setup.state.submissions).toHaveLength(1)
  setup.state.receipt = undefined
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    () => setup.state.submissions.length === 2 && setup.renderer.currentFocusedEditor?.plainText === "",
  )
  expect(setup.state.submissions[1].input.id).toBe(setup.state.submissions[0].input.id)
  expect(setup.state.creates).toBe(Number(home))
})

test("valid Entry acknowledgement clears the prompt despite an ancillary snapshot outage", async () => {
  await using setup = await fixture()
  const gate = Promise.withResolvers<void>()
  setup.state.gate = gate.promise
  await setup.mockInput.typeText("/queue accepted despite read outage")
  setup.mockInput.pressEnter()
  await setup.state.entered.promise
  setup.state.failRead = true
  gate.resolve()
  await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "")
  expect(setup.state.submissions).toHaveLength(1)
  setup.state.failRead = false
  await setup.mockInput.typeText("/queues")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Queue manager") && frame.includes("UnexpectedStatus: 503"))
  expect(setup.state.submissions).toHaveLength(1)
})

test.each([100, 44])("rendered queue confirmation consumes Escape and action keys at width %s", async (width) => {
  await using setup = await fixture(width)
  await setup.mockInput.typeText("/queues")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Queue manager") && frame.includes("Original target"))
  await setup.mockInput.pressKey("DELETE")
  await setup.waitForFrame((frame) => frame.includes("Y confirms"))
  await setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => !frame.includes("Y confirms"))
  expect(setup.state.mutations).toHaveLength(0)
  await setup.mockInput.pressKey("DELETE")
  await setup.waitForFrame((frame) => frame.includes("Delete: Original target"))
  await setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => frame.includes("Queue manager") && !frame.includes("Y confirms"))
  await setup.mockInput.pressKey("DELETE")
  await setup.waitForFrame((frame) => frame.includes("Y confirms"))
  await setup.mockInput.pressKey("y", { ctrl: true })
  await setup.waitForFrame((frame) => !frame.includes("Y confirms"))
  expect(setup.state.mutations).toHaveLength(0)
  await setup.mockInput.pressKey("DELETE")
  await setup.waitForFrame((frame) => frame.includes("Y confirms"))
  await setup.mockInput.pressKey("y")
  await setup.waitForFrame((frame) => frame.includes("Queue manager") && !frame.includes("Original target"))
  expect(setup.state.mutations).toHaveLength(1)
  expect(setup.state.mutations[0]).toMatchObject({ input: { mutation: { action: "delete", id: "first" } } })
})

test.each(["/queue", "/queue list"])("information %s is nonmutating", async (command) => {
  await using setup = await fixture()
  await setup.mockInput.typeText(command)
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Queue information"))
  await setup.mockInput.pressKey("p")
  await setup.mockInput.pressKey("DELETE")
  await setup.mockInput.pressKey("y")
  expect(setup.state.mutations).toHaveLength(0)
  await setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Queue information"))
})

test("manager distinguishes explicit Default, omitted intent and invalid historical empty variants", async () => {
  await using setup = await fixture()
  setup.state.snapshot.items[0].payload.model.variant = "default"
  setup.state.snapshot.items.push({
    ...setup.state.snapshot.items[0],
    id: "legacy-empty",
    position: 2,
    payload: { ...setup.state.snapshot.items[0].payload, model: { providerID: "demo", id: "model", variant: "" } },
  })
  await setup.mockInput.typeText("/queues")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Queue manager") && frame.includes("Original target"))
  const frame = setup.captureCharFrame()
  expect(frame).toContain("demo/model / Default")
  expect(frame).toContain("Agent default (uncaptured)")
  expect(frame).toContain("Invalid empty variant")
})

test.each(["/queue", "/queue list", "/queues"])(
  "Home information %s retains its command without creating a Session",
  async (command) => {
    await using setup = await fixture(100, true)
    await setup.mockInput.typeText(command)
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("No session queue yet"))
    expect(setup.renderer.currentFocusedEditor?.plainText).toBe(command)
    expect(setup.state.creates).toBe(0)
  },
)

test("queue admission is singleflight, captures actual text and Default, and retains newer edits", async () => {
  await using setup = await fixture()
  const gate = Promise.withResolvers<void>()
  setup.state.gate = gate.promise
  await setup.mockInput.typeText("/queue captured")
  setup.mockInput.pressEnter()
  await setup.state.entered.promise
  setup.mockInput.pressEnter()
  await setup.mockInput.typeText(" newer")
  gate.resolve()
  await setup.waitForFrame((frame) => frame.includes("captured newer"))
  expect(setup.state.submissions).toHaveLength(1)
  expect(setup.state.submissions[0].input.payload).toMatchObject({
    kind: "prompt",
    text: "captured",
    model: { variant: "default" },
  })
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue captured newer")
})

const execution = testEffect(queueExecutionLayer)
for (const [command, saved, inline, effort] of [
  ["/queue captured", "default", undefined, "medium"],
  ["/queue captured", "high", undefined, "high"],
  ["/queue /review captured", "default", undefined, "high"],
  ["/queue /review captured", "high", undefined, "high"],
  ["/queue /review captured", "high", "default", "medium"],
  ["/queue /review captured", "default", "high", "high"],
] as const)
  execution.live(`live TUI ${command} saved ${saved}, inline ${inline ?? "absent"} executes ${effort}`, () =>
    Effect.gen(function* () {
      const captured = yield* Effect.promise(async () => {
        await using setup = await fixture()
        if (saved === "high") {
          setup.mockInput.pressKey("F7")
          await setup.waitForFrame((frame) => frame.includes("Demo · high"))
        }
        await setup.mockInput.typeText(command)
        if (inline) {
          const token = `@variant:${inline}`
          await setup.mockInput.typeText(" " + token.slice(0, -1))
          await setup.waitForFrame((frame) => frame.includes(token))
          setup.mockInput.pressEnter()
          await setup.waitForFrame(() => !!setup.renderer.currentFocusedEditor?.plainText.endsWith(token + " "))
        }
        setup.mockInput.pressEnter()
        await setup.state.entered.promise
        await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "")
        return setup.state.submissions[0].input
      })
      if (inline) expect(captured).toHaveProperty("selection", { variant: inline === "default" ? null : "high" })
      else expect(captured).not.toHaveProperty("selection")
      yield* executeCapturedQueue(captured, saved, effort)
    }),
  )

test("failed explicit admission retains draft and reuses its receipt identity", async () => {
  await using setup = await fixture()
  setup.state.fail = true
  await setup.mockInput.typeText("/queue !echo fake")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Failed to queue"))
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue !echo fake")
  setup.state.fail = false
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    () => setup.state.submissions.length === 2 && setup.renderer.currentFocusedEditor?.plainText === "",
  )
  expect(setup.state.submissions[0].input.id).toBe(setup.state.submissions[1].input.id)
  expect(setup.state.submissions[0].input.payload).toMatchObject({ kind: "shell", command: "echo fake" })
})

test("tracked multiline paste and the actual IME buffer reach admission", async () => {
  await using setup = await fixture()
  await setup.mockInput.typeText("/queue ")
  const pasted = "first line\nsecond line\nthird line\nfourth line\nfifth line\nsixth line"
  await setup.mockInput.pasteBracketedText(pasted)
  await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText.includes("[Pasted") === true)
  const editor = setup.renderer.currentFocusedEditor
  if (!(editor instanceof TextareaRenderable)) throw new Error("expected native textarea")
  editor.insertText("한")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.submissions.length === 1)
  expect(setup.state.submissions[0].input.payload.text).toBe(`${pasted} 한`)
})

test("Home retries reuse their prepared Session and admission ID", async () => {
  await using setup = await fixture(100, true)
  setup.state.fail = true
  await setup.mockInput.typeText("/queue from home")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Failed to queue"))
  expect(setup.state.creates).toBe(1)
  setup.state.fail = false
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    () => setup.state.submissions.length === 2 && setup.renderer.currentFocusedEditor?.plainText === "",
  )
  expect(setup.state.creates).toBe(1)
  expect(setup.state.submissions[0].input.id).toBe(setup.state.submissions[1].input.id)
})

test("leaving Home while creation waits fences admission and late navigation", async () => {
  await using setup = await fixture(100, true)
  const gate = Promise.withResolvers<void>()
  setup.state.createGate = gate.promise
  await setup.mockInput.typeText("/queue from old home")
  setup.mockInput.pressEnter()
  await setup.state.createEntered.promise
  setup.mockInput.pressKey("F6")
  await setup.waitForFrame((frame) => frame.includes("commands"))
  gate.resolve()
  await setup.waitForFrame(() => setup.state.creates === 1)
  await setup.renderOnce()
  expect(setup.state.submissions).toHaveLength(0)
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue from old home")
})

test.each(["p", "s", "down", "DELETE", "c", "RETURN", "escape"])(
  "armed manager consumes cancellation key %s",
  async (key) => {
    await using setup = await fixture()
    await setup.mockInput.typeText("/queues")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Queue manager") && frame.includes("Original target"))
    setup.mockInput.pressKey("DELETE")
    await setup.waitForFrame((frame) => frame.includes("Y confirms"))
    if (key === "down") setup.mockInput.pressArrow("down")
    else if (key === "escape") setup.mockInput.pressEscape()
    else setup.mockInput.pressKey(key)
    await setup.waitForFrame((frame) => frame.includes("Queue manager") && !frame.includes("Y confirms"))
    expect(setup.state.mutations).toHaveLength(0)
    setup.mockInput.pressKey("DELETE")
    await setup.waitForFrame((frame) => frame.includes("Delete: Original target"))
  },
)

test("real editor bridge acknowledges only its captured queued prompt selection", async () => {
  const previous = process.env.OPENCODE_EDITOR_SSE_PORT
  const connected = Promise.withResolvers<{ send(data: string): unknown }>()
  let selection: string | undefined
  const sockets = new Set<{ send(data: string): unknown }>()
  const bridge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return
      return new Response("fixture", { status: 400 })
    },
    websocket: {
      open(socket) {
        sockets.add(socket)
        connected.resolve(socket)
      },
      close(socket) {
        sockets.delete(socket)
      },
      message(socket, message) {
        const request = JSON.parse(String(message))
        if (request.method === "initialize") {
          socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }))
          if (selection) socket.send(selection)
        }
      },
    },
  })
  process.env.OPENCODE_EDITOR_SSE_PORT = String(bridge.port)
  try {
    await using setup = await fixture()
    await connected.promise
    const select = (filePath: string, text: string) => {
      selection = JSON.stringify({
        jsonrpc: "2.0",
        method: "selection_changed",
        params: { filePath, text, selection: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } } },
      })
      sockets.forEach((socket) => socket.send(selection ?? ""))
    }
    select(`${directory}/old.ts`, "old captured selection")
    await setup.waitForFrame((frame) => frame.includes("old.ts"))
    const gate = Promise.withResolvers<void>()
    setup.state.gate = gate.promise
    await setup.mockInput.typeText("/queue first")
    setup.mockInput.pressEnter()
    await setup.state.entered.promise
    expect(setup.state.submissions[0].input.payload.text).toContain("old captured selection")
    select(`${directory}/new.ts`, "new pending selection")
    await setup.waitForFrame((frame) => frame.includes("new.ts"))
    gate.resolve()
    await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "")
    await setup.mockInput.typeText("/queue /custom arguments")
    setup.mockInput.pressEnter()
    await setup.waitForFrame(
      () => setup.state.submissions.length === 2 && setup.renderer.currentFocusedEditor?.plainText === "",
    )
    expect(setup.state.submissions[1].input.payload.kind).toBe("command")
    await setup.mockInput.typeText("/queue third")
    setup.mockInput.pressEnter()
    await setup.waitForFrame(
      () => setup.state.submissions.length === 3 && setup.renderer.currentFocusedEditor?.plainText === "",
    )
    expect(setup.state.submissions[2].input.payload.text).toContain("new pending selection")
    await setup.mockInput.typeText("/queue fourth")
    setup.mockInput.pressEnter()
    await setup.waitForFrame(() => setup.state.submissions.length === 4)
    expect(setup.state.submissions[3].input.payload.text).toBe("fourth")
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_EDITOR_SSE_PORT
    else process.env.OPENCODE_EDITOR_SSE_PORT = previous
    await bridge.stop(true)
  }
})

test("an attachment-only edit survives late management completion", async () => {
  await using setup = await fixture()
  const gate = Promise.withResolvers<void>()
  setup.state.mutationGate = gate.promise
  await setup.mockInput.typeText("/queue stop")
  setup.mockInput.pressEnter()
  await setup.state.mutationEntered.promise
  const composer = appendToSessionPrompt(setup.state.snapshot.sessionID, emptyPrompt(), setup.renderer.widthMethod)
  if (!composer) throw new Error("missing real registered composer")
  composer.set({
    ...emptyPrompt(),
    text: "/queue stop",
    files: [{ uri: "data:text/plain;base64,Zml4dHVyZQ==", name: "late.txt" }],
  })
  gate.resolve()
  await setup.waitForFrame((frame) => frame.includes("/queue stop") && composer.current.files?.length === 1)
  await setup.waitForVisualIdle()
  expect(composer.current.files?.map((file) => file.name)).toEqual(["late.txt"])
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue stop")
})

test("mouse cancellation does not retarget an armed deletion", async () => {
  await using setup = await fixture()
  await setup.mockInput.typeText("/queues")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Queue manager") && frame.includes("Original target"))
  setup.mockInput.pressKey("DELETE")
  const frame = await setup.waitForFrame((frame) => frame.includes("Y confirms"))
  const lines = frame.split("\n")
  const row = lines.findIndex((line) => line.includes("second-target"))
  await setup.mockMouse.click(lines[row].indexOf("second-target") + 2, row)
  await setup.waitForFrame((frame) => !frame.includes("Y confirms"))
  setup.mockInput.pressKey("DELETE")
  await setup.waitForFrame((frame) => frame.includes("Delete: Original target"))
  expect(setup.state.mutations).toHaveLength(0)
})

test.each(["status", "confirmation", "padding", "row"])(
  "armed manager consumes a mouse click on %s",
  async (target) => {
    await using setup = await fixture()
    await setup.mockInput.typeText("/queues")
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Original target"))
    setup.mockInput.pressKey("DELETE")
    const armed = await setup.waitForFrame((frame) => frame.includes("Y confirms"))
    const lines = armed.split("\n")
    const label =
      target === "status"
        ? "Paused"
        : target === "confirmation"
          ? "Y confirms"
          : target === "row"
            ? "second-target"
            : "Pause affects"
    const y = lines.findIndex((line) => line.includes(label))
    const x = target === "padding" ? lines[y].indexOf(label) - 2 : lines[y].indexOf(label) + 1
    expect(y).toBeGreaterThan(-1)
    expect(x).toBeGreaterThan(-1)
    await setup.mockMouse.click(x, y)
    await setup.renderOnce()
    expect(setup.captureCharFrame()).not.toContain("Y confirms")
    setup.mockInput.pressKey("y")
    await setup.renderOnce()
    expect(setup.state.mutations).toEqual([])
    expect(setup.captureCharFrame()).toContain("Queue manager")
    setup.mockInput.pressKey("DELETE")
    await setup.waitForFrame((frame) => frame.includes("Delete: Original target"))
    setup.mockInput.pressKey("y")
    await setup.waitForFrame((frame) => !frame.includes("Original target"))
    expect(setup.state.mutations).toHaveLength(1)
    expect(setup.state.mutations[0]).toMatchObject({ input: { mutation: { action: "delete", id: "first" } } })
  },
)

test("rendered Shift reorder reconciles remote movement instead of applying stale IDs", async () => {
  await using setup = await fixture()
  setup.state.snapshot.items.push({
    ...setup.state.snapshot.items[0],
    id: "third",
    position: 2,
    payload: { ...setup.state.snapshot.items[0].payload, kind: "prompt", text: "Remote third" },
  })
  await setup.mockInput.typeText("/queues")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("3 queued"))
  setup.state.snapshot = {
    ...setup.state.snapshot,
    revision: 1,
    items: setup.state.snapshot.items.map((item) => ({
      ...item,
      position: item.id === "third" ? 0 : item.id === "first" ? 1 : 2,
    })),
  }
  await setup.mockInput.pressArrow("down", { shift: true })
  await setup.waitForFrame((frame) => frame.includes("Queue changed"))
  expect(setup.state.mutations).toEqual([])
  setup.mockInput.pressKey("DELETE")
  await setup.waitForFrame((frame) => frame.includes("Delete: Original target"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Y confirms"))
})

test("slash clear captures pending indices and cancellation retains the command", async () => {
  await using setup = await fixture()
  await setup.mockInput.typeText("/queue clear 2")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Clear reviewed queue"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => !frame.includes("Clear reviewed queue"))
  expect(setup.state.mutations).toHaveLength(0)
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue clear 2")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Clear reviewed queue"))
  setup.mockInput.pressKey("y", { shift: true })
  await setup.waitForFrame(() => setup.state.mutations.length === 1)
  expect(setup.state.mutations[0]).toMatchObject({ input: { mutation: { action: "delete", id: "second" } } })
})

test("manager clear reviews queued IDs only and preserves arrivals, steering and immutable rows", async () => {
  await using setup = await fixture()
  const first = setup.state.snapshot.items[0]
  setup.state.snapshot = {
    ...setup.state.snapshot,
    revision: 1,
    items: [
      first,
      {
        ...first,
        id: "steer",
        delivery: "steer",
        payload: { ...first.payload, kind: "prompt", text: "steering stays" },
      },
      { ...first, id: "claim", position: 2, state: "claimed" },
      { ...first, id: "uncertain", position: 3, state: "uncertain" },
    ],
  }
  await setup.mockInput.typeText("/queues")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) =>
      frame.includes("1 queued") && frame.includes("claimed (read-only)") && frame.includes("uncertain (read-only)"),
  )
  setup.mockInput.pressKey("c")
  await setup.waitForFrame((frame) => frame.includes("Y confirms"))
  setup.state.snapshot = {
    ...setup.state.snapshot,
    revision: 2,
    items: [
      ...setup.state.snapshot.items,
      { ...first, id: "arrival", position: 4, payload: { ...first.payload, kind: "prompt", text: "new arrival" } },
    ],
  }
  setup.events.emit({
    id: "evt_queue_arrival",
    created: 0,
    type: "session.queue.changed",
    data: { sessionID: setup.state.snapshot.sessionID, revision: 2 },
  })
  await setup.waitForFrame((frame) => frame.includes("2 queued"))
  setup.mockInput.pressKey("y")
  await setup.waitForFrame((frame) => frame.includes("1 queued") && !frame.includes("Y confirms"))
  expect(setup.state.snapshot.items.map((item) => item.id)).toEqual(["steer", "claim", "uncertain", "arrival"])
  expect(setup.state.mutations).toHaveLength(1)
})

test("live selection follows identity across reorder and remote removal", async () => {
  await using setup = await fixture()
  await setup.mockInput.typeText("/queues")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Queue manager") && frame.includes("Original target"))
  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => frame.includes("> !second-target"))
  const first = setup.state.snapshot.items[0]
  setup.state.snapshot = {
    ...setup.state.snapshot,
    revision: 1,
    items: [{ ...first, id: "arrival", position: -1 }, ...setup.state.snapshot.items],
  }
  setup.events.emit({
    id: "evt_queue_reorder",
    created: 0,
    type: "session.queue.changed",
    data: { sessionID: setup.state.snapshot.sessionID, revision: 1 },
  })
  await setup.waitForFrame((frame) => frame.includes("3 queued") && frame.includes("> !second-target"))
  setup.state.snapshot = {
    ...setup.state.snapshot,
    revision: 2,
    items: setup.state.snapshot.items.filter((item) => item.id !== "second"),
  }
  setup.events.emit({
    id: "evt_queue_remove",
    created: 0,
    type: "session.queue.changed",
    data: { sessionID: setup.state.snapshot.sessionID, revision: 2 },
  })
  await setup.waitForFrame((frame) => frame.includes("2 queued") && !frame.includes("second-target"))
  setup.mockInput.pressKey("DELETE")
  await setup.waitForFrame((frame) => frame.includes("Y confirms"))
  setup.mockInput.pressKey("y")
  await setup.waitForFrame(() => setup.state.mutations.length === 1)
  expect(setup.state.mutations[0]).toMatchObject({ input: { mutation: { action: "delete", id: "arrival" } } })
})

test("shell mode bypasses queue syntax and ordinary full-screen input retains native steering", async () => {
  await using setup = await fixture()
  await setup.mockInput.typeText("!/queue stop")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.native.length === 1)
  expect(setup.state.native[0]).toMatchObject({ kind: "shell", command: "/queue stop" })
  expect(setup.state.submissions).toHaveLength(0)
  await setup.waitForFrame(() => setup.renderer.currentFocusedEditor?.plainText === "")
  await setup.mockInput.typeText("ordinary input")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.native.length === 2)
  expect(setup.state.native[1]).toMatchObject({ kind: "prompt", delivery: "steer" })
  expect(setup.state.mutations).toHaveLength(0)
})

test("queue keeps an unreadable restored video in the draft and retries with its bytes", async () => {
  await using tmp = await tmpdir()
  await using setup = await fixture()
  const composer = appendToSessionPrompt(setup.state.snapshot.sessionID, emptyPrompt(), setup.renderer.widthMethod)
  if (!composer) throw new Error("missing real registered composer")
  const file = path.join(tmp.path, "clip.mp4")
  composer.set({
    ...emptyPrompt(),
    text: "/queue watch",
    files: [{ uri: pathToFileURL(file).href, path: file, name: "clip.mp4" }],
  })
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Failed to queue"))
  expect(setup.state.submissions).toHaveLength(0)
  expect(composer.current.text).toBe("/queue watch")
  expect(composer.current.files?.[0]?.path).toBe(file)
  await Bun.write(file, "fixture")
  setup.mockInput.pressEnter()
  await setup.state.entered.promise
  expect(setup.state.submissions[0].input.payload).toMatchObject({
    kind: "prompt",
    text: "watch",
    files: [{ uri: "data:video/mp4;base64,Zml4dHVyZQ==", name: "clip.mp4" }],
  })
  await setup.waitForFrame(() => composer.current.text === "")
})

test("typed command retains files while late attachment edits survive prompt acknowledgement", async () => {
  await using setup = await fixture()
  const composer = appendToSessionPrompt(setup.state.snapshot.sessionID, emptyPrompt(), setup.renderer.widthMethod)
  if (!composer) throw new Error("missing real registered composer")
  const file = { uri: "data:text/plain;base64,Zml4dHVyZQ==", name: "captured.txt" }
  composer.set({ ...emptyPrompt(), text: "/queue /custom arguments", files: [file] })
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    () => setup.state.submissions.length === 1 && setup.renderer.currentFocusedEditor?.plainText === "",
  )
  expect(setup.state.submissions[0].input.payload).toMatchObject({
    kind: "command",
    files: [file],
    arguments: "arguments",
  })
  const gate = Promise.withResolvers<void>()
  setup.state.gate = gate.promise
  composer.set({ ...emptyPrompt(), text: "/queue authored", files: [file] })
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.submissions.length === 2)
  composer.set({ ...emptyPrompt(), text: "/queue authored", files: [file, { ...file, name: "newer.txt" }] })
  gate.resolve()
  await setup.waitForVisualIdle()
  expect(setup.state.submissions[1].input.payload).toMatchObject({ kind: "prompt", text: "authored", files: [file] })
  expect(composer.current.files?.map((file) => file.name)).toEqual(["captured.txt", "newer.txt"])
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue authored")
})

test("changing Home destination between retries invalidates the prepared Session", async () => {
  await using setup = await fixture(100, true)
  setup.state.fail = true
  await setup.mockInput.typeText("/queue identical text")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Failed to queue"))
  const original = setup.state.created[0].id
  setup.mockInput.pressKey("F8")
  await setup.waitForFrame(
    (frame) => frame.includes("other-destination") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) =>
      !frame.includes("Worktrees") &&
      frame.includes("other-destination") &&
      setup.renderer.currentFocusedRenderable instanceof TextareaRenderable,
  )
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue identical text")
  setup.state.fail = false
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.submissions.length === 2)
  expect(setup.state.creates).toBe(2)
  expect(setup.state.created[1].id).not.toBe(original)
  expect(setup.state.created[1].location?.directory).toBe("/fixture/other-destination")
  expect(setup.state.submissions[0].input.id).not.toBe(setup.state.submissions[1].input.id)
})

test("narrow manager scrolls long mixed-direction content without hiding controls", async () => {
  await using setup = await fixture(44)
  const first = setup.state.snapshot.items[0]
  setup.state.snapshot = {
    ...setup.state.snapshot,
    revision: 1,
    items: Array.from({ length: 30 }, (_, index) => ({
      ...first,
      id: `long-${index}`,
      position: index,
      payload: {
        ...first.payload,
        kind: "prompt" as const,
        text: `\u05e9\u05dc\u05d5\u05dd mixed /fixture/path ${"long ".repeat(15)} end-${index}`,
      },
    })),
  }
  await setup.mockInput.typeText("/queues")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("30 queued"))
  for (let index = 0; index < 35; index++) setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => frame.includes("end-29") && frame.includes("Esc") && frame.includes("close"))
  setup.mockInput.pressKey("DELETE")
  await setup.waitForFrame((frame) => frame.includes("Y confirms"))
  setup.mockInput.pressKey("y")
  await setup.waitForFrame(() => setup.state.mutations.length === 1)
  expect(setup.state.mutations[0]).toMatchObject({ input: { mutation: { action: "delete", id: "long-29" } } })
})

test("leaving Home while admission waits prevents late successful navigation", async () => {
  await using setup = await fixture(100, true)
  const gate = Promise.withResolvers<void>()
  setup.state.gate = gate.promise
  await setup.mockInput.typeText("/queue owned by earlier home")
  setup.mockInput.pressEnter()
  await setup.state.entered.promise
  setup.mockInput.pressKey("F6")
  await setup.waitForFrame((frame) => frame.includes("commands") && !frame.includes("Queue fixture"))
  gate.resolve()
  await setup.waitForVisualIdle()
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue owned by earlier home")
  const frame = await setup.waitForFrame((frame) => frame.includes("commands"))
  expect(frame).not.toContain("Queue fixture")
  expect(setup.state.submissions).toHaveLength(1)
})

test.each(["/queue !echo synthetic", "/queue /compact"])(
  "unsupported attachment payload is rejected without native fallback: %s",
  async (text) => {
    await using setup = await fixture()
    const composer = appendToSessionPrompt(setup.state.snapshot.sessionID, emptyPrompt(), setup.renderer.widthMethod)
    if (!composer) throw new Error("missing real registered composer")
    composer.set({
      ...emptyPrompt(),
      text,
      files: [{ uri: "data:text/plain;base64,Zml4dHVyZQ==", name: "retain.txt" }],
    })
    setup.mockInput.pressEnter()
    await setup.waitForFrame((frame) => frame.includes("Invalid queue syntax"))
    expect(setup.state.submissions).toHaveLength(0)
    expect(setup.state.native).toHaveLength(0)
    expect(setup.renderer.currentFocusedEditor?.plainText).toBe(text)
    expect(composer.current.files?.[0].name).toBe("retain.txt")
  },
)

test("invalid indexed clear stays correctable and does not mutate", async () => {
  await using setup = await fixture()
  await setup.mockInput.typeText("/queue clear 9")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Invalid pending queue index"))
  expect(setup.state.mutations).toHaveLength(0)
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue clear 9")
})

test("new-copy preparation failure retains destination for the real prompt retry", async () => {
  await using setup = await fixture(100, true)
  await setup.mockInput.typeText("/queue destination must survive")
  setup.mockInput.pressKey("F8")
  await setup.waitForFrame((frame) => frame.includes("Worktrees") && frame.includes("other-destination"))
  setup.mockInput.pressKey("a", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Name worktree"))
  await setup.mockInput.typeText("queue-copy")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => !frame.includes("Name worktree"))
  setup.state.prepareFailure = true
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Creating workspace failed"))
  expect(setup.state.creates).toBe(0)
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe("/queue destination must survive")
  setup.state.prepareFailure = false
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.submissions.length === 1)
  expect(setup.state.preparations).toBe(2)
  expect(setup.state.created[0].location?.directory).toBe("/fixture/new-copy")
})

test("failed Session creation retries the same prepared copy and Session identity", async () => {
  await using setup = await fixture(100, true)
  await setup.mockInput.typeText("/queue keep prepared copy")
  setup.mockInput.pressKey("F8")
  await setup.waitForFrame((frame) => frame.includes("Worktrees") && frame.includes("other-destination"))
  setup.mockInput.pressKey("a", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Name worktree"))
  await setup.mockInput.typeText("prepared-copy")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => !frame.includes("Name worktree"))
  setup.state.createFailure = true
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Failed to queue"))
  expect(setup.state.preparations).toBe(1)
  setup.state.createFailure = false
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => setup.state.submissions.length === 1)
  expect(setup.state.preparations).toBe(1)
  expect(setup.state.created).toHaveLength(2)
  expect(setup.state.created[1].id).toBe(setup.state.created[0].id)
})
