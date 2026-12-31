import { Clock, Effect } from "effect"
import { KV } from "../kv.js"

const digest = /^[0-9a-f]{64}$/

const changedKey = (sessionID: string) => `attachment-context-changed:${encodeURIComponent(sessionID)}`

export const attachmentsChangedAt = Effect.fnUntraced(function* (kv: KV.Interface, sessionID: string) {
  const value = yield* kv.get(changedKey(sessionID))
  return typeof value === "number" ? value : undefined
})

function prefix(sessionID: string, messageID: string) {
  return `attachment-context:${encodeURIComponent(sessionID)}:${encodeURIComponent(messageID)}:`
}

export function attachmentExclusions(
  sessionID: string,
  messageID: string,
): Effect.Effect<ReadonlyMap<number, string>, never, KV.Service> {
  return Effect.gen(function* () {
    const kv = yield* KV.Service
    const scope = prefix(sessionID, messageID)
    const result = new Map<number, string>()
    for (const entry of yield* KV.scanAll(kv, scope)) {
      const suffix = entry.key.slice(scope.length)
      const ordinal = Number(suffix)
      if (!Number.isSafeInteger(ordinal) || ordinal < 0 || String(ordinal) !== suffix) continue
      if (typeof entry.value === "string" && digest.test(entry.value)) result.set(ordinal, entry.value)
    }
    return result
  })
}

export function setAttachmentExclusion(
  sessionID: string,
  messageID: string,
  ordinal: number,
  identity: string,
  excluded: boolean,
): Effect.Effect<void, never, KV.Service> {
  return Effect.gen(function* () {
    if (!Number.isSafeInteger(ordinal) || ordinal < 0 || !digest.test(identity)) return
    const kv = yield* KV.Service
    const key = prefix(sessionID, messageID) + ordinal
    const matches = (yield* kv.get(key)) === identity
    if (matches === excluded) return
    if (excluded) yield* kv.set(key, identity)
    else yield* kv.remove(key)
    // Restoration removes the digest but also invalidates earlier prompt measurements.
    yield* kv.set(changedKey(sessionID), yield* Clock.currentTimeMillis)
  })
}
