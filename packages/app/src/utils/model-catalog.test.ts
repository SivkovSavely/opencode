import { describe, expect, test } from "bun:test"
import {
  catalogModelKey,
  groupModels,
  orderProviders,
  reorderProviders,
  toggleGroup,
  toggleFavorite,
} from "./model-catalog"

const atlas = { id: "atlas", name: "Shared" }
const zen = { id: "opencode", name: "Zen" }
const beta = { id: "beta", name: "Shared" }
const nova = { id: "nova", name: "New" }
const providers = [beta, atlas, zen]

describe("model catalog order", () => {
  test("defaults to popular providers and breaks name ties by ID", () => {
    expect(orderProviders(providers)).toEqual(["opencode", "atlas", "beta"])
  })

  test("moves down and up, preserving a disconnected provider's place after serialization", () => {
    const saved = ["atlas", "unavailable", "atlas", "opencode", "beta"]
    const moved = reorderProviders(saved, orderProviders(providers, saved), "beta", "atlas")!
    expect(moved).toEqual(["beta", "unavailable", "atlas", "opencode"])
    const restored: string[] = JSON.parse(JSON.stringify(moved))
    expect(orderProviders([...providers, { id: "unavailable", name: "Returning" }, nova], restored)).toEqual([
      "beta",
      "unavailable",
      "atlas",
      "opencode",
      "nova",
    ])
    expect(reorderProviders(restored, ["beta", "atlas", "opencode"], "beta", "opencode")).toEqual([
      "atlas",
      "unavailable",
      "opencode",
      "beta",
    ])
  })

  test("does not write unchanged or invalid moves; a subset cannot prune saved IDs", () => {
    const saved = ["opencode", "beta", "atlas"]
    expect(reorderProviders(saved, ["opencode", "atlas"], "opencode", "missing")).toBeUndefined()
    expect(reorderProviders(saved, ["opencode", "atlas"], "opencode", "opencode")).toBeUndefined()
    expect(reorderProviders(saved, ["opencode", "atlas"], "opencode", "atlas")).toEqual(["atlas", "beta", "opencode"])
  })
})

describe("model catalog groups", () => {
  const a = { id: "one", name: "Same", provider: atlas }
  const b = { id: "one", name: "Same", provider: beta }
  const c = { id: "two", name: "Other", provider: beta }
  const missing = { providerID: "away", modelID: "one" }

  test("moves eligible favorites to the top without duplicates and preserves provider identity", () => {
    const saved = [catalogModelKey(b), missing, catalogModelKey(a), catalogModelKey(b)]
    expect(groupModels([a, b, c], ["atlas", "beta"], saved).map(({ id, items }) => [id, items])).toEqual([
      ["favorites", [b, a]],
      ["provider:beta", [c]],
    ])
    expect(groupModels([a, c], ["atlas", "beta"], saved).map(({ id, items }) => [id, items])).toEqual([
      ["favorites", [a]],
      ["provider:beta", [c]],
    ])
    expect(groupModels([c], ["atlas", "beta"], saved).map(({ id }) => id)).toEqual(["provider:beta"])
  })

  test("unfavoriting affects only the matching model pair and adding puts it first", () => {
    const saved = [catalogModelKey(b), missing, catalogModelKey(a)]
    expect(toggleFavorite(saved, catalogModelKey(b))).toEqual([missing, catalogModelKey(a)])
    expect(toggleFavorite([missing], catalogModelKey(a))).toEqual([catalogModelKey(a), missing])
    expect(groupModels([a, b], ["beta", "atlas"]).map(({ id }) => id)).toEqual(["provider:beta", "provider:atlas"])
  })

  test("only toggles the chosen group unless siblings are supplied", () => {
    const saved = ["provider:beta", "provider:away"]
    expect(toggleGroup(saved, "provider:atlas")).toEqual([...saved, "provider:atlas"])
    expect(toggleGroup(saved, "provider:beta")).toEqual(["provider:away"])
    const siblings = ["provider:atlas", "provider:beta", "favorites"]
    expect(toggleGroup(saved, "provider:atlas", siblings)).toEqual([...saved, "provider:atlas", "favorites"])
    expect(toggleGroup(saved, "provider:beta", siblings)).toEqual(["provider:away"])
  })
})
