import { describe, expect, test } from "bun:test"
import {
  AIError,
  HttpContext,
  InvalidRequestError,
  ProviderInternalError,
  TimeoutError,
  TransportError,
} from "@opencode/ai/effect"
import { RequestExecutor } from "@opencode/ai/route"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/core/provider"
import { ModelRetry } from "@opencode/core/model-retry"
import type { PluginHooks } from "@opencode/core/plugin/hooks"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Clock, Duration, Effect, Layer, Random } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.succeed(Random.Random, { nextIntUnsafe: () => 0, nextDoubleUnsafe: () => 0 }))

const timeout = new AIError({
  reason: new TransportError({ message: "Timed out", transport: "http", operation: "request", code: "Timeout" }),
})
const internal = new AIError({ reason: new ProviderInternalError({ message: "internal" }) })
const dnsFailure = new AIError({
  reason: new TransportError({
    message: "getaddrinfo ENOTFOUND opencode.ai",
    transport: "http",
    operation: "request",
    code: "ENOTFOUND",
    url: "https://opencode.ai/zen/v1/responses",
  }),
})
const refused = new AIError({
  reason: new TransportError({
    message: "Unable to connect",
    transport: "http",
    operation: "request",
    code: "ECONNREFUSED",
  }),
})
const http = (options: { status?: number; body?: unknown; headers?: Record<string, string>; message?: string } = {}) =>
  RequestExecutor.httpFailure({
    url: "https://provider.test/chat",
    status: options.status ?? 429,
    message: options.message ?? "Please wait",
    responseHeaders: options.headers,
    responseBody: options.body === undefined ? undefined : JSON.stringify(options.body),
  })

const input = (cause: AIError) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
  hook: () => Effect.void,
  retry: SessionRunnerRetry.isRetryable(cause),
})

// Decisions for `count` consecutive failures of the same cause within one step.
const decisions = (cause: AIError, count: number) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: boolean[] = []
    for (let i = 0; i < count; i++) results.push((yield* policy(input(cause))).retry)
    return results
  })

const decision = (cause: AIError, attempt = 1) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_delay"))
    for (let i = 1; i < attempt; i++) yield* policy(input(http()))
    return yield* policy(input(cause))
  })

describe("SessionRunnerRetry.policy", () => {
  it.effect("stops retrying transport timeouts after three attempts", () =>
    Effect.gen(function* () {
      expect(yield* decisions(timeout, 4)).toEqual([true, true, true, false])
    }),
  )

  it.effect("allows five additional retries for other transient failures", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 6)).toEqual([true, true, true, true, true, false])
      expect(yield* decisions(http({ status: 500 }), 6)).toEqual([true, true, true, true, true, false])
    }),
  )

  it.effect("keeps genuine 429s eligible beyond ten despite a native retry veto", () =>
    Effect.gen(function* () {
      const cause = http({ headers: { "x-should-retry": "false" }, body: { error: { type: "usage_limit_reached" } } })
      expect(SessionRunnerRetry.isRetryable(cause)).toBe(false)
      expect(yield* decisions(cause, 12)).toEqual(Array(12).fill(true))
    }),
  )

  it.effect("does not reset the ordinary budget after many genuine 429s", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_mixed"))
      for (let i = 0; i < 12; i++) expect((yield* policy(input(http()))).retry).toBe(true)
      expect((yield* policy(input(internal))).retry).toBe(false)
    }),
  )

  it.effect("keeps message-only throttles finite", () =>
    Effect.gen(function* () {
      const cause = RequestExecutor.httpFailure({ message: "429 rate limit exceeded" })
      expect(cause.reason.http).toBeUndefined()
      expect(yield* decisions(cause, 6)).toEqual([true, true, true, true, true, false])
    }),
  )

  for (const cause of [
    http({ status: 401, message: "Invalid credentials" }),
    http({ status: 400, message: "Invalid request" }),
    new AIError({ reason: new InvalidRequestError({ message: "Too long", classification: "context-overflow" }) }),
    new AIError({ reason: new TimeoutError({ message: "Overall deadline elapsed", timeoutMs: 1000 }) }),
  ])
    it.effect(`does not automatically retry ${cause.reason._tag}: ${cause.message}`, () =>
      Effect.gen(function* () {
        expect((yield* decision(cause)).retry).toBe(false)
      }),
    )

  it.effect("does not let an always-retry hook extend ordinary or timeout exhaustion", () =>
    Effect.gen(function* () {
      for (const [cause, count] of [
        [internal, 5],
        [timeout, 3],
      ] as const) {
        const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_hook_budget"))
        let hooks = 0
        const request = {
          ...input(cause),
          hook: (event: PluginHooks.Domains["session"]["retry"]) =>
            Effect.sync(() => {
              hooks++
              event.decision = { retry: true, delay: 0 }
            }),
        }
        for (let i = 0; i < count; i++) expect((yield* policy(request)).retry).toBe(true)
        expect((yield* policy(request)).retry).toBe(false)
        expect(hooks).toBe(count)
      }
    }),
  )

  it.effect("leaves the shared buffered policy at ten retries and transport timeouts at three", () =>
    Effect.gen(function* () {
      for (const [cause, count] of [
        [http(), 10],
        [timeout, 3],
      ] as const) {
        const policy = yield* ModelRetry.policy
        for (let i = 0; i < count; i++) expect((yield* policy({ cause, retry: true }))?.retry).toBe(true)
        expect((yield* policy({ cause, retry: true }))?.retry ?? false).toBe(false)
      }
    }),
  )

  it.effect("bounds capability-limited compaction policy at native ten and fifteen minutes even after a hook", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_unowned_compaction"), {
        bounded: true,
      })
      const request = {
        ...input(http({ headers: { "retry-after": "604800" } })),
        hook: (event: PluginHooks.Domains["session"]["retry"]) =>
          Effect.sync(() => {
            event.decision = { retry: true, delay: 604_801_000 }
          }),
      }
      for (let index = 0; index < 10; index++)
        expect(yield* policy(request)).toEqual({ retry: true, attempt: index + 2, delay: 900_000 })
      expect(yield* policy(request)).toEqual({ retry: false })
    }),
  )
})

describe("session retry delay selection through native HTTP normalization", () => {
  const cases: Array<Parameters<typeof http>[0] & { name: string; delay: number }> = [
    { name: "body reset", body: { error: { type: "usage_limit_reached", resets_in_seconds: 1436 } }, delay: 1_437_000 },
    {
      name: "exhausted primary exceeds body",
      body: { error: { type: "usage_limit_reached", resets_in_seconds: 1436 } },
      headers: { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-after-seconds": "1437" },
      delay: 1_438_000,
    },
    {
      name: "largest exhausted secondary wins over shorter headers",
      body: { error: { type: "usage_limit_reached", resets_in_seconds: 1436 } },
      headers: {
        "X-Codex-Primary-Used-Percent": "100",
        "X-Codex-Primary-Reset-After-Seconds": "1437",
        "X-Codex-Secondary-Used-Percent": "101",
        "X-Codex-Secondary-Reset-After-Seconds": "604800",
        "Retry-After-Ms": "15",
      },
      delay: 604_801_000,
    },
    {
      name: "unexhausted secondary ignored",
      body: { error: { type: "usage_limit_reached", resets_in_seconds: "1436" } },
      headers: { "x-codex-secondary-used-percent": "80", "x-codex-secondary-reset-after-seconds": "604800" },
      delay: 1_437_000,
    },
    {
      name: "malformed bucket does not discard body",
      body: { error: { type: "usage_limit_reached", resets_in_seconds: 1436 } },
      headers: { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-after-seconds": "1437oops" },
      delay: 1_437_000,
    },
    {
      name: "malformed body reset does not discard bucket",
      body: { error: { type: "usage_limit_reached", resets_in_seconds: false } },
      headers: { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-after-seconds": "1437" },
      delay: 1_438_000,
    },
    {
      name: "header-only metadata does not activate quota timing",
      headers: { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-after-seconds": "604800" },
      delay: 16_000,
    },
    {
      name: "unrelated body type does not activate quota timing",
      body: { error: { type: "rate_limit", resets_in_seconds: 604800 } },
      headers: { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-after-seconds": "604800" },
      delay: 16_000,
    },
    {
      name: "non-429 body does not activate quota timing",
      status: 500,
      body: { error: { type: "usage_limit_reached", resets_in_seconds: 604800 } },
      delay: 16_000,
    },
    {
      name: "short milliseconds win over fallback and seconds",
      headers: { "Retry-After-Ms": "1500", "Retry-After": "9" },
      delay: 1500,
    },
    { name: "fractional milliseconds are not rounded", headers: { "retry-after-ms": "1.25" }, delay: 1.25 },
    { name: "fractional seconds ceil once", headers: { "retry-after": "1.0001" }, delay: 1001 },
    {
      name: "invalid milliseconds allow valid seconds",
      headers: { "retry-after-ms": "-1", "retry-after": "2" },
      delay: 2000,
    },
    { name: "ordinary zero", headers: { "retry-after-ms": "0" }, delay: 0 },
    { name: "quota zero", body: { error: { type: "usage_limit_reached", resets_in_seconds: 0 } }, delay: 1000 },
    { name: "long ordinary hint", headers: { "retry-after": "604800" }, delay: 604_800_000 },
    { name: "timer cap", headers: { "retry-after-ms": "9000000000" }, delay: 2_147_483_647 },
    { name: "huge finite seconds stay bounded", headers: { "retry-after": "1e308" }, delay: 2_147_483_647 },
    {
      name: "quota beyond timer cap",
      body: { error: { type: "usage_limit_reached", resets_in_seconds: 3_000_000 } },
      delay: 2_147_483_647,
    },
  ]
  for (const entry of cases)
    it.effect(entry.name, () =>
      Effect.gen(function* () {
        expect(yield* decision(http(entry), 4)).toMatchObject({ retry: true, attempt: 5, delay: entry.delay })
      }),
    )

  for (const value of ["", " ", "null", "true", "false", "-1", "NaN", "Infinity", "1e309", "1500ms", "12 seconds"])
    for (const header of ["retry-after-ms", "retry-after"])
      it.effect(`ignores malformed ${header}=${JSON.stringify(value)}`, () =>
        Effect.gen(function* () {
          expect(yield* decision(http({ headers: { [header]: value } }))).toMatchObject({ delay: 2000 })
        }),
      )

  for (const value of [null, true, false, "", " ", -1, "Infinity", "1e309", "1436seconds"])
    it.effect(`ignores malformed body reset ${JSON.stringify(value)} independently`, () =>
      Effect.gen(function* () {
        expect(
          yield* decision(http({ body: { error: { type: "usage_limit_reached", resets_in_seconds: value } } })),
        ).toMatchObject({ delay: 2000 })
      }),
    )

  it.effect("uses future HTTP dates on the caller clock and ignores past or malformed dates", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 10, 10))
      for (const [value, delay] of [
        ["Tue, 10 Nov 2026 00:00:09 GMT", 9000],
        ["Mon, 09 Nov 2026 00:00:00 GMT", 2000],
        ["not an HTTP date", 2000],
      ] as const)
        expect(yield* decision(http({ headers: { "retry-after": value } }))).toMatchObject({ delay })
      yield* TestClock.adjust(4000)
      expect(yield* decision(http({ headers: { "retry-after": "Tue, 10 Nov 2026 00:00:09 GMT" } }))).toMatchObject({
        delay: 5000,
      })
    }),
  )

  it.effect("ignores malformed JSON quota metadata without discarding ordinary retry headers", () =>
    Effect.gen(function* () {
      expect(
        yield* decision(
          RequestExecutor.httpFailure({
            message: "Malformed quota envelope",
            url: "https://provider.test/chat",
            status: 429,
            responseBody: '{"error":{"type":"usage_limit_reached",',
            responseHeaders: {
              "x-codex-primary-used-percent": "100",
              "x-codex-primary-reset-after-seconds": "604800",
              "retry-after-ms": "15",
            },
          }),
        ),
      ).toMatchObject({ delay: 15 })
    }),
  )

  it.effect("bounds positive-jitter fallback even at very large chain counts", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_large_attempt"))
      const first = yield* Effect.forEach(Array.from({ length: 6 }), () => policy(input(http())))
      expect(first).toEqual(
        [2000, 4000, 8000, 16000, 30000, 30000].map((delay, index) => ({ retry: true, attempt: index + 2, delay })),
      )
      for (let i = 0; i < 1100; i++)
        expect(yield* policy(input(http({ headers: { "content-type": "application/json" } })))).toMatchObject({
          retry: true,
          delay: 30000,
        })
      expect(
        yield* decision(http()).pipe(
          Effect.provideService(Random.Random, { nextIntUnsafe: () => 0, nextDoubleUnsafe: () => 1 }),
        ),
      ).toMatchObject({ delay: 2500 })
      expect(
        yield* decision(http(), 4).pipe(
          Effect.provideService(Random.Random, { nextIntUnsafe: () => 0, nextDoubleUnsafe: () => 1 }),
        ),
      ).toMatchObject({ delay: 20000 })
    }),
  )

  it.effect("keeps retrying an unreachable host for an hour with gaps of at most 30 seconds", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const started = yield* Clock.currentTimeMillis
      const delays: number[] = []
      while (true) {
        const decision = yield* policy(input(dnsFailure))
        if (!decision.retry) break
        delays.push(decision.delay)
        yield* TestClock.adjust(Duration.millis(decision.delay))
      }
      const waited = (yield* Clock.currentTimeMillis) - started
      expect(delays.length).toBeGreaterThan(100)
      expect(Math.max(...delays)).toBeLessThanOrEqual(30_000)
      expect(waited).toBeGreaterThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW))
      expect(waited).toBeLessThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW) + 30_000)
    }),
  )

  it.effect("keeps a refused connection on the general allowance", () =>
    Effect.gen(function* () {
      expect(ModelRetry.isUnreachable(refused)).toBe(false)
      expect(yield* decisions(refused, 6)).toEqual([...Array(5).fill(true), false])
    }),
  )

  it.effect("doesn't spend the general allowance on an unreachable host", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      for (let i = 0; i < 20; i++) expect((yield* policy(input(dnsFailure))).retry).toBe(true)
      const results: boolean[] = []
      for (let i = 0; i < 6; i++) results.push((yield* policy(input(internal))).retry)
      expect(results).toEqual([...Array(5).fill(true), false])
    }),
  )
})

describe("ModelRetry.retryOneShot", () => {
  it.effect("doesn't replay a call whose response was cut off by the network going down", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new TransportError({
          message: "Network is down",
          transport: "http",
          operation: "read",
          code: "ENETDOWN",
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )

  it.effect("doesn't replay a call cut off after a successful response that said to retry", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new TransportError({
          message: "Connection lost while reading the response: ECONNRESET",
          transport: "http",
          operation: "read",
          code: "ECONNRESET",
          http: new HttpContext({ url: "https://example.com", status: 200, headers: { "x-should-retry": "true" } }),
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )
})

describe("toSessionError", () => {
  test("names the network when the provider's host can't be reached", () => {
    expect(toSessionError(dnsFailure)).toEqual({
      type: "provider.transport",
      message: "Can't reach opencode.ai. Check the network connection. (getaddrinfo ENOTFOUND opencode.ai)",
    })
    expect(toSessionError(refused)).toEqual({ type: "provider.transport", message: "Unable to connect" })
  })
})
