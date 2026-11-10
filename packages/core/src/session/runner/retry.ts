export * as SessionRunnerRetry from "./retry.js"

import { AIError, isContextOverflowFailure, isRetryable } from "@opencode/ai/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionError } from "@opencode/schema/session-error"
import { Clock, Duration, Effect, Option, Random, Schema } from "effect"
import { Bus } from "../../bus.js"
import { ModelRetry } from "../../model-retry.js"
import type { PluginHooks } from "../../plugin/hooks.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import type { SessionRunner } from "./index.js"

export { isRetryable }

interface Input {
  readonly cause: AIError
  readonly error: SessionError.Error
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly hook: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  readonly retry: boolean
}

export interface Decision {
  readonly retry: true
  readonly attempt: number
  readonly delay: number
}

const TIMER_MAX = 2_147_483_647
const decodeQuota = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        type: Schema.Literal("usage_limit_reached"),
        resets_in_seconds: Schema.optionalKey(Schema.Unknown),
      }),
    }),
  ),
)

export const policy = (sessionID: SessionSchema.ID, options?: { readonly bounded: true }) =>
  Effect.gen(function* () {
    const bounded = options?.bounded ? yield* ModelRetry.policy : undefined
    let attempt = 1
    let timeouts = 0
    return (input: Input) =>
      Effect.gen(function* () {
        const throttled = input.cause.reason.http?.status === 429
        if (isContextOverflowFailure(input.cause)) return { retry: false as const }
        const next = bounded ? yield* bounded(input) : undefined
        if (bounded && !next) return { retry: false as const }
        if (input.cause.reason._tag === "Transport" && input.cause.reason.code === "Timeout") timeouts++
        // Count the whole chain, not just failures of the current category. Other model callers
        // retain ModelRetry's native ten-retry and paid one-shot policies.
        if ((!bounded && !throttled && attempt > 5) || timeouts > 3) return { retry: false as const }
        const delay = next?.delay ?? (yield* retryDelay(input.cause, attempt))
        attempt = next?.attempt ?? attempt + 1
        const event: PluginHooks.Domains["session"]["retry"] = {
          sessionID,
          agent: input.agent,
          model: input.model,
          error: input.error,
          attempt,
          decision: (next ? next.retry : throttled || input.retry) ? { retry: true, delay } : { retry: false },
        }
        yield* input.hook(event)
        if (!event.decision.retry) return event.decision
        const normalized =
          Number.isFinite(event.decision.delay) && event.decision.delay >= 0
            ? Math.min(bounded ? 900_000 : TIMER_MAX, event.decision.delay)
            : delay
        return { retry: true as const, attempt, delay: normalized }
      })
  })

export const make = (bus: Bus.Interface, sessionID: SessionSchema.ID, execution?: SessionRunner.Execution) =>
  Effect.gen(function* () {
    const decide = yield* policy(sessionID)
    const scheduled = (input: {
      readonly decision: Decision
      readonly assistantMessageID: SessionMessage.ID
      readonly error: SessionError.Error
    }) =>
      wait(
        input.decision.delay,
        execution,
        (at) =>
          bus
            .publish(SessionEvent.RetryScheduled, {
              sessionID,
              assistantMessageID: input.assistantMessageID,
              attempt: input.decision.attempt,
              at,
              error: input.error,
            })
            .pipe(Effect.asVoid),
        input.decision.attempt,
      )
    return { decide, wait: scheduled }
  })

/** Foreground compaction and model attempts share the captured owner's one absolute wait. */
export const wait = (
  delay: number,
  execution?: SessionRunner.Execution,
  publish: (at: number) => Effect.Effect<void> = () => Effect.void,
  attempt?: number,
) =>
  Effect.gen(function* () {
    const at = Math.ceil((yield* Clock.currentTimeMillis) + delay)
    yield* execution?.retry(at, attempt) ?? Effect.void
    yield* publish(at)
    const remaining = Math.max(0, at - (yield* Clock.currentTimeMillis))
    yield* execution?.wait ? execution.wait(remaining) : Effect.sleep(Duration.millis(remaining))
    yield* execution?.checkpoint ?? Effect.void
    yield* execution?.guard ?? Effect.void
    yield* execution?.retry(null) ?? Effect.void
  })

const nonnegative = (value: unknown) => {
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return undefined
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

const retryDelay = (cause: AIError, attempt: number) =>
  Effect.gen(function* () {
    const headers = Object.fromEntries(
      Object.entries(cause.reason.http?.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    )
    const quota = cause.reason.http?.status === 429 ? Option.getOrUndefined(decodeQuota(cause.reason.body)) : undefined
    if (quota) {
      const resets = [
        nonnegative(quota.error.resets_in_seconds),
        ...["primary", "secondary"].map((bucket) => {
          const used = nonnegative(headers[`x-codex-${bucket}-used-percent`])
          return used !== undefined && used >= 100
            ? nonnegative(headers[`x-codex-${bucket}-reset-after-seconds`])
            : undefined
        }),
      ].filter((value) => value !== undefined)
      if (resets.length > 0) return Math.min(TIMER_MAX, Math.ceil((Math.max(...resets) + 1) * 1000))
    }
    const millis = nonnegative(headers["retry-after-ms"])
    if (millis !== undefined) return Math.min(TIMER_MAX, millis)
    const seconds = nonnegative(headers["retry-after"])
    if (seconds !== undefined) return Math.min(TIMER_MAX, Math.ceil(seconds * 1000))
    const date = headers["retry-after"]
    // Date.parse also accepts bare negative/numeric garbage as calendar dates, not HTTP dates.
    if (date && /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(date.trim())) {
      const remaining = Date.parse(date) - (yield* Clock.currentTimeMillis)
      if (Number.isFinite(remaining) && remaining > 0) return Math.min(TIMER_MAX, Math.ceil(remaining))
    }
    // Stream-only native errors may already contain a typed hint with no HTTP response headers.
    if (!cause.reason.http && "retryAfterMs" in cause.reason && cause.reason.retryAfterMs !== undefined)
      return Math.min(TIMER_MAX, cause.reason.retryAfterMs)
    // Saturate the exponent before arithmetic: genuine 429 chains have no fixed count ceiling.
    return Math.min(30_000, Math.ceil(2000 * 2 ** Math.min(attempt - 1, 4) * (1 + 0.25 * (yield* Random.next))))
  })
