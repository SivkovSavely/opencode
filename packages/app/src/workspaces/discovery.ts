import type { OpenCodeClient, WorktreeDirectory } from "@opencode/client/promise"

const clients = new WeakMap<
  object,
  Map<string, { items?: WorktreeDirectory[]; pending?: Promise<WorktreeDirectory[] | undefined> }>
>()

export function worktreeDiscoveryKey(input: {
  scope: string
  directory: string
  project: { id?: string; worktree: string; sandboxes?: readonly string[] }
}) {
  return JSON.stringify([
    input.scope,
    input.directory,
    input.project.id,
    input.project.worktree,
    input.project.sandboxes ?? [],
  ])
}

/** On-demand only. A successful empty inventory is authoritative; failures retain only this context's data. */
export function discoverWorktrees(
  api: { worktree: Pick<OpenCodeClient["worktree"], "refresh" | "list"> },
  key: string,
  projectID: string,
) {
  const contexts =
    clients.get(api) ??
    new Map<string, { items?: WorktreeDirectory[]; pending?: Promise<WorktreeDirectory[] | undefined> }>()

  clients.set(api, contexts)
  const state = contexts.get(key) ?? {}
  contexts.set(key, state)

  if (state.pending) return state.pending
  state.pending = api.worktree
    .refresh({ projectID })
    .then(() => api.worktree.list({ projectID }))
    .then(
      (items) => (state.items = items),
      () => state.items,
    )
    .finally(() => {
      state.pending = undefined
    })

  return state.pending
}
