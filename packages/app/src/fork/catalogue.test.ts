import { expect, test } from "bun:test"
import { catalogue, copy } from "./catalogue"

test("each surviving baseline feature has one guide entry with complete English copy", () => {
  const baseline = Array.from({ length: 35 }, (_, i) => `F${String(i + 1).padStart(3, "0")}`)
  const ids = catalogue.flatMap<string>((entry) => entry.ids)

  expect(ids.sort()).toEqual(baseline.filter((id) => id !== "F019" && id !== "F027"))
  expect(catalogue.find((entry) => entry.ids.some((id) => id === "F007"))?.ids[0]).toBe("F006")

  const keys = catalogue.flatMap((entry) =>
    ["title", "upstream", "change", "usage"].map((field) => `fork.${entry.ids[0]}.${field}`),
  )

  expect(Object.keys(copy).sort()).toEqual(keys.sort())

  for (const text of Object.values(copy)) expect(text.trim()).not.toBe("")
})
