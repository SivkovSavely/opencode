import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Queue } from "effect"
import { TestClock } from "effect/testing"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { Bus } from "@opencode/core/bus"
import { SessionStore } from "@opencode/core/session/store"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionChild } from "@opencode/core/session/child"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionExecution } from "@opencode/core/session/execution"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SessionExecutionTable } from "@opencode/core/session/execution/sql"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionInboxTable, SessionTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/core/session"
import { AbsolutePath } from "@opencode/schema/schema"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Money } from "@opencode/schema/money"
import { createStreamEventPublisher } from "@opencode/core/session/runner/publish-stream-event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionStore.node, SessionProjector.node, SessionInbox.node]),
  ),
)
const model = Model.Ref.make({ id: Model.ID.make("fake"), providerID: Provider.ID.make("fake") })
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const nativeIt = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      SessionProjector.node,
      SessionInbox.node,
      Session.node,
    ]),
  ),
)

for (const kind of ["settlement", "notification"] as const)
  nativeIt.live(`child ${kind} waits for the aggregate without holding SQL`, () =>
    Effect.gen(function* () {
      const f = yield* setup
      yield* f.answer("current answer")
      const sessions = yield* Session.Service
      const context = yield* Effect.context<never>()
      const locked = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* f.bus.listen((event) =>
        event.type === SessionEvent.Renamed.type
          ? Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      )
      if (kind === "notification") {
        yield* f.children.promote(f.link.prompt_id)
        yield* f.owner.settle(f.permit, "completed")
        expect(yield* f.children.claim(f.link)).toBe(true)
      }
      const publication = yield* f.bus
        .publish(SessionEvent.Renamed, { sessionID: f.parent, title: "aggregate held" })
        .pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Deferred.await(locked)
      let probed = false
      const probe = Effect.gen(function* () {
        if (probed) return
        probed = true
        // Do not inherit the contender's SQL transaction into the independent Session read.
        const query = Effect.runForkWith(context)(
          f.db.select().from(SessionTable).where(eq(SessionTable.id, f.child)).get().pipe(Effect.orDie),
        )
        const progress = query.pollUnsafe()
        yield* Fiber.interrupt(query)
        expect(progress?._tag).toBe("Success")
        yield* Deferred.succeed(release, undefined)
      })
      const operation =
        kind === "settlement"
          ? f.children.settle(f.link, probe.pipe(Effect.andThen(f.guard)))
          : f.children.deliver(f.link, (commit) =>
              probe.pipe(
                Effect.andThen(
                  sessions.synthetic({
                    id: f.link.notification_id,
                    sessionID: f.parent,
                    text: "verified child completion",
                    resume: false,
                    commit,
                  }),
                ),
              ),
            )
      expect(yield* operation.pipe(Effect.ensuring(Deferred.succeed(release, undefined)))).toBe(true)
      yield* Fiber.join(publication)
      if (kind === "settlement") expect((yield* f.call)?.state.status).toBe("completed")
      if (kind === "notification") {
        expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("delivered")
        expect(yield* SessionInbox.list(f.db, f.parent)).toMatchObject([{ id: f.link.notification_id }])
      }
    }).pipe(Effect.timeout("3 seconds")),
  )

it.live("settles only the exact current prompt, preserves call evidence and makes terminal replay write-free", () =>
  Effect.gen(function* () {
    const f = yield* setup
    expect(yield* f.children.validate(f.link)).toBe(true)
    expect(yield* f.children.result(f.link)).toBeUndefined()
    yield* f.answer("current answer")
    let writes = 0
    yield* f.bus.project(SessionEvent.Tool.Success, () =>
      Effect.sync(() => {
        writes++
      }),
    )
    const before = yield* f.call
    expect(yield* f.children.settle(f.link, f.guard)).toBe(true)
    const after = yield* f.call
    expect(after?.state.status).toBe("completed")
    expect(after?.state.input).toEqual(before?.state.input)
    expect(after?.time.created).toEqual(before?.time.created)
    expect(after?.time.ran).toEqual(before?.time.ran)
    if (after?.state.status !== "completed") return yield* Effect.die("Missing completed call")
    expect(after.state.metadata).toMatchObject({ sessionID: f.child, messageID: f.link.prompt_id })
    expect(after.state.metadata).toMatchObject({ output: "partial", files: ["artifact.txt"] })
    expect(yield* f.children.settle(f.link, f.guard)).toBe(true)
    expect(writes).toBe(1)
  }),
)

for (const change of ["parent event", "progress", "child prompt", "cancellation"] as const)
  it.live(`settlement rolls back its captured result after a concurrent ${change}`, () =>
    Effect.gen(function* () {
      const f = yield* setup
      yield* f.answer("old captured answer")
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const children = yield* SessionChild.make(f.db, f.store, {
        ...f.bus,
        publish: (definition, data, options) =>
          Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(f.bus.publish(definition, data, options)),
          ),
      })
      let published = 0
      yield* f.bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === SessionEvent.Tool.Success.type) published++
        }),
      )
      const settlement = yield* children.settle(f.link).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Effect.gen(function* () {
        yield* Deferred.await(reached)
        if (change === "parent event")
          yield* f.bus.publish(SessionEvent.Renamed, { sessionID: f.parent, title: "changed" })
        if (change === "progress") yield* f.publisher.progress("call-child", { files: ["newer.txt"] })
        if (change === "child prompt") yield* f.admit(SessionMessage.ID.create(), "new current prompt")
        if (change === "cancellation") yield* f.owner.cancel(f.permit)
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
      expect(yield* Fiber.join(settlement)).toBe(false)
      expect((yield* f.call)?.state.status).toBe("running")
      expect(published).toBe(0)
    }).pipe(Effect.timeout("3 seconds")),
  )

it.live("two captured foreground settlers publish one result and keep terminal replay write-free", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("one result")
    const reached = yield* Queue.unbounded<void>()
    const release = yield* Deferred.make<void>()
    const children = yield* SessionChild.make(f.db, f.store, {
      ...f.bus,
      publish: (definition, data, options) =>
        Queue.offer(reached, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(f.bus.publish(definition, data, options)),
        ),
    })
    let published = 0
    yield* f.bus.listen((event) =>
      Effect.sync(() => {
        if (event.type === SessionEvent.Tool.Success.type) published++
      }),
    )
    const first = yield* children.settle(f.link).pipe(Effect.forkScoped({ startImmediately: true }))
    const second = yield* children.settle(f.link).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Queue.take(reached).pipe(
      Effect.andThen(Queue.take(reached)),
      Effect.ensuring(Deferred.succeed(release, undefined)),
    )
    expect([yield* Fiber.join(first), yield* Fiber.join(second)].sort()).toEqual([false, true])
    expect(yield* f.children.settle(f.link)).toBe(true)
    expect(published).toBe(1)
  }).pipe(Effect.timeout("3 seconds")),
)

for (const consumed of [false, true])
  nativeIt.live(
    `notification receipt reconciles a ${consumed ? "consumed" : "pending"} first admission atomically`,
    () =>
      Effect.gen(function* () {
        const f = yield* setup
        const sessions = yield* Session.Service
        yield* f.answer("done")
        yield* f.children.promote(f.link.prompt_id)
        yield* f.owner.settle(f.permit, "completed")
        expect(yield* f.children.claim(f.link)).toBe(true)
        yield* sessions.synthetic({
          id: f.link.notification_id,
          sessionID: f.parent,
          text: "first wins",
          resume: false,
        })
        if (consumed) yield* SessionInbox.promoteExact(f.db, f.bus, f.parent, f.link.notification_id, Effect.void)
        let enqueued = 0
        yield* f.bus.listen((event) =>
          Effect.sync(() => {
            if (event.type === SessionEvent.InboxEnqueued.type) enqueued++
          }),
        )
        expect(
          yield* f.children.deliver(f.link, (commit) =>
            sessions.synthetic({
              id: f.link.notification_id,
              sessionID: f.parent,
              text: "ignored retry",
              resume: false,
              commit,
            }),
          ),
        ).toBe(true)
        expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("delivered")
        expect(enqueued).toBe(0)
        const notice = consumed
          ? (yield* f.store.message(f.link.notification_id))?.message
          : (yield* SessionInbox.find(f.db, f.link.notification_id))?.payload
        expect(notice).toMatchObject({ text: "first wins" })
      }),
  )

nativeIt.live("cancellation after notification pre-read rolls back native synthetic admission and receipt", () =>
  Effect.gen(function* () {
    const f = yield* setup
    const sessions = yield* Session.Service
    yield* f.answer("done")
    yield* f.children.promote(f.link.prompt_id)
    yield* f.owner.settle(f.permit, "completed")
    expect(yield* f.children.claim(f.link)).toBe(true)
    expect(
      yield* f.children.deliver(f.link, (commit) =>
        Effect.gen(function* () {
          const permit = yield* f.owner.begin(f.parent, false, true)
          if (!permit) return yield* Effect.die("Missing new parent generation")
          expect(yield* f.owner.cancel(permit)).toBe(true)
        }).pipe(
          Effect.andThen(
            sessions.synthetic({
              id: f.link.notification_id,
              sessionID: f.parent,
              text: "must roll back",
              resume: false,
              commit,
            }),
          ),
        ),
      ),
    ).toBe(false)
    expect(yield* SessionInbox.find(f.db, f.link.notification_id)).toBeUndefined()
    expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("claimed")
    yield* f.children.release(f.link)
    expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("pending")
  }),
)

it.live("does not use a previous answer or an answer following a newer prompt", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("first answer")
    const next = SessionMessage.ID.create()
    yield* f.admit(next, "newer prompt")
    expect(yield* f.children.result(f.link)).toBeUndefined()
    yield* f.answer("newer answer")
    expect(yield* f.children.result(f.link)).toBeUndefined()
    expect(yield* f.children.settle(f.link)).toBe(false)
    expect((yield* f.call)?.state.status).toBe("running")
  }),
)

it.live("rejects mismatched call, prompt evidence and placement", () =>
  Effect.gen(function* () {
    const f = yield* setup
    expect(yield* f.children.validate({ ...f.link, parent_call_id: "another-call" })).toBe(false)
    yield* f.publisher.progress("call-child", { sessionID: f.child, messageID: SessionMessage.ID.create() })
    expect(yield* f.children.validate(f.link)).toBe(false)
    yield* f.db.update(SessionTable).set({ directory: "/other" }).where(eq(SessionTable.id, f.child))
    expect(yield* f.children.validate(f.link)).toBe(false)
    yield* f.answer("ignored")
    expect(yield* f.children.settle(f.link)).toBe(false)
  }),
)

it.live(
  "a reused provider call binds only its new child prompt and cannot inherit the old child result or notification",
  () =>
    Effect.gen(function* () {
      const f = yield* setup
      yield* f.answer("old answer")
      yield* f.children.promote(f.link.prompt_id)
      yield* f.publisher.close
      const publisher = createStreamEventPublisher(f.bus, {
        sessionID: f.parent,
        assistantMessageID: f.link.parent_message_id,
        agent: Agent.defaultID,
        model,
        metadataKey: "fake",
        started: 300,
        valid: f.owner.valid(f.permit),
        retain: (assistantID, attemptID, callID, evidence) =>
          f.owner.retain(f.permit, assistantID, attemptID, callID, evidence),
      })
      yield* publisher.publish({ type: "tool-call", id: "call-child", name: "subagent", input: { prompt: "current" } })
      expect(yield* f.children.validate(f.link)).toBe(false)
      const promptID = SessionMessage.ID.create()
      const link = yield* f.children.register({
        prompt_id: promptID,
        child_id: f.child,
        parent_id: f.parent,
        parent_message_id: f.link.parent_message_id,
        parent_call_id: "call-child",
        directory: "/project",
        agent: Agent.defaultID,
        model,
        description: "new child prompt",
        source: "tool",
        input: { prompt: "current" },
        mode: "foreground",
      })
      if (!link) return yield* Effect.die("Missing new child link")
      yield* publisher.progress("call-child", { sessionID: f.child, messageID: promptID, files: ["new.txt"] })
      yield* f.publisher.progress("call-child", {
        sessionID: f.child,
        messageID: f.link.prompt_id,
        files: ["stale.txt"],
      })
      yield* f.publisher.toolExecution("call-child", "subagent", { content: [{ type: "text", text: "stale answer" }] })
      expect(yield* f.children.settle(f.link)).toBe(false)
      expect(yield* f.children.result(link)).toBeUndefined()
      yield* f.admit(promptID, "new current")
      yield* f.answer("new answer")
      expect(yield* f.children.settle(link)).toBe(true)
      const call = yield* f.call
      if (call?.state.status !== "completed") return yield* Effect.die("Missing current result")
      expect(call.state.content).toEqual([{ type: "text", text: "new answer" }])
      expect(call.state.metadata?.files).toEqual(["new.txt"])
      expect(call.state.metadata?.messageID).toBe(promptID)
      yield* f.owner.settle(f.permit, "completed")
      expect(yield* f.children.claim(f.link)).toBe(false)
      yield* publisher.close
    }),
)

it.live("cancellation and stale parent fences reject late settlement without changing the call", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("late")
    yield* f.owner.settle(f.permit, "parked")
    const next = yield* SessionExecutionStore.make(f.db)
    expect(yield* next.begin(f.parent, true)).toBeDefined()
    expect(Exit.isFailure(yield* Effect.exit(f.children.settle(f.link, f.guard)))).toBe(true)
    yield* f.children.cancel(f.parent)
    expect(yield* f.children.settle(f.link)).toBe(false)
    expect((yield* f.call)?.state.status).toBe("running")
  }),
)

it.live("child failure is an explicit error rather than a successful result", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("incomplete", "length")
    expect(yield* f.children.result(f.link)).toEqual({
      status: "error",
      error: "Current child response did not finish successfully",
    })
    expect(yield* f.children.settle(f.link)).toBe(true)
    expect((yield* f.call)?.state.status).toBe("error")
  }),
)

it.live("parent cancellation after child completion prevents foreground settlement", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("completed before Stop")
    expect(yield* f.children.result(f.link)).toMatchObject({ status: "completed" })
    yield* f.owner.cancel(f.permit)
    yield* f.children.cancel(f.parent)
    expect(yield* f.children.settle(f.link)).toBe(false)
    expect((yield* f.call)?.state.status).toBe("running")
    expect((yield* f.owner.read(f.parent))?.desired_active).toBe(false)
  }),
)

it.live("a live child execution cannot be treated as settled from a terminal-looking assistant", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("not yet joined")
    const permit = yield* f.owner.begin(f.child)
    if (!permit) return yield* Effect.die("Missing child owner")
    expect(yield* f.children.result(f.link)).toBeUndefined()
    yield* f.owner.settle(permit, "completed")
    expect(yield* f.children.result(f.link)).toEqual({ status: "completed", output: "not yet joined" })
  }),
)

it.live("notification claim is exact-call, single-owner and restored pending on failed admission", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.children.promote(f.link.prompt_id)
    yield* f.owner.settle(f.permit, "completed")
    const second = yield* SessionChild.make(f.db, f.store, f.bus)
    expect(yield* second.claim({ ...f.link, parent_call_id: "stale-call" })).toBe(false)
    expect(yield* f.children.claim(f.link)).toBe(true)
    expect(yield* second.claim(f.link)).toBe(false)
    expect(Exit.isFailure(yield* Effect.exit(f.children.deliver(f.link, () => Effect.die("admission failed"))))).toBe(
      true,
    )
    expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("claimed")
    yield* f.children.release(f.link)
    expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("pending")
    expect(yield* second.claim(f.link)).toBe(true)
    let sends = 0
    expect(
      yield* f.children.deliver(f.link, () =>
        Effect.sync(() => {
          sends++
        }),
      ),
    ).toBe(false)
    expect(sends).toBe(0)
    expect(
      yield* second.deliver(f.link, (commit) =>
        SessionInbox.Service.use((inbox) =>
          inbox.admit({
            id: f.link.notification_id,
            sessionID: f.parent,
            item: { type: "synthetic", delivery: "steer", payload: { text: "verified completion" } },
            commit,
          }),
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              sends++
            }),
          ),
        ),
      ),
    ).toBe(true)
    expect(
      yield* second.deliver(f.link, () =>
        Effect.sync(() => {
          sends++
        }),
      ),
    ).toBe(false)
    expect(sends).toBe(1)
  }),
)

it.live("cancellation between claim and admission wins and cannot be undone by a later parent execution", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.children.promote(f.link.prompt_id)
    yield* f.owner.settle(f.permit, "completed")
    expect(yield* f.children.claim(f.link)).toBe(true)
    yield* f.owner.cancel(f.permit)
    yield* f.children.cancel(f.parent)
    let sends = 0
    expect(
      yield* f.children.deliver(f.link, () =>
        Effect.sync(() => {
          sends++
        }),
      ),
    ).toBe(false)
    expect(yield* f.owner.begin(f.parent, false, true)).toBeDefined()
    expect(yield* f.children.validate(f.link)).toBe(false)
    expect(sends).toBe(0)
  }),
)

it.live("notification requires a completed parent, not live, unknown or quarantined ownership", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.children.promote(f.link.prompt_id)
    expect(yield* f.children.claim(f.link)).toBe(false)
    yield* f.db
      .update(SessionExecutionTable)
      .set({ process: null })
      .where(eq(SessionExecutionTable.session_id, f.parent))
    expect(yield* f.children.claim(f.link)).toBe(false)
    yield* f.db
      .update(SessionExecutionTable)
      .set({ state: "recovery_needed" })
      .where(eq(SessionExecutionTable.session_id, f.parent))
    expect(yield* f.children.claim(f.link)).toBe(false)
  }),
)

it.effect("notification retries three admissions on the caller clock at one and five seconds", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("done")
    yield* f.children.promote(f.link.prompt_id)
    yield* f.owner.settle(f.permit, "completed")
    const inbox = yield* SessionInbox.Service
    const reached = yield* Queue.unbounded<number>()
    const jobs = yield* Job.make
    let calls = 0
    let acknowledgments = 0
    let notifications = 0
    const delivery = yield* SubagentCompletion.deliverLinked(
      f.children,
      {
        ...SessionExecution.noop(),
        notify: () =>
          Effect.sync(() => {
            notifications++
            return false
          }),
      },
      {
        synthetic: (input) =>
          Effect.gen(function* () {
            calls++
            yield* Queue.offer(reached, calls)
            if (calls < 3) return yield* Effect.die("Controlled admission failure")
            if (!input.id) return yield* Effect.die("Missing stable notification ID")
            return yield* inbox
              .admit({
                id: input.id,
                commit: input.commit,
                sessionID: input.sessionID,
                item: {
                  type: "synthetic",
                  delivery: "steer",
                  payload: { text: input.text, description: input.description, metadata: input.metadata },
                },
              })
              .pipe(Effect.orDie)
          }),
      },
      {
        completeBackground: (id, parent) =>
          Effect.gen(function* () {
            acknowledgments++
            yield* jobs.completeBackground(id, parent)
          }),
      },
      f.link,
    ).pipe(Effect.forkScoped({ startImmediately: true }))
    expect(yield* Queue.take(reached)).toBe(1)
    yield* TestClock.adjust("999 millis")
    expect(calls).toBe(1)
    yield* TestClock.adjust("1 millis")
    expect(yield* Queue.take(reached)).toBe(2)
    yield* TestClock.adjust("4999 millis")
    expect(calls).toBe(2)
    yield* TestClock.adjust("1 millis")
    expect(yield* Queue.take(reached)).toBe(3)
    yield* Fiber.join(delivery)
    expect(acknowledgments).toBe(1)
    expect(notifications).toBe(1)
    expect(yield* f.db.select().from(SessionInboxTable).where(eq(SessionInboxTable.id, f.link.notification_id)).get()).toMatchObject({
      wake_on_restart: true,
    })
    expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("delivered")
    expect(yield* SessionInbox.list(f.db, f.parent)).toMatchObject([{ id: f.link.notification_id }])
  }),
)

for (const change of ["orphan", "new prompt"] as const)
  nativeIt.live(`nested notification rejects a concurrent ${change} without consuming adjacent work`, () =>
    Effect.gen(function* () {
      const f = yield* setup
      const sessions = yield* Session.Service
      const inbox = yield* SessionInbox.Service
      const queued = SessionMessage.ID.create()
      yield* f.answer("original")
      yield* f.children.promote(f.link.prompt_id)
      yield* f.owner.settle(f.permit, "completed")
      expect(yield* f.children.claim(f.link)).toBe(true)
      const delivered = yield* f.children.deliver(f.link, (commit) =>
        Effect.gen(function* () {
          yield* inbox.admit({
            id: queued,
            sessionID: f.parent,
            item: { type: "user", delivery: "queue", payload: { text: "later" } },
          })
          if (change === "orphan")
            yield* f.db.update(SessionTable).set({ parent_id: Session.ID.create() }).where(eq(SessionTable.id, f.parent))
          else yield* f.admit(SessionMessage.ID.create(), "replacement")
          return yield* sessions.synthetic({
            id: f.link.notification_id,
            sessionID: f.parent,
            text: "original",
            resume: false,
            commit,
          })
        }),
      )
      expect(delivered).toBe(false)
      yield* f.children.release(f.link)
      expect(yield* f.children.read(f.link.prompt_id)).toMatchObject({
        notification_state: "pending",
        notification_owner: null,
      })
      expect(yield* f.children.claim(f.link)).toBe(false)
      expect(yield* SessionInbox.list(f.db, f.parent)).toMatchObject([{ id: queued, delivery: "queue" }])
    }),
  )

it.live("lost acknowledgment after committed admission reconciles the stable notice without a second admission", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("done")
    yield* f.children.promote(f.link.prompt_id)
    yield* f.owner.settle(f.permit, "completed")
    const inbox = yield* SessionInbox.Service
    const jobs = yield* Job.make
    let admissions = 0
    let acknowledgments = 0
    let notifications = 0
    const root = yield* setup
    yield* f.db.update(SessionTable).set({ parent_id: root.child }).where(eq(SessionTable.id, f.parent))
    const queued = SessionMessage.ID.create()
    const delivery = () =>
      SubagentCompletion.deliverLinked(
        f.children,
        {
          ...SessionExecution.noop(),
          notify: (parent, id) =>
            Effect.sync(() => {
              expect([parent, id]).toEqual([f.parent, f.link.notification_id])
              notifications++
              return false
            }),
        },
        {
          synthetic: (input) =>
            Effect.gen(function* () {
              admissions++
              if (!input.id) return yield* Effect.die("Missing stable notification ID")
              return yield* inbox
                .admit({
                  id: input.id,
                  commit: input.commit,
                  sessionID: input.sessionID,
                  item: { type: "synthetic", delivery: "steer", payload: { text: input.text } },
                })
                .pipe(Effect.orDie)
            }),
        },
        {
          completeBackground: (id, parent) =>
            Effect.suspend(() =>
              ++acknowledgments === 1 ? Effect.die("Lost acknowledgment") : jobs.completeBackground(id, parent),
            ),
        },
        f.link,
      )
    expect(Exit.isFailure(yield* Effect.exit(delivery()))).toBe(true)
    expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("delivered")
    expect(notifications).toBe(0)
    yield* inbox.admit({
      id: queued,
      sessionID: f.parent,
      item: { type: "user", delivery: "queue", payload: { text: "later" } },
    })
    expect(yield* SessionInbox.list(f.db, f.parent)).toHaveLength(2)
    yield* delivery()
    expect(yield* f.db.select().from(SessionInboxTable).where(eq(SessionInboxTable.id, f.link.notification_id)).get()).toMatchObject({
      wake_on_restart: true,
    })
    expect(admissions).toBe(1)
    expect(acknowledgments).toBe(2)
    yield* SessionInbox.promoteExact(f.db, f.bus, f.parent, f.link.notification_id, Effect.void)
    expect(yield* f.store.message(f.link.notification_id)).toMatchObject({
      sessionID: f.parent,
      message: { type: "synthetic", text: expect.stringContaining("done") },
    })
    expect(notifications).toBe(1)
    expect(yield* SessionInbox.list(f.db, f.parent)).toMatchObject([{ id: queued, delivery: "queue" }])
  }),
)

it.effect("exhausted local notification retries retain pending delivery for a replacement sender", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("done")
    yield* f.children.promote(f.link.prompt_id)
    yield* f.owner.settle(f.permit, "completed")
    const reached = yield* Queue.unbounded<number>()
    let admissions = 0
    let acknowledgments = 0
    const delivery = yield* SubagentCompletion.deliverLinked(
      f.children,
      SessionExecution.noop(),
      {
        synthetic: () =>
          Effect.gen(function* () {
            yield* Queue.offer(reached, ++admissions)
            return yield* Effect.die("Controlled persistent admission failure")
          }),
      },
      {
        completeBackground: () =>
          Effect.sync(() => {
            acknowledgments++
          }),
      },
      f.link,
    ).pipe(Effect.forkScoped({ startImmediately: true }))
    expect(yield* Queue.take(reached)).toBe(1)
    yield* TestClock.adjust("1 second")
    expect(yield* Queue.take(reached)).toBe(2)
    yield* TestClock.adjust("5 seconds")
    expect(yield* Queue.take(reached)).toBe(3)
    yield* Fiber.join(delivery)
    expect(admissions).toBe(3)
    expect(acknowledgments).toBe(0)
    expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("pending")
    expect(yield* SessionInbox.list(f.db, f.parent)).toHaveLength(0)
    const replacement = yield* SessionChild.make(f.db, f.store, f.bus)
    expect(yield* replacement.claim(f.link)).toBe(true)
    yield* replacement.release(f.link)
  }),
)

it.effect("interrupting notification admission releases its claim before a replacement sender", () =>
  Effect.gen(function* () {
    const f = yield* setup
    yield* f.answer("done")
    yield* f.children.promote(f.link.prompt_id)
    yield* f.owner.settle(f.permit, "completed")
    const reached = yield* Queue.unbounded<void>()
    let acknowledgments = 0
    const delivery = yield* SubagentCompletion.deliverLinked(
      f.children,
      SessionExecution.noop(),
      {
        synthetic: () => Queue.offer(reached, undefined).pipe(Effect.andThen(Effect.never)),
      },
      {
        completeBackground: () =>
          Effect.sync(() => {
            acknowledgments++
          }),
      },
      f.link,
    ).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Queue.take(reached)
    yield* Fiber.interrupt(delivery)
    expect((yield* f.children.read(f.link.prompt_id))?.notification_state).toBe("pending")
    expect(acknowledgments).toBe(0)
    const replacement = yield* SessionChild.make(f.db, f.store, f.bus)
    expect(yield* replacement.claim(f.link)).toBe(true)
    yield* replacement.release(f.link)
  }),
)

const setup = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const store = yield* SessionStore.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
  const parent = Session.ID.create()
  const child = Session.ID.create()
  yield* db.insert(SessionTable).values(
    [parent, child].map((id) => ({
      id,
      parent_id: id === child ? parent : undefined,
      project_id: Project.ID.global,
      directory: "/project",
      slug: id,
      version: "test",
      agent: Agent.defaultID,
      model,
    })),
  )
  const owner = yield* SessionExecutionStore.make(db)
  const permit = yield* owner.begin(parent)
  if (!permit) return yield* Effect.die("Missing parent owner")
  const children = yield* SessionChild.make(db, store, bus)
  const messageID = SessionMessage.ID.create()
  const promptID = SessionMessage.ID.create()
  const publisher = createStreamEventPublisher(bus, {
    sessionID: parent,
    assistantMessageID: messageID,
    agent: Agent.defaultID,
    model,
    metadataKey: "fake",
    started: 100,
    valid: owner.valid(permit),
    retain: (assistantID, attemptID, callID, evidence) =>
      owner.retain(permit, assistantID, attemptID, callID, evidence),
  })
  yield* publisher.publish({ type: "tool-call", id: "call-child", name: "subagent", input: { prompt: "current" } })
  yield* publisher.progress("call-child", {
    sessionID: child,
    messageID: promptID,
    output: "partial",
    files: ["artifact.txt"],
  })
  const link = yield* children.register({
    prompt_id: promptID,
    child_id: child,
    parent_id: parent,
    parent_message_id: messageID,
    parent_call_id: "call-child",
    directory: "/project",
    agent: Agent.defaultID,
    model,
    description: "child",
    source: "tool",
    input: { prompt: "current" },
    mode: "foreground",
  })
  if (!link) return yield* Effect.die("Missing child link")
  expect(link.original_input).toEqual({ prompt: "current" })
  expect(yield* store.get(child)).toMatchObject({ parentID: parent, agent: Agent.defaultID, model })
  const inbox = yield* SessionInbox.Service
  const admit = Effect.fnUntraced(function* (id: SessionMessage.ID, text: string) {
    yield* inbox.admit({ id, sessionID: child, item: { type: "user", delivery: "steer", payload: { text } } })
    yield* SessionInbox.promoteExact(db, bus, child, id, Effect.void)
  })
  yield* admit(promptID, "current")
  const answer = (text: string, reason: "stop" | "length" = "stop") =>
    Effect.gen(function* () {
      const assistantMessageID = SessionMessage.ID.create()
      const output = createStreamEventPublisher(bus, {
        sessionID: child,
        assistantMessageID,
        agent: Agent.defaultID,
        model,
        metadataKey: "fake",
        started: 200,
      })
      yield* output.publish({ type: "text-start", id: "text" })
      yield* output.publish({ type: "text-delta", id: "text", text })
      yield* output.publish({ type: "text-end", id: "text" })
      yield* bus.publish(SessionEvent.Step.Ended, {
        sessionID: child,
        assistantMessageID,
        finish: reason,
        tokens,
        cost: Money.USD.zero,
      })
      yield* output.close
    })
  return {
    db,
    bus,
    store,
    owner,
    permit,
    parent,
    child,
    children,
    link,
    publisher,
    admit,
    answer,
    guard: owner.valid(permit).pipe(Effect.flatMap((valid) => (valid ? Effect.void : Effect.die("Stale parent")))),
    call: store
      .message(messageID)
      .pipe(
        Effect.map((value) =>
          value?.message.type === "assistant"
            ? value.message.content.findLast((part) => part.type === "tool")
            : undefined,
        ),
      ),
  }
})
