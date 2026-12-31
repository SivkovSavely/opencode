import assert from "node:assert/strict"
import test from "node:test"
import { Definition } from "./rpc.js"

for (const name of ["list", "set"]) {
  test(`${name} enforces Core session and message prefixes`, () => {
    const { sessionID, messageID } = Definition.methods[name].input.properties
    assert.match("ses123", new RegExp(sessionID.pattern))
    assert.doesNotMatch("other_ses123", new RegExp(sessionID.pattern))
    assert.match("msg_123", new RegExp(messageID.pattern))
    assert.doesNotMatch("msg123", new RegExp(messageID.pattern))
    assert.doesNotMatch("other_msg_123", new RegExp(messageID.pattern))
  })
}

test("only set declares stale alongside unavailable, both with null payloads", () => {
  assert.deepEqual(Definition.methods.list.errors, { unavailable: { type: "null" } })
  assert.deepEqual(Definition.methods.set.errors, { unavailable: { type: "null" }, stale: { type: "null" } })
})
