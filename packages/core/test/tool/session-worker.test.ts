import { expect, test } from "bun:test"
import { delivery, linked, observations, owned } from "../../src/tool/session-worker.js"

const parent = { id: "parent", projectID: "p", location: { directory: "/work" }, time: {} }
const child = { ...parent, id: "child", parentID: "parent", metadata: { "opencode.task.origin": '["parent","child"]' } }
const state = { active: true, job: "run", version: 12, head: null, expiresAt: 61000 }
const request = { action: "nudge" as const, job: "run", version: 12, expiresAt: 61000, text: "report findings" }

test("only status on the same live drain and running generation authorizes admission and commit", () => {
  const observe = observations()
  const live = { drain: {}, generation: { generation: 1, running: true }, caller: "parent", ...state }
  expect(observe(live, false, 1000).expiresAt).toBe(0)
  expect(observe(live, true, 1000)).toEqual(state)
  expect(delivery(request, observe(live, false, 2000), 2000)).toBe("queue")
  for (const change of [
    { drain: undefined },
    { generation: { generation: 1, running: false } },
    { generation: undefined },
  ]) {
    const stopped = { ...live, ...change }
    expect(delivery(request, observe(stopped, false, 3000), 3000)).toBeUndefined()
    expect(observe(stopped, true, 3000)).toMatchObject({ active: false, job: null, expiresAt: 0 })
  }
  for (const change of [
    { caller: "other" },
    { drain: {} },
    { generation: { generation: 2, running: true } },
    { version: 13 },
    { job: "other" },
  ]) expect(observe({ ...live, ...change }, false, 3000).expiresAt).toBe(0)
  expect(observe(live, false, 61000).expiresAt).toBe(0)
})

test("command children lack Task provenance even if they inherit a Task parent's metadata", () => {
  expect(owned(parent, { ...child, metadata: {} }, "/work")).toBe(false)
  expect(owned(parent, { ...child, id: "command" }, "/work")).toBe(false)
  expect(owned({ ...parent, id: "other" }, { ...child, parentID: "other" }, "/work")).toBe(false)
})

test("a caller cannot renew a deadline or substitute a different valid timestamp", () => {
  expect(delivery({ ...request, expiresAt: 60999 }, state, 1000)).toBeUndefined()
  expect(delivery({ ...request, expiresAt: 62000 }, state, 61000)).toBeUndefined()
})

test("a live job must match the durable running subagent and both endpoints", () => {
  const row = { id: "child", parent: "parent", child: "child", kind: "subagent", status: "running" }
  expect(linked(row, "parent", "child")).toBe(true)
  for (const change of [
    { id: "other" },
    { parent: "other" },
    { child: null },
    { kind: "shell" },
    { status: "cancelled" },
  ]) expect(linked({ ...row, ...change }, "parent", "child")).toBe(false)
})

test("only a local direct child of an open caller qualifies", () => {
  expect(owned(parent, child, "/work")).toBe(true)
  expect(owned(parent, child, "/other")).toBe(false)
  expect(owned({ ...parent, time: { archived: 0 } }, child, "/work")).toBe(false)
  for (const change of [
    { parentID: "other" },
    { id: "parent" },
    { projectID: "other" },
    { location: { directory: "/other" } },
    { location: { directory: "/work", workspaceID: "other" } },
    { time: { archived: 0 } },
  ]) expect(owned(parent, { ...child, ...change }, "/work")).toBe(false)
})

test("nudge queues while steer targets a step boundary", () => {
  expect(delivery(request, state, 1000)).toBe("queue")
  expect(delivery({ ...request, action: "steer" }, state, 1000)).toBe("steer")
})

test("a competing event, successor job, idle worker or backlog invalidates admission", () => {
  for (const change of [{ version: 13 }, { job: "new" }, { job: null }, { active: false }, { head: "pending" }]) {
    expect(delivery(request, { ...state, ...change }, 1000)).toBeUndefined()
  }
})

test("reject expired, overlong, incomplete or blank instructions", () => {
  for (const change of [{ expiresAt: 1000 }, { expiresAt: 61001 }, { text: "x".repeat(2001) }, { text: " " }]) {
    expect(delivery({ ...request, ...change }, state, 1000)).toBeUndefined()
  }
  expect(delivery({ action: "steer" }, state, 1000)).toBeUndefined()
})
