import { createRoot, type Owner } from "solid-js"

type Entry = {
  value: unknown
  dispose: VoidFunction
}

export function createTabMemory(owner: Owner | null) {
  const entries = new Map<string, Map<string, Entry>>()

  const remove = (key: string) => {
    const state = entries.get(key)

    if (!state) return

    for (const entry of state.values()) entry.dispose()
    entries.delete(key)
  }

  return {
    get<T>(key: string, name: string, namespace?: string) {
      // SAFETY: the tab feature owns the value type for its named slot across reads and writes.
      return entries.get(key)?.get(namespace ? `${name}:${namespace}` : name)?.value as T | undefined
    },
    ensure<T>(key: string, name: string, init: (namespace?: string) => T, namespace?: string) {
      const slot = namespace ? `${name}:${namespace}` : name
      const state = entries.get(key) ?? new Map<string, Entry>()

      if (!entries.has(key)) entries.set(key, state)
      const existing = state.get(slot)

      if (existing) {
        // SAFETY: each named slot is initialized by the same feature with the same value type.
        return existing.value as T
      }

      const entry = createRoot((dispose) => ({ value: init(namespace), dispose }), owner)
      state.set(slot, entry)

      return entry.value
    },
    remove,
    dispose() {
      for (const key of entries.keys()) remove(key)
    },
  }
}
