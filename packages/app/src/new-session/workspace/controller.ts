import { createComputed, createEffect, createMemo, createResource, createSignal, onCleanup } from "solid-js"
import { transitionDestination } from "./destination-machine"
import { createStore } from "solid-js/store"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"
import { useSettings } from "@/settings/model"
import { useTabs } from "@/shell/tabs/tabs"
import { ServerConnection } from "@/runtime/server/registry"
import { normalizeProjectInfo } from "@/runtime/server/global-sync/utils"
import { sameDirectory } from "@opencode/util/path"
import { discoverWorktrees, worktreeDiscoveryKey } from "@/workspaces/discovery"
import {
  isWorkspaceDirectory,
  workspaceDefaultSelection,
  workspaceSelectionDestination,
  workspaceSelectionDirectories,
} from "@/workspaces/paths"

export function resolveNewSessionWorktree(input: {
  enabled: boolean
  selected?: string
  directory?: string
  fallback?: string
}) {
  // An explicitly placed draft (for example from an automation) can start in a subdirectory,
  // including a non-Git folder. Its initial destination is not the user's default worktree.
  if (input.selected && input.directory && sameDirectory(input.selected, input.directory)) return input.directory

  if (!input.enabled) return "main"

  if (input.selected) return input.selected

  return input.fallback ?? "main"
}

function checkoutDirectory(worktree: string, root: string) {
  return worktree === "main" || worktree === "create" ? root : worktree
}

export function resolveNewSessionBranch(input: {
  worktree: string
  root: string
  createBranch?: string
  worktreeBranch: (worktree: string) => string | undefined
}) {
  if (input.worktree === "create" && input.createBranch) return input.createBranch

  return input.worktreeBranch(checkoutDirectory(input.worktree, input.root))
}

export function resolveNewSessionGit(input: { projectVcs?: string; branch?: string }) {
  return input.projectVcs === "git" || input.branch !== undefined
}

export function cycleNewSessionWorktree(input: { current: string; existing?: string }) {
  if (input.current === "main") return "create"

  if (input.current === "create") return input.existing ?? "main"

  return "main"
}

export function createNewSessionWorkspaceController(input: {
  draftID?: string
  name?: () => string | undefined
  nameWorkspace?: () => void
  selectedWorktree: () => string | undefined
  selectedBranch: () => string | undefined
  setSelectedWorktree: (worktree: string | undefined) => void
  setSelectedBranch: (branch: string | undefined) => void
}) {
  const sdk = useWorkspaceLocation()
  const serverSDK = useServerSDK()
  const data = useData()
  const settings = useSettings()
  const tabs = useTabs()

  const [state, setState] = createStore<{ existing?: { projectID: string; directory: string } }>({})

  const currentProject = createMemo(() => {
    const projectID = data.location.info({ directory: sdk().directory })?.project.id
    const current = projectID ? data.project.get(projectID) : undefined

    return current ? normalizeProjectInfo(current) : undefined
  })

  const worktreeSource = createMemo(
    () => {
      const project = currentProject()

      return project && project.vcs === "git"
        ? {
            projectID: project.id,
            key: worktreeDiscoveryKey({ scope: serverSDK.scope, directory: sdk().ref.directory, project }),
            api: serverSDK.api,
          }
        : undefined
    },
    undefined,
    { equals: (a, b) => a?.key === b?.key && a?.api === b?.api },
  )

  const [worktrees, worktreeActions] = createResource(worktreeSource, async (source) => ({
    source,
    items: await discoverWorktrees(source.api, source.key, source.projectID),
  }))

  onCleanup(
    serverSDK.event.listen((event) => {
      if (event.type === "worktree.updated" && event.data.projectID === currentProject()?.id)
        void worktreeActions.refetch()
    }),
  )
  // `latest` only skips Suspense once the resource has resolved at least once. Before that it
  // behaves like a plain read, which holds the transition that opens the New Session tab until
  // the worktree list returns.
  const worktreesLoaded = () => worktrees.state === "ready" || worktrees.state === "refreshing"

  const worktreeInventory = createMemo(() => {
    const loaded = worktreesLoaded() ? worktrees.latest : undefined

    return loaded?.source === worktreeSource() ? loaded?.items : undefined
  })

  const worktreeItems = createMemo(() => {
    const project = currentProject()

    if (!project) return []

    return worktreeInventory() ?? project.worktrees
  })

  const worktreeDirectories = createMemo(() => {
    const project = currentProject()

    if (!project) return []

    return workspaceSelectionDirectories(project, worktreeInventory())
  })

  const managedWorktrees = createMemo(() => {
    const project = currentProject()

    if (!project) return 0

    return worktreeItems().filter(
      (item) => item.strategy !== undefined && !sameDirectory(project.worktree, item.directory),
    ).length
  })

  const visible = createMemo(() =>
    resolveNewSessionGit({
      projectVcs: currentProject()?.vcs,
      branch: data.location.vcs.info({ directory: sdk().directory })?.branch.current,
    }),
  )

  const init = () => createSignal<ReturnType<typeof transitionDestination>>({ type: "default" })
  const [destination, update] = input.draftID ? tabs.state(tabs.draft(input.draftID), "destination", init) : init()

  const refreshDestination = () => {
    const project = currentProject()

    const event = {
      type: "refresh",
      directory: input.selectedWorktree(),
      source: sdk().directory,
      owner: project && { scope: serverSDK.scope, project: project.id, root: project.worktree },
      inventory: worktreeInventory(),
    } as const

    update((state) => transitionDestination(state, event))
  }

  createComputed(refreshDestination)

  const fallback = createMemo(() => {
    const project = currentProject()

    if (!project) return "main"

    if (!sameDirectory(project.worktree, sdk().directory)) return sdk().directory

    return workspaceDefaultSelection(
      settings.workspaces.defaultDestination(),
      settings.workspaces.lastUsed(serverSDK.scope, project.id),
    )
  })

  const value = createMemo(() =>
    resolveNewSessionWorktree({
      enabled: visible(),
      directory: sdk().directory,
      selected: input.selectedWorktree(),
      fallback: fallback(),
    }),
  )

  // A draft opened from a worktree session keeps that worktree as its directory; Local still runs in the main checkout.
  const projectRoot = createMemo(
    () =>
      data.location.info({ directory: sdk().directory })?.project.canonical ??
      currentProject()?.worktree ??
      sdk().directory,
  )

  createEffect(() => {
    void Promise.all([
      data.location.syncInfo({ directory: sdk().directory }),
      data.project.sync(),
      data.location.vcs.sync({ directory: sdk().directory }),
    ]).catch(() => undefined)
  })
  createEffect(() => {
    if ((value() !== "main" && value() !== "create") || sameDirectory(projectRoot(), sdk().directory)) return
    void data.location.vcs.sync({ directory: projectRoot() }).catch(() => undefined)
  })
  // Only the selected worktree feeds the branch label. Syncing every worktree in the inventory boots
  // each one on the server, which then emits `agent.updated` and makes the client run the full
  // catalog fan-out for every directory.
  createEffect(() => {
    const selection = value()

    if (selection === "main" || selection === "create") return
    const project = currentProject()

    if (project) setState("existing", { projectID: project.id, directory: selection })
    void data.location.vcs.sync({ directory: selection }).catch(() => undefined)
  })

  const branch = createMemo(() =>
    resolveNewSessionBranch({
      worktree: value(),
      root: projectRoot(),
      createBranch: input.selectedBranch(),
      worktreeBranch: (worktree) => data.location.vcs.info({ directory: worktree })?.branch.current,
    }),
  )

  // A missing checkout is loading; a loaded checkout may have a detached HEAD.
  const checkout = createMemo(() => {
    const info = data.location.vcs.info({ directory: checkoutDirectory(value(), projectRoot()) })

    return info ? { branch: info.branch.current } : undefined
  })

  const remember = (worktree = value()) => {
    const project = currentProject()

    if (!project) return
    tabs.initializeDraftWorktrees(ServerConnection.key(serverSDK.server), sdk().directory, fallback())
    const local = workspaceSelectionDestination(worktree, project.worktree) === "main"
    settings.workspaces.setLastUsed(serverSDK.scope, project.id, local ? "local" : "workspace")
  }

  const select = (worktree: string) => {
    if (worktree !== "create" || value() !== "create") input.setSelectedBranch(undefined)
    input.setSelectedWorktree(worktree)
    update((state) => transitionDestination(state, { type: "choose", directory: worktree }))
    refreshDestination()
    remember(worktree)
  }

  // The remembered worktree may have been removed since it was selected. Cycling to a directory the
  // inventory no longer contains would resolve back to the fallback and leave the cycle stuck.
  const existing = () => {
    const project = currentProject()
    const previous = state.existing

    if (!project || previous?.projectID !== project.id) return

    if (!worktreeDirectories().some((item) => sameDirectory(item, previous.directory))) return

    return previous.directory
  }

  return {
    selection: {
      value,
      name: () => input.name?.(),
      reconfirm: () => destination().type === "reconfirm",
      workspace: createMemo(() => {
        const project = currentProject()
        const current = value()

        if (current === "create") return true

        if (current === "main" || !project) return false

        if (isWorkspaceDirectory(project, current) || worktreeInventory() === undefined) return true

        return worktreeDirectories().some((item) => sameDirectory(item, current))
      }),
      reset: () => {
        input.setSelectedWorktree(undefined)
        input.setSelectedBranch(undefined)
      },
      remember,
      set: (worktree: string) => {
        if (worktree === "create" && input.nameWorkspace) return input.nameWorkspace()
        select(worktree)
      },
      branch: (branch: string) => input.setSelectedBranch(branch),
      cycle: () => select(cycleNewSessionWorktree({ current: value(), existing: existing() })),
    },
    project: {
      refresh: () => {
        void worktreeActions.refetch()
      },
      root: projectRoot,
      workspaces: worktreeDirectories,
      managed: managedWorktrees,
      git: visible,
    },
    bar: {
      visible,
      branch,
      checkout,
    },
    branches: (search: string, signal?: AbortSignal) =>
      serverSDK.api.vcs.branch
        .list({ location: { directory: projectRoot() }, search, limit: 50 }, { signal })
        .then((response) => response.data),
  }
}

export type NewSessionWorkspaceController = ReturnType<typeof createNewSessionWorkspaceController>
