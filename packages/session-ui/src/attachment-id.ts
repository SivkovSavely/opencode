import { bytesToHex } from "@noble/hashes/utils.js"

export async function attachmentID(blob: Blob) {
  const bytes = await blob.arrayBuffer()
  const subtle = globalThis.crypto?.subtle
  if (subtle) return bytesToHex(new Uint8Array(await subtle.digest("SHA-256", bytes)))

  const { sha256 } = await import("@noble/hashes/sha2.js")
  return bytesToHex(sha256(new Uint8Array(bytes)))
}
