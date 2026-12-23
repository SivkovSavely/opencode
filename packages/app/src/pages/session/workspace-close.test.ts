import { expect, test } from "bun:test"
import type { Tab } from "@/context/tabs"
import { closeTarget, removeWorkspace, workspaceTabs } from "./workspace-close"

const project = { vcs: "git", worktree: "/main", sandboxes: ["/feature", "/main/"] }
const target = { root: "/main", directory: "/feature" }

test("only known non-main Git checkouts qualify, including newly discovered draft options", () => {
  expect(closeTarget(project, "/feature/")).toEqual(target)
  expect(closeTarget(project, "/feature/src")).toEqual(target)
  expect(closeTarget(project, "/feature-two")).toBeUndefined()
  expect(closeTarget({ ...project, sandboxes: [] }, "/feature", ["/feature"])).toEqual(target)
  expect(closeTarget(project, "/feature", [])).toBeUndefined()
  for (const value of ["main", "create", "/main", "/main/", "/unknown", undefined]) {
    expect(closeTarget(project, value)).toBeUndefined()
  }
  expect(closeTarget({ ...project, vcs: undefined }, "/feature")).toBeUndefined()
})

test("matches unloaded sessions and selected or directory-backed drafts only on the owning server", () => {
  const server = "local" as Tab["server"]
  const session = { type: "session", server, sessionId: "unloaded" } as const
  const draft = { type: "draft", server, draftID: "selected", directory: "/main", worktree: "/feature" } as const
  const direct = { ...draft, directory: "/feature/", draftID: "direct", worktree: undefined }
  const tabs: Tab[] = [
    session,
    draft,
    direct,
    { ...session, server: "remote" as Tab["server"] },
    { ...session, sessionId: "other" },
    { ...draft, draftID: "create", worktree: "create" },
  ]
  expect(workspaceTabs(tabs, server, "/feature", new Set(["unloaded"]))).toEqual([session, draft, direct])
})

test("removes via main, only returning exact workspace session IDs after success", async () => {
  const calls: unknown[] = []
  const sessions = [
    { id: "cold", directory: "/feature/" },
    { id: "other", directory: "/feature-two" },
  ]
  const ids = await removeWorkspace(target, sessions, async (input) => {
    calls.push(input)
    return { data: true }
  })
  expect(calls).toEqual([{ directory: "/main", worktreeRemoveInput: { directory: "/feature" } }])
  expect(ids).toEqual(new Set(["cold"]))
  expect(await removeWorkspace(target, sessions, async () => ({ data: false }))).toBeUndefined()
  await expect(
    removeWorkspace(target, sessions, async () => {
      throw new Error("offline")
    }),
  ).rejects.toThrow("offline")
})
