import { describe, expect, test } from "bun:test"
import type { ToolState } from "@opencode-ai/sdk/v2"
import { dict } from "@opencode-ai/ui/i18n/en"
import type { UiI18n } from "@opencode-ai/ui/context/i18n"
import { formatResponseDate, formatDurationDetails, formatTimestamp, formatToolTimestamp } from "./timestamp"

const time = new Date(2026, 0, 2, 19, 44, 37).getTime()

test("formats the local calendar date with the weekday and a two-digit day", () => {
  expect(formatResponseDate(time, "en-US")).toBe("Fri, Jan 02, 2026")
})

const translate: UiI18n["t"] = (key, values) => dict[key].replace(/{{(\w+)}}/g, (_, name) => String(values?.[name]))

test.each([
  [0, "0 hours, 0 minutes, 0 seconds"],
  [15_814_000, "4 hours, 23 minutes, 34 seconds"],
  [86_399_999, "23 hours, 59 minutes, 59 seconds"],
  [86_400_000, "1 days, 0 hours, 0 minutes, 0 seconds"],
  [95_996_000, "1 days, 2 hours, 39 minutes, 56 seconds"],
])("formats the hover breakdown for %i milliseconds", (ms, expected) => {
  expect(formatDurationDetails(ms, new Intl.NumberFormat("en-US"), translate)).toBe(expected)
})

describe("formatTimestamp", () => {
  test("formats local time with seconds and a 24-hour clock", () => {
    expect(formatTimestamp(time, "en-US")).toBe("19:44:37")
  })

  test("does not format a missing timestamp", () => {
    expect(formatTimestamp(undefined, "en-US")).toBe("")
  })
})

describe("formatToolTimestamp", () => {
  test.each(["running", "completed", "error"] as const)("uses the %s tool start time", (status) => {
    const state = {
      status,
      time: { start: time },
    } as ToolState
    expect(formatToolTimestamp(state, "en-US")).toBe("19:44:37")
  })

  test("does not fabricate a timestamp when the tool has no start time", () => {
    expect(formatToolTimestamp({ status: "pending" } as ToolState, "en-US")).toBe("")
    expect(formatToolTimestamp({ status: "running", time: {} } as ToolState, "en-US")).toBe("")
  })
})
