import { Option, Schema } from "effect"
import { Schedule } from "@opencode/schema/schedule"
import { createStore } from "solid-js/store"
import { isScheduleNotFoundError, isSessionNotFoundError, isLocationNotFoundError } from "../promise/index"
import type {
  OpenCodeClient,
  ScheduleInfo,
  ScheduleHistory,
  ScheduleWhen,
  ScheduleSessionState,
  ScheduleMissed,
} from "../promise/index"

export type ScheduleDraft = ReturnType<typeof scheduleDraft>
export function scheduleDraft(row?: ScheduleInfo) {
  const when = row?.when
  return {
    name: row?.name ?? "",
    prompt: row?.action.prompt ?? "",
    kind:
      when?.type === "interval"
        ? "interval"
        : when?.type === "cron"
          ? "cron"
          : when?.type === "calendar"
            ? when.rule.type
            : row
              ? "preserve"
              : "interval",
    amount: when?.type === "interval" ? String(when.amount) : "15",
    unit: when?.type === "interval" ? when.unit : ("minutes" as "minutes" | "hours" | "days" | "weeks"),
    immediate: when?.type === "interval" ? when.immediate : false,
    time:
      when?.type === "calendar"
        ? `${String(when.hour).padStart(2, "0")}:${String(when.minute).padStart(2, "0")}`
        : "09:00",
    days: when?.type === "calendar" && when.rule.type === "weekdays" ? when.rule.days.join(",") : "1,2,3,4,5",
    day: when?.type === "calendar" && when.rule.type === "monthday" ? String(when.rule.day) : "1",
    cron: when?.type === "cron" ? when.cron : "0 9 * * *",
    tz: row?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    sessionState: row?.sessionState ?? ("always" as ScheduleSessionState),
    missed: row?.missed ?? ("latest" as ScheduleMissed),
    deferUntilIdle: row?.deferUntilIdle ?? false,
    limit: row?.limit === undefined ? "" : String(row.limit),
  }
}

export function scheduleWhen(draft: ScheduleDraft): ScheduleWhen | undefined {
  if (draft.kind === "preserve") return
  if (draft.kind === "interval")
    return Schema.decodeUnknownSync(Schema.toEncoded(Schedule.Interval))({
      type: "interval",
      amount: Number(draft.amount),
      unit: draft.unit,
      immediate: draft.immediate,
      tz: draft.tz,
    })
  if (draft.kind === "cron") return { type: "cron", cron: draft.cron, tz: draft.tz }
  if (draft.kind === "weekdays" && draft.days.split(",").some((day) => !day.trim()))
    throw new Error("Weekdays must not contain empty entries")
  if (draft.time.length !== 5 || !/^\d{2}:\d{2}$/.test(draft.time)) throw new Error("Local time must use HH:MM")
  const [hour, minute] = draft.time.split(":").map(Number)
  const result = Schema.decodeUnknownSync(Schema.toEncoded(Schedule.Calendar))({
    type: "calendar",
    hour,
    minute,
    tz: draft.tz,
    rule:
      draft.kind === "weekdays"
        ? { type: "weekdays", days: draft.days.split(",").map(Number) }
        : draft.kind === "monthday"
          ? { type: "monthday", day: Number(draft.day) }
          : { type: draft.kind },
  })
  return {
    ...result,
    rule: result.rule.type === "weekdays" ? { ...result.rule, days: [...result.rule.days] } : result.rule,
  }
}

export function createScheduleManager(
  api: () => OpenCodeClient,
  scope: () => { sessionID: string; projectID: string; directory: string; workspaceID?: string },
) {
  const [state, set] = createStore({
    rows: [] as ScheduleInfo[],
    history: { items: [] } as ScheduleHistory,
    historyID: "",
    preview: [] as number[],
    pending: false,
    ready: false,
    error: "",
    unsupported: false,
  })
  let disposed = false
  let generation = 0
  let previewGeneration = 0
  let historyGeneration = 0
  let loadGeneration = 0
  let errorOwner: "load" | "action" | undefined
  let readyOwner: ReturnType<typeof owner> | undefined
  const owner = () => ({ api: api(), key: JSON.stringify(scope()), generation })
  const current = (captured: ReturnType<typeof owner>) =>
    !disposed &&
    captured.api === api() &&
    captured.key === JSON.stringify(scope()) &&
    captured.generation === generation
  const info = (value: ScheduleInfo): ScheduleInfo => {
    try {
      Schema.decodeUnknownSync(Schema.toEncoded(Schedule.Info))(value)
      return value
    } catch {
      throw new Error("ScheduleContractUnsupported")
    }
  }
  const fail = (error: unknown, source: "load" | "action" = "action") => {
    if (source === "load" && errorOwner === "action") return
    const message = error instanceof Error ? error.message || error.name : String(error)
    const resource = isScheduleNotFoundError(error) || isSessionNotFoundError(error) || isLocationNotFoundError(error)
    const unsupported =
      !resource &&
      (message === "ScheduleContractUnsupported" ||
        /404|403|501|not found|not enabled|experimental.schedules|unmocked/i.test(message))
    errorOwner = source
    set({ error: message, unsupported })
  }
  async function request(run: (client: OpenCodeClient, placement: ReturnType<typeof scope>) => Promise<void>) {
    if (state.pending || disposed) return false
    if (!readyOwner || !current(readyOwner)) {
      set("ready", false)
      return false
    }
    const captured = owner()
    const placement = { ...scope() }
    errorOwner = undefined
    set({ pending: true, error: "", unsupported: false })
    try {
      await run(captured.api, placement)
      return current(captured)
    } catch (error) {
      if (current(captured)) fail(error)
      return false
    } finally {
      if (current(captured)) set("pending", false)
    }
  }
  async function load() {
    const captured = owner()
    const placement = { ...scope() }
    const attempt = ++loadGeneration
    set("ready", false)
    try {
      const result = await captured.api.experimental.automation.recurring.list({ sessionID: placement.sessionID })
      if (!Array.isArray(result)) throw new Error("ScheduleContractUnsupported")
      const rows = result.map(info)
      // An empty legacy list proves no required policy contract. Probe the harmless shared preview endpoint too.
      const preview = await captured.api.experimental.automation.recurring.preview({
        sessionID: placement.sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: false, tz: "UTC" },
        count: 1,
      })
      if (
        !Array.isArray(preview) ||
        !preview.length ||
        !preview.every((value) => typeof value === "number" && Number.isFinite(value))
      )
        throw new Error("ScheduleContractUnsupported")
      if (current(captured) && attempt === loadGeneration) {
        readyOwner = captured
        set({ rows, ready: true })
        if (errorOwner !== "action") {
          errorOwner = undefined
          set({ error: "", unsupported: false })
        }
      }
    } catch (error) {
      if (current(captured) && attempt === loadGeneration) fail(error, "load")
    }
  }
  return {
    state,
    load,
    reset() {
      generation++
      previewGeneration++
      historyGeneration++
      errorOwner = undefined
      set({
        rows: [],
        history: { items: [] },
        historyID: "",
        preview: [],
        pending: false,
        ready: false,
        error: "",
        unsupported: false,
      })
    },
    dispose() {
      disposed = true
      generation++
    },
    async preview(draft: ScheduleDraft, row?: ScheduleInfo) {
      const captured = owner()
      const attempt = ++previewGeneration
      set("preview", [])
      try {
        const when = scheduleWhen(draft) ?? row?.when
        if (!when) return
        const unchanged =
          when.type === "interval" && row?.when.type === "interval"
            ? Option.getOrUndefined(Schedule.durationMillis(`${when.amount} ${when.unit}`)) ===
              Option.getOrUndefined(Schedule.durationMillis(`${row.when.amount} ${row.when.unit}`))
            : JSON.stringify(when) === JSON.stringify(row?.when)
        const values = await captured.api.experimental.automation.recurring.preview({
          sessionID: scope().sessionID,
          when,
          conditional: row?.if !== undefined || row?.until !== undefined ? true : undefined,
          anchor: unchanged ? row?.anchor : undefined,
          count: 5,
        })
        const checked = Schema.decodeUnknownSync(Schema.Array(Schema.Number))(values)
        if (current(captured) && attempt === previewGeneration) set("preview", [...checked])
      } catch (error) {
        if (current(captured) && attempt === previewGeneration) fail(error)
      }
    },
    invalidatePreview() {
      previewGeneration++
      set("preview", [])
    },
    async save(draft: ScheduleDraft, row?: ScheduleInfo) {
      if (!state.ready) return false
      const captured = owner()
      const accepted: { value?: ScheduleInfo } = {}
      const saved = await request(async (client, placement) => {
        const limit =
          draft.limit.trim() === "" ? undefined : Schema.decodeUnknownSync(Schedule.DeliveryLimit)(Number(draft.limit))
        const when = scheduleWhen(draft)
        const policy = {
          sessionState: draft.sessionState,
          missed: draft.missed,
          deferUntilIdle: draft.sessionState === "idle" && draft.deferUntilIdle,
          name: draft.name,
          limit,
        }
        if (!draft.prompt.trim()) throw new Error("Prompt is required")
        const result = row
          ? await client.experimental.automation.recurring.update({
              scheduleID: row.id,
              ...policy,
              limit: limit ?? null,
              revision: row.revision,
              action: { type: "prompt", prompt: draft.prompt },
              ...(JSON.stringify(when) === JSON.stringify(row.when) ? {} : { when }),
            })
          : await client.experimental.automation.recurring.create({
              sessionID: placement.sessionID,
              ...policy,
              when,
              prompt: draft.prompt,
            })
        const receipt = info(result)
        if (receipt.sessionID !== placement.sessionID || (row && receipt.id !== row.id))
          throw new Error("ScheduleContractUnsupported")
        accepted.value = receipt
      })
      if (saved && current(captured)) await load()
      return saved && current(captured) ? accepted.value : false
    },
    async transition(row: ScheduleInfo, action: "pause" | "resume" | "delete") {
      if (!state.ready) return false
      const captured = owner()
      const saved = await request(async (client) => {
        if (action === "delete") {
          await client.experimental.automation.recurring.delete({ scheduleID: row.id })
          return
        }
        const result = info(await client.experimental.automation.recurring[action]({ scheduleID: row.id }))
        if (result.id !== row.id) throw new Error("ScheduleContractUnsupported")
      })
      if (saved && current(captured)) await load()
      return saved && current(captured)
    },
    async history(id: string, more = false) {
      const captured = owner()
      const attempt = ++historyGeneration
      const before = more && state.historyID === id ? state.history.next : undefined
      if (!more) set({ historyID: id, history: { items: [] } })
      try {
        const result = await captured.api.experimental.automation.recurring.history({
          ...scope(),
          scheduleID: id,
          before,
          limit: 20,
        })
        Schema.decodeUnknownSync(Schema.toEncoded(Schedule.History))(result)
        if (current(captured) && attempt === historyGeneration)
          set({
            historyID: id,
            history: { items: more ? [...state.history.items, ...result.items] : [...result.items], next: result.next },
          })
      } catch (error) {
        if (current(captured) && attempt === historyGeneration) fail(error)
      }
    },
  }
}
