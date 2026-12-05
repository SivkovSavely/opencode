import { createEffect, createMemo, createSignal } from "solid-js"
import { createQuery, skipToken } from "@tanstack/solid-query"
import { useSDK } from "@/context/sdk"
import { useServerSync } from "@/context/server-sync"
import { useSync } from "@/context/sync"

// const workspaceBarEnabled = import.meta.env.VITE_OPENCODE_CHANNEL !== "prod"
const workspaceBarEnabled = true

export function resolveNewSessionWorktree(input: {
  enabled: boolean
  selected?: string
  directory: string
  projectWorktree?: string
  workspaces?: string[]
}) {
  if (!input.enabled) return "main"
  if (input.selected) {
    if (input.selected === "main" || input.selected === "create" || input.selected === input.projectWorktree)
      return input.selected
    if (input.workspaces && !input.workspaces.includes(input.selected)) return "main"
    return input.selected
  }
  if (input.projectWorktree && input.directory !== input.projectWorktree) return input.directory
  return "main"
}

export function normalizeNewSessionWorktree(value: string, directory: string, projectWorktree?: string) {
  if (value === "main" && projectWorktree !== directory) return projectWorktree
  return value
}

export function resolveNewSessionGitDirectory(worktree: string, projectWorktree: string | undefined) {
  if (worktree === "main" || worktree === "create") return projectWorktree
  return worktree
}

export function createNewSessionWorkspaceListController<Client extends object>(input: {
  current: () => {
    client: Client
    scope: string
    directory: string
    project?: { id: string; worktree: string; vcs?: string; sandboxes: string[] }
  }
  list: (client: Client) => Promise<string[]>
  refreshCheckouts: (client: Client) => Promise<void>
}) {
  const [discovered, setDiscovered] = createSignal<{
    client: Client
    key: string
    directories: string[]
    fresh: boolean
  }>()
  const inFlight = new Map<Client, Map<string, Promise<boolean>>>()
  const key = (context: ReturnType<typeof input.current>) =>
    [
      context.scope,
      context.directory,
      context.project?.id ?? "",
      context.project?.worktree ?? "",
      JSON.stringify(context.project?.sandboxes ?? []),
    ].join("\0")

  const currentResult = () => {
    const context = input.current()
    const result = discovered()
    if (result?.client !== context.client || result.key !== key(context)) return
    return result
  }
  const confirmed = () => currentResult()?.directories
  const workspaces = () => confirmed() ?? input.current().project?.sandboxes ?? []
  const pending = () => {
    const context = input.current()
    return inFlight.get(context.client)?.get(key(context))
  }

  const refresh = () => {
    const context = input.current()
    if (context.project?.vcs !== "git") return Promise.resolve(false)
    const contextKey = key(context)
    const requests = inFlight.get(context.client) ?? new Map<string, Promise<boolean>>()
    const pending = requests.get(contextKey)
    if (pending) return pending

    // Checkout identity is independent of the destination list and must not delay it.
    void input.refreshCheckouts(context.client).catch(() => undefined)
    const request = input
      .list(context.client)
      .then((directories) => {
        const current = input.current()
        if (current.client !== context.client || key(current) !== contextKey) return false
        setDiscovered({ client: context.client, key: contextKey, directories, fresh: true })
        return true
      })
      .catch(() => {
        // Keep the displayed list, but retry discovery before using it as a destination.
        const previous = currentResult()
        if (previous?.client === context.client && previous.key === contextKey) {
          setDiscovered({ ...previous, fresh: false })
        }
        return false
      })
      .finally(() => {
        requests.delete(contextKey)
        if (requests.size === 0 && inFlight.get(context.client) === requests) inFlight.delete(context.client)
      })
    requests.set(contextKey, request)
    inFlight.set(context.client, requests)
    return request
  }

  return { workspaces, refresh, discovered: confirmed, pending, needsRefresh: () => !currentResult()?.fresh }
}

export function createNewSessionWorkspaceController(input: {
  selectedWorktree: () => string | undefined
  setSelectedWorktree: (worktree: string) => void
}) {
  const sdk = useSDK()
  const sync = useSync()
  const serverSync = useServerSync()
  const workspaceList = createNewSessionWorkspaceListController({
    current: () => {
      const client = sdk()
      return { client, scope: client.scope, directory: client.directory, project: sync().project }
    },
    list: async (client) => {
      const result = await client.client.worktree.list()
      if (result.data === undefined) throw new Error("Failed to list worktrees")
      return result.data
    },
    refreshCheckouts: (client) => serverSync().refreshGitCheckouts(client.directory),
  })
  const visible = createMemo(() => workspaceBarEnabled && sync().project?.vcs === "git")
  const value = createMemo(() =>
    resolveNewSessionWorktree({
      enabled: visible(),
      selected: input.selectedWorktree(),
      directory: sdk().directory,
      projectWorktree: sync().project?.worktree,
      workspaces: workspaceList.discovered(),
    }),
  )
  const selectedWorkspace = () => {
    const selected = input.selectedWorktree()
    if (visible() && selected && selected !== "main" && selected !== "create" && selected !== sync().project?.worktree)
      return selected
  }
  createEffect(() => {
    const selected = selectedWorkspace()
    if (!selected) return
    const discovered = workspaceList.discovered()
    if (!discovered) void workspaceList.refresh()
    else if (!discovered.includes(selected)) input.setSelectedWorktree("main")
  })

  const resolveSubmission = () => {
    const client = sdk()
    const selected = input.selectedWorktree()
    // Let submission report the creation error if the canonical source is unknown.
    if (selected === "create") return selected
    const destination = () =>
      visible() ? normalizeNewSessionWorktree(value(), client.directory, sync().project?.worktree) : "main"
    if (selected && !sync().project) return Promise.resolve(undefined)
    const discovery = selectedWorkspace()
      ? (workspaceList.pending() ?? (workspaceList.needsRefresh() ? workspaceList.refresh() : undefined))
      : undefined
    if (!discovery) return destination() ?? client.directory
    return discovery.then((confirmed) => {
      const discovered = workspaceList.discovered()
      if (!confirmed || sdk() !== client || !discovered) return
      const current = input.selectedWorktree()
      // The confirmed result may have persisted the Local fallback for the removed selection.
      if (current !== selected && !(current === "main" && selected && !discovered.includes(selected))) return
      return destination()
    })
  }
  const projectRoot = createMemo(() => sync().project?.worktree ?? sdk().directory)
  const gitQuery = createQuery(() => {
    const client = sdk()
    const selection = value()
    const project = sync().project
    const directory = visible() ? resolveNewSessionGitDirectory(selection, project?.worktree) : undefined
    return {
      queryKey: [client.scope, client.url, project?.id, directory, "draft-git-head", selection],
      queryFn: directory
        ? async ({ signal }: { signal: AbortSignal }) =>
            (await client.client.vcs.get({ directory, checkoutRoot: "true" }, { signal })).data ?? null
        : skipToken,
      // Same-branch commits can change only a shared Git ref and never reach the HEAD watcher.
      refetchInterval: directory ? 5_000 : false,
      refetchOnMount: "always" as const,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      retry: false,
    }
  })

  return {
    selection: {
      value,
      set: input.setSelectedWorktree,
      resolveSubmission,
    },
    project: {
      root: projectRoot,
      workspaces: workspaceList.workspaces,
      refreshWorkspaces: workspaceList.refresh,
      git: () => sync().project?.vcs === "git",
    },
    bar: {
      visible,
      // Git status is optional and must not suspend the composer while it loads.
      git: () => (gitQuery.isSuccess ? gitQuery.data : undefined),
    },
  }
}

export type NewSessionWorkspaceController = ReturnType<typeof createNewSessionWorkspaceController>
