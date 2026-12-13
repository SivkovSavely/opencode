import { comparablePath, containsDirectory } from "@opencode/util/path"
import { ProjectAppearance } from "@opencode/schema/project-appearance"
import { Schema } from "effect"
import type { LocalProject } from "@/shell/state/layout"

export type Appearances = ReadonlyMap<string, ProjectAppearance.Fields>

const decode = Schema.decodeUnknownSync(ProjectAppearance.Snapshot)

const fields = ["name", "icon", "color"] as const

export function validProjectImage(value: string) {
  return Schema.is(ProjectAppearance.Fields)({ icon: value })
}

export function presentation<T extends LocalProject>(project: T, entries: Appearances, directory = project.worktree, exact = false): T {
  const key = comparablePath(directory)
  const primary = comparablePath(project.worktree)
  const linked = project.id !== "global" && (containsDirectory(primary, key) || project.worktrees?.some((tree) => containsDirectory(tree.directory, key)))
  const own = exact || entries.has(key) || !linked
  const entry = entries.get(own ? key : primary)

  if (own && directory !== project.worktree) project = { ...project, worktree: directory }

  if (!entry) return project
  const hide = entry.icon === null || !!entry.color

  return {
    ...project,
    name: entry.name === undefined ? project.name : entry.name ?? undefined,
    icon: {
      color: entry.color === undefined ? project.icon?.color : entry.color ?? undefined,
      override: entry.icon ?? (hide ? undefined : project.icon?.override),
      url: hide ? undefined : project.icon?.url,
    },
  }
}

export function createAppearanceSync(remote: {
  list: (signal: AbortSignal) => Promise<ProjectAppearance.Snapshot>
  update: (patch: ProjectAppearance.Patch, signal: AbortSignal) => Promise<ProjectAppearance.Snapshot>
  publish: (entries: Appearances) => void
}) {
  const lifetime = new AbortController()
  let revision = -1
  let queue = Promise.resolve()

  function accept(snapshot: ProjectAppearance.Snapshot, signal: AbortSignal) {
    signal.throwIfAborted()

    if (snapshot.revision <= revision) return
    const entries = new Map(Object.entries(snapshot.entries).map(([key, entry]) => [comparablePath(key), entry]))
    revision = snapshot.revision
    remote.publish(entries)
  }

  return {
    async refresh() {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)])
      const snapshot = decode(await remote.list(signal))
      accept(snapshot, signal)
    },
    update(patch: ProjectAppearance.Patch, cancel = AbortSignal.timeout(15_000)) {
      const signal = AbortSignal.any([lifetime.signal, cancel])

      const next = queue.then(async () => {
        signal.throwIfAborted()
        const directory = comparablePath(patch.directory)
        const request = Schema.decodeUnknownSync(ProjectAppearance.Patch)({ ...patch, directory })
        const snapshot = decode(await remote.update(request, signal))
        const saved = snapshot.entries[directory]

        if (!saved || fields.some((key) => patch[key] !== undefined && saved[key] !== patch[key]))
          throw new Error()
        accept(snapshot, signal)
      })

      queue = next.catch(() => undefined)

      return next
    },
    dispose: () => lifetime.abort(),
  }
}
