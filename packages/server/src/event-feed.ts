export * as EventFeed from "./event-feed"

import { Bus } from "@opencode/core/bus"
import { ManagedWorkspace } from "@opencode/core/managed-workspace"
import { HangDiagnostics } from "@opencode/core/hang-diagnostics"
import { Event } from "@opencode/schema/event"
import { isOpenCodeEvent, type OpenCodeEvent } from "@opencode/protocol/groups/event"
import { Cause, Context, Effect, Layer, Queue, Schema, Scope, Stream } from "effect"

export const SubscriberCapacity = 4_096

export class SubscriberOverflowError extends Schema.TaggedError<SubscriberOverflowError>()(
  "EventFeed.SubscriberOverflow",
  { capacity: Schema.Int },
) {}

export class EncodingError extends Schema.TaggedError<EncodingError>()("EventFeed.EncodingError", {
  eventID: Event.ID,
  eventType: Schema.String,
  cause: Schema.Defect(),
}) {}

export type Error = SubscriberOverflowError | EncodingError

export interface Interface {
  readonly subscribe: (
    types?: ReadonlyArray<string>,
    initial?: OpenCodeEvent,
  ) => Effect.Effect<Stream.Stream<string, Error>, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/server/EventFeed") {}

export function frame(event: OpenCodeEvent) {
  return `data: ${JSON.stringify(event)}\n\n`
}

export const make = Effect.fn("EventFeed.make")(function* (
  observe: (subscriber: Bus.Subscriber) => Effect.Effect<Bus.Unsubscribe>,
  options?: { readonly capacity?: number; readonly encode?: (event: OpenCodeEvent) => string },
) {
  const binding = yield* ManagedWorkspace.Policy
  const capacity = options?.capacity ?? SubscriberCapacity
  const render = options?.encode ?? frame
  const subscribers = new Map<
    Queue.Queue<{ text: string; type: string }, Error>,
    {
      types: ReadonlySet<string> | undefined
      id: number | undefined
    }
  >()
  const close = (state: { id: number | undefined }, cause: "scope" | "overflow" | "encoding") => {
    HangDiagnostics.diagnostics.disconnect(state.id, cause)
    state.id = undefined
  }

  const fail = (error: Error) =>
    Effect.sync(() => {
      const current = Array.from(subscribers)
      subscribers.clear()
      for (const [subscriber, state] of current) {
        close(state, "encoding")
        Queue.failCauseUnsafe(subscriber, Cause.fail(error))
      }
    })

  const publish = Effect.fnUntraced(function* (event: Event.Payload) {
    if (binding && (event.location?.directory !== binding.directory || event.location.workspaceID !== undefined)) return
    if (!isOpenCodeEvent(event)) return
    let encoded: { text: string; type: string } | undefined
    for (const [subscriber, state] of subscribers) {
      if (state.types && !state.types.has(event.type)) continue
      encoded ??= yield* Effect.try({
        try: () => {
          const text = render(event)
          HangDiagnostics.diagnostics.encode(event.type, "http.sse", text)
          return { text, type: event.type }
        },
        catch: (cause) => new EncodingError({ eventID: event.id, eventType: event.type, cause }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logError("Failed to encode public event", {
            eventID: error.eventID,
            eventType: error.eventType,
            cause: error.cause,
          }).pipe(Effect.andThen(fail(error)), Effect.as(undefined)),
        ),
      )
      if (encoded === undefined) return
      if (Queue.offerUnsafe(subscriber, encoded)) {
        HangDiagnostics.diagnostics.transfer("offers", state.id, event.type, encoded.text, Queue.sizeUnsafe(subscriber))
        continue
      }
      subscribers.delete(subscriber)
      close(state, "overflow")
      Queue.failCauseUnsafe(subscriber, Cause.fail(new SubscriberOverflowError({ capacity })))
    }
  })

  const unsubscribe = yield* observe(publish)
  yield* Effect.addFinalizer(() => unsubscribe)

  return Service.of({
    subscribe: (types, initial) =>
      Effect.gen(function* () {
        const state: { types: ReadonlySet<string> | undefined; id: number | undefined } = {
          types: types?.length ? new Set(types) : undefined,
          id: undefined,
        }
        const queue = yield* Effect.acquireRelease(
          Queue.dropping<{ text: string; type: string }, Error>(capacity).pipe(
            Effect.tap((queue) =>
              Effect.sync(() => {
                state.id = HangDiagnostics.diagnostics.connect({ transport: "http.sse", backlogKind: "queue" })
                subscribers.set(queue, state)
              }),
            ),
          ),
          (queue) =>
            Effect.sync(() => {
              subscribers.delete(queue)
              close(state, "scope")
            }).pipe(Effect.andThen(Queue.shutdown(queue)), Effect.asVoid),
        )
        const live = Stream.fromQueue(queue).pipe(
          Stream.map((frame) => {
            HangDiagnostics.diagnostics.transfer("drains", state.id, frame.type, frame.text, Queue.sizeUnsafe(queue))
            return frame.text
          }),
        )
        if (!initial) return live
        return Stream.sync(() => {
          const text = frame(initial)
          HangDiagnostics.diagnostics.encode(initial.type, "http.sse", text)
          HangDiagnostics.diagnostics.transfer("offers", state.id, initial.type, text, Queue.sizeUnsafe(queue))
          HangDiagnostics.diagnostics.transfer("drains", state.id, initial.type, text, Queue.sizeUnsafe(queue))
          return text
        }).pipe(Stream.concat(live))
      }),
  })
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    return yield* make(bus.listen)
  }),
)
