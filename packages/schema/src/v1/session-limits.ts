export * as SessionLimitsV1 from "./session-limits"

import { Schema } from "effect"
import { optional } from "../schema"

const zone = Schema.String.check(
  Schema.makeFilter(
    (timeZone) => {
      if (/^[+-]/.test(timeZone)) return false
      try {
        new Intl.DateTimeFormat("en", { timeZone })
        return true
      } catch {
        return false
      }
    },
    { message: "Expected an IANA time zone" },
  ),
)
const date = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter((value) => {
    const parsed = new Date(value)
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value)
  }),
)

export const Rule = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/\S/)),
  field: Schema.Literals([
    "weekly",
    "fiveHour",
    "context",
    "contextTokens",
    "deadline",
    "calendar",
    "activeMinutes",
    "cost",
    "tokens",
    "turns",
    "tools",
    "messages",
  ]),
  op: Schema.Literals(["lt", "lte", "eq", "ne", "gte", "gt", "inside", "outside", "between", "beyond"]).annotate({
    description:
      "inside includes both endpoints; between excludes both. outside and beyond are their respective complements.",
  }),
  value: Schema.Finite.annotate({ description: "Deadline in epoch milliseconds, active time in minutes." }),
  upper: optional(Schema.Finite),
  time: optional(Schema.String.check(Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/))),
  zone: optional(zone),
  days: optional(Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })))),
  dates: optional(Schema.Array(date)),
  mode: Schema.Literals(["immediate", "graceful"]),
  queue: Schema.Boolean,
  scheduled: Schema.Boolean,
  manual: Schema.Boolean.annotate({ description: "Block manual prompts when triggered." }),
  paused: Schema.Boolean,
  rearm: Schema.Boolean.annotate({ description: "Release at quota reset or on the next calendar day." }),
  triggered: optional(Schema.Finite),
  current: optional(Schema.Finite),
  updated: optional(Schema.Finite),
  unavailable: optional(Schema.Boolean),
})
  .check(
    Schema.makeFilter((rule) => {
      if (rule.field === "calendar" && (!rule.time || !rule.zone)) return "Calendar rules require time and zone"
      if (
        ["inside", "outside", "between", "beyond"].includes(rule.op) &&
        (rule.upper === undefined || rule.upper < rule.value)
      )
        return "Range rules require an upper bound at least as large as value"
      return true
    }),
  )
  .annotate({ identifier: "SessionLimitsV1.Rule" })
export interface Rule extends Schema.Schema.Type<typeof Rule> {}

export const Info = Schema.Struct({
  rules: Schema.Array(Rule).check(
    Schema.makeFilter((rules) => new Set(rules.map((rule) => rule.id)).size === rules.length || "Duplicate rule ID"),
  ),
}).annotate({ identifier: "SessionLimitsV1.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}
