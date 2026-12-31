import assert from "node:assert/strict"
import test from "node:test"
import plugin from "personal-server-version/tui"

const location = { directory: "/project" }
const revision = "0123456789abcdef0123456789abcdef01234567"
const info = async () => ({ version: "remote", pid: 42, revision: "f".repeat(40) })

function setup(info, rpc) {
  const messages = []
  const commands = []
  const unload = plugin.setup({
    location,
    client: { server: { info }, rpc },
    keymap: { layer: (build) => commands.push(...build().commands) },
    ui: { dialog: { alert: ({ message }) => messages.push(message) } },
  })
  assert.equal(commands.length, 1)
  return { command: commands[0], messages, unload }
}

test("palette and slash command show stock server info without guessing a revision", async () => {
  const app = setup(async () => ({ version: "2.6.4", pid: 0 }))
  assert.equal(app.command.palette, true)
  assert.equal(app.command.slash.name, "server-version")
  await app.command.run()
  assert.deepEqual(app.messages, ["Version: 2.6.4\nPID: 0\nRevision: unavailable"])
})

test("skips build RPC even when it would return a matching zero PID", async () => {
  let calls = 0
  const app = setup(async () => ({ version: "remote", pid: 0 }), () => {
    calls++
    return { get: async () => ({ revision, pid: 0 }) }
  })
  await app.command.run()
  assert.equal(calls, 0)
  assert.deepEqual(app.messages, ["Version: remote\nPID: 0\nRevision: unavailable"])
})

test("requests build info at the current location and shows the matching revision", async () => {
  const calls = []
  const app = setup(info, (domain) => ({
    get(input, options) {
      calls.push([domain.id, input, options])
      return { revision, pid: 42 }
    },
  }))
  await app.command.run()
  assert.deepEqual(calls, [["experimental.buildInfo", {}, { location }]])
  assert.deepEqual(app.messages, [`Version: remote\nPID: 42\nRevision: ${revision}`])
})

test("keeps stock info when build info is absent, private, malformed or from another process", async () => {
  const invalid = ["abc123", revision.toUpperCase(), ` ${revision}`, revision + "0", "z".repeat(40), [revision]]
  const replies = [null, {}, { revision, pid: 43 }, { revision, pid: "42" }, ...invalid.map((revision) => ({ revision, pid: 42 }))]
  for (const rpc of [undefined, () => { throw Error("private") }, () => ({ get: async () => { throw Error("private") } }),
    ...replies.map((reply) => () => ({ get: async () => reply })),
  ]) {
    const app = setup(info, rpc)
    await app.command.run()
    assert.deepEqual(app.messages, ["Version: remote\nPID: 42\nRevision: unavailable"])
  }
})

test("reports a failed request without leaking error details", async () => {
  const app = setup(async () => { throw new Error("private") })
  await app.command.run()
  assert.deepEqual(app.messages, ["Could not load server information."])
})

for (const outcome of ["resolve", "reject"]) {
  test(`ignores superseded requests that ${outcome}`, async () => {
    const pending = Promise.withResolvers()
    const current = { version: "remote", pid: 42, revision: "abc123" }
    const replies = [pending.promise, current]
    const app = setup(() => replies.shift())
    const first = app.command.run()
    await app.command.run()
    pending[outcome]({ version: "old", pid: 1 })
    await first
    assert.deepEqual(app.messages, ["Version: remote\nPID: 42\nRevision: unavailable"])
  })

  test(`ignores build info that settles after ${outcome === "resolve" ? "supersession" : "unload"}`, async () => {
    const pending = Promise.withResolvers()
    const replies = [pending.promise, null]
    const app = setup(info, () => ({ get: () => replies.shift() }))
    const first = app.command.run()
    await Promise.resolve()
    assert.equal(replies.length, 1)
    if (outcome === "resolve") await app.command.run()
    else app.unload()
    pending[outcome]({ revision, pid: 42 })
    await first
    assert.deepEqual(app.messages, outcome === "resolve" ? ["Version: remote\nPID: 42\nRevision: unavailable"] : [])
  })

  test(`ignores requests that ${outcome} after unload`, async () => {
    const pending = Promise.withResolvers()
    const app = setup(() => pending.promise)
    const run = app.command.run()
    app.unload()
    pending[outcome]({ version: "old", pid: 1 })
    await run
    assert.deepEqual(app.messages, [])
  })
}
