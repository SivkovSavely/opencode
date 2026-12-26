import assert from "node:assert/strict"
import test from "node:test"
import plugin from "personal-server-version/tui"

function setup(info) {
  const messages = []
  const commands = []
  const unload = plugin.setup({
    client: { server: { info } },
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
    assert.deepEqual(app.messages, ["Version: remote\nPID: 42\nRevision: abc123"])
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
