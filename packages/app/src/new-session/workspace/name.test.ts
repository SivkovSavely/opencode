import { expect, test } from "bun:test"
import { confirmedWorkspaceName, confirmWorkspaceName, workspaceSlug } from "./name"

test("F053 validates the normalized worktree name, not the raw input length", () => {
  expect(workspaceSlug("   ", "quiet-river")).toBe("quiet-river")
  expect(workspaceSlug(" --API / Δ 42__ ", "quiet-river")).toBe("api-42")
  expect(workspaceSlug("!!!", "quiet-river")).toBeUndefined()
  expect(workspaceSlug(" X ", "quiet-river")).toBe("x")
  expect(workspaceSlug(` ${"A".repeat(100)} `, "quiet-river")).toBe("a".repeat(100))
  expect(workspaceSlug("a".repeat(101), "quiet-river")).toBeUndefined()
})

test("F053 only a continuous named New selection retains its revision and blank fallback", () => {
  const first = confirmWorkspaceName("Api", "quiet-river")!
  const current = confirmedWorkspaceName({ worktree: "create", workspaceName: first })

  expect(confirmWorkspaceName(" API ", "quiet-river", current)).toEqual(first)
  expect(confirmWorkspaceName("", first.generated, current)?.name).toBe("quiet-river")
  expect(confirmedWorkspaceName({ worktree: "create" })).toBeUndefined()
  expect(confirmedWorkspaceName({ worktree: "create", workspaceName: { ...first, name: "bad!" } })).toBeUndefined()
  const local = confirmedWorkspaceName({ worktree: "main", workspaceName: first })

  expect(local).toBeUndefined()
  expect(confirmWorkspaceName("api", "quiet-river", local)?.revision).not.toBe(first.revision)
})
