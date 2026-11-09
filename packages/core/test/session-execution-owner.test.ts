import { expect } from "bun:test"
import { Context, Effect, Layer, Scope, Exit } from "effect"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { Session } from "@opencode/schema/session"
import { tmpdirScoped } from "./fixture/tmpdir"
import { eq, sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionExecutionTable, SessionRecoveryDecisionTable } from "@opencode/core/session/execution/sql"
import { ExecutionRecovery } from "@opencode/core/session/execution/recovery"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionSchema } from "@opencode/core/session/schema"
import { ProjectTable } from "@opencode/core/project/sql"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(Database.node))

it.effect("available legacy runtime rows are losslessly classified before execution ownership can be created", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const id = yield* seed(db)
    yield* db.run(
      sql`CREATE TABLE runtime_execution (id text PRIMARY KEY, session_id text, state text, fence integer, recovery_attempts integer, retry_at integer, opaque blob)`,
    )
    yield* db.run(
      sql`INSERT INTO runtime_execution VALUES ('legacy-execution', ${id}, 'recovery_needed', 77, 3, 123456, X'0027FF')`,
    )
    const before = yield* db.all(sql`SELECT * FROM runtime_execution`)
    const first = yield* SessionExecutionStore.make(db)
    expect(yield* first.begin(id, false, true)).toBeUndefined()
    const recovery = yield* ExecutionRecovery.make(db, first)
    const status = yield* recovery.status({
      sessionID: id,
      projectID: Project.ID.global,
      directory: AbsolutePath.make("/project"),
    })
    expect(status.reconciliation).toMatchObject([
      { classification: "recovery_needed", reason: expect.stringContaining("Reconciliation") },
    ])
    const second = yield* SessionExecutionStore.make(db)
    expect(yield* second.begin(id, true)).toBeUndefined()
    expect(yield* db.all(sql`SELECT * FROM runtime_execution`)).toEqual(before)
    expect(yield* db.all(sql`SELECT * FROM session_execution_import`)).toHaveLength(1)
    expect(yield* second.read(id)).toBeUndefined()
  }),
)

it.effect(
  "warned continuation refuses live, stale, foreign and cancelled owners and records one bounded decision",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const id = yield* seed(db)
      const owner = yield* SessionExecutionStore.make(db)
      const initial = yield* owner.begin(id)
      if (!initial) return yield* Effect.die("Missing owner")
      const recovery = yield* ExecutionRecovery.make(db, owner)
      const scope = { sessionID: id, projectID: Project.ID.global, directory: AbsolutePath.make("/project") }
      const input = {
        scope,
        executionID: initial.id,
        lineage: initial.lineage,
        fence: initial.fence,
        state: initial.state,
        acknowledgeUncertainEffects: true as const,
        reason: "Inspected fake effects; intentionally continue",
      }
      // Positive process identity is currently Linux-only; unknown identity permits explicit consent.
      if (process.platform === "linux") expect(Exit.isFailure(yield* Effect.exit(recovery.authorize(input)))).toBe(true)
      yield* db
        .update(SessionExecutionTable)
        .set({ process: null, state: "recovery_needed", crash_attempts: 3, preparation_attempts: 2, retry_at: 123456 })
        .where(eq(SessionExecutionTable.session_id, id))
      const unknown = { ...input, state: "recovery_needed" }
      expect(Exit.isFailure(yield* Effect.exit(recovery.authorize({ ...unknown, reason: " " })))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(recovery.authorize({ ...unknown, fence: 0 })))).toBe(true)
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            recovery.authorize({ ...unknown, scope: { ...scope, directory: AbsolutePath.make("/foreign") } }),
          ),
        ),
      ).toBe(true)
      expect(yield* db.select().from(SessionRecoveryDecisionTable).all()).toHaveLength(0)
      const next = yield* recovery.authorize(unknown)
      expect(next).toMatchObject({
        id: initial.id,
        fence: 2,
        crash_attempts: 3,
        preparation_attempts: 2,
        retry_at: 123456,
      })
      expect(yield* owner.valid(initial)).toBe(false)
      expect(yield* owner.cancel(initial)).toBe(false)
      yield* owner.relinquish(initial)
      expect(yield* owner.read(id)).toEqual(next)
      const foreign = yield* SessionExecutionStore.make(db)
      expect(yield* foreign.cancel(next)).toBe(false)
      expect(yield* owner.valid(next)).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(recovery.authorize(unknown)))).toBe(true)
      const decisions = yield* db.select().from(SessionRecoveryDecisionTable).all()
      expect(decisions).toHaveLength(1)
      expect(decisions[0]).toMatchObject({
        previous_fence: 1,
        fence: 2,
        reason: input.reason,
        previous_state: "recovery_needed",
        previous_process: null,
      })
      yield* owner.cancel(next)
      expect(Exit.isFailure(yield* Effect.exit(recovery.authorize({ ...unknown, fence: 2, state: "active" })))).toBe(
        true,
      )
      expect(yield* db.select().from(SessionRecoveryDecisionTable).all()).toHaveLength(1)
    }),
)

it.live("a disposable process death and database reopen permit only one fenced recoverer", () =>
  Effect.gen(function* () {
    if (process.platform !== "linux") return
    const temporary = yield* tmpdirScoped()
    const filename = path.join(temporary.path, "execution.sqlite")
    const child = yield* startOwner(filename)
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* Layer.buildWithScope(
      Database.layer({ path: filename }).pipe(withGlobal(temporary.path)),
      scope,
    )
    const db = Context.get(context, Database.Service).db
    const id = Session.ID.make("ses_process_recovery")
    const first = yield* SessionExecutionStore.make(db)
    const live = yield* first.read(id)
    expect(yield* first.roots()).toContain(id)
    expect(yield* first.begin(id, true)).toBeUndefined()
    expect(yield* first.liveness(live?.process ?? null)).toBe("live")
    child.kill("SIGTERM")
    yield* Effect.promise(() => child.exited)
    expect(yield* first.liveness(live?.process ?? null)).toBe("dead")
    const reopenedScope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(reopenedScope, Exit.void))
    const reopened = yield* Layer.buildWithScope(
      Database.layer({ path: filename }).pipe(withGlobal(temporary.path)),
      reopenedScope,
    )
    const second = yield* SessionExecutionStore.make(Context.get(reopened, Database.Service).db)
    const winners = yield* Effect.all([first.begin(id, true), second.begin(id, true)], { concurrency: "unbounded" })
    expect(winners.filter((winner) => winner !== undefined)).toHaveLength(1)
    expect((yield* first.read(id))?.fence).toBe(2)
    expect((yield* first.read(id))?.crash_attempts).toBe(1)
    if (!live) return yield* Effect.die("Missing child owner")
    expect(yield* first.settle(live, "completed")).toBe(false)
    expect(yield* Effect.promise(() => new Response(child.stderr).text())).toBe("")
    const winner = winners.find((winner) => winner !== undefined)
    if (!winner) return yield* Effect.die("Missing winning recoverer")
    expect(yield* first.settle(winner, "parked")).toBe(true)
    yield* Effect.forEach([1, 2, 3], (attempt) =>
      Effect.gen(function* () {
        const replacement = yield* startOwner(filename, true)
        expect((yield* first.read(id))?.crash_attempts).toBe(attempt)
        replacement.kill("SIGTERM")
        yield* Effect.promise(() => replacement.exited)
        expect(yield* Effect.promise(() => new Response(replacement.stderr).text())).toBe("")
      }),
    )
    expect(yield* first.begin(id, true)).toBeUndefined()
    expect(yield* first.read(id)).toMatchObject({ state: "recovery_needed", crash_attempts: 3 })
  }),
)

function withGlobal(directory: string) {
  return Layer.provide(Layer.succeed(Global.Service, Global.make({ data: directory })))
}

it.effect("a second recoverer cannot take a live owner or release its successor fence", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const id = yield* seed(db)
    const first = yield* SessionExecutionStore.make(db)
    const second = yield* SessionExecutionStore.make(db)
    const token = yield* first.begin(id)
    expect(token).toBeDefined()
    if (!token) return yield* Effect.die("missing initial owner")
    expect(yield* second.begin(id, true)).toBeUndefined()
    expect(yield* first.settle(token, "parked")).toBe(true)
    const successor = yield* second.begin(id, true)
    expect(successor?.fence).toBe(token.fence + 1)
    expect(yield* first.settle(token, "completed")).toBe(false)
    expect((yield* second.read(id))?.state).toBe("active")
    expect((yield* second.read(id))?.crash_attempts).toBe(0)
  }),
)

it.effect("legacy claims and unknown or foreign owners defer without consuming crash budget", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const id = yield* seed(db)
    const owner = yield* SessionExecutionStore.make(db)
    const token = yield* owner.begin(id)
    if (!token) return yield* Effect.die("missing owner")
    yield* db.update(SessionExecutionTable).set({ process: null }).where(eq(SessionExecutionTable.session_id, id))
    const next = yield* SessionExecutionStore.make(db)
    expect(yield* next.begin(id, true)).toBeUndefined()
    yield* db.update(SessionExecutionTable).set({ lineage: "foreign" }).where(eq(SessionExecutionTable.session_id, id))
    expect(yield* next.begin(id, true)).toBeUndefined()
    expect((yield* next.read(id))?.crash_attempts).toBe(0)
    yield* db.delete(SessionExecutionTable).where(eq(SessionExecutionTable.session_id, id))
    yield* db.update(SessionTable).set({ time_suspended: 1 }).where(eq(SessionTable.id, id))
    expect(yield* next.begin(id)).toBeUndefined()
  }),
)

it.effect("parked handoff preserves budget, progress resets it, and cancellation prevents stale parking", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const id = yield* seed(db)
    const owner = yield* SessionExecutionStore.make(db)
    const token = yield* owner.begin(id)
    if (!token) return yield* Effect.die("missing owner")
    yield* db
      .update(SessionExecutionTable)
      .set({ crash_attempts: 3, state: "parked" })
      .where(eq(SessionExecutionTable.session_id, id))
    const next = yield* SessionExecutionStore.make(db)
    const handoff = yield* next.begin(id, true)
    expect(handoff).toBeDefined()
    if (!handoff) return yield* Effect.die("missing handoff")
    expect((yield* next.read(id))?.crash_attempts).toBe(3)
    yield* next.progress(handoff)
    expect((yield* next.read(id))?.crash_attempts).toBe(0)
    expect(yield* owner.progress(token)).toBe(false)
    expect(yield* next.cancel(handoff)).toBe(true)
    expect(yield* next.settle(handoff, "parked")).toBe(false)
    expect(yield* next.begin(id, true)).toBeUndefined()
    expect(yield* next.settle(handoff, "cancelled")).toBe(true)
    expect((yield* next.read(id))?.state).toBe("cancelled")
  }),
)

it.effect("placement changes invalidate ordinary mutations until the native move adopts the saved placement", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const id = yield* seed(db)
    const owner = yield* SessionExecutionStore.make(db)
    const permit = yield* owner.begin(id)
    if (!permit) return yield* Effect.die("Missing permit")
    yield* db.update(SessionTable).set({ directory: "/moved" }).where(eq(SessionTable.id, id))
    expect(yield* owner.valid(permit)).toBe(false)
    expect(yield* owner.progress(permit)).toBe(false)
    expect(yield* owner.retry(permit, 1000)).toBe(false)
    expect(yield* owner.settle(permit, "completed")).toBe(false)
    expect(yield* owner.relocate(permit)).toBe(true)
    expect(yield* owner.valid(permit)).toBe(true)
    expect((yield* owner.read(id))?.directory).toBe("/moved")
  }),
)

function startOwner(filename: string, recovery = false) {
  return Effect.gen(function* () {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.spawn(
          [
            process.execPath,
            path.join(import.meta.dirname, "fixture/session-execution-process.ts"),
            filename,
            recovery ? "recover" : "start",
          ],
          { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
        ),
      ),
      (child) =>
        Effect.promise(async () => {
          child.kill()
          await child.exited
        }),
    )
    const reader = child.stdout.getReader()
    yield* Effect.promise(async () => {
      const decoder = new TextDecoder()
      let output = ""
      while (!/^F009_READY$/m.test(output)) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error(`Child exited before ownership: ${await new Response(child.stderr).text()}`)
        output += decoder.decode(chunk.value)
      }
      reader.releaseLock()
    })
    return child
  })
}

function seed(db: Database.Interface["db"]) {
  return Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
    const id = SessionSchema.ID.create()
    yield* db
      .insert(SessionTable)
      .values({ id, project_id: Project.ID.global, directory: "/project", slug: id, version: "test" })
    return id
  }).pipe(Effect.orDie)
}
