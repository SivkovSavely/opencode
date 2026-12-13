import { expect } from "bun:test"
import { Effect, Fiber, Queue, Stream } from "effect"
import { ai } from "../../src/effect.js"
import { decodeJson } from "../../src/protocols/shared.js"
import { openai } from "../../src/providers/openai.js"
import { WebSocketTransport } from "../../src/route/transport/index.js"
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

function check(body: unknown, model: string, tier: Tier) {
  expect(body).toHaveProperty("model", model)
  if (tier === undefined) return expect(body).not.toHaveProperty("service_tier")
  expect(body).toHaveProperty("service_tier", tier)
}

const events = [
  { type: "response.created", response: { id: "resp_test" } },
  { type: "response.completed", response: { id: "resp_test", output: [] } },
]

for (const api of ["chat-completions", "responses"] as const) {
  it.effect(`${api} HTTP preserves explicit GPT-6 tiers independently of effort without gating on model IDs`, () =>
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
          const body = sent.pop()
          check(body, id, tier)
          expect(body).toHaveProperty(chat ? "reasoning_effort" : "reasoning.effort", "xhigh")
        }
      }
    }),
  )
}

// Each direct exchange borrows the same synthetic connection. Core owns pooling.
const socket = Effect.gen(function* () {
  const sent = yield* Queue.unbounded<string>()
  const replies = yield* Queue.unbounded<string>()
  const connection = {
    sendText: (text: string) => Queue.offer(sent, text).pipe(Effect.asVoid),
    messages: Stream.fromQueue(replies),
    close: Effect.void,
  }
  const webSocket = WebSocketTransport.makeDirect({ open: () => Effect.succeed(connection) })
  return {
    start: (tier: Tier) => ai.generate(request("responses", tier), { webSocket }).pipe(Effect.forkChild),
    receive: (tier: Tier) =>
      Effect.gen(function* () {
        const body = decodeJson(yield* Queue.take(sent))
        expect(body).toHaveProperty("type", "response.create")
        expect(body).toHaveProperty("reasoning.effort", "xhigh")
        check(body, "gpt-6", tier)
      }),
    complete: Queue.offerAll(replies, events.map((event) => JSON.stringify(event))),
  }
})

const ws = testEffect(runtimeLayer(noHttp))

ws.effect("Responses sends fast/base/fast and explicit overrides on one WebSocket", () =>
  Effect.gen(function* () {
    const channel = yield* socket
    for (const tier of tiers) {
      const call = yield* channel.start(tier)
      yield* channel.receive(tier)
      yield* channel.complete
      yield* Fiber.join(call)
    }
  }),
)

ws.effect("cancelling an in-flight priority request leaves a concurrent base WebSocket usable", () =>
  Effect.gen(function* () {
    const first = yield* socket
    const second = yield* socket
    const cancelled = yield* first.start("priority")
    yield* first.receive("priority")
    const pending = yield* second.start(undefined)
    yield* second.receive(undefined)
    yield* Fiber.interrupt(cancelled)
    yield* second.complete
    yield* Fiber.join(pending)
  }),
)
