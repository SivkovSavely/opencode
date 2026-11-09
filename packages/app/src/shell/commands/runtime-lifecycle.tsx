import { createRuntimeLifecycle } from "@opencode/client/solid"
import { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { useDialog } from "@opencode/ui/context/dialog"
import { onMount } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { createApiForServer, type ServerApi } from "@/runtime/server/api"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { usePlatform } from "@/runtime/platform/platform"
import { useCurrentRoute } from "@/shell/state/layout"
import { useTabs } from "@/shell/tabs/tabs"
import { useCommand } from "./command"

export function RuntimeLifecycleCommands() {
  const command = useCommand()
  const dialog = useDialog()
  const servers = useServers()
  const route = useCurrentRoute()
  const tabs = useTabs()
  const platform = usePlatform()
  const language = useLanguage()
  const target = () => {
    const current = route()
    const key =
      current.type === "session"
        ? current.server
        : current.type === "draft"
          ? tabs.store.find((tab) => tab.type === "draft" && tab.draftID === current.draftID)?.server
          : undefined
    return key
      ? servers.list.find((server) => ServerConnection.key(server) === key)
      : (servers.list.find(servers.current) ?? (servers.list.length === 1 ? servers.list[0] : undefined))
  }
  command.register("runtime-lifecycle", () =>
    (["restart", "shutdown"] as const).map((action) => ({
      id: `server.${action}`,
      title: language.t(`runtime.${action}`),
      category: language.t("command.category.settings"),
      slash: `${action}-server`,
      disabled: !target(),
      onSelect: () => {
        const server = target()
        if (!server) return
        // Snapshot credentials and endpoint before the dialog's first await. Reconnects
        // or selecting another server must never move a consequential request.
        const api = createApiForServer({ server: { ...server.http }, fetch: platform.fetch })
        const label = `${servers.label(server)} (${server.http.url})`
        void dialog.show(() => <RuntimeLifecycleDialog api={api} action={action} target={label} />)
      },
    })),
  )
  return null
}

export function RuntimeLifecycleDialog(props: { api: ServerApi; action: RuntimeLifecycle.Action; target: string }) {
  const language = useLanguage()
  const dialog = useDialog()
  const controller = createRuntimeLifecycle(props.api.experimental.runtime, props.action)
  onMount(() => {
    void controller.load()
  })
  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitle>{language.t(`runtime.${props.action}`)}</DialogTitle>
      </DialogHeader>
      <DialogBody class="flex min-w-0 flex-col gap-3 px-4 py-4">
        <p class="break-words" dir="auto">
          {props.target}
        </p>
        <p>{language.t(`runtime.explain.${props.action}`)}</p>
        <p role="status">
          {controller.state.phase === "accepted"
            ? language.t(
                controller.state.status?.action === "restart"
                  ? "runtime.accepted.restart"
                  : "runtime.accepted.shutdown",
              )
            : language.t(`runtime.state.${controller.state.phase}`)}
        </p>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" autofocus onClick={() => dialog.close()}>
          {language.t(
            controller.state.phase === "ready" || controller.state.phase === "loading"
              ? "common.cancel"
              : "common.close",
          )}
        </Button>
        <Button
          variant="danger"
          disabled={controller.state.phase !== "ready"}
          onClick={() => void controller.confirm()}
        >
          {language.t(`runtime.${props.action}`)}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
