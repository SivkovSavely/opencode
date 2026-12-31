import { expect, test } from "bun:test"
import { parseVerdict } from "../../src/plugin/goal/verdict.js"

const done = '{"verdict":"done","reason":"Verified"}'
const context = { users: true, shells: true }

test("counts the entire reply before trimming", () => {
  expect(parseVerdict(done.padEnd(8192), context)).toEqual(JSON.parse(done))
  expect(parseVerdict(done.padEnd(8193), context)).toEqual({ invalid: "Verdict exceeds 8192 characters." })
})

test("accepts native verdicts in a single plain or JSON fence", () => {
  for (const verdict of ["done", "continue", "blocked", "paused", "wait"]) {
    const value = { verdict, reason: "Verified" }
    for (const tag of ["", "json"]) {
      expect(parseVerdict(`\`\`\`${tag}\n${JSON.stringify(value)}\n\`\`\``, context)).toEqual(value)
    }
  }
})

test("never extracts embedded JSON or echoes malformed replies", () => {
  for (const text of [`secret ${done}`, `${done} secret`, done + done, `\`\`\`json\n${done}`, "{secret"]) {
    expect(parseVerdict(text, context)).toEqual({ invalid: "Expected one JSON verdict." })
  }
  expect(parseVerdict(" ", context)).toEqual({ invalid: "No JSON verdict returned." })
})

test("rejects invalid fields without disclosing their values", () => {
  const value = { verdict: "continue", reason: "secret" }
  expect(parseVerdict(JSON.stringify({ ...value, next_step: " Run tests " }), context)).toEqual({
    ...value,
    next_step: "Run tests",
  })
  for (const fields of [{ verdict: "complete" }, { reason: " " }, { next_step: 1 }, { next_step: "" }, { extra: 1 }]) {
    const result = parseVerdict(JSON.stringify({ ...value, ...fields }), context)
    expect(result).toHaveProperty("invalid")
    expect(JSON.stringify(result)).not.toContain("secret")
  }
})

test("explains unavailable verdicts", () => {
  const none = { users: false, shells: false }
  expect(parseVerdict(done.replace("done", "wait"), none)).toEqual({ invalid: "No shell is running to wait for." })
  expect(parseVerdict(done.replace("done", "paused"), none)).toEqual({ invalid: "No user messages support a pause." })
})
