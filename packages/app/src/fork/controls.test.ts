import { expect, test } from "bun:test"
import { sampleRequest } from "./controls"

test("F036 sample keeps literal labels and moves only selected controls out of the text", () => {
  const literal = sampleRequest({ model: false, variant: false, skill: false })
  expect(literal.text).toStartWith("@model:demo/fast @variant:default $audit ")
  expect(literal.skills).toEqual([])

  const picked = sampleRequest({ model: true, variant: true, skill: true })
  expect(picked.text).toStartWith("  $audit ")
  expect(picked.skills).toMatchObject([{ id: "audit", mention: { start: 2, end: 8, text: "$audit" } }])
  expect(sampleRequest({ model: true, variant: false, skill: false }).text).toStartWith(" @variant:default $audit ")
})
