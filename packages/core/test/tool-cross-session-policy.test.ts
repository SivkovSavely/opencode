import { expect, test } from "bun:test"
import { boundedMessageID, preview, requests } from "../src/tool/plugin/session-control-policy.js"

test("read cursors and worker heads reject oversized message IDs instead of clipping them", () => {
  const id = "msg_" + "x".repeat(252)
  expect(boundedMessageID(id)).toBe(true)
  expect(boundedMessageID(id + "x")).toBe(false)
})

test("a cancellation retry never stops replacement work, even while the first result is unknown", () => {
  const reserve = requests<string>()
  const first = reserve("owner", "r", "cancel:a")
  expect(first.type).toBe("new")
  expect(reserve("owner", "r", "cancel:a").type).toBe("uncertain")
  expect(reserve("owner", "r", "cancel:b").type).toBe("conflict")
  expect(reserve("other", "r", "cancel:a").type).toBe("new")
  if (first.type !== "new") throw new Error("missing reservation")
  first.complete("not-active")
  expect(reserve("owner", "r", "cancel:a")).toEqual({ type: "retry", result: "not-active" })
})

test("assistant previews exclude private parts and cap the combined text", () => {
  const parts = [
    { type: "reasoning", text: "private" },
    { type: "tool", text: "secret" },
    { type: "text", text: "a".repeat(500) },
    { type: "text", text: "b".repeat(500) },
  ]
  expect(preview(parts)).toBe("a".repeat(500) + "b".repeat(12))
  expect(preview(parts.slice(0, 2))).toBe("")
})
