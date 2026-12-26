import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"

const hook = registerHooks({
  resolve(name, context, next) {
    if (name !== "./reader.js") return next(name, context)
    return { shortCircuit: true, url: "data:text/javascript,export let readSnapshot; export function set(fn){readSnapshot=fn}" }
  },
})
const reader = await import("./reader.js")
const { default: plugin } = await import("./server.js")
hook.deregister()
const { Definition } = await import("./rpc.js")
const sessionID = "ses_test"
const location = { directory: "/synthetic", workspaceID: "wrk_test" }
const row = { id: sessionID, location }
const unavailable = { sessionID, state: "unavailable" }

async function fixture(rows, snapshot) {
  const calls = []
  reader.set(async (...args) => {
    calls.push(args)
    if (!snapshot) throw new Error("private reader error")
    return snapshot
  })
  let get
  const cleanup = await plugin.setup({
    location,
    session: { async get(input) {
      calls.push(input)
      if (!rows.length) throw new Error("private lookup error")
      return rows.shift()
    } },
    rpc: { async register(contract, handlers) {
      assert.equal(contract, Definition)
      get = handlers.get
      return { dispose: async () => calls.push("disposed") }
    } },
  })
  return { calls, get, cleanup }
}

test("passes only the ID between canonical lookups and preserves saved states", async () => {
  for (const snapshot of [{ sessionID, state: "available", blocks: [], stats: {} }, { sessionID, state: "missing" }, { sessionID, state: "invalid" }]) {
    const f = await fixture([row, row], snapshot)
    assert.deepEqual(await f.get({ sessionID }), snapshot)
    await f.cleanup()
    assert.deepEqual(f.calls, [{ sessionID }, [sessionID], { sessionID }, "disposed"])
  }
})

test("fails closed before and after the read", async () => {
  const saved = { sessionID, state: "missing" }
  for (const rows of [[], [undefined], [{ ...row, id: "ses_other" }], [{ ...row, location: { ...location, directory: "/other" } }], [{ ...row, location: { directory: location.directory } }]]) {
    const after = await fixture([row, ...rows], saved)
    assert.deepEqual(await after.get({ sessionID }), unavailable)
    const before = await fixture(rows, saved)
    assert.deepEqual(await before.get({ sessionID }), unavailable)
    assert.deepEqual(before.calls, [{ sessionID }])
  }
  const failure = await fixture([row])
  assert.deepEqual(await failure.get({ sessionID }), unavailable)
})

test("contract accepts only a session ID, never paths", () => {
  const input = Definition.methods.get.input
  assert.deepEqual(input.required, ["sessionID"])
  assert.deepEqual(Object.keys(input.properties), ["sessionID"])
  assert.equal(input.additionalProperties, false)
  assert.equal(new RegExp(input.properties.sessionID.pattern).test("ses_../other"), false)
})
