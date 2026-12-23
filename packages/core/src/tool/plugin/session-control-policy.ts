export function boundedMessageID(id: string) {
  return id.length <= 256
}

export function preview(parts: readonly { type: string; text?: string }[]) {
  let text = ""
  for (const part of parts) {
    if (part.type !== "text" || !part.text) continue
    text += part.text.slice(0, 512 - text.length)
    if (text.length === 512) break
  }
  return text
}

/** Location lifetime only. Never evict a key and silently repeat an uncertain mutation. */
export function requests<T extends object | string>() {
  const entries = new Map<string, { fingerprint: string; result?: T }>()
  return (owner: string, id: string, fingerprint: string) => {
    const key = JSON.stringify([owner, id])
    const prior = entries.get(key)
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { type: "conflict" } as const
      if (prior.result === undefined) return { type: "uncertain" } as const
      return { type: "retry", result: prior.result } as const
    }
    if (entries.size >= 4096) return { type: "full" } as const
    entries.set(key, { fingerprint })
    return {
      type: "new",
      complete(result: T) {
        entries.set(key, { fingerprint, result })
      },
    } as const
  }
}
