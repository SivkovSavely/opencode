import type { Path } from "@opencode-ai/sdk/v2/client"
import { displayName, draftProjectName, projectForSession } from "@/pages/layout/helpers"
import { pathKey } from "@/utils/path-key"

type Project = { id?: string; worktree: string; name?: string; sandboxes?: string[] }
type GitCheckouts = NonNullable<Path["gitCheckouts"]>
type Destination = {
  type?: "session" | "draft"
  directory: string
  projectID?: string
  worktree?: string
  workspaceName?: { name: string; generated: string }
}

export function tabSubtitle(
  tab: Destination,
  opened: Project[],
  projects: Project[],
  gitCheckouts: readonly GitCheckouts[] = [],
) {
  const pending = tab.worktree === "create"
  const directory = pathKey(tab.directory)
  const exact = (root: string) => opened.find((project) => pathKey(project.worktree) === root)
  const project = projectForSession({ projectID: tab.projectID ?? "", directory }, projects)
  const label = () =>
    tab.type === "draft"
      ? draftProjectName(tab, opened, projects)
      : displayName(exact(directory) ?? project ?? { worktree: tab.directory })

  if (pending) return tab.workspaceName ? `${label()} \u00b7 ${tab.workspaceName.name}` : label()
  if (tab.worktree === "main") return label()

  const base = checkout(directory, gitCheckouts)
  const selected = tab.worktree ? checkout(pathKey(tab.worktree), gitCheckouts) : base
  if (!selected?.linkedCheckout) return label()

  const repository = base && [base.primary, ...base.linked].map(pathKey)
  const presentation =
    exact(directory) ??
    (base && (exact(base.root) ?? exact(pathKey(base.primary)))) ??
    project ??
    (repository && projects.find((project) => repository.includes(pathKey(project.worktree))))
  const workspace = selected.root.slice(selected.root.lastIndexOf("/") + 1)
  return `${presentation ? displayName(presentation) : label()} \u00b7 ${workspace}`
}

function contains(directory: string, root: string) {
  return root && (directory === root || directory.startsWith(root.endsWith("/") ? root : `${root}/`))
}

function checkout(directory: string, checkouts: readonly GitCheckouts[]) {
  let match: (GitCheckouts & { root: string; linkedCheckout: boolean }) | undefined
  for (const repository of checkouts) {
    for (const path of [repository.primary, ...repository.linked]) {
      const root = pathKey(path)
      const linkedCheckout = path !== repository.primary
      if (match && root.length < match.root.length) continue
      // If a former linked path is now its own repository, its primary record wins.
      if (match && root === match.root && (linkedCheckout || !match.linkedCheckout)) continue
      if (contains(directory, root)) match = { ...repository, root, linkedCheckout }
    }
  }
  return match
}
