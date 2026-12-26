import assert from "node:assert/strict"
import test from "node:test"
import { estimateImage, imageWarning } from "./estimate.js"
import plugin from "personal-image-tokens/tui"

test("model aliases retain patch budgets", () => {
  assert.equal(estimateImage("us.anthropic.claude-sonnet-4-6-v1:0", 2000, 2000).tokens, 1521)
  assert.equal(estimateImage("claude-opus-4.7", 2000, 2000).tokens, 4761)
  assert.equal(estimateImage("openai/gpt-5.4-mini-2026-03-20", 2000, 2000).tokens, 3000)
  assert.equal(estimateImage("gpt-5.5", 2000, 2000).tokens, 4763)
})

test("rejects oversize payloads without resizing and preserves warning boundaries", () => {
  assert.deepEqual(estimateImage("gpt-5.5", 20, 10, { auto_resize: false }, 5242881), {
    width: 20, height: 10, rejected: true,
  })
  assert.deepEqual([1023, 1024, 8191, 8192].map(imageWarning), [undefined, "yellow", "yellow", "red"])
})

async function run(input, modelID) {
  const messages = []
  const commands = []
  const dialog = { prompt: async () => input, alert: ({ message }) => messages.push(message) }
  plugin.setup({
    ui: { dialog, model: { current: () => modelID && { providerID: "test", modelID } } },
    keymap: { layer: (fn) => commands.push(...fn().commands) },
  })
  const command = commands.find((item) => item.slash.name === "image-tokens")
  assert.ok(command)
  await command.run()
  return messages
}

test("shows warning thresholds even for small images", async () => {
  const [message] = await run("32x32", "gpt-5.5")
  assert.match(message, /yellow at 1,024 tokens, red at 8,192 tokens/)
})

test("reports selected model, resize and assumed rule", async () => {
  const [message] = await run("4000 X 2000", "gpt-6-sol")
  for (const text of ["gpt-6-sol", "gpt-6-astra", "2000x1000", "2420 tokens", "yellow", "Approximate"]) {
    assert.ok(message.includes(text), text)
  }
})

test("cancel is silent; invalid dimensions and missing rules never produce counts", async () => {
  assert.deepEqual(await run(undefined, "gpt-5.5"), [])
  for (const input of ["", "0x2", "1.5x3", "9007199254740992x2", "1x2px"]) {
    assert.match((await run(input, "gpt-5.5"))[0], /^Invalid dimensions/)
  }
  assert.match((await run("32x32"))[0], /^No model selected/)
  assert.deepEqual(await run("32x32", "unknown"), ["No estimate available for unknown."])
})
