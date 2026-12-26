import { expect, test } from "bun:test"
import { clock } from "../src/routes/session/clock"

test("message clocks retain epoch zero and use local 24-hour time with seconds", () => {
  expect(clock("en-US", "UTC")(0)).toBe("00:00:00")
  expect(clock("ar-EG-u-nu-arab", "America/New_York")(3000)).toBe("١٩:٠٠:٠٣")
})

test("missing and invalid message times have no clock", () => {
  const format = clock()
  for (const value of [undefined, NaN, Infinity, 9e15]) expect(format(value)).toBeUndefined()
})
