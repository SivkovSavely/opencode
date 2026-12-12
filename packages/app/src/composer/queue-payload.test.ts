import { expect, test } from "bun:test"
import { QueueCommand } from "@opencode/schema/queue-command"
import { buildQueuePayload, queueWirePayload } from "./queue-payload"
import { Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import { Skill } from "@opencode/schema/skill"
import { Session } from "@opencode/schema/session"

const selection = { agent: "build", model: { providerID: "fake", modelID: "model" }, variant: "default" }

for (const prefix of ["/queue ", ""]) {
  test(`PASS2 serialized command arguments retain session tokens, references and generated context via ${prefix || "explicit Queue"}`, async () => {
    const original = `${prefix}/review \t@Auth\n@worker $research @a.ts`
    const intent = QueueCommand.parse(prefix ? original : `/queue front ${original}`, true)!

    if (intent.type !== "enqueue") throw new Error("Expected enqueue")

    const payload = await buildQueuePayload({
      intent,
      original,
      selection,
      directory: "/fixture",
      context: prefix
        ? [
            {
              key: "context",
              type: "note",
              commentID: "context",
              origin: "fixture",
              label: "Note",
              icon: "code",
              subject: "fixture",
              comment: "captured context",
            },
          ]
        : [{ key: "context", type: "file", path: "context.ts", comment: "captured context" }],
      prompt: [
        { type: "text", content: `${prefix}/review \t`, start: 0, end: prefix.length + 9 },
        {
          type: "session",
          id: Session.ID.make("ses_0123456789abcdefghijklmnop"),
          content: "@Auth",
          start: prefix.length + 9,
          end: prefix.length + 14,
        },
        { type: "text", content: "\n", start: prefix.length + 14, end: prefix.length + 15 },
        { type: "agent", name: "worker", content: "@worker", start: prefix.length + 15, end: prefix.length + 22 },
        { type: "text", content: " ", start: prefix.length + 22, end: prefix.length + 23 },
        {
          type: "skill",
          id: Skill.ID.make("research"),
          name: Skill.Name.make("research"),
          content: "$research",
          start: prefix.length + 23,
          end: prefix.length + 32,
        },
        { type: "text", content: " ", start: prefix.length + 32, end: prefix.length + 33 },
        { type: "file", path: "a.ts", content: "@a.ts", start: prefix.length + 33, end: prefix.length + 38 },
      ],
    })

    const text = `\t@session:ses_0123456789abcdefghijklmnop\n@worker $research @a.ts\nThe user made the following comment regarding ${prefix ? "fixture" : "this file of context.ts"}: captured context`
    expect(payload).toEqual(
      Schema.decodeUnknownSync(SessionQueue.Payload)({
        kind: "command",
        agent: "build",
        model: { providerID: "fake", id: "model", variant: "default" },
        command: "review",
        arguments: text,
        agents: [
          {
            name: "worker",
            mention: { start: text.indexOf("@worker"), end: text.indexOf("@worker") + 7, text: "@worker" },
          },
        ],
        skills: [
          {
            id: "research",
            mention: { start: text.indexOf("$research"), end: text.indexOf("$research") + 9, text: "$research" },
          },
        ],
        files: [
          {
            uri: "file:///fixture/a.ts",
            name: "a.ts",
            mention: { start: text.indexOf("@a.ts"), end: text.indexOf("@a.ts") + 5, text: "@a.ts" },
          },
          ...(prefix ? [] : [{ uri: "file:///fixture/context.ts", name: "context.ts" }]),
        ],
      }),
    )
  })
}

test("PASS1 queued command captures structured skill and agent references in argument coordinates", async () => {
  const original = "/queue /review @worker $research"
  const intent = QueueCommand.parse(original, true)!

  if (intent.type !== "enqueue") throw new Error("Expected enqueue")

  const payload = await buildQueuePayload({
    intent,
    original,
    selection,
    directory: "/fixture",
    context: [],
    prompt: [
      { type: "text", content: "/queue /review ", start: 0, end: 15 },
      { type: "agent", name: "worker", content: "@worker", start: 15, end: 22 },
      { type: "text", content: " ", start: 22, end: 23 },
      {
        type: "skill",
        id: Skill.ID.make("research"),
        name: Skill.Name.make("research"),
        content: "$research",
        start: 23,
        end: 32,
      },
    ],
  })

  expect(payload).toMatchObject({
    kind: "command",
    arguments: "@worker $research",
    agents: [{ name: "worker", mention: { start: 0, end: 7, text: "@worker" } }],
    skills: [{ id: "research", mention: { start: 8, end: 17, text: "$research" } }],
  })
})

test("queued multiline named commands keep context in arguments and capture explicit default", async () => {
  const original = "/queue /review first\nsecond"
  const intent = QueueCommand.parse(original)!

  if (intent.type !== "enqueue") throw new Error("Expected enqueue")

  const payload = await buildQueuePayload({
    intent,
    original,
    selection,
    directory: "/fixture",
    prompt: [{ type: "text", content: original, start: 0, end: original.length }],
    context: [
      {
        key: "note",
        type: "note",
        commentID: "comment",
        origin: "fixture",
        label: "Note",
        icon: "code",
        subject: "fixture",
        comment: "captured note",
      },
    ],
  })

  expect(payload).toMatchObject({
    kind: "command",
    command: "review",
    model: { id: "model", providerID: "fake", variant: "default" },
  })

  if (payload.kind !== "command") throw new Error("Expected command")
  expect(payload.arguments).toStartWith("first\nsecond")
  expect(payload.arguments).toContain("captured note")
})

test("queue prefix rebases structured mentions and resolves image bytes into durable data URLs", async () => {
  const original = "/queue read @file"
  const intent = QueueCommand.parse(original, true)!

  if (intent.type !== "enqueue") throw new Error("Expected enqueue")

  const payload = await buildQueuePayload({
    intent,
    original,
    selection,
    directory: "/fixture",
    context: [],
    prompt: [
      { type: "text", content: "/queue read ", start: 0, end: 12 },
      {
        type: "file",
        content: "@file",
        path: "a.ts",
        start: 12,
        end: 17,
        selection: { startLine: 2, startChar: 0, endLine: 3, endChar: 0 },
      },
      {
        type: "image",
        id: "img",
        filename: "a.png",
        mime: "image/png",
        blob: { id: "data:image/png;base64,YQ==", url: "data:image/png;base64,YQ==" },
      },
    ],
  })

  if (payload.kind !== "prompt") throw new Error("Expected prompt")
  expect(payload.text).toBe("read @file")
  expect(payload.files?.[0]).toMatchObject({
    uri: "file:///fixture/a.ts?start=2&end=3",
    mention: { start: 5, end: 10, text: "@file" },
  })
  expect(payload.files?.[1]).toMatchObject({ uri: "data:image/png;base64,YQ==", name: "a.png" })
})

test("the SDK queue boundary preserves structured output, tools, system and subtask intent", () => {
  const payload = Schema.decodeUnknownSync(SessionQueue.Payload)({
    kind: "prompt",
    text: "authored input",
    agent: "build",
    model: { providerID: "fake", id: "model", variant: "default" },
    system: "captured system",
    tools: { read: true, bash: false },
    format: {
      type: "json_schema",
      retryCount: 2,
      schema: { type: "object", required: ["answer"], properties: { answer: { enum: ["yes", "no"] } } },
    },
    subtasks: [
      {
        agent: "explore",
        prompt: "captured task",
        description: "Inspect fixture",
        model: { providerID: "fake", id: "child" },
        files: [{ uri: "data:text/plain;base64,YQ==", name: "task.txt" }],
        agents: [{ name: "worker" }],
        skills: [{ id: "research" }],
      },
    ],
  })

  expect(JSON.stringify(queueWirePayload(payload))).toBe(JSON.stringify(payload))
})
