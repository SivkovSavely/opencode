import { expect, test } from "bun:test"
import type { JsonValue, SessionQueuePayload } from "@opencode/client/promise"
import { createApiForServer } from "@/runtime/server/api"
import { importQueueFollowups } from "./queue-import"

const scope = { sessionID: "ses_legacy", projectID: "global", directory: "/fixture" }

function fixture(prompt: JsonValue[], selection?: JsonValue, failedCatalog = false, other?: JsonValue) {
  const original = JSON.stringify({
    items: {
      ses_other: other,
      [scope.sessionID]: [
        {
          id: "old",
          sessionID: scope.sessionID,
          sessionDirectory: scope.directory,
          agent: "build",
          model: { providerID: "base", modelID: "base" },
          variant: "base-variant",
          prompt,
          context: [],
          selection,
        },
      ],
    },
    edit: { retained: "source bytes" },
  })

  let raw = original
  const submitted: SessionQueuePayload[] = []

  const api = createApiForServer({
    server: { url: "http://fixture.invalid" },
    fetch: Object.assign(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(url)).pathname

        if (path === "/api/command")
          return failedCatalog
            ? Response.json({ message: "Catalog unavailable" }, { status: 503 })
            : Response.json({ data: [{ name: "review" }, { name: "research" }] })

        if (path === "/api/skill")
          return Response.json({
            data: [
              { id: "skill_catalog_identity", name: "research", path: "/fixture/research/SKILL.md", content: "fixture" },
            ],
          })

        if (path !== "/api/experimental/queue") throw new Error(`Unexpected path ${path}`)
        const body = JSON.parse(String(init?.body))
        submitted.push(body.input.payload)

        return Response.json({
          data: { ...body.input, sessionID: scope.sessionID, state: "pending", position: 0, created: 0 },
        })
      },
      { preconnect: () => {} },
    ),
  })

  return {
    original,
    submitted,
    raw: () => raw,
    run: () =>
      importQueueFollowups({
        api,
        scope,
        key: "followup.v1",
        source: {
          getItem: () => raw,
          setItem: (_key, value) => {
            raw = value
          },
          removeItem: () => {},
        },
      }),
  }
}

test("actual V1 separate selection overrides base model and preserves explicit default", async () => {
  const state = fixture([{ type: "text", content: "authored", start: 0, end: 8 }], {
    model: { providerID: "selected", modelID: "selected" },
    variant: "default",
  })

  await state.run()
  expect(state.submitted[0]).toMatchObject({ model: { providerID: "selected", id: "selected", variant: "default" } })
})

for (const content of ["$research", "/research"])
  test("actual V1 skill without id maps uniquely through the native catalog and keeps its range", async () => {
    const state = fixture([{ type: "skill", name: "research", content, start: 0, end: 9 }])
    await state.run()
    expect(state.submitted[0]).toMatchObject({
      kind: "prompt",
      skills: [{ id: "skill_catalog_identity", mention: { start: 0, end: 9, text: content } }],
    })
  })

test("actual V1 command selection and multiline arguments remain explicit", async () => {
  const state = fixture([{ type: "text", content: "/review  first\n second", start: 0, end: 22 }], {
    model: { providerID: "selected", modelID: "selected" },
    variant: "default",
  })

  await state.run()
  expect(state.submitted[0]).toMatchObject({
    kind: "command",
    command: "review",
    arguments: " first\n second",
    selection: { model: { providerID: "selected", id: "selected" }, variant: "default" },
  })
})

test("PASS1 actual V1 command keeps agent and ID-less skill chips despite a colliding skill command", async () => {
  const state = fixture([
    { type: "text", content: "/review ", start: 0, end: 8 },
    { type: "agent", name: "worker", content: "@worker", start: 8, end: 15 },
    { type: "text", content: " ", start: 15, end: 16 },
    { type: "skill", name: "research", content: "$research", start: 16, end: 25 },
  ])

  await state.run()
  expect(state.submitted[0]).toMatchObject({
    kind: "command",
    arguments: "@worker $research",
    agents: [{ name: "worker", mention: { start: 0, end: 7, text: "@worker" } }],
    skills: [{ id: "skill_catalog_identity", mention: { start: 8, end: 17, text: "$research" } }],
  })
  expect(JSON.parse(state.raw()).items[scope.sessionID]).toEqual([])
})

test("a failed command catalog cannot acknowledge a named command as an ordinary prompt", async () => {
  const state = fixture([{ type: "text", content: "/review authored", start: 0, end: 16 }], undefined, true)
  await expect(state.run()).rejects.toThrow()
  expect(state.submitted).toEqual([])
  expect(state.raw()).toBe(state.original)
})

test("PASS2 legacy command serializes session titles before rebasing catalog skills and agents", async () => {
  const prefix = " \t/review \t"

  const state = fixture([
    { type: "text", content: prefix, start: 0, end: prefix.length },
    {
      type: "session",
      id: "ses_0123456789abcdefghijklmnop",
      content: "@Auth",
      start: prefix.length,
      end: prefix.length + 5,
    },
    { type: "text", content: "\n", start: prefix.length + 5, end: prefix.length + 6 },
    { type: "skill", name: "research", content: "/research", start: prefix.length + 6, end: prefix.length + 15 },
    { type: "text", content: " ", start: prefix.length + 15, end: prefix.length + 16 },
    { type: "agent", name: "worker", content: "@worker", start: prefix.length + 16, end: prefix.length + 23 },
  ])

  await state.run()
  const text = "\t@session:ses_0123456789abcdefghijklmnop\n/research @worker"
  expect(state.submitted[0]).toMatchObject({
    kind: "command",
    command: "review",
    arguments: text,
    skills: [
      {
        id: "skill_catalog_identity",
        mention: { start: text.indexOf("/research"), end: text.indexOf("/research") + 9, text: "/research" },
      },
    ],
    agents: [
      {
        name: "worker",
        mention: { start: text.indexOf("@worker"), end: text.indexOf("@worker") + 7, text: "@worker" },
      },
    ],
  })
  expect(JSON.parse(state.raw()).items[scope.sessionID]).toEqual([])
})

for (const prompt of [
  [{ type: "skill", name: "missing", content: "$missing", start: 0, end: 8 }],
  [{ type: "text", content: "hello", start: 0, end: 5 }],
])
  test("unmappable legacy intent is not admitted or rewritten", async () => {
    const state = fixture(prompt, { futureControl: "must survive" })
    await expect(state.run()).rejects.toThrow()
    expect(state.submitted).toEqual([])
    expect(state.raw()).toBe(state.original)
  })

test("a missing legacy skill catalog identity retains the original item", async () => {
  const state = fixture([{ type: "skill", name: "missing", content: "$missing", start: 0, end: 8 }])
  await expect(state.run()).rejects.toThrow("Legacy skill cannot be mapped uniquely")
  expect(state.submitted).toEqual([])
  expect(state.raw()).toBe(state.original)
})

test("malformed legacy items for another session do not block or change this session's import", async () => {
  const other = { unknown: "keep these bytes" }
  const state = fixture([{ type: "text", content: "keep", start: 0, end: 4 }], undefined, false, other)
  await state.run()
  expect(state.submitted).toMatchObject([{ kind: "prompt", text: "keep" }])
  expect(JSON.parse(state.raw()).items).toEqual({ ses_other: other, [scope.sessionID]: [] })
})

test("legacy compact cannot silently discard an attachment", async () => {
  const state = fixture([
    { type: "text", content: "/compact", start: 0, end: 8 },
    { type: "image", id: "image", filename: "image.png", mime: "image/png", dataUrl: "data:image/png;base64,aGVsbG8=" },
  ])

  await expect(state.run()).rejects.toThrow("queue.unsupported")
  expect(state.submitted).toEqual([])
  expect(state.raw()).toBe(state.original)
})
