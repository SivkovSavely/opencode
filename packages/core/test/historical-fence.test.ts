import { expect } from "bun:test"
import { Context, Effect, Exit, Layer, Result, Scope } from "effect"
import { sql } from "drizzle-orm"
import { copyFile } from "node:fs/promises"
import { generateKeyPairSync, sign } from "node:crypto"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/schema/schema"
import { Project } from "@opencode/schema/project"
import { Database } from "../src/database/database.js"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { HistoricalFence } from "../src/historical-fence.js"
import { ProjectTable } from "../src/project/sql.js"
import { SessionSchema } from "../src/session/schema.js"
import { SessionTable } from "../src/session/sql.js"
import { SessionRetirement } from "../src/session/retirement.js"
import { RetirementCoverage } from "../src/session/retirement-coverage.js"
import { ManagedProfile } from "../src/managed-profile.js"
import { SessionExecutionStore } from "../src/session/execution/store.js"
import { SessionQueueStore } from "../src/session/queue-store.js"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { authority, proof } from "./fixture/historical-fence.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { testEffect } from "./lib/effect.js"

const it = testEffect(AppNodeBuilder.build(Database.node))

it.effect("durable native command ownership is observed after deletion without inventing its missing parent edge", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const root = yield* seed(db)
    const child = yield* seed(db, undefined, root)
    yield* db.run(sql`INSERT INTO managed_command
      (id, session_id, root_id, execution_id, owner, lineage, fence, generation, ancestry, state)
      VALUES ('synthetic-command', ${child}, ${root}, 'synthetic', 'synthetic', 'synthetic', 1, 1, ${JSON.stringify([root, child].sort())}, 'unknown')`)
    yield* db.run(sql`DELETE FROM session_v2 WHERE id = ${child}`)
    const signed = yield* proof(db, root)
    const receipt = yield* signed.service.enroll(signed.input, signed.signature)
    expect(receipt.members).toHaveLength(1)
    expect(receipt.observed).toMatchObject({
      members: expect.arrayContaining([
        expect.objectContaining({ id: child, parent_id: null, command_roots: JSON.stringify([root]) }),
      ]),
    })
    expect(yield* SessionRetirement.make(db).retire(root)).toMatchObject({
      sessionIDs: [root, child].sort(),
      historicalCleanup: "unknown",
    })
    expect(yield* db.all(sql`SELECT id FROM session_v2 WHERE id = ${child}`)).toEqual([])
    expect(yield* db.get(sql`SELECT state FROM managed_command WHERE session_id = ${child}`)).toEqual({
      state: "unknown",
    })
    expect(Exit.isFailure(yield* Effect.exit(seed(db, child)))).toBe(true)
  }),
)

it.effect("the immediate transaction checks logical identity independently of captured request binding", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const signed = yield* proof(db, SessionSchema.ID.create(), { databaseID: "foreign" })
    const service = HistoricalFence.make(
      db,
      {
        databaseID: "foreign",
        projectID: Project.ID.global,
        directory: "/project",
        workspaceID: null,
      },
      authority,
    )
    expect(yield* service.enroll(signed.input, signed.signature).pipe(Effect.flip)).toMatchObject({
      reason: "wrong_database",
    })
    expect(yield* db.all(sql`SELECT * FROM historical_fence_evidence`)).toEqual([])
    expect(yield* db.all(sql`SELECT * FROM session_retirement_member`)).toEqual([])
  }),
)

it.effect("a newly valid rotated signer cannot replace an existing immutable root proof", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const signed = yield* proof(db, SessionSchema.ID.create())
    const original = yield* signed.service.enroll(signed.input, signed.signature)
    const keys = generateKeyPairSync("ed25519")
    const rotated = HistoricalFence.make(
      db,
      {
        databaseID: signed.input.databaseID,
        projectID: Project.ID.global,
        directory: "/project",
        workspaceID: null,
      },
      HistoricalFence.authority(keys.publicKey.export({ type: "spki", format: "pem" }).toString()),
    )
    const signature = sign(null, Buffer.from(HistoricalFence.canonical(signed.input)), keys.privateKey).toString(
      "base64",
    )
    expect(yield* rotated.enroll(signed.input, signature).pipe(Effect.flip)).toMatchObject({
      reason: "conflicting_replay",
    })
    expect(yield* rotated.enroll(signed.input, signed.signature).pipe(Effect.flip)).toMatchObject({
      reason: "invalid_signature",
    })
    expect(yield* signed.service.enroll(signed.input, signed.signature)).toEqual(original)
  }),
)

it.effect(
  "root-only enrollment creates no projections, replays immutable evidence and refuses ordinary unknown retirement",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const root = SessionSchema.ID.make("ses_unknown")
      expect(yield* SessionRetirement.make(db).retire(root).pipe(Effect.flip)).toMatchObject({ reason: "not_found" })
      const signed = yield* proof(db, root)
      const receipt = yield* signed.service.enroll(signed.input, signed.signature)
      expect(receipt).toMatchObject({
        historicalCleanup: "unknown",
        commandStatus: "unknown",
        membershipCoverage: "attested-partial",
        admissionFence: "permanent",
        members: signed.input.members,
        observed: { members: [] },
      })
      expect(yield* signed.service.enroll(signed.input, signed.signature)).toEqual(receipt)
      expect(yield* db.all(sql`SELECT * FROM session_v2`)).toEqual([])
      expect(yield* db.all(sql`SELECT * FROM session_message`)).toEqual([])
      expect(yield* SessionRetirement.make(db).retire(root)).toMatchObject({
        membershipCoverage: "attested-partial",
        historicalCleanup: "unknown",
        sessionIDs: [root],
      })
      expect(yield* SessionRetirement.assertOpen(db, root).pipe(Effect.flip)).toMatchObject({
        reason: "retired",
        rootID: root,
      })
      expect(yield* RetirementCoverage.confirmedEmpty(db, root)).toBe(false)
      expect(Exit.isFailure(yield* Effect.exit(seed(db, root)))).toBe(true)
    }),
)

it.effect(
  "signed members remain separate from complete current dual-parent descendants and native permits are revoked",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const root = yield* seed(db)
      const projected = yield* seed(db, undefined, root)
      const runtime = yield* seed(db)
      const grandchild = yield* seed(db, undefined, runtime)
      yield* link(db, root, runtime)
      const execution = yield* SessionExecutionStore.make(db)
      const permit = yield* execution.begin(grandchild)
      if (!permit) return yield* Effect.die("Missing synthetic permit")
      const signed = yield* proof(db, root)
      const receipt = yield* signed.service.enroll(signed.input, signed.signature)
      expect(receipt.members).toEqual(signed.input.members)
      expect(receipt.observed).toMatchObject({
        membershipCoverage: "observed-partial",
        members: expect.arrayContaining([
          expect.objectContaining({ id: runtime }),
          expect.objectContaining({ id: projected }),
        ]),
      })
      expect(yield* execution.valid(permit)).toBe(false)
      expect(yield* execution.begin(grandchild, false, true)).toBeUndefined()
      expect((yield* SessionRetirement.make(db).retire(root)).sessionIDs).toEqual(
        [root, projected, runtime, grandchild].sort(),
      )
      for (const id of [root, projected, runtime, grandchild])
        expect(yield* SessionRetirement.assertOpen(db, id).pipe(Effect.flip)).toMatchObject({ rootID: root })
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            SessionQueueStore.make(db).submit(
              { sessionID: runtime, projectID: Project.ID.global, directory: "/project" },
              {
                id: "synthetic-input",
                payload: {
                  kind: "prompt",
                  text: "blocked",
                  agent: Agent.ID.make("build"),
                  model: Model.Ref.parse("synthetic/synthetic"),
                },
              },
            ),
          ),
        ),
      ).toBe(true)
    }),
)

for (const conflict of [
  "databaseID",
  "projectID",
  "directory",
  "workspaceID",
  "nonce",
  "root",
  "retired",
  "projection",
  "runtime",
  "dual-parent",
  "observed-project",
  "cycle",
  "command",
  "placement",
  "execution-directory",
  "execution-workspace",
  "write",
] as const)
  it.effect(`enrollment atomically refuses ${conflict} conflict`, () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const root = yield* seed(db)
      const other = yield* seed(db)
      if (conflict === "projection") yield* db.run(sql`UPDATE session_v2 SET parent_id = ${other} WHERE id = ${root}`)
      if (conflict === "runtime") yield* link(db, other, root)
      if (conflict === "dual-parent") yield* link(db, other, yield* seed(db, undefined, root))
      if (conflict === "observed-project") {
        const child = yield* seed(db, undefined, root)
        yield* db
          .insert(ProjectTable)
          .values({ id: Project.ID.make("foreign"), worktree: AbsolutePath.make("/foreign"), sandboxes: [] })
        yield* db.run(sql`UPDATE session_v2 SET project_id = 'foreign' WHERE id = ${child}`)
      }
      if (conflict === "cycle") {
        const child = yield* seed(db, undefined, root)
        yield* db.run(sql`UPDATE session_v2 SET parent_id = ${child} WHERE id = ${root}`)
      }
      if (conflict === "retired") yield* SessionRetirement.make(db).retire(root)
      if (conflict === "command")
        yield* db.run(sql`INSERT INTO managed_command
      (id, session_id, root_id, execution_id, owner, lineage, fence, generation, ancestry, state)
      VALUES ('synthetic-command', ${root}, ${other}, 'synthetic', 'synthetic', 'synthetic', 0, 0, '[]', 'unknown')`)
      if (conflict === "placement") {
        const child = yield* seed(db)
        yield* link(db, root, child)
        yield* db.run(sql`UPDATE session_child SET child_directory = '/foreign' WHERE child_id = ${child}`)
      }
      if (conflict === "write" || conflict === "execution-directory" || conflict === "execution-workspace") {
        const execution = yield* SessionExecutionStore.make(db)
        yield* execution.begin(root)
        if (conflict === "execution-directory") yield* db.run(sql`UPDATE session_execution SET directory = '/foreign'`)
        if (conflict === "execution-workspace")
          yield* db.run(sql`UPDATE session_execution SET workspace_id = 'foreign'`)
      }
      if (conflict === "write") {
        yield* db.run(sql`CREATE TRIGGER reject_historical_fixture BEFORE UPDATE ON session_execution
        BEGIN SELECT RAISE(ABORT, 'synthetic enrollment write failure'); END`)
      }
      if (conflict === "nonce" || conflict === "root") {
        const prior = yield* proof(db, conflict === "root" ? root : other, { nonce: "same" })
        yield* prior.service.enroll(prior.input, prior.signature)
      }
      const signed = yield* proof(
        db,
        root,
        conflict === "databaseID"
          ? { databaseID: "foreign" }
          : conflict === "projectID"
            ? { projectID: "foreign" }
            : conflict === "directory"
              ? { directory: "/foreign" }
              : conflict === "workspaceID"
                ? { workspaceID: "foreign" }
                : { nonce: conflict === "root" ? "different" : "same" },
      )
      const before = yield* db.all(sql`SELECT * FROM session_retirement_member ORDER BY root_id, session_id`)
      const result = yield* Effect.exit(signed.service.enroll(signed.input, signed.signature))
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* db.all(sql`SELECT * FROM session_retirement_member ORDER BY root_id, session_id`)).toEqual(before)
      expect((yield* db.all(sql`SELECT * FROM historical_fence_evidence`)).length).toBe(
        conflict === "nonce" || conflict === "root" ? 1 : 0,
      )
    }),
  )

it.effect("historical enrollment irreversibly invalidates a previously eligible fresh root", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const root = yield* seed(db)
    yield* RetirementCoverage.created(db, root)
    expect(yield* RetirementCoverage.confirmedEmpty(db, root)).toBe(true)
    const signed = yield* proof(db, root)
    yield* signed.service.enroll(signed.input, signed.signature)
    expect(yield* RetirementCoverage.confirmedEmpty(db, root)).toBe(false)
    expect(
      yield* db.get(sql`SELECT eligible, reason FROM session_retirement_coverage WHERE root_id = ${root}`),
    ).toMatchObject({ eligible: 0, reason: "historical attested-partial evidence" })
    expect(yield* SessionRetirement.make(db).retire(root)).toMatchObject({
      membershipCoverage: "attested-partial",
      historicalCleanup: "unknown",
    })
    for (const statement of [
      sql`UPDATE historical_fence_identity SET database_id = 'forged'`,
      sql`DELETE FROM historical_fence_identity`,
      sql`UPDATE historical_fence_evidence SET payload = '{}'`,
      sql`DELETE FROM historical_fence_evidence`,
      sql`INSERT OR REPLACE INTO historical_fence_identity(singleton, database_id) VALUES (1, 'forged')`,
      sql`INSERT OR REPLACE INTO historical_fence_evidence SELECT * FROM historical_fence_evidence`,
      sql`DELETE FROM session_retirement WHERE root_id = ${root}`,
      sql`DELETE FROM session_retirement_member WHERE root_id = ${root}`,
      sql`UPDATE session_retirement_coverage SET eligible = 1 WHERE root_id = ${root}`,
    ])
      expect(Result.isFailure(yield* Effect.result(db.run(statement)))).toBe(true)
  }).pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]"))),
)

it.live(
  "independent connections, concurrent init, closed backup and reopen preserve replica identity and original proof",
  () =>
    Effect.gen(function* () {
      const temporary = yield* tmpdirScoped()
      const filename = path.join(temporary.path, "synthetic.sqlite")
      const firstScope = yield* Scope.make()
      const secondScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void))
      yield* Effect.addFinalizer(() => Scope.close(secondScope, Exit.void))
      const layer = () =>
        Database.layer({ path: filename }).pipe(
          Layer.provide(Layer.succeed(Global.Service, Global.make({ data: temporary.path }))),
        )
      const connections = yield* Effect.all(
        [Layer.buildWithScope(layer(), firstScope), Layer.buildWithScope(layer(), secondScope)],
        { concurrency: "unbounded" },
      )
      const db = Context.get(connections[0], Database.Service).db
      const other = Context.get(connections[1], Database.Service).db
      const originalID = yield* HistoricalFence.identity(db)
      expect(yield* HistoricalFence.identity(other)).toBe(originalID)
      const root = yield* seed(db)
      yield* RetirementCoverage.created(db, root)
      expect(yield* RetirementCoverage.confirmedEmpty(db, root)).toBe(true)
      const signed = yield* proof(db, root)
      const result = yield* signed.service.enroll(signed.input, signed.signature)
      expect(yield* SessionRetirement.assertOpen(other, root).pipe(Effect.flip)).toMatchObject({ rootID: root })
      expect(Exit.isFailure(yield* Effect.exit(seed(other, root)))).toBe(true)
      expect(yield* RetirementCoverage.confirmedEmpty(other, root)).toBe(false)
      yield* Scope.close(secondScope, Exit.void)
      yield* Scope.close(firstScope, Exit.void)
      const backup = path.join(temporary.path, "backup.sqlite")
      yield* Effect.promise(() => copyFile(filename, backup))
      for (const file of [filename, backup, path.join(temporary.path, "new.sqlite")]) {
        yield* Effect.gen(function* () {
          const reopened = (yield* Database.Service).db
          if (file.endsWith("new.sqlite")) {
            expect(yield* HistoricalFence.identity(reopened)).not.toBe(originalID)
            return
          }
          expect(yield* HistoricalFence.identity(reopened)).toBe(originalID)
          const retried = yield* proof(reopened, root)
          expect(yield* retried.service.enroll(retried.input, retried.signature)).toEqual(result)
          expect(yield* SessionRetirement.make(reopened).retire(root)).toMatchObject({
            membershipCoverage: "attested-partial",
            historicalCleanup: "unknown",
          })
          expect(yield* RetirementCoverage.confirmedEmpty(reopened, root)).toBe(false)
          expect(yield* reopened.get(sql`SELECT id FROM session_v2 WHERE id = ${root}`)).toEqual({ id: root })
          yield* reopened.run(sql`DELETE FROM session_v2`)
          expect(yield* retried.service.enroll(retried.input, retried.signature)).toEqual(result)
          expect(yield* reopened.all(sql`SELECT * FROM session_v2`)).toEqual([])
        }).pipe(
          Effect.provide(Database.layer({ path: file })),
          Effect.provideService(Global.Service, Global.make({ data: temporary.path })),
          Effect.scoped,
        )
      }
    }).pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]"))),
)

function seed(db: Database.Interface["db"], id = SessionSchema.ID.create(), parent?: SessionSchema.ID) {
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
      version: "synthetic",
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
