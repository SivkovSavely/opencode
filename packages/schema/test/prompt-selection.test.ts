import { expect, test } from "bun:test"
import { Schema } from "effect"
import { SessionQueue } from "../src/session-queue.js"

const input = {
  id: "one",
  payload: { kind: "prompt", agent: "build", model: { providerID: "fixture", id: "b" }, text: "hi" },
} as const
const decode = Schema.decodeUnknownSync(SessionQueue.Submit)

test("queue submit distinguishes omission, explicit Default and an override", () => {
  const encode = Schema.encodeSync(SessionQueue.Submit)
  const reset = { ...input, selection: { variant: null } }
  const override = { ...input, selection: { model: { providerID: "fixture", id: "c" }, variant: "high" } }
  expect(encode(decode(input))).toStrictEqual(input)
  expect(encode(decode(reset))).toStrictEqual(reset)
  expect(encode(decode(override))).toStrictEqual(override)
})

test("queue submit rejects malformed inline controls", () => {
  expect(() => decode({ ...input, selection: null })).toThrow()
  expect(() => decode({ ...input, selection: { model: { id: "c" } } })).toThrow()
  expect(() => decode({ ...input, selection: { variant: false } })).toThrow()
  expect(() => decode({ ...input, payload: { ...input.payload, skills: [{ id: 42 }] } })).toThrow()
})
