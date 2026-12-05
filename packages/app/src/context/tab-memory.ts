import { createRoot, type Owner } from "solid-js"
import { metrics } from "@/diagnostics/metrics"

type Entry = {
  value: unknown
  dispose: VoidFunction
  holds: number
}

export function createTabMemory(owner: Owner | null) {
  const entries = new Map<string, Map<string, Entry>>()
  let retained = 0
  const stopMetrics = metrics.source(() => ({ "tabs.memoryTabs": entries.size, "tabs.memoryEntries": retained }))

  const remove = (key: string, force = false) => {
    const state = entries.get(key)
    if (!state) return
    for (const [name, entry] of state) {
      if (entry.holds && !force) continue
      entry.dispose()
      state.delete(name)
      retained--
    }
    if (!state.size) entries.delete(key)
  }

  return {
    get<T>(key: string, name: string) {
      return entries.get(key)?.get(name)?.value as T | undefined
    },
    ensure<T>(key: string, name: string, init: () => T) {
      const state = entries.get(key) ?? new Map<string, Entry>()
      if (!entries.has(key)) entries.set(key, state)
      const existing = state.get(name)
      if (existing) return existing.value as T
      const entry = createRoot((dispose) => ({ value: init(), dispose, holds: 0 }), owner)
      state.set(name, entry)
      retained++
      return entry.value
    },
    hold(key: string, name: string) {
      const state = entries.get(key)
      const entry = state?.get(name)
      if (!state || !entry) throw new Error("Cannot retain missing tab state")
      entry.holds++
      return (discard: boolean) => {
        if (--entry.holds || !discard || entries.get(key)?.get(name) !== entry) return
        entry.dispose()
        state.delete(name)
        retained--
        if (!state.size) entries.delete(key)
      }
    },
    remove,
    dispose() {
      stopMetrics()
      for (const key of entries.keys()) remove(key, true)
    },
  }
}
