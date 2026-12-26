import type { SessionMessageInfo } from "@opencode/client"
import { createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"
import { DialogSelect, type DialogSelectOption } from "../../ui/dialog-select"
import { Locale } from "../../util/locale"
import { DIALOG_LIST_INSET, useDialog } from "../../ui/dialog"
import { useToast } from "../../ui/toast"

export function timelinePrompts(messages: readonly SessionMessageInfo[], pending: ReadonlySet<string>, revert?: string) {
  const visible = messages.filter((message) => !pending.has(message.id))
  const cut = revert ? visible.findIndex((message) => message.id === revert) : -1
  const rows = !revert ? visible : cut === -1 ? visible.filter((message) => message.id < revert) : visible.slice(0, cut)
  return rows.filter((message) => message.type === "user")
}

export function DialogTimeline(props: {
  sessionID: string
  onMove: (messageID: string) => void
  beforePublish?: () => void
}) {
  const data = useData()
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const [loading, setLoading] = createSignal(data.session.message.more(props.sessionID))

  onMount(() => {
    dialog.setSize("large")
  })

  createEffect(
    on([() => props.sessionID, () => data.session.message.more(props.sessionID)], ([sessionID, more]) => {
      if (!more) return setLoading(false)
      const controller = new AbortController()
      setLoading(true)
      onCleanup(() => {
        controller.abort()
        setLoading(false)
      })
      void data.session.message
        .loadMore(sessionID, { all: true, signal: controller.signal, beforePublish: props.beforePublish })
        .catch((error) => {
          if (!controller.signal.aborted) toast.error(error)
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false)
        })
    }),
  )

  const normalize = (text: string) => text.trim().replace(/\s+/g, " ")
  const options = createMemo(() => {
    const messages = data.session.message.list(props.sessionID)
    const revert = data.session.get(props.sessionID)?.revert?.messageID
    const pending = new Set(data.session.pending.list(props.sessionID).flatMap((item) => (item.type === "user" ? [item.id] : [])))
    const result: (DialogSelectOption<string> & { literal: string })[] = []
    for (const message of timelinePrompts(messages, pending, revert)) {
      const text = normalize(message.text)
      result.push({
        title: text || "[Attachment]",
        literal: text.toLowerCase(),
        value: message.id,
        footer: Locale.time(message.time.created),
        onSelect: (dialog) => {
          props.onMove(message.id)
          dialog.clear()
        },
      })
    }
    result.reverse()
    return result
  })

  const status = (text: string) => (
    <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
      <text fg={theme.text.muted}>{text}</text>
    </box>
  )

  return (
    <DialogSelect
      onMove={(option) => props.onMove(option.value)}
      title="Timeline"
      searchInTitle
      onFilter={(query) => {
        const needle = normalize(query).toLowerCase()
        if (!needle) return
        const match = options().find((option) => option.literal.includes(needle))
        if (match) props.onMove(match.value)
      }}
      search={(query) => {
        const needle = normalize(query).toLowerCase()
        return needle ? options().filter((option) => option.literal.includes(needle)) : options()
      }}
      titlePlaceholder="Search timeline"
      preserveSelection
      footer={
        loading() && options().length > 0 ? <text fg={theme.text.muted}>Loading session history…</text> : undefined
      }
      emptyView={loading() ? status("Loading session history…") : undefined}
      noMatchView={
        loading() ? status(options().length > 0 ? "No matches yet…" : "Loading session history…") : undefined
      }
      options={options()}
    />
  )
}
