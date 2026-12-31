export * as SessionRunnerRetry from "./retry.js"

import { AIError } from "@opencode/ai/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionError } from "@opencode/schema/session-error"
import { Clock, Context, Deferred, Duration, Effect } from "effect"
import { Bus } from "../../bus.js"
import { ModelRetry } from "../../model-retry.js"
import type { PluginHooks } from "../../plugin/hooks.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { quotaFields } from "./quota.js"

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

export const policy = (sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const decide = yield* ModelRetry.policy
    return (input: Input) =>
      Effect.gen(function* () {
        const next = yield* decide(input)
        if (!next) return { retry: false as const }
        const event: PluginHooks.Domains["session"]["retry"] = {
          sessionID,
          agent: input.agent,
          model: input.model,
          error: input.error,
          attempt: next.attempt,
          ...quotaFields(input.cause.reason.http),
          decision: next.retry ? { retry: true, delay: next.delay } : { retry: false },
        }
        yield* input.hook(event)
        if (!event.decision.retry) return event.decision
        const normalized =
          Number.isFinite(event.decision.delay) && event.decision.delay >= 0
            ? Math.ceil(event.decision.delay)
            : next.delay
        return { retry: true as const, attempt: next.attempt, delay: normalized }
      })
  })

type Scheduled = { readonly attempt: number; readonly at: number }

export function registry() {
  const pending = new Map<SessionSchema.ID, Scheduled & { wake: Deferred.Deferred<void> }>()
  return {
    pending,
    retryNow: Effect.fn("SessionExecution.retryNow")(function* (sessionID: SessionSchema.ID, input: Scheduled) {
      const now = yield* Clock.currentTimeMillis
      const current = pending.get(sessionID)
      if (!current || current.attempt !== input.attempt || current.at !== input.at || now >= current.at) return false
      return yield* Deferred.succeed(current.wake, undefined)
    }),
  }
}

export const Current = Context.Reference<ReturnType<typeof registry> | undefined>("@opencode/SessionRunnerRetry", {
  defaultValue: () => undefined,
})

export const delay = Effect.fnUntraced(function* (
  sessionID: SessionSchema.ID,
  retry: Scheduled,
  publish: Effect.Effect<unknown>,
) {
  const retries = yield* Current
  const sleep = Effect.gen(function* () {
    const remaining = Math.max(0, retry.at - (yield* Clock.currentTimeMillis))
    yield* Effect.sleep(Duration.millis(remaining))
  })
  if (!retries) return yield* Effect.andThen(publish, sleep)
  const current = { ...retry, wake: yield* Deferred.make<void>() }
  yield* Effect.acquireUseRelease(
    Effect.sync(() => retries.pending.set(sessionID, current)),
    () => Effect.andThen(publish, Effect.raceFirst(sleep, Deferred.await(current.wake))),
    () =>
      Effect.sync(() => {
        if (retries.pending.get(sessionID) === current) retries.pending.delete(sessionID)
      }),
  )
})

export const make = (bus: Bus.Interface, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const decide = yield* policy(sessionID)
    const wait = (input: {
      readonly decision: Decision
      readonly assistantMessageID: SessionMessage.ID
      readonly error: SessionError.Error
    }) =>
      Effect.gen(function* () {
        const scheduled = yield* Clock.currentTimeMillis
        const retry = { attempt: input.decision.attempt, at: scheduled + input.decision.delay }
        const publish = bus.publish(SessionEvent.RetryScheduled, {
          sessionID,
          assistantMessageID: input.assistantMessageID,
          ...retry,
          error: input.error,
        })
        yield* delay(sessionID, retry, publish)
      })
    return { decide, wait }
  })
