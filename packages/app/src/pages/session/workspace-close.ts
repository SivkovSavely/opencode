import type { Tab } from "@/context/tabs"
import { checkout, contains } from "@/utils/git-checkout"
import { checkoutKey } from "@/utils/path-key"

export function closeTarget(
  project: { worktree: string; vcs?: string; sandboxes: string[] } | undefined,
  selected: string | undefined,
  workspaces = project?.sandboxes,
) {
  if (!project?.worktree || project.vcs !== "git" || !selected || selected === "main" || selected === "create") return
  const key = checkoutKey(selected)
  if (key === checkoutKey(project.worktree)) return
  const found = checkout(key, [{ primary: project.worktree, linked: workspaces ?? [] }], checkoutKey)
  if (found?.linkedCheckout) return { root: project.worktree, directory: found.path }
}

export function workspaceTabs(tabs: Tab[], server: Tab["server"], directory: string, ids: Set<string>) {
  const key = checkoutKey(directory)
  return tabs.filter((tab) => {
    if (tab.server !== server) return false
    if (tab.type === "session") return ids.has(tab.sessionId)
    return contains(checkoutKey(tab.worktree ?? tab.directory), key)
  })
}

export async function removeWorkspace(
  target: { root: string; directory: string },
  sessions: { id: string; directory: string }[],
  remove: (input: { directory: string; worktreeRemoveInput: { directory: string } }) => Promise<{ data?: boolean }>,
) {
  const key = checkoutKey(target.directory)
  const ids = new Set(sessions.filter((s) => contains(checkoutKey(s.directory), key)).map((s) => s.id))
  const result = await remove({ directory: target.root, worktreeRemoveInput: { directory: target.directory } })
  if (result.data) return ids
}
