import { expect } from "bun:test"
import { Effect, Stream } from "effect"
import { Headers, HttpClientRequest } from "effect/http"
import { ai, AIError, InvalidRequestError } from "../src/effect.js"
import { CurrentDispatch, WebSocketTransport, type DispatchSelection } from "../src/internal.js"
import { openai } from "../src/providers/openai.js"
import { RequestExecutor } from "../src/route/executor.js"
import { it } from "./lib/effect.js"
import { dynamicResponse, handlerLayer } from "./lib/http.js"

const url = "https://provider.test/v1/responses"
const webSocketUrl = "wss://provider.test/v1/responses"
const selection = {
  api: "responses",
  model: "gpt-4.1-mini",
  url,
  webSocketUrl,
  effort: "high",
} satisfies DispatchSelection
const body = { model: selection.model, reasoning: { effort: "high", summary: "auto" } }
const post = (value: unknown) => HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(value))

it.effect("checks each middleware retry at the HTTP sender and leaves ordinary requests alone", () =>
  Effect.gen(function* () {
    const sent: string[] = []
    const executor = yield* RequestExecutor.current.pipe(
      Effect.provide(
        handlerLayer((input) => {
          sent.push(input.text)
          return Effect.succeed(input.respond("ok"))
        }),
      ),
    )
    const changed = post({ ...body, model: "other" })
    const result = yield* executor
      .execute(post(body), (request, next) => next(request).pipe(Effect.andThen(next(changed))))
      .pipe(Effect.provideService(CurrentDispatch, selection), Effect.result)
    expect(sent).toEqual([JSON.stringify(body)])
    expect(result).toMatchObject({ _tag: "Failure", failure: { reason: { _tag: "InvalidRequest" } } })
    yield* executor.execute(changed)
    expect(sent).toHaveLength(2)
  }),
)

it.effect("requires chat effort and checks authority again on a matching retry", () =>
  Effect.gen(function* () {
    const sent: string[] = []
    const executor = yield* RequestExecutor.current.pipe(
      Effect.provide(
        handlerLayer((input) => {
          sent.push(input.text)
          return Effect.succeed(input.respond("ok"))
        }),
      ),
    )
    const url = "https://provider.test/v1/chat/completions"
    const revoked = new AIError({ reason: new InvalidRequestError({ message: "revoked" }) })
    const policy: DispatchSelection = {
      ...selection,
      url,
      api: "chat-completions",
      beforeSend: Effect.suspend(() => (sent.length ? Effect.fail(revoked) : Effect.void)),
    }
    const chat = { model: selection.model, reasoning_effort: "high" }
    for (const value of [body, { ...chat, reasoning_effort: "low" }, { model: selection.model }]) {
      yield* executor
        .execute(HttpClientRequest.setUrl(post(value), url))
        .pipe(Effect.provideService(CurrentDispatch, policy), Effect.flip)
    }
    const failure = yield* executor
      .execute(HttpClientRequest.setUrl(post(chat), url), (request, next) =>
        next(request).pipe(Effect.andThen(next(request))),
      )
      .pipe(Effect.provideService(CurrentDispatch, policy), Effect.flip)
    expect(failure.message).toBe("revoked")
    expect(sent).toEqual([JSON.stringify(chat)])
  }),
)

it.effect("checks the post-interceptor frame on reused sockets, not the selection at open", () =>
  Effect.gen(function* () {
    const sent: string[] = []
    class Socket extends EventTarget {
      readyState = globalThis.WebSocket.OPEN
      send(message: string) {
        sent.push(message)
      }
      close() {}
    }
    const connection = yield* WebSocketTransport.fromWebSocket(new Socket(), {
      url: webSocketUrl,
      headers: Headers.empty,
    })
    const frame = { ...body, type: "response.create" }
    const send = (value: unknown, expected: DispatchSelection = selection) =>
      connection.sendText(JSON.stringify(value)).pipe(Effect.provideService(CurrentDispatch, expected))
    yield* send(frame)
    for (const invalid of [
      { ...frame, reasoning: { effort: "low" } },
      { ...frame, type: "other" },
      { ...frame, thinking: true },
    ]) {
      yield* send(invalid).pipe(Effect.flip)
    }
    yield* send(frame, { ...selection, webSocketUrl: "wss://other.test/responses" }).pipe(Effect.flip)
    expect(sent).toEqual([JSON.stringify(frame)])
    yield* connection.close
  }),
)

it.effect("validates the final HTTP fallback URL including middleware query parameters", () =>
  Effect.gen(function* () {
    const model = openai({ baseURL: "https://provider.test/v1", apiKey: "test" }).model(selection.model)
    let attempts = 0
    let sends = 0
    const result = yield* ai
      .stream(ai.request({ model, prompt: "hello" }), {
        webSocket: { execute: (exchange) => Effect.succeed({ frames: exchange.fallback(), complete: Effect.void }) },
      })
      .pipe(
        Stream.runDrain,
        Effect.provideService(RequestExecutor.CurrentMiddleware, (request, next) => {
          attempts++
          return next(HttpClientRequest.setUrlParam(request, "route", "other"))
        }),
        Effect.provideService(CurrentDispatch, { ...selection, effort: null }),
        Effect.provide(
          dynamicResponse((input) => {
            sends++
            return Effect.succeed(input.respond(""))
          }),
        ),
        Effect.result,
      )
    expect(attempts).toBe(1)
    expect(sends).toBe(0)
    expect(result._tag).toBe("Failure")
  }),
)
