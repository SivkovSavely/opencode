import { describe, expect, test } from "bun:test"
import { draftTitle } from "./draft-title"

describe("draftTitle", () => {
  test("uses the first non-empty prompt text", () => {
    expect(
      draftTitle([
        { type: "agent", name: "build", content: "", start: 0, end: 0 },
        { type: "text", content: "  Fix the titlebar\n and tests  ", start: 0, end: 31 },
      ]),
    ).toBe("Fix the titlebar and tests")
  })

  test("returns no title for prompts without text", () => {
    expect(draftTitle([])).toBeUndefined()
    expect(draftTitle([{ type: "text", content: " \n ", start: 0, end: 3 }])).toBeUndefined()
  })

  test("keeps the first 250 Unicode characters without adding an ellipsis", () => {
    const prefix = `${"a".repeat(249)}😀`
    expect(draftTitle([{ type: "text", content: `${prefix} tail`, start: 0, end: 256 }])).toBe(prefix)
  })

  test("keeps visible parts in order without leaking attachment metadata", () => {
    expect(
      draftTitle([
        { type: "text", content: "Check ", start: 0, end: 6 },
        { type: "file", path: "a.ts", content: "@a.ts", start: 6, end: 11 },
        { type: "text", content: "\nwith ", start: 11, end: 17 },
        { type: "agent", name: "build", content: "@build", start: 17, end: 23 },
        { type: "file", path: "private", content: "", url: "data:private", start: 23, end: 23 },
        {
          type: "image",
          id: "1",
          filename: "private.png",
          mime: "image/png",
          blob: { id: "private", url: "blob:private" },
        },
      ]),
    ).toBe("Check @a.ts with @build")
  })
})
