import { batch, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import path from "path"
import { useRoute } from "../../context/route"
import { useHomeSessionDestination } from "../../routes/home/session-destination"
import { DialogWorkspaceFileChanges } from "../dialog-workspace-file-changes"
import { useDialog } from "../../ui/dialog"
import { useSDK } from "../../context/sdk"
import { useProject } from "../../context/project"
import { useSync } from "../../context/sync"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"
import {
  confirmWorkspaceFileChanges,
  openWorkspaceSelect,
  warpWorkspaceSession,
  type WorkspaceSelection,
} from "../dialog-workspace-create"
import type { WorkspaceStatus } from "../workspace-label"

export function usePromptWorkspace(currentSession: () => string | undefined) {
  const route = useRoute()
  const home = useHomeSessionDestination()
  const dialog = useDialog()
  const sdk = useSDK()
  const project = useProject()
  const sync = useSync()
  const toast = useToast()
  const [selection, setSelection] = createSignal<WorkspaceSelection>()
  const [creating, setCreating] = createSignal(false)
  const [creatingDots, setCreatingDots] = createSignal(3)
  const [notice, setNotice] = createSignal<string>()
  const [closing, setClosing] = createSignal(false)

  function root(directory: string) {
    return project.data.project.directories
      .filter((item) => {
        const relative = path.relative(item.directory, directory)
        return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
      })
      .sort((a, b) => b.directory.length - a.directory.length)[0]
  }

  const target = createMemo(() => {
    const main = project.data.project.mainDir
    if (!main || creating()) return
    const id = currentSession()
    const session = id ? sync.session.get(id) : undefined
    if (id && session?.projectID !== project.project()) return
    const selected = selection()
    const destination = home?.destination()
    if (!id && (destination?.type === "new" || selected?.type === "new")) return
    const workspaceID = id ? session?.workspaceID : selected?.type === "existing" ? selected.workspaceID : undefined
    const workspace = workspaceID ? project.workspace.get(workspaceID) : undefined
    if (workspaceID && workspace?.type !== "worktree") return
    const draft = destination?.type === "directory" ? destination.directory : undefined
    const directory = workspaceID ? workspace?.directory : id ? session?.directory : draft
    if (!directory) return
    const item = root(directory)
    if (item?.strategy !== "git_worktree" || !path.relative(main, item.directory)) return
    return { main, directory: item.directory, destination, selected, workspaceID }
  })

  async function close() {
    const copy = target()
    if (!copy || closing()) return
    const choice = await DialogWorkspaceFileChanges.show(dialog, [], {
      title: "Close workspace?",
      message: `This will archive all sessions in ${copy.directory}, close their tabs, and force-delete the Git worktree and its branch. Uncommitted changes will be lost.`,
      initial: "no",
    })
    if (choice !== "yes" || closing() || target()?.directory !== copy.directory || target()?.main !== copy.main) return
    setClosing(true)
    // Archive and directory events may arrive before the removal response.
    const affected = new Set(
      sync.data.session
        .filter(
          (s) =>
            s.projectID === project.project() &&
            ((copy.workspaceID && s.workspaceID === copy.workspaceID) ||
              root(s.directory)?.directory === copy.directory),
        )
        .map((s) => s.id),
    )
    try {
      const result = await sdk.client.worktree.remove({
        directory: copy.main,
        worktreeRemoveInput: { directory: copy.directory },
      })
      if (!result.data) throw result.error ?? new Error("Worktree was not removed")
      batch(() => {
        if (route.data.type === "session" && affected.has(route.data.sessionID)) route.navigate({ type: "home" })
        if (route.data.type === "home" && home?.destination() === copy.destination && selection() === copy.selected) {
          home?.setDestination({ type: "directory", directory: copy.main, subdirectory: false })
          setSelection(undefined)
        }
        sync.set("session", (sessions) => sessions.filter((s) => !affected.has(s.id)))
        if (copy.workspaceID && project.workspace.current() === copy.workspaceID) project.workspace.set(undefined)
        project.forgetDirectory(copy.directory)
      })
      await project.workspace.sync()
      toast.show({ message: "Workspace closed", variant: "success" })
    } catch (error) {
      toast.show({ title: "Failed to close workspace", message: errorMessage(error), variant: "error" })
    } finally {
      setClosing(false)
    }
  }

  async function create(selection: Extract<WorkspaceSelection, { type: "new" }>) {
    setCreating(true)
    let result
    try {
      result = await sdk.client.experimental.workspace.create({ type: selection.workspaceType, branch: null })
    } catch (err) {
      setSelection(undefined)
      setCreating(false)
      toast.show({ title: "Creating workspace failed", message: errorMessage(err), variant: "error" })
      return
    }
    if (result.error || !result.data) {
      setSelection(undefined)
      setCreating(false)
      toast.show({
        title: "Creating workspace failed",
        message: errorMessage(result.error ?? "no response"),
        variant: "error",
      })
      return
    }

    await project.workspace.sync()
    const workspace = result.data
    setSelection({
      type: "existing",
      workspaceID: workspace.id,
      workspaceType: workspace.type,
      workspaceName: workspace.name,
    })
    setCreating(false)
    return workspace
  }

  async function warp(selection: WorkspaceSelection) {
    const sessionID = currentSession()
    if (!sessionID) {
      setSelection(selection)
      dialog.clear()
      if (selection.type === "new") void create(selection)
      return
    }
    const sourceWorkspaceID = project.workspace.current()
    const copyChanges = await confirmWorkspaceFileChanges({ dialog, sdk, sourceWorkspaceID })
    if (copyChanges === undefined) return
    setSelection(selection)
    dialog.clear()

    const workspace =
      selection.type === "none"
        ? { id: null, name: "local project" }
        : selection.type === "existing"
          ? { id: selection.workspaceID, name: selection.workspaceName }
          : await create(selection)
    if (!workspace) return

    const warped = await warpWorkspaceSession({
      dialog,
      sdk,
      sync,
      project,
      toast,
      sourceWorkspaceID,
      workspaceID: workspace.id,
      sessionID,
      copyChanges,
    })
    if (warped) showNotice(workspace.name)
  }

  function showNotice(name: string) {
    setNotice(`Warped to ${name}`)
    setTimeout(() => setNotice(undefined), 4000)
  }

  function clearNotice() {
    setNotice(undefined)
  }

  function open() {
    void openWorkspaceSelect({ dialog, sdk, sync, project, toast, onSelect: warp })
  }

  createEffect(() => {
    if (!creating()) {
      setCreatingDots(3)
      return
    }
    const timer = setInterval(() => setCreatingDots((dots) => (dots % 3) + 1), 1000)
    onCleanup(() => clearInterval(timer))
  })

  const label = createMemo<
    | { type: "new"; workspaceType: string }
    | { type: "existing"; workspaceType: string; workspaceName: string; status?: WorkspaceStatus }
    | undefined
  >(() => {
    const selected = selection()
    if (!selected) return
    if (selected.type === "none") return
    if (currentSession() && !creating()) return
    if (selected.type === "new") return { type: "new", workspaceType: selected.workspaceType }
    return {
      type: "existing",
      workspaceType: selected.workspaceType,
      workspaceName: selected.workspaceName,
      status: selected.type === "existing" ? "connected" : undefined,
    }
  })

  return {
    selection,
    creating,
    creatingDots,
    notice,
    label,
    open,
    warp,
    clearNotice,
    canClose: () => !!target() && !closing(),
    close,
  }
}
