import assert from "node:assert/strict"
import test from "node:test"
import plugin from "personal-queue/tui"

function fixture(list) {
  const views = []
  const route = { type: "session", sessionID: "a" }
  const record = (view) => views.push(view)
  const commands = []
  const dispose = plugin.setup({
    keymap: { layer: (build) => commands.push(...build().commands) },
    ui: { router: { current: () => route }, dialog: { alert: record, select: record } },
    client: { session: { inbox: { list } } },
  })
  return { command: commands[0], route, views, dispose }
}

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
