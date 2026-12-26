import type { SessionStore } from "./store.js"

// Location layers share a global store, but independent runtimes must not block each other.
const active = new WeakMap<SessionStore.Interface, Set<object>>()

export function titleActivity(store: SessionStore.Interface) {
  const watches = active.get(store) ?? new Set<object>()
  active.set(store, watches)
  return watches
}
