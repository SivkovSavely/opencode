import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { DialogFooter, DialogHeader, DialogTitleGroup, DialogV2 } from "@opencode-ai/ui/v2/dialog-v2"
import { createMemo, createSignal, onCleanup } from "solid-js"
import { produce } from "solid-js/store"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { useSync } from "@/context/sync"
import { tabKey, useTabs } from "@/context/tabs"
import { errorMessage } from "@/pages/layout/helpers"
import { checkoutKey } from "@/utils/path-key"
import { listAllSessions } from "@/utils/session"
import { showToast } from "@/utils/toast"
import { closeTarget, removeWorkspace, workspaceTabs } from "./workspace-close"

export function useWorkspaceClose(selected: () => string | undefined, workspaces?: () => string[]) {
  const command = useCommand()
  const dialog = useDialog()
  const language = useLanguage()
  const sdk = useServerSDK()
  const serverSync = useServerSync()
  const sync = useSync()
  const tabs = useTabs()
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const target = createMemo(() => {
    const project = sync().project
    const checkouts = serverSync().gitCheckouts().find((item) => project && checkoutKey(item.primary) === checkoutKey(project.worktree))
    return closeTarget(project, selected(), workspaces?.() ?? checkouts?.linked)
  })
  const [busy, setBusy] = createSignal(false)

  function confirm() {
    const workspace = target()
    if (!workspace || busy()) return
    const { directory, root } = workspace
    const client = sdk()
    const server = ServerConnection.key(client.server)
    const state = serverSync()
    const failure = language.t("common.requestFailed")
    const run = async () => {
      const directories = await client.client.worktree.list({ directory: root })
      const current = closeTarget(sync().project, selected(), directories.data ?? [])
      if (current?.directory !== directory || current.root !== root) throw new Error(failure)
      const sessions: { id: string; directory: string }[] = await listAllSessions(client.api.session, {
        directory,
        order: "desc",
      })
      if (lifetime.signal.aborted || sdk() !== client) return
      if (target()?.directory !== directory || target()?.root !== root) throw new Error(failure)
      for (const tab of tabs.store) {
        if (tab.server !== server || tab.type !== "session") continue
        const path = state.session.get(tab.sessionId)?.directory ?? tabs.info[tabKey(tab)]?.directory
        if (path) sessions.push({ id: tab.sessionId, directory: path })
      }
      const ids = await removeWorkspace(workspace, sessions, (input) => client.client.worktree.remove(input))
      if (!ids) throw new Error(failure)
      tabs.removeWorkspaceTabs(server, workspaceTabs(tabs.store, server, directory, ids), ids)
      for (const id of ids) {
        state.homeSessions.remove(id)
        state.session.evict(id)
      }
      state.set(
        "project",
        produce((projects) => {
          const project = projects.find((item) => item.worktree === root)
          if (project)
            project.sandboxes = project.sandboxes.filter((path) => checkoutKey(path) !== checkoutKey(directory))
        }),
      )
      void state.refreshGitCheckouts(root).catch(() => undefined)
    }
    const submit = () => {
      if (busy()) return
      setBusy(true)
      dialog.close()
      void run()
        .catch((error) => {
          showToast({ title: language.t("workspace.delete.failed.title"), description: errorMessage(error, failure) })
        })
        .finally(() => setBusy(false))
    }
    void dialog.show(
      () => (
        <DialogV2 fit>
          <DialogHeader hideClose>
            <DialogTitleGroup
              title={language.t("workspace.close.title")}
              description={language.t("workspace.close.confirm")}
            />
          </DialogHeader>
          <bdi dir="ltr" class="block px-4 break-all">
            {directory}
          </bdi>
          <DialogFooter>
            <ButtonV2 variant="ghost" onClick={() => dialog.close()}>
              {language.t("workspace.close.no")}
            </ButtonV2>
            <ButtonV2 variant="danger" onClick={submit}>
              {language.t("workspace.close.yes")}
            </ButtonV2>
          </DialogFooter>
        </DialogV2>
      ),
      undefined,
      lifetime.signal,
    )
  }

  command.register("workspace.close", () =>
    target() && !busy()
      ? [
          {
            id: "workspace.close",
            title: language.t("workspace.close.title"),
            category: language.t("command.category.project"),
            onSelect: confirm,
          },
        ]
      : [],
  )
}
