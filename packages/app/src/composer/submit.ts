import { SessionMessage } from "@opencode/schema/session-message"
import { QueueCommand } from "@opencode/schema/queue-command"
import type { SessionQueue } from "@opencode/schema/session-queue"
import type { SessionMessageUser } from "@opencode/client/promise"
import { createEffect, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import type { PromptComment } from "./comment-note"
import { parseSlashCommand } from "./client-slash-command"
import type { PromptHistoryComment } from "./history/entry"
import { isCommentItem, type ContextItem, type ImageAttachmentPart, type Prompt } from "./state"
import {
  appendPrompt,
  clonePrompt,
  collectAttachmentMentions,
  isAttachment,
  pathAttachmentReferences,
  promptLength,
  serializePrompt,
  withoutControls,
} from "./prompt-parts"
import type {
  ComposerAdapter,
  ComposerDelivery,
  ComposerSelection,
  ComposerSession,
  ComposerSubmissionHandle,
  NewSessionComposerAdapter,
} from "./adapter"
import { buildPromptRequest, commentMentions, noteComment, quoteComment } from "./request"
import { getDirectory, getFilename } from "@opencode/util/path"
import { setCursorPosition } from "./editor/dom"
import { blobDataUrl, resolveBlobUrl } from "@/runtime/persistence/drafts"
import type { ModelSelection } from "@/providers/models/selection"
import { normalizeVariant } from "@/providers/models/variant"
import {
  composerSubmitTarget,
  createComposerSubmitState,
  transitionComposerSubmit,
  type CapturedDraft,
  type ComposerSubmission,
  type ComposerSubmitEffect,
  type ComposerSubmitEvent,
  type PromptSend,
  type SubmissionKind,
  type SubmitSnapshot,
} from "./machine"
import { retryFingerprint } from "./retry"
import { composerSecrets, secretScopeKey } from "@/secrets/composer-secret-state"
import { buildQueuePayload } from "./queue-payload"
import {
  SERVER_PROMPT_STATUS,
  transitionPromptStatus,
  type PromptStatusEvent,
  type PromptStatusState,
} from "./prompt-status-machine"

// The model each session was last switched to from this client, by session ID.
const switched = new Map<string, string>()

/** Clears the cached local switch for a session once the server reports its durable model. */
export function clearSwitchedModel(sessionID: string) {
  switched.delete(sessionID)
}

// The optimistic busy status of each session, by session ID. Module-wide, because a new session's first prompt and
// the follow-ups sent from its own composer go through different submit machines. A session left out is `server`.
const statuses = new Map<string, PromptStatusState>()

// Each session's last send, until it has joined the data layer's send chain. A send first builds its request
// (attachments read, mentions checked), which takes one longer than another, and must still join after the sends made
// before it. Module-wide for the same reason as `statuses`.
const joining = new Map<string, Promise<void>>()

/** A send's place in its session's order: `before` is the send made before it, until that one has joined the chain. */
type Turn = { before: Promise<void> | undefined; joined: () => void }

/**
 * Runs one send in its session's order. Call it before the first await. `send` builds its request in whatever time
 * that takes, waits for `before`, puts the request in the data layer's send chain and calls `joined` at once. A send
 * that ends without joining does not hold the next one back.
 */
function inTurn<T>(sessionID: string, send: (turn: Turn) => Promise<T>) {
  const mine = Promise.withResolvers<void>()
  const turn = { before: joining.get(sessionID), joined: () => mine.resolve() }

  joining.set(sessionID, mine.promise)
  void mine.promise.then(() => {
    if (joining.get(sessionID) === mine.promise) joining.delete(sessionID)
  })
  const sending = send(turn)

  void sending.then(turn.joined, turn.joined)

  return sending
}

/** What a cancelled send fails with: Stop pressed while its request still waited on the gate. */
const CANCELLED = new Error("The send was cancelled before its request left.")

/**
 * A send's gate. `open` settles once its request may leave, and rejects with `CANCELLED` when `cancel` is called
 * first.
 */
type Gate = { open: Promise<void>; cancel: () => void }

// The gates each session's sends still wait on, by session ID, until each settles. Module-wide for the same reason as
// `statuses`: a new session's composer unmounts while its first prompt waits, and a tab switch remounts a session's
// composer, so the composer the person presses Stop in is not always the one that made the send.
const waiting = new Map<string, Set<Gate>>()

const origins = new Map<string | CapturedDraft["initial"], AbortController>()

type ComposerSubmitInput = {
  queue?: {
    manage: (intent: Exclude<QueueCommand.Result, { type: "enqueue" }>, session?: ComposerSession) => Promise<boolean>
    admit: (
      session: ComposerSession,
      payload: SessionQueue.Payload,
      front: boolean,
      selection?: ComposerSelection["inline"],
    ) => Promise<void>
    success: (session: ComposerSession) => void
  }
  adapter: ComposerAdapter
  mode: Accessor<"normal" | "shell">
  commands: Accessor<readonly { name: string }[] | undefined>
  editor: () => HTMLDivElement | undefined
  queueScroll: () => void
  addToHistory: (prompt: Prompt, mode: "normal" | "shell") => void
  removeFromHistory: (prompt: Prompt, mode: "normal" | "shell", comments: PromptHistoryComment[]) => void
  resetHistory: () => void
  closePopover: () => void
  delivery?: (alternate: boolean) => ComposerDelivery
  queueFirst?: (inboxID: string) => void
  clientCommand?: (text: string) => (() => void | Promise<void>) | undefined
  /**
   * What a prompt or a server command waits for before its request goes out: whatever the plugins prepare for the
   * session's next step. It never rejects and is bounded by the plugin host.
   */
  ready?: (sessionID: string) => Promise<void>
  notify: {
    missingSelection: () => void
    unqueueable: () => void
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a rejected send is opaque; the notifier formats it
    failed: (kind: "shell" | "command" | "prompt", error: unknown) => void
  }
  comments: {
    capture: () => PromptHistoryComment[]
    clear: () => void
    remove: (path: string, id: string) => void
    restore: (comments: PromptHistoryComment[]) => void
  }
  secretScope?: () => string
}

// The submit lifecycle is `transitionComposerSubmit`; this runs its effects and turns their results into events.
export function createComposerSubmit(input: ComposerSubmitInput) {
  const [state, setState] = createSignal(createComposerSubmitState())
  const origin = input.adapter.kind === "new-session" ? (input.adapter.origin ?? input.adapter.state) : undefined

  const dispatch = (event: ComposerSubmitEvent) => {
    const result = transitionComposerSubmit(state(), event)
    setState(result.state)
    result.effects.forEach(run)
  }

  // The gate of each send that still waits on it, by attempt.
  const gates = new Map<number, Gate>()
  const preparations = new Map<number, AbortController>()

  const prepare = async <T>(attempt: number, run: (signal: AbortSignal) => Promise<T>) => {
    if (origin && origins.has(origin)) return

    const controller = new AbortController()

    if (origin) origins.set(origin, controller)
    preparations.set(attempt, controller)

    try {
      return await run(controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      if (origin) origins.delete(origin)
      preparations.delete(attempt)
    }
  }

  // Starts what the send of `attempt` waits for, and tells the machine when it is ready. A send cancelled meanwhile
  // fails as `CANCELLED` and its late result is one the machine ignores.
  const openGate = (attempt: number, session: ComposerSession): Gate => {
    const ready = input.ready?.(session.id)
    const cancelled = Promise.withResolvers<never>()

    // Nothing may be waiting on it when it is cancelled.
    void cancelled.promise.catch(() => undefined)

    const gate = {
      open: ready ? Promise.race([ready, cancelled.promise]) : Promise.resolve(),
      cancel: () => cancelled.reject(CANCELLED),
    }

    const settled = () => {
      if (gates.get(attempt) === gate) gates.delete(attempt)
      dispatch({ type: "gate.settled", attempt })
    }

    gates.set(attempt, gate)

    if (ready) {
      const pending = waiting.get(session.id) ?? new Set<Gate>()

      waiting.set(session.id, pending.add(gate))
      void gate.open
        .catch(() => undefined)
        .then(() => {
          pending.delete(gate)

          if (pending.size === 0 && waiting.get(session.id) === pending) waiting.delete(session.id)
        })
      void ready.then(settled)
    } else settled()

    return gate
  }

  const run = (effect: ComposerSubmitEffect) => {
    if (effect.type === "done") return effect.done(effect.sent)

    if (effect.type === "preparation.cancel") return preparations.get(effect.attempt)?.abort()

    if (effect.type === "send.cancel") {
      const gate = gates.get(effect.attempt)

      gates.delete(effect.attempt)

      return gate?.cancel()
    }

    if (effect.type === "notify.missing-selection") return input.notify.missingSelection()

    if (effect.type === "notify.unqueueable") return input.notify.unqueueable()

    if (effect.type === "interrupt") {
      if (input.adapter.kind !== "active-session") return
      // A send to this session that another composer made still waits on its gate. Nothing of it has reached the
      // server, so Stop cancels it, as this composer's own machine does for its own send, and interrupts nothing.
      const pending = waiting.get(input.adapter.session().id)

      if (pending?.size) return pending.forEach((gate) => gate.cancel())
      void input.adapter.interrupt()

      return
    }

    if (effect.type === "submit.retry")
      return dispatch({
        type: "submit",
        snapshot: snapshot(input, effect.alternate, effect.first, effect.start),
        done: effect.done,
      })

    if (effect.type === "hold.show") {
      input.adapter.beforeSubmit?.()
      effect.session.handoff.hold({
        message: handoffMessage({
          id: effect.snapshot.id,
          prompt: effect.snapshot.draft.prompt,
          context: effect.snapshot.draft.context,
          secrets: effect.snapshot.draft.secrets?.items,
          images: effect.snapshot.draft.prompt.filter((part): part is ImageAttachmentPart => part.type === "image"),
        }),
      })
      input.addToHistory(effect.snapshot.draft.prompt, effect.snapshot.mode)
      input.resetHistory()

      return dispatch({
        type: "hold.cleared",
        attempt: effect.attempt,
        cleared: clearComposer(input, effect.snapshot.draft, "prompt").cleared,
      })
    }

    if (effect.type === "hold.cancel") {
      effect.session.handoff.clear(effect.snapshot.id)

      if (!effect.cleared) return
      restoreDraft(
        input,
        { draft: effect.snapshot.draft, mode: effect.snapshot.mode, comments: effect.snapshot.comments },
        afterHold(effect.snapshot.draft, effect.cleared),
      )

      return
    }

    if (effect.type === "command.run") {
      // Client commands accept text only. Refuse before switching or clearing the draft.
      if (effect.selection.inline) {
        input.notify.failed("command", undefined)

        return dispatch({ type: "run.settled", attempt: effect.attempt, sent: false })
      }

      input.adapter.beforeSubmit?.()
      void runClientCommand(input, effect).then(
        () => dispatch({ type: "run.settled", attempt: effect.attempt, sent: true }),
        (error) => {
          input.notify.failed("command", error)
          dispatch({ type: "run.settled", attempt: effect.attempt, sent: false })
        },
      )

      return
    }

    if (effect.type === "queue.run") {
      const queue = input.queue

      if (!queue) return dispatch({ type: "run.settled", attempt: effect.attempt, sent: false })

      void prepare(effect.attempt, (signal) =>
        runQueue(input, queue, effect, signal, () => dispatch({ type: "queue.admitting", attempt: effect.attempt })),
      ).then(
        (sent) => dispatch({ type: "run.settled", attempt: effect.attempt, sent: sent ?? false }),
        (error) => {
          input.notify.failed(effect.intent.type === "enqueue" ? "prompt" : "command", error)
          dispatch({ type: "run.settled", attempt: effect.attempt, sent: false })
        },
      )

      return
    }

    if (effect.type === "comment.send") {
      input.adapter.beforeSubmit?.()
      const target = input.adapter.state
      const item = effect.item

      void dispatchPrompt(input, effect.session, effect.value, openGate(effect.attempt, effect.session))
        .settled(() => {
          if (item.commentID) target.context.updateComment(item.commentID, { comment: effect.comment })

          return true
        })
        .then((sent) => {
          if (sent) {
            target.context.remove(effect.key)

            if (item.type === "file" && item.commentID) input.comments.remove(item.path, item.commentID)

            if (target.quoteComment.key() === effect.key) target.quoteComment.set()
            input.adapter.submitted()
          }

          dispatch({ type: "run.settled", attempt: effect.attempt, sent })
        })

      return
    }

    if (effect.type === "session.start") {
      input.adapter.beforeSubmit?.()
      const current = state()

      if (current.type !== "preparing") return

      void prepare(effect.attempt, async (signal) => {
        const started = await startSession(
          input,
          effect.value,
          {
            target: () => composerSubmitTarget(state(), effect.attempt) ?? effect.target,
            retarget: (target, options) =>
              dispatch({
                type: "session.retargeted",
                attempt: effect.attempt,
                target,
                preserveDraft: options?.preserveDraft ?? false,
              }),
          },
          effect.start,
          signal,
          () => preparations.get(effect.attempt)?.abort(),
        )

        if (!started?.complete) return started

        const value = { ...effect.value, images: started.images }
        const session = started.session

        try {
          if (!(await destinationReady(started.cleanupReady, signal))) return

          const gate = current.kind.type === "shell" ? undefined : openGate(effect.attempt, session)
          signal.addEventListener("abort", () => gate?.cancel(), { once: true })

          if (current.kind.type === "prompt") {
            const sent = await dispatchPrompt(input, session, value, gate).settled(() => {
              current.draft.initial.retry.set({ id: value.id, fingerprint: retryFingerprint(value) })

              return true
            })

            if (!sent) return
          }

          if (current.kind.type === "command")
            await sendCommand(
              session,
              value,
              current.kind.command,
              false,
              input.adapter.controls().model.selection.trackSessionCommit,
              gate,
            )

          if (current.kind.type === "shell") await sendShell(session, value)

          if (signal.aborted) await started.interrupt?.().catch(() => undefined)

          await started.complete((target) => {
            clearComposer(input, current.draft, current.kind.type, value.mode, current.comments)
            transferDraft(current.draft.initial, target)
          })

          return "admitted" as const
        } finally {
          await started.rollback?.()
          started.release?.()
        }
      }).then(
        (started) =>
          dispatch(
            started === "admitted"
              ? { type: "session.admitted", attempt: effect.attempt }
              : started
                ? {
                    type: "session.started",
                    attempt: effect.attempt,
                    images: started.images,
                    session: started.session,
                    ready: started.cleanupReady,
                    complete: started.complete,
                  }
                : { type: "submit.aborted", attempt: effect.attempt },
          ),
        (error) => {
          input.notify.failed(current.kind.type, error)
          dispatch({ type: "submit.aborted", attempt: effect.attempt })
        },
      )

      return
    }

    if (effect.type === "draft.retarget") {
      effect.context.forEach((item) => effect.target.context.add(item))
      effect.sources.forEach((item) => {
        if (!effect.target.quoteSource.state.sources[item.key]) effect.target.quoteSource.add(item.key, item.source)
      })

      return
    }

    if (effect.type === "history.record") {
      input.addToHistory(effect.prompt, effect.mode)
      input.resetHistory()

      return
    }

    if (effect.type === "handoff") {
      const gate = effect.gated ? openGate(effect.attempt, effect.session) : undefined
      const prompt = effect.sendFirst ? dispatchPrompt(input, effect.session, effect.value, gate) : undefined

      void effect.ready
        .then(async (ready) => ready !== false && (await effect.complete?.()) !== false)
        .then(
          (owned) => dispatch({ type: "handoff.ready", attempt: effect.attempt, prompt, owned }),
          (error) => {
            dispatch({ type: "submit.aborted", attempt: effect.attempt })
            input.notify.failed(effect.value.mode === "shell" ? "shell" : "prompt", error)
          },
        )

      return
    }

    clearSubmission(input, effect, gates.get(effect.attempt))
  }

  // A held send goes through once the Location's agents and models load. One still in the composer ends if the draft
  // changes first; a shown one already left it.
  createEffect(() => {
    const current = state()

    if (current.type !== "held") return

    if (!current.shown && JSON.stringify(input.adapter.state.current()) !== current.snapshot.serialized)
      return untrack(() => dispatch({ type: "hold.changed", attempt: current.attempt }))

    if (!input.adapter.controls().model.loading)
      untrack(() => {
        const commands = input.commands()
        dispatch({
          type: "hold.loaded",
          attempt: current.attempt,
          selection: currentSelection(input, current.snapshot.draft.prompt, { ...current.snapshot, commands }),
          commands,
        })
      })
  })

  onCleanup(() => dispatch({ type: "unmounted" }))

  return {
    state,
    submit(event: globalThis.Event, options?: { alternate?: boolean; first?: boolean }) {
      event.preventDefault()

      return new Promise<void>((resolve) =>
        dispatch({
          type: "submit",
          snapshot: snapshot(input, options?.alternate ?? false, options?.first),
          done: () => resolve(),
        }),
      )
    },
    /**
     * Sends one attached quote, note or file comment as its own prompt, with `comment` as its comment. It takes the
     * Mod+Enter delivery unless `alternate` is false, which takes Enter's.
     */
    submitComment(key: string, comment: string, options?: { alternate?: boolean }) {
      const adapter = input.adapter

      if (adapter.kind !== "active-session") return Promise.resolve(false)
      const item = adapter.state.context.items().find((entry) => entry.key === key)

      return new Promise<boolean>((resolve) =>
        dispatch({
          type: "comment",
          snapshot: {
            key,
            item: item && cloneContextItem(item),
            comment,
            selection: currentSelection(input),
            delivery: input.delivery?.(options?.alternate ?? true) ?? "steer",
            id: SessionMessage.ID.create(),
            session: adapter.session(),
          },
          done: resolve,
        }),
      )
    },
    stop() {
      if (origin) origins.get(origin)?.abort()
      dispatch({ type: "stop" })

      return Promise.resolve()
    },
  }
}

function cloneContextItem(item: ComposerSubmission["context"][number]): ComposerSubmission["context"][number] {
  if (item.type === "note") return { ...item, live: item.live ? { ...item.live } : undefined }

  if (item.type === "quote") return { ...item, source: item.source ? { ...item.source } : undefined }

  return { ...item, selection: item.selection ? { ...item.selection } : undefined }
}

function snapshot(
  input: ComposerSubmitInput,
  alternate: boolean,
  first = false,
  captured?: NewSessionComposerAdapter["start"],
): SubmitSnapshot {
  const target = input.adapter.state
  const prompt = clonePrompt(target.current())
  const mode = input.mode()
  const body = mode === "normal" ? withoutControls(prompt) : prompt
  const text = submissionText(body)

  const queueFirst = first && mode === "normal" && input.adapter.kind === "active-session" && input.adapter.working()

  const context = target.context.items().map(cloneContextItem)
  const key = input.secretScope?.()
  const delivery = queueFirst ? "queue" : (input.delivery?.(alternate) ?? "steer")
  const attachments = body.some((part) => part.type !== "text") || context.length > 0
  const intent = input.queue && mode === "normal" ? QueueCommand.parse(text, attachments) : undefined
  const clientCommand = !intent && mode === "normal" ? input.clientCommand?.(text) : undefined

  const explicit =
    input.queue && !queueFirst && !intent && !clientCommand && delivery === "queue" && (text.trim() || attachments)
      ? mode === "shell" && text.trim()
        ? { type: "enqueue" as const, kind: "shell" as const, front: false, body: text, command: text }
        : mode === "normal"
          ? QueueCommand.parse(`/queue front ${text}`, attachments)
          : undefined
      : undefined

  const route = {
    text,
    commands: input.commands(),
    clientCommand,
    queue: intent ?? (explicit?.type === "enqueue" ? { ...explicit, front: false } : explicit),
  }
  return {
    draft: {
      initial: target,
      target,
      preserveDraft: false,
      prompt,
      context,
      secrets: key ? { key, items: [...composerSecrets.attached(key)] } : undefined,
      sources: context.flatMap((item) => {
        const source = target.quoteSource.state.sources[item.key]

        return source ? [{ key: item.key, source }] : []
      }),
    },
    serialized: JSON.stringify(target.current()),
    ...route,
    mode,
    alternate,
    delivery,
    first: queueFirst,
    selection: currentSelection(input, mode === "normal" ? prompt : [], route),
    loading: input.adapter.controls().model.loading && !input.adapter.controls().model.selection.child?.(),
    retry: target.retry.current(),
    id: SessionMessage.ID.create(),
    comments: input.comments.capture(),
    session: input.adapter.kind === "active-session" ? input.adapter.session() : undefined,
    start:
      input.adapter.kind === "new-session" ? (captured ?? input.adapter.capture?.() ?? input.adapter.start) : undefined,
  }
}

async function destinationReady(ready: Promise<void | boolean>, signal: AbortSignal) {
  const stopped = Promise.withResolvers<boolean>()
  const cancel = () => stopped.resolve(false)

  if (signal.aborted) cancel()
  else signal.addEventListener("abort", cancel, { once: true })

  try {
    return (await Promise.race([ready, stopped.promise])) !== false && !signal.aborted
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

async function runQueue(
  input: ComposerSubmitInput,
  queue: NonNullable<ComposerSubmitInput["queue"]>,
  effect: Extract<ComposerSubmitEffect, { type: "queue.run" }>,
  signal: AbortSignal,
  admitting: () => void,
) {
  const snapshot = effect.snapshot
  const draft = snapshot.draft

  const unchanged = (target: CapturedDraft["target"]) =>
    JSON.stringify(serializePrompt(target.current())) === JSON.stringify(serializePrompt(draft.prompt)) &&
    JSON.stringify(target.context.items()) === JSON.stringify(draft.context) &&
    target.mode.current() === snapshot.mode

  const clear = (target: CapturedDraft["target"]) => {
    if (!unchanged(draft.initial) || !unchanged(target)) return
    target.reset()
    draft.context.forEach((item) => target.context.remove(item.key))
    target.mode.set("normal")

    if (JSON.stringify(input.comments.capture()) === JSON.stringify(snapshot.comments)) input.comments.clear()
  }

  if (!("selection" in effect)) {
    const managed = await queue.manage(effect.intent, snapshot.session)

    if (managed && unchanged(draft.initial)) draft.initial.reset()

    return managed
  }

  const selection = effect.selection

  if (
    (effect.intent.kind === "shell" || effect.intent.kind === "compact") &&
    (draft.context.length || draft.prompt.some((part) => part.type !== "text"))
  ) {
    input.notify.unqueueable()

    return false
  }

  let target = draft.initial

  const started: Awaited<ReturnType<NewSessionComposerAdapter["start"]>> = snapshot.session
    ? { session: snapshot.session, cleanupReady: Promise.resolve(), complete: undefined }
    : snapshot.start
      ? await snapshot.start(
          selection,
          {
            target: () => target,
            retarget: (next) => {
              target = next
              clear(next)
            },
          },
          handoffMessage({ id: snapshot.id, prompt: draft.prompt, context: draft.context, images: [], selection }),
          { deferPromotion: true, signal },
        )
      : undefined

  if (!started) return false

  try {
    if (signal.aborted) return false

    const payload = await buildQueuePayload({
      intent: effect.intent,
      prompt: withoutControls(draft.prompt),
      context: draft.context,
      // The strict payload distinguishes an explicit Default from inheritance; native model selection omits it.
      selection: { ...selection, variant: selection.variant ?? "default" },
      directory: started.session.directory,
      original: snapshot.text,
    })

    if (!(await destinationReady(started.cleanupReady, signal))) return false

    if (signal.aborted) return false
    admitting()
    await queue.admit(started.session, payload, effect.intent.front, selection.inline)

    if (signal.aborted) await started.interrupt?.().catch(() => undefined)

    if (started.complete)
      await started.complete((destination) => {
        clearComposer(input, draft, "prompt", snapshot.mode, snapshot.comments)
        transferDraft(draft.initial, destination)
      })
    else clear(draft.initial)
    queue.success(started.session)

    return true
  } finally {
    started.release?.()
  }
}

async function runClientCommand(
  input: ComposerSubmitInput,
  effect: Extract<ComposerSubmitEffect, { type: "command.run" }>,
) {
  // Client commands such as /btw answer with the session's model, so apply the composer's selection first,
  // following the same steer rule as server commands.
  if (effect.session && (input.delivery?.(false) ?? "steer") === "steer")
    await applySelection(effect.session, effect.selection, input.adapter.controls().model.selection.trackSessionCommit)
  clearClientCommand(input, effect.prompt)
  await effect.run()
}

async function startSession(
  input: ComposerSubmitInput,
  submission: ComposerSubmission,
  handle: ComposerSubmissionHandle,
  start: NewSessionComposerAdapter["start"] | undefined,
  signal: AbortSignal,
  stop: () => void,
) {
  // Images restored from a draft or history carry ids only; the optimistic message shows their URLs.
  const images = await Promise.all(
    submission.images.map(async (image) => ({
      ...image,
      blob: { ...image.blob, url: (await resolveBlobUrl(image.blob)) ?? image.blob.url },
    })),
  )

  if (input.adapter.kind === "active-session")
    return { images, session: input.adapter.session(), cleanupReady: Promise.resolve(), complete: undefined }

  if (signal.aborted) return

  const started = await start?.(submission.selection, handle, handoffMessage({ ...submission, images }), {
    signal,
    stop,
  })

  return started && (!signal.aborted || started.complete) ? { ...started, images } : undefined
}

function transferDraft(origin: CapturedDraft["initial"], target: CapturedDraft["target"]) {
  const dirty = (draft: typeof origin) => draft.current().some((part) => isAttachment(part) || part.content.length > 0)

  if (dirty(origin)) {
    const merged = dirty(target) ? appendPrompt(target.current(), origin.current()) : clonePrompt(origin.current())
    target.set(merged, promptLength(merged))
    target.mode.set(origin.mode.current())
  }

  for (const item of origin.context.items()) {
    target.context.add(item)
    const source = origin.quoteSource.state.sources[item.key]

    if (source && !target.quoteSource.state.sources[item.key]) target.quoteSource.add(item.key, source)
  }
}

// The composer clears its captured draft once the Session's composer is ready; then the send settles. A shown hold
// cleared it already, and the composer may hold a new draft since.
function clearSubmission(
  input: ComposerSubmitInput,
  effect: Extract<ComposerSubmitEffect, { type: "composer.clear" }>,
  gate: Gate | undefined,
) {
  const held = effect.cleared

  const clear =
    held || effect.owned === false
      ? undefined
      : clearComposer(input, effect.draft, effect.kind.type, effect.value.mode, effect.comments)

  // A held prompt cleared the composer at Enter, so what it goes back to is read only once the send fails. A
  // cancelled send comes back as a cancelled hold does: in front of a draft typed since, not dropped for it.
  const restore = (cancelled: boolean) => {
    const cleared = cancelled ? (clear?.cleared ?? held) : held
    const back = cleared ? afterHold(effect.draft, cleared) : clear

    if (!back) return false

    // A cancelled send loses nothing: a comment added while it waited stays, though no text was typed with it.
    const kept = cancelled && effect.draft.target.context.items().some(isCommentItem)

    return restoreSubmission(input, effect, kept ? { ...back, edited: true } : back)
  }

  if (effect.prompt) return void effect.prompt.settled(restore)

  if (effect.kind.type === "shell")
    return void sendShell(effect.session, effect.value).catch((error) =>
      failSubmission(input, effect.session, "shell", error, restore),
    )

  if (effect.kind.type === "command")
    void sendCommand(
      effect.session,
      effect.value,
      effect.kind.command,
      input.adapter.working(),
      input.adapter.controls().model.selection.trackSessionCommit,
      gate,
    ).catch((error) => failSubmission(input, effect.session, "command", error, restore, effect.value.id))
}

// Returns the cleared composer, which a failed send restores only while it is unchanged, and any follow-up already
// typed into a promoted new-session composer.
function clearComposer(
  input: ComposerSubmitInput,
  draft: CapturedDraft,
  kind: SubmissionKind["type"],
  mode?: ComposerSubmission["mode"],
  comments?: PromptHistoryComment[],
) {
  const target = draft.target
  input.adapter.submitted()

  if (kind === "prompt") {
    // Like the TUI, sent context goes with the prompt rather than riding along on the next one.
    draft.context.forEach((item) => {
      const current = target.context.items().find((entry) => entry.key === item.key)
      const source = draft.sources.find((entry) => entry.key === item.key)?.source

      if (
        JSON.stringify(current) === JSON.stringify(item) &&
        JSON.stringify(target.quoteSource.state.sources[item.key]) === JSON.stringify(source)
      )
        target.context.remove(item.key)
    })

    if (!comments || JSON.stringify(input.comments.capture()) === JSON.stringify(comments)) input.comments.clear()
    const secrets = draft.secrets
    secrets?.items.forEach((item) => {
      if (composerSecrets.attached(secrets.key).includes(item)) composerSecrets.detach(secrets.key, item.name)
    })
  }

  const unchanged = (composer: CapturedDraft["target"]) =>
    JSON.stringify(serializePrompt(composer.current())) === JSON.stringify(serializePrompt(draft.prompt)) &&
    (!mode || composer.mode.current() === mode)

  if (draft.initial !== target && unchanged(draft.initial)) draft.initial.reset()

  // A preparing session may already have an unsent follow-up in its promoted composer.
  const following =
    (draft.initial !== target ? draft.preserveDraft : input.adapter.kind === "new-session" && !unchanged(target)) &&
    target.current().some((part) => isAttachment(part) || part.content.length > 0)
      ? clonePrompt(target.current())
      : undefined

  if (!following) target.reset()
  const cleared = target.current()
  // The ID went with this send; a failure arms it again for this payload when it restores the draft.
  target.retry.clear()

  if (!following) target.mode.set("normal")
  input.closePopover()

  if (window.matchMedia("(max-width: 767px)").matches) input.editor()?.blur()

  return { cleared, following, edited: !!following } satisfies ClearedComposer
}

// A held prompt left the composer before it was sent, so a draft typed since follows it back rather than keeping it out.
function afterHold(draft: CapturedDraft, cleared: Prompt): ClearedComposer {
  const current = draft.target.current()
  const edited = current !== cleared
  const typed = edited && current.some((part) => isAttachment(part) || part.content.length > 0)

  return { cleared: current, following: typed ? clonePrompt(current) : undefined, edited }
}

function clearClientCommand(input: ComposerSubmitInput, prompt: Prompt) {
  input.adapter.state.set([{ type: "text", content: "", start: 0, end: 0 }, ...prompt.filter(isAttachment)], 0)
  input.adapter.state.mode.set("normal")
  input.closePopover()
}

function selectionModel(selection: ComposerSelection) {
  const model: ComposerSelection["model"] & { variant?: string } = { ...selection.model }

  if (selection.variant) model.variant = selection.variant

  return model
}

function submissionText(prompt: Prompt) {
  return prompt.map((part) => ("content" in part ? part.content : "")).join("")
}

// A held prompt has no agent or model until its Location's catalog loads.
function handoffMessage(
  value: Pick<ComposerSubmission, "id" | "prompt" | "context" | "images" | "secrets"> & {
    selection?: ComposerSelection
  },
): SessionMessageUser {
  const serialized = serializePrompt(withoutControls(value.prompt))
  const text = submissionText(serialized)
  const attachmentMentions = collectAttachmentMentions(serialized)
  const attached = value.secrets

  const baseMetadata = {
    displayText: text,
    attachments: pathAttachmentReferences(value.prompt, attachmentMentions),
    comments: value.context.flatMap((item): PromptComment[] => {
      if (item.type === "quote") return [quoteComment(item)]

      if (item.type === "note") return [noteComment(item, item.comment.trim())]
      const comment = item.comment?.trim()

      if (!comment) return []

      return [
        {
          path: item.path,
          comment,
          selection: item.selection && { ...item.selection },
          preview: item.preview,
          origin: item.commentOrigin,
        },
      ]
    }),
    ...(value.selection && { agent: value.selection.agent, model: selectionModel(value.selection) }),
  }

  const metadata =
    attached && attached.length > 0
      ? { ...baseMetadata, secrets: attached.map((item) => ({ name: item.name, scope: item.scope })) }
      : baseMetadata

  return {
    id: value.id,
    type: "user",
    text,
    files: value.images.flatMap((image) => {
      const base = {
        data: "",
        mime: image.mime,
        source: { type: "uri" as const, uri: image.blob.url },
        name: image.sourcePath ?? image.filename,
      }

      const mentions = attachmentMentions.get(image.id)

      if (!mentions?.length) return [base]

      return mentions.map((mention) => ({ ...base, mention }))
    }),
    metadata,
    time: { created: Date.now() },
  }
}

function currentSelection(
  input: ComposerSubmitInput,
  prompt: Prompt = [],
  route?: Pick<SubmitSnapshot, "text" | "commands" | "clientCommand" | "queue">,
): ComposerSelection | undefined {
  const controls = input.adapter.controls()
  const child = controls.model.selection.child?.()

  if (child?.unavailable) return

  const model = controls.model.selection.current()
  const agent = controls.agents.current

  if (!model || !agent) return

  const picked = prompt.findLast((part) => part.type === "model")
  const effort = prompt.findLast((part) => part.type === "variant")

  const target = picked
    ? controls.model.selection
        .list()
        .find((item) => item?.id === picked.modelID && item.provider.id === picked.providerID)
    : model

  if (!target) return
  if (effort?.variant != null && !Object.hasOwn(target.variants ?? {}, effort.variant)) {
    // Only the server knows which model a command inherits.
    if (picked || !route || route.clientCommand) return
    if (route.queue) {
      if (route.queue.type !== "enqueue" || route.queue.kind !== "command") return
    } else {
      const slash = parseSlashCommand(route.text)
      if (!slash || !route.commands?.some((item) => item.name === slash.name)) return
    }
  }

  const inline =
    picked || effort
      ? {
          ...(picked && { model: { providerID: picked.providerID, id: picked.modelID } }),
          ...(effort && { variant: effort.variant }),
        }
      : undefined

  return {
    agent,
    inline,
    edit: picked ? undefined : controls.model.selection.pendingEdit?.(),
    model: { modelID: model.id, providerID: model.provider.id },
    variant:
      child?.variant ?? controls.model.selection.submissionVariant?.() ?? controls.model.selection.variant.current(),
  }
}

function intent(value: ComposerSubmission) {
  const { model, variant, edit, inline } = value.selection

  if (inline && (!edit || value.delivery === "queue")) return { selection: inline }

  if (!edit && value.delivery !== "queue") return {}

  return {
    selection: {
      model: { id: model.modelID, providerID: model.providerID },
      variant: normalizeVariant(variant) ?? null,
      ...inline,
    },
  }
}

function dispatchPrompt(
  input: ComposerSubmitInput,
  session: ComposerSession,
  value: ComposerSubmission,
  gate: Gate | undefined,
): PromptSend {
  // A steer appears in the timeline before the composer clears; queued prompts appear in the queue on admission.
  if (value.delivery === "steer")
    session.handoff.set({
      message: handoffMessage(value),
      selection: {
        agent: value.selection.agent,
        model: {
          id: value.selection.model.modelID,
          providerID: value.selection.model.providerID,
          variant: value.selection.variant,
        },
      },
    })
  const working = input.adapter.working()

  const background = value.delivery === "steer" && working ? session.background?.() : undefined

  updateStatus(session, { type: "dispatched", id: value.id, working })

  const sending = sendPrompt(
    session,
    value,
    working,
    input.adapter.controls().model.selection.trackSessionCommit,
    gate,
  ).then(
    () => ({ ok: true as const }),
    (error) => ({ ok: false as const, error }),
  )

  // Settled here rather than when the composer settles, which an aborted promotion never reaches.
  void sending.then((result) => {
    const admitted = result.ok || session.admitted(value.id)
    updateStatus(session, admitted ? { type: "admitted" } : { type: "failed", id: value.id })

    if (value.delivery !== "steer") return

    if (admitted) return session.handoff.settle(value.id)
    session.handoff.clear(value.id)
  })

  return {
    // The composer settles after clearing its captured draft; a quote settles before removing only its context.
    settled: (restore) =>
      sending.then((result) => {
        const admitted = result.ok || failSubmission(input, session, "prompt", result.error, restore, value.id)

        if (!admitted) return false

        if (value.first) input.queueFirst?.(value.id)

        // Move blocking work only once the steer is admitted, so the next step can read it from the inbox.
        void background?.move()

        return true
      }),
  }
}

function updateStatus(session: ComposerSession, event: PromptStatusEvent) {
  const result = transitionPromptStatus(statuses.get(session.id) ?? SERVER_PROMPT_STATUS, event)

  if (result.state.type === "server") statuses.delete(session.id)

  if (result.state.type === "optimistic") statuses.set(session.id, result.state)
  result.effects.forEach((effect) => session.data.session.setStatus(session.id, effect.status))
}

/**
 * The composer a restore goes back to: the prompt it was cleared to, a follow-up typed into it since, and whether it
 * was edited since, which keeps the comments added meanwhile.
 */
type ClearedComposer = { cleared: Prompt; following: Prompt | undefined; edited: boolean }

// Puts a failed submission back, unless the composer changed since it cleared: then the edit is the user's.
function restoreSubmission(
  input: ComposerSubmitInput,
  submission: {
    draft: CapturedDraft
    session: ComposerSession
    value: ComposerSubmission
    kind: SubmissionKind
    comments: PromptHistoryComment[]
  },
  back: ClearedComposer,
) {
  const value = submission.value

  if (!restoreDraft(input, { ...submission, mode: value.mode }, back)) return false

  // Only a prompt was admitted under its ID. A recovered follow-up changes the payload, so it needs a new one.
  if (submission.kind.type === "prompt" && !back.following)
    submission.draft.target.retry.set({ id: value.id, fingerprint: retryFingerprint(value) })

  return true
}

// Puts a cleared draft back, unless the composer changed since it cleared: then the edit is the user's.
function restoreDraft(
  input: ComposerSubmitInput,
  submission: {
    draft: CapturedDraft
    mode: "normal" | "shell"
    comments: PromptHistoryComment[]
    session?: ComposerSession
  },
  back: ClearedComposer,
) {
  const target = submission.draft.target
  const following = back.following

  if (target.current() !== back.cleared) return false
  const kept = back.edited ? input.comments.capture() : []
  const prompt = following ? appendPrompt(submission.draft.prompt, following) : submission.draft.prompt
  // The prompt is back in the composer; its history entry would only keep attachments referenced.
  input.removeFromHistory(submission.draft.prompt, submission.mode, submission.comments)
  target.set(prompt, promptLength(prompt))
  target.mode.set(submission.mode)
  const sent = new Set(submission.draft.context.map((item) => item.key))

  // In the order it was sent: an unedited resend must send the same request, which the retry ID's fingerprint names.
  // Files listed since the send stay after it. Comments the draft gained since are replaced, as before, unless they
  // were added to a draft typed since, which keeps them.
  target.context.replace([
    ...submission.draft.context.map((item): ContextItem => {
      if (item.type === "quote")
        return {
          type: "quote",
          text: item.text,
          comment: item.comment,
          source: item.source ? { ...item.source } : undefined,
          commentID: item.commentID,
        }

      if (item.type === "note")
        return {
          type: "note",
          origin: item.origin,
          label: item.label,
          title: item.title,
          subtitle: item.subtitle,
          icon: item.icon,
          subject: item.subject,
          href: item.href,
          live: item.live,
          comment: item.comment,
          commentID: item.commentID,
        }

      return {
        type: "file",
        path: item.path,
        selection: item.selection,
        comment: item.comment,
        commentID: item.commentID,
        commentOrigin: item.commentOrigin,
        preview: item.preview,
        name: item.name,
        description: item.description,
      }
    }),
    ...target.context.items().filter((item) => (back.edited || !isCommentItem(item)) && !sent.has(item.key)),
  ])
  submission.draft.sources.forEach((item) => target.quoteSource.add(item.key, item.source))

  const secrets = submission.draft.secrets

  if (secrets?.items.length) {
    const key =
      target !== submission.draft.initial && submission.session
        ? secretScopeKey(submission.session.id, submission.session.directory)
        : secrets.key

    if (!composerSecrets.attached(key).length) composerSecrets.restore(key, secrets.items)
  }

  if (target !== input.adapter.state) return true

  input.comments.restore([
    ...submission.comments,
    ...kept.filter((item) => !submission.comments.some((comment) => comment.id === item.id)),
  ])
  input.closePopover()
  requestAnimationFrame(() => {
    const editor = input.editor()

    if (!editor) return
    editor.focus()
    setCursorPosition(editor, promptLength(submission.draft.prompt))
    input.queueScroll()
  })

  return true
}

// A shell command, a server command and a prompt all leave through the session's one send chain, each in its turn, so
// the server receives them in the order of the Enter presses, whatever each had to build or wait for first.
function sendShell(session: ComposerSession, value: ComposerSubmission) {
  return inTurn(session.id, async (turn) => {
    if (turn.before) await turn.before

    const sending = session.data.session.sequence(session.id, () =>
      session.api.shell({ sessionID: session.id, id: value.id, command: value.text }),
    )

    turn.joined()
    await sending
  })
}

function sendCommand(
  session: ComposerSession,
  value: ComposerSubmission,
  command: { command: string; arguments: string },
  working: boolean,
  track: ModelSelection["trackSessionCommit"] | undefined,
  gate: Gate | undefined,
) {
  return inTurn(session.id, async (turn) => {
    const request = await buildSubmissionRequest(session, value, command.command)

    if (turn.before) await turn.before

    const sending = session.data.session.sequence(
      session.id,
      () =>
        session.api.command({
          sessionID: session.id,
          name: command.command,
          text: request.text,
          // Commands return no admission identity. Only authored controls may override command defaults.
          ...(value.selection.inline && { selection: value.selection.inline }),
          files: request.files.map((file) => ({
            uri: file.uri,
            name: file.name,
            description: file.description,
            mention: file.mention,
          })),
          agents: request.agents,
          skills: request.skills,
          delivery: value.delivery,
        }),
      // What the request waits for is not part of its place in the chain's order. A send cancelled while it waits on
      // the gate stops there, before the composer's selection is committed: nothing of it reaches the server.
      async () => {
        await gate?.open

        if (commitsSelection(value, working)) await applySelection(session, value.selection, track)
      },
    )

    turn.joined()
    await sending
    session.data.session.acceptSend(session.id)
  })
}

// Only an ordinary idle send commits the selector. A live steer inherits at admission,
// and authored controls and deliberate edits travel with the request instead.
function commitsSelection(value: ComposerSubmission, working: boolean) {
  return value.delivery === "steer" && !working && !value.selection.inline && !value.selection.edit
}

async function applySelection(
  session: ComposerSession,
  selection: ComposerSelection,
  track?: ModelSelection["trackSessionCommit"],
  beforeModel?: () => Promise<void>,
) {
  const cancel = track?.(session.id, selection)

  try {
    const current = session.current()

    if (current?.agent !== selection.agent) {
      await session.api.switchAgent({ sessionID: session.id, agent: selection.agent })
    }

    await beforeModel?.()

    // Skip an unchanged model so a send never waits on that request. An agent switch or a revert can move the
    // model, and cached SSE state may lag this client's earlier switch, which must also match.
    const model = `${selection.model.providerID}/${selection.model.modelID}/${normalizeVariant(selection.variant) ?? ""}`

    const saved =
      current?.model &&
      `${current.model.providerID}/${current.model.id}/${normalizeVariant(current.model.variant) ?? ""}`

    if (
      current?.agent === selection.agent &&
      !current.revert &&
      // An explicit child default must suppress the agent's configured variant even on an unset session.
      (selection.variant !== "default" || current.model?.variant === "default") &&
      saved === model &&
      (switched.get(session.id) ?? model) === model
    )
      return
    await session.api.switchModel({
      sessionID: session.id,
      model: { id: selection.model.modelID, providerID: selection.model.providerID, variant: selection.variant },
    })
    switched.set(session.id, model)
  } catch (error) {
    cancel?.()
    throw error
  }
}

function sendPrompt(
  session: ComposerSession,
  value: ComposerSubmission,
  working: boolean,
  track: ModelSelection["trackSessionCommit"] | undefined,
  gate: Gate | undefined,
) {
  return inTurn(session.id, (turn) => admitPrompt(session, value, working, track, gate, turn))
}

async function admitPrompt(
  session: ComposerSession,
  value: ComposerSubmission,
  working: boolean,
  track: ModelSelection["trackSessionCommit"] | undefined,
  gate: Gate | undefined,
  turn: Turn,
) {
  const request = await buildSubmissionRequest(session, value)

  // Like the TUI, a staged revert settles after the agent switch and before the model switch and admission. The
  // server would otherwise commit it on admission and delete every row from its boundary on, the model switch too.
  const settle = async () => {
    if (session.current()?.revert) await session.api.revert.commit({ sessionID: session.id })
  }

  const commit = () =>
    commitsSelection(value, working) ? applySelection(session, value.selection, track, settle) : settle()

  // The data layer admits the prompt locally before it commits the selection, so a steer shows as pending while the
  // selection commits. A staged revert settles before admission instead: its committed echo removes every local row
  // from its boundary on. Only an idle session stages one, and a prompt into it starts work rather than showing as
  // pending.
  const staged = !!session.current()?.revert

  // A send cancelled while it waits on the gate stops before anything of it reaches the server: the staged revert
  // stays staged, and the agent and model stay as they were.
  if (staged) {
    await gate?.open
    await commit()
  }

  // A retried admission reuses the first commit rather than switching again.
  let committed: Promise<unknown> | undefined

  const attached = value.secrets

  const baseMetadata = {
    displayText: request.displayText,
    comments: request.comments,
    attachments: request.attachments,
    agent: value.selection.agent,
    model: selectionModel(value.selection),
  }

  const metadata =
    attached && attached.length > 0
      ? { ...baseMetadata, secrets: attached.map((item) => ({ name: item.name, scope: item.scope })) }
      : baseMetadata

  const admission = {
    id: value.id,
    sessionID: session.id,
    delivery: value.delivery,
    text: request.text,
    ...intent(value),
    files: request.files.map((file) => ({
      uri: file.uri,
      name: file.name,
      description: file.description,
      mention: file.mention,
    })),
    agents: request.agents,
    skills: request.skills,
    metadata,
    // The data layer runs this in the prompt's turn of the send chain. The selection's commit follows what the
    // plugins prepare, so a send cancelled meanwhile stops here and nothing of it reaches the server.
    prepare: () => (committed ??= (gate?.open ?? Promise.resolve()).then(() => (staged ? undefined : commit()))),
  }

  if (turn.before) await turn.before
  const sending = session.data.session.prompt(admission)

  turn.joined()

  // An admission that fails is tried once more. A cancelled one is not: the person stopped it.
  const receipt = await sending.catch((error) =>
    error === CANCELLED ? Promise.reject(error) : session.data.session.prompt(admission),
  )

  if (
    value.delivery === "steer" &&
    receipt?.type === "user" &&
    receipt.delivery === "steer" &&
    receipt.sessionID === session.id &&
    receipt.id === value.id
  )
    value.selection.edit?.confirm()
  session.data.session.acceptSend(session.id)
}

async function buildSubmissionRequest(session: ComposerSession, value: ComposerSubmission, command?: string) {
  const images = await Promise.all(
    value.images.map(async (attachment) => ({
      ...attachment,
      dataUrl: await blobDataUrl(attachment.blob, attachment.mime),
    })),
  )

  const mentions = commentMentions(value.context)

  const prefix = command ? (value.text.match(/^\/\S+(?:\r?\n|\s)?/)?.[0].length ?? 0) : 0
  const prompt = withoutControls(value.prompt)

  return buildPromptRequest({
    prompt: prefix
      ? prompt.flatMap((part): Prompt => {
          if (!("content" in part)) return [part]

          if (part.end <= prefix) return []

          return [
            {
              ...part,
              content: part.content.slice(Math.max(0, prefix - part.start)),
              start: Math.max(0, part.start - prefix),
              end: part.end - prefix,
            },
          ]
        })
      : prompt,
    context: value.context,
    images,
    text: value.text.slice(prefix),
    sessionDirectory: session.directory,
    existingMentions: mentions.length > 0 ? await existingMentions(session, mentions) : undefined,
  })
}

// A comment's `@word` may be plain text such as `@here`, and the server rejects a prompt that attaches a missing
// file. Lists each mention's folder instead of reading the file, so the check transfers no content.
async function existingMentions(session: ComposerSession, mentions: string[]) {
  const existing = new Set<string>()

  await Promise.all(
    [...new Set(mentions)].map(async (path) => {
      const target = path.replace(/[\\/]+$/, "")
      const parent = /[\\/]/.test(target) ? getDirectory(target) : undefined

      const found = await session.file
        .list({ path: parent, location: { directory: session.directory } })
        .then((result) => result.data.some((entry) => getFilename(entry.path) === getFilename(target)))
        .catch(() => false)

      if (found) existing.add(path)
    }),
  )

  return existing
}

function failSubmission(
  input: ComposerSubmitInput,
  session: ComposerSession,
  kind: "shell" | "command" | "prompt",
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a rejected send is opaque; the notifier formats it
  error: unknown,
  restore: (cancelled: boolean) => boolean,
  messageID?: string,
) {
  if (messageID && session.admitted(messageID)) return true
  restore(error === CANCELLED)

  // A cancelled send is what the person asked for, not a failure to report.
  if (error !== CANCELLED) input.notify.failed(kind, error)

  return false
}
