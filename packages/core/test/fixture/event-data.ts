import { createHash } from "node:crypto"
import zlib from "node:zlib"

// A fixture encoder, not a native storage writer. Physical layout is pinned V1 OCEZ v1.
export function envelope(input: Uint8Array, size = input.byteLength) {
  return frameEnvelope(zlib.zstdCompressSync(input), size)
}

export function frameEnvelope(frame: Uint8Array, size: number) {
  const bytes = Buffer.alloc(41 + frame.byteLength)
  bytes.write("OCEZ")
  bytes[4] = 1
  bytes.writeUInt32LE(size, 5)
  createHash("sha256").update(frame).digest().copy(bytes, 9)
  bytes.set(frame, 41)
  return bytes
}
