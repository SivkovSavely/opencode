import type { Path } from "@opencode-ai/sdk/v2/client"
import { projectForDirectory } from "@/context/global-sync/utils"
import { displayName, draftProjectName, projectForSession } from "@/pages/layout/helpers"
import { checkoutKey, checkoutPath, pathKey, type CheckoutPathStyle } from "@/utils/path-key"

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
  style?: CheckoutPathStyle,
) {
  const pending = tab.worktree === "create"
  const key = (path: string) => checkoutKey(path, style)
  const directory = key(tab.directory)
  const exact = (root: string) => opened.find((project) => key(project.worktree) === root)
  const project = projectForSession({ projectID: tab.projectID ?? "", directory: tab.directory }, projects)
  const label = () =>
    tab.type === "draft"
      ? draftProjectName(tab, opened, projects)
      : displayName(
          opened.find((project) => pathKey(project.worktree) === pathKey(tab.directory)) ??
            project ?? { worktree: tab.directory },
        )

  if (pending) return tab.workspaceName ? `${label()} \u00b7 ${tab.workspaceName.name}` : label()
  const base = checkout(directory, gitCheckouts, key)
  const repository = base && [base.primary, ...base.linked].map(key)
  const local = tab.worktree === "main"
  const destination = local
    ? (tab.projectID
        ? projects.find((project) => project.id === tab.projectID)
        : (projectForDirectory(tab.directory, projects) ?? localProject(directory, projects, key, base))
      )?.worktree
    : tab.worktree
  const destinationKey = destination ? key(destination) : undefined
  const selected = destinationKey ? checkout(destinationKey, gitCheckouts, key) : local ? undefined : base
  if (!selected?.linkedCheckout) return label()
  if (local && selected.root !== destinationKey) return label()

  const path = checkoutPath(selected.path, style)
  const workspace = path.slice(path.lastIndexOf("/") + 1)
  if (local) return `${label()} \u00b7 ${workspace}`
  const presentation =
    exact(directory) ??
    (base && (exact(base.root) ?? exact(key(base.primary)))) ??
    project ??
    (repository && projects.find((project) => repository.includes(key(project.worktree))))
  return `${presentation ? displayName(presentation) : label()} \u00b7 ${workspace}`
}

function localProject(
  directory: string,
  projects: Project[],
  key: (path: string) => string,
  checkout?: GitCheckouts & { root: string },
) {
  const roots = projects.map((project) => ({
    project,
    paths: [project.worktree, ...(project.sandboxes ?? [])].map(key),
  }))
  const exact = roots.filter(({ paths }) => paths.includes(directory))
  if (exact.length) return exact.length === 1 ? exact[0]?.project : undefined
  if (!checkout) return
  // An enclosing Git snapshot cannot establish a draft's binding across a nested project.
  if (roots.some(({ paths }) => paths.some((root) => root.length > checkout.root.length && contains(directory, root))))
    return
  const repository = [checkout.primary, ...checkout.linked].map(key)
  const matches = roots.filter(({ paths }) => paths.some((root) => repository.includes(root)))
  if (matches.length === 1) return matches[0]?.project
}

function contains(directory: string, root: string) {
  return root && (directory === root || directory.startsWith(root.endsWith("/") ? root : `${root}/`))
}

function checkout(directory: string, checkouts: readonly GitCheckouts[], key: (path: string) => string) {
  let match: (GitCheckouts & { root: string; path: string; linkedCheckout: boolean }) | undefined
  for (const repository of checkouts) {
    for (const path of [repository.primary, ...repository.linked]) {
      const root = key(path)
      const linkedCheckout = root !== key(repository.primary)
      if (match && root.length < match.root.length) continue
      // If a former linked path is now its own repository, its primary record wins.
      if (match && root === match.root && (linkedCheckout || !match.linkedCheckout)) continue
      if (contains(directory, root)) match = { ...repository, root, path, linkedCheckout }
    }
  }
  return match
}
