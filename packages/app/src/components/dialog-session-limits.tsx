import { For, onMount, Show } from "solid-js"
import { createStore, unwrap } from "solid-js/store"
import { Dialog } from "@opencode-ai/ui/dialog"
import { Button } from "@opencode-ai/ui/button"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { metrics, operators, range, sessionLimits, valid, type Rule } from "@/utils/session-limits"
import "./session-schedule.css"

export function DialogSessionLimits(props: { sessionID: string }) {
  const language = useLanguage()
  const api = sessionLimits(useServerSDK()().client, props.sessionID, useSDK()().directory)
  const [state, set] = createStore({
    rules: [] as Rule[],
    ready: false,
    pending: false,
    error: false,
    dirty: false,
    saved: false,
  })
  const request = async (save = false) => {
    if (state.pending || (save && (!state.ready || !state.dirty || !state.rules.every(valid)))) return
    set({ pending: true, error: false, saved: false })
    await api(save ? unwrap(state.rules) : undefined).then(
      (rules) => set({ rules: [...rules], ready: true, dirty: false, saved: save }),
      () => set("error", true),
    )
    set("pending", false)
  }
  onMount(() => void request())
  const change = (rules: Rule[]) => set({ rules, dirty: true, saved: false })
  const add = () =>
    change([
      ...state.rules,
      {
        id: crypto.randomUUID(),
        field: "turns",
        op: "gte",
        value: 10,
        mode: "graceful",
        queue: true,
        scheduled: true,
        manual: false,
        paused: false,
        rearm: false,
      },
    ])
  return (
    <Dialog title={language.t("limits.title")} size="large">
      <form
        class="session-schedule-editor flex flex-col gap-4 px-6 pb-6 max-h-[75vh]"
        onSubmit={(event) => {
          event.preventDefault()
          void request(true)
        }}
      >
        <fieldset disabled={state.pending} class="min-w-0 overflow-y-auto flex flex-col gap-3">
          <Show when={state.ready && !state.rules.length}>
            <p class="text-text-weak">{language.t("limits.empty")}</p>
          </Show>
          <For each={state.rules}>
            {(rule, index) => (
              <LimitEditor
                rule={rule}
                remove={() => change(state.rules.filter((item) => item !== rule))}
                update={(patch) => {
                  set("rules", index(), patch)
                  set({ dirty: true, saved: false })
                }}
              />
            )}
          </For>
        </fieldset>
        <Show when={state.pending}>
          <p role="status">{language.t("common.loading")}</p>
        </Show>
        <Show when={state.error}>
          <p role="alert">{language.t("common.requestFailed")}</p>
        </Show>
        <Show when={state.saved}>
          <p role="status">{language.t("limits.saved")}</p>
        </Show>
        <div class="flex flex-wrap gap-2">
          <Button type="button" disabled={!state.ready || state.pending} onClick={add}>
            {language.t("limits.add")}
          </Button>
          <Button type="button" variant="ghost" disabled={state.dirty || state.pending} onClick={() => void request()}>
            {language.t("schedule.refresh")}
          </Button>
          <Button
            type="submit"
            class="ms-auto"
            variant="primary"
            disabled={!state.dirty || state.pending || !state.rules.every(valid)}
          >
            {language.t("common.save")}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

function LimitEditor(props: { rule: Rule; update: (patch: Partial<Rule>) => void; remove: () => void }) {
  const language = useLanguage()
  const rule = props.rule
  const date = (time: number) => {
    const seconds = (time - Date.now()) / 1000
    const unit =
      Math.abs(seconds) < 60
        ? "second"
        : Math.abs(seconds) < 3600
          ? "minute"
          : Math.abs(seconds) < 86400
            ? "hour"
            : "day"
    const count = Math.round(seconds / { second: 1, minute: 60, hour: 3600, day: 86400 }[unit])
    return language.t("limits.date", {
      absolute: new Date(time).toLocaleString(language.locale()),
      relative: new Intl.RelativeTimeFormat(language.locale()).format(count, unit),
    })
  }
  const metric = (field: Rule["field"]) =>
    props.update({
      field,
      op: field === "weekly" || field === "fiveHour" ? "lt" : "gte",
      value: field === "deadline" ? Date.now() + 3600000 : field === "weekly" || field === "fiveHour" ? 10 : 1,
      upper: undefined,
      time: field === "calendar" ? "09:00" : undefined,
      zone: field === "calendar" ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined,
      days: undefined,
      dates: undefined,
      rearm: false,
      current: undefined,
      unavailable: undefined,
      updated: undefined,
      triggered: undefined,
    })
  const bound = (key: "value" | "upper") => {
    const value = () => rule[key] ?? NaN
    const deadline = () => rule.field === "deadline"
    const display = () => {
      if (!Number.isFinite(value())) return ""
      if (!deadline()) return String(value())
      const local = value() - new Date(value()).getTimezoneOffset() * 60000
      return new Date(local).toISOString().slice(0, 16)
    }
    return (
      <label>
        {language.t(`limits.${key}`)}
        <input
          type={deadline() ? "datetime-local" : "number"}
          step="any"
          required
          value={display()}
          onInput={(event) =>
            props.update({
              [key]: deadline() ? Date.parse(event.currentTarget.value) : event.currentTarget.valueAsNumber,
            })
          }
        />
        <Show when={deadline() && Number.isFinite(value())}>
          <small>{date(value())}</small>
        </Show>
      </label>
    )
  }
  return (
    <section class="rounded-lg border border-border-weak-base p-3 flex flex-col gap-3">
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label>
          {language.t("limits.metric")}
          <select value={rule.field} onChange={(event) => metric(event.currentTarget.value as Rule["field"])}>
            <For each={metrics}>{(field) => <option value={field}>{language.t(`limits.${field}`)}</option>}</For>
          </select>
        </label>
        <label>
          {language.t("limits.mode")}
          <select
            value={rule.mode}
            onChange={(event) => props.update({ mode: event.currentTarget.value as Rule["mode"] })}
          >
            <option value="immediate">{language.t("limits.immediate")}</option>
            <option value="graceful">{language.t("limits.graceful")}</option>
          </select>
        </label>
        <Show when={rule.field !== "calendar"} fallback={<Calendar rule={rule} update={props.update} />}>
          <label>
            {language.t("limits.operator")}
            <select
              value={rule.op}
              onChange={(event) => {
                const op = event.currentTarget.value as Rule["op"]
                props.update({ op, upper: range(op) ? rule.upper : undefined })
              }}
            >
              <For each={operators}>{(op) => <option value={op}>{language.t(`limits.${op}`)}</option>}</For>
            </select>
          </label>
          {bound("value")}
          <Show when={rule.field === "deadline"}>
            <label>
              {language.t("limits.relative")}
              <input
                type="number"
                min="1"
                onChange={(event) => {
                  const minutes = event.currentTarget.valueAsNumber
                  if (minutes > 0) props.update({ value: Date.now() + minutes * 60000 })
                  event.currentTarget.value = ""
                }}
              />
            </label>
          </Show>
          <Show when={range(rule.op)}>{bound("upper")}</Show>
        </Show>
      </div>
      <Show when={!valid(rule)}>
        <p role="alert">{language.t(rule.field === "calendar" ? "limits.invalidCalendar" : "limits.invalid")}</p>
      </Show>
      <div class="flex flex-wrap gap-3">
        <For each={["queue", "scheduled", "manual"] as const}>
          {(key) => (
            <label class="schedule-check">
              <input
                type="checkbox"
                checked={rule[key]}
                onChange={(event) => props.update({ [key]: event.currentTarget.checked })}
              />
              {language.t(`limits.${key}`)}
            </label>
          )}
        </For>
        <Show when={rule.field === "weekly" || rule.field === "fiveHour" || rule.field === "calendar"}>
          <label class="schedule-check">
            <input
              type="checkbox"
              checked={rule.rearm}
              onChange={(event) => props.update({ rearm: event.currentTarget.checked })}
            />
            {language.t("limits.rearm")}
          </label>
        </Show>
      </div>
      <div class="text-text-weak text-12-regular">
        <Show when={rule.unavailable}>
          <p>{language.t("limits.unavailable")}</p>
        </Show>
        <Show
          when={
            !rule.unavailable && rule.current === undefined && (rule.field === "weekly" || rule.field === "fiveHour")
          }
        >
          <p>{language.t("limits.waiting")}</p>
        </Show>
        <Show when={rule.current !== undefined && !rule.unavailable}>
          <p>
            {language.t("limits.current", { value: rule.field === "deadline" ? date(rule.current!) : rule.current! })}
          </p>
        </Show>
        <Show when={rule.updated !== undefined}>
          <p>{language.t("limits.updated", { time: date(rule.updated!) })}</p>
        </Show>
        <Show when={rule.triggered !== undefined && !rule.paused}>
          <p>{language.t("limits.triggered", { time: date(rule.triggered!) })}</p>
        </Show>
        <Show when={rule.paused}>
          <p>{language.t("limits.pause")}</p>
        </Show>
      </div>
      <div class="flex justify-between gap-2">
        <label class="schedule-check">
          <input
            type="checkbox"
            checked={rule.paused}
            onChange={(event) => props.update({ paused: event.currentTarget.checked })}
          />
          {language.t("schedule.status.paused")}
        </label>
        <Button type="button" variant="ghost" onClick={props.remove}>
          {language.t("limits.remove")}
        </Button>
      </div>
    </section>
  )
}

function Calendar(props: { rule: Rule; update: (patch: Partial<Rule>) => void }) {
  const language = useLanguage()
  const rule = props.rule
  return (
    <>
      <label>
        {language.t("schedule.time")}
        <input
          type="time"
          required
          value={rule.time ?? ""}
          onInput={(event) => props.update({ time: event.currentTarget.value })}
        />
      </label>
      <label>
        {language.t("schedule.timeZone")}
        <input
          dir="ltr"
          required
          value={rule.zone ?? ""}
          onInput={(event) => props.update({ zone: event.currentTarget.value })}
        />
      </label>
      <label>
        {language.t("limits.dates")}
        <input
          dir="ltr"
          value={rule.dates?.join(", ") ?? ""}
          onInput={(event) => {
            const dates = event.currentTarget.value
            props.update({ dates: dates ? dates.split(",").map((date) => date.trim()) : undefined })
          }}
        />
      </label>
      <div class="flex flex-wrap gap-3 sm:col-span-2">
        <For each={[0, 1, 2, 3, 4, 5, 6] as const}>
          {(day) => (
            <label class="schedule-check">
              <input
                type="checkbox"
                checked={rule.days?.includes(day) ?? false}
                onChange={(event) => {
                  const days = rule.days ?? []
                  const next = event.currentTarget.checked ? [...days, day] : days.filter((item) => item !== day)
                  props.update({ days: next.length ? next : undefined })
                }}
              />
              {language.t(`schedule.day.${day}`)}
            </label>
          )}
        </For>
      </div>
    </>
  )
}
