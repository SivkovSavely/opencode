import test from "node:test"
import assert from "node:assert/strict"
import plugin from "./tui.js"

const target = { sessionID: "ses_a", messageID: "msg_a" }
const identity = "a".repeat(64)
function fixture() {
  const files = [{ data: "SECRET", name: "SECRET" }]
  const f = {
    messages: [{ type: "assistant", files }, { type: "user", id: "msg_a", files }],
    route: { type: "session", sessionID: "ses_a" }, location: { directory: "/test" },
    reads: [], writes: [], ui: [], choice: () => 0,
    list: () => ({ attachments: [{ ordinal: 0, identity, excluded: false }] }),
    set: input => input,
  }
  f.dispose = plugin.setup({
    location: f.location,
    data: { session: { message: { list: () => f.messages } } },
    keymap: { layer: fn => { f.command = fn().commands[0] } },
    ui: { router: { current: () => f.route }, toast: { show: x => f.ui.push(x) },
      dialog: { select(x) { f.ui.push(x); return f.choice() } } },
    client: { rpc(def) {
      f.id = def.id
      return {
        list(...args) { f.reads.push(args); return f.list() },
        set(...args) { f.writes.push(args); return f.set(args[0]) },
      }
    } },
  })
  return f
}

for (const excluded of [true, false]) test(`toggle excluded=${excluded} using only RPC metadata`, async () => {
  const f = fixture()
  f.list = () => ({ attachments: [{ ordinal: 0, identity, excluded }] })
  await f.command.run()
  assert.equal(f.id, "experimental.attachmentContext")
  assert.equal(f.command.slash.name, "attachment-context")
  assert.deepEqual(f.reads, [[target, { location: f.location }]])
  assert.deepEqual(f.writes, [[{ ...target, ordinal: 0, identity, excluded: !excluded }, { location: f.location }]])
  assert.match(f.ui[0].options[0].title, excluded ? /restore/i : /exclude/i)
  assert.doesNotMatch(JSON.stringify(f.ui), /SECRET|a{64}/)
})

for (const change of [f => f.route.sessionID = "ses_b", f => f.location.workspaceID = "other",
  f => f.messages.pop(), f => f.dispose()]) test(`no write after ${change}`, async () => {
  const f = fixture()
  f.choice = () => { change(f); return 0 }
  await f.command.run()
  assert.equal(f.ui.length, 1)
  assert.deepEqual(f.writes, [])
})

test("superseded list and cancelled selection do nothing", async () => {
  const f = fixture()
  f.choice = () => undefined
  await Promise.all([f.command.run(), f.command.run()])
  assert.equal(f.ui.length, 1)
  assert.deepEqual(f.writes, [])
})

test("stale write failure is sanitized and never retried", async () => {
  const f = fixture()
  f.set = () => { throw Error("SECRET") }
  await f.command.run()
  assert.equal(f.writes.length, 1)
  assert.match(f.ui[1].message, /unavailable/i)
  assert.doesNotMatch(JSON.stringify(f.ui), /SECRET/)
})
