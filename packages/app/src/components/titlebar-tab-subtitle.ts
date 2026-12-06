import { checkout, conflictsWithRepository, contains, type GitCheckouts } from "@/utils/git-checkout"
import { projectForDirectory } from "@/context/global-sync/utils"
import { displayName, draftProjectName, projectForSession } from "@/pages/layout/helpers"
import { checkoutKey, checkoutPath, pathKey, type CheckoutPathStyle } from "@/utils/path-key"

type Project = { id?: string; worktree: string; name?: string; sandboxes?: string[] }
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
  presentation?: Project,
) {
  const pending = tab.worktree === "create"
  const key = (path: string) => checkoutKey(path, style)
  const directory = key(tab.directory)
  const exact = (root: string) => opened.find((project) => pathKey(project.worktree) === pathKey(root))
  const project = projectForSession({ projectID: tab.projectID ?? "", directory: tab.directory }, projects)
  const base = checkout(directory, gitCheckouts, key)
  const directoryProject =
    project ??
    (base?.linkedCheckout
      ? projects
          .filter(
            (project) => key(project.worktree).length > base.root.length && contains(directory, key(project.worktree)),
          )
          .sort((a, b) => key(b.worktree).length - key(a.worktree).length)[0]
      : undefined)
  const label = () =>
    tab.type === "draft"
      ? presentation
        ? displayName(presentation)
        : draftProjectName(tab, opened, projects)
      : displayName(
          presentation ??
            opened.find((project) => pathKey(project.worktree) === pathKey(tab.directory)) ??
            directoryProject ?? { worktree: tab.directory },
        )

  if (pending) return tab.workspaceName ? `${label()} \u00b7 ${tab.workspaceName.name}` : label()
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
  if (tab.worktree === undefined && conflictsWithRepository(directory, selected, projects, key, tab.projectID))
    return label()

  const path = checkoutPath(selected.path, style)
  const workspace = path.slice(path.lastIndexOf("/") + 1)
  if (local) return `${label()} \u00b7 ${workspace}`
  const resolved =
    presentation ??
    exact(tab.directory) ??
    (base && (exact(base.path) ?? exact(base.primary))) ??
    project ??
    (repository && projects.find((project) => repository.includes(key(project.worktree))))
  return `${resolved ? displayName(resolved) : label()} \u00b7 ${workspace}`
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
