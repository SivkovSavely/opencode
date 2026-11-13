export * as EventFeed from "./event-feed"

import { Bus } from "@opencode/core/bus"
import { ManagedWorkspace } from "@opencode/core/managed-workspace"
import { HangDiagnostics } from "@opencode/core/hang-diagnostics"
import { Event } from "@opencode/schema/event"
import { isOpenCodeEvent, type OpenCodeEvent } from "@opencode/protocol/groups/event"
import { Cause, Context, Effect, Exit, Layer, Queue, Schema, Scope, Stream } from "effect"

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
  /** Opens a stream of encoded events, with the random ID that addresses it, e.g. to subscribe it to more events. */
  readonly subscribe: (types?: ReadonlyArray<string>) => Effect.Effect<
    {
      readonly id: string
      readonly events: Stream.Stream<string, Error>
      readonly recordInitial?: (type: string, text: string) => void
    },
    never,
    Scope.Scope
  >
}

/**
 * Adds events from outside the bus. `open` runs once for each stream, with its ID and a `send` that reaches that
 * stream, whatever its `types`, until the stream closes along with the scope `open` gets.
 */
export interface Extension {
  readonly open: (
    stream: string,
    send: (event: OpenCodeEvent) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/server/EventFeed") {}

export function frame(event: OpenCodeEvent) {
  return `data: ${JSON.stringify(event)}\n\n`
}

export const make = Effect.fn("EventFeed.make")(function* (
  observe: (subscriber: Bus.Subscriber) => Effect.Effect<Bus.Unsubscribe>,
  options?: {
    readonly capacity?: number
    readonly encode?: (event: OpenCodeEvent) => string
    readonly extensions?: ReadonlyArray<Extension>
  },
) {
  const binding = yield* ManagedWorkspace.Policy
  const capacity = options?.capacity ?? SubscriberCapacity
  const render = options?.encode ?? frame
  const diagnostics = HangDiagnostics.diagnostics
  const transport = "http.sse"
  type Frame = { readonly type: string; readonly text: string }
  type Subscriber = Queue.Queue<Frame, Error>
  const subscribers = new Map<
    Subscriber,
    { readonly types: ReadonlySet<string> | undefined; readonly diagnosticID: number | undefined }
  >()

  const remove = (subscriber: Subscriber, cause: "scope" | "overflow" | "encoding") => {
    const state = subscribers.get(subscriber)
    if (!state) return
    subscribers.delete(subscriber)
    diagnostics.disconnect(state.diagnosticID, cause)
  }

  const encode = (event: OpenCodeEvent): Frame => {
    const text = render(event)
    diagnostics.encode(event.type, transport, text)
    return { type: event.type, text }
  }

  const fail = (error: Error) =>
    Effect.sync(() => {
      for (const subscriber of subscribers.keys()) {
        remove(subscriber, "encoding")
        Queue.failCauseUnsafe(subscriber, Cause.fail(error))
      }
    })

  const offer = (subscriber: Subscriber, encoded: Frame) => {
    const state = subscribers.get(subscriber)
    if (!state) return
    if (Queue.offerUnsafe(subscriber, encoded)) {
      if (diagnostics.enabled)
        diagnostics.transfer("offers", state.diagnosticID, encoded.type, encoded.text, Queue.sizeUnsafe(subscriber))
      return
    }
    remove(subscriber, "overflow")
    Queue.failCauseUnsafe(subscriber, Cause.fail(new SubscriberOverflowError({ capacity })))
  }

  const publish = Effect.fnUntraced(function* (event: Event.Payload) {
    if (binding && (event.location?.directory !== binding.directory || event.location.workspaceID !== undefined)) return
    if (!isOpenCodeEvent(event)) return
    let encoded: Frame | undefined
    for (const [subscriber, { types }] of subscribers) {
      if (types && !types.has(event.type)) continue
      encoded ??= yield* Effect.try({
        try: () => encode(event),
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
      offer(subscriber, encoded)
    }
  })

  const unsubscribe = yield* observe(publish)
  yield* Effect.addFinalizer(() => unsubscribe)

  return Service.of({
    subscribe: (types) =>
      Effect.gen(function* () {
        const { queue, diagnosticID } = yield* Effect.acquireRelease(
          Effect.gen(function* () {
            const queue = yield* Queue.dropping<Frame, Error>(capacity)
            const diagnosticID = diagnostics.connect({ transport, backlogKind: "queue" })
            subscribers.set(queue, { types: types?.length ? new Set(types) : undefined, diagnosticID })
            return { queue, diagnosticID }
          }),
          ({ queue }) => Effect.sync(() => remove(queue, "scope")).pipe(Effect.andThen(Queue.shutdown(queue))),
        )
        const id = crypto.randomUUID()
        // An extension never fails the stream: an event it cannot encode is dropped, and a failed `open` only loses
        // that extension's events for this stream.
        const send = (event: OpenCodeEvent) =>
          Effect.suspend(() => {
            if (!subscribers.has(queue)) return Effect.void
            return Effect.try(() => encode(event)).pipe(
              Effect.flatMap((encoded) => Effect.sync(() => offer(queue, encoded))),
              Effect.catchCause((cause) =>
                Effect.logError("Failed to encode extension event", { type: event.type, cause }),
              ),
            )
          })
        const scope = yield* Scope.Scope
        yield* Effect.forEach(
          options?.extensions ?? [],
          (extension) =>
            Effect.gen(function* () {
              const child = yield* Scope.fork(scope)
              yield* extension.open(id, send).pipe(
                Scope.provide(child),
                Effect.catchCause((cause) =>
                  Effect.logError("Event stream extension failed", { cause }).pipe(
                    Effect.andThen(Scope.close(child, Exit.void)),
                  ),
                ),
              )
            }),
          { discard: true },
        )
        const events = Stream.fromQueue(queue).pipe(
          Stream.map(({ type, text }) => {
            if (diagnostics.enabled) diagnostics.transfer("drains", diagnosticID, type, text, Queue.sizeUnsafe(queue))
            return text
          }),
        )
        const recordInitial = diagnostics.enabled
          ? (type: string, text: string) => {
              // The handler writes its own first frame; it does not enter the live queue.
              const backlog = Queue.sizeUnsafe(queue)
              diagnostics.encode(type, transport, text)
              diagnostics.transfer("offers", diagnosticID, type, text, backlog)
              diagnostics.transfer("drains", diagnosticID, type, text, backlog)
            }
          : undefined
        return { id, events, recordInitial }
      }),
  })
})

export const layer = <R>(...extensions: ReadonlyArray<Effect.Effect<Extension, never, R>>) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* make(bus.listen, { extensions: yield* Effect.all(extensions) })
    }),
  )
