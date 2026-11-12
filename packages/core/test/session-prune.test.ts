import { expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect"
import { eq, sql } from "drizzle-orm"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable, EventSequenceTable } from "@opencode/core/event/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionPrune } from "@opencode/core/session/prune"
import { SessionRetirement } from "@opencode/core/session/retirement"
import { RetirementCoverage } from "@opencode/core/session/retirement-coverage"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { HistoricalFence } from "@opencode/core/historical-fence"
import { Job } from "@opencode/core/job"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { dirname } from "node:path"
import { retirementDatabase } from "./fixture/retirement"
import { proof } from "./fixture/historical-fence"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, Job.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
    Database.node.replace(retirementDatabase),
  ]),
)

for (const target of ["root", "child"] as const)
  it.live(`${target} prune keeps immutable true-root evidence across independent connections`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const root = yield* seed(db, bus)
      const child = yield* seed(db, bus, root)
      const grandchild = yield* seed(db, bus, child)
      const sibling = yield* seed(db, bus, root)
      const expected = yield* binding(db)
      const service = SessionPrune.make(db, bus, SessionExecution.noop(), expected)
      const deleted: string[] = []
      yield* bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === "session.deleted")
            deleted.push(Schema.decodeUnknownSync(SessionEvent.Deleted.data)(event.data).sessionID)
        }),
      )
      const id = target === "root" ? root : child
      const receipt = yield* service.prune(id)
      expect(receipt).toMatchObject({
        sessionID: id,
        rootSessionID: root,
        membershipCoverage: "observed-partial",
        historicalCleanup: "unknown",
        commandStatus: "unknown",
        admissionFence: "permanent",
      })
      expect(receipt.sessionIDs).toEqual(
        (target === "root" ? [root, child, grandchild, sibling] : [child, grandchild]).sort(),
      )
      expect(deleted.indexOf(grandchild)).toBeLessThan(deleted.indexOf(child))
      expect(deleted.at(-1)).toBe(id)
      expect(yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, id))).toEqual([])
      expect(yield* db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id))).toEqual([])
      expect(yield* SessionRetirement.blockingRoot(db, child)).toBe(root)
      expect(yield* SessionRetirement.blockingRoot(db, grandchild)).toBe(root)
      expect(yield* db.get(sql`SELECT 1 FROM session_retirement WHERE root_id = ${root}`)).toEqual(
        target === "root" ? { "1": 1 } : undefined,
      )
      if (target === "child") {
        expect(yield* SessionRetirement.blockingRoot(db, root)).toBeUndefined()
        expect(yield* SessionRetirement.blockingRoot(db, sibling)).toBeUndefined()
        expect(yield* SessionRetirement.assertOpen(db, sibling)).toBeUndefined()
        const retired = yield* SessionRetirement.make(db).retire(root)
        expect(retired.sessionIDs).toEqual([root, child, grandchild, sibling].sort())
        expect(retired).toMatchObject({ membershipCoverage: "observed-partial", historicalCleanup: "unknown" })
      }
      const prior = yield* db.all(sql`SELECT * FROM session_prune`)
      const file = yield* db.get<{ file: string }>(sql`SELECT file FROM pragma_database_list WHERE name = 'main'`)
      if (!file) return yield* Effect.die("Missing private file")
      const reopened = yield* Effect.gen(function* () {
        const other = (yield* Database.Service).db
        const result = yield* SessionPrune.make(other, bus, SessionExecution.noop(), expected).prune(id)
        expect(yield* RetirementCoverage.confirmedEmpty(other, root)).toBe(false)
        return result
      }).pipe(
        Effect.provide(Database.layer({ path: file.file })),
        Effect.provideService(Global.Service, Global.make({ data: dirname(file.file) })),
        Effect.scoped,
      )
      expect(reopened).toEqual(receipt)
      expect(yield* db.all(sql`SELECT * FROM session_prune`)).toEqual(prior)
      expect(
        Exit.isFailure(yield* db.run(sql`UPDATE session_prune SET root_id = 'ses_forged'`).pipe(Effect.exit)),
      ).toBe(true)
      expect(
        Exit.isFailure(
          yield* db.run(sql`DELETE FROM session_retirement_member WHERE session_id = ${child}`).pipe(Effect.exit),
        ),
      ).toBe(true)
      expect(Exit.isFailure(yield* seed(db, bus, root, child).pipe(Effect.exit))).toBe(true)
      expect(
        Exit.isFailure(
          yield* SessionPrune.make(db, bus, SessionExecution.noop(), expected)
            .prune(SessionSchema.ID.make("ses_unknown_pruned_descendant"))
            .pipe(Effect.exit),
        ),
      ).toBe(true)
      expect(yield* db.get(sql`SELECT 1 FROM session_v2 WHERE id = ${id}`)).toBeUndefined()
      if (target === "child") {
        expect((yield* service.prune(root)).sessionIDs).toEqual([root, child, grandchild, sibling].sort())
        expect(yield* service.prune(child)).toEqual(receipt)
      }
    }),
  )

it.live(
  "projector failure rolls back evidence, revocation, child deletion and logs without cleanup or notifications",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const root = yield* seed(db, bus)
      const child = yield* seed(db, bus, root)
      const ownership = yield* SessionExecutionStore.make(db)
      const permit = yield* ownership.begin(child)
      if (!permit) return yield* Effect.die("Missing native permit")
      const before = {
        sessions: yield* db.select().from(SessionTable),
        events: yield* db.select().from(EventTable),
        sequences: yield* db.select().from(EventSequenceTable),
      }
      let cleanups = 0
      const execution = {
        ...SessionExecution.noop(),
        captureCleanup: () =>
          Effect.succeed(
            Effect.sync(() => {
              cleanups++
            }),
          ),
      }
      const notified: string[] = []
      yield* bus.listen((event) =>
        Effect.sync(() => {
          notified.push(event.type)
        }),
      )
      yield* bus.project(SessionEvent.Deleted, (event) =>
        event.data.sessionID === root
          ? db.run(sql`SELECT * FROM f029_forced_prune_failure`).pipe(Effect.orDie, Effect.asVoid)
          : Effect.void,
      )
      const result = yield* SessionPrune.make(db, bus, execution, yield* binding(db))
        .prune(root)
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("f029_forced_prune_failure")
      expect(cleanups).toBe(0)
      expect(notified).toEqual([])
      expect(yield* db.all(sql`SELECT * FROM session_prune`)).toEqual([])
      expect(yield* db.all(sql`SELECT * FROM session_retirement_member`)).toEqual([])
      expect(yield* ownership.valid(permit)).toBe(true)
      expect({
        sessions: yield* db.select().from(SessionTable),
        events: yield* db.select().from(EventTable),
        sequences: yield* db.select().from(EventSequenceTable),
      }).toEqual(before)
    }),
)

it.live("independent connection late admission loses to committed child prune while root admission stays open", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const root = yield* seed(db, bus)
    const child = yield* seed(db, bus, root)
    const file = yield* db.get<{ file: string }>(sql`SELECT file FROM pragma_database_list WHERE name = 'main'`)
    if (!file) return yield* Effect.die("Missing private file")
    const expected = yield* binding(db)
    yield* Effect.gen(function* () {
      const other = (yield* Database.Service).db
      const ownership = yield* SessionExecutionStore.make(other)
      const permit = yield* ownership.begin(child)
      if (!permit) return yield* Effect.die("Missing disposable permit")
      const committed = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const late = yield* Deferred.await(committed).pipe(
        Effect.andThen(ownership.begin(child, false, true)),
        Effect.forkChild({ startImmediately: true }),
      )
      const execution = {
        ...SessionExecution.noop(),
        captureCleanup: () =>
          Effect.succeed(Deferred.succeed(committed, undefined).pipe(Effect.andThen(Deferred.await(release)))),
      }
      const prune = yield* SessionPrune.make(db, bus, execution, expected)
        .prune(child)
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      yield* Deferred.await(committed)
      expect(yield* ownership.valid(permit)).toBe(false)
      expect(yield* Fiber.join(late)).toBeUndefined()
      expect(yield* ownership.begin(root)).toBeDefined()
      expect(yield* SessionRetirement.blockingRoot(other, child)).toBe(root)
      expect(prune.pollUnsafe()).toBeUndefined()
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(prune)).commandStatus).toBe("unknown")
    }).pipe(
      Effect.provide(Database.layer({ path: file.file })),
      Effect.provideService(Global.Service, Global.make({ data: dirname(file.file) })),
      Effect.scoped,
    )
  }),
)

for (const conflict of [
  "parents",
  "runtime-cycle",
  "foreign-project",
  "execution-placement",
  "foreign-command",
  "wrong-database",
] as const)
  it.live(`prune rejects ${conflict} before any destructive effect`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const root = yield* seed(db, bus)
      const child = yield* seed(db, bus, root)
      const sibling = yield* seed(db, bus, root)
      if (conflict === "parents" || conflict === "runtime-cycle")
        yield* db.run(sql`INSERT INTO session_child (prompt_id, child_id, parent_id, parent_message_id, parent_call_id, directory, agent, model, description, source, input, mode, notification_id)
    VALUES ('msg_conflict', ${conflict === "parents" ? child : root}, ${conflict === "parents" ? sibling : child}, 'msg_parent', 'call_fixture', '/project', 'build', '{}', 'fixture', 'tool', '{}', 'foreground', 'msg_notify')`)
      if (conflict === "foreign-project")
        yield* db.update(SessionTable).set({ directory: "/foreign" }).where(eq(SessionTable.id, sibling))
      if (conflict === "execution-placement") {
        const store = yield* SessionExecutionStore.make(db)
        yield* store.begin(child)
        yield* db.run(sql`UPDATE session_execution SET directory = '/foreign' WHERE session_id = ${child}`)
      }
      if (conflict === "foreign-command")
        yield* db.run(
          sql`INSERT INTO managed_command (id, session_id, root_id, execution_id, owner, lineage, fence, generation, ancestry, state) VALUES ('cmd_conflict', ${child}, ${sibling}, 'execution', 'owner', 'lineage', 1, 1, '[]', 'unknown')`,
        )
      const expected = yield* binding(db)
      const result = yield* SessionPrune.make(
        db,
        bus,
        SessionExecution.noop(),
        conflict === "wrong-database" ? { ...expected, databaseID: "forged" } : expected,
      )
        .prune(child)
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* db.all(sql`SELECT * FROM session_prune`)).toEqual([])
      expect((yield* db.select().from(SessionTable)).map((row) => row.id).sort()).toEqual([root, child, sibling].sort())
    }),
  )

it.live("historical root pruning preserves signed membership separately and cannot reconstruct a missing root", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const root = yield* seed(db, bus)
    const child = yield* seed(db, bus, root)
    const signed = yield* proof(db, root)
    const enrollment = yield* signed.service.enroll(signed.input, signed.signature)
    const receipt = yield* SessionPrune.make(db, bus, SessionExecution.noop(), yield* binding(db)).prune(root)
    expect(receipt.attested).toEqual({ members: enrollment.members, evidenceHash: enrollment.evidenceHash })
    expect(receipt.sessionIDs).toEqual([root, child].sort())
    expect(yield* signed.service.enroll(signed.input, signed.signature)).toEqual(enrollment)
    expect(yield* db.select().from(SessionTable)).toEqual([])
  }),
)

it.live("root prune includes durable command ownership without inventing a deleted parent edge", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const root = yield* seed(db, bus)
    const missing = SessionSchema.ID.make("ses_command_projection_missing")
    yield* db.run(sql`INSERT INTO managed_command (id, session_id, root_id, execution_id, owner, lineage, fence, generation, ancestry, state)
    VALUES ('cmd_prune_missing', ${missing}, ${root}, 'execution', 'owner', 'lineage', 1, 1, ${JSON.stringify([missing, root])}, 'unknown')`)
    const receipt = yield* SessionPrune.make(db, bus, SessionExecution.noop(), yield* binding(db)).prune(root)
    expect(receipt.sessionIDs).toEqual([root, missing].sort())
    expect(yield* SessionRetirement.blockingRoot(db, missing)).toBe(root)
    expect(JSON.stringify(receipt.observed)).toContain('"parent_id":null')
    expect(yield* db.get(sql`SELECT 1 FROM session_v2 WHERE id = ${missing}`)).toBeUndefined()
  }),
)

function binding(db: Database.Interface["db"]) {
  return Effect.map(HistoricalFence.identity(db), (databaseID) => ({
    databaseID,
    projectID: Project.ID.global,
    directory: "/project",
    workspaceID: null,
  }))
}

function seed(
  db: Database.Interface["db"],
  bus: Bus.Interface,
  parentID?: SessionSchema.ID,
  sessionID = SessionSchema.ID.create(),
) {
  return Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
    yield* bus.publish(SessionEvent.Created, {
      sessionID,
      parentID,
      projectID: Project.ID.global,
      location: { directory: AbsolutePath.make("/project") },
      slug: sessionID,
      version: "synthetic-prune",
    })
    return sessionID
  })
}
