import { For, Show, createEffect, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { parseKeypress, TextareaRenderable } from "@opentui/core"
import { createScheduleManager, scheduleDraft } from "@opencode/client/solid"
import type { ScheduleDraft } from "@opencode/client/solid"
import type { ScheduleInfo } from "@opencode/client"
import { Keymap } from "../context/keymap"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { DialogHeader, useDialog } from "../ui/dialog"

function timestamp(at: number, timeZone?: string) {
  const date = new Date(at)
  const iso = date.toISOString()
  if (!timeZone || timeZone === "UTC") return iso
  try {
    return `${date.toLocaleString("sv-SE", { timeZone })} ${timeZone} · ${iso}`
  } catch {
    return iso
  }
}

export function DialogSchedules(props: { sessionID: string; projectID: string; directory: string }) {
  let prompt: TextareaRenderable | undefined
  const client = useClient()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const keymap = Keymap.use()
  const original = client.api
  const manager = createScheduleManager(
    () => client.api,
    () => props,
  )
  const [state, set] = createStore({
    mode: "list" as "list" | "edit" | "history",
    selectedID: "",
    historyTarget: "",
    editing: undefined as ScheduleInfo | undefined,
    draft: scheduleDraft(),
    field: 0,
    input: false,
    confirming: false,
    historyOffset: 0,
  })
  const selected = () => manager.state.rows.find((row) => row.id === state.selectedID)
  const historyZone = createMemo(() => manager.state.rows.find((row) => row.id === manager.state.historyID)?.tz)
  let draftGeneration = 0
  let editorGeneration = 0
  const fields = createMemo(
    () =>
      [
        { key: "name", title: "Name" },
        { key: "prompt", title: "Prompt" },
        {
          key: "kind",
          title: "Timing",
          choices: [
            ...(state.editing ? ["preserve"] : []),
            "interval",
            "daily",
            "weekdays",
            "monthday",
            "lastday",
            "cron",
          ],
        },
        ...(state.draft.kind === "preserve" ? [] : [{ key: "tz", title: "IANA time zone" }]),
        ...(state.draft.kind === "interval"
          ? [
              { key: "amount", title: "Interval amount" },
              { key: "unit", title: "Interval unit", choices: ["minutes", "hours", "days", "weeks"] },
              { key: "immediate", title: "First occurrence immediately", choices: [false, true] },
            ]
          : []),
        ...(["daily", "weekdays", "monthday", "lastday"].includes(state.draft.kind)
          ? [{ key: "time", title: "Local time (HH:MM)" }]
          : []),
        ...(state.draft.kind === "weekdays"
          ? [{ key: "days", title: "Weekdays (0 Sun..6 Sat, comma separated)" }]
          : []),
        ...(state.draft.kind === "monthday" ? [{ key: "day", title: "Day of month" }] : []),
        ...(state.draft.kind === "cron" ? [{ key: "cron", title: "Five-field cron" }] : []),
        { key: "sessionState", title: "Session state", choices: ["always", "busy", "idle"] },
        ...(state.draft.sessionState === "idle"
          ? [{ key: "deferUntilIdle", title: "Defer original slot until idle", choices: [false, true] }]
          : []),
        { key: "missed", title: "Missed slots", choices: ["latest", "all", "none"] },
        { key: "limit", title: "Actual delivery limit (empty clears)" },
      ] as { key: keyof ScheduleDraft; title: string; choices?: (string | boolean)[] }[],
  )
  const change = (key: keyof ScheduleDraft, value: string | boolean) => {
    draftGeneration++
    manager.invalidatePreview()
    set("draft", { [key]: value })
  }
  const edit = (row?: ScheduleInfo) => {
    editorGeneration++
    draftGeneration++
    manager.invalidatePreview()
    set({ mode: "edit", editing: row, draft: scheduleDraft(row), field: 0, input: false })
  }
  const move = (delta: number) => {
    if (state.mode === "edit") {
      set("field", Math.max(0, Math.min(fields().length - 1, state.field + delta)))
      return
    }
    if (state.mode === "history") {
      set("historyOffset", Math.max(0, Math.min(manager.state.history.items.length - 1, state.historyOffset + delta)))
      return
    }
    const rows = manager.state.rows
    const index = Math.max(
      0,
      rows.findIndex((row) => row.id === state.selectedID),
    )
    set("selectedID", rows[Math.max(0, Math.min(rows.length - 1, index + delta))]?.id ?? "")
  }
  const cycle = (delta: number) => {
    const field = fields()[state.field]
    if (!field?.choices?.length) {
      set("input", true)
      return
    }
    const index = field.choices.indexOf(state.draft[field.key])
    change(field.key, field.choices[(index + delta + field.choices.length) % field.choices.length])
  }
  const remove = () => {
    const row = selected()
    if (!row || manager.state.pending) return
    void manager.transition(row, "delete").then((ok) => {
      if (ok) set("confirming", false)
    })
  }
  const history = () => {
    const id = state.selectedID || manager.state.historyID || state.historyTarget
    if (!id) return
    set({ mode: "history", historyOffset: 0 })
    void manager.history(id)
  }
  createEffect(() => {
    if (client.api !== original) {
      manager.reset()
      dialog.clear()
      return
    }
    client.connection.status()
    void manager.load()
  })
  createEffect(() => {
    const rows = manager.state.rows
    if (rows.some((row) => row.id === state.selectedID)) return
    if (state.selectedID) set({ historyTarget: state.selectedID, confirming: false })
    set("selectedID", rows[0]?.id ?? "")
  })
  onMount(() => dialog.setSize("fullscreen"))
  onCleanup(manager.dispose)
  onCleanup(
    client.event.on("schedule.changed", (event) => {
      if (event.data.sessionID === props.sessionID) void manager.load()
    }),
  )
  onCleanup(
    client.event.on("session.queue.changed", (event) => {
      if (event.data.sessionID === props.sessionID) void manager.load()
    }),
  )
  onCleanup(
    client.event.on("session.inbox.delivered", (event) => {
      if (event.data.sessionID === props.sessionID) void manager.load()
    }),
  )
  createEffect(() => {
    if (!state.confirming) return
    onCleanup(keymap.mode.push("schedule-confirm"))
    // Destructive confirmation must also fence global keys such as app exit, before keymap dispatch.
    const consume = (sequence: string) => {
      const key = parseKeypress(sequence, { useKittyKeyboard: true })
      return (
        !key ||
        key.ctrl ||
        key.meta ||
        key.shift ||
        key.option ||
        !!key.super ||
        !!key.hyper ||
        (key.name !== "return" && key.name !== "escape")
      )
    }
    renderer.prependInputHandler(consume)
    onCleanup(() => renderer.removeInputHandler(consume))
  })
  Keymap.createLayer(() => ({
    mode: state.confirming ? "schedule-confirm" : "modal",
    priority: 2,
    commands: state.confirming
      ? [
          { bind: "return", title: "Confirm schedule deletion", run: remove },
          { bind: "escape", title: "Cancel deletion", run: () => set("confirming", false) },
        ]
      : state.input
        ? [{ bind: "escape", title: "Finish field", run: () => set("input", false) }]
        : [
            {
              bind: "escape",
              title: "Back",
              run: () => (state.mode === "list" ? dialog.clear() : set("mode", "list")),
            },
            { bind: "up", title: "Previous", run: () => move(-1) },
            { bind: "down", title: "Next", run: () => move(1) },
            {
              bind: "left",
              title: "Previous value",
              run: () => {
                if (state.mode === "edit") cycle(-1)
              },
            },
            {
              bind: "right",
              title: "Next value",
              run: () => {
                if (state.mode === "edit") cycle(1)
              },
            },
            {
              bind: "return",
              title: "Edit selection",
              run: () => {
                if (state.mode === "edit") return cycle(1)
                const row = selected()
                if (state.mode === "list" && row) edit(row)
              },
            },
            {
              bind: "n",
              title: "New schedule",
              run: () => {
                if (state.mode === "list" && manager.state.ready) edit()
              },
            },
            {
              bind: "e",
              title: "Edit schedule",
              run: () => {
                if (state.mode === "list" && selected()) edit(selected())
              },
            },
            { bind: "r", title: "Refresh schedules", run: () => void manager.load() },
            {
              bind: "p",
              title: "Pause or resume",
              run: () => {
                const row = selected()
                if (state.mode === "list" && row && row.status !== "done")
                  void manager.transition(row, row.status === "paused" ? "resume" : "pause")
              },
            },
            {
              bind: "d",
              title: "Delete schedule",
              run: () => {
                if (state.mode === "list" && selected()) set("confirming", true)
              },
            },
            { bind: "h", title: "Occurrence history", run: history },
            {
              bind: "m",
              title: "Older occurrences",
              run: () => {
                if (state.mode === "history" && manager.state.history.next !== undefined)
                  void manager.history(manager.state.historyID, true)
              },
            },
            {
              bind: "ctrl+p",
              title: "Server preview",
              run: () => {
                if (state.mode === "edit") void manager.preview(state.draft, state.editing)
              },
            },
            {
              bind: "ctrl+s",
              title: "Save schedule",
              run: () => {
                if (state.mode !== "edit" || !manager.state.ready) return
                const submitted = draftGeneration
                const editor = editorGeneration
                void manager.save({ ...state.draft }, state.editing).then((receipt) => {
                  if (!receipt || editor !== editorGeneration) return
                  set({ editing: receipt, selectedID: receipt.id })
                  if (submitted === draftGeneration) set("mode", "list")
                })
              },
            },
          ],
  }))
  const count = () => Math.max(1, dimensions().height - 12)
  const listStart = () => Math.max(0, manager.state.rows.findIndex((row) => row.id === state.selectedID) - count() + 1)
  const fieldStart = () => Math.max(0, state.field - count() + 1)
  return (
    <box
      paddingLeft={2}
      paddingRight={2}
      height={Math.max(1, dimensions().height - 1)}
      onKeyDown={(event) => {
        if (state.confirming) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
    >
      <DialogHeader title="Recurring schedules" />
      <text fg={theme.text.muted} wrapMode="word">
        {props.sessionID}
      </text>
      <Show when={manager.state.error}>
        <text fg={theme.text.feedback.error.base} wrapMode="word">
          {manager.state.unsupported
            ? "Schedules are unavailable on this server or experimental.schedules is disabled."
            : manager.state.error}
        </text>
      </Show>
      <Show when={manager.state.pending}>
        <text fg={theme.text.muted}>Waiting for server acknowledgment; do not resubmit.</text>
      </Show>
      <Show
        when={state.confirming}
        fallback={
          <>
            <Show when={state.mode === "list"}>
              <box flexGrow={1}>
                <Show when={manager.state.ready && !manager.state.rows.length}>
                  <text fg={theme.text.muted}>No schedules for this Session.</text>
                </Show>
                <For each={manager.state.rows.slice(listStart(), listStart() + count())}>
                  {(row) => (
                    <text
                      fg={row.id === state.selectedID ? theme.text.formfield.focused : theme.text.base}
                      onMouseUp={() => set("selectedID", row.id)}
                      wrapMode="word"
                    >
                      {row.id === state.selectedID ? "> " : "  "}
                      {row.name || row.action.prompt} · {row.status} · delivered {row.deliveredCount}
                      {"\n"}
                      {row.id}
                    </text>
                  )}
                </For>
              </box>
            </Show>
            <Show when={state.mode === "edit"}>
              <box flexGrow={1}>
                <Show when={state.editing}>
                  <text fg={theme.text.muted} wrapMode="word">
                    Native conditions and stop constraints are preserved. Timing changes only when edited.
                  </text>
                  <text fg={theme.text.muted} wrapMode="word">
                    {JSON.stringify({
                      when: state.editing?.when,
                      if: state.editing?.if,
                      until: state.editing?.until,
                      endsAt: state.editing?.endsAt,
                      remainingRuns: state.editing?.remainingRuns,
                    })}
                  </text>
                </Show>
                <For each={fields().slice(fieldStart(), fieldStart() + count())}>
                  {(field, index) => (
                    <box>
                      <text
                        fg={state.field === fieldStart() + index() ? theme.text.formfield.focused : theme.text.base}
                        wrapMode="word"
                      >
                        {state.field === fieldStart() + index() ? "> " : "  "}
                        {field.title}: {String(state.draft[field.key])}
                      </text>
                    </box>
                  )}
                </For>
                <Show when={state.input && fields()[state.field]}>
                  {(field) => (
                    <Show
                      when={field().key === "prompt"}
                      fallback={
                        <input
                          focused
                          value={String(state.draft[field().key])}
                          onInput={(value) => change(field().key, value)}
                          onSubmit={() => set("input", false)}
                        />
                      }
                    >
                      <textarea
                        focused
                        height={3}
                        wrapMode="word"
                        initialValue={state.draft.prompt}
                        ref={(value) => {
                          prompt = value
                          queueMicrotask(() => {
                            if (!value.isDestroyed) value.gotoBufferEnd()
                          })
                        }}
                        textColor={theme.text.formfield.base}
                        focusedTextColor={theme.text.formfield.focused}
                        cursorColor={theme.text.formfield.focused}
                        onContentChange={() => {
                          if (prompt && !prompt.isDestroyed) change("prompt", prompt.plainText)
                        }}
                        onSubmit={() => set("input", false)}
                      />
                    </Show>
                  )}
                </Show>
                <For each={manager.state.preview}>
                  {(instant) => <text fg={theme.text.muted}>{timestamp(instant, state.draft.tz)}</text>}
                </For>
              </box>
            </Show>
            <Show when={state.mode === "history"}>
              <scrollbox flexGrow={1}>
                <text fg={theme.text.base}>{manager.state.historyID}</text>
                <For each={manager.state.history.items.slice(state.historyOffset)}>
                  {(item) => (
                    <box marginBottom={1}>
                      <text fg={theme.text.base} wrapMode="word">
                        {item.status} · {timestamp(item.scheduledAt, historyZone())}
                        {"\n"}
                        {item.id}
                        {"\n"}
                        {item.text}
                        {"\n"}
                        {JSON.stringify(item.selection)}
                        {"\n"}
                        {item.reason}
                      </text>
                    </box>
                  )}
                </For>
              </scrollbox>
            </Show>
            <text fg={theme.text.muted} wrapMode="word">
              {state.mode === "edit"
                ? "up/down fields · left/right values · enter edit · ctrl+p server preview · ctrl+s save · esc back"
                : state.mode === "history"
                  ? "up/down scroll · m older · esc back"
                  : !manager.state.ready
                    ? manager.state.error
                      ? "r refresh · esc close"
                      : "Refreshing schedules · e edit · esc close"
                    : "n new · e edit · p pause/resume · d delete · h history · r refresh · esc close"}
            </text>
          </>
        }
      >
        <box flexGrow={1}>
          <text fg={theme.text.feedback.warning.base} wrapMode="word">
            Delete {selected()?.id}? Future admissions stop. Already accepted work is not cancelled. Retained history
            remains. Press Enter to confirm or Escape to cancel.
          </text>
        </box>
      </Show>
    </box>
  )
}
