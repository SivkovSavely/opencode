import assert from "node:assert/strict"
import { test } from "node:test"
import { quotaFields } from "../../packages/core/src/session/runner/quota.ts"
import plugin from "./index.js"

const hooks = new Map()
await plugin.setup({ session: { hook: (name, fn) => hooks.set(name, fn) } })

const headers = {
  "X-Codex-Primary-Used-Percent": "100",
  "X-Codex-Primary-Reset-After-Seconds": "12",
  "x-codex-secondary-used-percent": 100,
  "x-codex-secondary-reset-after-seconds": 30,
}

function usage(seconds) {
  return JSON.stringify({ error: { type: "usage_limit_reached", resets_in_seconds: seconds } })
}

async function run({ status = 429, body = usage(5), fields = headers, decision = { retry: true, delay: 500 } }) {
  const quota = quotaFields({ status, headers: fields })
  const event = { error: { status, response: { body } }, decision, ...quota }
  await hooks.get("retry")(event)
  return { quota, decision: event.decision }
}

test("Core exposes only the longest exhausted reset and the hook honors it", async () => {
  assert.deepEqual(await run({}), { quota: { quotaResetSeconds: 30 }, decision: { retry: true, delay: 31_000 } })
})

test("a longer body reset wins", async () => {
  assert.deepEqual((await run({ body: usage("45") })).decision, { retry: true, delay: 46_000 })
})

test("an exhausted bucket supplies the reset when the body omits it", async () => {
  const fields = { ...headers, "x-codex-secondary-used-percent": 99 }
  assert.deepEqual((await run({ fields, body: usage() })).decision, { retry: true, delay: 13_000 })
})

for (const [name, fields] of [
  ["nonexhausted", { "x-codex-primary-used-percent": 99, "x-codex-primary-reset-after-seconds": 90 }],
  ["missing usage", { "x-codex-primary-reset-after-seconds": 90 }],
  ["malformed", { ...headers, "X-Codex-Primary-Used-Percent": "bad", "x-codex-secondary-reset-after-seconds": "Infinity" }],
]) {
  test(`${name} headers leave the body reset in control`, async () => {
    assert.deepEqual(await run({ fields }), { quota: {}, decision: { retry: true, delay: 6000 } })
  })
}

for (const [name, input] of [
  ["retry veto", { decision: { retry: false } }],
  ["longer existing delay", { decision: { retry: true, delay: 60_000 } }],
  ["non-429 status", { status: 503 }],
  ["different error type", { body: '{"error":{"type":"rate_limit_exceeded"}}' }],
  ["invalid JSON", { body: "{" }],
  ["invalid reset without headers", { fields: {}, body: usage("bad") }],
]) {
  test(`${name} preserves the original decision`, async () => {
    const expected = { ...(input.decision ?? { retry: true, delay: 500 }) }
    const result = await run(input)
    assert.deepEqual(result.decision, expected)
    if (input.status === 503) assert.deepEqual(result.quota, {})
  })
}
