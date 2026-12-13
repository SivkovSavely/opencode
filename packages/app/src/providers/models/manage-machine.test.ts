import { expect, test } from "bun:test"
import { transition } from "./manage-machine"

const ids = ["a", "b", "c"]

const idle = { type: "idle" } as const

const start = () => transition(idle, { type: "press", id: "a", pointer: 1 }).state

const drop = () => transition(start(), { type: "release", pointer: 1, target: "c" }).state

test("moves one place without wrapping the first or last handle", () => {
  expect(transition(idle, { type: "step", ids, id: "a", offset: -1 }).order).toBeUndefined()
  expect(transition(idle, { type: "step", ids, id: "c", offset: 1 }).order).toBeUndefined()
  expect(transition(idle, { type: "step", ids, id: "b", offset: -1 }).order).toEqual(["b", "a", "c"])
})

test("only the captured release target moves the provider, using current order", () => {
  const drag = start()
  expect(transition(drag, { type: "release", pointer: 2, target: "b" }).state).toBe(drag)
  expect(transition(drag, { type: "release", pointer: 1 }).state).toEqual(idle)
  expect(transition(drop(), { type: "frame", ids: ["a", "c", "b"] }).order).toEqual(["c", "a", "b"])
})

test("no deferred write after filtering, disconnect, escape or disposal", () => {
  for (const current of [[], ["a", "b"], ["b", "c"]]) {
    expect(transition(drop(), { type: "frame", ids: current }).order).toBeUndefined()
  }

  for (const state of [start(), drop()]) {
    const cancelled = transition(state, { type: "cancel" }).state
    const late = transition(cancelled, { type: "release", target: "b", pointer: 1 })
    expect(transition(late.state, { type: "frame", ids }).order).toBeUndefined()
  }
})
