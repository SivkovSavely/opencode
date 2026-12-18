import type { Accessor } from "solid-js"
import { useGlobal } from "@/context/global"
import { useNotification } from "@/context/notification"
import { usePermission } from "@/context/permission"
import { ServerConnection } from "@/context/server"
import type { Tab } from "@/context/tabs"
import { createTabGroupStatus, sessionTabPending } from "@/pages/layout/session-tab-status"

export function useTabGroupStatus(tabs: Accessor<Tab[]>) {
  const global = useGlobal()
  const notification = useNotification()
  const permission = usePermission()
  return createTabGroupStatus(tabs, (tab) => {
    const server = tab.server
    const connection = global.servers.list().find((item) => ServerConnection.key(item) === server)
    if (!connection) return
    const sync = global.ensureServerCtx(connection).sync
    const id = tab.sessionId
    const session = sync.session.peek(id)
    if (!session) return
    return {
      working: sync.session.data.session_working(id),
      pending: sessionTabPending(
        sync.session.data,
        id,
        () => sync.existingDirectory(session.directory)?.session ?? [],
        (item) => !permission.ensureServerState(server).autoResponds(item, session.directory),
      ),
      unseen: () => notification.ensureServerState(server).session.unseen(id),
    }
  })
}
