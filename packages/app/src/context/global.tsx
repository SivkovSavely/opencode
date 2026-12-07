import { createSimpleContext } from "@opencode-ai/ui/context"
import { createEffect, createMemo, createRoot, onCleanup, useContext } from "solid-js"
import { createStore } from "solid-js/store"
import { createServerProjects, RECENTLY_CLOSED_DISPLAY_LIMIT, ServerConnection, useServer } from "./server"
import { pathKey } from "@/utils/path-key"
import { useServerHealth } from "@/utils/server-health"
import { createServerSdkContext } from "./server-sdk"
import { createServerSyncContext } from "./server-sync"
import { createServerProjectSync } from "./project-list-sync"
import { getOwner } from "solid-js/web"
import { QueryClient, QueryClientContext } from "@tanstack/solid-query"
import type { ServerScope } from "@/utils/server-scope"
import { applyProjectAppearance, createProjectPresentation, createServerProjectAppearance } from "./project-appearance"
import { usePlatform } from "./platform"
import { metrics } from "@/diagnostics/metrics"

export const { use: useGlobal, provider: GlobalProvider } = createSimpleContext({
  name: "Global",
  init: () => {
    onCleanup(metrics.observeQueries(useContext(QueryClientContext)?.()))
    const server = useServer()
    const serverHealth = useServerHealth(
      () => server.list,
      () => true,
    )
    const [store, setStore] = createStore({
      settings: {
        serverKey: undefined as ServerConnection.Key | undefined,
      },
    })

    const settingsServer = createMemo(() => {
      const list = server.list
      return list.find((conn) => ServerConnection.key(conn) === store.settings.serverKey) ?? list[0]
    })

    createEffect(() => {
      const conn = settingsServer()
      const key = conn ? ServerConnection.key(conn) : undefined
      if (store.settings.serverKey !== key) setStore("settings", "serverKey", key)
    })

    const serverCtxs = new Map<
      ServerConnection.Key,
      { dispose: () => void; serverCtx: ReturnType<typeof createServerCtx> }
    >()

    const owner = getOwner()

    const ensureServerCtx = (conn: ServerConnection.Any) => {
      const key = ServerConnection.key(conn)
      const existing = serverCtxs.get(key)
      if (existing) return existing.serverCtx
      const root = createRoot((dispose) => {
        const serverCtx = createServerCtx(
          () => server.list.find((item) => ServerConnection.key(item) === key) ?? conn,
          server.scope(key),
          server.projects.forServer(key),
        )
        return { dispose, serverCtx }
      }, owner as any)
      serverCtxs.set(key, root)
      return root.serverCtx
    }

    createMemo(() => {
      for (const conn of server.list) {
        ensureServerCtx(conn)
      }
    })

    createEffect(() => {
      for (const [key] of serverCtxs) {
        if (!server.list.find((conn) => ServerConnection.key(conn) === key)) {
          const { dispose } = serverCtxs.get(key)!
          dispose()
          serverCtxs.delete(key)
        }
      }
    })

    return {
      servers: {
        list: () => server.list,
        health: serverHealth,
      },
      settings: {
        server: {
          get key() {
            return store.settings.serverKey
          },
          selected: settingsServer,
          set(key: ServerConnection.Key) {
            if (store.settings.serverKey !== key) setStore("settings", "serverKey", key)
          },
        },
      },
      ensureServerCtx(conn: ServerConnection.Any) {
        return ensureServerCtx(conn)
      },
    }
  },
})

function createServerCtx(
  connection: () => ServerConnection.Any,
  scope: ServerScope,
  projects: ReturnType<typeof createServerProjects>,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnReconnect: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
    },
  })
  onCleanup(metrics.observeQueries(queryClient))
  const sdk = createServerSdkContext(connection, scope)
  const sync = createServerSyncContext(sdk)
  const projectSync = createServerProjectSync({ sdk, projects })
  const appearance = createServerProjectAppearance(sdk, usePlatform().fetch ?? globalThis.fetch)

  function projectAppearance(
    project: { worktree: string; expanded: boolean },
    fields = appearance.get(project.worktree),
  ) {
    const childStore = sync.existingDirectory(project.worktree)
    const projectID = childStore?.project
    const metadata =
      projectID && projectID !== "global"
        ? sync.data.project.find((x) => x.id === projectID)
        : sync.data.project.find((x) => pathKey(x.worktree) === pathKey(project.worktree))
    return applyProjectAppearance(
      { ...metadata, id: metadata?.id ?? (projectID || undefined), ...project },
      fields,
      !projectID || projectID === "global" ? childStore?.projectMeta : undefined,
      childStore?.icon,
    )
  }

  function enrich(project: { worktree: string; expanded: boolean }) {
    sync.child(project.worktree, { bootstrap: false })
    return projectAppearance(project)
  }

  const projectsList = createMemo(() => projects.list().map(enrich))
  const presentation = createMemo(() =>
    createProjectPresentation({
      opened: projectsList(),
      repository: sync.data.project,
      get: appearance.get,
      legacy: (directory) => {
        const store = sync.existingDirectory(directory)
        return {
          projectMeta: !store?.project || store.project === "global" ? store?.projectMeta : undefined,
          icon: store?.icon,
        }
      },
      checkouts: sync.gitCheckouts(),
      style: sync.gitCheckoutPathStyle(),
    }),
  )
  const recentlyClosedList = createMemo(() => {
    const known = new Set(sync.data.project.map((project) => pathKey(project.worktree)))
    return projects
      .recentlyClosed()
      .filter((worktree) => known.has(pathKey(worktree)))
      .slice(0, RECENTLY_CLOSED_DISPLAY_LIMIT)
      .map((worktree) => enrich({ worktree, expanded: false }))
  })

  const conn = connection()
  const isLocal =
    (conn?.type === "sidecar" && conn.variant === "base") || (conn?.type === "http" && isLocalHost(conn.http.url))

  return {
    queryClient,
    sdk,
    sync,
    appearance,
    projectAppearance,
    presentation,
    isLocal,
    projects: {
      ...projects,
      list: projectsList,
      recentlyClosed: recentlyClosedList,
      // Local state updates first so the sidebar stays responsive; the server list is then
      // reconciled from the response and from server.projects.updated events.
      open(directory: string) {
        projects.open(directory)
        projectSync.send({ type: "add", directory })
      },
      close(directory: string) {
        projects.close(directory)
        projectSync.send({ type: "remove", directory })
      },
      move(directory: string, toIndex: number) {
        projects.move(directory, toIndex)
        projectSync.send({ type: "move", directory, toIndex })
      },
    },
  }
}

export type ServerCtx = ReturnType<typeof createServerCtx>

function isLocalHost(url: string) {
  const host = url.replace(/^https?:\/\//, "").split(":")[0]
  if (host === "localhost" || host === "127.0.0.1") return "local"
}
