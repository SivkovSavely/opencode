import { expect, test } from "bun:test"
import { quotaFields } from "../src/session/runner/quota.js"

const headers = {
  "X-Codex-Primary-Used-Percent": "100",
  "x-codex-primary-reset-after-seconds": "12.5",
  "x-codex-secondary-used-percent": "101",
  "X-Codex-Secondary-Reset-After-Seconds": "30",
  "retry-after": "60",
}

test("429 exposes only the longest exhausted bucket reset in seconds", () => {
  expect(quotaFields({ status: 429, headers })).toStrictEqual({ quotaResetSeconds: 30 })
  expect(quotaFields({ status: 429, headers: { ...headers, "x-codex-secondary-used-percent": "99" } })).toStrictEqual({
    quotaResetSeconds: 12.5,
  })
})

test("omit quota outside 429", () => {
  expect(quotaFields({ status: 503, headers })).toStrictEqual({})
  expect(quotaFields(undefined)).toStrictEqual({})
})

test("preserve zero but reject invalid reset and usage values", () => {
  const primary = (reset: string, used = "100") =>
    quotaFields({
      status: 429,
      headers: { "x-codex-primary-used-percent": used, "x-codex-primary-reset-after-seconds": reset },
    })
  expect(primary("0")).toStrictEqual({ quotaResetSeconds: 0 })
  for (const value of [" ", "-1", "Infinity", "bad"]) {
    expect(primary(value)).toStrictEqual({})
    expect(primary("10", value)).toStrictEqual({})
  }
})
