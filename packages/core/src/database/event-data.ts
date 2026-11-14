export * as EventData from "./event-data.js"

import { createHash } from "node:crypto"
import zlib from "node:zlib"

/** Source-only decoder. maxBytes caps actual zlib output, not just the untrusted OCEZ length. */
export function decode(input: unknown, options: { maxBytes: number }): Record<string, unknown> {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 || options.maxBytes > 0xffffffff)
    throw new Error("Invalid event payload byte limit")
  if (typeof input === "string") {
    if (Buffer.byteLength(input) > options.maxBytes) throw new Error("Event payload exceeds byte limit")
    return object(input)
  }
  if (!(input instanceof Uint8Array)) throw new Error("Invalid event payload: expected JSON TEXT or OCEZ BLOB")
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (!bytes.subarray(0, 4).equals(Buffer.from("OCEZ"))) throw new Error("Unknown event payload BLOB format")
  if (bytes.length <= 41) throw new Error("OCEZ truncated header or frame")
  if (bytes[4] !== 1) throw new Error(`Unsupported event payload codec version ${bytes[4]}`)
  const size = bytes.readUInt32LE(5)
  if (size > options.maxBytes) throw new Error("OCEZ advertised length exceeds byte limit")
  const frame = bytes.subarray(41)
  if (!createHash("sha256").update(frame).digest().equals(bytes.subarray(9, 41)))
    throw new Error("OCEZ compressed-frame checksum mismatch")
  requireSingleFrame(frame, options.maxBytes)
  // Bun's unbounded zstdDecompressSync is deliberately not a fallback.
  if (typeof zlib.zstdDecompressSync !== "function")
    throw new Error("Unsupported runtime: bounded native Zstandard decompression is unavailable")
  const json = zlib.zstdDecompressSync(frame, { maxOutputLength: options.maxBytes })
  if (json.byteLength !== size) throw new Error("OCEZ uncompressed UTF8 length mismatch")
  return object(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(json))
}

function object(json: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json)
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Event logical JSON must be a plain object")
  return value as Record<string, unknown>
}

// RFC 8878 frame/block boundaries. Native zlib validates compressed block contents and frame checksum,
// but accepts tails and multiple frames. Check exact framing before calling it.
function requireSingleFrame(frame: Buffer, maxBytes: number) {
  if (frame.length < 5 || frame.readUInt32LE(0) !== 0xfd2fb528) throw new Error("Invalid Zstandard frame magic")
  const descriptor = frame[4]
  if (descriptor & 0x18) throw new Error("Invalid Zstandard frame descriptor")
  const single = (descriptor & 0x20) !== 0
  const contentFlag = descriptor >>> 6
  const dictionaryBytes = [0, 1, 2, 4][descriptor & 3]
  const contentBytes = contentFlag === 0 ? (single ? 1 : 0) : 1 << contentFlag
  const header = 5 + (single ? 0 : 1) + dictionaryBytes + contentBytes
  if (frame.length < header) throw new Error("Zstandard truncated frame header")
  if (!single) {
    const window = frame[5]
    const base = 2 ** (10 + (window >>> 3))
    if (base + (base / 8) * (window & 7) > Math.max(1024, maxBytes))
      throw new Error("Zstandard frame window exceeds byte limit")
  }
  if (contentBytes) {
    const at = header - contentBytes
    const size = contentBytes === 8 ? frame.readBigUInt64LE(at) : BigInt(frame.readUIntLE(at, contentBytes))
    if (size + (contentBytes === 2 ? 256n : 0n) > BigInt(maxBytes))
      throw new Error("Zstandard frame content exceeds byte limit")
  }
  let offset = header
  while (true) {
    if (offset + 3 > frame.length) throw new Error("Zstandard truncated block header")
    const block = frame.readUIntLE(offset, 3)
    const type = (block >>> 1) & 3
    const size = block >>> 3
    if (type === 3 || size > 128 * 1024) throw new Error("Invalid Zstandard frame block")
    offset += 3 + (type === 1 ? 1 : size)
    if (offset > frame.length) throw new Error("Zstandard truncated frame block")
    if (block & 1) break
  }
  offset += descriptor & 4 ? 4 : 0
  if (offset > frame.length) throw new Error("Zstandard truncated frame checksum")
  if (offset !== frame.length) throw new Error("Zstandard trailing bytes or concatenated frames")
}
