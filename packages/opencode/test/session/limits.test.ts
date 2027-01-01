import { expect, test } from "bun:test"
import { SessionID } from "@/session/schema"
import { SessionLimits } from "@/session/limits"

const rule = {
  id: "time",
  field: "deadline",
  op: "gte",
  value: 1,
  mode: "immediate",
  queue: true,
  scheduled: false,
  manual: false,
  paused: false,
  rearm: false,
} as const
test("deadline interrupts once, preserves independent gates and releases on pause", async () => {
  const id = SessionID.descending()
  const hit = Promise.withResolvers<void>()
  const watch = SessionLimits.watch(id, () => hit.resolve())
  try {
    SessionLimits.set(id, [{ ...rule, value: Date.now() + 50 }])
    await hit.promise
    expect(watch.stop()).toBe(true)
    expect(SessionLimits.blocked(id, "queue")).toBe(true)
    expect(SessionLimits.blocked(id, "scheduled")).toBe(false)
    const next = SessionLimits.watch(id, () => {
      throw Error("repeated")
    })
    expect(next.stop()).toBe(false)
    next.close()
    SessionLimits.set(id, [{ ...rule, paused: true }])
    expect(SessionLimits.blocked(id, "queue")).toBe(false)
  } finally {
    watch.close()
    SessionLimits.set(id, [])
  }
})
test("graceful stop does not interrupt work", () => {
  const id = SessionID.descending()
  const watch = SessionLimits.watch(id, () => {
    throw Error("interrupted")
  })
  try {
    SessionLimits.set(id, [{ ...rule, mode: "graceful" }])
    expect(watch.stop()).toBe(true)
  } finally {
    watch.close()
    SessionLimits.set(id, [])
  }
})
test("range boundaries and unknown readings", () => {
  for (const [op, expected] of [
    ["inside", true],
    ["between", false],
    ["outside", false],
    ["beyond", true],
    ["eq", true],
    ["ne", false],
    ["gt", false],
    ["lt", false],
    ["gte", true],
    ["lte", true],
  ] as const) {
    const r = { ...rule, op, upper: 5 }
    expect(SessionLimits.matches(r, 1)).toBe(expected)
    expect(SessionLimits.matches(r, undefined)).toBe(false)
  }
})
