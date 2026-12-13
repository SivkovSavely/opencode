import { createPromptProjectController, type PromptProject } from "@/new-session/project/selector"
import { useNewSessionLocationDialog } from "@/new-session/location/dialog"
import { useTabs, type DraftTab } from "@/shell/tabs/tabs"
import { useLayout } from "@/shell/state/layout"
import { useSearchParams } from "@solidjs/router"
import { createEffect, createMemo, createResource, on, onCleanup, startTransition, untrack } from "solid-js"
import { useDialog } from "@opencode/ui/context/dialog"
import { sameDirectory } from "@opencode/util/path"
import { draftPlacement } from "./workspace/placement"
import { WorkspaceNameDialog } from "./workspace/name-dialog"
import { createComposerModel } from "@/composer/model"
import { useComposerCommands } from "@/composer/commands"
import { createNewSessionComposerAdapter, createNewSessionStartStore } from "./composer-adapter"
import { NewSessionView } from "./view"
import { createNewSessionWorkspaceController } from "./workspace/controller"
import { useNewSessionCommands } from "./commands"
import { createDraftMcpControls } from "./mcp"

/** The draft-only Session page. Submitting promotes the draft into a real Session. */
export default function NewSessionPage(props: { draftId: string }) {
  const [search, setSearch] = useSearchParams<{ draftId?: string; prompt?: string }>()
  const tabs = useTabs()
  const layout = useLayout()
  const dialog = useDialog()
  const draft = tabs.draft(props.draftId)
  const placement = draftPlacement(tabs, draft)
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())

  const draftTab = createMemo(() =>
    tabs.store.find((tab): tab is DraftTab => tab.type === "draft" && tab.draftID === props.draftId),
  )

  const workspaceName = () => {
    const tab = draftTab()

    return tab && placement.current(tab)
  }

  createEffect(() => {
    const tab = draftTab()

    if (tab && placement.ready() && !placement.matches(tab)) placement.save(tab)
  })

  const nameWorkspace = (next?: PromptProject) => {
    const tab = draftTab()

    if (!tab || !placement.ready()) return
    const { server, directory } = tab
    const current = next ? undefined : workspaceName()

    // Let the location picker close its own layer before opening the name form.
    queueMicrotask(() => {
      void dialog.show(
        () => (
          <WorkspaceNameDialog
            current={current}
            confirm={(value) => {
              const target = draftTab()

              if (!target || lifetime.signal.aborted || search.draftId !== target.draftID) return

              if (target.server !== server || !sameDirectory(target.directory, directory) || value === current) return

              if (next) {
                const destination = picker.projects().find(
                  (item) =>
                    item.id === next.id &&
                    item.server?.key === next.server?.key &&
                    sameDirectory(item.worktree, next.worktree),
                )

                if (!destination) return
                void startTransition(() => {
                  picker.select(destination, "create")
                  placement.save({ server: destination.server?.key ?? server, directory: destination.worktree }, value)
                })

                return
              }

              placement.save(target, value)
              tabs.updateDraft(target.draftID, { worktree: "create" })
              workspace.selection.remember("create")
            }}
          />
        ),
        model.restoreFocus,
        undefined,
        lifetime.signal,
      )
    })
  }

  const workspace = createNewSessionWorkspaceController({
    draftID: props.draftId,
    name: () => workspaceName()?.name,
    nameWorkspace,
    selectedWorktree: () => draftTab()?.worktree,
    selectedBranch: () => draftTab()?.branch,
    setSelectedWorktree: (worktree) => {
      const tab = draftTab()

      if (!tab) return

      if (worktree !== "create") placement.save(tab)
      tabs.updateDraft(tab.draftID, { worktree })
    },
    setSelectedBranch: (branch) => {
      if (draftTab()) tabs.updateDraft(props.draftId, { branch })
    },
  })

  const start = tabs.state(
    draft,
    JSON.stringify(["new-session-start", draft.server, draft.directory]),
    createNewSessionStartStore,
  )

  const mcp = createDraftMcpControls({
    draftID: props.draftId,
    worktree: workspace.selection.value,
    root: workspace.project.root,
    preparing: () => start.view().preparingMcp,
  })

  const adapter = {
    draftID: props.draftId,
    workspaceName,
    worktree: workspace.selection.value,
    root: workspace.project.root,
    branch: () => draftTab()?.branch,
    submitted: workspace.selection.remember,
    mcp,
    start,
  }

  const composer = createNewSessionComposerAdapter(adapter)

  const model = createComposerModel({
    ...composer.adapter,
    capture: () => {
      if (!workspace.selection.reconfirm()) return composer.adapter.capture?.() ?? composer.adapter.start

      return async () => {
        location({ project: project.selected() })

        return undefined
      }
    },
  })

  useComposerCommands({ model: composer.model })

  const picker = createPromptProjectController({ controls: composer.project })

  const project = {
    ...picker,
    select(next: PromptProject, worktree?: string) {
      if (picker.isSelected(next)) return

      if (worktree === "create") return nameWorkspace(next)
      picker.select(next, worktree)

      if (!worktree) tabs.updateDraft(props.draftId, { worktree: undefined })
    },
  }

  const location = useNewSessionLocationDialog({ project, workspace, onDone: model.restoreFocus })

  useNewSessionCommands({
    restoreFocus: model.restoreFocus,
    project: {
      empty: project.empty,
      open: () => location(),
    },
    workspace: {
      enabled: workspace.bar.visible,
      cycle: workspace.selection.cycle,
    },
  })
  // Focus once the draft loads. focusDraft reads the stored cursor, so tracking it here would reapply
  // a stale cursor a frame after every key-up and yank the caret from a key pressed in that frame.
  createEffect(
    on(composer.ready, (ready) => {
      if (!ready) return

      // Search projects opened this draft; the picker returns focus to the composer when it closes.
      if (layout.draft.projectSearch.take(props.draftId)) {
        location()

        return
      }

      const selection = tabs.takeDraftSelection(props.draftId)

      if (selection) {
        model.focusDraft(selection.start, selection.end)

        return
      }

      model.focusDraft()
    }),
  )
  createEffect(() => {
    if (!composer.ready()) return
    untrack(() => {
      const text = search.prompt

      if (!text) return
      composer.adapter.state.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
      setSearch({ ...search, prompt: undefined })
    })
  })
  const ready = Promise.resolve()

  const [suspendUntilPromptReady] = createResource(
    () => Promise.all([composer.ready.promise ?? ready, placement.ready.promise ?? ready]),
    (promise) => promise.then(() => true),
  )

  return (
    <div class="relative size-full overflow-hidden flex flex-col">
      {suspendUntilPromptReady()}
      <div class="flex-1 min-h-0 flex flex-col gap-2 px-[var(--shell-inline-inset,8px)] pb-[var(--shell-bottom-inset,8px)] pt-[var(--shell-top-inset,8px)]">
        <NewSessionView composer={model} project={project} workspace={workspace} location={location} />
      </div>
    </div>
  )
}
