import { expect, test } from "bun:test"
import { QueueCommand } from "./queue-command.js"

test.each([
  ["/queue", false, { type: "list" }],
  ["/queue list", false, { type: "list" }],
  ["/queues", false, { type: "manage" }],
  ["/queue stop", false, { type: "stop" }],
  ["/queue clear 1 3 3", false, { type: "clear", indices: [1, 3] }],
  ["/queue start", true, { type: "enqueue", kind: "prompt", body: "start", front: false }],
  ["/queue front start", false, { type: "enqueue", kind: "prompt", body: "start", front: true }],
  ["alpha\nbeta /queue front", false, { type: "enqueue", kind: "prompt", body: "alpha\nbeta", front: true }],
  ["/queue alpha /queue front", false, { type: "enqueue", kind: "prompt", body: "alpha /queue front", front: false }],
  ["/queue !pwd", false, { type: "enqueue", kind: "shell", body: "!pwd", command: "pwd", front: false }],
  ["/queue /compact", false, { type: "enqueue", kind: "compact", body: "/compact", front: false }],
  [
    "/queue /review one\ntwo",
    false,
    {
      type: "enqueue",
      kind: "command",
      body: "/review one\ntwo",
      command: "review",
      arguments: "one\ntwo",
      front: false,
    },
  ],
] as const)("parses %s with attachments=%s", (text, attachments, expected) => {
  expect(QueueCommand.parse(text, attachments)).toEqual(expected)
})

test.each([
  "/queue clear 0",
  "/queue clear -1",
  "/queue clear 1.5",
  "/queue clear 9007199254740992",
  "/queue front",
  "/queues extra",
])("rejects %s", (text) => {
  expect(QueueCommand.parse(text)?.type).toBe("error")
})

test("case sensitive and preserves authored whitespace", () => {
  expect(QueueCommand.parse("/Queue abc")).toBeUndefined()
  expect(QueueCommand.parse("/queue a  b\nc")).toMatchObject({ body: "a  b\nc" })
  expect(QueueCommand.parse("/queue", true)).toMatchObject({ kind: "prompt", body: "" })
})
