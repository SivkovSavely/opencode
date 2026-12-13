import { expect, test } from "bun:test"
import { allocateWidths, transition, type StripRow, type StripState } from "./tab-strip-machine"

test("caps only the longest rows together and scrolls below individual floors", () => {
  const rows = [100, 200, 300].map((width, i) => ({ width, min: i ? 28 : 80 }))
  expect(allocateWidths(rows, 460)).toEqual([100, 180, 180])
  expect(allocateWidths(rows, 700)).toEqual([100, 200, 300])
  expect(allocateWidths(rows, 150)).toEqual([80, 35, 35])
  expect(allocateWidths(rows, 90)).toEqual([80, 28, 28])
})

const rows: StripRow[] = [
  { key: "a" },
  { key: "g", header: true },
  { key: "b", group: "g" },
  { key: "empty", header: true },
  { key: "closed", header: true, collapsed: true },
]

function press(key: string) {
  return transition({ type: "idle" }, { type: "press", key, rows, at: 0, version: "1" }).state
}

function move(state: StripState, at: number) {
  return transition(state, { type: "move", at, slots: rows.map((_, i) => ({ start: i * 30, end: i * 30 + 28 })) }).state
}

test("first move joins an empty group, reversal uses projected slots and release commits once", () => {
  const held = move(press("a"), 105)

  if (held.type !== "dragging") throw new Error("inactive")
  expect(held.rows[3]).toEqual({ key: "a", group: "empty" })
  const back = move(held, 34)
  const drop = transition(back, { type: "release", version: "1" })
  expect(drop.move).toEqual({ key: "a", before: "b", group: "g" })
  expect(transition(drop.state, { type: "release", version: "1" }).move).toBeUndefined()
})

test("collapsed headers reject membership and whole blocks cannot split or nest", () => {
  const held = move(press("g"), 135)

  if (held.type !== "dragging") throw new Error("inactive")
  expect(held.rows.map((row) => row.key)).toEqual(["a", "empty", "closed", "g", "b"])
  const drop = transition(move(press("b"), 140), { type: "release", version: "1" })
  expect(drop.move).toEqual({ key: "b", group: undefined, before: undefined })
})

test("cancellation and real edits never write back a preview", () => {
  const held = move(press("b"), -10)
  expect(transition(held, { type: "release", version: "2" }).move).toBeUndefined()
  const cancelled = transition(held, { type: "cancel" })
  expect(transition(cancelled.state, { type: "release", version: "1" }).move).toBeUndefined()
})
