import { useFilteredList } from "@opencode-ai/ui/hooks"
import fuzzysort from "fuzzysort"
import { CommandArguments } from "./prompt-input/command-arguments"
import { GoalPanel } from "./prompt-input/goal-panel"
import { useSpring } from "@opencode-ai/ui/motion-spring"
import {
  createEffect,
  createRenderEffect,
  on,
  Component,
  Show,
  onCleanup,
  createMemo,
  createSignal,
  createResource,
  Switch,
  Match,
  type JSX,
} from "solid-js"
import { selectionFromLines, type SelectedLineRange, useFile } from "@/context/file"
import {
  ContentPart,
  DEFAULT_PROMPT,
  isCommentItem,
  isPromptEqual,
  Prompt,
  usePrompt,
  ImageAttachmentPart,
  AgentPart,
  FileAttachmentPart,
} from "@/context/prompt"
import { useLayout } from "@/context/layout"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useSync } from "@/context/sync"
import { useComments } from "@/context/comments"
import { Button } from "@opencode-ai/ui/button"
import { DockShellForm, DockTray } from "@opencode-ai/ui/dock-surface"
import { Icon } from "@opencode-ai/ui/icon"
import { ProviderIcon } from "@opencode-ai/ui/provider-icon"
import { Tooltip, TooltipKeybind } from "@opencode-ai/ui/tooltip"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Icon as IconV2 } from "@opencode-ai/ui/v2/icon"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { KeybindV2 } from "@opencode-ai/ui/v2/keybind-v2"
import { MenuV2 } from "@opencode-ai/ui/v2/menu-v2"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Select } from "@opencode-ai/ui/select"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ModelSelectorPopover, ModelSelectorPopoverV2 } from "@/components/dialog-select-model"
import { DialogSelectModelUnpaid } from "@/components/dialog-select-model-unpaid"
import { DialogSelectModelUnpaidV2 } from "@/components/dialog-select-model-unpaid-v2"
import { useCommand } from "@/context/command"
import { usePermission } from "@/context/permission"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { createSessionTabs } from "@/pages/session/helpers"
import {
  breakSupport,
  copyEditorSelection,
  createTextFragment,
  editorPlainText,
  emptyParagraph,
  getCursorPosition,
  insertEditorBreak,
  nextEditorNode,
  setCursorPosition,
  startsEditorLine,
} from "./prompt-input/editor-dom"
import { createPromptAttachments } from "./prompt-input/attachments"
import { ACCEPTED_FILE_TYPES, pickAttachmentFiles } from "./prompt-input/files"
import {
  canNavigateHistoryAtCursor,
  navigatePromptHistory,
  type PromptHistoryComment,
  type PromptHistoryEntry,
  promptLength,
} from "./prompt-input/history"
import {
  createPersistedPromptInputHistory,
  createPromptInputHistory,
  type PromptInputHistory,
} from "./prompt-input/history-store"
import {
  type PromptInputControls,
  type PromptInputProps,
  type PromptInputState,
  type PromptInputSubmission,
} from "./prompt-input/contracts"
import { createPromptSubmit } from "./prompt-input/submit"
import { pendingModelSelectionEdit } from "@/context/model-selection-edit"
import {
  activePromptSelection,
  materializePrompt,
  parseQueueCommand,
  promptTrigger,
  replacePromptTrigger,
  contemplatedPromptSelection,
} from "./prompt-input/controls"
import { PromptPopover, type AtOption, type SlashCommand } from "./prompt-input/slash-popover"
import { ComposerResizeHandle, createComposerResize } from "./prompt-input/resize"
import { PromptContextItems } from "./prompt-input/context-items"
import { PromptImageAttachments } from "./prompt-input/image-attachments"
import { PromptDragOverlay } from "./prompt-input/drag-overlay"
import { promptPlaceholder } from "./prompt-input/placeholder"
import { createPromptInputTransientState } from "./prompt-input/transient-state"
import { showToast } from "@/utils/toast"
import { createAttachmentEditor } from "./prompt-input/image-editor"
import type { ReferenceInfo } from "@opencode-ai/sdk/v2/client"
import { resolveServerProtocol } from "@/utils/server-protocol"

export { createPromptInputHistory }
export type { PromptInputControls, PromptInputHistory, PromptInputProps, PromptInputState, PromptInputSubmission }

const EXAMPLES = [
  "prompt.example.1",
  "prompt.example.2",
  "prompt.example.3",
  "prompt.example.4",
  "prompt.example.5",
  "prompt.example.6",
  "prompt.example.7",
  "prompt.example.8",
  "prompt.example.9",
  "prompt.example.10",
  "prompt.example.11",
  "prompt.example.12",
  "prompt.example.13",
  "prompt.example.14",
  "prompt.example.15",
  "prompt.example.16",
  "prompt.example.17",
  "prompt.example.18",
  "prompt.example.19",
  "prompt.example.20",
  "prompt.example.21",
  "prompt.example.22",
  "prompt.example.23",
  "prompt.example.24",
  "prompt.example.25",
] as const

export const PromptInput: Component<PromptInputProps> = (props) => {
  const resize = props.composerCategory
    ? createComposerResize({ category: () => props.composerCategory!, min: 84 })
    : undefined
  const sdk = useSDK()
  const serverSDK = useServerSDK()

  const sync = useSync()
  const files = useFile()
  const prompt = props.state ?? usePrompt()
  const layout = useLayout()
  const comments = useComments()
  const dialog = useDialog()
  const command = useCommand()
  const permission = usePermission()
  const language = useLanguage()
  const platform = usePlatform()
  const tabs = () => props.controls.session.tabs
  let editorRef!: HTMLDivElement
  let fileInputRef: HTMLInputElement | undefined
  let scrollRef!: HTMLDivElement
  let slashPopoverRef!: HTMLDivElement
  let restoreEndOnFocus = true
  let savedCursor: number | null = null

  const mirror = { input: false }
  const inset = 56
  const space = `${inset}px`

  const scrollCursorIntoView = () => {
    const container = scrollRef
    const selection = window.getSelection()
    if (!container || !selection || selection.rangeCount === 0) return

    const range = selection.getRangeAt(0)
    if (!editorRef.contains(range.startContainer)) return

    const cursor = getCursorPosition(editorRef)
    const length = promptLength(prompt.current().filter((part) => part.type !== "image"))
    if (cursor >= length) {
      container.scrollTop = container.scrollHeight
      return
    }

    const rect = range.getClientRects().item(0) ?? range.getBoundingClientRect()
    if (!rect.height) return

    const containerRect = container.getBoundingClientRect()
    const top = rect.top - containerRect.top + container.scrollTop
    const bottom = rect.bottom - containerRect.top + container.scrollTop
    const padding = 12

    if (top < container.scrollTop + padding) {
      container.scrollTop = Math.max(0, top - padding)
      return
    }

    if (bottom > container.scrollTop + container.clientHeight - inset) {
      container.scrollTop = bottom - container.clientHeight + inset
    }
  }

  const queueScroll = (count = 2) => {
    requestAnimationFrame(() => {
      scrollCursorIntoView()
      if (count > 1) queueScroll(count - 1)
    })
  }

  const activeFileTab = createSessionTabs({
    tabs,
    pathFromTab: files.pathFromTab,
    normalizeTab: (tab) => (tab.startsWith("file://") ? files.tab(tab) : tab),
  }).activeFileTab

  const commentInReview = (path: string) => {
    const sessionID = props.controls.session.id
    if (!sessionID) return false

    const diffs = sync().data.session_diff[sessionID]
    if (!diffs) return false
    return diffs.some((diff) => diff.file === path)
  }

  const openComment = (item: { path: string; commentID?: string; commentOrigin?: "review" | "file" }) => {
    if (!item.commentID) return

    const focus = { file: item.path, id: item.commentID }
    comments.setActive(focus)

    const queueCommentFocus = (attempts = 6) => {
      const schedule = (left: number) => {
        requestAnimationFrame(() => {
          comments.setFocus({ ...focus })
          if (left <= 0) return
          requestAnimationFrame(() => {
            const current = comments.focus()
            if (!current) return
            if (current.file !== focus.file || current.id !== focus.id) return
            schedule(left - 1)
          })
        })
      }

      schedule(attempts)
    }

    const wantsReview = item.commentOrigin === "review" || (item.commentOrigin !== "file" && commentInReview(item.path))
    if (wantsReview) {
      if (!props.controls.session.reviewPanel.opened()) props.controls.session.reviewPanel.open()
      layout.fileTree.setTab("changes")
      tabs().setActive("review")
      queueCommentFocus()
      return
    }

    if (!props.controls.session.reviewPanel.opened()) props.controls.session.reviewPanel.open()
    layout.fileTree.setTab("all")
    const tab = files.tab(item.path)
    void tabs().open(tab)
    tabs().setActive(tab)
    void Promise.resolve(files.load(item.path)).finally(() => queueCommentFocus())
  }

  const recent = createMemo(() => {
    const all = tabs().all()
    const active = activeFileTab()
    const order = active ? [active, ...all.filter((x) => x !== active)] : all
    const seen = new Set<string>()
    const paths: string[] = []

    for (const tab of order) {
      const path = files.pathFromTab(tab)
      if (!path) continue
      if (seen.has(path)) continue
      seen.add(path)
      paths.push(path)
    }

    return paths
  })
  const info = createMemo(() => (props.controls.session.id ? sync().session.get(props.controls.session.id) : undefined))
  const imageAttachments = createMemo(() =>
    prompt.current().filter((part): part is ImageAttachmentPart => part.type === "image"),
  )

  const [store, setStore] = createPromptInputTransientState(
    () => prompt.capture(),
    Math.floor(Math.random() * EXAMPLES.length),
  )
  const working = createMemo(() => store.preparing || sync().data.session_working(props.controls.session.id ?? ""))
  const buttonsSpring = useSpring(() => (store.mode === "normal" ? 1 : 0), { visualDuration: 0.2, bounce: 0 })
  const motion = (value: number) => ({
    opacity: value,
    transform: `scale(${0.98 + value * 0.02})`,
    filter: `blur(${(1 - value) * 2}px)`,
    "pointer-events": value > 0.5 ? ("auto" as const) : ("none" as const),
  })
  const buttons = createMemo(() => motion(buttonsSpring()))
  const shell = createMemo(() => motion(1 - buttonsSpring()))
  const control = createMemo(() => ({ height: "28px", ...buttons() }))

  const commentCount = createMemo(() => {
    if (store.mode === "shell") return 0
    return prompt.context.items().filter((item) => !!item.comment?.trim()).length
  })
  const blank = createMemo(() => {
    const clean = materializePrompt(prompt.current())
    const text = clean.text
    return (
      text.trim().length === 0 &&
      !clean.prompt.some((part) => part.type !== "text") &&
      prompt.context.items().length === 0
    )
  })
  const resolveExecutionSelection = (parts: Prompt) => {
    const id = props.controls.session.id
    const active = id
      ? activePromptSelection(
          sync().data.message[id] ?? [],
          sync().data.session_working(id),
          id,
          sync().data.session_message?.[id] ?? [],
          sync().data.part,
        )
      : undefined
    const clean = materializePrompt(parts)
    const base = props.controls.model.selection.current()
    const pair = base
      ? contemplatedPromptSelection({
          text: clean.text,
          selection: { ...clean.selection, inheritActive: !pendingModelSelectionEdit(sdk(), id) },
          base: {
            providerID: base.provider.id,
            modelID: base.id,
            variant: props.controls.model.selection.variant.current(),
          },
          active,
          commands: sync().data.command,
          agents: sync().data.agent,
        })
      : undefined
    const model = pair
      ? props.controls.model.selection
          .list()
          .find((item) => item.provider.id === pair.providerID && item.id === pair.modelID)
      : undefined
    const variant = pair?.variant
    return { model, variant: variant === "default" || !model?.variants?.[variant ?? ""] ? undefined : variant }
  }
  const executionSelection = createMemo(() => resolveExecutionSelection(prompt.current()))
  const images = createAttachmentEditor(
    () => prompt.capture(),
    () => executionSelection().model,
  )
  const executionDiffers = createMemo(() => {
    const effective = executionSelection()
    const saved = props.controls.model.selection.current()
    return (
      effective.model &&
      (effective.model.id !== saved?.id ||
        effective.model.provider.id !== saved?.provider.id ||
        effective.variant !== props.controls.model.selection.variant.current())
    )
  })
  const stopping = createMemo(() => store.preparing || (working() && blank()))
  const submitLabel = () =>
    stopping()
      ? language.t("prompt.action.stop")
      : working()
        ? language.t("prompt.action.steer")
        : language.t("prompt.action.send")
  const tip = () => {
    if (stopping()) {
      return (
        <div class="flex items-center gap-2">
          <span>{language.t("prompt.action.stop")}</span>
          <span class="text-icon-base text-12-medium text-[10px]!">{language.t("common.key.esc")}</span>
        </div>
      )
    }

    return (
      <div class="flex items-center gap-2">
        <span>{submitLabel()}</span>
        <Icon name="enter" size="small" class="text-icon-base" />
      </div>
    )
  }

  const contextItems = createMemo(() => {
    const items = prompt.context.items()
    if (store.mode !== "shell") return items
    return items.filter((item) => !item.comment?.trim())
  })

  const hasUserPrompt = createMemo(() => {
    const sessionID = props.controls.session.id
    if (!sessionID) return false
    const messages = sync().data.message[sessionID]
    if (!messages) return false
    return messages.some((m) => m.role === "user")
  })

  const history = props.history ?? createPersistedPromptInputHistory()

  const suggest = createMemo(() => !hasUserPrompt())

  const placeholder = createMemo(() =>
    promptPlaceholder({
      mode: store.mode,
      commentCount: commentCount(),
      example: suggest() ? (store.mode === "shell" ? "git status" : language.t(EXAMPLES[store.placeholder])) : "",
      suggest: suggest(),
      t: (key, params) => language.t(key as Parameters<typeof language.t>[0], params as never),
    }),
  )

  const historyComments = () => {
    const byID = new Map(comments.all().map((item) => [`${item.file}\n${item.id}`, item] as const))
    return prompt.context.items().flatMap((item) => {
      if (item.type !== "file") return []
      const comment = item.comment?.trim()
      if (!comment) return []

      const selection = item.commentID ? byID.get(`${item.path}\n${item.commentID}`)?.selection : undefined
      const nextSelection =
        selection ??
        (item.selection
          ? ({
              start: item.selection.startLine,
              end: item.selection.endLine,
            } satisfies SelectedLineRange)
          : undefined)
      if (!nextSelection) return []

      return [
        {
          id: item.commentID ?? item.key,
          path: item.path,
          selection: { ...nextSelection },
          comment,
          time: item.commentID ? (byID.get(`${item.path}\n${item.commentID}`)?.time ?? Date.now()) : Date.now(),
          origin: item.commentOrigin,
          preview: item.preview,
        } satisfies PromptHistoryComment,
      ]
    })
  }

  const applyHistoryComments = (items: PromptHistoryComment[]) => {
    comments.replace(
      items.map((item) => ({
        id: item.id,
        file: item.path,
        selection: { ...item.selection },
        comment: item.comment,
        time: item.time,
      })),
    )
    prompt.context.replaceComments(
      items.map((item) => ({
        type: "file" as const,
        path: item.path,
        selection: selectionFromLines(item.selection),
        comment: item.comment,
        commentID: item.id,
        commentOrigin: item.origin,
        preview: item.preview,
      })),
    )
  }

  const applyHistoryPrompt = (entry: PromptHistoryEntry, position: "start" | "end") => {
    const p = entry.prompt
    const length = position === "start" ? 0 : promptLength(p)
    setStore("applyingHistory", true)
    applyHistoryComments(entry.comments)
    prompt.set(p, length)
    // Let the recalled prompt render, but don't move the caret after the next key.
    queueMicrotask(() => {
      editorRef.focus()
      setCursorPosition(editorRef, length)
      setStore("applyingHistory", false)
      queueScroll()
    })
  }

  const getCaretState = () => {
    const selection = window.getSelection()
    const textLength = promptLength(prompt.current())
    if (!selection || selection.rangeCount === 0) {
      return { collapsed: false, cursorPosition: 0, textLength }
    }
    const anchorNode = selection.anchorNode
    if (!anchorNode || !editorRef.contains(anchorNode)) {
      return { collapsed: false, cursorPosition: 0, textLength }
    }
    return {
      collapsed: selection.isCollapsed,
      cursorPosition: getCursorPosition(editorRef),
      textLength,
    }
  }

  const escBlur = () => platform.platform === "desktop" && platform.os === "macos"

  const pick = () => {
    pickAttachmentFiles({
      picker: platform.openAttachmentPickerDialog,
      directory: () => sdk().directory,
      fallback: () => fileInputRef?.click(),
      onFile: addAttachment,
      onError: (error) =>
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: error instanceof Error ? error.message : String(error),
        }),
    })
  }

  const setMode = (mode: "normal" | "shell") => {
    setStore("mode", mode)
    setStore({ popover: null, slashMenu: false, slashMenuQuery: "" })
    requestAnimationFrame(() => editorRef?.focus())
  }

  const shellModeKey = "mod+shift+x"
  const normalModeKey = "mod+shift+e"

  command.register("prompt-input", () => [
    {
      id: "file.attach",
      title: language.t("prompt.action.attachFile"),
      category: language.t("command.category.file"),
      keybind: "mod+u",
      disabled: store.mode !== "normal",
      onSelect: pick,
    },
    {
      id: "prompt.mode.shell",
      title: language.t("command.prompt.mode.shell"),
      category: language.t("command.category.session"),
      keybind: shellModeKey,
      disabled: store.mode === "shell",
      onSelect: () => setMode("shell"),
    },
    {
      id: "prompt.mode.normal",
      title: language.t("command.prompt.mode.normal"),
      category: language.t("command.category.session"),
      keybind: normalModeKey,
      disabled: store.mode === "normal",
      onSelect: () => setMode("normal"),
    },
  ])

  const closePopover = () => setStore({ popover: null, slashMenu: false, slashMenuQuery: "" })

  const resetHistoryNavigation = (force = false) => {
    if (!force && (store.historyIndex < 0 || store.applyingHistory)) return
    setStore("historyIndex", -1)
    setStore("savedPrompt", null)
  }

  const clearEditor = () => {
    editorRef.innerHTML = ""
  }

  const setEditorText = (text: string) => {
    clearEditor()
    editorRef.textContent = text
  }

  const focusEditorEnd = () => {
    queueMicrotask(() => {
      editorRef.focus()
      const range = document.createRange()
      const selection = window.getSelection()
      range.selectNodeContents(editorRef)
      range.collapse(false)
      selection?.removeAllRanges()
      selection?.addRange(range)
    })
  }

  const currentCursor = () => {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || !editorRef.contains(selection.anchorNode)) return null
    return getCursorPosition(editorRef)
  }

  const restoreFocus = () => {
    requestAnimationFrame(() => {
      // A closing control must not overwrite edits or a selection already in progress.
      if (document.activeElement === editorRef) return
      const cursor = savedCursor ?? prompt.cursor() ?? promptLength(prompt.current())
      editorRef.focus()
      setCursorPosition(editorRef, cursor)
      queueScroll()
    })
  }

  const handleFocus = () => {
    if (!restoreEndOnFocus) return
    restoreEndOnFocus = false
    // A later frame can overwrite a selection already extended by the user's next key.
    setCursorPosition(editorRef, prompt.cursor() ?? promptLength(prompt.current()))
    queueScroll()
  }

  const renderEditorWithCursor = (parts: Prompt) => {
    const cursor = currentCursor()
    renderEditor(parts)
    if (cursor !== null) setCursorPosition(editorRef, prompt.cursor() ?? cursor)
  }

  createEffect(() => {
    props.controls.session.id
    if (props.controls.session.id) return
    if (!suggest()) return
    const interval = setInterval(() => {
      setStore("placeholder", (prev) => (prev + 1) % EXAMPLES.length)
    }, 6500)
    onCleanup(() => clearInterval(interval))
  })

  const [composing, setComposing] = createSignal(false)
  const isImeComposing = (event: KeyboardEvent) => event.isComposing || composing() || event.keyCode === 229

  const handleBlur = () => {
    const cursor = currentCursor()
    savedCursor = cursor
    if (cursor !== null && cursor !== prompt.cursor()) prompt.set(prompt.current(), cursor)
    closePopover()
    setComposing(false)
  }

  const handleCompositionStart = () => {
    setComposing(true)
  }

  const handleCompositionEnd = () => {
    setComposing(false)
    requestAnimationFrame(() => {
      if (composing()) return
      reconcile(prompt.current().filter((part) => part.type !== "image"))
    })
  }

  const referenceDescription = (reference: ReferenceInfo) =>
    reference.source.type === "git" ? reference.source.repository : reference.source.path

  const referenceList = createMemo(() =>
    sync()
      .data.reference.filter((reference) => !reference.hidden)
      .map(
        (reference): AtOption => ({
          type: "reference",
          name: reference.name,
          path: reference.path,
          display: reference.name,
          description: reference.description ?? referenceDescription(reference),
        }),
      ),
  )

  const agentList = createMemo(() =>
    props.controls.agents.available
      .filter((agent) => !agent.hidden && agent.mode !== "primary")
      .map((agent): AtOption => ({ type: "agent", name: agent.name, display: agent.name })),
  )

  const mcpResourceList = createMemo(() =>
    Object.values(sync().data.mcp_resource).map(
      (resource): AtOption => ({
        type: "resource",
        name: resource.name,
        uri: resource.uri,
        client: resource.server,
        display: resource.name,
        description: resource.description,
        mime: resource.mimeType,
      }),
    ),
  )

  const [skills, skillsActions] = createResource(sdk, (source) =>
    (async () => {
      if ((await resolveServerProtocol(source.protocol)) === "v1") return (await source.client.app.skills()).data ?? []
      return (await source.api.skill.list({ location: { directory: source.directory } })).data
    })().catch((error: unknown) => {
      showToast({
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : String(error),
        variant: "error",
      })
      return []
    }),
  )

  createRenderEffect(() => {
    onCleanup(
      serverSDK().event.listen((event) => {
        const type: string = event.details.type
        if (event.name !== "global" || type !== "config.reloaded") return
        // Reloads in the same event batch must supersede any earlier request.
        void skillsActions.refetch(false)
      }),
    )
  })

  const handleAtSelect = (option: AtOption | undefined) => {
    if (!option) return
    if (option.type === "namespace") {
      addPart({ type: "text", content: `@${option.name}:`, start: 0, end: 0 }, false, true)
      handleInput()
      return
    }
    if (option.type === "model") {
      addPart({
        type: "model",
        providerID: option.providerID,
        modelID: option.modelID,
        content: `@model:${option.name}`,
        start: 0,
        end: 0,
      })
      return
    }
    if (option.type === "variant") {
      addPart({ type: "variant", variant: option.variant, content: `@variant:${option.variant}`, start: 0, end: 0 })
      return
    }
    if (option.type === "skill") {
      addPart({ type: "skill", name: option.name, content: `$${option.name}`, start: 0, end: 0 })
      return
    }
    if (option.type === "agent") {
      addPart({ type: "agent", name: option.name, content: "@agent:" + option.name, start: 0, end: 0 })
      return
    }
    if (option.type === "reference") {
      addPart({
        type: "file",
        path: option.path,
        content: "@reference:" + option.name,
        start: 0,
        end: 0,
        mime: "application/x-directory",
        filename: option.name,
      })
      return
    }
    if (option.type === "resource") {
      addPart({
        type: "file",
        path: option.uri,
        content: "@resource:" + option.name,
        start: 0,
        end: 0,
        mime: option.mime ?? "text/plain",
        filename: option.name,
        url: option.uri,
        source: {
          type: "resource",
          text: { value: "@resource:" + option.name, start: 0, end: 0 },
          clientName: option.client,
          uri: option.uri,
        },
      })
      return
    }
    addPart({ type: "file", path: option.path, content: "@file:" + option.path, start: 0, end: 0 })
  }

  const atKey = (x: AtOption | undefined) => {
    if (!x) return ""
    if (x.type === "namespace" || x.type === "skill") return `${x.type}:${x.name}`
    if (x.type === "model") return `model:${x.providerID}/${x.modelID}`
    if (x.type === "variant") return `variant:${x.variant}`
    if (x.type === "agent") return `agent:${x.name}`
    if (x.type === "reference") return `reference:${x.name}`
    if (x.type === "resource") return `resource:${x.client}:${x.uri}`
    return `file:${x.path}`
  }

  const {
    flat: atRows,
    filter: atFilter,
    grouped: atGroups,
    active: atActive,
    setActive: setAtActive,
    onInput: atOnInput,
    onKeyDown: atOnKeyDown,
  } = useFilteredList<AtOption>({
    items: async (token) => {
      const query = token.slice(1)
      if (token.startsWith("$")) {
        const available = skills.latest ?? []
        return (query ? fuzzysort.go(query, available, { key: "name" }).map((item) => item.obj) : available).map(
          (item): AtOption => ({ type: "skill", name: item.name, display: item.name }),
        )
      }
      const namespaces = ["file", "agent", "model", "variant", "reference", "resource"]
      const colon = query.indexOf(":")
      if (colon === -1)
        return (query ? fuzzysort.go(query, namespaces).map((item) => item.target) : namespaces).map(
          (name): AtOption => ({ type: "namespace", name, display: `@${name}:` }),
        )
      const namespace = query.slice(0, colon)
      const search = query.slice(colon + 1)
      const filter = (items: AtOption[]) =>
        search ? fuzzysort.go(search, items, { key: "display" }).map((item) => item.obj) : items
      if (namespace === "model")
        return filter(
          props.controls.model.selection.list().map(
            (item): AtOption => ({
              type: "model",
              providerID: item.provider.id,
              modelID: item.id,
              name: item.name,
              display: `${item.name} (${item.provider.id}/${item.id})`,
            }),
          ),
        )
      if (namespace === "variant") {
        // Completion can run before handleInput persists the current DOM prompt.
        const model = resolveExecutionSelection(editorRef ? parseFromDOM() : prompt.current()).model
        return filter(
          ["default", ...Object.keys(model?.variants ?? {})].map(
            (variant): AtOption => ({ type: "variant", variant, display: variant }),
          ),
        )
      }
      const references = referenceList()
      const agents = agentList()
      const mcpResources = mcpResourceList()
      const open = recent()
      const seen = new Set(open)
      const pinned: AtOption[] = open.map((path) => ({ type: "file", path, display: path, recent: true }))
      if (namespace === "agent") return filter(agents)
      if (namespace === "reference") return filter(references)
      if (namespace === "resource") return filter(mcpResources)
      if (namespace !== "file") return []
      if (!search.trim()) return pinned
      const paths = await files.searchFilesAndDirectories(search)
      const fileOptions: AtOption[] = paths
        .filter((path) => !seen.has(path))
        .map((path) => ({ type: "file", path, display: path }))
      return [...filter(pinned), ...fileOptions]
    },
    key: atKey,
    preserveActive: true,
    limit: 10,
    filterKeys: ["display"],
    skipFilter: () => true,
    groupBy: (item) => {
      if (item.type === "reference") return "reference"
      if (item.type === "agent") return "agent"
      if (item.type === "resource") return "resource"
      if (item.type === "file" && item.recent) return "recent"
      return "file"
    },
    sortGroupsBy: (a, b) => {
      const rank = (category: string) => {
        if (category === "reference") return 0
        if (category === "agent") return 1
        if (category === "resource") return 2
        if (category === "recent") return 3
        return 4
      }
      return rank(a.category) - rank(b.category)
    },
  })
  const atFlat = () => (atGroups.loading ? [] : atRows())

  const slashCommands = createMemo<SlashCommand[]>(() => {
    const builtin = command.options
      .filter((opt) => !opt.disabled && !opt.id.startsWith("suggested.") && opt.slash)
      .map((opt) => ({
        id: opt.id,
        trigger: opt.slash!,
        title: opt.title,
        description: opt.description,
        keybind: opt.keybind,
        type: "builtin" as const,
      }))

    const custom = sync()
      .data.command.filter((cmd) => cmd.source !== "skill")
      .map((cmd) => ({
        id: `custom.${cmd.name}`,
        trigger: cmd.name,
        title: cmd.name,
        description: cmd.description,
        type: "custom" as const,
        // source: cmd.source,
      }))

    return [...custom, ...builtin]
  })

  const handleSlashSelect = (cmd: SlashCommand | undefined) => {
    if (!cmd) return
    const menu = store.slashMenu
    closePopover()
    const images = imageAttachments()

    if (cmd.type === "custom") {
      const text = `/${cmd.trigger} `
      if (menu) {
        editorRef.focus()
        setCursorPosition(editorRef, 0)
        addPart({ type: "text", content: text, start: 0, end: text.length })
        focusEditorEnd()
        return
      }
      addPart({ type: "text", content: text, start: 0, end: text.length }, false, true)
      return
    }

    if (menu) {
      command.trigger(cmd.id, "slash")
      return
    }

    clearEditor()
    prompt.set([...DEFAULT_PROMPT, ...images], 0)
    command.trigger(cmd.id, "slash")
  }

  const {
    flat: slashRows,
    filter: slashFilter,
    grouped: slashGroups,
    active: slashActive,
    setActive: setSlashActive,
    onInput: slashOnInput,
    onKeyDown: slashOnKeyDown,
  } = useFilteredList<SlashCommand>({
    items: slashCommands,
    key: (x) => x?.id,
    preserveActive: true,
    filterKeys: ["trigger", "title"],
  })
  const slashFlat = () => (slashGroups.loading ? [] : slashRows())

  const createPill = (part: Exclude<ContentPart, ImageAttachmentPart | { type: "text" }>) => {
    const pill = document.createElement("span")
    pill.textContent = part.content
    pill.setAttribute("data-type", part.type)
    if (part.type === "attachment") pill.dataset.attachmentId = part.id
    if (part.type === "file") {
      pill.setAttribute("data-path", part.path)
      if (part.mime) pill.setAttribute("data-mime", part.mime)
      if (part.filename) pill.setAttribute("data-filename", part.filename)
      if (part.url) pill.setAttribute("data-url", part.url)
      if (part.source?.type === "resource") {
        pill.setAttribute("data-source-type", part.source.type)
        pill.setAttribute("data-source-client-name", part.source.clientName)
        pill.setAttribute("data-source-uri", part.source.uri)
      }
    }
    if (part.type === "agent") pill.setAttribute("data-name", part.name)
    if (part.type === "skill") pill.setAttribute("data-name", part.name)
    if (part.type === "model") {
      pill.dataset.providerId = part.providerID
      pill.dataset.modelId = part.modelID
    }
    if (part.type === "variant") pill.dataset.variant = part.variant
    pill.setAttribute("contenteditable", "false")
    pill.style.userSelect = "text"
    pill.style.cursor = "default"
    return pill
  }

  const isNormalizedEditor = (parent: Node = editorRef): boolean =>
    Array.from(parent.childNodes).every((node) => {
      if (node instanceof Text || node instanceof HTMLBRElement) return true
      if (!(node instanceof HTMLElement)) return false
      // Replacing native paragraph nodes would invalidate the browser's undo entry.
      if (node.tagName === "DIV" || node.tagName === "P" || node.hasAttribute("data-prompt-anchor"))
        return isNormalizedEditor(node)
      return ["file", "agent", "model", "variant", "skill", "attachment"].includes(node.dataset.type ?? "")
    })

  const renderEditor = (parts: Prompt) => {
    clearEditor()
    for (const part of parts) {
      if (part.type === "text") {
        editorRef.appendChild(createTextFragment(part.content))
        continue
      }
      if (part.type !== "image") {
        const pill = createPill(part)
        if (editorRef.lastChild instanceof HTMLBRElement) editorRef.append(breakSupport(pill)!)
        editorRef.appendChild(pill)
      }
    }

    const last = editorRef.lastChild
    if (last?.nodeType === Node.ELEMENT_NODE && (last as HTMLElement).tagName === "BR") {
      editorRef.appendChild(breakSupport(null)!)
    }
  }

  const scrollSlashActiveIntoView = () => {
    const activeId = slashActive()
    if (!activeId || !slashPopoverRef) return

    requestAnimationFrame(() => {
      const element = slashPopoverRef.querySelector(`[data-slash-id="${activeId}"]`)
      element?.scrollIntoView({ block: "nearest", behavior: "smooth" })
    })
  }
  const selectPopoverRow = (id?: string) => {
    if (!store.popover) return false
    if (!store.slashMenu) {
      const { collapsed, cursorPosition } = getCaretState()
      if (!collapsed || cursorPosition !== prompt.cursor()) return false
      const trigger = promptTrigger(parseFromDOM(), cursorPosition)
      if (!trigger) return false
      const prefix = trigger.type === "slash" ? "/" : trigger.type === "skill" ? "$" : "@"
      const filter = store.popover === "slash" ? `/${slashFilter()}` : atFilter()
      if (prefix + trigger.query !== filter) return false
    }
    if (store.popover === "at") {
      const items = atFlat()
      const active = id ?? atActive()
      const item = items.find((entry) => atKey(entry) === active) ?? (id === undefined ? items[0] : undefined)
      if (!item) return false
      handleAtSelect(item)
      return true
    }

    if (store.popover === "slash") {
      const items = slashFlat()
      const active = id ?? slashActive()
      const item = items.find((entry) => entry.id === active) ?? (id === undefined ? items[0] : undefined)
      if (!item) return false
      handleSlashSelect(item)
      return true
    }
    return false
  }

  const reconcile = (input: Prompt) => {
    if (mirror.input) {
      mirror.input = false
      if (isNormalizedEditor()) return

      renderEditorWithCursor(input)
      return
    }

    const dom = parseFromDOM()
    if (isNormalizedEditor() && isPromptEqual(input, dom)) return

    renderEditorWithCursor(input)
  }

  createEffect(
    on(
      () => prompt.current(),
      (parts) => {
        if (composing()) return
        reconcile(parts.filter((part) => part.type !== "image"))
      },
    ),
  )

  const parseFromDOM = (root: ParentNode = editorRef): Prompt => {
    const parts: Prompt = []
    let position = 0
    let buffer = ""

    const flushText = () => {
      let content = buffer
      if (content.includes("\r")) content = content.replace(/\r\n?/g, "\n")
      buffer = ""
      if (!content) return
      parts.push({ type: "text", content, start: position, end: position + content.length })
      position += content.length
    }

    const pushFile = (file: HTMLElement) => {
      const content = file.textContent ?? ""
      const source =
        file.dataset.sourceType === "resource" && file.dataset.sourceClientName && file.dataset.sourceUri
          ? {
              type: "resource" as const,
              text: {
                value: content,
                start: position,
                end: position + content.length,
              },
              clientName: file.dataset.sourceClientName,
              uri: file.dataset.sourceUri,
            }
          : undefined
      parts.push({
        type: "file",
        path: file.dataset.path!,
        content,
        start: position,
        end: position + content.length,
        ...(file.dataset.mime ? { mime: file.dataset.mime } : {}),
        ...(file.dataset.filename ? { filename: file.dataset.filename } : {}),
        ...(file.dataset.url ? { url: file.dataset.url } : {}),
        ...(source ? { source } : {}),
      })
      position += content.length
    }

    const pushAgent = (agent: HTMLElement) => {
      const content = agent.textContent ?? ""
      parts.push({
        type: "agent",
        name: agent.dataset.name!,
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const visit = (node: Node) => {
      if (startsEditorLine(node)) buffer += "\n"
      if (node.nodeType === Node.TEXT_NODE) {
        buffer += node.textContent ?? ""
        return
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return

      const el = node as HTMLElement
      if (root === editorRef && el.dataset.type === "attachment" && el.dataset.attachmentId) {
        flushText()
        const content = el.textContent ?? ""
        parts.push({
          type: "attachment",
          id: el.dataset.attachmentId,
          content,
          start: position,
          end: position + content.length,
        })
        position += content.length
        return
      }
      if (el.dataset.type === "model" || el.dataset.type === "variant" || el.dataset.type === "skill") {
        flushText()
        const content = el.textContent ?? ""
        const base = { content, start: position, end: position + content.length }
        if (el.dataset.type === "model")
          parts.push({ ...base, type: "model", providerID: el.dataset.providerId!, modelID: el.dataset.modelId! })
        if (el.dataset.type === "variant") parts.push({ ...base, type: "variant", variant: el.dataset.variant! })
        if (el.dataset.type === "skill") parts.push({ ...base, type: "skill", name: el.dataset.name! })
        position += content.length
        return
      }
      if (el.dataset.type === "file") {
        flushText()
        pushFile(el)
        return
      }
      if (el.dataset.type === "agent") {
        flushText()
        pushAgent(el)
        return
      }
      if (el.tagName === "BR") {
        buffer += editorPlainText(el)
        return
      }
      if (emptyParagraph(el)) return
      for (const child of Array.from(el.childNodes)) {
        visit(child)
      }
    }

    root.childNodes.forEach(visit)

    flushText()

    if (parts.length === 0) parts.push(...DEFAULT_PROMPT)
    return parts
  }

  const handleInput = (event?: InputEvent) => {
    // Deleting the last character on a line makes Chromium insert a new BR at
    // the caret. Mark that landing point in place so native undo keeps its node.
    if (event?.inputType.startsWith("delete") || event?.inputType.startsWith("history")) {
      const sel = window.getSelection()
      const next = sel?.focusNode?.childNodes[sel.focusOffset]
      if (next instanceof HTMLBRElement && !next.nextSibling && sel?.isCollapsed && editorRef.contains(next)) {
        next.dataset.promptFiller = ""
      }
    }
    const rawParts = parseFromDOM()
    const images = imageAttachments()
    const cursorPosition = getCursorPosition(editorRef)
    const rawText =
      rawParts.length === 1 && rawParts[0]?.type === "text"
        ? rawParts[0].content
        : rawParts.map((p) => ("content" in p ? p.content : "")).join("")
    const hasNonText = rawParts.some((part) => part.type !== "text")
    // Chromium leaves a lone BR after the last character is deleted. An inserted
    // blank line also has an editable placeholder and must retain its logical cursor.
    const emptyBreak = editorRef.childNodes.length === 1 && editorRef.firstChild instanceof HTMLBRElement
    const shouldReset = (!rawText.length || emptyBreak) && !hasNonText && images.length === 0

    if (shouldReset) {
      closePopover()
      resetHistoryNavigation()
      if (prompt.dirty()) {
        mirror.input = true
        prompt.set(DEFAULT_PROMPT, 0)
      }
      queueScroll()
      return
    }

    const shellMode = store.mode === "shell"

    if (!shellMode) {
      const trigger = promptTrigger(rawParts, cursorPosition)

      if (trigger?.type === "at" || trigger?.type === "skill") {
        atOnInput(`${trigger.type === "skill" ? "$" : "@"}${trigger.query}`)
        setStore({ popover: "at", slashMenu: false, slashMenuQuery: "" })
      } else if (trigger?.type === "slash") {
        slashOnInput(trigger.query)
        setStore({ popover: "slash", slashMenu: false, slashMenuQuery: "" })
      } else {
        closePopover()
      }
    } else {
      closePopover()
    }

    resetHistoryNavigation()

    mirror.input = true
    prompt.set([...rawParts, ...images], cursorPosition)
    queueScroll()
  }

  const addPart = (part: ContentPart, literal = false, replaceTrigger = false) => {
    if (part.type === "image") return false

    const selection = window.getSelection()
    if (!selection) return false

    if (selection.rangeCount === 0 || !editorRef.contains(selection.anchorNode)) {
      editorRef.focus()
      const cursor = prompt.cursor() ?? promptLength(prompt.current())
      setCursorPosition(editorRef, cursor)
    }

    if (selection.rangeCount === 0) return false
    let range = selection.getRangeAt(0)
    if (!editorRef.contains(range.commonAncestorContainer)) return false

    if (!literal && (part.type !== "text" || replaceTrigger)) {
      const next = replacePromptTrigger(
        parseFromDOM(),
        getCursorPosition(editorRef),
        part,
        part.type === "file" || part.type === "agent",
      )
      if (next) {
        renderEditor(next.prompt)
        setCursorPosition(editorRef, next.cursor)
        handleInput()
        closePopover()
        return true
      }
    }

    // Range.deleteContents cannot remove an implicit paragraph separator. Native
    // text replacement records one undo entry; for a pill, join the lines first.
    if (!range.collapsed && range.cloneContents().querySelector("div, p")) {
      if (part.type === "text" && document.execCommand?.("insertText", false, part.content)) {
        closePopover()
        return true
      }
      if (document.execCommand?.("delete")) range = selection.getRangeAt(0)
    }

    if (part.type !== "text") {
      const pill = createPill(part)
      const gap = document.createTextNode(!literal && (part.type === "file" || part.type === "agent") ? " " : "")

      range.deleteContents()
      range.insertNode(gap)
      range.insertNode(pill)
      if (pill.previousSibling instanceof HTMLBRElement) {
        pill.before(breakSupport(pill)!)
        const tail = gap.nextSibling
        if (tail instanceof HTMLBRElement && tail.hasAttribute("data-prompt-filler")) tail.remove()
      }
      range.setStartAfter(gap)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
      if (part.type === "model" || part.type === "variant") {
        editorRef.querySelectorAll(`[data-type="${part.type}"]`).forEach((node) => {
          if (node !== pill) node.remove()
        })
      }
    }

    if (part.type === "text") {
      const fragment = createTextFragment(part.content)
      const last = fragment.lastChild
      range.deleteContents()
      range.insertNode(fragment)
      if (last) {
        if (last.nodeType === Node.TEXT_NODE) {
          range.setStart(last, last.textContent?.length ?? 0)
        }
        if (last.nodeType !== Node.TEXT_NODE) {
          range.setStartAfter(last)
          range.collapse(true)
          const next = nextEditorNode(editorRef, range)
          const support = breakSupport(next)
          if (support && !(next instanceof HTMLBRElement)) last.after(support)
        }
      }
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }

    handleInput()
    closePopover()
    return true
  }

  const addToHistory = (prompt: Prompt, mode: "normal" | "shell") => {
    history.add(prompt, mode, mode === "shell" ? [] : historyComments())
  }

  const copyPrompt = (event: ClipboardEvent, cut = false) => {
    if (copyEditorSelection(editorRef, event, cut) && cut) handleInput()
  }

  const pastePrompt = (event: ClipboardEvent) => {
    const html = event.clipboardData?.getData("application/x-opencode-prompt")
    if (!html) return handlePaste(event)
    event.preventDefault()
    const root = document.createElement("template")
    // Template contents stay inert and only known prompt fields enter the live editor.
    root.innerHTML = html
    const parts = parseFromDOM(root.content)
    parts.forEach((part) => addPart(part, true))
  }

  createEffect(
    on(
      () => props.edit?.id,
      (id) => {
        const edit = props.edit
        if (!id || !edit) return

        for (const item of prompt.context.items()) {
          prompt.context.remove(item.key)
        }

        for (const item of edit.context) {
          prompt.context.add({
            type: item.type,
            path: item.path,
            selection: item.selection,
            comment: item.comment,
            commentID: item.commentID,
            commentOrigin: item.commentOrigin,
            preview: item.preview,
          })
        }

        setStore("mode", "normal")
        closePopover()
        setStore("historyIndex", -1)
        setStore("savedPrompt", null)
        prompt.set(edit.prompt, promptLength(edit.prompt))
        queueMicrotask(() => {
          editorRef.focus()
          setCursorPosition(editorRef, promptLength(edit.prompt))
          queueScroll()
        })
        props.onEditLoaded?.()
      },
      { defer: true },
    ),
  )

  const navigateHistory = (direction: "up" | "down") => {
    const result = navigatePromptHistory({
      direction,
      entries: history.entries(store.mode),
      historyIndex: store.historyIndex,
      currentPrompt: prompt.current(),
      currentComments: historyComments(),
      savedPrompt: store.savedPrompt,
    })
    if (!result.handled) return false
    setStore("historyIndex", result.historyIndex)
    setStore("savedPrompt", result.savedPrompt)
    applyHistoryPrompt(result.entry, result.cursor)
    return true
  }

  const { addAttachment, addAttachments, removeAttachment, handlePaste } = createPromptAttachments({
    prompt,
    editor: () => editorRef,
    isDialogActive: () => !!dialog.active,
    setDraggingType: (type) => setStore("draggingType", type),
    focusEditor: () => {
      editorRef.focus()
      setCursorPosition(editorRef, promptLength(prompt.current()))
    },
    addPart,
    readClipboardImage: platform.readClipboardImage,
    getPathForFile: platform.getPathForFile,
  })

  const fileAttachmentInput = () => (
    <input
      ref={(el) => (fileInputRef = el)}
      type="file"
      multiple
      accept={ACCEPTED_FILE_TYPES.join(",")}
      class="hidden"
      onChange={(e) => {
        const list = e.currentTarget.files
        if (list) void addAttachments(Array.from(list))
        e.currentTarget.value = ""
      }}
    />
  )

  const variants = createMemo(() => ["default", ...props.controls.model.selection.variant.list()])
  // Check provider variants directly: `variants` also includes the UI-only default option.
  const showVariantControl = createMemo(() => props.controls.model.selection.variant.list().length > 0)
  const accepting = createMemo(() => {
    const id = props.controls.session.id
    if (!id) return permission.isAutoAcceptingDirectory(sdk().directory)
    return permission.isAutoAccepting(id, sdk().directory)
  })

  const { abort, handleSubmit } =
    props.submission ??
    createPromptSubmit({
      format: () => props.format,
      prompt,
      info,
      imageAttachments,
      commentCount,
      autoAccept: () => accepting(),
      mode: () => store.mode,
      working,
      editor: () => editorRef,
      queueScroll,
      promptLength,
      addToHistory,
      resetHistoryNavigation: () => {
        resetHistoryNavigation(true)
      },
      setMode: (mode) => setStore("mode", mode),
      setPopover: (popover) => {
        if (!popover) return closePopover()
        setStore({ popover, slashMenu: false, slashMenuQuery: "" })
      },
      newSessionWorktree: () => props.newSessionWorktree,
      newSessionWorkspace: () => props.newSessionWorkspace,
      onNewSessionWorktreeReset: props.onNewSessionWorktreeReset,
      onManageQueue: props.onManageQueue,
      onAbort: props.onAbort,
      onSubmit: props.onSubmit,
      onPreparing: (value) => {
        setStore("preparing", value)
        props.onPreparing?.(value)
      },
      model: props.controls.model.selection,
      skills: () => (skills.latest ?? []).map((skill) => skill.name),
    })

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isImeComposing(event)) return

    const action = command.promptKeybind(event)
    const enter = event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    const queue =
      enter &&
      action === "prompt.send" &&
      store.popover &&
      store.mode === "normal" &&
      parseQueueCommand(materializePrompt(prompt.current()).text)
    if (enter && !queue && selectPopoverRow()) {
      event.preventDefault()
      return
    }
    if (action === "prompt.newline") {
      event.preventDefault()
      if (insertEditorBreak(editorRef)) return
      addPart({ type: "text", content: "\n", start: 0, end: 0 })
      return
    }

    if (action === "prompt.send" && (!enter || !store.popover || queue)) {
      event.preventDefault()
      if (!event.repeat && !(working() && blank())) void handleSubmit(event)
      return
    }

    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "u") {
      event.preventDefault()
      if (store.mode !== "normal") return
      pick()
      return
    }

    if (event.key === "!" && store.mode === "normal") {
      const cursorPosition = getCursorPosition(editorRef)
      if (cursorPosition === 0) {
        setStore("mode", "shell")
        closePopover()
        event.preventDefault()
        return
      }
    }

    if (event.key === "Escape") {
      if (store.popover) {
        closePopover()
        event.preventDefault()
        event.stopPropagation()
        return
      }

      if (store.mode === "shell") {
        setStore("mode", "normal")
        event.preventDefault()
        event.stopPropagation()
        return
      }

      if (working()) {
        void abort()
        event.preventDefault()
        event.stopPropagation()
        return
      }

      if (escBlur()) {
        editorRef.blur()
        event.preventDefault()
        event.stopPropagation()
        return
      }
    }

    if (store.mode === "shell") {
      const { collapsed, cursorPosition, textLength } = getCaretState()
      if (event.key === "Backspace" && collapsed && cursorPosition === 0 && textLength === 0) {
        setStore("mode", "normal")
        event.preventDefault()
        return
      }
    }

    const ctrl = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey

    if (store.popover) {
      if (event.key === "Tab") {
        selectPopoverRow()
        event.preventDefault()
        return
      }
      const nav = event.key === "ArrowUp" || event.key === "ArrowDown"
      const ctrlNav = ctrl && (event.key === "n" || event.key === "p")
      if (nav || ctrlNav) {
        if (store.popover === "at") {
          if (!atGroups.loading) atOnKeyDown(event)
        }
        if (store.popover === "slash" && !slashGroups.loading) {
          slashOnKeyDown(event)
          scrollSlashActiveIntoView()
        }
        event.preventDefault()
        return
      }
    }

    if (ctrl && event.code === "KeyG") {
      if (store.popover) {
        closePopover()
        event.preventDefault()
        return
      }
      if (working()) {
        void abort()
        event.preventDefault()
      }
      return
    }

    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const { collapsed } = getCaretState()
      if (!collapsed) return

      const cursorPosition = getCursorPosition(editorRef)
      const textContent = prompt
        .current()
        .map((part) => ("content" in part ? part.content : ""))
        .join("")
      const direction = event.key === "ArrowUp" ? "up" : "down"
      if (!canNavigateHistoryAtCursor(direction, textContent, cursorPosition, store.historyIndex >= 0)) return
      if (navigateHistory(direction)) {
        event.preventDefault()
      }
      return
    }

    if (event.key === "Enter") event.preventDefault()
  }

  const handleSlashMenuKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isImeComposing(event)) return
    if (event.key === "Escape") {
      closePopover()
      requestAnimationFrame(() => editorRef.focus())
      event.preventDefault()
      return
    }

    if (event.key === "Tab" || event.key === "Enter") {
      if (event.key === "Enter" && (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey)) return
      selectPopoverRow()
      event.preventDefault()
      return
    }

    const ctrl = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    const nav = event.key === "ArrowUp" || event.key === "ArrowDown"
    const ctrlNav = ctrl && (event.key === "n" || event.key === "p")
    if (!nav && !ctrlNav) return
    if (!slashGroups.loading) {
      slashOnKeyDown(event)
      scrollSlashActiveIntoView()
    }
    event.preventDefault()
  }

  const agentsLoading = () => props.controls.agents.loading
  const agentsShouldFadeIn = createMemo<boolean>((prev) => prev ?? agentsLoading())
  const providersLoading = () => props.controls.model.loading
  const providersShouldFadeIn = createMemo<boolean>((prev) => prev ?? providersLoading())

  const [promptReady] = createResource(
    () => prompt.ready.promise,
    (p) => p,
  )

  const bindEditorRef = (el: HTMLDivElement) => {
    editorRef = el
    restoreEndOnFocus = true
    props.ref?.(el)
  }
  createEffect(() => {
    if (!resize || !scrollRef) return
    let height = scrollRef.clientHeight
    const observer = new ResizeObserver(() => {
      const previous = height
      height = scrollRef.clientHeight
      if (!height || height >= previous || composing() || document.activeElement !== editorRef) return
      const selection = window.getSelection()
      if (!selection?.rangeCount || !selection.isCollapsed || !editorRef.contains(selection.anchorNode)) return
      const caret = selection.getRangeAt(0).getBoundingClientRect()
      const view = scrollRef.getBoundingClientRect()
      if (!caret.height || caret.top < view.top - 1 || caret.bottom > view.top + previous - inset + 1) return
      if (caret.bottom > view.bottom - inset) scrollCursorIntoView()
    })
    observer.observe(scrollRef)
    onCleanup(() => observer.disconnect())
  })
  return (
    <div ref={resize?.setRoot} class="relative size-full flex flex-col gap-0">
      {(promptReady(), null)}
      <PromptPopover
        maxHeight={resize?.suggestions()?.maxHeight}
        popover={store.popover}
        setSlashPopoverRef={(el) => (slashPopoverRef = el)}
        atFlat={atFlat()}
        atActive={atActive() ?? undefined}
        atKey={atKey}
        setAtActive={setAtActive}
        onAtSelect={(item) => selectPopoverRow(atKey(item))}
        slashFlat={slashFlat()}
        slashActive={slashActive() ?? undefined}
        setSlashActive={setSlashActive}
        onSlashSelect={(item) => selectPopoverRow(item.id)}
        slashMenu={store.slashMenu}
        slashMenuQuery={store.slashMenuQuery}
        onSlashMenuInput={(value) => {
          setStore("slashMenuQuery", value)
          slashOnInput(value)
        }}
        onSlashMenuKeyDown={handleSlashMenuKeyDown}
        commandKeybind={command.keybind}
        commandKeybindParts={command.keybindParts}
        newLayoutDesigns={false}
        t={(key) => language.t(key as Parameters<typeof language.t>[0])}
      />
      <Show when={resize}>{(controller) => <ComposerResizeHandle resize={controller()} />}</Show>
      <GoalPanel id={props.controls.session.id} />
      <CommandArguments prompt={store.mode === "normal" && !store.popover ? prompt.current() : undefined} />
      <DockShellForm
        data-dock-border-underlay="legacy"
        onSubmit={handleSubmit}
        classList={{
          "group/prompt-input": true,
          "border-icon-info-active border-dashed": store.draggingType !== null,
          [props.class ?? ""]: !!props.class,
        }}
      >
        <PromptDragOverlay
          type={store.draggingType}
          label={language.t(store.draggingType === "@mention" ? "prompt.dropzone.file.label" : "prompt.dropzone.label")}
        />
        <PromptContextItems
          items={contextItems()}
          active={(item) => {
            const active = comments.active()
            return !!item.commentID && item.commentID === active?.id && item.path === active?.file
          }}
          openComment={openComment}
          remove={(item) => {
            if (item.commentID) comments.remove(item.path, item.commentID)
            prompt.context.remove(item.key)
          }}
          newLayoutDesigns={false}
          t={(key) => language.t(key as Parameters<typeof language.t>[0])}
        />
        <PromptImageAttachments
          attachments={imageAttachments()}
          onOpen={images.open}
          imageWarning={images.warning}
          onRemove={removeAttachment}
          removeLabel={language.t("prompt.attachment.remove")}
          fileLabel={language.t("ui.common.file")}
          newLayoutDesigns={false}
        />
        <div
          class="relative"
          onMouseDown={(e) => {
            const target = e.target
            if (!(target instanceof HTMLElement)) return
            if (target.closest('[data-action="prompt-attach"], [data-action="prompt-submit"]')) {
              return
            }
            editorRef?.focus()
          }}
        >
          <div
            class="relative max-h-[240px] overflow-y-auto no-scrollbar"
            ref={(el) => {
              scrollRef = el
              resize?.setEditorRegion(el)
            }}
            style={{
              "scroll-padding-bottom": space,
              "max-height": resize && `${resize.height() ?? Math.min(240, resize.availableHeight())}px`,
            }}
          >
            <div
              data-component="prompt-input"
              ref={bindEditorRef}
              role="textbox"
              aria-multiline="true"
              aria-label={placeholder()}
              contenteditable="true"
              autocapitalize={store.mode === "normal" ? "sentences" : "off"}
              autocorrect={store.mode === "normal" ? "on" : "off"}
              spellcheck={store.mode === "normal"}
              inputMode="text"
              // @ts-expect-error
              autocomplete="off"
              onInput={handleInput}
              onCopy={(event) => copyPrompt(event)}
              onCut={(event) => copyPrompt(event, true)}
              onPaste={pastePrompt}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onFocus={handleFocus}
              onBlur={handleBlur}
              onKeyDown={handleKeyDown}
              classList={{
                "select-text": true,
                "w-full pl-3 pr-2 pt-2 text-14-regular text-text-strong focus:outline-none whitespace-pre-wrap": true,
                "[&_[data-type=file]]:text-syntax-property": true,
                "[&_[data-type=agent]]:text-syntax-type": true,
                "[&_[data-type=model]]:text-syntax-type [&_[data-type=variant]]:text-syntax-type [&_[data-type=skill]]:text-syntax-property [&_[data-type=attachment]]:text-syntax-property": true,
                "font-mono!": store.mode === "shell",
              }}
              style={{
                "padding-bottom": space,
                "min-height": resize?.height() === undefined ? undefined : `${resize.height()}px`,
              }}
            />
            <div
              class="absolute top-0 inset-x-0 pl-3 pr-2 pt-2 text-14-regular text-text-weak pointer-events-none whitespace-nowrap truncate"
              classList={{ "font-mono!": store.mode === "shell" }}
              style={{ "padding-bottom": space, display: prompt.dirty() ? "none" : undefined }}
            >
              {placeholder()}
            </div>
          </div>

          <div
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 bottom-0"
            style={{
              height: space,
              background:
                "linear-gradient(to top, var(--surface-raised-stronger-non-alpha) calc(100% - 20px), transparent)",
            }}
          />

          <div class="pointer-events-none absolute bottom-2 right-2 flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ACCEPTED_FILE_TYPES.join(",")}
              class="hidden"
              onChange={(e) => {
                const list = e.currentTarget.files
                if (list) void addAttachments(Array.from(list))
                e.currentTarget.value = ""
              }}
            />

            <div class="flex items-center gap-1 pointer-events-auto">
              <Show when={working() && !blank() && !store.preparing}>
                <Button
                  data-action="prompt-queue"
                  type="button"
                  variant="ghost"
                  onClick={(event: MouseEvent) => void handleSubmit(event, "queue")}
                >
                  <Icon name="arrow-up" size="small" />
                  {language.t("prompt.action.queue")}
                </Button>
              </Show>
              <Show when={working() || !blank()}>
                <Tooltip placement="top" value={tip()}>
                  <Button
                    data-action="prompt-submit"
                    type="submit"
                    onClick={(event: MouseEvent) => {
                      if (!store.preparing) return
                      event.preventDefault()
                      void abort()
                    }}
                    disabled={!working() && blank()}
                    tabIndex={store.mode === "normal" ? undefined : -1}
                    variant="primary"
                    class="h-8"
                    aria-label={submitLabel()}
                  >
                    <Icon name={stopping() ? "stop" : "arrow-up"} size="small" />
                    {submitLabel()}
                  </Button>
                </Tooltip>
              </Show>
            </div>
          </div>

          <div class="pointer-events-none absolute bottom-2 left-2">
            <div
              aria-hidden={store.mode !== "normal"}
              class="pointer-events-auto"
              style={{
                "pointer-events": buttonsSpring() > 0.5 ? "auto" : "none",
              }}
            >
              <TooltipKeybind
                placement="top"
                title={language.t("prompt.action.attachFile")}
                keybind={command.keybind("file.attach")}
              >
                <Button
                  data-action="prompt-attach"
                  type="button"
                  variant="ghost"
                  class="size-8 p-0"
                  style={buttons()}
                  onClick={pick}
                  disabled={store.mode !== "normal"}
                  tabIndex={store.mode === "normal" ? undefined : -1}
                  aria-label={language.t("prompt.action.attachFile")}
                >
                  <Icon name="plus" class="size-4.5" />
                </Button>
              </TooltipKeybind>
            </div>
          </div>
        </div>
      </DockShellForm>
      <Show when={store.mode === "normal" || store.mode === "shell"}>
        <DockTray attach="top">
          <div class="px-1.75 pt-5.5 pb-2 flex items-center gap-2 min-w-0">
            <div class="flex items-center gap-1.5 min-w-0 flex-1 relative">
              <div
                class="h-7 flex items-center gap-1.5 min-w-0 absolute inset-0"
                style={{
                  padding: "0 0px 0 8px",
                  ...shell(),
                }}
              >
                <Icon name="console" />
                <span class="truncate text-13-medium text-text-base">{language.t("prompt.mode.shell")}</span>
                <div class="flex-1" />
                <Button
                  variant="ghost"
                  class="text-text-base"
                  onClick={() => {
                    setStore("mode", "normal")
                  }}
                >
                  {language.t("common.cancel")}
                </Button>
              </div>
              <div class="flex items-center gap-1.5 min-w-0 flex-1 h-7">
                <Show when={!agentsLoading()}>
                  <div
                    data-component="prompt-agent-control"
                    classList={{ "animate-in fade-in duration-300": agentsShouldFadeIn() }}
                  >
                    <TooltipKeybind
                      placement="top"
                      gutter={4}
                      title={language.t("command.agent.cycle")}
                      keybind={command.keybind("agent.cycle")}
                    >
                      <Select
                        size="normal"
                        options={props.controls.agents.options}
                        current={props.controls.agents.current}
                        onSelect={(value) => {
                          if (!value || value === props.controls.agents.current) return
                          props.controls.agents.select(value)
                          restoreFocus()
                        }}
                        class="capitalize max-w-[160px] text-text-base"
                        valueClass="truncate text-13-regular text-text-base"
                        triggerStyle={control()}
                        triggerProps={{ "data-action": "prompt-agent" }}
                        variant="ghost"
                      />
                    </TooltipKeybind>
                  </div>
                </Show>
                <Show when={!providersLoading()}>
                  <Show when={store.mode !== "shell"}>
                    <div
                      data-component="prompt-model-control"
                      classList={{ "animate-in fade-in duration-300": providersShouldFadeIn() }}
                    >
                      <Show
                        when={props.controls.model.paid}
                        fallback={
                          <TooltipKeybind
                            placement="top"
                            gutter={4}
                            title={language.t("command.model.choose")}
                            keybind={command.keybind("model.choose")}
                          >
                            <Button
                              data-action="prompt-model"
                              as="div"
                              variant="ghost"
                              size="normal"
                              class="min-w-0 max-w-[320px] text-13-regular text-text-base group"
                              style={control()}
                              onClick={() => {
                                dialog.show(() => <DialogSelectModelUnpaid model={props.controls.model.selection} />)
                              }}
                            >
                              <Show when={props.controls.model.selection.current()?.provider?.id}>
                                <ProviderIcon
                                  id={props.controls.model.selection.current()?.provider?.id ?? ""}
                                  class="size-4 shrink-0 opacity-40 group-hover:opacity-100 transition-opacity duration-150"
                                  style={{ "will-change": "opacity", transform: "translateZ(0)" }}
                                />
                              </Show>
                              <span class="truncate">
                                {language.t("prompt.controls.savedModel", {
                                  model:
                                    props.controls.model.selection.current()?.name ??
                                    language.t("dialog.model.select.title"),
                                })}
                              </span>
                              <Icon name="chevron-down" size="small" class="shrink-0" />
                            </Button>
                          </TooltipKeybind>
                        }
                      >
                        <TooltipKeybind
                          placement="top"
                          gutter={4}
                          title={language.t("command.model.choose")}
                          keybind={command.keybind("model.choose")}
                        >
                          <ModelSelectorPopover
                            model={props.controls.model.selection}
                            trigger={(triggerProps) => (
                              <Button
                                {...triggerProps}
                                variant="ghost"
                                size="normal"
                                style={control()}
                                class="min-w-0 max-w-[320px] text-13-regular text-text-base group"
                                data-action="prompt-model"
                              >
                                <Show when={props.controls.model.selection.current()?.provider?.id}>
                                  <ProviderIcon
                                    id={props.controls.model.selection.current()?.provider?.id ?? ""}
                                    class="size-4 shrink-0 opacity-40 group-hover:opacity-100 transition-opacity duration-150"
                                    style={{ "will-change": "opacity", transform: "translateZ(0)" }}
                                  />
                                </Show>
                                <span class="truncate">
                                  {language.t("prompt.controls.savedModel", {
                                    model:
                                      props.controls.model.selection.current()?.name ??
                                      language.t("dialog.model.select.title"),
                                  })}
                                </span>
                                <Icon name="chevron-down" size="small" class="shrink-0" />
                              </Button>
                            )}
                            onClose={restoreFocus}
                          />
                        </TooltipKeybind>
                      </Show>
                    </div>
                    <Show when={showVariantControl()}>
                      <div
                        data-component="prompt-variant-control"
                        classList={{ "animate-in fade-in duration-300": providersShouldFadeIn() }}
                      >
                        <TooltipKeybind
                          placement="top"
                          gutter={4}
                          title={language.t("command.model.variant.cycle")}
                          keybind={command.keybind("model.variant.cycle")}
                        >
                          <Select
                            size="normal"
                            options={variants()}
                            current={props.controls.model.selection.variant.current() ?? "default"}
                            label={(x) =>
                              language.t("prompt.controls.savedVariant", {
                                variant: x === "default" ? language.t("common.default") : x,
                              })
                            }
                            onSelect={(value) => {
                              // The controlled Select also reports its current value on mount.
                              if (!value || value === (props.controls.model.selection.variant.current() ?? "default"))
                                return
                              props.controls.model.selection.variant.set(value === "default" ? undefined : value)
                              restoreFocus()
                            }}
                            class="capitalize max-w-[160px] text-text-base"
                            valueClass="truncate text-13-regular text-text-base"
                            triggerStyle={control()}
                            triggerProps={{ "data-action": "prompt-model-variant" }}
                            variant="ghost"
                          />
                        </TooltipKeybind>
                      </div>
                    </Show>
                    <Show when={executionDiffers()}>
                      <span
                        data-component="prompt-effective-selection"
                        class="min-w-0 max-w-[320px] truncate text-12-regular text-text-weak"
                        title={language.t("prompt.controls.effectiveSelection", {
                          model: `${executionSelection().model?.name} (${executionSelection().model?.provider.id})`,
                          variant: executionSelection().variant ?? language.t("common.default"),
                        })}
                      >
                        {language.t("prompt.controls.effectiveSelection", {
                          model: `${executionSelection().model?.name} (${executionSelection().model?.provider.id})`,
                          variant: executionSelection().variant ?? language.t("common.default"),
                        })}
                      </span>
                    </Show>
                  </Show>
                </Show>
              </div>
            </div>
          </div>
        </DockTray>
      </Show>
    </div>
  )
}
