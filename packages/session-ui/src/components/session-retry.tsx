import { createEffect, createMemo, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionStatus } from "@opencode/client/promise"
import { useI18n } from "@opencode/ui/context/i18n"
import { Card } from "@opencode/ui/card"
import { Icon } from "@opencode/ui/icon"
import { TextShimmer } from "@opencode/ui/text-shimmer"
import { Tooltip } from "@opencode/ui/tooltip"
import { Button } from "@opencode/ui/button"
import { SessionErrorMessage } from "./session-error"

export type SessionRetryProps = {
  status: SessionStatus
  sessionStatus: SessionStatus
  show?: boolean
  retryKey?: string
  onRetry?: (retry: { attempt: number; at: number }) => Promise<boolean>
}

export function SessionRetry(props: SessionRetryProps) {
  const i18n = useI18n()

  const retry = createMemo(() => {
    if (props.status.type !== "retry") return

    return props.status
  })

  const [state, setState] = createStore({
    seconds: 0,
    generation: Symbol(),
    pending: false,
    accepted: false,
    error: false,
  })

  const key = createMemo(() => {
    const current = retry()

    if (!current || !props.onRetry || props.show === false) return
    const active = props.sessionStatus

    // The App reports a busy session and the assistant row supplies its raw retry tuple.
    if (active.type === "idle") return

    if (active.type === "retry" && (active.attempt !== current.attempt || active.next !== current.next)) return

    return JSON.stringify([props.retryKey, current.attempt, current.next])
  })

  const generation = createMemo(() => (key() ? Symbol(key()) : undefined))
  const blocked = () => state.generation === generation() && (state.pending || state.accepted)
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  const activate = async () => {
    const current = retry()
    const owner = generation()
    const request = props.onRetry

    if (!current || !owner || !request || blocked()) return
    setState({ generation: owner, pending: true, accepted: false, error: false })
    const relevant = () => !disposed && generation() === owner && state.generation === owner

    try {
      const accepted = await request({ attempt: current.attempt, at: current.next })

      if (relevant()) setState("accepted", accepted)
    } catch {
      if (relevant()) setState("error", true)
    } finally {
      if (relevant()) setState("pending", false)
    }
  }

  createEffect(
    on(retry, (current) => {
      if (!current) return

      const update = () => {
        const next = retry()?.next

        if (next === undefined) return
        setState("seconds", Math.max(0, Math.round((next - Date.now()) / 1000)))
      }

      update()
      const timer = setInterval(update, 1000)
      onCleanup(() => clearInterval(timer))
    }),
  )

  const message = createMemo(() => {
    const current = retry()

    if (!current) return ""

    if (current.message.includes("exceeded your current quota") && current.message.includes("gemini")) {
      return i18n.t("ui.sessionTurn.retry.geminiHot")
    }

    if (current.message.length > 80) return current.message.slice(0, 80) + "…"

    return current.message
  })

  const info = createMemo(() => {
    const current = retry()

    if (!current) return ""
    const count = state.seconds

    if (count > 0) return i18n.plural("ui.sessionTurn.retry.attemptWaiting", count, { attempt: current.attempt })

    return i18n.t("ui.sessionTurn.retry.attemptRetryingNow", { attempt: current.attempt })
  })

  return (
    <Show when={retry() && (props.show ?? true)}>
      <div data-slot="session-turn-retry" class="w-full min-w-0">
        <Card variant="error" class="error-card" data-kind="session-retry-card">
          <div class="flex w-full items-start gap-2">
            <Icon name="outline-hexagonal-warning" class="shrink-0 text-v2-state-fg-danger" />
            <div class="min-w-0 flex-1">
              <Tooltip
                appearance="large"
                contentClass="max-w-80 break-words"
                value={retry()?.message ?? ""}
                placement="top"
              >
                <div data-slot="session-turn-retry-message" class="cursor-help truncate">
                  <SessionErrorMessage message={message()} />
                </div>
              </Tooltip>
              <Show when={info()}>
                {(line) => (
                  <div data-slot="session-turn-retry-info">
                    <TextShimmer text={line()} active />
                  </div>
                )}
              </Show>
              <Show when={generation()}>
                <Button
                  type="button"
                  variant="neutral"
                  size="small"
                  class="mt-2 max-w-full"
                  disabled={blocked()}
                  onClick={activate}
                >
                  {i18n.t("ui.sessionTurn.retry.now")}
                </Button>
              </Show>
              <Show when={state.generation === generation() && state.error}>
                <div role="alert" class="mt-2 text-v2-state-fg-danger">
                  {i18n.t("ui.sessionTurn.retry.failed")}
                </div>
              </Show>
            </div>
          </div>
        </Card>
      </div>
    </Show>
  )
}
