import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== "./rpc.js") return next(name, context)
    return { shortCircuit: true, url: "data:text/javascript,export const Definition = 'fixture'" }
  },
})
const { default: plugin } = await import("./tui.js")
hooks.deregister()

const snapshot = {
  sessionID: "s", state: "available",
  stats: { activeSummaryTokens: 0, historicalRemovedTokens: 12 },
  blocks: [{ blockId: 3, status: "nested", topic: "a\nb", summary: "hello\x1b\u202eworld", directMessageIds: ["secret"] }],
  operations: [{ id: 2, type: "compress", savings: { saved: -3, reductionPercent: -1.25 } }],
}

function fixture(result = snapshot, picks = []) {
  const calls = []
  const dialogs = []
  const route = { type: "session", sessionID: "s" }
  const ctx = {
    location: { directory: "/fixture", workspaceID: "w" },
    keymap: { layer: (fn) => { ctx.command = fn().commands[0] } },
    client: { rpc: (definition) => ({ get: async (...args) => {
      calls.push([definition, ...args])
      return result
    } }) },
    ui: {
      router: { current: () => route },
      dialog: {
        alert(item) { dialogs.push(item) },
        confirm(item) { dialogs.push(item); return true },
        select(item) {
          dialogs.push(item)
          return item.options[picks.shift()]?.value
        },
      },
    },
  }
  const unload = plugin.setup(ctx)
  assert.equal(ctx.command.slash.name, "dcp")
  return { ctx, route, unload, calls, dialogs, run: ctx.command.run }
}

test("one scoped read supports saved stats, block and operation inspection", async () => {
  const f = fixture(snapshot, [0, 1, 2])
  await f.run()
  assert.deepEqual(f.calls, [["fixture", { sessionID: "s" }, { location: f.ctx.location }]])
  const messages = f.dialogs.filter((d) => d.message).map((d) => d.message)
  assert.match(messages[0], /active summary tokens: 0/i)
  assert.match(messages[0], /gross.*12/i)
  assert.match(messages[1], /hello.*world/)
  assert.match(messages[2], /-3.*-1\.25%/s)
  assert.doesNotMatch(JSON.stringify(f.dialogs), /secret|\\u001b|\u202e|a\\nb/)
})

test("summary pages preserve the full saved timestamp", async () => {
  const lastUpdated = `2026-01-01T00:00:00.${"1".repeat(220)}Z`
  const f = fixture({ ...snapshot, lastUpdated }, [0])
  await f.run()
  assert.ok(f.dialogs.map((page) => page.message).join("").includes(lastUpdated))
})

test("explicit next pages expose the entire saved summary", async () => {
  const summary = "x".repeat(3997) + "END"
  const f = fixture({ ...snapshot, blocks: [{ ...snapshot.blocks[0], summary }] }, [1])
  await f.run()
  const pages = f.dialogs.filter((item) => item.message)
  assert.ok(pages.length > 1)
  assert.ok(pages.every((page) => page.message.length <= 240))
  assert.ok(pages.map((page) => page.message).join("").includes(summary))
  assert.ok(pages.slice(0, -1).every((page) => page.label.confirm === "Next"))
  assert.equal(pages.at(-1).label.confirm, "Back to list")
  assert.equal(f.calls.length, 1)
})

for (const [key, limit] of [["summary", 4000], ["topic", 240]]) {
  test(`paged ${key} preserves sanitized text beyond ${limit} characters`, async () => {
    const prefix = "x".repeat(limit + 1)
    const block = { ...snapshot.blocks[0], [key]: `${prefix}\x1b\u202eEND` }
    const f = fixture({ ...snapshot, blocks: [block] }, [1])
    await f.run()
    const pages = f.dialogs.filter((item) => item.message)
    assert.ok(pages.every((page) => page.message.length <= 200))
    assert.ok(pages.map((page) => page.message).join("").includes(`${prefix}  END`))
  })
}

test("closing or replacing a detail never reopens the picker", async () => {
  for (const result of [false, undefined]) {
    const f = fixture(snapshot, [1])
    f.ctx.ui.dialog.confirm = (item) => {
      f.dialogs.push(item)
      return result
    }
    await f.run()
    assert.equal(f.dialogs.length, 2)
  }
})

test("absent history differs from empty history", async () => {
  for (const operations of [undefined, []]) {
    const f = fixture({ ...snapshot, operations }, [0])
    await f.run()
    assert.match(f.dialogs[1].message, operations ? /Operations: 0/ : /Operations: unknown/)
  }
})

test("states and RPC failures do not expose errors", async () => {
  for (const state of ["missing", "invalid", "unavailable"]) {
    const f = fixture({ sessionID: "s", state })
    await f.run()
    assert.match(f.dialogs[0].message, new RegExp(state))
  }
  const f = fixture(Promise.reject(Error("secret")))
  await f.run()
  assert.match(f.dialogs[0].message, /unavailable/)
  assert.doesNotMatch(f.dialogs[0].message, /secret/)
})

test("no read outside a located session", async () => {
  for (const change of [(f) => f.route.type = "home", (f) => f.ctx.location = undefined]) {
    const f = fixture()
    change(f)
    await f.run()
    assert.equal(f.calls.length, 0)
  }
})

test("discard stale reads and selections", async () => {
  for (const change of [f => f.route.sessionID = "other", f => f.ctx.location.workspaceID = "x",
    f => f.ctx.location.directory = "/other", f => f.unload()]) {
    const f = fixture()
    const pending = f.run()
    change(f)
    await pending
    assert.deepEqual(f.dialogs, [])
    const g = fixture()
    g.ctx.ui.dialog.select = ({ options }) => {
      change(g)
      return options[0].value
    }
    await g.run()
    assert.deepEqual(g.dialogs, [])
  }
})
