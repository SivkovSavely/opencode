import type { SessionMessageInfo, SessionMessageUser } from "@opencode/client/promise"
import { useDialog } from "@opencode/ui/context/dialog"
import { useLocation } from "@solidjs/router"
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"
import { selectSessionUserMessages } from "../session-domain"
import { normalizePromptText, promptSearchItems } from "../timeline/message-search"
import type { SessionCommandContext } from "./use-session-commands"
import { JumpToMessage, type JumpPrompt } from "./jump-to-message"
import {
  selectJumpHistory,
  selectJumpOpening,
  selectJumpStatus,
  startJumpToMessage,
  transitionJumpToMessage,
  type JumpToMessageEffect,
  type JumpToMessageEvent,
} from "./jump-to-message-machine"

export function DialogJumpToMessage(props: {
  session: SessionCommandContext["session"]
  onJump: (id: string) => void
  protect: SessionCommandContext["protectMessageJump"]
}) {
  const dialog = useDialog()
  const location = useLocation()
  const language = useLanguage()
  const data = useData()
  const sdk = useServerSDK()
  const key = props.session.identity.sessionKey()
  const path = location.pathname
  const hash = location.hash
  const id = props.session.identity.params.id

  if (!id) return void dialog.close()

  const currentScope = () =>
    key === props.session.identity.sessionKey() &&
    path === location.pathname &&
    hash === location.hash &&
    !dialog.closing

  const messages = data.session.message
  const start = startJumpToMessage()
  const [state, setState] = createSignal(start.state)
  let controller: AbortController | undefined

  const eligible = (messageID: string) => {
    const reverted = data.session.get(id)?.revert?.messageID

    return (!reverted || messageID < reverted) && !data.session.input.has(id, messageID)
  }

  const dispatch = (event: JumpToMessageEvent) =>
    untrack(() => {
      const current = state()
      const next = transitionJumpToMessage(current, event)

      if (next.state !== current) setState(next.state)
      next.effects.forEach(run)
    })

  const run = (effect: JumpToMessageEffect) => {
    if (effect.type === "cancel") return controller?.abort()

    if (effect.type === "jump") {
      if (!currentScope() || !eligible(effect.id) || messages.get(id, effect.id)?.type !== "user") return
      dialog.close()
      props.onJump(effect.id)

      return
    }

    controller?.abort()
    const current = new AbortController()
    controller = current

    if (effect.type === "history.load") {
      void loadHistory(current.signal, effect.attempt, selectJumpHistory(state())).then(
        (outcome) => {
          if (!currentScope() || current.signal.aborted) return
          dispatch(
            outcome.status === "stalled"
              ? { type: "history.failed", attempt: effect.attempt, stalled: true }
              : { type: "history.loaded", attempt: effect.attempt, history: outcome.history },
          )
        },
        () => {
          if (currentScope() && !current.signal.aborted) dispatch({ type: "history.failed", attempt: effect.attempt })
        },
      )

      return
    }

    const release = props.protect(current)
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(60_000)])
    void reveal(effect.target, signal).then(
      () => {
        release()
        dispatch({ type: signal.aborted ? "open.failed" : "opened", attempt: effect.attempt })
      },
      () => {
        release()
        dispatch({ type: "open.failed", attempt: effect.attempt })
      },
    )
  }

  // Browsing does not prepend to the transcript: only a pick causes its native pages to load.
  const loadHistory = async (signal: AbortSignal, attempt: number, previous: readonly JumpPrompt[]) => {
    await messages.sync(id)
    signal.throwIfAborted()

    const rows = new Map<string, JumpPrompt>()

    if (messages.more(id)) {
      const visited = new Set<string>()
      let cursor: string | undefined

      do {
        const page = await sdk.api.message.list(
          { sessionID: id, type: "user", limit: 200, cursor },
          { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) },
        )

        signal.throwIfAborted()

        for (const message of selectSessionUserMessages(page.data)) {
          if (!rows.has(message.id)) rows.set(message.id, prompt(message))
        }

        cursor = page.cursor.next ?? undefined

        if (cursor) {
          dispatch({
            type: "history.page",
            attempt,
            history: [...rows.values(), ...previous.filter((row) => !rows.has(row.id))],
          })

          if (visited.has(cursor)) return { status: "stalled" as const }
          visited.add(cursor)
        }
      } while (cursor)
    }

    return { status: "loaded" as const, history: [...rows.values()] }
  }

  const reveal = async (messageID: string, signal: AbortSignal) => {
    const visited = new Set<string>()

    while (!messages.get(id, messageID)) {
      const { cursor } = messages.progress(id)

      if (cursor === undefined || visited.has(cursor)) break
      visited.add(cursor)
      await messages.loadMore(id, { signal })
      signal.throwIfAborted()
    }

    if (!currentScope() || !eligible(messageID) || messages.get(id, messageID)?.type !== "user")
      throw new Error("Message unavailable")
  }

  start.effects.forEach(run)
  onCleanup(() => dispatch({ type: "disposed" }))
  createEffect(() => {
    if (currentScope()) return
    dispatch({ type: "disposed" })

    if (!dialog.closing) dialog.close()
  })

  const history = createMemo(() => selectJumpHistory(state()))

  const prompts = createMemo(() => {
    // Loaded messages (including changes from live delivery) are authoritative over the browse snapshots.
    const raw: SessionMessageInfo[] = messages.list(id)
    const seen = new Set(raw.map((row) => row.id))
    const loaded = promptSearchItems(selectSessionUserMessages(raw))

    return [...loaded, ...history().filter((row) => !seen.has(row.id))]
      .filter((row) => eligible(row.id))
      .sort((a, b) => (a.created ?? Infinity) - (b.created ?? Infinity))
  })

  const status = () => {
    const note = selectJumpStatus(state())

    if (note === "loading" || note === "failed" || note === "stalled") return language.t(`session.jump.${note}`)

    return note && language.t(`dialog.jump.${note}`)
  }

  return (
    <JumpToMessage
      prompts={prompts()}
      opening={selectJumpOpening(state())}
      loading={state().status === "loading"}
      partial={state().status !== "ready"}
      status={status()}
      onRetry={state().status === "failed" ? () => dispatch({ type: "retry" }) : undefined}
      onJump={(row) => {
        if (!currentScope() || !eligible(row.id)) return
        const loaded = messages.get(id, row.id)

        if (loaded && loaded.type !== "user") return
        dispatch({ type: "selected", id: row.id, loaded: !!loaded })
      }}
    />
  )
}

function prompt(message: SessionMessageUser): JumpPrompt {
  return {
    id: message.id,
    text: normalizePromptText(message.text),
    created: message.time.created,
    attachment: !!message.files?.length,
  }
}
