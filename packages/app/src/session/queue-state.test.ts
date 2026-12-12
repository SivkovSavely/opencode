import { expect, test } from "bun:test"
import { Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import { createQueueProjection, pendingQueue, queuePreview, queueSnapshot } from "./queue-state"
import type { SessionQueueSnapshot } from "@opencode/client/promise"

const scope = { sessionID: "ses_queue", projectID: "project", directory: "/fixture" }

const snapshot = (revision: number, sessionID = scope.sessionID) =>
  Schema.decodeUnknownSync(SessionQueue.Snapshot)({ sessionID, revision, paused: false, blocked: false, items: [] })

test("overlapping initial read and event rereads without publishing stale data, then rejects stale mutation responses", async () => {
  const first = Promise.withResolvers<SessionQueueSnapshot>()
  const second = Promise.withResolvers<SessionQueueSnapshot>()
  const requested = Promise.withResolvers<void>()
  const seen: number[] = []
  let calls = 0

  const queue = createQueueProjection({
    scope,
    api: {
      snapshot: async () => {
        calls++

        if (calls === 2) requested.resolve()

        return calls === 1 ? first.promise : second.promise
      },
    },
    changed: (value) => seen.push(value.revision),
    failed: () => {},
  })

  const read = queue.refresh()
  queue.observe(2)
  first.resolve({ sessionID: scope.sessionID, revision: 1, paused: false, blocked: false, items: [] })
  await requested.promise
  expect(seen).toEqual([])
  second.resolve({ sessionID: scope.sessionID, revision: 2, paused: false, blocked: false, items: [] })
  await read
  queue.accept(snapshot(1))
  expect(seen).toEqual([2])
  queue.dispose()
  queue.accept(snapshot(3))
  expect(seen).toEqual([2])
})

test("queue acknowledgments reject malformed and wrong-session snapshots, but acknowledge an active empty list", () => {
  expect(() => queueSnapshot({}, scope)).toThrow()
  expect(() => queueSnapshot(snapshot(0, "ses_other"), scope)).toThrow()
  expect(queueSnapshot(snapshot(0), scope).items).toEqual([])
})

test("queue mutation acknowledgments cannot predate the revision they used", () => {
  expect(() => queueSnapshot(snapshot(1), scope, 2)).toThrow("predates")
  expect(queueSnapshot(snapshot(2), scope, 2).revision).toBe(2)
})

test("queue previews are bounded plain text and pending groups exclude immutable states", () => {
  const payload = Schema.decodeUnknownSync(SessionQueue.Payload)({
    kind: "prompt",
    agent: "build",
    model: { providerID: "fake", id: "fake" },
    text: "first\nsecond",
    files: [{ uri: "data:image/png;base64,SECRET", name: "image.png" }],
  })

  expect(queuePreview(payload)).toBe("first second image.png")
  expect(queuePreview({ ...payload, kind: "shell", command: "x".repeat(200) }).length).toBe(80)

  const entries = ["pending", "claimed", "uncertain", "delivered", "deleted"].map((state, index) =>
    Schema.decodeUnknownSync(SessionQueue.Entry)({
      id: `entry-${index}`,
      sessionID: scope.sessionID,
      state,
      delivery: "queue",
      position: index,
      created: 0,
      payload,
    }),
  )

  expect(pendingQueue({ ...snapshot(1), items: entries }, "queue").map((entry) => entry.id)).toEqual(["entry-0"])
})
