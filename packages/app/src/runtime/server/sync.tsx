import type { Config, Project } from "@/runtime/server/types"
import { createEffect, getOwner, onCleanup, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { type ServerSDK } from "./client"
import {
  bootstrapGlobal,
  loadGlobalConfigQuery,
  loadPathQuery,
  loadProjects,
  loadProjectsQuery,
} from "./global-sync/bootstrap"
import { createChildStoreManager } from "./global-sync/child-store"
import type { GlobalStore, ProjectMeta } from "./global-sync/types"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/solid-query"
import { directoryKey, normalizeProjectInfo, updateProjectInfo } from "./global-sync/utils"
import { persisted } from "@/runtime/persistence/storage"
import { createConnectionSync } from "./server-sync/connection"
import { createRecoveryQueue } from "./server-sync/recovery"
import type { Data } from "@opencode/client/solid"
import type { LocationRef } from "@opencode/client/promise"
import { createWorktreeInventory, withWorktreeInventory, worktreeInventoryViewKey } from "@/workspaces/inventory"
import { showToast } from "@/shell/notifications/toast"
import { toaster } from "@opencode/ui/toast"
import { formatServerError } from "./errors"

export function createServerSyncContext(
  serverSDK: ServerSDK,
  data: Data,
  currentLocation: () => LocationRef | undefined,
) {
  const language = useLanguage()
  const owner = getOwner()

  if (!owner) throw new Error("ServerSync must be created within owner")

  const connected = () => serverSDK.connection.status() === "connected"

  const [configQuery, pathQuery] = useQueries(() => ({
    queries: [
      { ...loadGlobalConfigQuery(serverSDK.scope), enabled: connected() },
      { ...loadPathQuery(serverSDK.scope, null, serverSDK.api.location), enabled: connected() },
    ],
  }))

  const [globalStore, setGlobalStore] = createStore<GlobalStore>({
    project: [],
    provider_auth: {},
    get path() {
      const EMPTY = { state: "", config: "", worktree: "", directory: "", home: "" }

      if (pathQuery.isPending) return EMPTY

      return pathQuery.data ?? EMPTY
    },
    get config() {
      if (configQuery.isPending) return {}

      return configQuery.data ?? {}
    },
  })

  const queryClient = useQueryClient()

  const worktrees = createWorktreeInventory({
    scope: serverSDK.scope,
    queryClient,
    api: () => serverSDK.api.worktree,
    updated: (projectID, items) => {
      setGlobalStore("project", (projects) =>
        projects.map((project) => (project.id === projectID ? withWorktreeInventory(project, items) : project)),
      )

      for (const key of [
        worktreeInventoryViewKey(serverSDK.scope, projectID),
        worktreeInventoryViewKey(serverSDK.scope),
      ]) {
        queryClient.setQueryData<Project[]>(key, (projects) =>
          projects?.map((project) => (project.id === projectID ? withWorktreeInventory(project, items) : project)),
        )
      }
    },
  })

  const bootstrap = useQuery(() => ({
    queryKey: [serverSDK.scope, "bootstrap"],
    queryFn: async ({ signal }) => {
      await bootstrapGlobal({
        serverAPI: serverSDK.api,
        scope: serverSDK.scope,
        setGlobalStore,
        queryClient,
        signal,
      })

      return Date.now()
    },
    enabled: connected(),
    retry: false,
  }))

  const children = createChildStoreManager({
    owner,
    scope: serverSDK.scope,
    persist: persisted,
    translate: language.t,
    data,
    global: {
      get path() {
        return globalStore.path
      },
    },
  })

  // The first stream enables the query; later streams restart its reads without clearing what is already rendered.
  const connection = createConnectionSync({
    status: serverSDK.connection.status,
    invalidate: () => {
      const scope = serverSDK.scope

      for (const queryKey of [[scope, "bootstrap"], [scope, "project"], [scope, null, "path"]]) {
        void queryClient.cancelQueries({ queryKey, exact: true })
      }

      void queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[0] === scope,
        refetchType: "none",
      })
    },
    connected: (info) => {
      if (info.restart) void bootstrap.refetch({ cancelRefetch: true })
    },
  })

  const recovery = createRecoveryQueue(() => !connected() || !connection.live() || bootstrap.isFetching)
  createEffect(() => recovery.resume())
  onCleanup(() => recovery.dispose())

  createEffect(() => {
    if (!connected() || bootstrap.isFetching || !bootstrap.isError) return

    const description = formatServerError(bootstrap.error, language.t)

    // Publishing reads the live toast list. Tracking it would dismiss and recreate this toast on every update.
    const id = untrack(() =>
      showToast({
        variant: "error",
        title: language.t("toast.project.reloadFailed.title", { project: serverSDK.url }),
        description,
        persistent: true,
        actions: [
          {
            label: language.t("common.retry"),
            onClick: () => {
              if (connected()) void bootstrap.refetch()
            },
          },
        ],
      }),
    )

    onCleanup(() => toaster.dismiss(id))
  })

  function key(ref: LocationRef) {
    return JSON.stringify([directoryKey(data.location.info(ref)?.directory ?? ref.directory), ref.workspaceID])
  }

  function location(ref: LocationRef, options: { signal: AbortSignal; start: () => void; ready: () => void }) {
    const id = key(ref)

    return recovery.push(
      id,
      async (ready, wanted) => {
        // The key compares paths; the native read still receives the exact requested Location.
        await data.location.syncInfo(ref)

        if (!wanted() || !connected()) return

        ready()
        await data.location.sync(ref)
      },
      {
        ...options,
        priority: () => {
          const current = currentLocation()

          return current && key(current) === id ? 1 : 0
        },
      },
    )
  }

  // Mirrors the server's list: unarchived projects, most recently active first. Unknown projects join the list and
  // archived ones leave it.
  function applyProjectUpdate(update: Parameters<typeof updateProjectInfo>[1]) {
    setGlobalStore("project", (projects) => {
      const rest = projects.filter((project) => project.id !== update.id)

      if (update.time.archived) return rest

      const previous = projects.find((project) => project.id === update.id)

      // The wire payload carries no worktrees; keep the inventory this project already loaded.
      const next = withWorktreeInventory(
        previous ? updateProjectInfo(previous, update) : normalizeProjectInfo(update),
        worktrees.cached(update.id),
      )

      return [...rest, next].toSorted(
        (a, b) => b.time.active - a.time.active || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
    })
  }

  // Observes the list the bootstrap loads without fetching it again, so readers can tell "no projects" from "not loaded".
  const projectsQuery = useQuery(() => ({
    ...loadProjectsQuery(serverSDK.scope, serverSDK.api.project),
    enabled: false,
  }))

  const refreshProjects = () =>
    loadProjects({ scope: serverSDK.scope, project: serverSDK.api.project, setGlobalStore, queryClient })

  const unsub = serverSDK.event.listen((event) => {
    connection.handleEvent({ type: event.type })

    if (event.type === "project.updated") applyProjectUpdate(event.data)

    if (event.type === "worktree.updated") {
      void worktrees.list(event.data.projectID)
      void bootstrap.refetch()

      return
    }

    if (!event.location && (event.type === "config.updated" || event.type === "agent.updated")) bootstrap.refetch()
  })

  onCleanup(unsub)

  const projectApi = {
    update: applyProjectUpdate,
    ready: () => projectsQuery.isSuccess,
    refresh: refreshProjects,
    meta(directory: string, patch: ProjectMeta) {
      children.projectMeta(directory, patch)
    },
  }

  const updateConfigMutation = useMutation(() => ({
    mutationFn: async (config: Config) => {
      // TODO: Restore config updates when the V2 client exposes a config API.
      // await serverSDK.api.experimental.config.update({ config })
      throw new Error(`Config updates are unavailable: ${Object.keys(config).length} fields were not saved`)
    },
    onSuccess: () => {
      bootstrap.refetch()
      data.location.provider.invalidate()
      data.location.model.invalidate()
      void Promise.all([data.location.provider.sync(), data.location.model.sync()])
    },
  }))

  return {
    data: globalStore,
    set: setGlobalStore,
    child: children.child,
    location,
    updateConfig: updateConfigMutation.mutateAsync,
    project: projectApi,
    worktrees,
  }
}

export type ServerSync = ReturnType<typeof createServerSyncContext>
