import { expect, test } from "bun:test"
import { draftTitle, sessionTabTitle, workspaceLabel } from "./tab-title"

test("F053 inactive draft previews use visible content only and stop at 250 code points", () => {
  const image = { type: "image" as const, id: "1", filename: "private", mime: "image/png", blob: { id: "x", url: "" } }
  const text = (content: string) => ({ type: "text" as const, content, start: 0, end: content.length })
  expect(draftTitle([image, text(" \n ")])).toBeUndefined()
  expect(
    draftTitle([text("  fix\n"), image, { ...text("@main"), type: "file", path: "/secret" }, text("\t now ")]),
  ).toBe("fix @main now")
  expect(draftTitle([text("a".repeat(249) + "\u{1f680}b")])).toBe("a".repeat(249) + "\u{1f680}")
})

test("F053 only the current checkout can add a linked basename to the alias", () => {
  const target = { directory: "/Task/pkg", id: "repo", canonical: "/main" }
  const project = { id: "repo", directory: "/Task", canonical: "/main" }
  const result = { target, location: { directory: target.directory, project } }
  expect(workspaceLabel("Alias", target, result)).toBe("Alias \u00b7 Task")
  expect(workspaceLabel("Alias", { ...target }, result)).toBe("Alias")

  for (const root of ["/clone", "/Task/pkg"]) {
    const location = { directory: target.directory, project: { ...project, canonical: root, directory: root } }
    expect(workspaceLabel("Alias", target, { target, location })).toBe("Alias")
  }
})

test.each([
  [undefined, "Session", "Session"],
  ["", "Sitzung", "Sitzung"],
  ["New session - 2026-07-30T18:45:03.662Z", "Session", "Session"],
  ["Child session - 2026-07-30T18:45:03.662Z", "Sitzung", "Sitzung"],
  ["Generated title", "Session", "Generated title"],
  ["New session", "Session", "New session"],
  ["New session - custom", "Session", "New session - custom"],
])("session tab title %p with fallback %p is %p", (title, fallback, expected) => {
  expect(sessionTabTitle(title, fallback)).toBe(expected)
})
