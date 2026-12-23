import { expect, test } from "bun:test"
import { imageSize, resizeImage } from "./image-resize"
import { sample } from "./image-resize-pixels"

test("rounds dimensions independently and keeps thin images visible", () => {
  expect(imageSize(101, 1, 50)).toEqual({ width: 51, height: 1 })
  expect(imageSize(10000, 5000, 33)).toEqual({ width: 3300, height: 1650 })
})

test("100% preserves the original bytes and type without decoding", async () => {
  const blob = new Blob(["original"], { type: "image/gif" })
  expect(await resizeImage(blob, { percent: 100, sampling: "nearest" })).toBe(blob)
})

test("already cancelled jobs reject before decoding", async () => {
  const signal = AbortSignal.abort()
  await expect(resizeImage(new Blob(), { percent: 50, sampling: "bilinear" }, signal)).rejects.toBe(signal.reason)
})

const pixels = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 0])

test("bilinear weights all four neighbors by coverage without transparent color bleed", () => {
  const out = new Uint8ClampedArray(4)
  sample(pixels, 2, 2, out, 1, 1, "bilinear")
  expect([...out]).toEqual([85, 85, 85, 191])
})

test("nearest copies a single pixel at the output pixel center including alpha", () => {
  const out = new Uint8ClampedArray(4)
  sample(pixels, 2, 2, out, 1, 1, "nearest")
  expect([...out]).toEqual([255, 255, 0, 0])
})

test("noninteger reduction uses fractional weights on a single row", () => {
  const out = new Uint8ClampedArray(8)
  sample(pixels, 3, 1, out, 2, 1, "bilinear")
  expect([...out]).toEqual([191, 64, 0, 255, 0, 64, 191, 255])
})
