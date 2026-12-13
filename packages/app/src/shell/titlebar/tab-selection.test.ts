import { expect, test } from "bun:test"
import { selectTabs, menuKeys, openedProject } from "./tab-selection"

test("range skips collapsed members and falls back to active; menus follow global order", () => {
  const visible = ["a", "b", "d"]
  const range = selectTabs({ keys: [], anchor: "c" }, visible, "d", "b", true)
  expect(range.keys).toEqual(["b", "d"])
  const added = selectTabs(range, visible, "d", "a", false)
  expect(menuKeys(added.keys, visible, "d")).toEqual(visible)
  const removed = selectTabs(added, visible, "d", "b", false)
  expect(menuKeys(removed.keys, visible, "b")).toEqual(["b"])
})

test("opened directory overrides repository, closed worktrees do not qualify", () => {
  const root = { worktree: "/p" }
  const child = { worktree: "/p/sub" }
  expect(openedProject([root, child], "/p/sub/", root.worktree)).toBe(child)
  expect(openedProject([root], "/p/sub", root.worktree)).toBe(root)
  expect(openedProject([root], "/p/sub", "/p/closed")).toBeUndefined()
})
