import { createMemo } from "solid-js"
import { useDirectoryPicker } from "@/workspaces/selection/picker"
import { type ServerCtx, useGlobal } from "@/runtime/server/runtime"
import { useServer } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { isServerFailed } from "@/runtime/server/health-machine"
import { useWorkspaceLocation } from "@/workspaces/location"
import { workspaceSelectionDestination } from "@/workspaces/paths"
import { pathKey } from "@/workspaces/path-key"
import { useTabs } from "@/shell/tabs/tabs"
import type { PromptProjectControls, PromptServer } from "./selector"

export function createComposerProjectControls(props: { draftId: string; worktree: () => string }) {
  const servers = useServers()
  const serverSDK = useServerSDK()
  const location = useWorkspaceLocation()
  const tabs = useTabs()
  const global = useGlobal()
  const pickDirectory = useDirectoryPicker()
  const projectServer = () => serverSDK.server
  const projectServerCtx = useServer().ctx

  // Every server project, one per directory, marked by explicit shared membership; the selector orders them.
  const listed = (ctx: ServerCtx, server?: PromptServer) => {
    const used = ctx.projects.used()
    const paths = new Set(used.map((project) => pathKey(project.worktree)))

    return [
      ...used.map((project) => ({ ...project, used: true, server })),
      ...ctx.projects
        .unique()
        .filter((project) => !paths.has(pathKey(project.worktree)))
        .map((project) => ({ ...project, used: false, server })),
    ]
  }

  function promptServer(connection: ServerConnection.Any): PromptServer {
    return {
      key: ServerConnection.key(connection),
      name: servers.label(connection),
      hint: servers.hint(connection),
      kind: servers.current(connection) ? "current" : connection.type === "plugin" ? "plugin" : "remote",
      label: connection.label,
    }
  }

  // Servers that are down or still connecting contribute nothing.
  const ready = createMemo(() =>
    servers.visible.filter(
      (connection) =>
        !!ServerConnection.http(connection) && !isServerFailed(global.servers.health[ServerConnection.key(connection)]),
    ),
  )

  const projects = createMemo(() => {
    if (servers.visible.length <= 1) return listed(projectServerCtx)

    return ready().flatMap((connection) => {
      const ctx = global.serverCtx(ServerConnection.key(connection))

      return ctx ? listed(ctx, promptServer(connection)) : []
    })
  })

  const connectionFor = (serverKey?: string) =>
    serverKey
      ? servers.list.find((connection) => ServerConnection.key(connection) === serverKey)
      : projectServer()

  const updateDestination = (server: ServerConnection.Key, directory: string, workspace?: string) =>
    tabs.updateDraft(props.draftId, {
      server,
      directory,
      worktree: workspace ?? workspaceSelectionDestination(props.worktree(), location().directory),
      branch: undefined,
    })

  const selectProject = (directory: string, serverKey?: string, workspace?: string) => {
    const connection = connectionFor(serverKey)

    if (!connection) return
    const key = ServerConnection.key(connection)
    global.serverCtx(key)?.projects.touch(directory)
    updateDestination(key, directory, workspace)
  }

  const addProject = (title: string, serverKey?: string) => {
    const connection = connectionFor(serverKey)

    if (!connection) return
    pickDirectory({
      server: connection,
      location: ServerConnection.key(connection) === ServerConnection.key(projectServer()) ? location().ref : undefined,
      title,
      onSelect: (result) => {
        const directory = Array.isArray(result) ? result[0] : result

        const selected = connectionFor(serverKey)

        if (!directory || !selected) return
        const key = ServerConnection.key(selected)
        void global.serverCtx(key)?.projects.add(directory)
        updateDestination(key, directory)
      },
    })
  }

  return createMemo<PromptProjectControls>(() => ({
    available: projects(),
    servers: servers.visible.length > 1 ? ready().map(promptServer) : undefined,
    directory: location().directory,
    projectID: location().current?.project.id,
    server: servers.visible.length > 1 ? ServerConnection.key(projectServer()) : undefined,
    select: selectProject,
    add: addProject,
  }))
}
