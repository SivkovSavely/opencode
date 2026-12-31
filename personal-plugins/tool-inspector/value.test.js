import assert from "node:assert/strict"
import test from "node:test"
import { disclosure, expandBoth, renderValue } from "./value.js"

test("only boolean true skips side selection", () => {
  for (const options of [undefined, {}, { expandBoth: false }, { expandBoth: "true" }, { expandBoth: 1 }])
    assert.equal(expandBoth(options), false)
  assert.equal(expandBoth({ expandBoth: true }), true)
})

test("both keeps partial input through failure and formats the response independently", () => {
  const part = call({ status: "streaming", input: '{"x":' })
  const show = disclosure(part, "both")
  assert.equal(show(false), 'Request\n{"x":\n\nResponse\nResponse pending')
  part.state = { status: "error", input: {}, error: { message: "failed" } }
  assert.equal(show(true), 'Request\n{"x":\n\nResponse\n{\n  "message": "failed"\n}')
  assert.equal(show(false), 'Request\n{"x":\n\nResponse\n{"message":"failed"}')
})

test("only the open request retains partial input discarded on failure", () => {
  const part = call({ status: "streaming", input: '{"x":' })
  const show = disclosure(part, "request")
  assert.equal(show(false), '{"x":')
  part.state = { status: "error", input: {}, error: "failed" }
  assert.equal(show(true), '{"x":')
  assert.equal(disclosure(part, "request")(false), "{}")
})

function call(state) {
  return { type: "tool", name: "example", id: "1", time: { created: 1 }, state }
}

test("JSON layout changes only whitespace outside tokens and is reversible", () => {
  const input = String.raw` {"x":9007199254740993,"x":[-0,1.20E+03,"\u0041,\" }",{}]} `
  const part = call({ status: "streaming", input })
  assert.equal(renderValue(part, "request", true), String.raw`{
  "x": 9007199254740993,
  "x": [
    -0,
    1.20E+03,
    "\u0041,\" }",
    {}
  ]
}`)
  assert.equal(renderValue(part, "request", false), input)
})

test("unfinished responses are distinct from empty results", () => {
  for (const status of ["streaming", "running"]) {
    assert.equal(renderValue(call({ status }), "response", true), "Response pending")
  }
  assert.equal(renderValue(call({ status: "completed", content: [] }), "response", true), "")
})

test("failure retains input and error separately", () => {
  const part = call({ status: "error", input: { raw: '{"a":' }, error: { message: "invalid" } })
  assert.deepEqual(JSON.parse(renderValue(part, "request", true)), { raw: '{"a":' })
  assert.match(renderValue(part, "response", false), /invalid/)
})

test("present text wins over error even when empty", () => {
  for (const text of ["", "false", "0", "null", "<b>literal</b>"]) {
    const part = call({ status: "error", input: {}, content: [{ type: "text", text }], error: { message: "oops" } })
    assert.equal(renderValue(part, "response", true), text)
  }
})

test("mixed content keeps order and describes files without accessing URIs", () => {
  const file = { type: "file", name: "plot", mime: "image/png" }
  const text = { type: "text", text: "caption" }
  const content = [text, { ...file, get uri() { assert.fail("read attachment") } }]
  const part = call({ status: "completed", input: {}, content })
  assert.deepEqual(JSON.parse(renderValue(part, "response", false)), [text, file])
})

test("incomplete, oversized, deeply nested and expansive JSON stay raw", () => {
  for (const input of [' {"x":', `["${"x".repeat(300000)}"]`, "[".repeat(150) + "]".repeat(150),
    "[".repeat(50) + "0,".repeat(12000) + "0" + "]".repeat(50)]) {
    assert.equal(renderValue(call({ status: "streaming", input }), "request", true), input)
  }
})
