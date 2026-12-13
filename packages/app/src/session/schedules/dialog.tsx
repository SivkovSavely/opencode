import { For, Show, createEffect, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useLocation } from "@solidjs/router"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Button } from "@opencode/ui/button"
import { TextField } from "@opencode/ui/text-field"
import { useDialog } from "@opencode/ui/context/dialog"
import { createScheduleManager, scheduleDraft } from "@opencode/client/solid"
import type { ScheduleDraft } from "@opencode/client/solid"
import type { ScheduleInfo } from "@opencode/client/promise"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"
import { useLanguage } from "@/runtime/i18n/language"

const units = ["minutes", "hours", "days", "weeks"] as const

const states = ["always", "busy", "idle"] as const

const missed = ["latest", "all", "none"] as const

export function DialogSchedules(props: { sessionID: string; projectID: string; directory: string }) {
  const sdk = useServerSDK()
  const data = useData()
  const language = useLanguage()
  const location = useLocation()
  const dialog = useDialog()
  const origin = location.pathname

  const placement = {
    sessionID: props.sessionID,
    projectID: props.projectID,
    directory: props.directory,
  }

  const api = sdk.api

  const manager = createScheduleManager(
    () => sdk.api,
    () => placement,
  )

  const [state, set] = createStore<{
    selected?: ScheduleInfo
    confirming?: ScheduleInfo
    draft: ScheduleDraft
    editing: boolean
    dirty: boolean
  }>({
    selected: undefined,
    draft: scheduleDraft(),
    confirming: undefined,
    editing: false,
    dirty: false,
  })

  let draftGeneration = 0
  let editorGeneration = 0

  const edit = (row?: ScheduleInfo) => {
    editorGeneration++
    draftGeneration++
    manager.invalidatePreview()
    set({ selected: row, draft: scheduleDraft(row), editing: true, dirty: false })
  }

  const change = <K extends keyof ScheduleDraft>(key: K, value: ScheduleDraft[K]) => {
    draftGeneration++
    manager.invalidatePreview()
    set("draft", key, value)
    set("dirty", true)
  }

  const choose = <K extends "unit" | "sessionState" | "missed">(
    key: K,
    values: readonly ScheduleDraft[K][],
    raw: string,
  ) => {
    const value = values.find((value) => value === raw)

    if (value !== undefined) change(key, value)
  }

  createEffect(() => {
    if (
      location.pathname !== origin ||
      sdk.api !== api ||
      (data.session.get(props.sessionID) &&
        data.session.get(props.sessionID)?.location.directory !== placement.directory)
    ) {
      manager.dispose()
      dialog.close()

      return
    }

    sdk.connection.status()
    void manager.load()
  })
  onMount(() => {
    const refresh = () => void manager.load()
    window.addEventListener("focus", refresh)
    onCleanup(() => window.removeEventListener("focus", refresh))
  })
  onCleanup(manager.dispose)
  onCleanup(
    sdk.event.on("schedule.changed", (event) => {
      if (event.data.sessionID === props.sessionID) void manager.load()
    }),
  )
  onCleanup(
    sdk.event.on("session.queue.changed", (event) => {
      if (event.data.sessionID === props.sessionID) void manager.load()
    }),
  )
  onCleanup(
    sdk.event.on("session.inbox.delivered", (event) => {
      if (event.data.sessionID === props.sessionID) void manager.load()
    }),
  )

  const historyZone = createMemo(() => manager.state.rows.find((row) => row.id === manager.state.historyID)?.tz)

  const field = (
    key: "name" | "prompt" | "tz" | "amount" | "time" | "days" | "day" | "cron" | "limit",
    type: "text" | "number" | "time" = "text",
  ) => (
    <TextField
      label={language.t(`schedules.${key}`)}
      multiline={key === "prompt"}
      type={type}
      value={state.draft[key]}
      onChange={(value) => change(key, value)}
    />
  )

  return (
    <Dialog
      containerClass="!w-[min(960px,calc(100vw-24px))] !max-h-[calc(100dvh-24px)]"
      class="min-h-0 flex flex-col overflow-hidden"
    >
      <DialogHeader>
        <DialogTitle>{language.t("schedules.title")}</DialogTitle>
      </DialogHeader>
      <DialogBody class="min-h-0 overflow-y-auto" data-scrollable>
        <Show when={manager.state.error}>
          <div role="alert">
            <p>{language.t(manager.state.unsupported ? "schedules.unsupported" : "schedules.failure")}</p>
            <pre class="whitespace-pre-wrap break-words">{manager.state.error}</pre>
          </div>
        </Show>
        <div class="flex flex-wrap gap-2 py-2">
          <Button onClick={() => void manager.load()}>{language.t("schedules.refresh")}</Button>
          <Button disabled={!manager.state.ready || manager.state.pending} onClick={() => edit()}>
            {language.t("schedules.new")}
          </Button>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <section aria-label={language.t("schedules.records")} class="min-w-0">
            <Show when={manager.state.ready && !manager.state.rows.length}>
              <p>{language.t("schedules.empty")}</p>
            </Show>
            <For each={manager.state.rows}>
              {(row) => (
                <article class="border-b border-v2-border-border-base py-3">
                  <h3 dir="auto" class="whitespace-pre-wrap break-words">
                    {row.name || row.action.prompt}
                  </h3>
                  <code dir="ltr" class="break-all">
                    {row.id}
                  </code>
                  <p>
                    {language.t(`schedules.status.${row.status}`)} ·{" "}
                    {language.t("schedules.delivered", { count: row.deliveredCount })}
                  </p>
                  <div class="flex flex-wrap gap-2">
                    <Button disabled={manager.state.pending} onClick={() => edit(row)}>
                      {language.t("schedules.edit")}
                    </Button>
                    <Button
                      disabled={manager.state.pending || row.status === "done"}
                      onClick={() => void manager.transition(row, row.status === "paused" ? "resume" : "pause")}
                    >
                      {language.t(row.status === "paused" ? "schedules.resume" : "schedules.pause")}
                    </Button>
                    <Button onClick={() => void manager.history(row.id)}>{language.t("schedules.history")}</Button>
                    <Button disabled={manager.state.pending} onClick={() => set("confirming", row)}>
                      {language.t("schedules.delete")}
                    </Button>
                  </div>
                </article>
              )}
            </For>
          </section>
          <form
            class="flex flex-col gap-3 min-w-0"
            onSubmit={(event) => {
              event.preventDefault()
              const submitted = draftGeneration
              const editor = editorGeneration
              void manager.save({ ...state.draft }, state.selected).then((receipt) => {
                if (!receipt || editor !== editorGeneration) return
                set("selected", receipt)

                if (submitted === draftGeneration) set({ editing: false, dirty: false })
              })
            }}
          >
            <Show when={state.editing} fallback={<p>{language.t("schedules.choose")}</p>}>
              <Show when={state.selected}>
                <pre class="whitespace-pre-wrap break-words">
                  {JSON.stringify(
                    {
                      when: state.selected?.when,
                      if: state.selected?.if,
                      until: state.selected?.until,
                      endsAt: state.selected?.endsAt,
                      remainingRuns: state.selected?.remainingRuns,
                    },
                    null,
                    2,
                  )}
                </pre>
                <p>{language.t("schedules.preserve")}</p>
              </Show>
              {field("name")}
              {field("prompt")}
              <label>
                {language.t("schedules.kind")}
                <select value={state.draft.kind} onChange={(event) => change("kind", event.currentTarget.value)}>
                  <Show when={state.selected}>
                    <option value="preserve">{language.t("schedules.keepTiming")}</option>
                  </Show>
                  <For each={["interval", "daily", "weekdays", "monthday", "lastday", "cron"] as const}>
                    {(kind) => <option value={kind}>{language.t(`schedules.kind.${kind}`)}</option>}
                  </For>
                </select>
              </label>
              <Show when={state.draft.kind !== "preserve"}>{field("tz")}</Show>
              <Show when={state.draft.kind === "interval"}>
                {field("amount", "number")}
                <label>
                  {language.t("schedules.unit")}
                  <select
                    value={state.draft.unit}
                    onChange={(event) => choose("unit", units, event.currentTarget.value)}
                  >
                    <For each={units}>
                      {(unit) => <option value={unit}>{language.t(`schedules.unit.${unit}`)}</option>}
                    </For>
                  </select>
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={state.draft.immediate}
                    onChange={(event) => change("immediate", event.currentTarget.checked)}
                  />
                  {language.t("schedules.immediate")}
                </label>
              </Show>
              <Show when={["daily", "weekdays", "monthday", "lastday"].includes(state.draft.kind)}>
                {field("time", "time")}
              </Show>
              <Show when={state.draft.kind === "weekdays"}>{field("days")}</Show>
              <Show when={state.draft.kind === "monthday"}>{field("day", "number")}</Show>
              <Show when={state.draft.kind === "cron"}>{field("cron")}</Show>
              <label>
                {language.t("schedules.state")}
                <select
                  value={state.draft.sessionState}
                  onChange={(event) => choose("sessionState", states, event.currentTarget.value)}
                >
                  <For each={states}>
                    {(value) => <option value={value}>{language.t(`schedules.state.${value}`)}</option>}
                  </For>
                </select>
              </label>
              <Show when={state.draft.sessionState === "idle"}>
                <label>
                  <input
                    type="checkbox"
                    checked={state.draft.deferUntilIdle}
                    onChange={(event) => change("deferUntilIdle", event.currentTarget.checked)}
                  />
                  {language.t("schedules.defer")}
                </label>
              </Show>
              <label>
                {language.t("schedules.missed")}
                <select
                  value={state.draft.missed}
                  onChange={(event) => choose("missed", missed, event.currentTarget.value)}
                >
                  <For each={missed}>
                    {(value) => <option value={value}>{language.t(`schedules.missed.${value}`)}</option>}
                  </For>
                </select>
              </label>
              {field("limit", "number")}
              <Button
                type="button"
                disabled={!manager.state.ready}
                onClick={() => void manager.preview(state.draft, state.selected)}
              >
                {language.t("schedules.preview")}
              </Button>
              <ol aria-label={language.t("schedules.preview")}>
                <For each={manager.state.preview}>
                  {(instant) => (
                    <li>
                      <time dir="ltr" datetime={new Date(instant).toISOString()}>
                        {timestamp(instant, state.draft.tz)}
                      </time>
                    </li>
                  )}
                </For>
              </ol>
            </Show>
            <Button type="submit" disabled={!state.editing || !manager.state.ready || manager.state.pending}>
              {language.t("schedules.save")}
            </Button>
          </form>
        </div>
        <Show when={state.confirming}>
          {(row) => (
            <section role="alertdialog" aria-label={language.t("schedules.delete")}>
              <p>{language.t("schedules.confirm")}</p>
              <code dir="ltr">{row().id}</code>
              <Button
                disabled={manager.state.pending}
                onClick={() =>
                  void manager.transition(row(), "delete").then((ok) => {
                    if (ok) set("confirming", undefined)
                  })
                }
              >
                {language.t("schedules.confirmDelete")}
              </Button>
              <Button onClick={() => set("confirming", undefined)}>{language.t("common.cancel")}</Button>
            </section>
          )}
        </Show>
        <Show when={manager.state.historyID}>
          <section aria-label={language.t("schedules.history")}>
            <h3>{language.t("schedules.history")}</h3>
            <code dir="ltr">{manager.state.historyID}</code>
            <For each={manager.state.history.items}>
              {(item) => (
                <article class="border-b border-v2-border-border-base py-2">
                  <p>
                    {language.t(`schedules.occurrence.${item.status}`)} ·{" "}
                    <bdi dir="ltr">{timestamp(item.scheduledAt, historyZone())}</bdi>
                  </p>
                  <code dir="ltr">{item.id}</code>
                  <p dir="auto" class="whitespace-pre-wrap">
                    {item.text}
                  </p>
                  <pre dir="ltr" class="whitespace-pre-wrap break-words">
                    {JSON.stringify(item.selection)}
                  </pre>
                  <p dir="auto">{item.reason}</p>
                </article>
              )}
            </For>
            <Show when={manager.state.history.next !== undefined}>
              <Button onClick={() => void manager.history(manager.state.historyID, true)}>
                {language.t("schedules.more")}
              </Button>
            </Show>
          </section>
        </Show>
      </DialogBody>
    </Dialog>
  )
}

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
