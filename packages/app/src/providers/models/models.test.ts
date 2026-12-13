import { expect, spyOn, test } from "bun:test"
import { createMemo, createRoot } from "solid-js"
import { Persist, removePersisted } from "@/runtime/persistence/storage"
import { createGlobalModels } from "@/runtime/server/models"
import { createManageDrag } from "./manage-drag"
import { createModelsController, latestModels, uniqueModels } from "./models"

const preferences = () => createGlobalModels({ platform: "web", openExternal() {}, async restart() {}, async notify() {} })

const tab = (global = preferences()) => {
  return createModelsController(
    global,
    () => [],
    (id) => (id === "z" ? "Alpha" : "Zulu"),
  )
}

test("moving D up before the storage event preserves another tab's swap of A and B", () => {
  createRoot((dispose) => {
    try {
      const ids = ["A", "B", "C", "D"]
      const a = tab()
      const b = tab()
      const current = createMemo(() => b.order(ids))
      const drag = createManageDrag(current, b.reorder)
      a.reorder(["B", "A", "C", "D"])
      expect(current()).toEqual(ids)
      const button = document.createElement("button")
      // SAFETY: this listener runs on the button itself.
      button.onkeydown = (event) => drag.step("D", event as KeyboardEvent & { currentTarget: HTMLButtonElement })
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp" }))
      expect(tab().order(ids)).toEqual(["B", "A", "D", "C"])
    } finally {
      dispose()
      removePersisted(Persist.global("model"))
    }
  })
})

test("a provider visibility switch persists all its models in one global edit", () => {
  createRoot((dispose) => {
    const global = preferences()

    const models = tab(global)
    const pairs = ["one", "two"].map((modelID) => ({ providerID: "p", modelID }))
    const writes = spyOn(global, "edit")

    try {
      models.setVisibility(pairs, false)
      const reload = tab()
      expect(pairs.map(reload.visible)).toEqual([false, false])
      expect(writes).toHaveBeenCalledTimes(1)
    } finally {
      writes.mockRestore()
      dispose()
      removePersisted(Persist.global("model"))
    }
  })
})

test("delayed tabs edit current preferences and reconnect absent providers in their saved slots", () => {
  const key = "opencode.global.dat:model"
  const first = { providerID: "a", modelID: "same" }
  const second = { providerID: "b", modelID: "same" }

  const legacy = {
    user: [{ ...first, visibility: "hide", favorite: true }],
    providerOrder: ["a", "missing", "b", "a"],
    collapsedProviders: { manage: ["provider:a"], selector: ["favorites"] },
    speed: { "a/same": "fast" },
    variant: { "a/same": "high" },
    extra: 42,
  }

  localStorage.setItem("model.v1", JSON.stringify(legacy))

  createRoot((dispose) => {
    try {
      const a = tab()
      const b = tab()
      expect(a.visible(first)).toBe(false)
      expect(a.favorite.list()).toEqual([])
      expect(a.collapsed("manage", "a")).toBe(true)
      expect(a.collapsed("picker", "favorite")).toBe(true)
      expect(a.order(["y", "b", "x", "z", "openai", "b"])).toEqual(["b", "openai", "z", "x", "y"])
      a.favorite.toggle(first)
      b.favorite.toggle(second)
      a.reorder(["b", "b", "new", "a"])
      b.collapse("picker", ["a", "b"], true)
      a.collapse("manage", ["a"], false)
      b.setVisibility(second, false)
      expect(a.visible(second)).toBe(true)
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: JSON.stringify(legacy) }))
      expect(a.visible(second)).toBe(false)
      expect(a.favorite.list()).toEqual([second, first])
      const reload = tab()
      expect(reload.order(["new", "b", "missing", "a"])).toEqual(["b", "missing", "new", "a"])
      expect(reload.collapsed("manage", "a")).toBe(false)
      expect(reload.collapsed("picker", "a")).toBe(true)
      expect(reload.collapsed("picker", "b")).toBe(true)
      expect(reload.variant.get(first)).toBe("high")
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toMatchObject({
        extra: 42,
        speed: legacy.speed,
        user: [...legacy.user, { ...second, visibility: "hide" }],
      })
    } finally {
      dispose()
      removePersisted(Persist.global("model"))
      removePersisted({ key: "model.v1" })
    }
  })
})

const model = (provider: string, id: string, release_date: string, family?: string) => ({
  id,
  family,
  release_date,
  provider: { id: provider },
})

test("keeps the newest model of each provider and family", () => {
  expect(
    latestModels([
      model("a", "old", "2026-01-01", "f"),
      model("a", "new", "2026-03-01", "f"),
      model("a", "other", "2026-02-01", "g"),
      model("b", "b-only", "2026-01-01", "f"),
    ]),
  ).toEqual([
    { providerID: "a", modelID: "new" },
    { providerID: "a", modelID: "other" },
    { providerID: "b", modelID: "b-only" },
  ])
})

test("a tie in release date keeps the first model listed", () => {
  expect(latestModels([model("a", "first", "2026-01-01", "f"), model("a", "second", "2026-01-01", "f")])).toEqual([
    { providerID: "a", modelID: "first" },
  ])
})

test("groups free models apart from their paid twin", () => {
  const free = { ...model("opencode", "x-free", "2026-01-01", "x"), cost: { input: 0 } }
  const paid = { ...model("opencode", "x", "2026-01-01", "x"), cost: { input: 1 } }

  expect(latestModels([free, paid])).toEqual([
    { providerID: "opencode", modelID: "x-free" },
    { providerID: "opencode", modelID: "x" },
  ])
})

test("uniqueModels keeps the first of each model in order", () => {
  expect(
    uniqueModels([
      { providerID: "a", modelID: "1" },
      { providerID: "b", modelID: "1" },
      { providerID: "a", modelID: "1" },
      { providerID: "a", modelID: "2" },
      { providerID: "a:b", modelID: "c" },
      { providerID: "a", modelID: "b:c" },
    ]),
  ).toEqual([
    { providerID: "a", modelID: "1" },
    { providerID: "b", modelID: "1" },
    { providerID: "a", modelID: "2" },
    { providerID: "a:b", modelID: "c" },
    { providerID: "a", modelID: "b:c" },
  ])
})
