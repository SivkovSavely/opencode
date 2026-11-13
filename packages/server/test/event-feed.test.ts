import { describe, expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { HangDiagnostics } from "@opencode/core/hang-diagnostics"
import { Credential } from "@opencode/schema/credential"
import { Event } from "@opencode/schema/event"
import { IntegrationID } from "@opencode/schema/integration-id"
import { Cause, Deferred, Effect, Exit, Fiber, Option, Scheduler, Schema, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { EventFeed } from "../src/event-feed"
import { ManagedWorkspace } from "@opencode/core/managed-workspace"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Workspace } from "@opencode/schema/workspace"

const Internal = Bus.ephemeral({ type: "test.internal", schema: { value: Schema.String } })

const event = (id: string): Event.Payload<typeof Agent.Event.Updated> => ({
  id: Event.ID.make(`evt_${id}`),
  created: Date.now(),
  type: Agent.Event.Updated.type,
  data: {},
})

const internal = (value: string): Event.Payload<typeof Internal> => ({
  id: Event.ID.create(),
  created: Date.now(),
  type: Internal.type,
  data: { value },
})

function makeSource() {
  let subscriber: Bus.Subscriber | undefined
  return {
    observe: (next: Bus.Subscriber) =>
      Effect.sync(() => {
        subscriber = next
        return Effect.sync(() => {
          if (subscriber === next) subscriber = undefined
        })
      }),
    publish: (event: Event.Payload) => Effect.suspend(() => (subscriber ? subscriber(event) : Effect.void)),
  }
}

describe("EventFeed", () => {
  it.effect("dedicated feed filters full raw placement before encoding", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const encoded: string[] = []
      const feed = yield* EventFeed.make(source.observe, {
        encode: (payload) => {
          encoded.push(payload.id)
          return payload.id
        },
      }).pipe(Effect.provideService(ManagedWorkspace.Policy, Object.freeze({ directory: "/private-bound" })))
      const stream = (yield* feed.subscribe()).events
      yield* source.publish(event("global"))
      yield* source.publish({
        ...event("foreign"),
        location: Location.Ref.make({ directory: AbsolutePath.make("/foreign") }),
      })
      yield* source.publish({
        ...event("remote"),
        location: Location.Ref.make({
          directory: AbsolutePath.make("/private-bound"),
          workspaceID: Workspace.ID.make("wrk_remote"),
        }),
      })
      yield* source.publish({
        ...event("bound"),
        location: Location.Ref.make({ directory: AbsolutePath.make("/private-bound") }),
      })
      expect(encoded).toEqual(["evt_bound"])
      expect(Array.from(yield* stream.pipe(Stream.take(1), Stream.runCollect))).toEqual(["evt_bound"])
    }),
  )
  it.effect("releases subscriber accounting when cancelled at the automatic registration yield", () =>
    Effect.gen(function* () {
      HangDiagnostics.diagnostics.sample()
      let yielded = false
      let encodes = 0
      const markers: Record<string, unknown>[] = []
      const dispatcher = new Scheduler.MixedScheduler("sync")
      const scheduler: Scheduler.Scheduler = {
        executionMode: "sync",
        makeDispatcher: () => dispatcher.makeDispatcher(),
        shouldYield: () => {
          if (yielded) return false
          const sample = HangDiagnostics.diagnostics.sample()
          markers.push(...sample.markers)
          // Pause before the next primitive after native registration, not after acquisition returns.
          yielded = sample.subscribers.active > 0
          return yielded
        },
      }
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        encode: (event) => {
          encodes++
          return event.type
        },
      })
      const subscriber = yield* feed.subscribe().pipe(
        Effect.flatMap((subscription) => Stream.runDrain(subscription.events)),
        Effect.scoped,
        Effect.provideService(Scheduler.Scheduler, scheduler),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Fiber.interrupt(subscriber)
      const exit = yield* Fiber.await(subscriber)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      yield* source.publish(event("after-cancellation"))
      expect(encodes).toBe(0)
      const sample = HangDiagnostics.diagnostics.sample()
      expect(sample.subscribers).toMatchObject({ active: 0, tracked: 0 })
      if (!HangDiagnostics.diagnostics.enabled) return
      expect(yielded).toBe(true)
      markers.push(...sample.markers)
      expect(markers.filter((row) => row.kind === "subscriber.connect")).toHaveLength(1)
      expect(markers.filter((row) => row.kind === "subscriber.disconnect")).toHaveLength(1)
    }),
  )
  ;(HangDiagnostics.diagnostics.enabled ? it.effect : it.effect.skip)(
    "accounts shared encoding and per-subscriber queue transfers without payloads",
    () =>
      Effect.gen(function* () {
        HangDiagnostics.diagnostics.sample()
        const source = makeSource()
        const feed = yield* EventFeed.make(source.observe)
        const first = (yield* feed.subscribe()).events
        const second = (yield* feed.subscribe()).events
        yield* feed.subscribe(["test.nonmatching"])
        const payload = { ...event("diagnostic"), metadata: { private: "DO_NOT_RECORD_" + "\u00e9".repeat(140_000) } }
        yield* source.publish(payload)
        const offered = HangDiagnostics.diagnostics.sample()
        const frame = EventFeed.frame(payload)
        expect(offered.events).toMatchObject({
          publications: 0,
          encodes: 1,
          offers: 2,
          drains: 0,
          encodedChars: frame.length,
          encodedBytes: Buffer.byteLength(frame),
          offeredBytes: 2 * Buffer.byteLength(frame),
        })
        expect(offered.subscribers).toMatchObject({ active: 3, tracked: 3 })
        expect(
          offered.subscribers.details.map((value) => [value.offers, value.drains, value.backlog, value.maxBacklog]),
        ).toEqual([
          [1, 0, 1, 1],
          [1, 0, 1, 1],
          [0, 0, 0, 0],
        ])
        expect(offered.markers.some((value) => value.kind === "sse.size")).toBe(true)
        expect(JSON.stringify(offered)).not.toContain("DO_NOT_RECORD_")
        expect(Array.from(yield* first.pipe(Stream.take(1), Stream.runCollect))).toEqual([frame])
        expect(Array.from(yield* second.pipe(Stream.take(1), Stream.runCollect))).toEqual([frame])
        const drained = HangDiagnostics.diagnostics.sample()
        expect(drained.events).toMatchObject({ drains: 2, drainedBytes: 2 * Buffer.byteLength(frame) })
        expect(drained.subscribers.details.map((value) => [value.backlog, value.maxBacklog])).toEqual([
          [0, 1],
          [0, 1],
          [0, 0],
        ])
      }),
  )

  test("preserves the public SSE frame encoding", () => {
    const payload = event("wire")
    expect(EventFeed.frame(payload)).toBe(`data: ${JSON.stringify(payload)}\n\n`)
  })

  it.effect("encodes once and delivers the same frame to every subscriber", () =>
    Effect.gen(function* () {
      let encodes = 0
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        encode: (event) => {
          encodes += 1
          return event.type
        },
      })
      const first = (yield* feed.subscribe()).events
      const second = (yield* feed.subscribe()).events
      const left = yield* first.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      const right = yield* second.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)

      yield* source.publish(event("example"))

      expect([Array.from(yield* Fiber.join(left)), Array.from(yield* Fiber.join(right))]).toEqual([
        [Agent.Event.Updated.type],
        [Agent.Event.Updated.type],
      ])
      expect(encodes).toBe(1)
    }),
  )

  it.effect("delivers only the requested event types to filtered subscribers", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { encode: (event) => event.type })
      const filtered = (yield* feed.subscribe([Credential.Event.Switched.type])).events
      const all = (yield* feed.subscribe()).events
      const left = yield* filtered.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      const right = yield* all.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)

      yield* source.publish(event("ignored"))
      yield* source.publish({
        id: Event.ID.create(),
        created: Date.now(),
        type: Credential.Event.Switched.type,
        data: {
          credentialID: Credential.ID.make("cred_test"),
          integrationID: IntegrationID.make("openai"),
        },
      })

      expect(Array.from(yield* Fiber.join(left))).toEqual([Credential.Event.Switched.type])
      expect(Array.from(yield* Fiber.join(right))).toEqual([Agent.Event.Updated.type, Credential.Event.Switched.type])
    }),
  )

  it.effect("fails only the subscriber that exceeds its lag capacity", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        capacity: 1,
        encode: (event) => event.id,
      })
      const slow = (yield* feed.subscribe()).events
      const fast = (yield* feed.subscribe()).events
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const received = new Array<string>()
      const fastFiber = yield* fast.pipe(
        Stream.take(3),
        Stream.runForEach((frame) =>
          Effect.sync(() => received.push(frame)).pipe(
            Effect.andThen(
              frame === "evt_one"
                ? Deferred.succeed(first, undefined)
                : frame === "evt_two"
                  ? Deferred.succeed(second, undefined)
                  : Effect.void,
            ),
          ),
        ),
        Effect.forkScoped,
      )

      yield* source.publish(event("one"))
      yield* Deferred.await(first)
      yield* source.publish(event("two"))
      yield* Deferred.await(second)
      yield* source.publish(event("three"))

      yield* Fiber.join(fastFiber)

      const result = yield* slow.pipe(Stream.runCollect, Effect.exit)
      expect(received).toEqual(["evt_one", "evt_two", "evt_three"])
      expect(Exit.isFailure(result)).toBeTrue()
      if (Exit.isSuccess(result)) return
      expect(Option.getOrUndefined(Exit.findErrorOption(result))).toBeInstanceOf(EventFeed.SubscriberOverflowError)
    }),
  )

  it.effect("delivers global credential events to public subscribers", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { encode: (event) => event.type })
      const stream = (yield* feed.subscribe()).events
      const received = yield* stream.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)

      yield* source.publish({
        id: Event.ID.create(),
        created: Date.now(),
        type: Credential.Event.Switched.type,
        data: {
          credentialID: Credential.ID.make("cred_test"),
          integrationID: IntegrationID.make("openai"),
        },
      })

      expect(Array.from(yield* Fiber.join(received))).toEqual([Credential.Event.Switched.type])
    }),
  )

  it.effect("filters internal events before they consume subscriber capacity", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, { capacity: 1, encode: (event) => event.type })
      const stream = (yield* feed.subscribe()).events

      yield* source.publish(internal("one"))
      yield* source.publish(internal("two"))
      yield* source.publish(event("public"))

      expect(Array.from(yield* stream.pipe(Stream.take(1), Stream.runCollect))).toEqual([Agent.Event.Updated.type])
    }),
  )
  ;(HangDiagnostics.diagnostics.enabled ? it.effect : it.effect.skip)(
    "records backlog threshold and exactly one disconnect per overflow or encoding failure",
    () =>
      Effect.gen(function* () {
        const diagnostics = HangDiagnostics.diagnostics
        diagnostics.sample()
        const source = makeSource()
        const feed = yield* EventFeed.make(source.observe, {
          capacity: 16,
          encode: (payload) => {
            if (payload.id === Event.ID.make("evt_bad")) throw new Error("invalid event")
            return payload.id
          },
        })
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* feed.subscribe()
            for (let index = 0; index < 17; index++) yield* source.publish(event(String(index)))
            yield* feed.subscribe()
            yield* source.publish(event("bad"))
          }),
        )
        const sample = diagnostics.sample()
        expect(sample.events).toMatchObject({ encodes: 17, offers: 16, drains: 0 })
        expect(sample.subscribers).toMatchObject({ active: 0, tracked: 0, connected: 2, disconnected: 2 })
        expect(sample.markers.filter((row) => row.kind === "subscriber.backlog")).toEqual([
          expect.objectContaining({ backlog: 16, backlogKind: "queue", thresholds: [16] }),
        ])
        expect(sample.markers.filter((row) => row.kind === "subscriber.disconnect").map((row) => row.cause)).toEqual([
          "overflow",
          "encoding",
        ])
      }),
  )

  it.effect("disconnects current subscribers after an encoding failure and continues for later subscribers", () =>
    Effect.gen(function* () {
      const source = makeSource()
      const feed = yield* EventFeed.make(source.observe, {
        encode: (event) => {
          if (event.id === Event.ID.make("evt_bad")) throw new Error("invalid event")
          return event.id
        },
      })
      const current = (yield* feed.subscribe()).events
      const failed = yield* current.pipe(Stream.runCollect, Effect.exit, Effect.forkScoped)

      yield* source.publish(event("bad"))
      const exit = yield* Fiber.join(failed)

      const next = (yield* feed.subscribe()).events
      const received = yield* next.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* source.publish(event("good"))

      expect(Exit.isFailure(exit)).toBeTrue()
      if (Exit.isSuccess(exit)) return
      expect(Option.getOrUndefined(Exit.findErrorOption(exit))).toBeInstanceOf(EventFeed.EncodingError)
      expect(Array.from(yield* Fiber.join(received))).toEqual(["evt_good"])
    }),
  )
})

it.live("each stream gets its own ID, and a failing extension never fails it", () =>
  Effect.gen(function* () {
    const diagnostics = HangDiagnostics.diagnostics
    diagnostics.sample()
    const source = makeSource()
    const opened: Array<{ stream: string; send: Parameters<EventFeed.Extension["open"]>[1] }> = []
    const feed = yield* EventFeed.make(source.observe, {
      extensions: [
        { open: () => Effect.die(new Error("broken")) },
        { open: (stream, send) => Effect.sync(() => void opened.push({ stream, send })) },
      ],
    })
    const first = yield* feed.subscribe(["test.extensions-only"])
    const second = yield* feed.subscribe()
    expect(opened.map((item) => item.stream)).toEqual([first.id, second.id])
    expect(first.id).not.toBe(second.id)
    // A cyclic payload cannot be encoded; it is dropped instead of failing the stream.
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const send = opened[0]?.send
    if (!send) return yield* Effect.die(new Error("Missing extension sender"))
    yield* send({ ...event("bad"), data: cyclic })
    yield* send(event("direct"))
    yield* source.publish(event("ok"))
    expect(yield* first.events.pipe(Stream.take(1), Stream.runCollect)).toEqual([
      expect.stringContaining('"id":"evt_direct"'),
    ])
    expect(yield* second.events.pipe(Stream.take(1), Stream.runCollect)).toEqual([
      expect.stringContaining('"id":"evt_ok"'),
    ])
    const sample = diagnostics.sample()
    if (diagnostics.enabled) expect(sample.events).toMatchObject({ publications: 0, encodes: 2, offers: 2, drains: 2 })
    if (!diagnostics.enabled) expect(sample.events).toMatchObject({ publications: 0, encodes: 0, offers: 0, drains: 0 })
  }),
)
