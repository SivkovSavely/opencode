import { Option, Schema } from "effect"
import { batch, createResource, onCleanup, untrack } from "solid-js"
import { reconcile } from "solid-js/store"
import { Persist, persisted } from "@/runtime/persistence/storage"
import type { Platform } from "@/runtime/platform/platform"
import { ModelState } from "./persistence"

type ModelKey = { providerID: string; modelID: string }

export function modelKey(model: ModelKey) {
  return JSON.stringify([model.providerID, model.modelID])
}

export function createGlobalModels(platform: Platform) {
  const target = { ...Persist.global("model"), previousKey: "model.v1" }

  const [store, setStore, , ready, checkpoint] = persisted(
    target,
    ModelState,
    Schema.decodeUnknownSync(ModelState)({}),
    platform,
  )

  // Suspend only for initial hydration, never when another tab edits the catalog.
  const [loaded] = createResource(async () => {
    await ready.promise

    return true
  })

  const key = `${target.storage}:${target.key}`
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(ModelState))

  const refresh = () => {
    if (platform.platform !== "web") return

    const raw = (() => {
      try {
        return localStorage.getItem(key)
      } catch {
        return null
      }
    })()

    if (!raw || raw === JSON.stringify(store)) return
    const next = decode(raw)

    if (Option.isNone(next)) return
    setStore(reconcile(next.value))
    // Advance the persisted baseline even when the next edit undoes the other tab's change.
    void checkpoint().catch(() => undefined)
  }

  if (platform.platform === "web") {
    const sync = (event: StorageEvent) => {
      if (event.key === key && (!event.storageArea || event.storageArea === localStorage)) refresh()
    }

    window.addEventListener("storage", sync)
    onCleanup(() => window.removeEventListener("storage", sync))
  }

  function edit(change: (set: typeof setStore) => void) {
    if (!untrack(ready)) {
      void ready.promise?.then(() => edit(change))

      return
    }

    batch(() => {
      untrack(refresh)
      change(setStore)

      if (platform.platform === "web") void checkpoint().catch(() => undefined)
    })
  }

  return {
    store,
    edit,
    ready,
    recent: () => {
      loaded()

      return store.recent
    },
    favorite: () => {
      loaded()

      return store.favorite
    },
    show(models: ReadonlyArray<ModelKey>) {
      edit((set) => {
        const seen = new Map(store.user.map((item, index) => [modelKey(item), index]))

        for (const model of models) {
          const index = seen.get(modelKey(model))

          if (index !== undefined) {
            set("user", index, "visibility", "show")
            continue
          }

          seen.set(modelKey(model), store.user.length)
          set("user", store.user.length, { providerID: model.providerID, modelID: model.modelID, visibility: "show" })
        }
      })
    },
  }
}
