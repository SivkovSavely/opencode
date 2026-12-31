import assert from "node:assert/strict"
import test from "node:test"
import plugin from "./index.js"

function quota(seconds) {
  return JSON.stringify({ error: { type: "usage_limit_reached", resets_in_seconds: seconds } })
}

async function retry(body, status = 429, delay = 250, quotaResetSeconds) {
  const event = {
    quotaResetSeconds,
    error: { status, response: { body } },
    decision: delay === null ? { retry: false } : { retry: true, delay },
  }
  await plugin.setup({
    session: {
      async hook(name, run) {
        assert.equal(name, "retry")
        run(event)
      },
    },
  })
  return event.decision
}

test("quota reset adds one second, rounds up and caps the timer", async () => {
  assert.equal((await retry(quota(1436))).delay, 1_437_000)
  assert.equal((await retry(quota("0.0001"))).delay, 1001)
  assert.equal((await retry(quota(0))).delay, 1000)
  assert.equal((await retry(quota(1e100))).delay, 2_147_483_647)
})

test("uses the longer reset from the body or host", async () => {
  assert.equal((await retry(quota(9), 429, 250, 604800)).delay, 604_801_000)
  assert.equal((await retry(quota("9"), 429, 250, 2)).delay, 10_000)
})

test("accepts a numeric host reset alone with the same margin and cap", async () => {
  assert.equal((await retry(quota(), 429, 250, 0)).delay, 1000)
  assert.equal((await retry(quota("bad"), 429, 250, 0.0001)).delay, 1001)
  assert.equal((await retry(quota(1), 429, 250, 1e100)).delay, 2_147_483_647)
})

test("ignores invalid host resets without losing valid body resets", async () => {
  for (const hint of [null, true, "99", -1, NaN, Infinity]) {
    assert.equal((await retry(quota(), 429, 250, hint)).delay, 250)
    assert.equal((await retry(quota(9), 429, 250, hint)).delay, 10_000)
  }
})

test("keeps vetoes and longer header delays", async () => {
  assert.deepEqual(await retry(quota(9), 429, null, 60), { retry: false })
  assert.equal((await retry(quota(9), 429, 604_801_000, 60)).delay, 604_801_000)
})

test("ignores unrelated errors and invalid resets", async () => {
  assert.equal((await retry(quota(9), 503, 250, 60)).delay, 250)
  assert.equal((await retry(quota(9).replace("usage_limit_reached", "rate_limit"), 429, 250, 60)).delay, 250)
  assert.equal((await retry("{", 429, 250, 60)).delay, 250)
  for (const value of [undefined, null, false, [], " ", -1, "Infinity", "2s"]) {
    assert.equal((await retry(quota(value))).delay, 250)
  }
})
