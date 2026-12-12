import { describe, expect } from "bun:test"
import { Cause, Context, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { eq, sql } from "drizzle-orm"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AbsolutePath } from "@opencode/schema/schema"
import { Project } from "@opencode/schema/project"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { Database } from "../src/database/database.js"
import { ManagedCommand } from "../src/managed-command.js"
import { ManagedCommandTable } from "../src/managed-command.sql.js"
import { ManagedLinux } from "../src/managed-linux.js"
import { ProjectTable } from "../src/project/sql.js"
import { SessionTable } from "../src/session/sql.js"
import { SessionSchema } from "../src/session/schema.js"
import { SessionExecutionStore } from "../src/session/execution/store.js"
import { SessionRetirement } from "../src/session/retirement.js"
import { RetirementCoverage } from "../src/session/retirement-coverage.js"
import { Bus } from "../src/bus.js"
import { SessionChild } from "../src/session/child.js"
import { SessionStore } from "../src/session/store.js"
import { SessionProjector } from "../src/session/projector.js"
import { SessionMessage } from "../src/session/message.js"
import { createStreamEventPublisher } from "../src/session/runner/publish-stream-event.js"
import { ManagedProfile } from "../src/managed-profile.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { managedFixture } from "./fixture/managed-linux.js"
import { managedCapability } from "./fixture/managed-capability.js"
import { testEffect } from "./lib/effect.js"

const nodes = LayerNode.group([Database.node, ManagedCommand.node, Bus.node, SessionStore.node, SessionProjector.node])
const it = testEffect(AppNodeBuilder.build(nodes))
const nativeIt = testEffect(Layer.empty)

for (const cleanup of ["confirmed", "failed"] as const)
  nativeIt.live(`captured cancellation preserves resolved ${cleanup} cleanup and durable evidence after reopen`, () =>
    Effect.gen(function* () {
      const temporary = yield* tmpdirScoped()
      const filename = path.join(temporary.path, "captured.sqlite")
      const first = yield* connection(filename, temporary.path)
      const root = yield* seed(first.db)
      const ownership = yield* SessionExecutionStore.make(first.db)
      const permit = yield* ownership.begin(root)
      if (!permit) return yield* Effect.die("Missing fixture execution")
      const result = { cleanup, dispatched: true }
      const completion = Promise.withResolvers<typeof result>()
      const authorized = Promise.withResolvers<void>()
      const running = yield* first.commands
        .runPrepared(
          permit,
          Effect.succeed({
            startPaused: () => Promise.resolve(true),
            authorize: () => {
              authorized.resolve()
              return true
            },
            completion: completion.promise,
            cancel: () => {
              completion.resolve(result)
              return completion.promise
            },
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.addFinalizer(() => Effect.sync(() => completion.resolve(result)))
      yield* Effect.promise(() => authorized.promise)
      const captured = ManagedCommand.capture([root])
      expect(captured).toHaveLength(1)
      const exits = yield* Effect.forEach(captured, Effect.exit)
      expect(exits.map(Exit.isFailure)).toEqual([cleanup === "failed"])
      if (cleanup === "failed" && exits[0] && Exit.isFailure(exits[0]))
        expect(Cause.pretty(exits[0].cause)).toContain("Managed command cleanup failed")
      const completed = yield* Fiber.join(running)
      expect(completed.result).toEqual(result)
      expect(ManagedCommand.capture([root])).toEqual([])
      yield* SessionRetirement.make(first.db).retire(root)
      yield* first.db.delete(SessionTable)
      yield* Scope.close(first.scope, Exit.void)
      const reopened = yield* connection(filename, temporary.path)
      expect(yield* reopened.db.select().from(ManagedCommandTable).get()).toMatchObject({
        root_id: root,
        state: cleanup === "failed" ? "unknown" : "confirmed",
      })
      expect(yield* ManagedCommand.unresolved(reopened.db, root)).toBe(cleanup === "failed")
      expect(Exit.isFailure(yield* Effect.exit(reopened.db.delete(ManagedCommandTable)))).toBe(true)
    }),
  )

it.effect("prepared remote commands retain real completion evidence without OS fields", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const commands = yield* ManagedCommand.Service
    const root = yield* seed(db)
    const ownership = yield* SessionExecutionStore.make(db)
    const permit = yield* ownership.begin(root)
    if (!permit) return yield* Effect.die("Missing fixture execution")
    const result = { cleanup: "confirmed" as const, dispatched: true }
    const completed = yield* commands.runPrepared(
      permit,
      Effect.succeed({
        startPaused: () => Promise.resolve(true),
        authorize: () => true,
        completion: Promise.resolve(result),
        cancel: () => Promise.resolve(result),
      }),
    )
    expect(completed.result).toEqual(result)
    const row = yield* db
      .select()
      .from(ManagedCommandTable)
      .where(eq(ManagedCommandTable.id, completed.commandID))
      .get()
    expect(row?.state).toBe("confirmed")
    expect(JSON.parse(row?.evidence ?? "null")).toEqual({ kind: "workqueue", cleanup: "confirmed", dispatched: true })
    expect(yield* ManagedCommand.unresolved(db, root)).toBe(false)
  }),
)

it.effect("admission preserves the original native fence and refuses stale, inactive and retired executions", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const commands = yield* ManagedCommand.Service
    const root = yield* seed(db)
    const ownership = yield* SessionExecutionStore.make(db)
    const permit = yield* ownership.begin(root)
    if (!permit) return yield* Effect.die("Missing fixture execution")
    const row = yield* commands.admit(permit)
    expect(row).toMatchObject({ session_id: root, root_id: root, state: "pending", fence: permit.fence })
    for (const change of [{ fence: permit.fence + 1 }, { owner: "foreign" }, { id: "foreign" }, { lineage: "foreign" }])
      expect(Exit.isFailure(yield* Effect.exit(commands.admit({ ...permit, ...change })))).toBe(true)
    yield* ownership.cancel(permit)
    expect(Exit.isFailure(yield* Effect.exit(commands.admit(permit)))).toBe(true)
    yield* SessionRetirement.make(db).retire(root)
    expect(Exit.isFailure(yield* Effect.exit(commands.admit(permit)))).toBe(true)
    expect(yield* db.select().from(ManagedCommandTable)).toHaveLength(1)
  }),
)

it.effect(
  "generation records out-and-back ancestry and deletion/reconstruction without invalidating unrelated roots",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const commands = yield* ManagedCommand.Service
      const root = yield* seed(db)
      const other = yield* seed(db)
      const child = yield* seed(db, root)
      const ownership = yield* SessionExecutionStore.make(db)
      const permit = yield* ownership.begin(child)
      if (!permit) return yield* Effect.die("Missing fixture execution")
      const before = yield* commands.admit(permit)
      yield* db.update(SessionTable).set({ parent_id: other }).where(eq(SessionTable.id, child))
      yield* db.update(SessionTable).set({ parent_id: root }).where(eq(SessionTable.id, child))
      const after = yield* commands.admit(permit)
      expect(after.root_id).toBe(root)
      expect(after.generation).toBeGreaterThan(before.generation)
      yield* seed(db, other)
      expect((yield* commands.admit(permit)).generation).toBe(after.generation)
      yield* db.delete(SessionTable).where(eq(SessionTable.id, child))
      yield* seed(db, root, child)
      const replacement = yield* ownership.begin(child)
      if (!replacement) return yield* Effect.die("Missing replacement execution")
      expect((yield* commands.admit(replacement)).generation).toBeGreaterThan(after.generation)
      expect(yield* ManagedCommand.unresolved(db, root)).toBe(true)
      expect(yield* db.select().from(ManagedCommandTable)).toHaveLength(4)
    }),
)

it.effect("cycles and ambiguous native/projected parents fail closed", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const commands = yield* ManagedCommand.Service
    const root = yield* seed(db)
    const child = yield* seed(db, root)
    const owner = yield* SessionExecutionStore.make(db)
    const permit = yield* owner.begin(child)
    if (!permit) return yield* Effect.die("Missing fixture execution")
    yield* db.update(SessionTable).set({ parent_id: child }).where(eq(SessionTable.id, root))
    expect(Exit.isFailure(yield* Effect.exit(commands.admit(permit)))).toBe(true)
  }),
)

nativeIt.live("unobserved cleanup stays unknown across deletion and database reopen", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const filename = path.join(temporary.path, "unknown.sqlite")
    const first = yield* connection(filename, temporary.path)
    const root = yield* seed(first.db)
    const ownership = yield* SessionExecutionStore.make(first.db)
    const permit = yield* ownership.begin(root)
    if (!permit) return yield* Effect.die("Missing fixture execution")
    const row = yield* first.commands.admit(permit)
    yield* first.db.run(
      sql`UPDATE managed_command SET state = 'unknown', evidence = '{"cleanup":"failed","cleanupError":"owner disappeared without independent observations"}' WHERE id = ${row.id}`,
    )
    yield* SessionRetirement.make(first.db).retire(root)
    yield* first.db.delete(SessionTable)
    const reopened = yield* connection(filename, temporary.path)
    expect(yield* ManagedCommand.unresolved(reopened.db, root)).toBe(true)
    expect(yield* reopened.db.select().from(ManagedCommandTable).get()).toMatchObject({
      root_id: root,
      state: "unknown",
    })
    expect(Exit.isFailure(yield* Effect.exit(reopened.db.delete(ManagedCommandTable)))).toBe(true)
    expect(
      Exit.isFailure(
        yield* Effect.exit(reopened.db.update(ManagedCommandTable).set({ root_id: SessionSchema.ID.create() })),
      ),
    ).toBe(true)
  }),
)

describe.skipIf(!managedCapability.available)("managed command native ownership", () => {
  for (const change of [
    "retire",
    "generation",
    "parent-stop",
    "parent-stop-task",
    "task-none",
    "parent-completed",
    "link",
    "commit-failure",
    "closed-gate",
    "authorized-retire",
    "none",
  ] as const) {
    nativeIt.live(`real two-connection authorization: ${change}`, () =>
      Effect.gen(function* () {
        const temporary = yield* tmpdirScoped()
        const filename = path.join(temporary.path, "command.sqlite")
        const first = yield* connection(filename, temporary.path)
        const second = yield* connection(filename, temporary.path)
        const db = first.db
        const commands = first.commands
        const root = yield* seed(db)
        const other = yield* seed(db)
        const child = yield* seed(db, root)
        const owner = yield* SessionExecutionStore.make(db)
        const parent = yield* owner.begin(root)
        const permit = yield* owner.begin(child)
        if (!permit || !parent) return yield* Effect.die("Missing fixture executions")
        if (change === "parent-stop" || change === "parent-completed" || change === "link")
          yield* queueLink(db, root, child, parent.id)
        if (change === "parent-stop-task" || change === "task-none") {
          const messageID = SessionMessage.ID.create()
          const publisher = createStreamEventPublisher(first.bus, {
            sessionID: root,
            assistantMessageID: messageID,
            agent: Agent.ID.make("build"),
            model: Model.Ref.parse("test/test"),
            metadataKey: "test",
            started: 0,
          })
          yield* Effect.addFinalizer(() => publisher.close)
          yield* publisher.publish({
            type: "tool-call",
            id: "call-child",
            name: "subagent",
            input: { prompt: "controlled child" },
          })
          const children = yield* SessionChild.make(db, first.store, first.bus)
          expect(
            yield* children.register({
              prompt_id: SessionMessage.ID.create(),
              child_id: child,
              parent_id: root,
              parent_message_id: messageID,
              parent_call_id: "call-child",
              directory: "/project",
              agent: Agent.ID.make("build"),
              model: Model.Ref.parse("test/test"),
              description: "controlled Task",
              source: "tool",
              input: { prompt: "controlled child" },
              mode: "foreground",
            }),
          ).toBeDefined()
        }
        const row = yield* commands.admit(permit)
        const fixture = yield* Effect.acquireRelease(Effect.promise(managedFixture), (fixture) =>
          Effect.promise(() => fixture[Symbol.asyncDispose]()),
        )
        const handle = yield* Effect.acquireRelease(
          Effect.promise(() =>
            ManagedLinux.prepare({
              workspace: fixture.workspace,
              argv: ["/usr/bin/sh", "-c", "printf authorized; touch ran"],
              timeoutMs: 20_000,
            }),
          ),
          (handle) => Effect.promise(() => handle.cancel()),
        )
        if (change !== "closed-gate") expect(yield* Effect.promise(() => handle.startPaused())).toBe(true)
        if (change === "retire") yield* SessionRetirement.make(second.db).retire(root)
        if (change === "generation") {
          yield* second.db.update(SessionTable).set({ parent_id: other }).where(eq(SessionTable.id, child))
          yield* second.db.update(SessionTable).set({ parent_id: root }).where(eq(SessionTable.id, child))
        }
        if (change === "parent-stop" || change === "parent-stop-task") {
          yield* second.db.run(
            sql`UPDATE session_execution SET desired_active = 0, state = 'cancelled', fence = fence + 1 WHERE session_id = ${root}`,
          )
          expect(yield* owner.valid(permit)).toBe(true)
        }
        if (change === "link") yield* second.db.run(sql`UPDATE session_child SET current = 0 WHERE child_id = ${child}`)
        if (change === "parent-completed")
          yield* second.db.run(
            sql`UPDATE session_execution SET desired_active = 0, state = 'completed' WHERE session_id = ${root}`,
          )
        if (change === "commit-failure") {
          // A native deferred FK fails at COMMIT, strictly AFTER the real FIFO publication.
          yield* db.run(sql`CREATE TABLE _command_parent(id TEXT PRIMARY KEY)`)
          yield* db.run(
            sql`CREATE TABLE _command_commit_failure(id TEXT REFERENCES _command_parent(id) DEFERRABLE INITIALLY DEFERRED)`,
          )
          yield* db.run(
            sql`CREATE TRIGGER command_commit_failure AFTER UPDATE OF state ON managed_command WHEN NEW.state = 'running' BEGIN INSERT INTO _command_commit_failure VALUES ('missing'); END`,
          )
        }
        const authorization = yield* Effect.exit(commands.authorize(row, permit, handle))
        const allowed =
          change === "none" || change === "task-none" || change === "parent-completed" || change === "authorized-retire"
        expect(Exit.isSuccess(authorization)).toBe(allowed)
        if (change === "commit-failure") {
          if (Exit.isSuccess(authorization)) return yield* Effect.die("Expected commit failure")
          expect(Cause.pretty(authorization.cause)).toContain("FOREIGN KEY constraint failed")
          // Settlement must be performed by the failed transaction's finalizer, not this test.
          expect(yield* db.select().from(ManagedCommandTable).get()).toMatchObject({ state: "confirmed" })
          expect(handle.authorize()).toBe(false)
        }
        const result = yield* Effect.promise(() => (allowed ? (handle.completion ?? handle.cancel()) : handle.cancel()))
        expect(result.cleanup).toBe("confirmed")
        if (allowed) {
          expect(result.stdout.toString()).toBe("authorized")
          expect(yield* Effect.promise(() => Bun.file(path.join(fixture.workspace, "ran")).exists())).toBe(true)
          if (change === "authorized-retire") {
            yield* SessionRetirement.make(second.db).retire(root)
            expect(yield* Effect.promise(() => Bun.file(path.join(fixture.workspace, "ran")).exists())).toBe(true)
          }
        }
        if (!allowed && change !== "commit-failure") {
          expect(yield* Effect.promise(() => Bun.file(path.join(fixture.workspace, "ran")).exists())).toBe(false)
          expect(handle.authorize()).toBe(false)
        }
        yield* commands.settle(row, result)
        expect(yield* db.select().from(ManagedCommandTable).get()).toMatchObject({ state: "confirmed" })
        expect(yield* ManagedCommand.unresolved(second.db, root)).toBe(false)
        expect(
          yield* RetirementCoverage.confirmedEmpty(db, root).pipe(
            Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]")),
          ),
        ).toBe(false)
        yield* db.delete(SessionTable)
        expect(yield* second.db.select().from(ManagedCommandTable).get()).toMatchObject({
          root_id: root,
          state: "confirmed",
        })
      }),
    )
  }
})

function seed(db: Database.Interface["db"], parent?: SessionSchema.ID, id = SessionSchema.ID.create()) {
  return Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
    yield* db.insert(SessionTable).values({
      id,
      parent_id: parent,
      project_id: Project.ID.global,
      directory: "/project",
      slug: id,
      version: "test",
      agent: Agent.ID.make("build"),
      model: Model.Ref.parse("test/test"),
    })
    return id
  })
}

function queueLink(
  db: Database.Interface["db"],
  parent: SessionSchema.ID,
  child: SessionSchema.ID,
  executionID: string,
) {
  return Effect.gen(function* () {
    yield* db.run(
      sql`INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_command_queue', ${parent}, 'synthetic', 1, 0, 0, '{"text":"controlled synthetic queue source","time":{"created":0}}')`,
    )
    yield* db.run(
      sql`INSERT INTO session_child(prompt_id, child_id, parent_id, parent_message_id, parent_call_id, parent_execution_id, directory, agent, model, description, source, input, mode, notification_id) VALUES ('msg_child_command', ${child}, ${parent}, 'msg_command_queue', 'queue-command', ${executionID}, '/project', 'build', '{"id":"test","providerID":"test"}', 'controlled queue fixture', 'queue', '{}', 'background', 'msg_command_notify')`,
    )
  })
}

function connection(filename: string, data: string) {
  return Effect.gen(function* () {
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Database.configured({ path: filename })),
        Global.node.replace(Layer.succeed(Global.Service, Global.make({ data }))),
      ]),
      scope,
    )
    return {
      scope,
      db: Context.get(context, Database.Service).db,
      commands: Context.get(context, ManagedCommand.Service),
      bus: Context.get(context, Bus.Service),
      store: Context.get(context, SessionStore.Service),
    }
  })
}
