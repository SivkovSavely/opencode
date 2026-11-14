import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Stream } from "effect"
import { eq } from "drizzle-orm"
import { Bus } from "../src/bus.js"
import { Database } from "../src/database/database.js"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { SessionEvent } from "@opencode/schema/session-event"
import { Event } from "@opencode/schema/event"
import { SessionID } from "@opencode/schema/session-id"
import { EventTable } from "../src/event/sql.js"
import { testEffect } from "./lib/effect.js"
import { SessionProjector } from "../src/session/projector.js"
import { SessionTable } from "../src/session/sql.js"
import { ProjectTable } from "../src/project/sql.js"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Location } from "../src/location.js"
import { location } from "./fixture/location.js"
import { AfterCommit } from "../src/database/after-commit.js"

const serialized = (suffix: string) => ({
  id: Event.ID.make(`evt_deferred_${suffix}`),
  aggregateID: SessionID.make(`ses_deferred_${suffix}`),
  seq: 0,
  type: "session.renamed.1",
  created: 123,
  data: { sessionID: SessionID.make(`ses_deferred_${suffix}`), title: "historical" },
})
const itDefault = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node])))
const itPersistent = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
)
const itProjected = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
)

itProjected.effect("committed deferred callbacks report defects without losing durable follower bookkeeping", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/synthetic"), sandboxes: [] })
      .run()
    const event = {
      ...serialized("callback_failure"),
      type: "session.created.1",
      data: {
        sessionID: SessionID.make("ses_deferred_callback_failure"),
        projectID: Project.ID.global,
        location: { directory: AbsolutePath.make("/synthetic") },
        slug: "callback",
        version: "test",
      },
    }
    const ready = yield* Deferred.make<void>()
    const follower = yield* bus.log({ aggregateID: event.aggregateID, follow: true }).pipe(
      Stream.tap((item) => (Bus.isSynced(item) ? Deferred.succeed(ready, undefined) : Effect.void)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    )
    yield* Deferred.await(ready)
    const callbacks: string[] = []
    const result = yield* Effect.exit(
      bus.replayDeferred([event], {
        commit: Effect.gen(function* () {
          const rolledBack = yield* Effect.exit(
            db.transaction(() =>
              AfterCommit.add(
                Effect.sync(() => {
                  callbacks.push("rolled back")
                }),
              ).pipe(Effect.andThen(Effect.die(new Error("owned deferred savepoint rollback")))),
            ),
          )
          expect(Exit.isFailure(rolledBack)).toBe(true)
          yield* db.transaction(() =>
            AfterCommit.add(
              Effect.sync(() => {
                callbacks.push("nested committed")
              }),
            ),
          )
          yield* AfterCommit.add(Effect.die(new Error("owned committed callback defect")))
        }).pipe(Effect.orDie),
      }),
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect(String(result)).toContain("owned committed callback defect")
    expect(yield* db.select().from(EventTable)).toHaveLength(1)
    expect(yield* db.select().from(SessionTable)).toHaveLength(1)
    expect(callbacks).toEqual(["nested committed"])
    follower.currentDispatcher.flush()
    expect(follower.pollUnsafe()).toBeDefined()
    yield* Fiber.join(follower)
  }),
)

itProjected.effect("ordinary AfterCommit preserves nested savepoint rollback and outer rollback behavior", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const calls: string[] = []
    yield* db.transaction(() =>
      Effect.gen(function* () {
        yield* AfterCommit.add(
          Effect.sync(() => {
            calls.push("outer")
          }),
        )
        const nested = yield* Effect.exit(
          db.transaction(() =>
            AfterCommit.add(
              Effect.sync(() => {
                calls.push("rolled back")
              }),
            ).pipe(Effect.andThen(Effect.die(new Error("owned savepoint rollback")))),
          ),
        )
        expect(Exit.isFailure(nested)).toBe(true)
        yield* db.transaction(() =>
          AfterCommit.add(
            Effect.sync(() => {
              calls.push("nested")
            }),
          ),
        )
        expect(calls).toEqual([])
      }),
    )
    expect(calls).toEqual(["outer", "nested"])
    const rolledBack = yield* Effect.exit(
      db.transaction(() =>
        AfterCommit.add(
          Effect.sync(() => {
            calls.push("outer rollback")
          }),
        ).pipe(Effect.andThen(Effect.die(new Error("owned outer rollback")))),
      ),
    )
    expect(Exit.isFailure(rolledBack)).toBe(true)
    expect(calls).toEqual(["outer", "nested"])
    yield* AfterCommit.add(
      Effect.sync(() => {
        calls.push("outside")
      }),
    )
    expect(calls).toEqual(["outer", "nested", "outside"])
  }),
)

for (const historical of [true, false])
  itProjected.effect(
    `historical replay routes subsequent publications to the committed destination (${historical})`,
    () =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const db = (yield* Database.Service).db
        const a = AbsolutePath.make("/synthetic/a")
        const b = AbsolutePath.make("/synthetic/b")
        const sessionID = SessionID.make("ses_route_order")
        yield* db.insert(ProjectTable).values({ id: Project.ID.global, worktree: a, sandboxes: [] }).run()
        const created = {
          id: Event.ID.make("evt_route_created"),
          aggregateID: sessionID,
          seq: 0,
          created: 1,
          type: "session.created.1",
          data: { sessionID, projectID: Project.ID.global, location: { directory: a }, slug: "route", version: "test" },
        }
        const start = yield* Deferred.make<void>()
        const waiting = yield* Deferred.make<void>()
        const publisher = historical
          ? undefined
          : yield* Effect.gen(function* () {
              yield* Deferred.await(start)
              yield* Deferred.succeed(waiting, undefined)
              yield* bus.publish(SessionEvent.Moved, {
                sessionID,
                projectID: Project.ID.global,
                location: { directory: b },
              })
            }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* bus.replayDeferred(
          historical
            ? [
                created,
                {
                  id: Event.ID.make("evt_route_state"),
                  aggregateID: sessionID,
                  seq: 1,
                  created: 1000,
                  type: "session.experimental.history.state.applied.1",
                  data: {
                    sessionID,
                    deleted: false,
                    state: {
                      title: "moved",
                      slug: "route",
                      version: "test",
                      bookmarked: false,
                      time: { created: 1, updated: 2 },
                      placement: { projectID: Project.ID.global, location: { directory: b }, parentID: null },
                    },
                  },
                },
              ]
            : [created],
          historical
            ? undefined
            : { commit: Deferred.succeed(start, undefined).pipe(Effect.andThen(Deferred.await(waiting))) },
        )
        if (publisher) yield* Fiber.join(publisher)
        const subscribers = []
        for (const directory of [a, b])
          subscribers.push(
            yield* bus
              .subscribe(SessionEvent.Renamed)
              .pipe(
                Stream.take(1),
                Stream.runCollect,
                Effect.provideService(Location.Service, location({ directory })),
                Effect.forkChild({ startImmediately: true }),
              ),
          )
        yield* bus.publish(SessionEvent.Renamed, { sessionID, title: "ordinary publication" })
        subscribers.forEach((fiber) => fiber.currentDispatcher.flush())
        expect(subscribers[0]?.pollUnsafe()).toBeUndefined()
        expect(subscribers[1]?.pollUnsafe()).toBeDefined()
        expect(yield* db.select({ directory: SessionTable.directory }).from(SessionTable).get()).toEqual({
          directory: b,
        })
      }),
  )

itProjected.effect("historical replay refuses an ambient native transaction before effects", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const result = yield* db.transaction(() => Effect.exit(bus.replayDeferred([serialized("ambient")])))
    expect(Exit.isFailure(result)).toBe(true)
    expect(String(result)).toContain("ambient transaction")
    expect(yield* db.select().from(EventTable)).toEqual([])
  }),
)

itProjected.effect("deferred serialized replay persists authoritative time and wakes only after its outer commit", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const event = {
      ...serialized("projected"),
      type: "session.created.1",
      created: 17,
      data: {
        sessionID: SessionID.make("ses_deferred_projected"),
        projectID: Project.ID.global,
        location: { directory: AbsolutePath.make("/synthetic") },
        slug: "fixture",
        version: "fixture",
        title: "before",
      },
    }
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/synthetic"), sandboxes: [] })
      .run()
    const ready = yield* Deferred.make<void>()
    const follower = yield* bus.log({ aggregateID: event.aggregateID, follow: true }).pipe(
      Stream.tap((item) => (Bus.isSynced(item) ? Deferred.succeed(ready, undefined) : Effect.void)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    )
    yield* Deferred.await(ready)
    yield* bus.replayDeferred([event], {
      commit: Effect.sync(() => {
        follower.currentDispatcher.flush()
        expect(follower.pollUnsafe()).toBeUndefined()
      }),
    })
    expect(
      yield* db
        .select({ created: SessionTable.time_created, updated: SessionTable.time_updated })
        .from(SessionTable)
        .get(),
    ).toEqual({ created: 17, updated: 17 })
    expect(yield* db.select({ created: EventTable.created }).from(EventTable).get()).toEqual({ created: 17 })
    expect((yield* Fiber.join(follower)).map((item) => item.type)).toEqual(["log.synced", "session.created"])
    yield* bus.replayDeferred([event])
    expect(yield* db.select().from(EventTable).all()).toHaveLength(1)
    const divergence = yield* Effect.exit(bus.replayDeferred([{ ...event, created: 18 }]))
    expect(Exit.isFailure(divergence)).toBe(true)
  }),
)

itProjected.effect("deferred serialized replay rolls back native projection/log and callback on late conflict", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/synthetic"), sandboxes: [] })
      .run()
    const first = {
      ...serialized("late"),
      type: "session.created.1",
      data: {
        sessionID: serialized("late").aggregateID,
        projectID: Project.ID.global,
        location: { directory: AbsolutePath.make("/synthetic") },
        slug: "fixture",
        version: "fixture",
      },
    }
    const late = {
      ...first,
      id: Event.ID.make("evt_late_conflict"),
      seq: 0,
      data: { ...first.data, title: "divergent" },
    }
    const result = yield* Effect.exit(
      bus.replayDeferred([first, late], { commit: Effect.die(new Error("callback must not run")) }),
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect(String(result)).toContain("Replay diverged")
    expect(yield* db.select().from(EventTable).all()).toEqual([])
    expect(yield* db.select().from(SessionTable).all()).toEqual([])
    const callback = yield* Effect.exit(
      bus.replayDeferred([first], { commit: Effect.die(new Error("owned callback failure")) }),
    )
    expect(Exit.isFailure(callback)).toBe(true)
    expect(String(callback)).toContain("owned callback failure")
    expect(yield* db.select().from(EventTable).all()).toEqual([])
  }),
)

itDefault.effect("deferred serialized replay refuses default nonpersistent Bus before commit callbacks", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const result = yield* Effect.exit(
      bus.replayDeferred([serialized("disabled")], { commit: Effect.die(new Error("commit ran")) }),
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect(String(result)).toContain("persistence-enabled")
    expect(yield* db.select().from(EventTable).all()).toEqual([])
  }),
)

itPersistent.effect("deferred serialized replay refuses fake or missing actual SessionProjector registration", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    yield* bus.project(SessionEvent.Renamed, () => Effect.void)
    const result = yield* Effect.exit(
      bus.replayDeferred([serialized("missing")], { commit: Effect.die(new Error("commit ran")) }),
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect(String(result)).toContain("actual SessionProjector")
    expect(
      yield* db
        .select()
        .from(EventTable)
        .where(eq(EventTable.id, serialized("missing").id))
        .all(),
    ).toEqual([])
  }),
)
