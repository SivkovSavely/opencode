import type { ToolState } from "@opencode-ai/sdk/v2"
import type { UiI18n } from "@opencode-ai/ui/context/i18n"

const formatters = new Map<string, Intl.DateTimeFormat>()

export function formatTimestamp(timestamp: number | undefined, locale?: string) {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return ""

  const key = locale || "default"
  let formatter = formatters.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale || undefined, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
    formatters.set(key, formatter)
  }

  const parts = new Map(formatter.formatToParts(timestamp).map((part) => [part.type, part.value]))
  const hour = parts.get("hour")
  const minute = parts.get("minute")
  const second = parts.get("second")
  if (!hour || !minute || !second) return ""
  return `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}:${second.padStart(2, "0")}`
}

export function formatToolTimestamp(state: ToolState, locale?: string) {
  if (!("time" in state) || !state.time || typeof state.time.start !== "number") return ""
  return formatTimestamp(state.time.start, locale)
}

export function formatResponseDate(timestamp: number, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "2-digit",
    year: "numeric",
  }).format(timestamp)
}

export function formatDurationDetails(ms: number, numfmt: Intl.NumberFormat, t: UiI18n["t"]) {
  const seconds = Math.floor(ms / 1000)
  const days = Math.floor(seconds / 86_400)
  return t(days ? "ui.message.duration.detailsWithDays" : "ui.message.duration.details", {
    days: numfmt.format(days),
    hours: numfmt.format(Math.floor(seconds / 3600) % 24),
    minutes: numfmt.format(Math.floor(seconds / 60) % 60),
    seconds: numfmt.format(seconds % 60),
  })
}
