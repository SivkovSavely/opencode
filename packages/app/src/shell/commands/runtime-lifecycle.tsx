import type { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { useDialog } from "@opencode/ui/context/dialog"
import { createMemo } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { createApiForServer } from "@/runtime/server/api"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { usePlatform } from "@/runtime/platform/platform"
import { useCurrentRoute } from "@/shell/state/layout"
import { useTabs } from "@/shell/tabs/tabs"
import { useCommand } from "./command"
import { RuntimeLifecycleDialog } from "./runtime-lifecycle-dialog"

const actions: readonly RuntimeLifecycle.Action[] = ["restart", "shutdown"]

export function RuntimeLifecycleCommands() {
  const command = useCommand()
  const dialog = useDialog()
  const servers = useServers()
  const route = useCurrentRoute()
  const tabs = useTabs()
  const platform = usePlatform()
  const language = useLanguage()

  const target = createMemo(() => {
    const current = route()

    const server = (() => {
      if (current.type === "session" || current.type === "draft") {
        const key =
          current.type === "session"
            ? current.server
            : tabs.store.find((tab) => tab.type === "draft" && tab.draftID === current.draftID)?.server
        // An unresolved tab must never redirect an operator action to the local server.

        return servers.list.find((server) => ServerConnection.key(server) === key)
      }

      return servers.list.find(servers.current) ?? (servers.list.length === 1 ? servers.list[0] : undefined)
    })()

    const http = server && ServerConnection.http(server)

    if (server && http) return { server, http }
  })

  command.register("runtime-lifecycle", () =>
    actions.map((action) => ({
      id: `server.${action}`,
      title: language.t(`runtime.${action}`),
      category: language.t("command.category.settings"),
      slash: `${action}-server`,
      disabled: !target(),
      onSelect: () => {
        const selected = target()

        if (!selected) return
        // Snapshot credentials and endpoint before the dialog's first await. Reconnects
        // or selecting another server must never move a consequential request.
        const api = createApiForServer({ server: selected.http, fetch: platform.fetch })
        const label = servers.label(selected.server)
        const url = selected.http.url
        void dialog.show(() => (
          <RuntimeLifecycleDialog runtime={api.experimental.runtime} action={action} target={label} url={url} />
        ))
      },
    })),
  )

  return null
}
