import { DialogNameWorkspace } from "@/components/dialog-name-workspace"
import { createPromptProjectController } from "@/components/prompt-project-selector"
import { useTitlebarRightMount } from "@/components/titlebar"
import { useSettings } from "@/context/settings"
import { useTabs } from "@/context/tabs"
import { uuid } from "@/utils/uuid"
import { useSearchParams } from "@solidjs/router"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { createEffect, createResource, onCleanup } from "solid-js"
import { createNewSessionDraftController } from "./new-session/new-session-draft-controller"
import { NewSessionStatus, NewSessionView } from "./new-session/new-session-view"
import { createNewSessionWorkspaceController } from "./new-session/new-session-workspace-controller"
import { useNewSessionCommands } from "./new-session/use-new-session-commands"
import { useWorkspaceClose } from "./session/use-workspace-close"

/** The draft-only V2 session page. Submitting promotes the draft into a real session. */
export default function NewSessionPage() {
  const settings = useSettings()
  const rightMount = useTitlebarRightMount()
  const tabs = useTabs()
  const dialog = useDialog()
  const [search] = useSearchParams<{ draftId?: string }>()
  // DraftRoute keys the page by draft, server, and directory.
  const draftID = search.draftId
  const stored = draftID ? tabs.draft(draftID) : undefined
  const draftServer = stored?.server
  const draftDirectory = stored?.directory
  const currentDraft = () => {
    const tab = draftID ? tabs.draft(draftID) : undefined
    if (tab?.server === draftServer && tab?.directory === draftDirectory) return tab
  }
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const workspaceName = () => {
    const tab = currentDraft()
    return tab?.worktree === "create" ? tab.workspaceName : undefined
  }
  const nameWorkspace = () => {
    const tab = currentDraft()
    if (lifetime.signal.aborted || search.draftId !== draftID || !tab) return
    const scope = { server: tab.server, directory: tab.directory }
    const current = workspaceName()
    void dialog.show(
      () => (
        <DialogNameWorkspace
          current={current}
          onConfirm={(workspaceName) => {
            const draft = currentDraft()
            if (lifetime.signal.aborted || search.draftId !== draftID || !draft) return
            if (draft.worktree === "create" && draft.workspaceName?.name === workspaceName.name) return
            tabs.updateDraft(
              tab.draftID,
              { worktree: "create", workspaceName: { ...workspaceName, revision: uuid() } },
              scope,
            )
          }}
        />
      ),
      undefined,
      lifetime.signal,
    )
  }
  const workspace = createNewSessionWorkspaceController({
    selectedWorktree: () => currentDraft()?.worktree,
    setSelectedWorktree: (worktree) => {
      const tab = currentDraft()
      if (tab) tabs.updateDraft(tab.draftID, { worktree, workspaceName: undefined }, tab)
    },
  })
  const draft = createNewSessionDraftController({
    worktree: workspace.selection.resolveSubmission,
    worktreeName: workspaceName,
  })
  const project = createPromptProjectController({
    controls: draft.project.controls,
    onDone: draft.input.restoreFocus,
  })
  useWorkspaceClose(workspace.selection.value, workspace.project.workspaces)
  useNewSessionCommands({
    restoreFocus: draft.input.restoreFocus,
    project: {
      empty: project.empty,
      open: () => project.setOpen(true),
    },
  })
  createEffect(() => {
    if (!draft.prompt.ready()) return
    draft.input.restoreFocus()
  })
  const ready = Promise.resolve()
  const [suspendUntilPromptReady] = createResource(
    () => draft.prompt.readyPromise() ?? ready,
    (promise) => promise.then(() => true),
  )

  return (
    <div class="relative size-full overflow-hidden flex flex-col">
      {suspendUntilPromptReady()}
      <NewSessionStatus mount={rightMount} visible={settings.visibility.status} />
      <div class="flex-1 min-h-0 flex flex-col gap-2 p-2">
        <NewSessionView
          input={draft.input}
          project={project}
          workspace={workspace}
          workspaceName={workspaceName()?.name}
          onNameWorkspace={nameWorkspace}
        />
      </div>
    </div>
  )
}
