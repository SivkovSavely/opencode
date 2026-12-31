import assert from "node:assert/strict"
import test from "node:test"
import plugin from "personal-retry-now/tui"
import { Definition } from "./rpc.js"

test("release requires only the Core session prefix", () => {
  const { sessionID } = Definition.methods.release.input.properties
  assert.equal(sessionID.type, "string")
  const pattern = new RegExp(sessionID.pattern)
  assert.match("ses", pattern)
  assert.match("ses.test", pattern)
  assert.doesNotMatch("xses_a", pattern)
})

test("release declares integers without TUI minimums", () => {
  const { attempt, at } = Definition.methods.release.input.properties
  assert.deepEqual(attempt, { type: "integer" })
  assert.deepEqual(at, { type: "integer" })
})

function fixture(accepted = true) {
  const route = { type: "session", sessionID: "ses_a" }
  const location = { directory: "/repo", workspaceID: "ws_a" }
  const messages = [1, 2].map(attempt => ({
    type: "assistant", id: `m${attempt}`, time: {}, retry: { attempt, at: 4000000000000, error: {} },
  }))
  const calls = []
  const notices = []
  let command
  const dispose = plugin.setup({
    location,
    ui: { router: { current: () => route }, toast: { show: notice => notices.push(notice.message) } },
    data: { session: { message: { list: id => id === "ses_a" ? messages : [] } } },
    keymap: { layer: layer => { command = layer().commands[0] } },
    client: { rpc: definition => ({ release: async (input, options) => {
      calls.push([definition.id, input, options])
      if (accepted === undefined || accepted === null) throw Error("offline")
      return { accepted }
    } }) },
  })
  assert.equal(command?.slash.name, "retry-now")
  return { run: command.run, dispose, route, location, messages, calls, notices }
}

test("releases only the latest delay at the current location", async () => {
  const f = fixture()
  await f.run()
  assert.deepEqual(f.calls, [["retry-now", { sessionID: "ses_a", attempt: 2, at: 4000000000000 },
    { location: { directory: "/repo", workspaceID: "ws_a" } }]])
  assert.match(f.notices[0], /released/i)
})

test("forwards a scheduled retry after partial output failed", async () => {
  const f = fixture()
  Object.assign(f.messages[1], {
    content: [{ type: "text", text: "partial" }],
    time: { completed: 1 },
    error: { message: "Stream interrupted" },
    finish: "error",
  })
  await f.run()
  assert.deepEqual(f.calls.map(call => call[1]), [{ sessionID: "ses_a", attempt: 2, at: 4000000000000 }])
  assert.match(f.notices[0], /released/i)
})

test("lets the server decide expiry when the client clock is ahead", async () => {
  const f = fixture()
  const at = Date.now() - 30000
  f.messages[1].retry.at = at
  await f.run()
  assert.deepEqual(f.calls.map(call => call[1]), [{ sessionID: "ses_a", attempt: 2, at }])
  assert.match(f.notices[0], /released/i)
})

test("forwards the first attempt with a zero deadline", async () => {
  const f = fixture()
  f.messages[1].retry = { attempt: 1, at: 0 }
  await f.run()
  assert.deepEqual(f.calls.map(call => call[1]), [{ sessionID: "ses_a", attempt: 1, at: 0 }])
})

test("never falls back to a historical retry", async () => {
  for (const change of [
    { retry: { attempt: 0, at: 1 } }, { retry: { attempt: -1, at: 1 } },
    { retry: undefined }, { type: "user" }, { retry: { attempt: 1, at: -1 } },
    { retry: { attempt: 1, at: 1.5 } }, { retry: { attempt: 1.5, at: 4000000000000 } },
  ]) {
    const f = fixture()
    Object.assign(f.messages[1], change)
    await f.run()
    assert.deepEqual(f.calls, [])
  }
})

test("ignores stale feedback after navigation, replacement or disposal", async () => {
  for (const change of [f => f.route.sessionID = "ses_b", f => f.location.workspaceID = "ws_b",
    f => f.messages[1].retry.at++, f => f.dispose()]) {
    const f = fixture()
    const pending = f.run()
    change(f)
    await pending
    assert.deepEqual(f.notices, [])
  }
})

test("distinguishes rejection from unavailable RPC without retrying", async () => {
  for (const accepted of [false, null]) {
    const f = fixture(accepted)
    await f.run()
    assert.equal(f.calls.length, 1)
    assert.match(f.notices[0], accepted === false ? /no longer/i : /unavailable/i)
  }
})
