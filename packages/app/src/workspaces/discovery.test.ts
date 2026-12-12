import { expect, test } from "bun:test"
import { discoverWorktrees, worktreeDiscoveryKey } from "./discovery"

test("coalesces only the same client/context and revalidates on every later open", async () => {
  const calls: string[] = []
  const releases: (() => void)[] = []

  const api = {
    worktree: {
      refresh: async ({ projectID }: { projectID: string }) => {
        calls.push(projectID)
        await new Promise<void>((resolve) => releases.push(resolve))
      },
      list: async () => [],
    },
  }

  const first = discoverWorktrees(api, "a", "project-a")
  expect(discoverWorktrees(api, "a", "project-a")).toBe(first)
  const other = discoverWorktrees(api, "b", "project-b")
  expect(calls).toEqual(["project-a", "project-b"])
  releases.splice(0).forEach((release) => release())
  expect(await first).toEqual([])
  await other
  const reopened = discoverWorktrees(api, "a", "project-a")
  expect(calls).toHaveLength(3)
  releases.splice(0).forEach((release) => release())
  await reopened
})

test("empty is authoritative and a failed refresh retains only the same context's valid inventory", async () => {
  let failed = false
  let items = [{ directory: "/external" }]

  const api = {
    worktree: {
      refresh: async () => {
        if (failed) throw new Error("offline")
      },
      list: async () => items,
    },
  }

  expect(await discoverWorktrees(api, "a", "project")).toEqual(items)
  failed = true
  expect(await discoverWorktrees(api, "a", "project")).toEqual(items)
  expect(await discoverWorktrees(api, "b", "project")).toBeUndefined()
  failed = false
  items = []
  expect(await discoverWorktrees(api, "a", "project")).toEqual([])
  failed = true
  expect(await discoverWorktrees(api, "a", "project")).toEqual([])
})

test("discovery identity includes scope, current directory, project root and sandbox state", () => {
  const source = {
    scope: "server-a",
    directory: "/linked",
    project: { id: "p", worktree: "/root", sandboxes: ["/known"] },
  }

  const key = worktreeDiscoveryKey(source)
  expect(worktreeDiscoveryKey({ ...source, scope: "server-b" })).not.toBe(key)
  expect(worktreeDiscoveryKey({ ...source, directory: "/other" })).not.toBe(key)
  expect(worktreeDiscoveryKey({ ...source, project: { ...source.project, id: "q" } })).not.toBe(key)
  expect(worktreeDiscoveryKey({ ...source, project: { ...source.project, worktree: "/other" } })).not.toBe(key)
  expect(worktreeDiscoveryKey({ ...source, project: { ...source.project, sandboxes: [] } })).not.toBe(key)
})
