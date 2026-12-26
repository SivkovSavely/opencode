import { expect } from "bun:test"
import { Effect, Exit, Fiber, Queue, Stream } from "effect"
import { ai } from "../../src/effect.js"
import { decodeJson, encodeJson } from "../../src/protocols/shared.js"
import { openai } from "../../src/providers/openai.js"
import { WebSocketPool } from "../../src/route/transport/websocket-pool.js"
import { it, testEffect } from "../lib/effect.js"
import { dynamicResponse, noHttp, runtimeLayer } from "../lib/http.js"
import { finishChunk } from "../lib/openai-chunks.js"
import { sseEvents } from "../lib/sse.js"

const settings = { apiKey: "fixture", baseURL: "https://openai.test/v1" }
const base = openai(settings)
const fast = openai({ ...settings, serviceTier: "priority" })
const tiers = ["priority", undefined, "priority", "default", "auto"] as const
type Tier = (typeof tiers)[number]

function request(api: "chat-completions" | "responses", tier: Tier, id = "gpt-6") {
  const provider = tier === undefined ? base : fast
  return ai.request({
    model: provider.model(id, { api }),
    prompt: "Hello",
    native: {
      reasoningEffort: "xhigh",
      ...(tier === "default" || tier === "auto" ? { serviceTier: tier } : {}),
    },
  })
}

function check(body: unknown, model: string, tier: Tier, chat = false) {
  expect(body).toHaveProperty("model", model)
  expect(body).toHaveProperty(chat ? "reasoning_effort" : "reasoning.effort", "xhigh")
  expect(body).not.toHaveProperty("serviceTier")
  if (tier === undefined) return expect(body).not.toHaveProperty("service_tier")
  expect(body).toHaveProperty("service_tier", tier)
}

const events = [
  { type: "response.created", response: { id: "resp_test" } },
  { type: "response.completed", response: { id: "resp_test", output: [] } },
]

for (const api of ["chat-completions", "responses"] as const) {
  it.effect(`${api} HTTP preserves explicit tiers independently of effort and model ID`, () =>
    Effect.gen(function* () {
      const chat = api === "chat-completions"
      const sent: unknown[] = []
      const http = dynamicResponse((input) =>
        Effect.sync(() => {
          expect(input.request.url).toBe(`${settings.baseURL}/${chat ? "chat/completions" : "responses"}`)
          sent.push(decodeJson(input.text))
          return input.respond(chat ? sseEvents(finishChunk("stop")) : sseEvents(...events), {
            headers: { "content-type": "text/event-stream" },
          })
        }),
      )
      for (const id of ["gpt-6", "gpt-6.1-mini", "gpt-60", "gpt-7", "gpt-6-nano", "gpt-5-nano"]) {
        for (const tier of id === "gpt-6" ? tiers : ([undefined, "priority"] as const)) {
          yield* ai.generate(request(api, tier, id)).pipe(Effect.provide(http))
          expect(sent).toHaveLength(1)
          check(sent.pop(), id, tier, chat)
        }
      }
    }),
  )
}

const ws = testEffect(runtimeLayer(noHttp))
const sockets = Effect.gen(function* () {
  const opened: string[] = []
  const closed: string[] = []
  const sent = yield* Queue.unbounded<{ session: string; frame: string; replies: Queue.Queue<string> }>()
  const pool = yield* WebSocketPool.make({
    fallback: "never",
    connector: {
      connect: Effect.fnUntraced(function* (session: string) {
        opened.push(session)
        const replies = yield* Queue.unbounded<string>()
        return {
          send: (frame: string) => Queue.offer(sent, { session, frame, replies }).pipe(Effect.asVoid),
          receive: Stream.fromQueue(replies),
          close: Effect.sync(() => {
            closed.push(session)
          }),
        }
      }),
    },
  })
  return {
    opened,
    closed,
    remaining: Queue.size(sent),
    start: Effect.fnUntraced(function* (session: string, tier: Tier) {
      const call = yield* ai.generate(request("responses", tier), { webSocket: { session } }).pipe(
        Effect.provideService(WebSocketPool.Service, pool),
        Effect.forkChild,
      )
      const message = yield* Effect.raceFirst(
        Queue.take(sent),
        Fiber.join(call).pipe(Effect.andThen(Effect.die("Generation finished before a WebSocket reply"))),
      )
      expect(message.session).toBe(session)
      const frame = decodeJson(message.frame)
      expect(frame).toHaveProperty("type", "response.create")
      check(frame, "gpt-6", tier)
      return {
        cancel: Fiber.interrupt(call).pipe(Effect.andThen(Fiber.await(call))),
        complete: Queue.offerAll(message.replies, events.map((event) => encodeJson(event))).pipe(
          Effect.andThen(Fiber.join(call)),
        ),
      }
    }),
  }
})

ws.effect("Responses switches tiers and overrides on one socket", () =>
  Effect.gen(function* () {
    const server = yield* sockets
    for (const tier of tiers) {
      const call = yield* server.start("shared", tier)
      yield* call.complete
      expect(yield* server.remaining).toBe(0)
    }
    expect(server.opened).toEqual(["shared"])
  }),
)

ws.effect("interrupting priority leaves a concurrent base socket usable without a resend", () =>
  Effect.gen(function* () {
    const server = yield* sockets
    const priority = yield* server.start("fast", "priority")
    const pending = yield* server.start("base", undefined)
    expect(Exit.hasInterrupts(yield* priority.cancel)).toBe(true)
    expect(server.closed).toEqual(["fast"])
    yield* pending.complete
    expect(server.closed).toEqual(["fast"])
    expect(server.opened).toEqual(["fast", "base"])
    expect(yield* server.remaining).toBe(0)
  }),
)
