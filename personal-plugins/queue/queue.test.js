import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { registerHooks } from "node:module"
import { store } from "./solid.fixture.js"

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== "solid-js") return next(name, context)
    return { shortCircuit: true, url: new URL("./solid.fixture.js", import.meta.url).href }
  },
})
const { default: plugin } = await import("personal-queue/tui")
hooks.deregister()

function fixture(list, answers = [], writes = {}) {
  const views = []
  const route = store({ type: "session", sessionID: "a" })
  const record = (view) => {
    views.push(view)
    return answers.shift()
  }
  const commands = []
  const current = mock.fn(() => route)
  const dispose = plugin.setup({
    keymap: { layer: (build) => commands.push(...build().commands) },
    ui: { router: { current }, dialog: { alert: record, select: record, confirm: record } },
    client: { session: { inbox: { list, ...writes } } },
  })
  return { command: commands[0], manage: commands.find(c => c.slash.name === "queues"), route, views, dispose, current }
}

test("unload stops observing route changes", () => {
  const f = fixture(async () => [])
  const initial = f.current.mock.callCount()
  f.route.sessionID = "b"
  const active = f.current.mock.callCount()
  assert.ok(active > initial)
  f.dispose()
  f.route.sessionID = "a"
  assert.equal(f.current.mock.callCount(), active)
})

const prompt = { id: "b", type: "user", sessionID: "a", delivery: "queue", payload: { text: "same" } }

test("A -> B -> A during pre-write read invalidates confirmed cancellation", async () => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const writes = []
  let reads = 0
  const f = fixture(async () => {
    if (++reads !== 2) return [prompt]
    started.resolve()
    return pending.promise
  }, ["b", "cancel", true], { cancel: input => writes.push(input) })
  const run = f.manage.run()
  await started.promise
  f.route.sessionID = "b"
  f.route.sessionID = "a"
  pending.resolve([prompt])
  await run
  assert.deepEqual(writes, [])
  assert.equal(reads, 2)
  assert.equal(f.views.length, 3)
})

for (const delivery of ["steer", "queue"]) {
  test(`manage converts by ID to ${delivery} between fresh reads`, async () => {
    const calls = []
    const row = { ...prompt, delivery: delivery === "queue" ? "steer" : "queue" }
    const f = fixture(async ({ sessionID }) => {
      calls.push(sessionID)
      if (calls.length === 4) return [{ ...row, delivery }]
      return [{ ...row, id: "z" }, { ...row, id: "x", type: "synthetic" }, row]
    }, ["b", delivery], { update: async input => calls.push(input) })
    assert.ok(f.manage)
    await f.manage.run()
    assert.deepEqual(f.views[0].options.map(o => o.value), ["z", "b"])
    assert.deepEqual(f.views[1].options.map(o => o.value), [delivery, "cancel"])
    assert.deepEqual(calls, ["a", "a", { sessionID: "a", inboxID: "b", delivery }, "a"])
    assert.equal(f.views[2].options[0].title, `[${delivery}] same`)
  })
}

test("only confirmed cancellation writes once and refreshes on lost response", async () => {
  for (const answer of [false, undefined, true]) {
    const calls = []
    const f = fixture(async () => {
      calls.push("read")
      return calls.length === 4 ? [] : [prompt]
    }, ["b", "cancel", answer], { cancel: async input => {
      calls.push(input)
      throw Error("private")
    } })
    assert.ok(f.manage)
    await f.manage.run()
    assert.match(f.views[2].message, /same/)
    assert.deepEqual(calls, answer ? ["read", "read", { sessionID: "a", inboxID: "b" }, "read"] : ["read"])
    if (answer) assert.match(f.views[3].message, /unknown/i)
  }
})

test("changed identity, switch or disposal during recheck prevents mutation", async () => {
  for (const reason of ["changed", "switch", "dispose"]) {
    let reads = 0
    const writes = []
    const f = fixture(async () => {
      if (++reads === 1) return [prompt]
      if (reason === "switch") f.route.sessionID = "other"
      if (reason === "dispose") f.dispose()
      return reason === "changed" ? [{ ...prompt, payload: { text: "different" } }] : [prompt]
    }, ["b", "steer"], { update: input => writes.push(input) })
    assert.ok(f.manage)
    await f.manage.run()
    assert.equal(reads, 2)
    assert.deepEqual(writes, [])
    assert.equal(f.views.length, reason === "changed" ? 3 : 2)
  }
})

test("slash and palette list native IDs in response order without changing rows", async () => {
  const item = { sessionID: "a", type: "user", payload: { text: "same\n\x1b preview" } }
  const rows = Object.freeze([
    Object.freeze({ ...item, id: "z", delivery: "queue" }),
    Object.freeze({ ...item, id: "b", delivery: "steer" }),
  ])
  const f = fixture(async (input) => {
    assert.deepEqual(input, { sessionID: "a" })
    return rows
  })
  assert.equal(f.command.slash.name, "queue")
  assert.equal(f.command.palette, true)
  await f.command.run()
  assert.deepEqual(f.views[0].options, [
    { value: "z", title: "[queue] same preview" },
    { value: "b", title: "[steer] same preview" },
  ])
})

test("bounded previews and control labels omit metadata", async () => {
  const f = fixture(async () => ["synthetic", "compaction", "move"].map((type) => ({
    type, id: type, sessionID: "a", delivery: "queue",
    payload: type === "synthetic" ? { text: "x".repeat(500) } : { metadata: "private" },
  })))
  await f.command.run()
  const titles = f.views[0].options.map((row) => row.title)
  assert.match(titles[0], /^\[queue\] x{1,100}\.\.\.$/)
  assert.deepEqual(titles.slice(1), ["[queue] compaction", "[queue] move"])
})

test("home, empty and failed reads are distinct", async () => {
  let calls = 0
  const f = fixture(async () => {
    if (++calls === 1) return []
    throw Error("private")
  })
  f.route.type = "home"
  await f.command.run()
  assert.equal(calls, 0)
  f.route.type = "session"
  await f.command.run()
  await f.command.run()
  assert.deepEqual(f.views.map((view) => view.message), ["Open a session first.", "No pending items.", "Could not load pending items."])
})

test("discard late successes and failures after switching, reopening or unloading", async () => {
  const pending = Promise.withResolvers()
  const f = fixture(() => pending.promise)
  const first = f.command.run()
  f.route.sessionID = "b"
  pending.resolve([])
  await first
  assert.deepEqual(f.views, [])
  const slow = Promise.withResolvers()
  let calls = 0
  const g = fixture(async () => ++calls === 1 ? slow.promise : [])
  const older = g.command.run()
  await g.command.run()
  slow.reject(Error("late"))
  await older
  const last = g.command.run()
  g.dispose()
  await last
  assert.equal(g.views.length, 1)
  assert.equal(g.views[0].message, "No pending items.")
})
