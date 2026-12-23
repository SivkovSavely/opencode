import type { Message, Part, Session, SessionQueueV1Payload } from "@opencode-ai/sdk/v2/client"
import { showToast } from "@/utils/toast"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { Binary } from "@opencode-ai/core/util/binary"
import { useLocation, useNavigate, useParams, useSearchParams } from "@solidjs/router"
import { batch, createSignal, onCleanup, startTransition, type Accessor } from "solid-js"
import { unwrap } from "solid-js/store"
import { useTabs } from "@/context/tabs"
import { useServerSync, type ServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useLocal, type ModelSelection } from "@/context/local"
import { pendingModelSelectionEdit } from "@/context/model-selection-edit"
import { usePermission } from "@/context/permission"
import {
  createTabPromptState,
  type ContextItem,
  type ImageAttachmentPart,
  type Prompt,
  type usePrompt,
} from "@/context/prompt"
import { useSDK, type DirectorySDK } from "@/context/sdk"
import { useSync, type DirectorySync } from "@/context/sync"
import { Identifier } from "@/utils/id"
import { contains } from "@/utils/git-checkout"
import { checkoutKey, checkoutPathStyle } from "@/utils/path-key"
import { Worktree as WorktreeState } from "@/utils/worktree"
import { buildRequestParts } from "./build-request-parts"
import { formatServerError } from "@/utils/server-errors"
import { ScopedKey } from "@/utils/server-scope"
import { createPromptSubmissionState } from "./submission-state"
import { normalizeSessionInfo } from "@/utils/session"
import { Event } from "@opencode-ai/schema/event"
import { ImageResizeError, serializeAttachments } from "./serialize-attachments"
import { queuePayload, QueuePayloadError } from "./queue-payload"
import { Schema } from "effect"
import { SessionQueueV1 } from "@opencode-ai/schema/v1/session-queue"
import { queuePreview } from "@/utils/session-queue"
import { beginGoalCommand, stopGoal, updateGoal } from "@/utils/goal"
import {
  materializePrompt,
  commandBody,
  resolvePromptSelection,
  activePromptSelection,
  parseQueueCommand,
  contemplatedPromptSelection,
  trackPromptAdmission,
  type PromptSelection,
} from "./controls"

type PendingPrompt = {
  abort: AbortController
  cleanup: VoidFunction
}

type ActiveSubmission = {
  abort?: AbortController
  attachments?: AbortController
  encodingQueue?: boolean
  session?: { sessionID: string; api: DirectorySDK["api"]["session"] }
  releasePrompt?: (discard?: boolean) => void
}

type PendingNewSession = {
  workspaceKey: ScopedKey
  intentKey: ScopedKey
  directory: string
  gitRoot?: string
  gitPrimary?: string
  checkoutMatch: "linked" | "exact" | "inside"
  projectID?: string
  ready?: boolean
  session?: Session
}

async function verifyCheckout(
  sdk: DirectorySDK,
  from: string,
  root: string | undefined,
  directory: string,
  match: PendingNewSession["checkoutMatch"],
  signal?: AbortSignal,
  expectedPrimary?: string,
) {
  const data = await sdk.client.path.get({ directory: from }, { signal }).then((result) => result.data, () => undefined)
  if (!data?.gitCheckouts) return
  const style = checkoutPathStyle(data.home)
  const key = (path: string) => checkoutKey(path, style)
  const primary = data.gitCheckouts.primary
  if (expectedPrimary && key(primary) !== key(expectedPrimary)) return
  const linked = data.gitCheckouts.linked.map(key)
  const roots = [key(primary), ...linked]
  const target = key(directory)
  if (root && !roots.includes(key(root))) return
  const matches =
    match === "linked"
      ? linked.includes(target)
      : match === "exact"
        ? roots.includes(target)
        : roots.some((root) => contains(target, root))
  if (matches) return primary
}

const pending = new Map<string, PendingPrompt>()

function createSubmissionRuntime() {
  const [preparing, setPreparing] = createSignal(false)
  return {
    preparing,
    setPreparing,
    submitting: new Set<string>(),
    activeSubmissions: new Map<string, ActiveSubmission>(),
    pendingNewSessions: new Map<string, PendingNewSession>(),
    queueRetries: new Map<string, { id: string; signature: string; payload: SessionQueueV1Payload }>(),
    goalRetries: new Map<string, { id: string; signature: string }>(),
  }
}

export type FollowupDraft = {
  format?: import("@opencode-ai/sdk/v2").OutputFormatJsonSchema
  selection?: PromptSelection
  sessionID: string
  sessionDirectory: string
  prompt: Prompt
  context: (ContextItem & { key: string })[]
  agent: string
  model: { providerID: string; modelID: string }
  variant?: string
}

type FollowupSendInput = {
  api: DirectorySDK["api"]["session"]
  serverSync: ServerSync
  sync: DirectorySync
  draft: FollowupDraft
  execution: { providerID: string; modelID: string; variant?: string }
  forceDefaultVariant?: boolean
  messageID?: string
  optimisticBusy?: boolean
  optimisticAfterSend?: boolean
  signal?: AbortSignal
  before?: () => Promise<boolean> | boolean
  canAdmit?: () => boolean
  edit?: ReturnType<typeof pendingModelSelectionEdit>
  readAdmitted?: (messageID: string) => Promise<{ info: Message; parts: Part[] } | undefined>
}

const draftText = (prompt: Prompt) => prompt.map((part) => ("content" in part ? part.content : "")).join("")

async function commandFiles(draft: FollowupDraft, signal?: AbortSignal) {
  const clean = materializePrompt(draft.prompt)
  const images = await serializeAttachments(clean.prompt, signal)
  return buildRequestParts({
    prompt: clean.prompt,
    context: draft.context,
    images,
    text: clean.text,
    sessionID: draft.sessionID,
    messageID: "",
    sessionDirectory: draft.sessionDirectory,
  }).requestParts.flatMap((part) => (part.type === "file" ? [{ uri: part.url, name: part.filename }] : []))
}

export async function sendFollowupDraft(input: FollowupSendInput) {
  input = { ...input, draft: structuredClone(unwrap(input.draft)) }
  const clean = materializePrompt(
    input.draft.prompt,
    input.sync.data.command.filter((item) => item.source === "skill").map((item) => item.name),
  )
  const selection = { inheritActive: true, ...clean.selection, ...input.draft.selection }
  const variant = input.forceDefaultVariant ? "default" : input.draft.variant
  const execution = input.execution
  const text = clean.text
  if (!text.trim() && !clean.prompt.some((part) => part.type !== "text") && !input.draft.context.length) return false
  const setBusy = () => {
    if (!input.optimisticBusy) return
    input.serverSync.session.set("session_status", input.draft.sessionID, { type: "busy" })
  }

  const setIdle = () => {
    if (!input.optimisticBusy) return
    input.serverSync.session.set("session_status", input.draft.sessionID, { type: "idle" })
  }

  const wait = async () => {
    if (input.signal?.aborted) return false
    const ok = await input.before?.()
    if (ok === false || input.signal?.aborted) return false
    return true
  }

  const command = commandBody(text)
  const cmd = command?.name
  if (cmd && input.sync.data.command.find((item) => item.name === cmd && item.source !== "skill")) {
    setBusy()
    try {
      if (!(await wait())) {
        setIdle()
        return false
      }

      const files = await commandFiles({ ...input.draft, prompt: clean.prompt }, input.signal)
      if (input.signal?.aborted || input.canAdmit?.() === false) {
        setIdle()
        return false
      }

      const messageID = input.messageID ?? Identifier.ascending("message")
      input.edit?.submitted(messageID)
      await input.api.command({
        sessionID: input.draft.sessionID,
        id: messageID,
        command: cmd,
        arguments: command!.arguments,
        selection,
        agent: input.draft.agent,
        model: {
          id: input.draft.model.modelID,
          providerID: input.draft.model.providerID,
          variant,
        },
        files,
      })
      return true
    } catch (err) {
      setIdle()
      if (input.signal?.aborted && err === input.signal.reason) return false
      throw err
    }
  }

  const messageID = input.messageID ?? Identifier.ascending("message")
  const encodedImages = await serializeAttachments(clean.prompt, input.signal).catch((err) => {
    if (input.signal?.aborted) return
    throw err
  })
  if (!encodedImages || input.signal?.aborted) return false
  const { requestParts, optimisticParts } = buildRequestParts({
    prompt: clean.prompt,
    context: input.draft.context,
    images: encodedImages,
    text,
    sessionID: input.draft.sessionID,
    messageID,
    sessionDirectory: input.draft.sessionDirectory,
  })

  const message: Message = {
    id: messageID,
    sessionID: input.draft.sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: input.draft.agent,
    model: {
      providerID: execution.providerID,
      modelID: execution.modelID,
      variant: execution.variant === "default" ? undefined : execution.variant,
    },
  }
  const explicit = !!selection.model && selection.variant !== undefined
  const acknowledge = explicit ? trackPromptAdmission(message) : undefined

  const add = () =>
    input.sync.session.optimistic.add({
      directory: input.draft.sessionDirectory,
      sessionID: input.draft.sessionID,
      message,
      parts: optimisticParts,
    })

  const remove = () =>
    input.sync.session.optimistic.remove({
      directory: input.draft.sessionDirectory,
      sessionID: input.draft.sessionID,
      messageID,
    })

  batch(() => {
    setBusy()
    if (!input.optimisticAfterSend) add()
  })

  try {
    if (!(await wait()) || input.signal?.aborted || input.canAdmit?.() === false) {
      batch(() => {
        setIdle()
        remove()
      })
      return false
    }

    input.edit?.submitted(messageID)
    await input.api.prompt({
      ...(input.draft.format && { format: input.draft.format }),
      sessionID: input.draft.sessionID,
      id: messageID,
      agent: input.draft.agent,
      model: input.draft.model,
      variant,
      selection,
      legacyParts: requestParts,
      text: requestParts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
      files: requestParts.flatMap((part) => {
        if (part.type !== "file") return []
        const text = part.source?.text
        return [
          {
            uri: part.url,
            name: part.filename,
            mention: text ? { start: text.start, end: text.end, text: text.value } : undefined,
          },
        ]
      }),
      agents: requestParts.flatMap((part) =>
        part.type === "agent"
          ? [
              {
                name: part.name,
                mention: part.source
                  ? { start: part.source.start, end: part.source.end, text: part.source.value }
                  : undefined,
              },
            ]
          : [],
      ),
    })
    // A resolved request was admitted even if Stop raced its response.
    acknowledge?.()
    if (input.optimisticAfterSend) add()
  } catch (err) {
    batch(() => {
      setIdle()
      remove()
    })
    throw err
  }
  if (
    !explicit &&
    (selection.model || selection.variant !== undefined) &&
    !input.sync.data.session_message?.[input.draft.sessionID]?.some((item) => item.id === messageID)
  ) {
    const admitted = await input.readAdmitted?.(messageID).catch(() => undefined)
    if (admitted?.info.id === messageID && admitted.info.sessionID === input.draft.sessionID) {
      input.sync.session.confirmLegacyUser(admitted)
    }
  }
  return true
}

type PromptSubmitInput = {
  format?: Accessor<FollowupDraft["format"]>
  prompt: ReturnType<typeof usePrompt>
  info: Accessor<{ id: string; directory?: string } | undefined>
  imageAttachments: Accessor<ImageAttachmentPart[]>
  commentCount: Accessor<number>
  autoAccept: Accessor<boolean>
  mode: Accessor<"normal" | "shell">
  working: Accessor<boolean>
  editor: () => HTMLDivElement | undefined
  queueScroll: () => void
  promptLength: (prompt: Prompt) => number
  addToHistory: (prompt: Prompt, mode: "normal" | "shell") => void
  resetHistoryNavigation: () => void
  setMode: (mode: "normal" | "shell") => void
  setPopover: (popover: "at" | "slash" | null) => void
  newSessionWorktree?: Accessor<string | undefined | Promise<string | undefined>>
  newSessionWorkspace?: Accessor<{ name: string; revision?: string } | undefined>
  onNewSessionWorktreeReset?: () => void
  onManageQueue?: () => void
  onAbort?: () => void
  onSubmit?: () => void
  onPreparing?: (value: boolean) => void
  worktreeReadyTimeoutMs?: number
  model?: ModelSelection
  skills?: Accessor<string[]>
}

export function createPromptSubmit(input: PromptSubmitInput) {
  const navigate = useNavigate()
  const location = useLocation()
  const sdk = useSDK()
  const sync = useSync()
  const serverSync = useServerSync()
  const local = useLocal()
  const permission = usePermission()
  const prompt = input.prompt
  const layout = useLayout()
  const language = useLanguage()
  const params = useParams()
  const [search] = useSearchParams<{ draftId?: string }>()
  const tabs = useTabs()
  const pendingKey = (scope: DirectorySDK["scope"], sessionID: string) => ScopedKey.from(scope, sessionID)
  const draftTab = search.draftId ? tabs.draft(search.draftId) : undefined
  const draftDestination = (tab: { server: string; directory: string }) => JSON.stringify([tab.server, tab.directory])
  const destination = draftTab && draftDestination(draftTab)
  const draftRuntimes =
    draftTab && tabs.state(draftTab, "submission", () => new Map<string, ReturnType<typeof createSubmissionRuntime>>())
  const runtime = (destination && draftRuntimes?.get(destination)) || createSubmissionRuntime()
  if (draftRuntimes && destination) {
    // Keep an in-flight lock even if the draft changes projects and then returns.
    for (const [key, state] of draftRuntimes) {
      if (key !== destination && state.submitting.size === 0) draftRuntimes.delete(key)
    }
    draftRuntimes.set(destination, runtime)
  }
  const { submitting, activeSubmissions, pendingNewSessions, queueRetries } = runtime
  const setPreparing = (value: boolean) => {
    runtime.setPreparing(value)
    input.onPreparing?.(value)
  }
  let validatingWorktree: AbortController | undefined
  // Only validation is tied to the composer mount. Once preparation or admission starts,
  // the existing worktree and session lifecycle owns the attempt.
  onCleanup(() => validatingWorktree?.abort())
  const destinationKey = () => JSON.stringify([location.pathname, search.draftId])

  const validate = async <T>(active: ActiveSubmission, run: (signal: AbortSignal) => Promise<T>) => {
    const previous = active.abort
    if (previous?.signal.aborted) return null
    const controller = new AbortController()
    active.abort = validatingWorktree = controller
    const { promise: aborted, resolve: cancel } = Promise.withResolvers<null>()
    const onAbort = () => cancel(null)
    controller.signal.addEventListener("abort", onAbort, { once: true })
    try {
      const result = await Promise.race([run(controller.signal).catch(() => undefined), aborted])
      return controller.signal.aborted ? null : result
    } finally {
      controller.signal.removeEventListener("abort", onAbort)
      if (validatingWorktree === controller) validatingWorktree = undefined
      active.abort = previous
    }
  }

  const errorMessage = (err: unknown) => {
    if (err instanceof ImageResizeError) return language.t("prompt.toast.imageResizeFailed.description")
    if (err instanceof QueuePayloadError) return language.t(err.key)
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string") return err.message
    if (err && typeof err === "object" && "data" in err) {
      const data = (err as { data?: { message?: string } }).data
      if (data?.message) return data.message
    }
    if (err instanceof Error) return err.message
    return language.t("common.requestFailed")
  }

  const waitForCreatedWorktree = async (scope: DirectorySDK["scope"], directory: string, signal: AbortSignal) => {
    const status = WorktreeState.get(scope, directory)
    if (status?.status === "ready") return true
    if (status?.status === "failed") throw new Error(status.message)

    WorktreeState.pending(scope, directory)
    let abortListener: () => void = () => {}
    const aborted = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
      abortListener = () => resolve({ status: "failed", message: "aborted" })
      if (signal.aborted) abortListener()
      else signal.addEventListener("abort", abortListener, { once: true })
    })
    const timeoutMs = input.worktreeReadyTimeoutMs ?? 5 * 60 * 1000
    const timer = { id: undefined as number | undefined }
    const timeout = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
      timer.id = window.setTimeout(
        () => resolve({ status: "failed", message: language.t("workspace.error.stillPreparing") }),
        timeoutMs,
      )
    })
    const result = await Promise.race([WorktreeState.wait(scope, directory), aborted, timeout]).finally(() => {
      if (timer.id !== undefined) window.clearTimeout(timer.id)
      signal.removeEventListener("abort", abortListener)
    })
    if (signal.aborted) return false
    if (result.status === "failed") throw new Error(result.message)
    return true
  }

  const abort = async () => {
    const active = activeSubmissions.get(destinationKey())
    active?.attachments?.abort()
    if (active?.encodingQueue) return
    const target = active?.session?.sessionID ?? params.id
    if (target) stopGoal(sdk().scope, target)
    if (active?.abort) {
      active.abort.abort()
      input.onAbort?.()
      if (active.session) {
        return active.session.api.interrupt({ sessionID: active.session.sessionID }).catch(() => {})
      }
      return Promise.resolve()
    }

    const sessionID = params.id
    if (!sessionID) {
      if (active?.session) {
        input.onAbort?.()
        return active.session.api.interrupt({ sessionID: active.session.sessionID }).catch(() => {})
      }
      return Promise.resolve()
    }

    serverSync().session.set("todo", sessionID, [])

    input.onAbort?.()

    const key = pendingKey(sdk().scope, sessionID)
    const queued = pending.get(key)
    if (queued) {
      queued.abort.abort()
      queued.cleanup()
      pending.delete(key)
      return Promise.resolve()
    }
    return sdk()
      .api.session.interrupt({ sessionID })
      .catch(() => {})
  }

  const clearContext = (target: ReturnType<ReturnType<typeof usePrompt>["capture"]>) => {
    for (const item of target.context.items()) {
      target.context.remove(item.key)
    }
  }

  const seed = (sourceSync: ReturnType<typeof serverSync>, dir: string, info: Session) => {
    sourceSync.session.remember(info)
    const [, setStore] = sourceSync.child(dir)
    setStore("session", (list: Session[]) => {
      const result = Binary.search(list, info.id, (item) => item.id)
      const next = [...list]
      if (result.found) {
        next[result.index] = info
        return next
      }
      next.splice(result.index, 0, info)
      return next
    })
  }

  const handleSubmit = (event: Event, delivery: "steer" | "queue" = "steer") => {
    event.preventDefault()
    const draftID = search.draftId
    const sourceKey = destinationKey()
    if (submitting.has(sourceKey)) return
    submitting.add(sourceKey)
    const active: ActiveSubmission = {}
    activeSubmissions.set(sourceKey, active)
    return handleSubmitBody(draftID, sourceKey, active, delivery).finally(() => {
      active.releasePrompt?.()
      submitting.delete(sourceKey)
      if (activeSubmissions.get(sourceKey) === active) activeSubmissions.delete(sourceKey)
      if (destinationKey() === sourceKey || !activeSubmissions.has(destinationKey())) setPreparing(false)
      const current = draftID && tabs.draft(draftID)
      if (destination && submitting.size === 0 && (!current || draftDestination(current) !== destination)) {
        draftRuntimes?.delete(destination)
      }
    })
  }

  const handleSubmitBody = async (
    initialDraftID: string | undefined,
    initialKey: string,
    active: ActiveSubmission,
    delivery: "steer" | "queue",
  ) => {
    const sourceSDK = sdk()
    const sourceSync = serverSync()
    const sourceDirectorySync = sync()
    const draftDirectory = sourceSDK.directory
    const isNewSession = !params.id
    const format = isNewSession ? undefined : structuredClone(unwrap(input.format?.()))
    const project = isNewSession ? sourceDirectorySync.project : undefined
    const projectID = project?.id
    const vcs = project?.vcs
    // The global non-Git project's worktree is a registry placeholder, not a destination.
    const gitRoot = vcs === "git" ? project?.worktree : undefined
    const checkoutStyle = gitRoot ? sourceSync.gitCheckoutPathStyle() : undefined
    const knownPrimary =
      gitRoot &&
      sourceSync.gitCheckouts().find((repo) =>
        [repo.primary, ...repo.linked].some((path) => checkoutKey(path, checkoutStyle) === checkoutKey(gitRoot, checkoutStyle)),
      )?.primary
    const origin = initialDraftID ? tabs.draft(initialDraftID) : undefined
    const initialDraft = origin && { draftID: origin.draftID, server: origin.server, directory: origin.directory }
    const initialWorktree = origin?.worktree
    const initialName = origin?.workspaceName?.name
    const initialRevision = origin?.workspaceName?.revision
    const draftUnchanged = () => {
      if (!initialDraftID) return true
      const draft = tabs.draft(initialDraftID)
      return !!initialDraft && draft?.server === initialDraft.server && draft.directory === initialDraft.directory
    }
    const destinationUnchanged = () => {
      if (destinationKey() !== initialKey || sdk() !== sourceSDK || !draftUnchanged()) return false
      if (!initialDraftID) return true
      const draft = tabs.draft(initialDraftID)
      return (
        draft?.worktree === initialWorktree &&
        draft?.workspaceName?.name === initialName &&
        draft?.workspaceName?.revision === initialRevision
      )
    }
    const projectUnchanged = () => {
      const current = sourceDirectorySync.project
      return projectID === current?.id && vcs === current?.vcs && (!gitRoot || gitRoot === current?.worktree)
    }
    const target = prompt.capture()
    const submission = createPromptSubmissionState({
      target,
      prompt: target.current(),
      context: target.context.items().slice(),
    })
    const currentPrompt = submission.prompt
    const context = submission.context
    const mode = input.mode()
    const raw = mode === "normal"
      ? commandBody(draftText(currentPrompt.filter((part) => part.type !== "model" && part.type !== "variant")))
      : undefined
    const goal = raw?.name === "goal" ? raw : undefined
    const clean = materializePrompt(
      currentPrompt,
      goal ? [] : input.skills?.() ??
        sync()
          .data.command.filter((item) => item.source === "skill")
          .map((item) => item.name),
    )
    const text = input.mode() === "shell" ? draftText(currentPrompt) : clean.text
    if (goal && (context.length || currentPrompt.some((part) => !["model", "variant", "text"].includes(part.type)))) {
      showToast({ title: language.t("prompt.toast.pasteUnsupported.title"), description: "/goal" })
      return
    }
    if (goal && isNewSession && /^(?:\s*|pause|resume|cancel|--\s*)$|^edit(?:\s|$)/.test(goal.arguments)) {
      showToast({ title: language.t("common.requestFailed"), description: "/goal" })
      return
    }
    const queueCommand =
      mode === "normal"
        ? parseQueueCommand(text, clean.prompt.some((part) => part.type !== "text") || context.length > 0)
        : undefined

    if (queueCommand && queueCommand.type !== "enqueue") {
      if (queueCommand.type === "error") {
        showToast({ title: language.t("queue.invalid") })
        return
      }
      if (!params.id) {
        showToast({ title: language.t("queue.sessionRequired") })
        return
      }
      if (queueCommand.type === "manage") {
        input.onManageQueue?.()
        if (submission.clear(true)) input.setPopover(null)
        return
      }
      try {
        const sessionID = params.id
        const directory = sourceSDK.directory
        const client = sourceSDK.client.session
        const snapshot = Schema.decodeUnknownSync(SessionQueueV1.Snapshot)(
          (await client.queueList({ sessionID, directory })).data,
        )
        if (queueCommand.type === "list") {
          const queued = snapshot.items
            .filter((item) => item.delivery === "queue" && item.state === "pending")
            .sort((a, b) => a.position - b.position)
          const previews = queued.slice(0, 3).map((item, index) => {
            const payload = item.payload
            const files =
              payload.kind === "prompt" || payload.kind === "command"
                ? (payload.parts?.flatMap((part) => (part.type === "file" ? [part.filename ?? part.mime] : [])) ?? [])
                : []
            const preview = [queuePreview(payload, language.t("queue.compact")), ...files]
              .join(" ")
              .replace(/\s+/g, " ")
              .trim()
            return `${index + 1}. ${preview.length > 80 ? `${preview.slice(0, 77)}...` : preview}`
          })
          showToast({
            title: language.t("queue.title"),
            description: [
              language.plural("queue.list", queued.length),
              ...(queued.length ? previews : [language.t("queue.empty")]),
              ...(queued.length > previews.length ? [language.t("queue.list.more")] : []),
            ].join("\n"),
            multiline: true,
            duration: 10000,
            actions: input.onManageQueue
              ? [
                  {
                    label: language.t("queue.manage"),
                    onClick: () => {
                      if (destinationKey() !== initialKey || params.id !== sessionID || sdk().directory !== directory)
                        return
                      input.onManageQueue?.()
                    },
                  },
                ]
              : [],
          })
        }
        if (queueCommand.type === "flush") await client.queueFlush({ sessionID, directory })
        if (queueCommand.type === "start" || queueCommand.type === "stop")
          await client.queueUpdate({
            sessionID,
            directory,
            revision: snapshot.revision,
            mutation: { action: "pause", paused: queueCommand.type === "stop" },
          })
        if (queueCommand.type === "clear") {
          const queued = snapshot.items
            .filter((item) => item.delivery === "queue" && item.state === "pending")
            .sort((a, b) => a.position - b.position)
          if (queueCommand.indices.some((index) => !queued[index - 1])) throw new Error(language.t("queue.invalid"))
          if (!queueCommand.indices.length)
            await client.queueUpdate({
              sessionID,
              directory,
              revision: snapshot.revision,
              mutation: { action: "clear" },
            })
          let revision = snapshot.revision
          for (const index of queueCommand.indices) {
            const result = await client.queueUpdate({
              sessionID,
              directory,
              revision,
              mutation: { action: "delete", id: queued[index - 1]!.id },
            })
            revision = Schema.decodeUnknownSync(SessionQueueV1.Snapshot)(result.data).revision
          }
        }
        if (submission.clear(true)) input.setPopover(null)
      } catch (error) {
        showToast({ title: language.t("common.requestFailed"), description: errorMessage(error) })
      }
      return
    }

    if (text.trim().length === 0 && !clean.prompt.some((part) => part.type !== "text") && context.length === 0) {
      if (currentPrompt.some((part) => part.type === "model" || part.type === "variant")) return
      if (input.working()) void abort()
      return
    }

    const modelSelection = input.model ?? local.model
    const currentModel = modelSelection.current()
    const currentAgent = local.agent.current()
    const savedDefault = modelSelection.variant.selected() === null
    const variant = savedDefault ? "default" : modelSelection.variant.current()
    if (!currentModel || !currentAgent) {
      showToast({
        title: language.t("prompt.toast.modelAgentRequired.title"),
        description: language.t("prompt.toast.modelAgentRequired.description"),
      })
      return
    }
    const model = { modelID: currentModel.id, providerID: currentModel.provider.id }
    const agent = currentAgent.name
    const enqueue = !goal && (delivery === "queue" || queueCommand?.type === "enqueue")
    const worktree = isNewSession ? input.newSessionWorktree?.() : undefined
    const requestedWorktree = typeof worktree === "object" ? worktree.catch(() => undefined) : worktree || draftDirectory
    const requestedWorkspace = isNewSession ? input.newSessionWorkspace?.() : undefined
    const pendingEdit = mode === "normal" ? pendingModelSelectionEdit(sourceSDK, params.id) : undefined
    const reconciling = !enqueue && pendingEdit && local.session.reconcilingEdit()
    if (reconciling) {
      await reconciling
      if (destinationKey() !== initialKey || sdk() !== sourceSDK || active.abort?.signal.aborted) return
    }
    const edit = pendingEdit?.acknowledged() ? undefined : pendingEdit
    const queueDefault = enqueue && (!!edit || savedDefault)
    const selection = mode === "normal" ? { ...clean.selection, ...(edit && !enqueue && { inheritActive: false }) } : {}
    const available = local.model.list()
    const activeSelection = params.id
      ? activePromptSelection(
          sync().data.message?.[params.id] ?? [],
          sync().data.session_working(params.id),
          params.id,
          sync().data.session_message?.[params.id] ?? [],
          sync().data.part,
        )
      : undefined
    const queueSignature = JSON.stringify([
      format,
      currentPrompt,
      context,
      agent,
      mode,
      queueCommand?.type === "enqueue" ? queueCommand.front : undefined,
    ])
    const queuedCommand = commandBody(queueCommand?.type === "enqueue" ? queueCommand.body : text)
    const commands = sync().data.command.slice()
    const executionBase = contemplatedPromptSelection({
      text,
      selection,
      base: { ...model, variant },
      active: goal ? undefined : activeSelection,
      queue: enqueue,
      commands: mode === "normal" && !goal ? commands : [],
      agents: sync().data.agent,
    })
    const steering = !enqueue && input.working()
    const sessionInfo = input.info()
    const shouldAutoAccept = isNewSession && input.autoAccept()
    const permissionState = permission.currentServerState()
    if (!enqueue || isNewSession) setPreparing(true)

    const prepared = isNewSession ? pendingNewSessions.get(initialKey) : undefined
    const retryDestinationError = () =>
      showToast({
        title: language.t("common.requestFailed"),
        description: language.t("prompt.toast.retryDestinationUnavailable"),
      })
    const worktreeSelection =
      typeof requestedWorktree === "string" ? requestedWorktree : await validate(active, () => requestedWorktree)
    if (worktreeSelection === null || !destinationUnchanged()) return
    if (!worktreeSelection || (isNewSession && !projectUnchanged())) {
      if (prepared) retryDestinationError()
      else showToast({ title: language.t("common.requestFailed") })
      return
    }

    const creating = worktreeSelection === "create"
    const creationSource = creating ? gitRoot : undefined
    const workspace = creating ? requestedWorkspace : undefined
    const worktreeName = workspace?.name
    const targetDirectory = creationSource ?? (worktreeSelection === "main" ? gitRoot ?? draftDirectory : worktreeSelection)
    const destinationParts = [sourceSDK.url, draftDirectory, worktreeName ?? "", workspace?.revision ?? ""]
    const workspaceKey = ScopedKey.from(
      sourceSDK.scope,
      ...destinationParts,
      targetDirectory,
      creating ? "create" : "existing",
    )
    const intent = initialDraftID ? initialWorktree ?? "" : worktreeSelection
    const intentKey = ScopedKey.from(sourceSDK.scope, ...destinationParts, intent)
    const reuse = prepared?.workspaceKey === workspaceKey ? prepared : undefined
    if (prepared && !reuse && prepared.intentKey === intentKey) return retryDestinationError()
    if (creating && !creationSource) {
      showToast({
        title: language.t("prompt.toast.worktreeCreateFailed.title"),
        description: language.t("common.requestFailed"),
      })
      return
    }

    // The creation response can bind a session even if project metadata had not loaded.
    const previousID = reuse?.session?.projectID ?? reuse?.projectID
    const gitRetry = reuse && (gitRoot || reuse.gitRoot || (!reuse.projectID && previousID !== "global"))
    if (
      gitRetry &&
      (!gitRoot ||
        !projectID ||
        !reuse.gitPrimary ||
        previousID !== projectID ||
        (reuse.gitRoot && (reuse.gitRoot !== gitRoot || reuse.projectID !== projectID)))
    )
      return retryDestinationError()

    // V1 may have registered a linked checkout as the project root.
    let gitPrimary = reuse?.gitPrimary ?? knownPrimary
    const verifyRetry = async () => {
      if (!reuse || !gitRoot) return true
      const verified = await validate(active, (signal) =>
        verifyCheckout(
          sourceSDK,
          draftDirectory,
          gitRoot,
          reuse.directory,
          reuse.checkoutMatch,
          signal,
          gitPrimary,
        ),
      )
      if (verified === null || !destinationUnchanged()) return false
      if (verified && projectUnchanged()) return true
      retryDestinationError()
      return false
    }
    const checkout =
      worktreeSelection === "main" || creating
        ? gitRoot === draftDirectory ? undefined : gitRoot
        : worktreeSelection !== draftDirectory || (gitRoot && worktreeSelection === initialWorktree)
          ? worktreeSelection
          : undefined
    const checkoutMatch = reuse?.checkoutMatch ?? (creating ? "linked" : checkout || worktreeSelection === "main" ? "exact" : "inside")
    if (reuse) {
      if (gitRetry && (!creating || reuse.ready) && !(await verifyRetry())) return
    } else if (checkout || (gitRoot && !gitPrimary)) {
      const verified =
        gitRoot &&
        (await validate(active, (signal) =>
          verifyCheckout(sourceSDK, draftDirectory, gitRoot, checkout ?? draftDirectory, checkout ? "exact" : "inside", signal),
        ))
      if (verified === null || !destinationUnchanged()) return
      if ((!verified && checkout) || !projectUnchanged()) {
        showToast({ title: language.t("common.requestFailed") })
        return
      }
      gitPrimary = verified
    }

    const canAdmit = () => {
      if (gitRetry && !destinationUnchanged()) return false
      if (!gitRetry || projectUnchanged()) return true
      retryDestinationError()
      return false
    }
    const pendingIdentity = { workspaceKey, intentKey, gitRoot, gitPrimary, checkoutMatch, projectID }
    const queueKey = (directory: string, sessionID: string, workspace = workspaceKey) =>
      JSON.stringify([workspace, directory, sessionID, initialKey])
    const retryID = isNewSession ? reuse?.session?.id : params.id
    const retry =
      enqueue && retryID ? queueRetries.get(queueKey(reuse?.directory ?? draftDirectory, retryID)) : undefined
    const resolved =
      retry?.signature === queueSignature
        ? { model: retry.payload.model ?? model, variant: retry.payload.variant }
        : resolvePromptSelection(
            executionBase,
            selection,
            available.map((item) => ({
              providerID: item.provider.id,
              modelID: item.id,
              variants: Object.keys(item.variants ?? {}),
            })),
          )
    if ("error" in resolved) {
      showToast({ title: language.t("common.requestFailed"), description: language.t(resolved.error!) })
      return
    }

    input.addToHistory(currentPrompt, mode)
    input.resetHistoryNavigation()

    const removeCreatedWorktree = async (directory: string) => {
      if (!creationSource) return
      return sourceSDK.client.worktree
        .remove({
          directory: creationSource,
          worktreeRemoveInput: { directory },
        })
        .then((result) => result.data === true)
        .catch((err) =>
          showToast({
            title: language.t("workspace.delete.failed.title"),
            description: errorMessage(err),
          }),
        )
    }
    const controller =
      isNewSession && (initialDraftID || worktreeSelection === "create") ? new AbortController() : undefined
    if (controller) active.abort = controller
    let createdDirectory: string | undefined
    const cleanupCreatedWorktree = async (directory = createdDirectory) => {
      if (!directory || !creationSource || !gitPrimary || !projectUnchanged()) return
      // The removal endpoint also deletes unregistered paths; only clean up a confirmed linked checkout.
      if (
        !(await verifyCheckout(sourceSDK, creationSource, creationSource, directory, "linked", undefined, gitPrimary)) ||
        !projectUnchanged()
      )
        return
      const prepared = pendingNewSessions.get(initialKey)
      if (prepared?.session) return
      if ((await removeCreatedWorktree(directory)) && prepared?.directory === directory) {
        pendingNewSessions.delete(initialKey)
      }
    }
    if (prepared && !reuse) {
      // Discard the retry, not its worktree: a failed admission response does not prove nothing was sent.
      pendingNewSessions.delete(initialKey)
      if (prepared.session)
        queueRetries.delete(queueKey(prepared.directory, prepared.session.id, prepared.workspaceKey))
    }

    let sessionDirectory = reuse?.directory ?? targetDirectory
    let worktreeReady = reuse?.ready === true

    if (isNewSession) {
      if (worktreeSelection === "create" && creationSource && !reuse) {
        const signal = controller?.signal
        const createdWorktree = await sourceSDK.client.vcs
          .get({ directory: creationSource, checkoutRoot: "true" }, { signal })
          .then(async ({ data }) => {
            // Older servers ignore the strict option. Do not send a create request to them.
            if (signal?.aborted || data?.checkoutRoot !== true) return undefined
            const result = await sourceSDK.client.worktree.create(
              {
                directory: creationSource,
                worktreeCreateInput: {
                  waitUntilReady: true,
                  checkoutRoot: true,
                  ...(worktreeName && { name: worktreeName }),
                },
              },
              { signal },
            )
            return result.data
          })
          .catch((err) => {
            if (controller?.signal.aborted) return undefined
            showToast({
              title: language.t("prompt.toast.worktreeCreateFailed.title"),
              description: errorMessage(err),
            })
            return null
          })

        if (createdWorktree?.directory) {
          createdDirectory = sessionDirectory = createdWorktree.directory
          worktreeReady = createdWorktree.ready === true
          pendingNewSessions.set(initialKey, {
            ...pendingIdentity,
            directory: sessionDirectory,
            ready: worktreeReady,
          })
        }
        if (controller?.signal.aborted) {
          await cleanupCreatedWorktree()
          return
        }
        if (createdWorktree === null) return
        if (!createdWorktree?.directory) {
          showToast({
            title: language.t("prompt.toast.worktreeCreateFailed.title"),
            description: language.t("common.requestFailed"),
          })
          return
        }
      }

      if (worktreeSelection === "create" && !worktreeReady) {
        try {
          if (!(await waitForCreatedWorktree(sourceSDK.scope, sessionDirectory, controller!.signal))) {
            await cleanupCreatedWorktree(sessionDirectory)
            return
          }
          if (controller?.signal.aborted) return
          worktreeReady = true
          if (reuse && (!destinationUnchanged() || !(await verifyRetry()))) return
          pendingNewSessions.set(initialKey, {
            ...pendingIdentity,
            directory: sessionDirectory,
            ready: true,
            session: reuse?.session,
          })
        } catch (err) {
          if (WorktreeState.get(sourceSDK.scope, sessionDirectory)?.status === "failed") {
            await cleanupCreatedWorktree(sessionDirectory)
          }
          showToast({
            title: language.t("prompt.toast.worktreeCreateFailed.title"),
            description: errorMessage(err),
          })
          return
        }
      }

      if (sessionDirectory !== draftDirectory) {
        sourceSync.child(sessionDirectory)
      }
    }

    const sessionApi = sourceSDK.apiForDirectory(sessionDirectory).session
    let session = sessionInfo ?? reuse?.session
    let createdNewSession = false
    if (!session && isNewSession) {
      if (controller?.signal.aborted || !canAdmit()) return
      const created = await sessionApi
        .create({
          agent,
          model: { id: model.modelID, providerID: model.providerID, variant },
          location: { directory: sessionDirectory },
        })
        .then(normalizeSessionInfo)
        .catch((err) => {
          if (controller?.signal.aborted) return
          showToast({
            title: language.t("prompt.toast.sessionCreateFailed.title"),
            description: errorMessage(err),
          })
          return undefined
        })
      if (created) {
        const preparedSession = {
          ...pendingIdentity,
          directory: sessionDirectory,
          ready: worktreeReady,
          session: created,
        }
        pendingNewSessions.set(initialKey, preparedSession)
        if (!project && created.projectID && created.projectID !== "global") {
          // A Git session can be acknowledged before the frontend knows its project.
          const verified = await validate(active, (signal) =>
            verifyCheckout(sourceSDK, draftDirectory, undefined, sessionDirectory, checkoutMatch, signal),
          )
          if (verified === null || !destinationUnchanged()) return
          preparedSession.gitPrimary = verified
        }
        if (gitRetry && created.projectID !== projectID) return retryDestinationError()
        seed(sourceSync, sessionDirectory, created)
        session = created
        createdNewSession = true
      }
    }
    const directory = session?.directory || sessionDirectory
    const destinationTab =
      session && initialDraft && controller && !controller.signal.aborted
        ? { type: "session" as const, server: initialDraft.server, sessionId: session.id }
        : undefined
    const nextPrompt = destinationTab
      ? createTabPromptState(tabs, destinationTab, sourceSDK.scope, {
          dir: base64Encode(directory),
          id: destinationTab.sessionId,
        })
      : undefined
    if (destinationTab && nextPrompt && controller) {
      // Keep using the canonical composer if the destination tab is closed and reopened during admission.
      const release = tabs.holdState(destinationTab, "prompt")
      active.releasePrompt = release
      const signal = controller.signal
      const { promise: aborted, resolve: cancel } = Promise.withResolvers<void>()
      const onAbort = () => cancel()
      signal.addEventListener("abort", onAbort, { once: true })
      // Hydrate before admission: a storage error must not turn a successfully sent
      // message into a retryable draft or overwrite an unread destination composer.
      try {
        if (!nextPrompt.ready()) await Promise.race([nextPrompt.ready.promise, aborted])
      } catch (error) {
        release(true)
        active.releasePrompt = undefined
        if (!signal.aborted) {
          showToast({ title: language.t("common.requestFailed"), description: errorMessage(error) })
          return
        }
      } finally {
        signal.removeEventListener("abort", onAbort)
      }
    }
    if (controller?.signal.aborted) {
      if (createdNewSession && session) {
        await sessionApi.remove({ sessionID: session.id, directory: sessionDirectory }).catch(() => {})
        if (worktreeSelection === "create") {
          pendingNewSessions.set(initialKey, {
            ...pendingIdentity,
            directory: sessionDirectory,
            ready: worktreeReady,
          })
        } else pendingNewSessions.delete(initialKey)
      }
      return
    }
    if (!session) {
      showToast({
        title: language.t("prompt.toast.promptSendFailed.title"),
        description: language.t("prompt.toast.promptSendFailed.description"),
      })
      return
    }

    const forceDefaultVariant = !!sourceDirectorySync.session.get(session.id)?.parentID && variant === undefined
    const commentItems = context.filter((item) => item.type === "file" && !!item.comment?.trim())
    const interruptStoppedSubmission = async () => {
      if (!active.abort?.signal.aborted) return
      await sessionApi.interrupt({ sessionID: session.id }).catch(() => {})
    }
    if (!active.abort && clean.prompt.some((part) => part.type === "image")) active.attachments = new AbortController()
    const signal = (active.abort ?? active.attachments)?.signal
    const draft: FollowupDraft = {
      format,
      sessionID: session.id,
      sessionDirectory,
      prompt: clean.prompt,
      context,
      agent,
      model,
      variant: forceDefaultVariant ? "default" : variant,
      selection:
        edit && !enqueue
          ? { inheritActive: false, model: resolved.model, variant: resolved.variant ?? "default" }
          : selection,
    }

    const clearInput = (preserveChanges = false) => {
      if (!submission.clear(preserveChanges)) return false
      input.setMode("normal")
      input.setPopover(null)
      return true
    }

    const promoteSession = async () => {
      if (!isNewSession) return
      const finish = () => {
        if (pendingNewSessions.get(initialKey)?.session?.id === session.id) {
          pendingNewSessions.delete(initialKey)
        }
      }
      const selection = { agent, model, variant: variant ?? null }
      const handoffPrompt = (next: typeof target, active: boolean, keepDestination = false) => {
        const unchanged = submission.unchanged()
        submission.retarget(next, keepDestination)
        if (!keepDestination && (!enqueue || unchanged)) {
          for (const item of commentItems) {
            const current = next.context.items().find((candidate) => candidate.key === item.key)
            if (current && JSON.stringify(current) === JSON.stringify(item)) next.context.remove(item.key)
          }
        }
        if (active) clearInput(true)
        else submission.clear(true)
        if (enqueue && unchanged) {
          if (!keepDestination) clearContext(next)
          clearContext(target)
        }
      }

      if (initialDraftID) {
        finish()
        // Settings belong to the admitted session even if no draft remains to replace.
        if (shouldAutoAccept) permissionState.enableAutoAccept(session.id, directory)
        local.session.promote(directory, session.id, selection, true)
        if (initialDraft && nextPrompt && draftUnchanged()) {
          await tabs.promoteDraft(initialDraft, session.id, (active) => {
            const next = nextPrompt.capture()
            handoffPrompt(next, active, next.dirty() || next.context.items().length > 0)
            if (active) layout.handoff.setTabs(base64Encode(directory), session.id)
          })
        }
        return
      }

      if (destinationKey() !== initialKey) {
        local.session.promote(sessionDirectory, session.id, selection)
        if (clearInput(true) && enqueue) clearContext(submission.target())
        return finish()
      }

      handoffPrompt(prompt.capture({ dir: base64Encode(sessionDirectory), id: session.id }), true)
      await startTransition(() => {
        if (shouldAutoAccept) permissionState.enableAutoAccept(session.id, sessionDirectory)
        local.session.promote(sessionDirectory, session.id, selection)
        if (destinationKey() !== initialKey) return
        layout.handoff.setTabs(base64Encode(sessionDirectory), session.id)
        navigate(`/${base64Encode(sessionDirectory)}/session/${session.id}`)
      })
      input.onNewSessionWorktreeReset?.()
      finish()
    }

    if (goal) {
      if (active.abort?.signal.aborted || !canAdmit()) return
      const key = queueKey(sessionDirectory, session.id)
      const request = {
        sessionID: session.id,
        directory: sessionDirectory,
        command: "goal",
        arguments: goal.arguments,
        agent,
        model: `${resolved.model.providerID}/${resolved.model.modelID}`,
        variant: resolved.variant ?? (savedDefault || forceDefaultVariant ? "default" : undefined),
      }
      const signature = JSON.stringify(request)
      const previous = runtime.goalRetries.get(key)
      const id = previous?.signature === signature ? previous.id : Identifier.ascending("message")
      runtime.goalRetries.set(key, { id, signature })
      const current = beginGoalCommand(sourceSDK.scope, session.id)
      try {
        const result = await sourceSDK.client.session.command({ ...request, messageID: id }, { throwOnError: true })
        if (!current() || active.abort?.signal.aborted) return
        runtime.goalRetries.delete(key)
        updateGoal(sourceSDK.scope, session.id, result.data?.parts, sessionDirectory)
        if (isNewSession) await promoteSession()
        else clearInput(true)
      } catch (error) {
        if (!current() || active.abort?.signal.aborted) return
        showToast({ title: language.t("common.requestFailed"), description: errorMessage(error) })
      }
      return
    }

    if (enqueue) {
      try {
        const key = queueKey(sessionDirectory, session.id)
        const front = queueCommand?.type === "enqueue" ? queueCommand.front : undefined
        const signature = queueSignature
        const previous = queueRetries.get(key)
        if (!isNewSession && active.attachments && previous?.signature !== signature) {
          active.encodingQueue = true
          setPreparing(true)
        }
        const admission =
          previous?.signature === signature
            ? previous
            : {
                id: Identifier.ascending("message"),
                signature,
                payload: await queuePayload(
                  {
                    ...draft,
                    model: resolved.model!,
                    variant: resolved.variant ?? (queueDefault || forceDefaultVariant ? "default" : undefined),
                  },
                  {
                    mode,
                    command: queueCommand?.type === "enqueue" ? queueCommand : undefined,
                    custom:
                      !!queuedCommand &&
                      commands.some((item) => item.name === queuedCommand.name && item.source !== "skill"),
                    commands: commands.map((item) => ({ name: item.name, source: item.source })),
                  },
                  signal,
                ),
              }
        if (signal?.aborted || !canAdmit()) return
        if (active.encodingQueue) {
          active.encodingQueue = false
          setPreparing(false)
        }
        queueRetries.set(key, admission)
        const result = await sourceSDK.client.session.queueSubmit({
          sessionID: session.id,
          directory: sessionDirectory,
          id: admission.id,
          payload: admission.payload,
          front,
        })
        Schema.decodeUnknownSync(SessionQueueV1.Snapshot)(result.data)
        showToast({ title: language.t("queue.queued"), variant: "success", duration: 3000 })
        if (isNewSession) {
          await promoteSession()
          queueRetries.delete(key)
          return
        }
        // Do not erase edits or a different session's draft while admission was in flight.
        if (clearInput(true)) clearContext(submission.target())
        queueRetries.delete(key)
      } catch (error) {
        if (signal?.aborted && error === signal.reason) return
        showToast({ title: language.t("common.requestFailed"), description: errorMessage(error) })
      }
      return
    }

    input.onSubmit?.()

    if (mode === "shell") {
      const eventID = Event.ID.create()
      if (isNewSession) active.session = { sessionID: session.id, api: sessionApi }
      try {
        if (active.abort?.signal.aborted || !canAdmit()) return
        await sessionApi.shell({
          sessionID: session.id,
          id: eventID,
          command: text,
          agent,
          model,
        })
        await interruptStoppedSubmission()
        if (isNewSession) await promoteSession()
        if (!isNewSession) clearInput(true)
      } catch (err) {
        showToast({
          title: language.t("prompt.toast.shellSendFailed.title"),
          description: errorMessage(err),
        })
      }
      return
    }

    if (commandBody(text)) {
      const command = commandBody(text)
      const commandName = command?.name
      const customCommand = commands.find((c) => c.name === commandName && c.source !== "skill")
      if (customCommand) {
        const messageID = Identifier.ascending("message")
        if (isNewSession) active.session = { sessionID: session.id, api: sessionApi }
        try {
          const files = await commandFiles(draft, signal)
          if (signal?.aborted || !canAdmit()) return
          if (!steering) sourceSync.session.set("session_status", session.id, { type: "busy" })
          edit?.submitted(messageID)
          await sessionApi.command({
            sessionID: session.id,
            id: messageID,
            command: customCommand.name,
            arguments: command!.arguments,
            // Only a structured @model overrides the command's own (possibly child) model.
            selection: { inheritActive: true, ...selection, ...(edit && { variant: resolved.variant ?? "default" }) },
            agent,
            model: {
              id: model.modelID,
              providerID: model.providerID,
              variant: forceDefaultVariant ? "default" : variant,
            },
            files,
          })
          edit?.()
          await interruptStoppedSubmission()
          if (isNewSession) await promoteSession()
          if (!isNewSession) clearInput(true)
        } catch (err) {
          if (signal?.aborted && err === signal.reason) return
          if (!steering) sourceSync.session.set("session_status", session.id, { type: "idle" })
          showToast({
            title: language.t("prompt.toast.commandSendFailed.title"),
            description:
              err instanceof ImageResizeError
                ? errorMessage(err)
                : formatServerError(err, language.t, language.t("common.requestFailed")),
          })
        }
        return
      }
    }

    const messageID = Identifier.ascending("message")

    const removeOptimisticMessage = () => {
      sourceDirectorySync.session.optimistic.remove({
        directory: sessionDirectory,
        sessionID: session.id,
        messageID,
      })
    }

    const waitForWorktree = async () => {
      const worktree = WorktreeState.get(sourceSDK.scope, sessionDirectory)
      if (!worktree || worktree.status !== "pending") return true

      if (!steering && sessionDirectory === draftDirectory) {
        sourceDirectorySync.set("session_status", session.id, { type: "busy" })
      }

      const controller = new AbortController()
      const cleanup = () => {
        if (!steering && sessionDirectory === draftDirectory) {
          sourceDirectorySync.set("session_status", session.id, { type: "idle" })
        }
        removeOptimisticMessage()
      }

      pending.set(pendingKey(sourceSDK.scope, session.id), { abort: controller, cleanup })

      const abortWait = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        if (controller.signal.aborted) {
          resolve({ status: "failed", message: "aborted" })
          return
        }
        controller.signal.addEventListener(
          "abort",
          () => {
            resolve({ status: "failed", message: "aborted" })
          },
          { once: true },
        )
      })

      const timeoutMs = 5 * 60 * 1000
      const timer = { id: undefined as number | undefined }
      const timeout = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        timer.id = window.setTimeout(() => {
          resolve({
            status: "failed",
            message: language.t("workspace.error.stillPreparing"),
          })
        }, timeoutMs)
      })

      const result = await Promise.race([
        WorktreeState.wait(sourceSDK.scope, sessionDirectory),
        abortWait,
        timeout,
      ]).finally(() => {
        if (timer.id === undefined) return
        clearTimeout(timer.id)
      })
      pending.delete(pendingKey(sourceSDK.scope, session.id))
      if (controller.signal.aborted) return false
      if (result.status === "failed") throw new Error(result.message)
      return true
    }

    if (isNewSession) active.session = { sessionID: session.id, api: sessionApi }
    try {
      const sent = await sendFollowupDraft({
        api: sessionApi,
        sync: sourceDirectorySync,
        serverSync: sourceSync,
        draft,
        execution: { ...resolved.model!, variant: resolved.variant },
        forceDefaultVariant,
        messageID,
        optimisticBusy: !steering && (sessionDirectory === draftDirectory || isNewSession),
        optimisticAfterSend: isNewSession,
        signal,
        before: isNewSession ? undefined : waitForWorktree,
        canAdmit,
        edit,
        readAdmitted: async (id) => {
          if ((await sourceSDK.protocol) !== "v1") return
          const client =
            sessionDirectory === sourceSDK.directory
              ? sourceSDK.client
              : sourceSDK.createClient({ directory: sessionDirectory, throwOnError: true })
          return (await client.session.message({ sessionID: session.id, messageID: id })).data
        },
      })
      if (!sent) return
      edit?.()
      await interruptStoppedSubmission()
      if (isNewSession) await promoteSession()
      if (!isNewSession && clearInput(true)) {
        for (const item of commentItems) submission.target().context.remove(item.key)
      }
    } catch (err) {
      pending.delete(pendingKey(sourceSDK.scope, session.id))
      if (!steering && sessionDirectory === draftDirectory) {
        sourceDirectorySync.set("session_status", session.id, { type: "idle" })
      }
      showToast({
        title: language.t("prompt.toast.promptSendFailed.title"),
        description: errorMessage(err),
      })
      removeOptimisticMessage()
    }
  }

  return {
    preparing: runtime.preparing,
    abort,
    handleSubmit,
  }
}
