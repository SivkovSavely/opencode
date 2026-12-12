import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import zlib from "node:zlib"
import { EventData } from "../src/database/event-data.js"
import { envelope, frameEnvelope } from "./fixture/event-data.js"

const options = { maxBytes: 1024 * 1024 }
const logical = { nested: [{ text: "\u00e9\u4e2d\ud83d\ude80\n\t\u0000", value: null }], flags: [true, false] }
const bytes = Buffer.from(JSON.stringify(logical))

test("decodes logical TEXT and pinned OCEZ without losing nested Unicode, controls or null", () => {
  expect(EventData.decode(bytes.toString(), options)).toEqual(logical)
  expect(EventData.decode(envelope(bytes), options)).toEqual(logical)
})

test("decodes later V1 4 KiB OCEZ with less than 25% savings exactly like TEXT", () => {
  const text = Buffer.concat(
    Array.from({ length: 96 }, (_, index) => createHash("sha256").update(String(index)).digest()),
  )
    .toString("base64")
    .slice(0, 4085)
  const json = JSON.stringify({ text })
  const blob = envelope(Buffer.from(json))
  expect(Buffer.byteLength(json)).toBe(4096)
  expect(blob.length).toBeGreaterThan(4096 * 0.75)
  expect(blob.length).toBeLessThan(4096)
  const limit = { maxBytes: 4096 }
  expect(EventData.decode(json, limit)).toEqual({ text })
  expect(EventData.decode(blob, limit)).toEqual(EventData.decode(json, limit))
})

test("respects the exact Uint8Array byte view", () => {
  const blob = envelope(bytes)
  const outer = Buffer.concat([Buffer.from("prefix"), blob, Buffer.from("tail")])
  expect(EventData.decode(new Uint8Array(outer.buffer, outer.byteOffset + 6, blob.length), options)).toEqual(logical)
})

test("rejects unsupported values, BLOBs and versions explicitly", () => {
  for (const input of [null, 7, {}, new ArrayBuffer(8)])
    expect(() => EventData.decode(input, options)).toThrow("expected JSON TEXT or OCEZ BLOB")
  expect(() => EventData.decode(Buffer.from("not OCEZ"), options)).toThrow("Unknown")
  const blob = envelope(bytes)
  blob[4] = 2
  expect(() => EventData.decode(blob, options)).toThrow("version 2")
})

test("rejects checksum damage, every truncation, incorrect UTF8 length and real frame corruption", () => {
  const blob = envelope(bytes)
  blob[blob.length - 1] ^= 1
  expect(() => EventData.decode(blob, options)).toThrow("checksum")
  for (let end = 4; end < 41; end++) expect(() => EventData.decode(blob.subarray(0, end), options)).toThrow("truncated")
  expect(() => EventData.decode(envelope(bytes, bytes.length + 1), options)).toThrow("length")
  const frame = zlib.zstdCompressSync(bytes)
  for (let end = 0; end < frame.length; end++)
    expect(() => EventData.decode(frameEnvelope(frame.subarray(0, end), bytes.length), options)).toThrow()
  expect(() => EventData.decode(frameEnvelope(Buffer.from([0, 0, 0, 0]), bytes.length), options)).toThrow("frame")
})

test("rejects valid-checksum trailing and concatenated frames", () => {
  const frame = zlib.zstdCompressSync(bytes)
  for (const tail of [Buffer.from([0]), Buffer.from("tail"), frame])
    expect(() => EventData.decode(frameEnvelope(Buffer.concat([frame, tail]), bytes.length), options)).toThrow(
      "trailing",
    )
})

test("rejects non-object JSON, invalid JSON and fatal UTF8", () => {
  for (const input of ["null", "[]", "true", "1", '"text"', "{", '{"x":NaN}'])
    expect(() => EventData.decode(input, options)).toThrow()
  for (const input of [
    Buffer.from([0xff]),
    Buffer.from("not JSON"),
    Buffer.from("null"),
    Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]),
  ])
    expect(() => EventData.decode(envelope(input), options)).toThrow()
})

test("bounds actual expansion even when the advertised length is small", () => {
  expect(() =>
    EventData.decode(envelope(Buffer.from(JSON.stringify({ text: "x".repeat(1000000) })), 2), { maxBytes: 32 }),
  ).toThrow()
  expect(() => EventData.decode('{"text":"long"}', { maxBytes: 2 })).toThrow("limit")
  for (const maxBytes of [0, -1, NaN, Infinity, 1.5])
    expect(() => EventData.decode("{}", { maxBytes })).toThrow("limit")
})

test("rejects a native frame checksum failure even with a valid envelope digest", () => {
  const frame = zlib.zstdCompressSync(bytes, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
  frame[frame.length - 1] ^= 1
  expect(() => EventData.decode(frameEnvelope(frame, bytes.length), options)).toThrow()
})

test("bounds native expansion for a frame with no declared content size and a small valid window", () => {
  const frame = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ text: "x".repeat(100000) })), {
    params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0, [zlib.constants.ZSTD_c_windowLog]: 10 },
  })
  expect(() => EventData.decode(frameEnvelope(frame, 2), { maxBytes: 2048 })).toThrow("Buffer larger")
})
