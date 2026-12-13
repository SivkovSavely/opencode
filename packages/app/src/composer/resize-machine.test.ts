import { expect, test } from "bun:test"
import { clampHeight, idle, transition } from "./resize-machine"

const draft = { type: "start", category: "draft", pointer: 1, y: 200, height: 100, max: 300 } as const

const move = { type: "move", pointer: 1, y: 170 } as const

test("draft expands around its center, with independent caps and no commit on return", () => {
  const start = transition(idle, draft).state
  const drag = transition(start, move).state
  expect(drag).toMatchObject({ height: 160 })
  expect(clampHeight(160, 120)).toBe(120)
  expect(clampHeight(160.7, 300)).toBe(161)
  expect(transition(drag, { ...move, type: "release", y: 200 })).toEqual({ state: idle })
  expect(transition(drag, { type: "cancel", pointer: 1 })).toEqual({ state: idle })
})

test("dragging up from a local ceiling preserves the larger preference and peer preview", () => {
  const max = 142
  const start = transition(idle, { ...draft, category: "session", height: clampHeight(300, max), max, limit: 4096 }).state
  const drag = transition(start, { ...move, y: 190 }).state
  expect(transition(drag, { ...move, type: "release", y: 190 })).toEqual({ state: idle })
  expect(drag).toBe(start)
  expect(transition(drag, { ...move, type: "release", y: 210 }).commit).toBe(132)
})

test("shrinking the panel during a drag limits display but not the requested height", () => {
  const drag = transition(transition(idle, draft).state, move).state
  const result = transition(drag, { ...move, type: "release", y: 199 })
  expect(result.commit).toBe(102)
  expect(clampHeight(result.commit!, 80)).toBe(80)
  expect(clampHeight(result.commit!, 300)).toBe(102)
})

test("a superseding session drag ignores stale events and commits its final position once", () => {
  const first = transition(transition(idle, draft).state, move).state
  const second = transition(first, { ...draft, category: "session", pointer: 2 }).state
  expect(transition(second, { type: "cancel", pointer: 1 }).state).toBe(second)
  expect(transition(second, { ...move, type: "release" }).state).toBe(second)
  const drag = transition(second, { ...move, pointer: 2 }).state
  expect(drag).toMatchObject({ height: 130 })
  const release = { ...move, type: "release", pointer: 2, y: 400 } as const
  const result = transition(drag, release)
  expect(result).toEqual({ state: idle, commit: 60 })
  expect(transition(result.state, release)).toEqual({ state: idle })
})
