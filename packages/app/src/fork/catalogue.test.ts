import { expect, test } from "bun:test"
import { catalogue, copy } from "./catalogue"

test("guide IDs are unique, cover surviving features and have complete English copy", () => {
  const ids = catalogue.flatMap<string>((entry) => entry.ids)

  expect(new Set(ids).size).toBe(ids.length)

  for (const id of ids) expect(id).toMatch(/^F\d{3}$/)

  for (const id of ["F019", "F027", "F037", "F038", "F039"]) expect(ids).not.toContain(id)

  for (let i = 1; i <= 36; i++) {
    if (i !== 19 && i !== 27) expect(ids).toContain(`F${String(i).padStart(3, "0")}`)
  }

  expect(ids).toContain("F040")
  expect(catalogue.find((entry) => entry.ids[0] === "F046")).toMatchObject({
    area: "models",
    surfaces: ["Web", "Desktop"],
  })
  expect(catalogue.find((entry) => entry.ids[0] === "F047")?.surfaces).toEqual(["CLI"])
  expect(copy["fork.F047.usage"]).toContain("opencode provider openai reset redeem --dry-run")
  expect(catalogue.find((entry) => entry.ids[0] === "F051")).toMatchObject({
    area: "models",
    implementation: "mixed",
    surfaces: ["Web", "Desktop", "API", "Backend"],
  })
  expect(catalogue.find((entry) => entry.ids[0] === "F052")?.surfaces).toEqual(["Web", "Desktop"])
  expect(ids).toContain("F053")
  expect(catalogue.find((entry) => entry.ids[0] === "F054")).toMatchObject({
    area: "composer",
    surfaces: ["Web", "Desktop"],
  })
  expect(catalogue.find((entry) => entry.ids[0] === "F055")?.surfaces).toEqual(["Web"])
  expect(catalogue.find((entry) => entry.ids[0] === "F057")).toMatchObject({
    area: "sessions",
    change: "altered",
    surfaces: ["Web", "Desktop"],
  })
  expect(catalogue.find((entry) => entry.ids[0] === "F058")).toMatchObject({
    area: "storage",
    change: "altered",
    surfaces: ["API", "Backend"],
  })
  expect(catalogue.find((entry) => entry.ids[0] === "F059")).toMatchObject({
    area: "storage",
    change: "altered",
    surfaces: ["Web", "Desktop", "TUI", "API", "Backend"],
  })
  expect(catalogue.find((entry) => entry.ids[0] === "F017")?.surfaces).toContain("Backend")
  expect(catalogue.find((entry) => entry.ids[0] === "F053")?.surfaces).toEqual(["Web", "Desktop"])
  expect(copy["fork.F040.usage"]).toContain("session_control")
  expect(copy["fork.F040.usage"]).toContain("requestID")
  expect(copy["fork.F033.usage"]).toContain("pwd && ls")
  expect(copy["fork.F033.usage"]).toContain("pwd \\\n&& ls")

  expect(catalogue.find((entry) => entry.ids.some((id) => id === "F007"))?.ids[0]).toBe("F006")

  const keys = catalogue.flatMap((entry) =>
    ["title", "upstream", "change", "usage"].map((field) => `fork.${entry.ids[0]}.${field}`),
  )

  expect(Object.keys(copy).sort()).toEqual(keys.sort())

  for (const text of Object.values(copy)) expect(text.trim()).not.toBe("")
})
