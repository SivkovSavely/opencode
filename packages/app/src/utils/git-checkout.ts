import type { Path } from "@opencode-ai/sdk/v2/client"

export type GitCheckouts = NonNullable<Path["gitCheckouts"]>

export function contains(directory: string, root: string) {
  return !!root && (directory === root || directory.startsWith(root.endsWith("/") ? root : `${root}/`))
}

export function checkout(directory: string, checkouts: readonly GitCheckouts[], key: (path: string) => string) {
  let match: (GitCheckouts & { root: string; path: string; linkedCheckout: boolean }) | undefined
  for (const repository of checkouts) {
    for (const path of [repository.primary, ...repository.linked]) {
      const root = key(path)
      const linkedCheckout = root !== key(repository.primary)
      if (match && root.length < match.root.length) continue
      if (match && root === match.root && (linkedCheckout || !match.linkedCheckout)) continue
      if (contains(directory, root)) match = { ...repository, root, path, linkedCheckout }
    }
  }
  return match
}

export function conflictsWithRepository(
  directory: string,
  found: GitCheckouts & { root: string; path: string },
  projects: readonly { id?: string; worktree: string; sandboxes?: string[] }[],
  key: (path: string) => string,
  projectID?: string,
) {
  const primary = key(found.primary)
  const binding = projectID ? projects.find((project) => project.id === projectID) : undefined
  if (
    binding?.sandboxes?.some((sandbox) => contains(directory, key(sandbox))) &&
    !projects.some((project) => key(project.worktree) === primary && project.id === projectID)
  )
    return true
  return projects.some((project) => {
    const root = key(project.worktree)
    // A competing nested sandbox can veto inheritance, but cannot establish it.
    if (
      !binding &&
      root !== primary &&
      project.sandboxes?.some((sandbox) => {
        const path = key(sandbox)
        return path.length > found.root.length && contains(directory, path)
      })
    )
      return true
    if (!contains(directory, root)) return false
    if (root.length > found.root.length) return true
    if (root !== found.root || root !== key(found.path)) return false
    return !project.sandboxes?.some((sandbox) => key(sandbox) === primary)
  })
}
