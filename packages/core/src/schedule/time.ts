export * as ScheduleTime from "./time.js"

import { Cron, DateTime, Option, Result } from "effect"
import { Schedule } from "@opencode/schema/schedule"

const HOUR = 3_600_000
const units = { minutes: 60_000, hours: HOUR, days: 24 * HOUR, weeks: 168 * HOUR }
const cronNext = Option.liftThrowable(Cron.next)
const OFFSET = /\d(?:z|[+-]\d{2}:?\d{2})$/i

export const parseAt = (input: string, zone: DateTime.TimeZone) =>
  Option.map(
    OFFSET.test(input) ? DateTime.make(input) : DateTime.makeZoned(input, { timeZone: zone, adjustForTimeZone: true }),
    DateTime.toEpochMillis,
  )

export function interval(when: Schedule.When) {
  if (when.type === "interval") return when.amount * units[when.unit]
  if (when.type === "every") return Option.getOrUndefined(Schedule.durationMillis(when.every))
  return undefined
}

const safe = (at: number) => Number.isSafeInteger(at) && Math.abs(at) <= 8_640_000_000_000_000

function expression(when: Schedule.When) {
  if (when.type === "cron") return when.cron
  if (when.type !== "calendar") return undefined
  const prefix = `${when.minute} ${when.hour}`
  switch (when.rule.type) {
    case "daily":
      return `${prefix} * * *`
    case "weekdays":
      return `${prefix} * * ${when.rule.days.join(",")}`
    case "monthday":
      return `${prefix} ${when.rule.day} * *`
    case "lastday":
      return `${prefix} 28-31 * *`
  }
}

/** Canonical cadence ignores presentation and immediate-first, which cannot change an existing grid. */
export function grid(when: Schedule.When, zone: DateTime.TimeZone | string) {
  const every = interval(when)
  if (every !== undefined) return { every }
  const source = expression(when)
  if (source === undefined) return when
  const parsed = Cron.parse(source, zone)
  if (Result.isFailure(parsed)) return when
  return {
    cron: Cron.format(parsed.success, { includeSeconds: true }),
    dayWildcard: source.trim().split(/\s+/).at(-3)?.startsWith("*"),
    weekdayWildcard: source.trim().split(/\s+/).at(-1)?.startsWith("*"),
    zone: typeof zone === "string" ? zone : DateTime.zoneToString(zone),
    lastday: when.type === "calendar" && when.rule.type === "lastday",
  }
}

/** Effect Cron owns date search; reject its shifted gap candidates rather than executing another wall time. */
function nextCron(when: Schedule.When, zone: DateTime.TimeZone | string, now: number) {
  const source = expression(when)
  if (source === undefined) return undefined
  const parsed = Cron.parse(source, zone)
  if (Result.isFailure(parsed)) return undefined
  let cursor = now
  for (;;) {
    const next = cronNext(parsed.success, new Date(cursor))
    if (Option.isNone(next)) return undefined
    const at = next.value.getTime()
    if (!safe(at)) return undefined
    if (at <= now) {
      cursor = at + HOUR
      continue
    }
    if (!Cron.match(parsed.success, next.value)) {
      cursor = at
      continue
    }
    if (when.type === "calendar" && when.rule.type === "lastday") {
      const parts = DateTime.toParts(DateTime.makeZonedUnsafe(at, { timeZone: zone }))
      if (parts.day !== new Date(Date.UTC(parts.year, parts.month, 0)).getUTCDate()) {
        cursor = at
        continue
      }
    }
    return at
  }
}

/** A repeating slot strictly after now, on the original grid. */
export function following(when: Schedule.When, zone: DateTime.TimeZone | string, anchor: number, now: number) {
  const every = interval(when)
  if (every !== undefined) {
    const next = anchor + (Math.floor((now - anchor) / every) + 1) * every
    return safe(next) ? next : undefined
  }
  return nextCron(when, zone, now)
}

export function first(
  when: Schedule.When,
  zone: DateTime.TimeZone,
  now: number,
  hasCheck = false,
): Result.Result<number, string> {
  const every = interval(when)
  if (every !== undefined) {
    if (every <= 0) return Result.fail(`Duration must be positive: ${when.type === "every" ? when.every : every}`)
    if (every < (hasCheck ? 15_000 : 60_000))
      return Result.fail(hasCheck ? "every must be at least 15 seconds" : "every must be at least 1 minute")
    if (!Number.isSafeInteger(every)) return Result.fail("Invalid or unsafe interval")
    if (when.type === "interval" && (!Number.isSafeInteger(when.amount) || when.amount < 1))
      return Result.fail("Invalid interval amount")
    const due = when.type === "interval" && when.immediate ? now : now + every
    return safe(due) ? Result.succeed(due) : Result.fail("Interval exceeds the supported date range")
  }
  if (when.type === "in") {
    const duration = Option.getOrUndefined(Schedule.durationMillis(when.in))
    if (duration === undefined) return Result.fail(`Invalid duration: ${when.in}`)
    if (duration <= 0) return Result.fail(`Duration must be positive: ${when.in}`)
    return duration !== undefined && duration > 0 && safe(now + duration)
      ? Result.succeed(now + duration)
      : Result.fail("Invalid or unsafe duration")
  }
  if (when.type === "at") {
    const at = parseAt(when.at, zone)
    return Option.isSome(at) && at.value > now
      ? Result.succeed(at.value)
      : Result.fail(`Invalid or past time: ${when.at}`)
  }
  if (when.type === "cron" && when.cron.trim().split(/\s+/).length !== 5)
    return Result.fail("cron requires exactly five fields")
  const next = nextCron(when, zone, now)
  return next === undefined ? Result.fail("Schedule never fires or has invalid timing") : Result.succeed(next)
}

export function preview(
  when: Schedule.When,
  zone: DateTime.TimeZone,
  from: number,
  anchor = from,
  count = 5,
  conditional = false,
): Result.Result<number[], string> {
  const firstSlot = first(when, zone, anchor, conditional)
  if (Result.isFailure(firstSlot)) return Result.fail(firstSlot.failure)
  const items: number[] = []
  let next: number | undefined = firstSlot.success >= from ? firstSlot.success : following(when, zone, anchor, from)
  while (next !== undefined && items.length < count) {
    items.push(next)
    next = following(when, zone, anchor, next)
  }
  return Result.succeed(items)
}
