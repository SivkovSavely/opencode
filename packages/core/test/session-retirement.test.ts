import { expect } from "bun:test"
import { Cause, Context, Effect, Exit, Layer, Result, Scope } from "effect"
import { eq, sql } from "drizzle-orm"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/schema/schema"
import { Project } from "@opencode/schema/project"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionRetirement } from "@opencode/core/session/retirement"
import { RetirementCoverage } from "@opencode/core/session/retirement-coverage"
import { SessionRetirementCoverageTable } from "@opencode/core/session/retirement.sql"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionExecutionTable } from "@opencode/core/session/execution/sql"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(Database.node))

for (const mutation of [
  "child",
  "reparent",
  "execution-child",
  "execution",
  "input",
  "history",
  "untracked",
  "delete",
] as const)
  it.effect(`coverage loses proof irreversibly at the native ${mutation} boundary`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const root = yield* seed(db)
      // Seed the positive evidence to exercise SQLite's real invalidation boundary,
      // independently of the enclosing test process's startup profile.
      yield* db.insert(SessionRetirementCoverageTable).values({ root_id: root, eligible: true })
      if (mutation === "child") yield* seed(db, root)
      if (mutation === "reparent") {
        const child = yield* seed(db)
        yield* db.update(SessionTable).set({ parent_id: root }).where(eq(SessionTable.id, child))
      }
      if (mutation === "execution-child") yield* link(db, root, yield* seed(db))
      if (mutation === "history")
        yield* db.run(sql`INSERT INTO session_message
        (id, session_id, type, seq, time_created, time_updated, data)
        VALUES ('msg_coverage_history', ${root}, 'synthetic', 0, 0, 0, '{"payload":{"text":"fixture history"}}')`)
      if (mutation === "execution") {
        const execution = yield* SessionExecutionStore.make(db)
        yield* execution.begin(root)
      }
      if (mutation === "input")
        yield* SessionQueueStore.make(db).submit(
          { sessionID: root, projectID: Project.ID.global, directory: "/project" },
          {
            id: "coverage-input",
            payload: {
              kind: "prompt",
              text: "input",
              agent: Agent.ID.make("build"),
              model: Model.Ref.parse("synthetic/synthetic"),
            },
          },
        )
      if (mutation === "untracked") yield* RetirementCoverage.invalidate(db, root)
      if (mutation === "delete") yield* db.delete(SessionTable).where(eq(SessionTable.id, root))
      yield* RetirementCoverage.created(db, root)
      expect(yield* db.select().from(SessionRetirementCoverageTable).get()).toMatchObject({
        root_id: root,
        eligible: false,
      })
      expect(yield* RetirementCoverage.confirmedEmpty(db, root)).toBe(false)
    }),
  )

it.effect("fresh enrollment follows captured trusted authority and historical negative evidence wins", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const root = yield* seed(db)
    yield* RetirementCoverage.created(db, root)
    expect(yield* RetirementCoverage.confirmedEmpty(db, root)).toBe(ManagedProfile.startup.coverageEligible)
    yield* db.delete(SessionTable).where(eq(SessionTable.id, root))
    yield* RetirementCoverage.created(db, root)
    expect(yield* RetirementCoverage.confirmedEmpty(db, root)).toBe(false)
  }),
)

it.effect("failure to reserve the terminal fence rolls back the entire retirement barrier", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const root = yield* seed(db)
    const ownership = yield* SessionExecutionStore.make(db)
    const permit = yield* ownership.begin(root)
    if (!permit) return yield* Effect.die(new Error("Missing disposable execution"))
    yield* db.run(sql`CREATE TRIGGER reject_retirement_fixture BEFORE UPDATE ON session_execution
      BEGIN SELECT RAISE(ABORT, 'synthetic terminal failure'); END`)
    const result = yield* Effect.exit(SessionRetirement.make(db).retire(root))
    expect(Exit.isFailure(result)).toBe(true)
    if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("synthetic terminal failure")
    expect(yield* db.all(sql`SELECT * FROM session_retirement`)).toEqual([])
    expect(yield* db.all(sql`SELECT * FROM session_retirement_member`)).toEqual([])
    expect(yield* ownership.valid(permit)).toBe(true)
  }),
)

it.effect("retirement validates true roots against both native graphs with typed failures", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const root = yield* seed(db)
    const projected = yield* seed(db, root)
    const executed = yield* seed(db)
    yield* link(db, root, executed)
    const retirement = SessionRetirement.make(db)
    for (const id of [projected, executed]) {
      const result = yield* Effect.result(retirement.retire(id))
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "RootRetirementError",
        reason: "not_root",
        rootID: id,
      })
    }
    const unknown = SessionSchema.ID.create()
    const result = yield* Effect.result(retirement.retire(unknown))
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "RootRetirementError",
      reason: "not_found",
      rootID: unknown,
    })
    expect(yield* db.all(sql`SELECT * FROM session_retirement`)).toEqual([])
  }),
)

it.effect("union membership is deduplicated, terminal fences advance once, and unrelated work stays open", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const root = yield* seed(db)
    const projected = yield* seed(db, root)
    const executed = yield* seed(db)
    const grandchild = yield* seed(db, executed)
    const unrelated = yield* seed(db)
    yield* link(db, root, projected)
    yield* link(db, projected, executed)
    const first = yield* SessionExecutionStore.make(db)
    const second = yield* SessionExecutionStore.make(db)
    const permit = yield* first.begin(executed)
    if (!permit) return yield* Effect.die("Missing disposable execution")
    yield* first.retry(permit, 123456)
    const retirement = SessionRetirement.make(db)
    const expected = { rootSessionID: root, sessionIDs: [root, projected, executed, grandchild].sort() }
    expect(yield* retirement.retire(root)).toEqual(expected)
    const terminal = yield* first.read(executed)
    expect(terminal).toMatchObject({
      fence: permit.fence + 1,
      state: "cancelled",
      desired_active: false,
      retry_at: null,
    })
    expect(yield* second.valid(permit)).toBe(false)
    expect(yield* second.progress(permit)).toBe(false)
    expect(yield* second.begin(executed, true)).toBeUndefined()
    expect(yield* second.begin(executed, false, true)).toBeUndefined()
    yield* second.prepareChild(executed)
    expect(yield* retirement.retire(root)).toEqual(expected)
    expect(yield* first.read(executed)).toEqual(terminal)
    yield* retirement.assertOpen(unrelated)
    expect(yield* second.begin(unrelated)).toBeDefined()
  }),
)

it.effect("overlapping roots retain their own permanent membership after visible deletion", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const left = yield* seed(db)
    const right = yield* seed(db)
    const shared = yield* seed(db, left)
    yield* link(db, right, shared)
    const ownership = yield* SessionExecutionStore.make(db)
    const permit = yield* ownership.begin(shared)
    if (!permit) return yield* Effect.die("Missing disposable execution")
    const retirement = SessionRetirement.make(db)
    const first = yield* retirement.retire(left)
    const terminal = yield* ownership.read(shared)
    const second = yield* retirement.retire(right)
    expect(first.sessionIDs).toEqual([left, shared].sort())
    expect(second.sessionIDs).toEqual([right, shared].sort())
    expect(yield* ownership.read(shared)).toEqual(terminal)
    const blocked = yield* Effect.result(retirement.assertOpen(shared))
    expect(Result.isFailure(blocked) && blocked.failure).toMatchObject({
      _tag: "RuntimeDrainingError",
      reason: "retired",
      rootID: left,
    })
    yield* db.delete(SessionTable)
    const childResult = yield* Effect.result(retirement.retire(shared))
    expect(Result.isFailure(childResult) && childResult.failure).toMatchObject({ reason: "not_root", rootID: shared })
    expect(yield* retirement.retire(left)).toEqual(first)
    expect(yield* retirement.retire(right)).toEqual(second)
    expect(yield* SessionRetirement.blockingRoot(db, shared)).toBe(left)
  }),
)

it.effect("SQLite rejects child insertion, reparenting, claim and execution reconstruction behind the barrier", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const root = yield* seed(db)
    const child = yield* seed(db)
    const retiredChild = yield* seed(db, root)
    const ownership = yield* SessionExecutionStore.make(db)
    const permit = yield* ownership.begin(root)
    if (!permit) return yield* Effect.die("Missing disposable execution")
    yield* SessionRetirement.make(db).retire(root)
    for (const operation of [
      seed(db, root),
      db.update(SessionTable).set({ parent_id: root }).where(eq(SessionTable.id, child)),
      db.update(SessionTable).set({ time_suspended: 1 }).where(eq(SessionTable.id, root)),
      db
        .update(SessionExecutionTable)
        .set({ desired_active: true, state: "active" })
        .where(eq(SessionExecutionTable.session_id, root)),
      db.insert(SessionExecutionTable).values({ ...permit, session_id: retiredChild }),
      link(db, root, child),
    ].map((operation): Effect.Effect<unknown, unknown> => operation)) {
      const result = yield* Effect.exit(operation)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("session root retired")
    }
    yield* db.delete(SessionTable).where(eq(SessionTable.id, root))
    expect(Exit.isFailure(yield* Effect.exit(seed(db, undefined, root)))).toBe(true)
    yield* SessionRetirement.assertOpen(db, child)
  }),
)

it.effect("retired queue retries reject before success reconciliation and keep the original receipt", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const root = yield* seed(db)
    const queue = SessionQueueStore.make(db)
    const scope = { sessionID: root, projectID: Project.ID.global, directory: "/project" }
    const request = {
      id: "retirement-queue-receipt",
      payload: {
        kind: "prompt" as const,
        text: "original",
        agent: Agent.ID.make("build"),
        model: Model.Ref.parse("synthetic/synthetic"),
      },
    }
    const receipt = yield* queue.submit(scope, request)
    yield* SessionRetirement.make(db).retire(root)
    const result = yield* Effect.result(queue.submit(scope, request))
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "RuntimeDrainingError",
      reason: "retired",
      rootID: root,
    })
    expect((yield* queue.snapshot(scope)).items).toEqual([receipt])
    const claim = yield* Effect.result(
      queue.claim(scope, { owner: "synthetic", intent: "synthetic", delivery: "queue" }),
    )
    expect(Result.isFailure(claim) && claim.failure).toMatchObject({
      _tag: "RuntimeDrainingError",
      reason: "retired",
      rootID: root,
    })
  }),
)

it.live("a second runtime observes committed retirement and projection deletion across database reopen", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const filename = path.join(temporary.path, "retirement.sqlite")
    const firstScope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void))
    const firstContext = yield* Layer.buildWithScope(
      Database.layer({ path: filename }).pipe(
        Layer.provide(Layer.succeed(Global.Service, Global.make({ data: temporary.path }))),
      ),
      firstScope,
    )
    const db = Context.get(firstContext, Database.Service).db
    const root = yield* seed(db)
    const child = yield* seed(db, root)
    yield* db.insert(SessionRetirementCoverageTable).values({ root_id: root, eligible: true })
    const first = yield* SessionExecutionStore.make(db)
    const permit = yield* first.begin(child)
    if (!permit) return yield* Effect.die("Missing disposable execution")
    const secondScope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(secondScope, Exit.void))
    const secondContext = yield* Layer.buildWithScope(
      Database.layer({ path: filename }).pipe(
        Layer.provide(Layer.succeed(Global.Service, Global.make({ data: temporary.path }))),
      ),
      secondScope,
    )
    const other = Context.get(secondContext, Database.Service).db
    const second = yield* SessionExecutionStore.make(other)
    expect(yield* second.valid(permit)).toBe(true)
    const receipt = yield* SessionRetirement.make(db).retire(root)
    expect(yield* second.valid(permit)).toBe(false)
    expect(yield* second.begin(child, false, true)).toBeUndefined()
    const result = yield* Effect.result(SessionRetirement.assertOpen(other, child))
    expect(Result.isFailure(result) && result.failure).toMatchObject({ reason: "retired", rootID: root })
    yield* db.delete(SessionTable)
    yield* Scope.close(firstScope, Exit.void)
    yield* Scope.close(secondScope, Exit.void)
    yield* Effect.gen(function* () {
      const reopened = (yield* Database.Service).db
      expect(yield* SessionRetirement.make(reopened).retire(root)).toEqual(receipt)
      expect(yield* SessionRetirement.blockingRoot(reopened, child)).toBe(root)
      expect(
        yield* reopened
          .select()
          .from(SessionRetirementCoverageTable)
          .where(eq(SessionRetirementCoverageTable.root_id, root))
          .get(),
      ).toMatchObject({ eligible: false })
      expect(Exit.isFailure(yield* Effect.exit(seed(reopened, undefined, child)))).toBe(true)
    }).pipe(
      Effect.provide(Database.layer({ path: filename })),
      Effect.provideService(Global.Service, Global.make({ data: temporary.path })),
      Effect.scoped,
    )
  }),
)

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
    })
    return id
  })
}

function link(db: Database.Interface["db"], parent: SessionSchema.ID, child: SessionSchema.ID) {
  return db.run(sql`INSERT INTO session_child (prompt_id, child_id, parent_id, parent_message_id, parent_call_id,
    directory, agent, model, description, source, input, mode, notification_id)
    VALUES (${`msg_${child}`}, ${child}, ${parent}, 'msg_parent', 'call_synthetic', '/project', 'build', '{}',
      'synthetic fixture', 'tool', '{}', 'foreground', ${`msg_notify_${child}`})`)
}
