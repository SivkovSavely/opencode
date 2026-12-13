import { expect, test } from "bun:test"
import type { ProjectAppearance } from "@opencode/schema/project-appearance"
import { createAppearanceSync, presentation, type Appearances } from "./project-appearance"

test("opened and saved directories use raw fields, never a sibling's presentation", () => {
  const project = { worktree: "/repo", name: "legacy", icon: { override: "old", url: "auto" }, sandboxes: ["/other"] }

  const entries: Appearances = new Map([
    ["/repo", { name: "primary" }],
    ["/repo/a", { name: null, color: "blue" }],
    ["/repo/b", { color: null }],
    ["/repo/c", { icon: null }],
  ])

  expect(presentation(project, entries, "/repo/a/")).toMatchObject({ name: undefined, icon: { override: undefined, url: undefined } })
  expect(presentation(project, entries, "/repo/b").icon.override).toBe("old")
  expect(presentation(project, entries, "/repo/c").icon.url).toBeUndefined()
  expect(presentation(project, entries, "/repo/d", true).name).toBe("legacy")
  expect(presentation(project, entries, "/repo/d").name).toBe("primary")
  expect(presentation(project, entries, "/other").name).toBe("legacy")
})

test("a failed write, stale read and disposed controller cannot overwrite confirmed edits", async () => {
  const read = Promise.withResolvers<ProjectAppearance.Snapshot>()
  const seen: Appearances[] = []

  const sync = createAppearanceSync({
    list: () => read.promise,
    update: async () => ({ revision: 3, entries: { "C:/Repo": { name: "new" } } }),
    publish: (entries) => seen.push(entries),
  })

  const loading = sync.refresh()
  await expect(sync.update({ directory: "C:/Repo", name: "wrong" })).rejects.toThrow()
  expect(seen).toHaveLength(0)
  await sync.update({ directory: "C:\\Repo\\", name: "new" })
  read.resolve({ revision: 2, entries: {} })
  await loading
  const late = sync.refresh()
  sync.dispose()
  await expect(late).rejects.toThrow()
  expect(seen).toHaveLength(1)
  expect(seen[0]?.get("C:/Repo")?.name).toBe("new")
})
