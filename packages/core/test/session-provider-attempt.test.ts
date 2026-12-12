import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import type { Snapshot } from "@opencode/schema/snapshot"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionMessage } from "@opencode/core/session/message"
import { createStreamEventPublisher } from "@opencode/core/session/runner/publish-stream-event"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionExecutionToolTable } from "@opencode/core/session/execution/sql"
import { eq } from "drizzle-orm"
import { ProjectTable } from "@opencode/core/project/sql"
import { Project } from "@opencode/schema/project"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionStore.node])),
)

it.effect("closed provider attempts cannot write progress or completion through a reused call ID", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const old = fixture.publisher()
    yield* old.publish({ type: "tool-call", id: "reused", name: "shell", input: { command: "old" } })
    yield* old.close
    const current = fixture.publisher()
    yield* current.publish({ type: "tool-call", id: "reused", name: "shell", input: { command: "new" } })
    yield* current.progress("reused", { output: "new partial", files: ["new.txt"] })
    yield* old.progress("reused", { output: "stale partial", files: ["old.txt"] })
    yield* old.toolExecution("reused", "shell", { content: [{ type: "text", text: "stale completion" }] })
    const message = (yield* fixture.store.context(fixture.id))[0]
    if (message?.type !== "assistant") return yield* Effect.die("Missing assistant")
    expect(message.content.filter((part) => part.type === "tool").at(-1)?.state).toMatchObject({
      status: "running",
      input: { command: "new" },
    })
    expect(yield* fixture.evidence).toMatchObject([{ metadata: { output: "new partial", files: ["new.txt"] } }])
    yield* current.toolExecution("reused", "shell", { content: [{ type: "text", text: "new result" }] })
    yield* current.progress("reused", { output: "late progress" })
    const terminal = (yield* fixture.store.context(fixture.id))[0]
    if (terminal?.type !== "assistant") return yield* Effect.die("Missing terminal assistant")
    expect(terminal.content.filter((part) => part.type === "tool").at(-1)?.state).toMatchObject({
      status: "completed",
      content: [{ type: "text", text: "new result" }],
      metadata: { output: "new partial" },
    })
  }),
)

it.effect("early metadata and completion are retained by their provider attempt before call consumption", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const publisher = fixture.publisher()
    yield* publisher.progress("early", { output: "partial", files: ["artifact.txt"] })
    yield* publisher.toolExecution("early", "shell", {
      content: [{ type: "text", text: "already done" }],
      metadata: { title: "result" },
    })
    yield* publisher.publish({ type: "tool-call", id: "early", name: "shell", input: { command: "once" } })
    const message = (yield* fixture.store.context(fixture.id))[0]
    if (message?.type !== "assistant") return yield* Effect.die("Missing assistant")
    expect(message.content.filter((part) => part.type === "tool")[0]?.state).toMatchObject({
      status: "completed",
      input: { command: "once" },
      content: [{ type: "text", text: "already done" }],
      metadata: { output: "partial", files: ["artifact.txt"], title: "result" },
    })
  }),
)

it.effect("a failed tool retains its latest child metadata and original start without leaking to another call", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const publisher = fixture.publisher()
    yield* publisher.publish({ type: "tool-call", id: "child", name: "subagent", input: { prompt: "child work" } })
    const started = (yield* fixture.store.context(fixture.id))[0]
    if (started?.type !== "assistant") return yield* Effect.die("Missing started assistant")
    const original = started.content.find((part) => part.type === "tool")
    if (original?.type !== "tool") return yield* Effect.die("Missing started tool")
    expect(original.time.ran).toBeDefined()
    yield* publisher.progress("child", { sessionID: "ses_original_child", output: "first partial" })
    yield* TestClock.adjust("250 millis")
    yield* publisher.progress("child", {
      sessionID: "ses_original_child",
      output: "latest partial",
      files: ["child.txt"],
    })
    yield* publisher.failTool("child", { type: "tool.execution", message: "Child failed" })
    yield* publisher.publish({ type: "tool-call", id: "other", name: "shell", input: { command: "other" } })
    yield* publisher.toolExecution("other", "shell", { content: [{ type: "text", text: "other result" }] })
    const finished = (yield* fixture.store.context(fixture.id))[0]
    if (finished?.type !== "assistant") return yield* Effect.die("Missing finished assistant")
    const tools = finished.content.filter((part) => part.type === "tool")
    expect(tools[0]?.time.ran).toEqual(original.time.ran)
    expect(tools[0]?.state).toMatchObject({
      status: "error",
      input: { prompt: "child work" },
      metadata: { sessionID: "ses_original_child", output: "latest partial", files: ["child.txt"] },
    })
    expect(tools[1]?.state).toMatchObject({ status: "completed", input: { command: "other" } })
    const other = tools[1]?.state
    if (other?.status !== "completed") return yield* Effect.die("Missing completed unrelated tool")
    expect(other.metadata?.sessionID).toBeUndefined()
    expect(yield* fixture.evidence).toEqual([])
  }),
)

it.effect("an old provider callback awaiting its snapshot cannot publish after ownership handoff", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const publisher = fixture.publisher(
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(undefined)),
    )
    const pending = yield* publisher.publish({ type: "text-start", id: "pending" }).pipe(Effect.forkChild)
    yield* Deferred.await(started)
    const successor = yield* fixture.handoff
    yield* Deferred.succeed(release, undefined)
    const result = yield* Fiber.await(pending)
    expect(successor).toBeDefined()
    expect(Exit.isFailure(result)).toBe(true)
    expect(yield* fixture.store.context(fixture.id)).toEqual([])
  }),
)

it.effect("an attempt can settle an existing tool while cancellation blocks provider events", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    let stopping = false
    const publisher = fixture.publisher(
      undefined,
      Effect.sync(() => !stopping),
    )
    yield* publisher.publish({ type: "tool-call", id: "started", name: "shell", input: { command: "once" } })
    yield* publisher.progress("started", { output: "partial" })
    stopping = true
    yield* publisher.publish({ type: "tool-call", id: "late", name: "shell", input: { command: "never" } })
    yield* publisher.failUnsettledTools({ type: "aborted", message: "Tool execution interrupted" })
    yield* publisher.failAssistant({ type: "aborted", message: "Step interrupted" })
    yield* publisher.publishStepFailure()
    const message = (yield* fixture.store.context(fixture.id))[0]
    if (message?.type !== "assistant") return yield* Effect.die("Missing assistant")
    expect(message.error).toMatchObject({ type: "aborted" })
    expect(message.content.filter((part) => part.type === "tool")).toMatchObject([
      { id: "started", state: { status: "error", error: { type: "aborted" }, metadata: { output: "partial" } } },
    ])
    expect(yield* fixture.evidence).toEqual([])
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
    .pipe(Effect.orDie)
  const id = SessionSchema.ID.create()
  const assistantMessageID = SessionMessage.ID.create()
  yield* db
    .insert(SessionTable)
    .values({ id, project_id: Project.ID.global, directory: "/project", slug: id, version: "test" })
    .pipe(Effect.orDie)
  const ownership = yield* SessionExecutionStore.make(db)
  const permit = yield* ownership.begin(id)
  if (!permit) return yield* Effect.die("Missing fixture permit")
  return {
    id,
    store,
    handoff: ownership.settle(permit, "parked").pipe(
      Effect.andThen(SessionExecutionStore.make(db)),
      Effect.flatMap((next) => next.begin(id, true)),
    ),
    evidence: db
      .select()
      .from(SessionExecutionToolTable)
      .where(eq(SessionExecutionToolTable.session_id, id))
      .all()
      .pipe(Effect.orDie),
    publisher: (pendingSnapshot?: Effect.Effect<Snapshot.ID | undefined>, accepting = Effect.succeed(true)) =>
      createStreamEventPublisher(bus, {
        valid: accepting.pipe(Effect.flatMap((active) => (active ? ownership.valid(permit) : Effect.succeed(false)))),
        settlementValid: ownership.valid(permit),
        pendingSnapshot,
        retain: (assistantID, attemptID, callID, evidence) =>
          ownership.retain(permit, assistantID, attemptID, callID, evidence),
        sessionID: id,
        assistantMessageID,
        agent: Agent.defaultID,
        model: Model.Ref.make({ id: Model.ID.make("fake-model"), providerID: Provider.ID.make("fake-provider") }),
        metadataKey: "fake",
        started: 0,
      }),
  }
})
