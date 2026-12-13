import type { FileSystem } from "@opencode/core/filesystem"
import { describe, expect, spyOn, test } from "bun:test"
import { AIError, TransportError } from "@opencode/ai/effect"
import { Money } from "@opencode/schema/money"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { EventTable } from "@opencode/core/event/sql"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { HangDiagnostics } from "@opencode/core/hang-diagnostics"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { HandoffAction } from "@opencode/core/session/handoff.sql"
import { SessionHandoff } from "@opencode/core/session/handoff"
import { CodeModeRepl } from "@opencode/core/codemode/repl"
import { CodeModeSnapshotFile } from "@opencode/core/codemode/snapshot-file"
import { CodeModeSnapshots } from "@opencode/core/codemode/snapshots"
import { SessionRetirement } from "@opencode/core/session/retirement"
import { ManagedWorkspace } from "@opencode/core/managed-workspace"
import { SessionPrune } from "@opencode/core/session/prune"
import { HistoricalFence } from "@opencode/core/historical-fence"
import { RetirementCoverage } from "@opencode/core/session/retirement-coverage"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { ManagedCommand } from "@opencode/core/managed-command"
import { SessionChild } from "@opencode/core/session/child"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { SessionQueueRuntime } from "@opencode/core/session/queue-runtime"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import {
  SessionDeletedChildReportTable,
  SessionExecutionLineageTable,
  SessionExecutionTable,
} from "@opencode/core/session/execution/sql"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionInboxTable, SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionStore } from "@opencode/core/session/store"
import { Shell } from "@opencode/core/shell"
import { SessionWatch } from "@opencode/core/session/watch"
import { SessionWatchNoticeTable } from "@opencode/core/session/watch.sql"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import path from "node:path"
import { readFileSync } from "node:fs"
import { BlobStore } from "@opencode/core/blob-store"
import { Environments } from "@opencode/core/environments"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Machines } from "@opencode/core/machine/machines"
import { Permission } from "@opencode/core/permission"
import { Tool } from "@opencode/core/tool"
import { VideoGeneration } from "@opencode/core/video-generation"
import { VideoID } from "@opencode/schema/generate"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { ID } from "@opencode/core/model"
import { daemonShells } from "./fixture/shell-daemon"
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Queue,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect"
import { TestClock } from "effect/testing"
import { eq, sql } from "drizzle-orm"
import { testEffect } from "./lib/effect"
import { retirementDatabase, retireFromConnection } from "./fixture/retirement"
import { proof } from "./fixture/historical-fence"
import { Config } from "@opencode/core/config"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { offlineModels } from "./fixture/models"

const fixture = (database = Database.node, bus = Bus.node) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      SessionInbox.node,
      Job.node,
      KV.node,
      CodeModeRepl.node,
      CodeModeSnapshotFile.node,
      Session.node,
      SessionQueueRuntime.node,
    ]),
    [
      Database.node.replace(database),
      Bus.node.replace(bus),
      Config.node.replace(Config.testLayer([])),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      offlineModels,
    ],
  )
const it = testEffect(fixture())
const retirementIt = testEffect(fixture(retirementDatabase, Bus.configured({ persist: true })))

describe("SessionExecution lifecycle", () => {
  testEffect(
    AppNodeBuilder.build(LayerNode.group([Database.node, SessionExecution.node, Session.node]), [
      offlineModels,
      Bus.node.replace(Bus.configured({ persist: true })),
      Config.node.replace(Config.testLayer([])),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      PluginSupervisor.node.replace(Layer.empty),
      Plugin.node.replace(
        Layer.mock(Plugin.Service, { awaitActivation: Effect.die(new Error("synthetic-secret /private/config")) }),
      ),
    ]),
  ).live("persists one redacted terminal failure for a pre-stream setup defect", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const execution = yield* SessionExecution.Service
      const sessionID = Session.ID.create()
      const directory = (yield* tmpdirScoped()).path
      yield* seedSessions(database, [sessionID])
      yield* watch(database, sessionID)
      yield* database.db.update(SessionTable).set({ directory }).where(eq(SessionTable.id, sessionID)).run()
      const result = yield* Effect.exit(execution.resume(sessionID))
      yield* execution.awaitIdle(sessionID)

      const events = yield* database.db
        .select({ type: EventTable.type, data: EventTable.data })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .all()
      const terminals = events.filter((event) => /^session\.execution\.(failed|succeeded|interrupted)\b/.test(event.type))
      expect(terminals).toHaveLength(1)
      expect(terminals[0]?.type).toStartWith("session.execution.failed")
      expect(yield* notices(database)).toMatchObject([{ event: "failed" }, { event: "idle" }])
      expect(terminals[0]?.data.error).toEqual({
        type: "session.setup",
        message: "Session setup failed before model execution",
      })
      expect(JSON.stringify(events)).not.toMatch(/synthetic-secret|\/private\/config/)
      expect(Exit.isFailure(result)).toBe(true)
    }),
  )

  for (const mode of ["resume", "wake"] as const)
    it.effect(`native ${mode} starts after guarded SQL admission, with independent Session progress`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const root = Session.ID.create()
        const other = Session.ID.create()
        yield* seedSessions(database, [root, other])
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const otherRan = yield* Deferred.make<void>()
        const rootRan = yield* Deferred.make<void>()
        const execution = Context.get(
          yield* buildExecution(scope, ({ sessionID }) =>
            sessionID === other
              ? Deferred.succeed(otherRan, undefined)
              : Effect.gen(function* () {
                  const row = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, root)).get()
                  expect(row?.title).toBe("admission committed")
                  yield* Deferred.succeed(rootRan, undefined)
                }).pipe(Effect.orDie),
          ),
          SessionExecution.Service,
        )
        const admitting = yield* execution
          .withAdmission(root, (active) =>
            Effect.gen(function* () {
              expect(active).toBe(false)
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              expect(yield* execution.isActive(root)).toBe(false)
              yield* database.db.transaction(
                () =>
                  database.db
                    .update(SessionTable)
                    .set({ title: "admission committed" })
                    .where(eq(SessionTable.id, root))
                    .run(),
                { behavior: "immediate" },
              )
            }).pipe(Effect.orDie),
          )
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(entered)
        const competing = yield* (mode === "resume" ? execution.resume(root) : execution.wake(root, true)).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* execution.resume(other)
        yield* Deferred.await(otherRan)
        expect(competing.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(admitting)
        yield* Fiber.join(competing)
        yield* Deferred.await(rootRan)
        yield* execution.awaitIdle(root)
      }),
    )

  for (const remove of [false, true])
    retirementIt.live(`prune joins an already cancelling standalone job${remove ? " after result removal" : ""}`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const root = Session.ID.create()
        yield* seedSessions(database, [root])
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const captured = yield* Deferred.make<number>()
        const execution = Context.get(
          yield* buildExecution(scope, () => Effect.void, undefined, {
            ...jobs,
            captureSession: (ids) =>
              jobs.captureSession(ids).pipe(Effect.tap((effects) => Deferred.succeed(captured, effects.length))),
          }),
          SessionExecution.Service,
        )
        const cleaning = yield* Deferred.make<void>()
        const committed = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const order: string[] = []
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* jobs.start({
          id: "job_prune_already_cancelling",
          type: "synthetic",
          recovery: { kind: "shell", sessionID: root, shellID: "synthetic", command: "not-dispatched" },
          notificationID: SessionMessage.ID.create(),
          run: Effect.never.pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                order.push("closing")
                yield* Deferred.succeed(cleaning, undefined)
                yield* Deferred.await(release)
                expect(yield* database.db.get(sql`SELECT 1 FROM session_prune WHERE session_id = ${root}`)).toEqual({
                  "1": 1,
                })
                order.push("joined")
              }).pipe(Effect.orDie),
            ),
          ),
        })
        yield* jobs.background("job_prune_already_cancelling")
        const cancellation = yield* jobs.cancel("job_prune_already_cancelling").pipe(Effect.forkScoped)
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* Deferred.await(cleaning)
        expect(yield* jobs.get("job_prune_already_cancelling")).toMatchObject({ status: "cancelled" })
        if (remove) {
          yield* jobs.cancelSession(root)
          expect(yield* jobs.get("job_prune_already_cancelling")).toBeUndefined()
        }
        expect(yield* execution.isActive(root)).toBe(false)
        yield* bus.listen((event) =>
          Effect.sync(() => {
            if (event.type === SessionEvent.Deleted.type) order.push("notified")
          }),
        )
        const prune = yield* SessionPrune.make(
          database.db,
          bus,
          {
            ...execution,
            captureCleanup: (ids) =>
              execution
                .captureCleanup(ids)
                .pipe(Effect.map((cleanup) => Deferred.succeed(committed, undefined).pipe(Effect.andThen(cleanup)))),
          },
          {
            databaseID: yield* HistoricalFence.identity(database.db),
            projectID: Project.ID.global,
            directory: "/project",
            workspaceID: null,
          },
        )
          .prune(root)
          .pipe(Effect.forkScoped)
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* Deferred.await(committed)
        expect(yield* Deferred.await(captured)).toBe(1)
        expect(prune.pollUnsafe()).toBeUndefined()
        expect(order).toEqual(["closing"])
        expect(cancellation.pollUnsafe()).toBeUndefined()
        expect(yield* database.db.get(sql`SELECT 1 FROM session_v2 WHERE id = ${root}`)).toBeUndefined()
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(cancellation)
        expect(yield* Fiber.join(prune)).toMatchObject({ commandStatus: "unknown", historicalCleanup: "unknown" })
        expect(order).toEqual(["closing", "joined", "notified"])
      }),
    )

  retirementIt.live("prune exposes the known post-classification terminal FK failure without a cleanup receipt", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const root = Session.ID.create()
      yield* seedSessions(database, [root])
      const classified = yield* Deferred.make<void>()
      const committed = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const gated = Bus.Service.of({
        ...bus,
        publish: (definition, data, options) =>
          (Object.is(definition, SessionEvent.Execution.Succeeded)
            ? Deferred.succeed(classified, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void
          ).pipe(Effect.andThen(bus.publish(definition, data, options))),
      })
      const execution = Context.get(
        yield* buildExecution(scope, () => Effect.void).pipe(Effect.provideService(Bus.Service, gated)),
        SessionExecution.Service,
      )
      yield* execution.configureRuntime(true)
      const work = yield* execution.resume(root).pipe(Effect.forkScoped)
      yield* Deferred.await(classified)
      let notifications = 0
      yield* bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === SessionEvent.Deleted.type) notifications++
        }),
      )
      const captured = {
        ...execution,
        captureCleanup: (ids: readonly Session.ID[]) =>
          execution
            .captureCleanup(ids)
            .pipe(Effect.map((cleanup) => Deferred.succeed(committed, undefined).pipe(Effect.andThen(cleanup)))),
      }
      const prune = yield* SessionPrune.make(database.db, bus, captured, {
        databaseID: yield* HistoricalFence.identity(database.db),
        projectID: Project.ID.global,
        directory: "/project",
        workspaceID: null,
      })
        .prune(root)
        .pipe(Effect.forkScoped)
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      yield* Deferred.await(committed)
      yield* Deferred.succeed(release, undefined)
      const result = yield* Fiber.await(prune)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("terminal settlement failed")
      const terminal = yield* Fiber.await(work)
      expect(Exit.isFailure(terminal)).toBe(true)
      if (Exit.isFailure(terminal)) expect(Cause.pretty(terminal.cause)).toContain("FOREIGN KEY")
      expect(yield* execution.runtimeStatus).toMatchObject({ settlementFailures: 1 })
      expect(yield* SessionRetirement.blockingRoot(database.db, root)).toBe(root)
      expect(yield* database.db.get(sql`SELECT 1 FROM session_v2 WHERE id = ${root}`)).toBeUndefined()
      expect(notifications).toBe(0)
    }),
  )

  for (const outcome of [
    "success",
    "request-interrupted",
    "listener-failure",
    "cleanup-failure",
    "cleanup-result-failure",
  ] as const)
    retirementIt.live(`prune joins native jobs and execution after commit before ${outcome} dispatch`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const cleanupFailure = outcome === "cleanup-failure" || outcome === "cleanup-result-failure"
        const parent = Session.ID.create()
        const root = Session.ID.create()
        yield* seedSessions(database, [parent])
        yield* seedSessions(database, [root], { parent_id: parent })
        const entered = yield* Deferred.make<void>()
        const cleaning = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        const order: string[] = []
        const context = yield* buildExecution(scope, () =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        )
        const execution = Context.get(context, SessionExecution.Service)
        yield* execution.configureRuntime(true)
        const work = yield* execution.resume(root).pipe(Effect.forkScoped)
        yield* Deferred.await(entered)
        const command = yield* Effect.gen(function* () {
          if (!cleanupFailure) return
          const result = { cleanup: "failed" as const, dispatched: true }
          const completion = Promise.withResolvers<typeof result>()
          const authorized = Promise.withResolvers<void>()
          yield* Effect.addFinalizer(() => Effect.sync(() => completion.resolve(result)))
          const store = yield* SessionStore.Service
          const commands = yield* ManagedCommand.make(database.db, store, bus)
          const permit = yield* database.db
            .select()
            .from(SessionExecutionTable)
            .where(eq(SessionExecutionTable.session_id, root))
            .get()
          if (!permit) return yield* Effect.die("Missing synthetic command permit")
          let failed = false
          const running = yield* commands
            .runPrepared(
              permit,
              Effect.succeed({
                startPaused: () => Promise.resolve(true),
                authorize: () => {
                  authorized.resolve()
                  return true
                },
                completion: completion.promise,
                cancel: async () => {
                  if (outcome === "cleanup-result-failure") {
                    completion.resolve(result)
                    return result
                  }
                  if (failed) return completion.promise
                  failed = true
                  throw new Error("synthetic prepared cancellation failure")
                },
              }),
            )
            .pipe(Effect.forkScoped)
          yield* Effect.addFinalizer(() => Effect.sync(() => completion.resolve(result)))
          yield* Effect.promise(() => authorized.promise)
          return { running, finish: () => completion.resolve(result) }
        })
        yield* jobs.start({
          id: "job_prune_join",
          type: "synthetic",
          recovery: {
            kind: "subagent",
            parentSessionID: parent,
            childSessionID: root,
            agent: "synthetic",
            description: "disposable child job",
          },
          notificationID: SessionMessage.ID.create(),
          run: Effect.never.pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                // This finalizer takes the same native connection: joining under SQL would deadlock.
                expect(yield* database.db.get(sql`SELECT 1 FROM session_prune WHERE session_id = ${root}`)).toEqual({
                  "1": 1,
                })
                expect(yield* database.db.get(sql`SELECT 1 FROM session_v2 WHERE id = ${root}`)).toBeUndefined()
                order.push("committed")
                yield* Deferred.succeed(cleaning, undefined)
                yield* Deferred.await(release)
                order.push("joined")
              }).pipe(Effect.orDie),
            ),
          ),
        })
        yield* jobs.background("job_prune_join")
        yield* bus.listen((event) =>
          event.type !== "session.deleted"
            ? Effect.void
            : Effect.gen(function* () {
                expect(order).toEqual(["committed", "joined"])
                expect(yield* execution.isActive(root)).toBe(false)
                order.push("notified")
                if (outcome === "listener-failure") yield* Effect.die("synthetic notification failure")
              }),
        )
        const prune = yield* SessionPrune.make(database.db, bus, execution, {
          databaseID: yield* HistoricalFence.identity(database.db),
          projectID: Project.ID.global,
          directory: "/project",
          workspaceID: null,
        })
          .prune(root)
          .pipe(Effect.forkScoped)
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        yield* Deferred.await(cleaning)
        if (outcome === "cleanup-result-failure" && command) {
          const completed = yield* Fiber.join(command.running)
          expect(completed.result.cleanup).toBe("failed")
          expect(
            yield* database.db.get(sql`SELECT state FROM managed_command WHERE id = ${completed.commandID}`),
          ).toEqual({ state: "unknown" })
          expect(yield* ManagedCommand.unresolved(database.db, parent)).toBe(true)
        }
        expect(prune.pollUnsafe()).toBeUndefined()
        expect(order).toEqual(["committed"])
        const cancelled =
          outcome === "request-interrupted"
            ? yield* Fiber.interrupt(prune).pipe(Effect.forkChild({ startImmediately: true }))
            : undefined
        expect(order).toEqual(["committed"])
        if (cancelled) expect(cancelled.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(release, undefined)
        const result = yield* Fiber.await(prune)
        if (cancelled) yield* Fiber.join(cancelled)
        if (outcome === "cleanup-result-failure") {
          expect(yield* SessionRetirement.blockingRoot(database.db, root)).toBe(parent)
          expect(yield* database.db.get(sql`SELECT 1 FROM session_v2 WHERE id = ${root}`)).toBeUndefined()
          expect(
            yield* database.db.get(sql`SELECT json_extract(receipt, '$.commandStatus') AS commandStatus,
            json_extract(receipt, '$.historicalCleanup') AS historicalCleanup FROM session_prune WHERE session_id = ${root}`),
          ).toEqual({ commandStatus: "unknown", historicalCleanup: "unknown" })
        }
        expect(Exit.isSuccess(result)).toBe(outcome !== "request-interrupted" && !cleanupFailure)
        if (cleanupFailure) {
          if (Exit.isFailure(result))
            expect(Cause.pretty(result.cause)).toContain(
              outcome === "cleanup-result-failure"
                ? "Managed command cleanup failed"
                : "synthetic prepared cancellation failure",
            )
          expect(order).toEqual(["committed", "joined"])
        }
        if (!cleanupFailure) expect(order).toEqual(["committed", "joined", "notified"])
        if (command) {
          command.finish()
          yield* Fiber.join(command.running)
        }
        yield* Fiber.await(work)
        expect(yield* execution.runtimeStatus).toMatchObject({ active: 0, settlementFailures: 0 })
        expect(yield* jobs.get("job_prune_join")).toMatchObject({ status: "cancelled" })
        expect(yield* database.db.all(sql`SELECT * FROM job`)).toEqual([])
        expect(yield* SessionRetirement.blockingRoot(database.db, parent)).toBeUndefined()
        expect(yield* execution.resume(root).pipe(Effect.flip)).toMatchObject({ reason: "retired", rootID: parent })
      }),
    )

  for (const change of ["retirement", "retirement-deletion", "missing", "successor", "write"] as const)
    retirementIt.live(
      `terminal settlement ${change === "retirement-deletion" || change === "missing" ? "observes" : "reconciles"} concurrent ${change} after classification`,
      () =>
        Effect.gen(function* () {
          const database = yield* Database.Service
          const bus = yield* Bus.Service
          const id = Session.ID.create()
          yield* seedSessions(database, [id])
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const scope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
          let terminalCommitReached = false
          const gated = Bus.Service.of({
            ...bus,
            publish: (definition, data, options) =>
              (Object.is(definition, SessionEvent.Execution.Succeeded)
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
                : Effect.void
              ).pipe(
                Effect.andThen(
                  bus.publish(
                    definition,
                    data,
                    Object.is(definition, SessionEvent.Execution.Succeeded)
                      ? {
                          ...options,
                          commit: (sequence) =>
                            Effect.sync(() => {
                              terminalCommitReached = true
                            }).pipe(Effect.andThen(options?.commit?.(sequence) ?? Effect.void)),
                        }
                      : options,
                  ),
                ),
              ),
          })
          const context = yield* buildExecution(scope, () => Effect.void).pipe(
            Effect.provideService(Bus.Service, gated),
          )
          const execution = Context.get(context, SessionExecution.Service)
          yield* execution.configureRuntime(true)
          const work = yield* execution.resume(id).pipe(Effect.forkScoped)
          yield* Deferred.await(entered)
          const ownership = yield* SessionExecutionStore.make(database.db)
          const before = yield* ownership.read(id)
          if (!before) return yield* Effect.die("Missing pre-settlement owner")
          const retired = change === "retirement" || change === "retirement-deletion"
          const removed = change === "retirement-deletion" || change === "missing"
          if (change !== "missing") yield* retireFromConnection(database, id)
          if (removed) {
            yield* database.db.delete(SessionTable).where(eq(SessionTable.id, id)).run()
            expect(yield* ownership.read(id)).toBeUndefined()
            expect(yield* SessionRetirement.blockingRoot(database.db, id)).toBe(retired ? id : undefined)
          }
          if (change === "successor")
            yield* database.db.update(SessionExecutionTable).set({ owner: "successor-after-classification" })
          if (change === "write")
            yield* bus.project(SessionEvent.Execution.Succeeded, () =>
              database.db.run(sql`SELECT * FROM pass3_missing_terminal_projection`).pipe(Effect.orDie),
            )
          yield* execution.requestRuntime("shutdown")
          yield* Deferred.succeed(release, undefined)
          const exit = yield* Fiber.await(work)
          yield* execution.awaitIdle(id)
          expect(terminalCommitReached).toBe(!removed && change !== "write")
          expect(yield* execution.runtimeStatus).toMatchObject({ settlementFailures: change === "retirement" ? 0 : 1 })
          expect(Exit.isSuccess(exit)).toBe(change === "retirement")
          if (removed && Exit.isFailure(exit)) {
            expect(yield* execution.runtimeStatus).toMatchObject({
              phase: "draining",
              active: 1,
              settlementFailures: 1,
            })
            expect(Cause.pretty(exit.cause)).toContain('insert into "session_message"')
            expect(Cause.pretty(exit.cause)).toContain("FOREIGN KEY constraint failed")
            expect(Cause.pretty(exit.cause)).not.toContain("Stale execution settlement refused")
          }
          if (change === "write" && Exit.isFailure(exit))
            expect(Cause.pretty(exit.cause)).toContain("pass3_missing_terminal_projection")
          if (change === "retirement") {
            yield* execution.awaitRuntimeStop
            expect(yield* execution.runtimeStatus).toMatchObject({ active: 0, phase: "stopping" })
          }
          if (removed) expect(yield* ownership.read(id)).toBeUndefined()
          if (!removed)
            expect(yield* ownership.read(id)).toMatchObject({
              id: before.id,
              owner: change === "successor" ? "successor-after-classification" : before.owner,
              fence: before.fence + 1,
              state: "cancelled",
              desired_active: false,
            })
          expect(
            yield* database.db.all(sql`SELECT type FROM event WHERE aggregate_id = ${id}
          AND type IN ('session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted')`),
          ).toEqual([])
          expect(yield* database.db.get(sql`SELECT time_suspended FROM session_v2 WHERE id = ${id}`)).toEqual(
            removed ? undefined : { time_suspended: null },
          )
          if (change === "retirement-deletion") {
            expect(yield* execution.resume(id).pipe(Effect.flip)).toMatchObject({ reason: "retired", rootID: id })
            expect(yield* SessionRetirement.make(database.db).retire(id)).toMatchObject({
              rootSessionID: id,
              sessionIDs: [id],
            })
          }
        }),
    )
  it.effect("retirement releases preparation and notification waiters without acknowledging work", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const id = Session.ID.make("ses_retired_notification_gate")
      yield* seedSessions(database, [id], { time_suspended: 1 })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      let dispatches = 0
      const execution = Context.get(
        yield* buildExecution(scope, () =>
          Effect.sync(() => {
            dispatches++
          }),
        ),
        SessionExecution.Service,
      )
      const notification = yield* execution
        .notify(id, SessionMessage.ID.create())
        .pipe(Effect.asVoid, Effect.exit, Effect.forkChild({ startImmediately: true }))
      const prompt = yield* execution.resume(id).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      expect(notification.pollUnsafe()).toBeUndefined()
      expect(prompt.pollUnsafe()).toBeUndefined()
      yield* execution.retire(id)
      for (const waiter of [notification, prompt]) {
        const result = yield* Fiber.join(waiter)
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) expect(Cause.squash(result.cause)).toMatchObject({ reason: "retired", rootID: id })
      }
      expect(dispatches).toBe(0)
      expect(yield* execution.active).toEqual(new Set())
    }),
  )
  it.effect("a committed remote barrier wins after a recovery worker permit becomes available", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const ids = ["ses_retire_worker_one", "ses_retire_worker_two", "ses_retire_worker_target"].map((id) =>
        Session.ID.make(id),
      )
      yield* seedSessions(database, ids, { time_suspended: 1 })
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      let preparing = 0
      let target = 0
      const execution = Context.get(
        yield* buildExecution(
          scope,
          () => Effect.void,
          undefined,
          undefined,
          undefined,
          undefined,
          (input) =>
            Effect.gen(function* () {
              if (input.sessionID === ids[2]) {
                target++
                return
              }
              preparing++
              if (preparing === 2) yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }),
        ),
        SessionExecution.Service,
      )
      const blockers = yield* Effect.forEach(ids.slice(0, 2), (id) => execution.recover(id).pipe(Effect.forkChild))
      yield* Deferred.await(entered)
      const started = yield* bus.subscribe([SessionEvent.Execution.Started]).pipe(
        Stream.filter((event) => event.data.sessionID === ids[2]),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      )
      const waiting = yield* execution.recover(ids[2]).pipe(Effect.forkChild)
      yield* Fiber.join(started)
      yield* SessionRetirement.make(database.db).retire(ids[2])
      yield* Deferred.succeed(release, undefined)
      yield* Effect.forEach([...blockers, waiting], Fiber.await)
      yield* execution.awaitIdle(ids[2])
      expect(target).toBe(0)
      expect(yield* execution.runtimeStatus).toMatchObject({ active: 0, settlementFailures: 0 })
    }),
  )
  it.effect("retirement invalidates the exact native retry wake without starting another step", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const id = Session.ID.make("ses_retired_retry")
      yield* seedSessions(database, [id])
      const parked = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      let steps = 0
      const execution = Context.get(
        yield* buildExecution(scope, (input) =>
          Effect.gen(function* () {
            steps++
            yield* input.execution?.retry(1000, 1) ?? Effect.void
            yield* Deferred.succeed(parked, undefined)
            yield* input.execution?.wait?.(1000) ?? Effect.void
            steps++
          }),
        ),
        SessionExecution.Service,
      )
      const work = yield* execution.resume(id).pipe(Effect.forkChild)
      yield* Deferred.await(parked)
      yield* execution.retire(id)
      expect(yield* execution.retryNow(id, { attempt: 1, at: 1000 })).toBe(false)
      yield* TestClock.adjust(1000)
      yield* Fiber.await(work)
      yield* execution.awaitIdle(id)
      expect(steps).toBe(1)
      expect(yield* execution.runtimeStatus).toMatchObject({ active: 0, settlementFailures: 0 })
    }),
  )
  it.effect("unavailable runtime reports a typed retirement failure without reserving a barrier", () =>
    Effect.gen(function* () {
      const id = Session.ID.make("ses_retire_unavailable")
      expect(yield* SessionExecution.noop().retire(id).pipe(Effect.flip)).toMatchObject({
        reason: "unavailable",
        rootID: id,
      })
    }),
  )
  it.effect("only a freshly covered execution-free root can report drained", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const clean = Session.ID.make("ses_retire_clean")
      const history = Session.ID.make("ses_retire_history")
      const historical = Session.ID.make("ses_retire_historical")
      yield* seedSessions(database, [clean, history, historical])
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const execution = Context.get(yield* buildExecution(scope, () => Effect.void), SessionExecution.Service)
      for (const id of [clean, history]) yield* RetirementCoverage.created(database.db, id)
      yield* seedInbox(database, history, ["steer"])
      expect(yield* execution.retire(clean)).toMatchObject({ commandStatus: "drained" })
      expect(yield* execution.retire(history)).toMatchObject({ commandStatus: "unknown" })
      expect(yield* execution.retire(historical)).toMatchObject({ commandStatus: "unknown" })
      expect(
        yield* execution
          .retire(clean)
          .pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture(undefined, undefined))),
      ).toMatchObject({ commandStatus: "unknown" })
    }).pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]"))),
  )
  it.effect("historically enrolled fresh roots expose partial provenance and never report drained", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const root = Session.ID.make("ses_historical_eligible")
      yield* seedSessions(database, [root])
      yield* RetirementCoverage.created(database.db, root)
      expect(yield* RetirementCoverage.confirmedEmpty(database.db, root)).toBe(true)
      const signed = yield* proof(database.db, root)
      yield* signed.service.enroll(signed.input, signed.signature)
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const execution = Context.get(yield* buildExecution(scope, () => Effect.void), SessionExecution.Service)
      expect(yield* execution.retire(root)).toMatchObject({
        commandStatus: "unknown",
        membershipCoverage: "attested-partial",
        historicalCleanup: "unknown",
      })
      expect(yield* execution.retire(root)).toMatchObject({ commandStatus: "unknown" })
    }).pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]"))),
  )
  for (const source of ["local", "remote", "historical"] as const)
    it.effect(`retirement commits before uncooperative cleanup and settles its ${source} revocation`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const id = Session.ID.make(`ses_retire_active_${source}`)
        const unrelated = Session.ID.make(`ses_retire_unrelated_${source}`)
        yield* seedSessions(database, [id, unrelated])
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const cleaning = yield* Deferred.make<void>()
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        let checkpoints = 0
        const context = yield* buildExecution(scope, (input) =>
          Effect.gen(function* () {
            if (input.sessionID !== id) return
            yield* Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release)))),
            )
            yield* input.execution?.checkpoint ?? Effect.void
            checkpoints++
          }),
        )
        const execution = Context.get(context, SessionExecution.Service)
        yield* execution.configureRuntime(true)
        const work = yield* execution.resume(id).pipe(Effect.forkScoped)
        yield* Deferred.await(entered)
        const before = yield* database.db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, id))
          .get()
        if (source === "remote") yield* SessionRetirement.make(database.db).retire(id)
        if (source === "historical") {
          const signed = yield* proof(database.db, id)
          yield* signed.service.enroll(signed.input, signed.signature)
        }
        const result = yield* execution.retire(id)
        expect(result).toEqual({
          rootSessionID: id,
          sessionIDs: [id],
          commandStatus: "draining",
          ...(source === "historical"
            ? {
                membershipCoverage: "attested-partial",
                historicalCleanup: "unknown",
                evidenceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
              }
            : {}),
        })
        expect(work.pollUnsafe()).toBeUndefined()
        yield* Deferred.await(cleaning)
        expect(yield* Deferred.isDone(release)).toBe(false)
        expect(yield* execution.resume(id).pipe(Effect.flip)).toMatchObject({ reason: "retired", rootID: id })
        yield* execution.resume(unrelated)
        yield* execution.requestRuntime("shutdown")
        expect(work.pollUnsafe()).toBeUndefined()
        expect(yield* execution.retire(id)).toEqual(result)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.await(work)
        yield* execution.awaitIdle(id)
        expect(yield* execution.runtimeStatus).toMatchObject({ settlementFailures: 0 })
        yield* execution.awaitRuntimeStop
        expect(yield* execution.runtimeStatus).toMatchObject({ settlementFailures: 0, active: 0, phase: "stopping" })
        expect(yield* execution.retire(id)).toMatchObject({ commandStatus: "unknown" })
        expect(
          yield* database.db.select().from(SessionExecutionTable).where(eq(SessionExecutionTable.session_id, id)).get(),
        ).toMatchObject({ state: "cancelled", fence: (before?.fence ?? 0) + 1, desired_active: false })
        expect(checkpoints).toBe(0)
      }),
    )

  it.effect("unsupported restart has no side effects; accepted restart remains effective after opposite request", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)
      expect(Exit.isFailure(yield* execution.requestRuntime("shutdown").pipe(Effect.exit))).toBe(true)
      yield* execution.configureRuntime(false)
      expect(Exit.isFailure(yield* execution.requestRuntime("restart").pipe(Effect.exit))).toBe(true)
      expect(yield* execution.runtimeStatus).toMatchObject({ phase: "running", active: 0 })
      yield* execution.configureRuntime(true)
      yield* execution.requestRuntime("restart")
      expect(yield* execution.requestRuntime("shutdown")).toMatchObject({ action: "restart" })
      yield* execution.awaitRuntimeStop
      expect(yield* execution.runtimeStatus).toMatchObject({ phase: "stopping", action: "restart", active: 0 })
    }),
  )

  for (const failure of ["fence", "write"] as const) {
    it.effect(`safe drain remains diagnosably blocked after protected ${failure} failure`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const id = Session.ID.make(`ses_drain_${failure}_failure`)
        HangDiagnostics.diagnostics.sample()
        yield* seedSessions(database, [id])
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const context = yield* buildExecution(scope, (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            yield* input.execution?.checkpoint ?? Effect.void
          }),
        )
        const execution = Context.get(context, SessionExecution.Service)
        yield* execution.configureRuntime(true)
        const work = yield* execution.resume(id).pipe(Effect.forkScoped)
        yield* Deferred.await(entered)
        yield* execution.requestRuntime("shutdown")
        if (failure === "fence") yield* database.db.update(SessionExecutionTable).set({ fence: 99, owner: "successor" })
        if (failure === "write")
          yield* database.db.run(
            sql`CREATE TRIGGER reject_f010_settle BEFORE UPDATE ON session_execution BEGIN SELECT RAISE(FAIL, 'fixture protected write refused'); END`,
          )
        yield* Deferred.succeed(release, undefined)
        expect(Exit.isFailure(yield* Fiber.await(work))).toBe(true)
        yield* execution.awaitIdle(id)
        // The runtime decides quiescence in a separate fiber after the coordinator goes idle.
        yield* TestClock.adjust(0)
        expect(yield* execution.runtimeStatus).toMatchObject({ phase: "draining", active: 1, settlementFailures: 1 })
        expect(yield* database.db.select().from(SessionExecutionTable).get()).toMatchObject({
          state: "active",
          desired_active: true,
          ...(failure === "fence" ? { fence: 99, owner: "successor" } : {}),
        })
        if (HangDiagnostics.diagnostics.enabled) {
          const markers = HangDiagnostics.diagnostics.sample().markers
          expect(markers).toContainEqual(expect.objectContaining({ kind: "runtime.drain.blocked", count: 1 }))
          expect(markers.some((row) => row.kind === "execution.settlement.failed" && row.sessionID === id)).toBe(true)
          expect(markers.some((row) => row.kind === "execution.settled" && row.sessionID === id)).toBe(false)
          if (failure === "fence")
            expect(
              markers.some(
                (row) =>
                  row.kind === "execution.settlement.rejected" &&
                  row.sessionID === id &&
                  typeof row.fence === "number" &&
                  typeof row.instance === "string" &&
                  typeof row.lineage === "string",
              ),
            ).toBe(true)
        }
      }),
    )
  }
  it.effect(
    "safe drain holds current work, parks at its checkpoint, rejects new execution and keeps first action",
    () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const id = Session.ID.make("ses_safe_drain")
        const rejected = Session.ID.make("ses_drain_rejected")
        yield* seedSessions(database, [id, rejected])
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        let steps = 0
        const context = yield* buildExecution(scope, (input) =>
          Effect.gen(function* () {
            steps++
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            yield* input.execution?.checkpoint ?? Effect.void
            steps++
          }),
        )
        const execution = Context.get(context, SessionExecution.Service)
        yield* execution.configureRuntime(true)
        const first = yield* execution.resume(id).pipe(Effect.forkScoped)
        const second = yield* execution.resume(id).pipe(Effect.forkScoped)
        yield* Deferred.await(entered)
        expect(yield* execution.requestRuntime("shutdown")).toMatchObject({
          phase: "draining",
          action: "shutdown",
          active: 1,
        })
        expect(yield* execution.requestRuntime("restart")).toMatchObject({ action: "shutdown", active: 1 })
        const duplicates = yield* Effect.all(
          Array.from({ length: 5 }, () => execution.requestRuntime("shutdown")),
          { concurrency: "unbounded" },
        )
        expect(duplicates.every((status) => status.action === "shutdown" && status.active === 1)).toBe(true)
        const stopWaiter = yield* execution.awaitRuntimeStop.pipe(Effect.forkScoped)
        expect(stopWaiter.pollUnsafe()).toBeUndefined()
        expect(Exit.isFailure(yield* execution.resume(rejected).pipe(Effect.exit))).toBe(true)
        expect(
          yield* database.db
            .select()
            .from(SessionExecutionTable)
            .where(eq(SessionExecutionTable.session_id, rejected))
            .get(),
        ).toBeUndefined()
        expect(steps).toBe(1)
        expect(yield* execution.runtimeStatus).toMatchObject({ phase: "draining", active: 1 })
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.await(first)
        yield* Fiber.await(second)
        yield* execution.awaitRuntimeStop
        yield* Fiber.join(stopWaiter)
        expect(yield* execution.runtimeStatus).toMatchObject({
          phase: "stopping",
          action: "shutdown",
          active: 0,
          parked: 1,
        })
        expect(steps).toBe(1)
        expect(yield* database.db.select().from(SessionExecutionTable).get()).toMatchObject({
          state: "parked",
          desired_active: true,
        })
      }),
  )
  it.effect("drain and scope cancellation release startup admission waiters without dispatch", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const id = Session.ID.make("ses_drain_startup_waiters")
      yield* seedSessions(database, [id], { time_suspended: 1 })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      let probes = 0
      const context = yield* buildExecution(scope, () =>
        Effect.sync(() => {
          probes++
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.configureRuntime(true)
      const storageWaiter = yield* execution.awaitPrepared(id).pipe(Effect.forkChild({ startImmediately: true }))
      const runtimeWaiter = yield* execution.resume(id).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      expect(storageWaiter.pollUnsafe()).toBeUndefined()
      expect(runtimeWaiter.pollUnsafe()).toBeUndefined()
      yield* execution.requestRuntime("shutdown")
      expect(Exit.isFailure(yield* Fiber.join(runtimeWaiter))).toBe(true)
      yield* execution.awaitRuntimeStop
      yield* Scope.close(scope, Exit.void)
      yield* Fiber.join(storageWaiter)
      expect(probes).toBe(0)
      expect(
        yield* database.db.select().from(SessionExecutionTable).where(eq(SessionExecutionTable.session_id, id)).get(),
      ).toMatchObject({ state: "parked", desired_active: true })
    }),
  )

  for (const order of ["drain-first", "deadline-first"] as const) {
    it.effect(`same-clock retry deadline and drain ${order} park before the next provider checkpoint`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const id = Session.ID.make(`ses_retry_tie_${order}`)
        yield* seedSessions(database, [id])
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        let probes = 0
        const context = yield* buildExecution(scope, (input) =>
          Effect.gen(function* () {
            yield* input.execution?.retry(1000) ?? Effect.void
            yield* Deferred.succeed(entered, undefined)
            yield* input.execution?.wait?.(1000) ?? Effect.never
            yield* Deferred.await(release)
            yield* input.execution?.checkpoint ?? Effect.void
            probes++
          }),
        )
        const execution = Context.get(context, SessionExecution.Service)
        yield* execution.configureRuntime(true)
        const stop = Effect.sleep(1000).pipe(Effect.andThen(execution.requestRuntime("restart")))
        const first =
          order === "drain-first" ? yield* stop.pipe(Effect.forkChild({ startImmediately: true })) : undefined
        yield* execution.wake(id)
        yield* Deferred.await(entered)
        const second =
          order === "deadline-first" ? yield* stop.pipe(Effect.forkChild({ startImmediately: true })) : undefined
        yield* TestClock.adjust(1000)
        if (first) yield* Fiber.join(first)
        if (second) yield* Fiber.join(second)
        yield* Deferred.succeed(release, undefined)
        yield* execution.awaitRuntimeStop
        expect(probes).toBe(0)
        expect(
          yield* database.db.select().from(SessionExecutionTable).where(eq(SessionExecutionTable.session_id, id)).get(),
        ).toMatchObject({ state: "parked", desired_active: true, retry_at: 1000 })
      }),
    )
  }

  it.effect("drain parks a long retry immediately and retains the absolute deadline without another probe", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const id = Session.ID.make("ses_safe_retry_drain")
      HangDiagnostics.diagnostics.sample()
      yield* seedSessions(database, [id])
      const entered = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      let probes = 0
      const context = yield* buildExecution(scope, (input) =>
        Effect.gen(function* () {
          yield* input.execution?.retry(86400000) ?? Effect.void
          yield* Deferred.succeed(entered, undefined)
          yield* input.execution?.wait?.(86400000) ?? Effect.never
          probes++
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.configureRuntime(true)
      yield* execution.wake(id)
      yield* Deferred.await(entered)
      expect(yield* execution.runtimeStatus).toMatchObject({ active: 1, parked: 1 })
      yield* execution.requestRuntime("restart")
      yield* execution.awaitRuntimeStop
      expect(probes).toBe(0)
      expect(yield* database.db.select().from(SessionExecutionTable).get()).toMatchObject({
        state: "parked",
        retry_at: 86400000,
      })
      if (HangDiagnostics.diagnostics.enabled) {
        const markers = HangDiagnostics.diagnostics.sample().markers
        expect(markers).toContainEqual(expect.objectContaining({ kind: "retry.parked", sessionID: id, at: 86400000 }))
        expect(markers).toContainEqual(
          expect.objectContaining({ kind: "runtime.phase", phase: "draining", action: "restart" }),
        )
        expect(markers).toContainEqual(
          expect.objectContaining({ kind: "execution.settled", sessionID: id, state: "parked", cause: "shutdown" }),
        )
        expect(markers.some((row) => row.sessionID === id && row.outcome === "succeeded")).toBe(false)
      }
    }),
  )
  it.effect("authorized pre-start recovery parks on drain without another warning or provider probe", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const id = Session.ID.make("ses_authorized_prestart_drain")
      yield* seedSessions(database, [id], { time_suspended: 1 })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      let probes = 0
      const context = yield* buildExecution(scope, () =>
        Effect.sync(() => {
          probes++
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.configureRuntime(true)
      const session = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, id)).get()
      if (!session) return yield* Effect.die("Missing Session")
      const inputScope = {
        sessionID: id,
        projectID: session.project_id,
        directory: AbsolutePath.make(session.directory),
      }
      yield* database.db
        .update(SessionExecutionTable)
        .set({ retry_at: 86400000 })
        .where(eq(SessionExecutionTable.session_id, id))
      const before = yield* execution.recoveryStatus(inputScope)
      if (!before.executionID || !before.lineage) return yield* Effect.die("Missing execution identity")
      yield* execution.continueRecovery({
        scope: inputScope,
        executionID: before.executionID,
        lineage: before.lineage,
        fence: before.fence,
        state: "parked",
        acknowledgeUncertainEffects: true,
        reason: "Synthetic pre-start drain race",
      })
      yield* execution.requestRuntime("restart")
      yield* execution.awaitRuntimeStop
      expect(probes).toBe(0)
      expect(yield* execution.runtimeStatus).toMatchObject({
        phase: "stopping",
        active: 0,
        settlementFailures: 0,
        parked: 1,
      })
      expect(
        yield* database.db.select().from(SessionExecutionTable).where(eq(SessionExecutionTable.session_id, id)).get(),
      ).toMatchObject({
        state: "parked",
        desired_active: true,
        retry_at: 86400000,
        fence: before.fence + 1,
        id: before.executionID,
      })
      yield* Scope.close(scope, Exit.void)
      const replacementScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(replacementScope, Exit.void))
      const replacement = yield* buildExecution(replacementScope, () =>
        Effect.sync(() => {
          probes++
        }),
      )
      const restart = Context.get(replacement, SessionRestart.Service)
      const next = Context.get(replacement, SessionExecution.Service)
      // The boot sweep schedules recovery; its return does not mean the recovered drain has settled.
      yield* restart.resumeSuspendedSessions
      yield* next.awaitPrepared(id)
      yield* TestClock.adjust(86_399_999)
      expect(probes).toBe(0)
      yield* TestClock.adjust(1)
      yield* next.awaitIdle(id)
      expect(probes).toBe(1)
      expect(yield* next.recoveryStatus(inputScope)).toMatchObject({ state: "completed", desiredActive: false })
    }),
  )
  test("classifies success and typed failure terminals", () => {
    expect(SessionExecution.terminal(Exit.succeed(undefined))).toEqual({ type: "succeeded" })
    expect(
      SessionExecution.terminal(
        Exit.fail(
          new AIError({
            reason: new TransportError({ message: "Disconnected", transport: "http", operation: "request" }),
          }),
        ),
      ),
    ).toEqual({ type: "failed", error: { type: "provider.transport", message: "Disconnected" } })
  })

  test("defaults owner-scope interruption to shutdown and preserves explicit reasons", () => {
    const interrupted = Effect.runSyncExit(Effect.interrupt)
    expect(SessionExecution.terminal(interrupted)).toEqual({ type: "interrupted", reason: "shutdown" })
    expect(SessionExecution.terminal(interrupted, "user")).toEqual({ type: "interrupted", reason: "user" })
  })

  it.effect("retains a directly driven child's claim without guessing its prompt after teardown", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const parent = Session.ID.make("ses_recover_parent")
      const child = Session.ID.make("ses_recover_child")
      const idle = Session.ID.make("ses_recover_idle")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child, idle], { parent_id: parent })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const running = yield* Deferred.make<void>()
      const before = yield* buildExecution(scope, () =>
        Deferred.succeed(running, undefined).pipe(Effect.andThen(Effect.never)),
      )
      yield* Context.get(before, SessionExecution.Service).resume(child).pipe(Effect.forkIn(scope))
      yield* Deferred.await(running)
      yield* Scope.close(scope, Exit.void)
      expect((yield* claims(database))[child]).toBe(true)

      const drained: Session.ID[] = []
      const after = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
        Effect.sync(() => void drained.push(sessionID)),
      )
      const restart = Context.get(after, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions
      expect((yield* store.context(child)).filter((message) => message.type === "synthetic")).toEqual([])
      yield* Context.get(after, SessionExecution.Service).awaitIdle(child)
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: true, [idle]: false })
    }),
  )

  it.effect("leaves a child parked when its parent is gone or its restart budget is exhausted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = Session.ID.make("ses_child_budget_parent")
      const exhausted = Session.ID.make("ses_child_budget_exhausted")
      const orphan = Session.ID.make("ses_child_budget_orphan")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [exhausted], { parent_id: parent, time_suspended: Date.now(), resume_attempts: 2 })
      yield* seedSessions(database, [orphan], { parent_id: Session.ID.make("ses_deleted"), time_suspended: Date.now() })
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        yield* Scope.fork(yield* Effect.scope),
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        { maxAttempts: 2 },
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Effect.forEach([exhausted, orphan], Context.get(context, SessionExecution.Service).awaitIdle)
      expect(drained).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [exhausted]: true, [orphan]: true })
      expect(yield* attempts(database, exhausted)).toBe(3)
    }),
  )

  testEffect(
    AppNodeBuilder.build(LayerNode.group([Database.node, Session.node]), [
      offlineModels,
      PersistentPty.node.replace(disabledPersistentPtyLayer),
      Config.node.replace(Config.testLayer([])),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
    ]),
  ).live("watch capture uses direct shell exit without a runner settlement", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessions = yield* Session.Service
      const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
      const session = yield* sessions.create({ location: Location.Ref.make({ directory }) })
      yield* watch(database, session.id)
      yield* sessions.shell({ sessionID: session.id, command: "exit 7" })
      expect(yield* notices(database)).toMatchObject([{ event: "failed" }, { event: "idle" }])
      yield* sessions.shell({ sessionID: session.id, command: "exit 0" })
      expect((yield* notices(database)).map((row) => row.event)).toEqual(["completed", "failed", "idle", "idle"])
      expect(yield* database.db.select().from(SessionExecutionTable)).toEqual([])
    }),
  )

  it.effect("watch capture rolls back terminal settlement when the idle notice fails", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const id = Session.ID.make("ses_watch_rollback")
      yield* seedSessions(database, [id])
      yield* watch(database, id)
      yield* database.db.run(sql`CREATE TRIGGER reject_watch_idle BEFORE INSERT ON session_watch_notice
        WHEN NEW.event = 'idle' BEGIN SELECT RAISE(FAIL, 'refused idle notice'); END`)
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)
      expect(Exit.isFailure(yield* execution.resume(id).pipe(Effect.exit))).toBe(true)
      expect(yield* execution.runtimeStatus).toMatchObject({ settlementFailures: 1 })
      expect((yield* claims(database))[id]).toBe(true)
      expect(yield* database.db.select().from(SessionWatchNoticeTable)).toEqual([])
      expect(yield* database.db.select().from(SessionExecutionTable).get()).toMatchObject({ state: "active" })
    }),
  )

  it.effect("claims at execution start, releases on completion, and preserves through teardown", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const interrupted = Session.ID.make("ses_claim_interrupted")
      const completed = Session.ID.make("ses_claim_completed")
      yield* seedSessions(database, [interrupted, completed])
      yield* watch(database, completed, interrupted)
      yield* watch(database, interrupted, completed)

      // Each drain signals once it runs; the claim commits before the drain starts.
      const interruptedRunning = yield* Deferred.make<void>()
      const completedRunning = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        sessionID === completed
          ? Deferred.succeed(completedRunning, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Deferred.succeed(interruptedRunning, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const completedActive = execution.isActive(completed)
      expect(yield* completedActive).toBe(false)
      yield* execution.resume(interrupted).pipe(Effect.forkScoped)
      const completing = yield* execution.resume(completed).pipe(Effect.forkIn(scope))
      yield* Deferred.await(interruptedRunning)
      yield* Deferred.await(completedRunning)

      // The write-ahead claim exists WHILE the turns run — no shutdown hook involved.
      expect(yield* claims(database)).toEqual({ [interrupted]: true, [completed]: true })
      expect(yield* completedActive).toBe(true)
      expect(yield* execution.isActive(interrupted)).toBe(true)

      // A drain that finishes on its own releases its claim.
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(completing)
      yield* execution.awaitIdle(completed)
      expect((yield* claims(database))[completed]).toBe(false)
      expect(yield* completedActive).toBe(false)
      expect(yield* execution.isActive(interrupted)).toBe(true)

      // Teardown interruption (graceful twin of an unclean death) preserves the claim
      // for the next server start.
      yield* Scope.close(scope, Exit.void)
      expect((yield* claims(database))[interrupted]).toBe(true)
      expect(yield* execution.isActive(interrupted)).toBe(false)
      expect(
        yield* database.db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, interrupted))
          .get(),
      ).toMatchObject({ state: "parked", desired_active: true })
      const row = yield* database.db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, completed))
        .get()
      expect(yield* notices(database)).toMatchObject([
        { source_id: completed, execution_id: row?.id, event: "completed" },
        { source_id: completed, execution_id: row?.id, event: "idle" },
      ])
    }),
  )

  it.effect("a user interrupt releases the claim so the turn never resurrects", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_claim_user_cancel")
      yield* seedSessions(database, [sessionID])
      yield* watch(database, sessionID)

      const draining = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)
      expect((yield* claims(database))[sessionID]).toBe(true)

      expect(yield* execution.interrupt(sessionID)).toBeTrue()
      yield* execution.awaitIdle(sessionID)
      expect((yield* claims(database))[sessionID]).toBe(false)
      expect(yield* notices(database)).toMatchObject([{ event: "cancelled" }, { event: "idle" }])
      expect(yield* database.db.select().from(SessionExecutionTable).get()).toMatchObject({
        state: "cancelled",
        desired_active: false,
      })
    }),
  )

  it.effect("a drain that stops itself for the user (a declined tool call) releases the claim", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_claim_declined")
      yield* seedSessions(database, [sessionID])

      const drained: Session.ID[] = []
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), (input) =>
        Effect.sync(() => void drained.push(input.sessionID)).pipe(
          Effect.andThen(input.stopReason?.("user") ?? Effect.void),
          Effect.andThen(Effect.interrupt),
        ),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.exit)
      yield* execution.awaitIdle(sessionID)
      expect((yield* claims(database))[sessionID]).toBe(false)

      // Nothing is left for the next server start to resume.
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* execution.awaitIdle(sessionID)
      expect(drained).toEqual([sessionID])
    }),
  )

  it.effect("tells the drain once the user stopped it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_interruption_user")
      yield* seedSessions(database, [sessionID])
      const draining = yield* Deferred.make<(() => string | undefined) | undefined>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Deferred.succeed(draining, input.interruption).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      const reason = yield* Deferred.await(draining)
      // Teardown interrupts without a reason, so only a user's stop reads as one.
      expect(reason?.()).toBeUndefined()
      yield* execution.interrupt(sessionID)
      expect(reason?.()).toBe("user")
      yield* execution.awaitIdle(sessionID)
    }),
  )

  it.effect("stops admission but lets the same attempt clear its retained tool evidence during cleanup", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_interrupt_tool_evidence")
      const assistantID = SessionMessage.ID.create()
      yield* seedSessions(database, [sessionID])
      const draining = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const retained = () => database.db.all(sql`select call_id from session_execution_tool order by call_id`)
      const context = yield* buildExecution(scope, ({ execution }) =>
        Effect.gen(function* () {
          if (!execution) return yield* Effect.die("Missing dispatch permit")
          yield* execution.retain(assistantID, "current", "matching", { metadata: {}, raw: "{}" })
          yield* execution.retain(assistantID, "current", "unmatched", { metadata: {}, raw: "{}" })
          yield* Deferred.succeed(draining, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.gen(function* () {
                expect(yield* execution.valid).toBe(false)
                expect(yield* execution.settlementValid ?? Effect.succeed(false)).toBe(true)
                yield* execution.retain(assistantID, "current", "new", { metadata: {}, raw: "{}" })
                yield* execution.retain(assistantID, "stale", "unmatched", undefined)
                yield* execution.retain(assistantID, "current", "matching", undefined)
              }),
            ),
          )
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)
      expect(yield* retained()).toEqual([{ call_id: "matching" }, { call_id: "unmatched" }])
      expect(yield* execution.interrupt(sessionID)).toBe(true)
      yield* execution.awaitIdle(sessionID)
      expect(yield* retained()).toEqual([{ call_id: "unmatched" }])
    }),
  )

  it.effect("withdraws the exact prepared child prompt without stopping unrelated child work", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const sessions = yield* Session.Service
      const parent = Session.ID.make("ses_stop_prepared_parent")
      const child = Session.ID.make("ses_stop_prepared_child")
      const model = Model.Ref.make({ id: Model.ID.make("fake"), providerID: Provider.ID.make("fake") })
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* database.db
        .update(SessionTable)
        .set({ agent: Agent.defaultID, model })
        .where(eq(SessionTable.id, child))
        .pipe(Effect.orDie)
      const marker = yield* sessions.synthetic({ sessionID: parent, text: "Prepared command", resume: false })
      yield* SessionInbox.promoteExact(database.db, bus, parent, marker.id, Effect.void)
      const children = yield* SessionChild.make(database.db, store, bus)
      const promptID = SessionMessage.ID.create()
      yield* children.register({
        prompt_id: promptID,
        child_id: child,
        parent_id: parent,
        parent_message_id: marker.id,
        parent_call_id: "prepared-command",
        directory: "/project",
        agent: Agent.defaultID,
        model,
        description: "Prepared command",
        source: "queue",
        input: {},
        mode: "background",
      })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const parentDraining = yield* Deferred.make<void>()
      const childDraining = yield* Deferred.make<void>()
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Deferred.succeed(sessionID === parent ? parentDraining : childDraining, undefined).pipe(
          Effect.andThen(Effect.never),
        ),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(child).pipe(Effect.forkScoped)
      yield* Deferred.await(childDraining)
      const inbox = yield* SessionInbox.Service
      const prepared = { text: "Prepared child" }
      yield* children.prepare(promptID, prepared)
      yield* inbox.admit({
        id: promptID,
        sessionID: child,
        item: { type: "user", payload: prepared, delivery: "steer" },
      })
      yield* execution.resume(parent).pipe(Effect.forkScoped)
      yield* Deferred.await(parentDraining)
      yield* execution.interrupt(parent)
      yield* execution.awaitIdle(parent)
      expect((yield* children.read(promptID))?.cancelled).toBe(true)
      expect(yield* SessionInbox.find(database.db, promptID)).toBeUndefined()
      expect(yield* execution.isActive(child)).toBe(true)
      expect((yield* claims(database))[child]).toBe(true)
    }),
  )

  it.effect("root control cancels only the captured active generation, never its replacement or cleanup", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_control_cancel")
      yield* seedSessions(database, [sessionID])
      const first = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      const cleanup = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () =>
        Effect.gen(function* () {
          if (yield* Deferred.succeed(first, undefined)) return yield* Deferred.await(finish)
          yield* Deferred.succeed(second, undefined)
          yield* Effect.never.pipe(Effect.ensuring(Deferred.await(cleanup)))
        }),
      )
      yield* Effect.addFinalizer(() => Deferred.succeed(cleanup, undefined).pipe(Effect.asVoid))
      const execution = Context.get(context, SessionExecution.Service)
      expect(yield* execution.controlGeneration(sessionID)).toBeUndefined()
      expect(yield* execution.controlCancel(sessionID, "idle")).toBeFalse()
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(first)
      const old = yield* execution.controlGeneration(sessionID)
      if (!old) throw new Error("Missing initial generation")
      yield* Deferred.succeed(finish, undefined)
      yield* execution.awaitIdle(sessionID)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(second)
      const current = yield* execution.controlGeneration(sessionID)
      if (!current) throw new Error("Missing replacement generation")
      expect(current).not.toBe(old)
      expect(yield* execution.controlCancel(sessionID, old)).toBeFalse()
      expect(yield* execution.controlGeneration(sessionID)).toBe(current)
      yield* database.db.update(SessionTable).set({ time_archived: 1 }).where(eq(SessionTable.id, sessionID))
      expect(yield* execution.controlGeneration(sessionID)).toBeUndefined()
      expect(yield* execution.controlCancel(sessionID, current)).toBeFalse()
      yield* database.db.update(SessionTable).set({ time_archived: null }).where(eq(SessionTable.id, sessionID))
      expect(yield* execution.controlCancel(sessionID, current)).toBeTrue()
      expect(yield* execution.isActive(sessionID)).toBeTrue()
      expect(yield* execution.controlGeneration(sessionID)).toBeUndefined()
      expect(yield* execution.controlCancel(sessionID, current)).toBeFalse()
      yield* Deferred.succeed(cleanup, undefined)
      yield* execution.awaitIdle(sessionID)
      expect(yield* execution.controlCancel(sessionID, current)).toBeFalse()
      expect(yield* database.db.select().from(SessionExecutionTable).get()).toMatchObject({
        state: "cancelled",
        desired_active: false,
      })
    }),
  )

  it.effect("reports an idle interrupt as a no-op", () =>
    Effect.gen(function* () {
      const sessionID = Session.ID.make("ses_idle_cancel")
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.never)
      const execution = Context.get(context, SessionExecution.Service)

      expect(yield* execution.interrupt(sessionID)).toBeFalse()
      expect(yield* execution.active).not.toContain(sessionID)
      expect(yield* execution.isActive(sessionID)).toBe(false)
    }),
  )

  it.effect("does not resume a user-cancelled background child whose notification was not admitted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = Session.ID.make("ses_cancelled_background_parent")
      const child = Session.ID.make("ses_cancelled_background_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })

      const running = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const jobs = yield* Job.make.pipe(Scope.provide(scope))
      const context = yield* buildExecution(
        scope,
        () => Deferred.succeed(running, undefined).pipe(Effect.andThen(Effect.never)),
        undefined,
        jobs,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "general",
          description: "Cancelled inspection",
        },
        run: execution.resume(child).pipe(Effect.as("unused")),
      })
      yield* jobs.background(child)
      yield* Deferred.await(running)
      expect(yield* execution.interrupt(child)).toBeTrue()
      yield* execution.awaitIdle(child)
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      // Wave 2 reports a user cancel as soon as the busy period settles and acknowledges it.
      const immediate = (yield* SessionInbox.list(database.db, parent)).find((item) => item.type === "synthetic")
      expect(immediate).toMatchObject({
        payload: { text: expect.stringContaining("Subagent cancelled"), metadata: { state: "cancelled" } },
      })
      expect(yield* jobs.pendingBackground).toEqual([])
      yield* Scope.close(scope, Exit.void)

      // Reproduce a crash after the terminal commit but before admission: the child is idle,
      // the admitted notice is gone, and only the durable marker remains.
      if (!immediate) return yield* Effect.die("cancelled report missing")
      yield* database.db
        .delete(SessionInboxTable)
        .where(eq(SessionInboxTable.id, immediate.id))
        .run()
        .pipe(Effect.orDie)
      yield* database.db
        .insert(JobTable)
        .values({
          notification_id: immediate.id,
          id: child,
          session_id: parent,
          child_session_id: child,
          kind: "subagent",
          title: "Cancelled inspection",
          status: "cancelled",
          recovery: {
            kind: "subagent",
            parentSessionID: parent,
            childSessionID: child,
            agent: "general",
            description: "Cancelled inspection",
          },
        })
        .run()
        .pipe(Effect.orDie)

      const restartedScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(restartedScope, Exit.void))
      const restartedJobs = yield* Job.make.pipe(Scope.provide(restartedScope))
      const drained: Session.ID[] = []
      const restarted = yield* buildExecution(
        restartedScope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restartedJobs,
      )
      yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
      yield* Context.get(restarted, SessionExecution.Service).awaitIdle(parent)
      expect(drained).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* restartedJobs.pendingBackground).toHaveLength(1)
    }),
  )

  it.effect("settles a subagent a declined permission interrupted instead of treating it as a shutdown", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = Session.ID.make("ses_declined_child_parent")
      const child = Session.ID.make("ses_declined_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })

      const started = yield* Deferred.make<void>()
      const declined = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const jobs = yield* Job.make.pipe(Scope.provide(scope))
      const context = yield* buildExecution(
        scope,
        (input) =>
          // SessionStep records the stop a decline causes before it interrupts the step.
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(declined)),
            Effect.andThen(input.stopReason?.("user") ?? Effect.void),
            Effect.andThen(Effect.interrupt),
          ),
        undefined,
        jobs,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "general",
          description: "Declined inspection",
        },
        run: execution.resume(child).pipe(Effect.as("unused")),
      })
      yield* Deferred.await(started)
      yield* jobs.background(child)
      expect((yield* claims(database))[child]).toBe(true)

      yield* Deferred.succeed(declined, undefined)
      yield* execution.awaitIdle(child)
      yield* jobs.wait({ id: child })

      // The parent must still learn the child stopped, and no durable row may stay running.
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { payload: { text: expect.stringContaining("Subagent cancelled"), metadata: { state: "cancelled" } } },
      ])
      expect(yield* jobs.pendingBackground).toEqual([])
      expect((yield* claims(database))[child]).toBe(false)
    }),
  )

  it.effect("retains an unlinked cancellation without clearing the child's claim or waking the parent", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_cancel_parent")
      const child = Session.ID.make("ses_cancel_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now(), resume_attempts: 1 })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          childSessionID: child,
          parentSessionID: parent,
          agent: "general",
          description: "Inspect",
        },
        background: true,
        run: Effect.never,
      })
      yield* jobs.cancel(child)
      const scope = yield* Scope.fork(yield* Effect.scope)
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions
      yield* Context.get(context, SessionExecution.Service).awaitIdle(parent)
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect((yield* claims(database))[child]).toBe(true)
      expect(yield* attempts(database, child)).toBe(1)
      expect(yield* restarted.pendingBackground).toHaveLength(1)
    }),
  )

  it.effect("writes fenced startup breadcrumbs before preparation and stops watching before drain", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const id = Session.ID.make("ses_private_breadcrumb")
      yield* seedSessions(database, [id], { time_suspended: Date.now() })
      const scope = yield* Scope.fork(yield* Effect.scope)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const draining = yield* Deferred.make<void>()
      const context = yield* buildExecution(
        scope,
        () => Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
        undefined,
        undefined,
        undefined,
        undefined,
        () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(entered)
      const rows = () =>
        readFileSync(path.join(Global.Path.log, "startup-recovery.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      const last = rows().at(-1)
      expect(last).toMatchObject({ phase: "prepare", outcome: "entered", fence: expect.any(Number) })
      const boot = () => rows().filter((row) => row.bootstrapID === last.bootstrapID)
      expect(boot().some((row) => row.phase === "sweep")).toBe(true)
      expect(JSON.stringify(boot())).not.toContain(id)
      yield* TestClock.adjust(30_000)
      expect(boot().at(-1)).toMatchObject({ traceID: last.traceID, outcome: "waiting", elapsedMs: 30_000 })
      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(draining)
      yield* TestClock.adjust(120_000)
      expect(boot().filter((row) => row.outcome === "waiting")).toHaveLength(1)
      expect(boot().at(-1)).toMatchObject({ phase: "prepare", outcome: "completed" })
    }),
  )

  it.effect("starts every claimed execution without waiting for earlier drains to finish", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionIDs = Array.from({ length: 5 }, (_, index) => Session.ID.make(`ses_resume_concurrent_${index}`))
      yield* seedSessions(database, sessionIDs, { time_suspended: Date.now() })

      const entered = yield* Queue.unbounded<Session.ID>()
      const started: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => {
          started.push(sessionID)
        }).pipe(Effect.andThen(Queue.offer(entered, sessionID)), Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions
      yield* Queue.take(entered)
      for (let count = 1; count < sessionIDs.length; count++) {
        yield* TestClock.adjust(1999)
        expect(started).toHaveLength(count)
        yield* TestClock.adjust(1)
        yield* Queue.take(entered)
      }

      expect([...(yield* execution.active)].toSorted()).toEqual(sessionIDs.toSorted())
    }),
  )

  it.live("startup services event-loop work during historical admission scans", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const ids = Array.from({ length: 256 }, (_, n) => Session.ID.make(`ses_history_${n}`))
      yield* seedSessions(database, ids, { time_suspended: 1, resume_attempts: 2 })
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), () => Effect.die("unexpected drain"))
      const execution = Context.get(context, SessionExecution.Service)
      let served = false
      setImmediate(() => { served = true })
      expect(yield* execution.prepareRecovery).toHaveLength(ids.length)
      expect(served).toBe(true)
      expect((yield* execution.active).size).toBe(0)
    }),
  )

  it.effect("a second startup notice for one parent leaves capacity for another parent", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = Session.ID.make("ses_notice_a")
      const other = Session.ID.make("ses_notice_b")
      yield* seedSessions(database, [parent, other])
      const notices = [parent, parent, other].map((session_id, index) => ({
        session_id,
        id: SessionMessage.ID.create(),
        type: "synthetic" as const,
        payload: { text: `result ${index}` },
        delivery: "steer" as const,
        wake_on_restart: true,
        enqueued_seq: index + 1,
      }))
      yield* database.db.insert(SessionInboxTable).values(notices).pipe(Effect.orDie)
      const entered = yield* Queue.unbounded<Session.ID>()
      const release = yield* Deferred.make<void>()
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
        Queue.offer(entered, sessionID).pipe(Effect.andThen(Deferred.await(release))),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      // Both notices can observe an idle parent before the first reserves its drain.
      yield* execution.withAdmission(parent, () => restart.resumeSuspendedSessions.pipe(Effect.andThen(TestClock.adjust(0))))
      expect([yield* Queue.take(entered), yield* Queue.take(entered)].sort()).toEqual([parent, other])
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)
      yield* Deferred.succeed(release, undefined)
      expect(yield* Queue.take(entered)).toBe(parent)
      yield* execution.awaitIdle(parent)
      yield* execution.awaitIdle(other)
      const store = yield* SessionStore.Service
      for (const notice of notices) expect((yield* store.message(notice.id))?.sessionID).toBe(notice.session_id)
    }),
  )

  it.effect("startup keeps two blocked setups separate from ordinary work and two notification drains", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const roots = [1, 2, 3].map((n) => Session.ID.make(`ses_setup_${n}`))
      const parents = [1, 2, 3].map((n) => Session.ID.make(`ses_notice_${n}`))
      const live = Session.ID.make("ses_live")
      yield* seedSessions(database, roots, { time_suspended: 1 })
      yield* seedSessions(database, [...parents, live])
      yield* database.db.insert(SessionInboxTable).values(parents.map((session_id) => ({
        session_id,
        id: SessionMessage.ID.create(),
        type: "synthetic" as const,
        payload: { text: "result" },
        delivery: "steer" as const,
        wake_on_restart: true,
        enqueued_seq: 1,
      }))).pipe(Effect.orDie)
      const preparing = yield* Queue.unbounded<Session.ID>()
      const notices = yield* Queue.unbounded<Session.ID>()
      const release = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        yield* Scope.fork(yield* Effect.scope),
        ({ sessionID }) => Effect.gen(function* () {
          drained.push(sessionID)
          if (!parents.includes(sessionID)) return
          yield* Queue.offer(notices, sessionID)
          yield* Deferred.await(finish)
        }),
        undefined, undefined, undefined, undefined,
        ({ sessionID }) => roots.includes(sessionID)
          ? Queue.offer(preparing, sessionID).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      const first = yield* Queue.take(preparing)
      yield* Queue.take(notices)
      yield* Queue.take(notices)
      yield* TestClock.adjust(2000)
      const second = yield* Queue.take(preparing)
      yield* TestClock.adjust(2000)
      yield* execution.resume(live)
      expect(drained).toContain(live)
      expect(yield* Queue.size(notices)).toBe(0)
      expect([...(yield* execution.active)].filter((id) => roots.includes(id)).sort()).toEqual([first, second].sort())
      yield* Deferred.succeed(finish, undefined)
      yield* Queue.take(notices)
      yield* Deferred.succeed(release, undefined)
      yield* Queue.take(preparing)
      yield* Effect.forEach([...roots, ...parents], execution.awaitIdle)
      expect(drained.sort()).toEqual([...roots, ...parents, live].sort())
    }),
  )

  it.effect("a lost startup claim costs no additional pacing interval", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const ids = [1, 2, 3].map((n) => Session.ID.make(`ses_claim_${n}`))
      yield* seedSessions(database, ids, { time_suspended: 1 })
      const entered = yield* Queue.unbounded<Session.ID>()
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
        Queue.offer(entered, sessionID).pipe(Effect.asVoid),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const [first, lost, last] = yield* execution.prepareRecovery
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* Queue.take(entered)).toBe(first)
      yield* database.db.update(SessionExecutionTable).set({ state: "cancelled", desired_active: false })
        .where(eq(SessionExecutionTable.session_id, lost)).pipe(Effect.orDie)
      yield* TestClock.adjust(2000)
      expect(yield* Queue.take(entered)).toBe(last)
      yield* execution.awaitPrepared(lost)
      expect(yield* Queue.size(entered)).toBe(0)
    }),
  )

  it.effect("resumes each claimed Session at most once", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const first = Session.ID.make("ses_resume_first")
      const second = Session.ID.make("ses_resume_second")
      yield* seedSessions(database, [first, second], { time_suspended: Date.now() })

      const drained: string[] = []
      const bothDraining = yield* Deferred.make<void>()
      const firstDrain = yield* Deferred.make<void>()
      const continued: SessionEvent.Synthetic[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => {
          drained.push(sessionID)
          Deferred.doneUnsafe(firstDrain, Effect.void)
          if (drained.length === 2) Deferred.doneUnsafe(bothDraining, Effect.void)
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* bus.project(SessionEvent.Synthetic, (event) => Effect.sync(() => void continued.push(event)))

      // The sweep forks resumed drains, so completion is observed through the executions.
      yield* restart.resumeSuspendedSessions
      yield* Deferred.await(firstDrain)
      yield* TestClock.adjust(2000)
      yield* Deferred.await(bothDraining)
      yield* Effect.forEach([first, second], execution.awaitIdle, { discard: true })
      expect(drained.toSorted()).toEqual([first, second])
      expect(continued).toEqual([])
      // Drains completed naturally, so claims are released and counters reset.
      expect(yield* claims(database)).toEqual({ [first]: false, [second]: false })
      expect(yield* attempts(database, first)).toBe(0)

      yield* restart.resumeSuspendedSessions
      expect(drained.length).toBe(2)
      expect(continued.length).toBe(0)
      yield* Scope.close(scope, Exit.void)
    }),
  )

  it.effect("keeps a queued prompt parked while restart continues the interrupted turn", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_resume_queued")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now() })
      yield* seedInbox(database, sessionID, ["queue"])

      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const drained = yield* Deferred.make<void>()
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), (input) =>
        Effect.sync(() => void drains.push({ at: input.at, promotable: input.promotable })).pipe(
          Effect.andThen(Deferred.succeed(drained, undefined)),
        ),
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(drained)
      yield* Context.get(context, SessionExecution.Service).awaitIdle(sessionID)

      // Entering mid-turn reaches only steers and a queued control, so the queued prompt waits
      // for the turn's idle boundary instead of joining the continuation.
      expect(drains).toEqual([{ at: { _tag: "Continue", step: 1 }, promotable: "input" }])
    }),
  )

  it.effect("quarantines exhausted recovery without discarding the claim evidence", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const sessionID = Session.ID.make("ses_resume_exhausted")
      // A claim from a dead process, already resumed twice without completing.
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now(), resume_attempts: 2 })

      const drained: string[] = []
      const failures: SessionEvent.Execution.Failed[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID: id }) => Effect.sync(() => void drained.push(id)), {
        maxAttempts: 2,
      })
      const restart = Context.get(context, SessionRestart.Service)
      yield* bus.project(SessionEvent.Execution.Failed, (event) => Effect.sync(() => void failures.push(event)))

      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
      expect(failures).toEqual([])
      expect(yield* claims(database)).toEqual({ [sessionID]: true })
      expect(yield* attempts(database, sessionID)).toBe(3)
    }),
  )

  const handoffHistory = Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const sessionID = Session.ID.create()
    yield* seedSessions(database, [sessionID])
    const ownership = yield* SessionExecutionStore.make(db)
    const queue = SessionQueueStore.make(db)
    const scope = { sessionID, projectID: Project.ID.global, directory: "/project" }
    const selection = {
      agent: Agent.ID.make("build"),
      model: Model.Ref.make({ providerID: Provider.ID.make("fixture"), id: Model.ID.make("test") }),
    }
    const text = "fixture"
    const user = SessionMessage.ID.create()
    const assistant = SessionMessage.ID.create()
    const item = { id: "item", owner: "runner", intent: "test" }
    yield* queue.submit(scope, { id: item.id, payload: { kind: "prompt", text, ...selection } })
    yield* queue.claim(scope, { ...item, delivery: "queue", revision: (yield* queue.snapshot(scope)).revision })
    yield* queue.deliver(scope, {
      ...item,
      messageID: user,
      prepared: {
        kind: "prompt",
        selection,
        item: { type: "user", delivery: "queue", payload: { text, selection } },
      },
    })
    yield* db.insert(SessionMessageTable).values([
      { session_id: sessionID, id: user, type: "user", seq: -2, data: { text, selection, time: { created: 1 } } },
      {
        session_id: sessionID,
        id: assistant,
        type: "assistant",
        seq: -1,
        data: { ...selection, content: [], time: { created: 2, completed: 3 }, finish: "tool-calls" },
      },
    ])
    yield* db.insert(SessionPartTable).values({
      session_id: sessionID,
      message_id: assistant,
      type: "tool",
      ordinal: 0,
      call_id: "call",
      data: {
        type: "tool",
        id: "call",
        name: "subagent",
        executed: false,
        time: { created: 2, ran: 2, completed: 3 },
        state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
      },
    })
    return { db, database, sessionID, selection, assistant, ownership }
  })
  const crashedHandoff = Effect.gen(function* () {
    const { db, database, sessionID, selection, assistant, ownership } = yield* handoffHistory
    const permit = yield* ownership.begin(sessionID)
    if (!permit?.process) return yield* Effect.die("Missing owner")
    const proc = Bun.spawn(["/bin/cat"], { stdin: "pipe" })
    const proof = JSON.parse(permit.process)
    yield* Effect.gen(function* () {
      const stat = yield* Effect.promise(() => Bun.file(`/proc/${proc.pid}/stat`).text())
      proof.identity.pid = proc.pid
      proof.identity.start = stat.split(" ")[21]
      yield* db.update(SessionExecutionTable).set({ process: JSON.stringify(proof) })
      const view = yield* SessionHandoff.inspect(sessionID)
      if (!view.candidate) return yield* Effect.die("Missing candidate")
      yield* SessionHandoff.enroll(sessionID, { ...view.candidate, requestID: "original" })
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          proc.stdin.end()
          await proc.exited
        }),
      ),
    )
    return { db, database, sessionID, selection, assistant, ownership, permit, process: JSON.stringify(proof) }
  })
  for (const action of ["resume", "stop before ACK", "stop during finalizers", "stop after ACK"] as const)
    it.live(`cooperative pause: ${action}`, () =>
      Effect.gen(function* () {
        const { sessionID, database, assistant, ownership } = yield* handoffHistory
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const finalizing = yield* Deferred.make<void>()
        const finish = yield* Deferred.make<void>()
        const fences: number[] = []
        const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ execution }) =>
          Effect.gen(function* () {
            const permit = execution?.managed
            if (!permit) return yield* Effect.die("Missing permit")
            fences.push(permit.fence)
            if (fences.length > 1) return
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            const ack = yield* SessionHandoff.acknowledgePause(sessionID, permit, assistant).pipe(
              Effect.provideService(Database.Service, database),
            )
            if (!ack) return yield* Effect.die("Pause was not acknowledged")
            yield* Deferred.succeed(finalizing, undefined)
            yield* Deferred.await(finish)
            return SessionRunner.DrainResult.Complete({ type: "paused" })
          }),
        )
        const execution = Context.get(context, SessionExecution.Service)
        yield* execution.wake(sessionID, true)
        yield* Deferred.await(started)
        const { candidate } = yield* SessionHandoff.inspect(sessionID)
        if (!candidate) return yield* Effect.die("Missing candidate")
        const { identity: expected } = yield* SessionHandoff.enroll(sessionID, { ...candidate, requestID: "original" })
        const { recoveryRevision } = yield* SessionHandoff.inspect(sessionID)
        if (!recoveryRevision) return yield* Effect.die("Missing revision")
        const input = {
          requestID: "pause",
          expectedDirectory: "/project",
          expected,
          expectedRecoveryRevision: recoveryRevision,
        }
        const accepted = yield* execution.pauseHandoff(sessionID, input)
        expect(accepted.state).toBe("accepted")
        if (action !== "stop before ACK") {
          yield* Deferred.succeed(release, undefined)
          yield* Deferred.await(finalizing)
          expect((yield* execution.pauseHandoff(sessionID, input)).state).toBe("paused")
          expect(Exit.isFailure(yield* execution.resume(sessionID).pipe(Effect.exit))).toBe(true)
        }
        const resume = {
          requestID: "resume",
          expectedDirectory: "/project",
          expected,
          pauseRequestID: "pause",
          expectedPauseRevision: accepted.pauseRevision,
        }
        if (action === "resume") {
          const both = yield* Effect.all(
            [execution.resumeHandoff(sessionID, resume), execution.resumeHandoff(sessionID, resume)],
            { concurrency: "unbounded" },
          ).pipe(Effect.forkScoped)
          yield* Effect.yieldNow
          expect((yield* execution.pauseHandoff(sessionID, input)).state).toBe("paused")
          yield* Deferred.succeed(finish, undefined)
          const [first, retry] = yield* Fiber.join(both)
          expect(first).toMatchObject({ state: "resumed", resumeFence: 1 })
          expect(retry).toEqual(first)
          yield* execution.awaitIdle(sessionID)
          expect(fences).toEqual([1, 1])
          expect(yield* ownership.read(sessionID)).toMatchObject({
            state: "completed",
            fence: 1,
            owner: expected.ownerInstance,
          })
          return
        }
        if (action === "stop after ACK") {
          yield* Deferred.succeed(finish, undefined)
          yield* execution.awaitIdle(sessionID)
        }
        expect(yield* execution.interrupt(sessionID)).toBe(true)
        yield* execution.awaitIdle(sessionID)
        expect(yield* ownership.read(sessionID)).toMatchObject({ state: "cancelled", desired_active: false, fence: 2 })
        expect((yield* execution.pauseHandoff(sessionID, input)).state).toBe(
          action === "stop before ACK" ? "terminal" : "paused",
        )
        expect((yield* execution.resumeHandoff(sessionID, resume)).state).not.toBe("resumed")
        expect(fences).toEqual([1])
      }),
    )

  const transfer = Effect.fnUntraced(function* (sessionID: Session.ID) {
    const view = yield* SessionHandoff.inspect(sessionID)
    if (!view.identity || !view.recoveryRevision || !view.descendantDigest) return yield* Effect.die("Missing proof")
    return {
      requestID: "transfer",
      expected: view.identity,
      recoveryRevision: view.recoveryRevision,
      descendantDigest: view.descendantDigest,
    }
  })
  it.live("guarded handoff runs the transferred generation once and releases later work", () =>
    Effect.gen(function* () {
      const { sessionID, ownership, permit } = yield* crashedHandoff
      const input = yield* transfer(sessionID)
      const started = yield* Deferred.make<void>()
      const runs: boolean[] = []
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ execution }) =>
        Effect.gen(function* () {
          runs.push(execution?.recovery === true)
          yield* Deferred.succeed(started, undefined)
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const receipt = yield* execution.recoverHandoff(sessionID, input)
      expect(receipt.members).toEqual([{ sessionID, executionID: permit.id, fence: 2 }])
      yield* Deferred.await(started)
      yield* execution.awaitIdle(sessionID)
      expect(yield* execution.recoverHandoff(sessionID, input)).toEqual(receipt)
      expect(yield* ownership.read(sessionID)).toMatchObject({ state: "completed", fence: 2 })
      expect(yield* SessionHandoff.held(sessionID)).toBe(false)
      yield* execution.resume(sessionID)
      expect(runs).toEqual([true, false])
    }),
  )

  for (const mode of ["foreground", "missing answer", "terminal background"] as const)
    it.live(`guarded handoff verifies the leaf before its successor: ${mode}`, () =>
      Effect.gen(function* () {
        const { db, database, sessionID, selection, assistant, ownership, permit, process } = yield* crashedHandoff
        const terminal = mode === "terminal background"
        const child = Session.ID.create()
        const prompt = SessionMessage.ID.create()
        const store = yield* SessionStore.Service
        const bus = yield* Bus.Service
        const children = yield* SessionChild.make(db, store, bus)
        yield* seedSessions(database, [child], { parent_id: sessionID })
        yield* db.update(SessionTable).set(selection).where(eq(SessionTable.id, child))
        if (!terminal)
          yield* db.update(SessionPartTable).set({
            data: {
              type: "tool",
              name: "subagent",
              id: "call",
              time: { created: 2, ran: 2 },
              state: { status: "running", input: {}, metadata: {} },
            },
          })
        const link = yield* children.register({
          prompt_id: prompt,
          child_id: child,
          parent_id: sessionID,
          parent_message_id: assistant,
          parent_call_id: "call",
          directory: "/project",
          ...selection,
          description: "test",
          source: "tool",
          input: {},
          mode: terminal ? "background" : "foreground",
        })
        const leaf = yield* ownership.begin(child)
        if (!link || !leaf) return yield* Effect.die("Missing linked child")
        yield* db
          .insert(SessionMessageTable)
          .values({
            session_id: child,
            id: prompt,
            type: "user",
            seq: -2,
            data: { text: "task", selection, time: { created: 1 } },
          })
        yield* db.update(SessionExecutionTable).set({ process }).where(eq(SessionExecutionTable.session_id, child))
        if (terminal) {
          yield* ownership.settle(permit, "completed")
          yield* SessionHandoff.finish(sessionID, permit)
        }
        const input = yield* transfer(sessionID)
        const runs: Session.ID[] = []
        const started = yield* Deferred.make<void>()
        const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID: id, execution }) =>
          Effect.gen(function* () {
            runs.push(id)
            if (!execution?.recovery) return yield* SessionInbox.promote(db, bus, id, "steer").pipe(Effect.asVoid)
            if (id !== child) return
            if (terminal) yield* seedInbox(database, sessionID, ["steer"])
            yield* Deferred.succeed(started, undefined)
            if (mode === "missing answer") return
            yield* db
              .insert(SessionMessageTable)
              .values({
                session_id: child,
                id: SessionMessage.ID.create(),
                type: "assistant",
                seq: 10,
                data: { ...selection, content: [], finish: "stop", time: { created: 3, completed: 4 } },
              })
              .pipe(Effect.orDie)
          }),
        )
        const execution = Context.get(context, SessionExecution.Service)
        expect(yield* SessionHandoff.held(sessionID)).toBe(true)
        const receipt = yield* execution.recoverHandoff(sessionID, input)
        expect(receipt.members.map((m) => m.sessionID)).toEqual(terminal ? [child] : [child, sessionID])
        yield* Deferred.await(started)
        yield* execution.awaitIdle(child)
        yield* Effect.gen(function* () {
          while (runs.length < 2 && (yield* ownership.read(sessionID))?.state !== "recovery_needed")
            yield* Effect.yieldNow
        }).pipe(Effect.timeout("5 seconds"))
        yield* execution.awaitIdle(sessionID)
        expect(yield* execution.recoverHandoff(sessionID, input)).toEqual(receipt)
        expect(runs).toEqual(mode === "missing answer" ? [child] : [child, sessionID])
        expect(yield* SessionHandoff.held(sessionID)).toBe(mode === "missing answer")
        if (terminal) {
          expect((yield* ownership.read(sessionID))?.id).not.toBe(permit.id)
          expect((yield* store.message(link.notification_id))?.message.type).toBe("synthetic")
          expect((yield* children.read(prompt))?.notification_state).toBe("delivered")
          expect(yield* SessionInbox.list(db, sessionID)).toHaveLength(1)
          yield* execution.resume(sessionID)
          expect(yield* SessionInbox.list(db, sessionID)).toEqual([])
          expect(runs).toEqual([child, sessionID, sessionID])
        } else {
          expect(yield* db.select().from(SessionPartTable).get()).toMatchObject({
            data: { state: { status: "error" } },
          })
          expect((yield* ownership.read(sessionID))?.state).toBe(
            mode === "missing answer" ? "recovery_needed" : "completed",
          )
        }
      }),
    )

  it.live("guarded handoff preparation does not delay drain or transfer after shutdown", () =>
    Effect.gen(function* () {
      const { sessionID, ownership } = yield* crashedHandoff
      const input = yield* transfer(sessionID)
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), () => Effect.die("unexpected run"))
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.configureRuntime(false)
      const preparing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const prepare = SessionHandoff.prepareRecovery
      const spy = spyOn(SessionHandoff, "prepareRecovery").mockImplementationOnce((id, request) =>
        prepare(id, request).pipe(
          Effect.tap(() => Deferred.succeed(preparing, undefined)),
          Effect.tap(() => Deferred.await(release)),
        ),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
      const recovery = yield* execution.recoverHandoff(sessionID, input).pipe(Effect.flip, Effect.forkScoped)
      yield* Deferred.await(preparing).pipe(Effect.timeout("2 seconds"))
      const shutdown = yield* execution.requestRuntime("shutdown").pipe(Effect.forkScoped)
      yield* Fiber.join(shutdown).pipe(Effect.timeout("2 seconds"), Effect.ensuring(Deferred.succeed(release, undefined)))
      expect(yield* Fiber.join(recovery)).toMatchObject({ code: "runtime_draining" })
      expect(yield* ownership.read(sessionID)).toMatchObject({ fence: 1 })
    }),
  )

  it.effect("guarded handoff refuses runtime drain before claiming an enrolled execution", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.create()
      yield* seedSessions(database, [sessionID], { time_suspended: 1 })
      yield* seedHandoff(database, sessionID)
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), () => Effect.die("unexpected run"))
      const execution = Context.get(context, SessionExecution.Service)
      const action = yield* database.db.select().from(HandoffAction).get()
      if (!action) return yield* Effect.die("Missing enrollment")
      yield* execution.configureRuntime(false)
      yield* execution.requestRuntime("shutdown")
      const denied = yield* execution
        .recoverHandoff(sessionID, {
          requestID: "draining",
          expected: action.identity,
          recoveryRevision: "revision",
          descendantDigest: "digest",
        })
        .pipe(Effect.flip)
      expect(denied).toMatchObject({ code: "runtime_draining" })
      expect(yield* SessionHandoff.held(sessionID)).toBe(true)
      expect(yield* database.db.select().from(SessionExecutionTable).get()).toMatchObject({ state: "parked", fence: 1 })
    }),
  )

  it.effect("enrolled handoff blocks ordinary sweep, resume and warned continuation without fencing the owner", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_enrolled")
      const ordinary = Session.ID.make("ses_ordinary")
      yield* seedSessions(database, [sessionID, ordinary], { time_suspended: 1 })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const drained: string[] = []
      const context = yield* buildExecution(scope, ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)))
      const execution = Context.get(context, SessionExecution.Service)
      const placement = { sessionID, directory: AbsolutePath.make("/project"), projectID: Project.ID.global }
      const before = yield* execution.recoveryStatus(placement)
      if (!before.lineage || !before.executionID) return yield* Effect.die("Missing parked execution")
      yield* seedHandoff(database, sessionID)
      expect(yield* execution.prepareRecovery).toEqual([ordinary])
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions
      yield* execution.awaitPrepared(ordinary)
      yield* execution.awaitIdle(ordinary)
      yield* execution.awaitPrepared(sessionID)
      expect(drained).toEqual([ordinary])
      expect(yield* execution.canRepair(sessionID, "shell")).toBe(false)
      expect(Exit.isFailure(yield* execution.resume(sessionID).pipe(Effect.exit))).toBe(true)
      expect(Exit.isFailure(yield* execution.recover(sessionID).pipe(Effect.exit))).toBe(true)
      const denied = yield* execution.continueRecovery({
        scope: placement,
        executionID: before.executionID,
        lineage: before.lineage,
        fence: before.fence,
        state: "parked",
        acknowledgeUncertainEffects: true,
        reason: "Synthetic ordinary continuation",
      }).pipe(Effect.flip)
      expect(denied).toMatchObject({ code: "conflict" })
      expect(yield* execution.recoveryStatus(placement)).toEqual(before)
      expect(yield* claims(database)).toEqual({ [sessionID]: true, [ordinary]: false })
    }),
  )

  it.effect("enrolled handoff ends when its running owner commits terminal settlement", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_enrolled_owner")
      yield* seedSessions(database, [sessionID])
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const running = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(running, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const owner = yield* execution.resume(sessionID).pipe(Effect.forkIn(scope))
      yield* Deferred.await(running)
      yield* seedHandoff(database, sessionID)
      expect(yield* SessionHandoff.held(sessionID)).toBe(true)
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(owner)
      expect(yield* SessionHandoff.held(sessionID)).toBe(false)
      expect(yield* claims(database)).toEqual({ [sessionID]: false })
    }),
  )

  it.effect("a deliberately parked handoff preserves the claim without spending crash budget", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_resume_counted")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now() })

      const draining = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      // The drain never terminalizes (mirrors a process that will die mid-turn).
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions.pipe(Effect.forkIn(scope))
      yield* Deferred.await(draining)

      // The attempt is durable before the drain runs, and the claim is held
      // throughout: a crash anywhere in the resume path leaves both intact.
      expect(yield* attempts(database, sessionID)).toBe(0)
      expect((yield* claims(database))[sessionID]).toBe(true)

      // Teardown (a graceful shutdown's interrupt) preserves both, so the next
      // boot counts attempt 2 against the same turn.
      yield* Scope.close(scope, Exit.void)
      expect((yield* claims(database))[sessionID]).toBe(true)
      expect(yield* attempts(database, sessionID)).toBe(0)
    }),
  )

  it.effect("the sweep leaves Sessions already draining in this process untouched", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const sessionID = Session.ID.make("ses_resume_local_active")
      yield* seedSessions(database, [sessionID])

      const draining = yield* Deferred.make<void>()
      const continued: SessionEvent.Synthetic[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* bus.project(SessionEvent.Synthetic, (event) => Effect.sync(() => void continued.push(event)))

      // A live local turn holds a claim; the sweep must not count, continue, or terminalize it.
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)
      yield* restart.resumeSuspendedSessions

      expect(continued).toEqual([])
      expect(yield* attempts(database, sessionID)).toBe(0)
      expect((yield* claims(database))[sessionID]).toBe(true)
    }),
  )
})

describe("SessionRestart background recovery", () => {
  it.effect("recovers only claims in the dedicated workspace", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const local = Session.ID.make("ses_bound_recovery")
      const foreign = Session.ID.make("ses_foreign_recovery")
      yield* seedSessions(database, [local, foreign], { time_suspended: 1 })
      yield* database.db.update(SessionTable).set({ directory: "/elsewhere" }).where(eq(SessionTable.id, foreign))
      yield* database.db
        .update(SessionExecutionTable)
        .set({ directory: "/elsewhere" })
        .where(eq(SessionExecutionTable.session_id, foreign))
      const entered = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        sessionID === local
          ? Deferred.succeed(entered, undefined).pipe(Effect.asVoid)
          : Effect.die("foreign recovery ran"),
      ).pipe(Effect.provideService(ManagedWorkspace.Policy, { directory: "/project" }))
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(entered)
      yield* execution.awaitIdle(local)
      expect((yield* claims(database))[foreign]).toBe(true)
      expect(yield* execution.isActive(foreign)).toBe(false)
    }),
  )
  it.effect("retains retired notifications while recovering other roots", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const retired = Session.ID.make("ses_recovery_retired_notification")
      const open = Session.ID.make("ses_recovery_open_notification")
      yield* seedSessions(database, [retired, open])
      yield* seedBackground(jobs, retired, [{ id: "retired-shell", shellID: "retired-shell", command: "retired" }])
      yield* seedBackground(jobs, open, [{ id: "open-shell", shellID: "open-shell", command: "open" }])
      yield* SessionRetirement.make(database.db).retire(retired)
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* SessionInbox.list(database.db, retired)).toEqual([])
      expect(yield* SessionInbox.list(database.db, open)).toHaveLength(1)
      expect((yield* restarted.pendingBackground).map((job) => job.id)).toEqual(["retired-shell"])
    }),
  )
  it.effect("keeps shell owners idle until a user prompt delivers recovered notices exactly once", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_background_recovery_parent")
      const child = Session.ID.make("ses_background_recovery_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedBackground(jobs, parent, [
        { id: "sh_background_orphan", shellID: "sh_background_orphan", command: "sleep 60" },
      ])
      yield* seedBackground(jobs, child, [{ id: "call-child-shell", shellID: "sh_child_orphan", command: "sleep 30" }])

      expect(yield* store.listSuspended()).toEqual([])
      expect(yield* jobs.pendingBackground).toHaveLength(2)

      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(SessionInbox.promote(database.db, bus, sessionID, "steer")),
            Effect.asVoid,
          ),
        undefined,
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      const execution = Context.get(context, SessionExecution.Service)
      yield* restart.resumeSuspendedSessions
      yield* Effect.forEach([parent, child], execution.awaitIdle, { discard: true })

      expect(drained).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)
      expect(yield* SessionInbox.list(database.db, child)).toHaveLength(1)
      expect(yield* restarted.pendingBackground).toEqual([])
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)
      expect(yield* SessionInbox.list(database.db, child)).toHaveLength(1)

      yield* seedInbox(database, parent, ["steer"])
      yield* seedInbox(database, child, ["steer"])
      yield* execution.wake(parent, true)
      yield* execution.wake(child, true)
      yield* Effect.forEach([parent, child], execution.awaitIdle, { discard: true })
      expect(drained.toSorted()).toEqual([parent, child].toSorted())
      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toMatchObject([
        {
          type: "synthetic",
          description: "sleep 60",
          text: expect.stringContaining("server restarted"),
          metadata: {
            source: "shell",
            jobID: "sh_background_orphan",
            shellID: "sh_background_orphan",
            state: "cancelled",
          },
        },
      ])
      expect((yield* store.context(child)).filter((message) => message.type === "synthetic")).toMatchObject([
        {
          type: "synthetic",
          metadata: {
            source: "shell",
            jobID: "call-child-shell",
            shellID: "sh_child_orphan",
            state: "cancelled",
          },
        },
      ])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* SessionInbox.list(database.db, child)).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      expect(yield* restarted.pendingBackground).toEqual([])

      yield* restart.resumeSuspendedSessions
      expect(drained).toHaveLength(2)
      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toHaveLength(1)
      expect((yield* store.context(child)).filter((message) => message.type === "synthetic")).toHaveLength(1)
    }),
  )

  it.live("a shell-woken child does not spend the parked parent's crash budget", () =>
    Effect.gen(function* () {
      const db = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_shell_wake_budget_parent")
      const child = Session.ID.make("ses_shell_wake_budget_child")
      yield* seedSessions(db, [parent], { time_suspended: Date.now(), resume_attempts: 1 })
      yield* seedSessions(db, [child], { parent_id: parent })
      const daemon = yield* daemonShells()
      const [finished, other] = yield* daemon.withShell("/project", (shell) =>
        Effect.all([
          shell.create({ shell: "/bin/sh", command: "finished", cwd: "/tmp" }),
          shell.create({ shell: "/bin/sh", command: "still running", cwd: "/tmp" }),
        ]),
      )
      yield* seedBackground(jobs, child, [{ id: finished.id, shellID: finished.id, command: "finished" }])
      yield* seedBackground(jobs, parent, [{ id: other.id, shellID: other.id, command: "still running" }])
      daemon.daemon.exit(1, 0)
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const shell = yield* daemon.openShell("/project").pipe(Scope.provide(scope))
      const store = yield* SessionStore.Service
      const firstRootDrain = yield* Deferred.make<number | undefined>()
      const bus = yield* Bus.Service
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.gen(function* () {
            yield* SessionInbox.promote(db.db, bus, sessionID, "steer")
            if (sessionID === parent) {
              yield* Deferred.succeed(firstRootDrain, yield* attempts(db, parent))
              return
            }
            const assistantMessageID = SessionMessage.ID.create()
            yield* bus.publish(SessionEvent.Step.Started, {
              sessionID,
              assistantMessageID,
              agent: Agent.ID.make("build"),
              model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
              started: 0,
            })
            yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID, ordinal: 1 })
            yield* bus.publish(SessionEvent.Text.Ended, {
              sessionID,
              assistantMessageID,
              ordinal: 1,
              text: "Shell done",
            })
            yield* bus.publish(SessionEvent.Step.Ended, {
              sessionID,
              assistantMessageID,
              finish: "stop",
              cost: Money.USD.make(0),
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            })
          }),
        { maxAttempts: 2 },
        restarted,
        {
          ...shell,
          // If the finished shell already woke its child, let that drain settle mid-sweep.
          get: (id) =>
            id === other.id ? execution.awaitIdle(child).pipe(Effect.andThen(shell.get(id))) : shell.get(id),
        },
      )
      const execution: SessionExecution.Interface = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* Deferred.await(firstRootDrain)).toBe(1)
      yield* execution.awaitIdle(child)
      yield* execution.awaitIdle(parent)
      expect(
        (yield* store.context(parent))
          .filter((message) => message.type === "synthetic")
          .some((message) => message.metadata?.notice === "restart"),
      ).toBe(false)
    }),
  )

  it.live("watches shell jobs whose commands survived the restart", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_background_shell_survived")
      yield* seedSessions(database, [parent])
      const daemon = yield* daemonShells()
      const before = yield* daemon.withShell("/project", (shell) =>
        Effect.gen(function* () {
          const running = yield* shell.create({ shell: "/bin/sh", command: "running", cwd: "/tmp" })
          const finished = yield* shell.create({ shell: "/bin/sh", command: "finished", cwd: "/tmp" })
          return { running, finished }
        }),
      )
      yield* seedBackground(jobs, parent, [
        { id: before.running.id, shellID: before.running.id, command: "running" },
        { id: before.finished.id, shellID: before.finished.id, command: "finished" },
      ])
      // The finished command ended while no server watched it.
      daemon.daemon.output(2, "done\n")
      daemon.daemon.exit(2, 0)

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        restarted,
        shell,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const notices = Effect.gen(function* () {
        return (yield* store.context(parent)).filter(
          (message) => message.type === "synthetic" && message.metadata?.source === "shell",
        )
      })
      while ((yield* notices).length < 1) yield* Effect.sleep(5)
      expect(yield* notices).toMatchObject([
        {
          text: expect.stringContaining("done"),
          metadata: { source: "shell", shellID: before.finished.id, state: "completed", exit: 0 },
        },
      ])
      expect((yield* restarted.get(before.running.id))?.status).toBe("running")
      expect((yield* restarted.pendingBackground).map((item) => item.id)).toEqual([before.running.id])

      daemon.daemon.exit(1, 2)
      while ((yield* notices).length < 2) yield* Effect.sleep(5)
      expect((yield* notices)[1]).toMatchObject({
        text: expect.stringContaining("Exit code: 2"),
        metadata: { source: "shell", shellID: before.running.id, state: "completed", exit: 2 },
      })
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.live("settles a shell call a killed server left running as moved to the background", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const parent = Session.ID.make("ses_background_shell_killed")
      yield* seedSessions(database, [parent], { time_suspended: Date.now() })
      const assistantMessageID = SessionMessage.ID.create()
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID: parent,
        assistantMessageID,
        agent: Agent.ID.make("build"),
        model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
        started: 0,
      })
      yield* bus.publish(SessionEvent.Tool.Input.Started, {
        sessionID: parent,
        assistantMessageID,
        id: "call-shell",
        name: "shell",
      })
      yield* bus.publish(SessionEvent.Tool.Called, {
        sessionID: parent,
        assistantMessageID,
        id: "call-shell",
        input: { command: "sleep 60" },
        executed: false,
      })
      const daemon = yield* daemonShells()
      const info = yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "sleep 60",
          cwd: "/tmp",
          timeout: 120_000,
          waited: true,
          toolCall: { sessionID: parent, assistantMessageID, callID: "call-shell" },
        }),
      )
      // A call waits on it, so its deadline is not kept: taking it over never times it out.
      expect(daemon.daemon.processes[0]?.pipe?.metadata).not.toHaveProperty("timeoutDeadline")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        restarted,
        shell,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Context.get(context, SessionExecution.Service).awaitPrepared(parent)

      const [assistant] = (yield* store.context(parent)).filter((message) => message.type === "assistant")
      expect(assistant?.type === "assistant" ? assistant.content : []).toMatchObject([
        {
          type: "tool",
          id: "call-shell",
          state: {
            status: "completed",
            content: [
              {
                type: "text",
                text: `Command moved to the background (shell ID: ${info.id}).\nPID: ${info.pid}\nOutput is streaming to: ${info.file}`,
              },
              { type: "text", text: expect.stringContaining("You will be notified automatically") },
            ],
          },
        },
      ])
      expect((yield* restarted.get(info.id))?.status).toBe("running")
      expect(daemon.signals(1)).toEqual([])

      daemon.daemon.exit(1, 0)
      const notices = Effect.gen(function* () {
        return (yield* store.context(parent)).filter(
          (message) => message.type === "synthetic" && message.metadata?.source === "shell",
        )
      })
      while ((yield* notices).length < 1) yield* Effect.sleep(5)
      expect((yield* notices)[0]).toMatchObject({ metadata: { source: "shell", shellID: info.id, state: "completed" } })
    }),
  )

  for (const exited of [false, true])
    it.live(
      `reattaches once a ${exited ? "finished" : "running"} shell a killed server backgrounded without settling its call`,
      () =>
        Effect.gen(function* () {
          const database = yield* Database.Service
          const store = yield* SessionStore.Service
          const bus = yield* Bus.Service
          const jobs = yield* Job.Service
          const parent = Session.ID.make(`ses_background_shell_unsettled_${exited}`)
          yield* seedSessions(database, [parent], { time_suspended: Date.now() })
          const assistantMessageID = yield* seedShellCall(bus, parent, "call-shell")
          const daemon = yield* daemonShells()
          const info = yield* daemon.withShell("/project", (shell) =>
            shell.create({
              shell: "/bin/sh",
              command: "work",
              cwd: "/tmp",
              waited: true,
              toolCall: { sessionID: parent, assistantMessageID, callID: "call-shell" },
            }),
          )
          // The old server persisted the background job, then died before the step recorded the call's result.
          yield* seedBackground(jobs, parent, [{ id: info.id, shellID: info.id, command: "work" }])
          const [row] = yield* jobs.pendingBackground
          if (exited) {
            daemon.daemon.output(1, "finished output\n")
            daemon.daemon.exit(1, 0)
          }

          const scope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
          const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
          const context = yield* buildExecution(
            scope,
            ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
            undefined,
            restarted,
            shell,
          )
          yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
          yield* Context.get(context, SessionExecution.Service).awaitPrepared(parent)

          expect(yield* shellCallState(store, parent)).toMatchObject({ status: "completed" })
          const notices = shellNotices(store, parent)
          // A finished command's result is admitted during recovery, before any session resumes.
          if (exited)
            expect((yield* SessionInbox.list(database.db, parent)).length + (yield* notices).length).toBeGreaterThan(0)
          if (!exited) {
            expect((yield* restarted.pendingBackground).map((item) => item.notificationID)).toEqual([
              row?.notificationID,
            ])
            daemon.daemon.exit(1, 0)
          }
          while ((yield* notices).length < 1) yield* Effect.sleep(5)
          yield* Effect.sleep(50)
          expect(yield* notices).toMatchObject([{ id: row?.notificationID, metadata: { shellID: info.id } }])
          if (exited) expect(yield* notices).toMatchObject([{ text: expect.stringContaining("finished output") }])
          expect(yield* restarted.pendingBackground).toEqual([])
        }),
    )

  it.live("leaves a daemon-backed tool call untouched when the child has no verified prompt", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_background_shell_child_parent")
      const child = Session.ID.make("ses_background_shell_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Inspect recovery",
        },
        run: Effect.never,
      })
      yield* jobs.background(child)
      const assistantMessageID = yield* seedShellCall(bus, child, "call-child-shell")
      const daemon = yield* daemonShells()
      const info = yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "child work",
          cwd: "/tmp",
          waited: true,
          toolCall: { sessionID: child, assistantMessageID, callID: "call-child-shell" },
        }),
      )

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const shell = yield* daemon.openShell("/project").pipe(Effect.provideService(Scope.Scope, scope))
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
        shell,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(drained).toEqual([])
      expect(yield* shellCallState(store, child)).toMatchObject({ status: "running" })
      expect(yield* restarted.get(info.id)).toBeUndefined()
      expect(daemon.signals(1)).toEqual([])
    }),
  )

  it.live("stops and releases a dead worker's Code Mode shells", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const worker = Session.ID.make("ses_dead_worker_shells")
      yield* seedSessions(database, [worker], {
        time_suspended: Date.now(),
        metadata: { [CodeModeAgents.METADATA_KEY]: { childID: worker, structured: false, closed: true } },
      })
      const execute = yield* seedToolCall(bus, worker, "call-execute", "execute")

      const daemon = yield* daemonShells()
      const [command, backgrounded] = yield* daemon.withShell("/project", (shell) =>
        Effect.all([
          shell.create({
            shell: "/bin/sh",
            command: "sleep 60",
            cwd: "/tmp",
            retain: true,
            metadata: { sessionID: worker, callID: execute.callID },
            toolCall: { sessionID: worker, assistantMessageID: execute.assistantMessageID, callID: "call-inner" },
          }),
          shell.create({
            shell: "/bin/sh",
            command: "sleep 60",
            cwd: "/tmp",
            retain: true,
            metadata: { sessionID: worker },
          }),
        ]),
      )
      // Only the background job knows this command: the shell job sweep alone must stop and release it.
      yield* seedBackground(jobs, worker, [{ id: "call-background", shellID: backgrounded.id, command: "sleep 60" }])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const shell = yield* daemon.openShell("/project")
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        undefined,
        shell,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const processOf = (id: string) => daemon.daemon.processes.find((item) => item.pipe?.metadata.id === id)
      for (const shell of [command, backgrounded]) {
        const process = processOf(shell.id)
        expect(process && daemon.signals(process.id)).toContain("SIGTERM")
        expect(process?.pipe?.metadata).not.toHaveProperty("retain")
      }
      expect(yield* store.listSuspended()).toEqual([])
      expect((yield* jobs.pendingBackground).map((item) => item.id)).toEqual([])
    }),
  )

  // A dead worker's script is discarded and its running part failed, but no notice is admitted: one would wake the
  // worker for a turn nobody waits on.
  it.live("does not wake a dead worker for its interrupted Code Mode call", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const bus = yield* Bus.Service
      const snapshots = yield* CodeModeSnapshots.Service
      const worker = Session.ID.make("ses_dead_worker_silent")
      yield* seedSessions(database, [worker], {
        time_suspended: Date.now(),
        metadata: { [CodeModeAgents.METADATA_KEY]: { childID: worker, structured: false, closed: true } },
      })
      const runID = "cm_dead_worker_silent"
      yield* seedToolCall(bus, worker, "call-execute", "execute", { runID })
      yield* jobs.start({
        id: runID,
        type: "codemode",
        recovery: { kind: "codemode", sessionID: worker, jobID: runID },
        run: Effect.never,
      })
      yield* jobs.background(runID)
      yield* snapshots.write(runID, { fingerprint: "test", runID, sessionID: worker, state: {} }, new Uint8Array())

      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)))
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      // The worker stays asleep even though its script was interrupted: no notice sits in its inbox to wake it.
      expect(yield* SessionInbox.list(database.db, worker)).toEqual([])
      yield* Effect.sleep(50)
      expect(drained).toEqual([])
      expect(yield* shellCallState(store, worker)).toMatchObject({
        status: "error",
        error: { type: "aborted", message: "Interrupted by server restart." },
      })
      expect(Option.isNone(yield* snapshots.read(runID))).toBe(true)
      expect(yield* store.listSuspended()).toEqual([])
      expect((yield* jobs.pendingBackground).map((item) => item.id)).toEqual([])
    }),
  )

  it.live("keeps Code Mode shells with full_codemode off", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const bus = yield* Bus.Service
      const worker = Session.ID.make("ses_codemode_flag_off")
      yield* seedSessions(database, [worker], {
        time_suspended: Date.now(),
        metadata: { [CodeModeAgents.METADATA_KEY]: { childID: worker, structured: false, closed: true } },
      })
      const execute = yield* seedToolCall(bus, worker, "call-execute", "execute")
      yield* bus.publish(SessionEvent.Tool.Success, {
        sessionID: worker,
        assistantMessageID: execute.assistantMessageID,
        id: execute.callID,
        content: [{ type: "text", text: "done" }],
        executed: false,
      })

      const daemon = yield* daemonShells()
      const command = yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "sleep 60",
          cwd: "/tmp",
          retain: true,
          metadata: { sessionID: worker, callID: execute.callID },
        }),
      )

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const shell = yield* daemon.openShell("/project")
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        undefined,
        shell,
        undefined,
        undefined,
        { flagOverrides: "-full_codemode" },
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const process = daemon.daemon.processes.find((item) => item.pipe?.metadata.id === command.id)
      expect(process?.lifecycle.status).toBe("running")
      expect(process && daemon.signals(process.id)).toEqual([])
      expect(process?.pipe?.metadata).toHaveProperty("retain", true)
      expect(yield* store.listSuspended()).toEqual([])
    }),
  )

  it.live("settles a Code Mode shell for a finished script job in a session that is not suspended", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_codemode_finished_job")
      yield* seedSessions(database, [sessionID])
      const execute = yield* seedToolCall(bus, sessionID, "call-execute", "execute")
      yield* bus.publish(SessionEvent.Tool.Success, {
        sessionID,
        assistantMessageID: execute.assistantMessageID,
        id: execute.callID,
        content: [{ type: "text", text: "done" }],
        executed: false,
      })
      yield* jobs.start({
        id: "cm_finished",
        type: "codemode",
        recovery: { kind: "codemode", sessionID, jobID: "cm_finished" },
        run: Effect.succeed("done"),
      })
      yield* jobs.background("cm_finished")
      yield* jobs.wait({ id: "cm_finished" })

      const daemon = yield* daemonShells()
      const command = yield* daemon.withShell("/project", (shell) =>
        shell.create({
          shell: "/bin/sh",
          command: "sleep 60",
          cwd: "/tmp",
          retain: true,
          metadata: { sessionID, callID: execute.callID },
        }),
      )
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const shell = yield* daemon.openShell("/project")
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(Effect.asVoid),
        undefined,
        undefined,
        shell,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const process = daemon.daemon.processes.find((item) => item.pipe?.metadata.id === command.id)
      expect(process && daemon.signals(process.id)).toContain("SIGTERM")
      expect(process?.pipe?.metadata).not.toHaveProperty("retain")
    }),
  )

  it.effect("preserves locally running background work", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_background_existing_parent")
      yield* seedSessions(database, [parent])
      yield* seedBackground(jobs, parent, [{ id: "call-running-shell", shellID: "sh_running", command: "sleep 60" }])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const restart = Context.get(context, SessionRestart.Service)
      yield* restart.resumeSuspendedSessions

      expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toEqual([])
      expect(yield* jobs.get("call-running-shell")).toMatchObject({ status: "running" })
      expect(yield* jobs.pendingBackground).toHaveLength(1)
    }),
  )

  it.effect("admits a persisted shell outcome without waking its idle owner", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_completed_shell")
      yield* seedSessions(database, [sessionID])
      const complete = yield* Deferred.make<string>()
      yield* jobs.start({
        id: "call-completed-shell",
        type: "shell",
        recovery: {
          kind: "shell",
          sessionID,
          shellID: "sh_completed",
          command: "exit 7",
        },
        run: Deferred.await(complete),
      })
      yield* jobs.background("call-completed-shell")
      yield* Deferred.succeed(complete, "Exited with code 7")
      yield* jobs.wait({ id: "call-completed-shell" })

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Context.get(context, SessionExecution.Service).awaitIdle(sessionID)

      expect(drained).toEqual([])
      const inbox = yield* SessionInbox.list(database.db, sessionID)
      expect(inbox).toMatchObject([
        {
          type: "synthetic",
          payload: {
            text: '<background-result kind="shell" id="call-completed-shell" state="completed" command="exit 7">\nExited with code 7\n</background-result>',
          },
        },
      ])
      expect(inbox[0]).toHaveProperty("payload.metadata", {
        source: "shell",
        jobID: "call-completed-shell",
        shellID: "sh_completed",
        state: "completed",
      })
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("delivers an image outcome persisted before its notification, and cancels one still running", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_image")
      yield* seedSessions(database, [sessionID])
      const recovery = (path: string) => ({ kind: "image" as const, sessionID, path, model: "test/painter" })
      yield* jobs.start({
        id: "image_done",
        type: "generate_image",
        recovery: recovery("/tmp/done.png"),
        run: Effect.succeed("Image request finished. Saved image: /tmp/done.png (test/painter)."),
      })
      yield* jobs.background("image_done")
      yield* jobs.wait({ id: "image_done" })
      yield* jobs.start({
        id: "image_running",
        type: "generate_image",
        recovery: recovery("/tmp/running.png"),
        run: Effect.never,
      })
      yield* jobs.background("image_running")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      const inbox = yield* SessionInbox.list(database.db, sessionID)
      expect(inbox.map((item) => (item.type === "synthetic" ? item.payload.text : undefined)).toSorted()).toEqual([
        '<background-result kind="image" id="image_done" state="completed">\nImage request finished. Saved image: /tmp/done.png (test/painter).\n</background-result>',
        '<background-result kind="image" id="image_running" state="cancelled">\nImage request for /tmp/running.png was cancelled because the server restarted.\n</background-result>',
      ])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.live("waits again for a running video after a restart, then saves it and delivers the notice", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_video")
      yield* seedSessions(database, [sessionID])
      const videoID = VideoID.create()
      yield* jobs.start({
        id: videoID,
        type: "generate_video",
        recovery: { kind: "video", sessionID, path: "/tmp/running.mp4", videoID },
        run: Effect.never,
      })
      yield* jobs.background(videoID)

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const directory = (yield* tmpdirScoped("opencode-video-restart-")).path
      const storage = yield* Layer.buildWithScope(
        AppNodeBuilder.build(LayerNode.group([BlobStore.node, FSUtil.node]), [
          Global.node.replace(Global.layerWith({ data: directory, config: directory })),
        ]),
        scope,
      )
      const blob = yield* Context.get(storage, BlobStore.Service).write(Stream.make(Uint8Array.of(1, 2, 3)))
      // The video service resumed polling on its own; the tool's recovery only waits on the video ID.
      const waited: VideoID[] = []
      const videos = VideoGeneration.Service.of({
        start: () => Effect.die("a recovered video must not be submitted again"),
        get: () => Effect.die("unused"),
        wait: (id) => Effect.sync(() => waited.push(id)).pipe(Effect.as({ id, status: "completed", blobs: [blob] })),
        cancel: () => Effect.die("unused"),
      })
      const driver = Environment.makeMemoryDriver()
      const files = Environment.makeFiles(driver)
      const location = Layer.mergeAll(
        Layer.succeed(Environment.Service, Environment.make(Environment.localID, driver)),
        Layer.succeed(VideoGeneration.Service, videos),
        Layer.succeedContext(storage),
      )
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted, undefined, location)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      yield* restarted.wait({ id: videoID })
      const texts = yield* SessionInbox.list(database.db, sessionID).pipe(
        Effect.map((inbox) => inbox.map((item) => (item.type === "synthetic" ? item.payload.text : ""))),
        Effect.repeat({ until: (texts) => texts.length === 1, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("10 seconds"),
      )
      expect(texts).toEqual([
        `<background-result kind="video" id="${videoID}" state="completed">\nVideo request finished. Saved video: /tmp/running.mp4.\n</background-result>`,
      ])
      expect(waited).toEqual([videoID])
      expect((yield* files.read("/tmp/running.mp4")).bytes).toEqual(Uint8Array.of(1, 2, 3))
    }),
  )

  it.live("recovers remote video jobs onto their recorded target environment with restored cwd and permissions", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const directory = (yield* tmpdirScoped("opencode-video-remote-restart-")).path
      const hostEnvironment = Environment.make(Environment.localID, Environment.makeMemoryDriver(), { local: true })
      const remoteID = Environment.ID.make("gpu")
      const remoteEnvironment = Environment.make(remoteID, Environment.makeMemoryDriver(), { path: path.posix })
      const environments = Environments.Service.of({
        get: (id) => Effect.succeed(id === remoteID ? remoteEnvironment : hostEnvironment),
        lookup: (id) =>
          id === remoteID ? Effect.succeed(remoteEnvironment) : Effect.fail(new Machines.NotFound({ machine: id })),
        has: (id) => Effect.succeed(id === Environment.localID || id === remoteID),
        availability: () => Effect.succeed({ _tag: "Ready" }),
      })

      // Deny external_directory so /work/out.mp4 and /work/out-1.mp4 only pass when restored cwd (/work on gpu) is provided.
      const sessionID = Session.ID.make("ses_video_remote_ok")
      yield* seedSessions(database, [sessionID], {
        permission: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "external_directory", resource: "*", effect: "deny" },
        ],
      })
      const videoID = VideoID.create()
      const remoteWork = { absolute: AbsolutePath.make("/work"), environment: { id: remoteID } }
      yield* jobs.start({
        id: videoID,
        type: "generate_video",
        recovery: {
          kind: "video",
          sessionID,
          path: "/work/out.mp4",
          videoID,
          target: {
            base: remoteWork,
            cwd: remoteWork,
            agent: Agent.defaultID,
            messageID: SessionMessage.ID.create(),
            callID: Tool.CallID.make(`call_${videoID}`),
            authorizedExternal: [],
          },
        },
        run: Effect.never,
      })
      yield* jobs.background(videoID)

      const scope = yield* Scope.fork(yield* Effect.scope)
      const services = yield* Layer.buildWithScope(
        AppNodeBuilder.build(
          LayerNode.group([BlobStore.node, Environment.node, Environments.node, FileAccess.node, Permission.node]),
          [
            Global.node.replace(Global.layerWith({ data: directory, config: directory })),
            Database.node.replace(Layer.succeed(Database.Service, database)),
            Bus.node.replace(Layer.succeed(Bus.Service, bus)),
            SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
            Environment.node.replace(Layer.succeed(Environment.Service, hostEnvironment)),
            Environments.node.replace(Layer.succeed(Environments.Service, environments)),
            Location.node.replace(
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make("/project") })),
              ),
            ),
            Flag.node.replace(Flag.testLayer([], { overrides: "machines" })),
          ],
        ),
        scope,
      )
      const blobs = Context.get(services, BlobStore.Service)
      const [b0, b1] = yield* Effect.all([0, 1].map((n) => blobs.write(Stream.make(Uint8Array.of(1, n)))))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const videos = VideoGeneration.Service.of({
        start: () => Effect.die("a recovered video must not be submitted again"),
        get: () => Effect.die("unused"),
        wait: (id) => Effect.succeed({ id, status: "completed" as const, blobs: [b0, b1] }),
        cancel: () => Effect.die("unused"),
      })
      const context = yield* buildExecution(
        scope,
        () => Effect.void,
        undefined,
        restarted,
        undefined,
        Layer.mergeAll(Layer.succeedContext(services), Layer.succeed(VideoGeneration.Service, videos)),
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* restarted.wait({ id: videoID })

      const texts = yield* SessionInbox.list(database.db, sessionID).pipe(
        Effect.map((inbox) => inbox.flatMap((item) => (item.type === "synthetic" ? [item.payload.text] : []))),
        Effect.repeat({ until: (texts) => texts.length === 1, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("10 seconds"),
      )
      expect(texts).toEqual([
        `<background-result kind="video" id="${videoID}" state="completed">\nVideo request finished. Saved 2 videos: /work/out.mp4, /work/out-1.mp4.\n</background-result>`,
      ])
      expect((yield* remoteEnvironment.files.read("/work/out.mp4")).bytes).toEqual(Uint8Array.of(1, 0))
      expect((yield* remoteEnvironment.files.read("/work/out-1.mp4")).bytes).toEqual(Uint8Array.of(1, 1))
      expect(yield* Environment.exists(hostEnvironment.files, "/work/out.mp4")).toBe(false)
    }),
  )

  for (const delivered of [false, true]) {
    it.effect(`does not duplicate a shell notification already ${delivered ? "delivered" : "admitted"}`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const sessions = yield* Session.Service
        const sessionID = Session.ID.make("ses_shell_notification_retry")
        yield* seedSessions(database, [sessionID])
        yield* seedBackground(jobs, sessionID, [
          { id: "call-shell-notified", shellID: "sh_notified", command: "echo done" },
        ])
        const background = (yield* jobs.pendingBackground)[0]
        if (!background) return yield* Effect.die("background record missing")
        yield* sessions.synthetic({
          id: background.notificationID,
          sessionID,
          text: "Command already completed",
          metadata: { source: "shell", shellID: "sh_notified", state: "completed" },
          resume: false,
        })
        if (delivered) yield* SessionInbox.promote(database.db, bus, sessionID, "steer")

        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
        const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
        yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

        expect(yield* restarted.pendingBackground).toEqual([])
        expect(yield* SessionInbox.list(database.db, sessionID)).toHaveLength(delivered ? 0 : 1)
        yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
        const messages = (yield* sessions.messages({ sessionID })).filter((message) => message.type !== "idle")
        expect(messages).toMatchObject([
          {
            id: background.notificationID,
            type: "synthetic",
            text: "Command already completed",
            metadata: { state: "completed" },
          },
        ])
      }),
    )
  }

  it.effect("acknowledges recovery markers when their owning session is deleted", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_background_deleted")
      yield* seedSessions(database, [sessionID])
      yield* seedBackground(jobs, sessionID, [{ id: "call-deleted-shell", shellID: "sh_deleted", command: "sleep 60" }])
      yield* database.db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("delivers cancellation at the resumed parent's next step", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const store = yield* SessionStore.Service
      const parent = Session.ID.make("ses_background_claimed_parent")
      yield* seedSessions(database, [parent], { time_suspended: Date.now() })
      yield* seedBackground(jobs, parent, [{ id: "call-claimed-shell", shellID: "sh_claimed", command: "sleep 60" }])
      yield* seedInbox(database, parent, ["steer"])

      const observed = yield* Deferred.make<string[]>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          store.context(sessionID).pipe(
            Effect.orDie,
            Effect.flatMap((messages) =>
              Deferred.succeed(
                observed,
                messages.filter((message) => message.type === "synthetic").map((message) => message.text),
              ),
            ),
            Effect.asVoid,
          ),
        undefined,
        restarted,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* Deferred.await(observed)).toEqual([
        expect.stringContaining("Command cancelled because the server restarted"),
      ])
      yield* execution.awaitIdle(parent)
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([{ type: "user" }])
      expect((yield* claims(database))[parent]).toBe(false)
    }),
  )

  it.effect("does not bypass a claimed owner's restart budget for a shell notice", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const sessionID = Session.ID.make("ses_shell_recovery_exhausted")
      yield* seedSessions(database, [sessionID], { time_suspended: Date.now(), resume_attempts: 2 })
      yield* seedBackground(jobs, sessionID, [
        { id: "call-exhausted-shell", shellID: "sh_exhausted", command: "sleep 60" },
      ])

      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        { maxAttempts: 2 },
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      const execution = Context.get(context, SessionExecution.Service)
      yield* restart.resumeSuspendedSessions
      yield* execution.awaitIdle(sessionID)

      expect(drained).toEqual([])
      expect(yield* claims(database)).toEqual({ [sessionID]: true })
      expect(yield* attempts(database, sessionID)).toBe(3)
      expect(yield* SessionInbox.list(database.db, sessionID)).toMatchObject([
        { payload: { metadata: { source: "shell", state: "cancelled" } } },
      ])
      // Keep the exact Job evidence until a fenced recovery is allowed to deliver its notice.
      expect(yield* restarted.pendingBackground).toMatchObject([{ id: "call-exhausted-shell" }])
      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([])
    }),
  )

  for (const shellFirst of [false, true]) {
    for (const resumeAttempts of [1, 2]) {
      it.effect(`recovers shell evidence but defers an unlinked child (${shellFirst}, ${resumeAttempts})`, () =>
        Effect.gen(function* () {
          const database = yield* Database.Service
          const jobs = yield* Job.Service
          const store = yield* SessionStore.Service
          const parent = Session.ID.make("ses_shell_child_parent")
          const child = Session.ID.make("ses_shell_child")
          yield* seedSessions(database, [parent])
          yield* seedSessions(database, [child], {
            parent_id: parent,
            time_suspended: Date.now(),
            resume_attempts: resumeAttempts,
          })
          const shell = seedBackground(jobs, child, [
            { id: "call-child-shell", shellID: "sh_child", command: "sleep 60" },
          ])
          if (shellFirst) yield* shell
          yield* jobs.start({
            id: child,
            type: "subagent",
            recovery: {
              kind: "subagent",
              parentSessionID: parent,
              childSessionID: child,
              agent: "explore",
              description: "Inspect recovery",
            },
            run: Effect.never,
          })
          yield* jobs.background(child)
          if (!shellFirst) yield* shell
          expect((yield* jobs.pendingBackground).map((job) => job.recovery.kind)).toEqual(
            shellFirst ? ["shell", "subagent"] : ["subagent", "shell"],
          )

          const drained: Session.ID[] = []
          const scope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
          const restarted = yield* Job.make.pipe(Scope.provide(scope))
          const context = yield* buildExecution(
            scope,
            ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
            { maxAttempts: 2 },
            restarted,
          )
          const restart = Context.get(context, SessionRestart.Service)
          const execution = Context.get(context, SessionExecution.Service)
          yield* restart.resumeSuspendedSessions

          yield* Effect.forEach([parent, child], execution.awaitIdle, { discard: true })
          expect(drained).toEqual([])
          expect((yield* store.context(parent)).filter((message) => message.type === "synthetic")).toEqual([])
          expect(yield* SessionInbox.list(database.db, child)).toMatchObject([
            {
              type: "synthetic",
              payload: {
                text: expect.stringContaining("Command cancelled because the server restarted"),
              },
            },
          ])
          expect(yield* claims(database)).toEqual({ [parent]: false, [child]: true })
          expect(yield* attempts(database, child)).toBe(resumeAttempts === 2 ? 3 : 1)
          expect(yield* restarted.pendingBackground).toHaveLength(1)

          yield* restart.resumeSuspendedSessions
          expect(drained).toHaveLength(0)
        }),
      )
    }
  }

  it.effect("recovers the root without guessing an unlinked background child's prompt", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_subagent_recovery_parent")
      const child = Session.ID.make("ses_subagent_recovery_child")
      const unrelated = Session.ID.make("ses_subagent_unrelated_child")
      yield* seedSessions(database, [parent], { time_suspended: Date.now(), resume_attempts: 1 })
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* seedSessions(database, [unrelated], { parent_id: parent })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Inspect recovery",
        },
        run: Effect.never,
      })
      yield* jobs.background(child)

      const parentResumed = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.gen(function* () {
            drained.push(sessionID)
            if (sessionID === parent) yield* Deferred.succeed(parentResumed, undefined)
          }),
        undefined,
        restarted,
      )
      const restart = Context.get(context, SessionRestart.Service)
      const execution = Context.get(context, SessionExecution.Service)
      yield* restart.resumeSuspendedSessions
      yield* Deferred.await(parentResumed)
      yield* execution.awaitIdle(parent)

      yield* restart.resumeSuspendedSessions
      expect(drained).toEqual([parent])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: true, [unrelated]: false })
      expect(yield* attempts(database, child)).toBe(0)
      expect(yield* restarted.get(child)).toBeUndefined()

      expect(drained.filter((id) => id === child)).toHaveLength(0)
      expect(drained.filter((id) => id === parent)).toHaveLength(1)
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* restarted.pendingBackground).toHaveLength(1)
      yield* restart.resumeSuspendedSessions
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(0)
    }),
  )

  it.effect("retains an unlinked persisted result without rerunning the child or notifying a guessed parent", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_subagent_completed_parent")
      const child = Session.ID.make("ses_subagent_completed_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      const complete = yield* Deferred.make<string>()
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Completed inspection",
        },
        run: Deferred.await(complete),
      })
      yield* jobs.background(child)
      const output = "Example from the docs:\n\nBackground work still running:\n- shell (sh_1): bun test"
      yield* Deferred.succeed(complete, output)
      yield* jobs.wait({ id: child })

      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) => Effect.sync(() => void drained.push(sessionID)),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(drained).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* restarted.pendingBackground).toHaveLength(1)
    }),
  )

  it.effect("delivers a completed outbox row at boot without touching the child", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const store = yield* SessionStore.Service
      const parent = Session.ID.make("ses_outbox_parent")
      const child = Session.ID.make("ses_outbox_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedInbox(database, parent, ["steer"])
      const notificationID = SessionMessage.ID.create()
      yield* jobs.recordSubagentReport({
        notificationID,
        status: "completed",
        output: "Started tests",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Outbox inspection",
          outstanding: [{ kind: "shell", sessionID: child, shellID: "sh_1", command: "bun test" }],
        },
      })

      const drained: Session.ID[] = []
      const parentWoken = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(Deferred.succeed(parentWoken, undefined)),
          ),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(parentWoken)

      // Replay uses the snapshot even though the shell is no longer running.
      expect(drained).toEqual([parent])
      expect((yield* store.message(notificationID))?.message).toMatchObject({
        type: "synthetic",
        text: `<background-result kind="subagent" sessionID="${child}" state="running" description="Outbox inspection">\nStarted tests\n\nBackground work still running:\n- shell (sh_1): bun test\n</background-result>`,
        metadata: { source: "subagent", childID: child, agent: "explore", state: "completed" },
      })
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([{ type: "user" }])
      expect(yield* restarted.pendingBackground).toEqual([])
    }),
  )

  it.effect("boot promotes only the retained deleted child notice, leaving adjacent input parked", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const parent = Session.ID.make("ses_deleted_notice_parent")
      const id = SessionMessage.ID.create()
      yield* seedSessions(database, [parent])
      yield* seedInbox(database, parent, ["steer"])
      const pending = yield* SessionInbox.list(database.db, parent)
      yield* database.db.insert(SessionDeletedChildReportTable).values({
        id,
        parent_id: parent,
        directory: "/project",
        project_id: Project.ID.global,
        source: "queue",
        payload: {
          text: "Subagent cancelled",
          metadata: { source: "subagent", childID: Session.ID.make("ses_removed"), state: "cancelled" },
        },
      })
      const started = yield* Deferred.make<Session.ID>()
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
        Deferred.succeed(started, sessionID).pipe(Effect.asVoid, Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(yield* Deferred.await(started)).toBe(parent)
      expect((yield* store.message(id))?.message).toMatchObject({ type: "synthetic", text: "Subagent cancelled" })
      expect(yield* execution.interrupt(parent)).toBe(true)
      yield* execution.awaitIdle(parent)
      expect(yield* SessionInbox.list(database.db, parent)).toEqual(pending)
    }),
  )

  it.effect("a user stop retires a report wake received during the parent execution", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_stop_report_parent")
      const child = Session.ID.make("ses_stop_report_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      const started = yield* Deferred.make<void>()
      const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), () =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const restart = Context.get(context, SessionRestart.Service)
      yield* execution.wake(parent)
      yield* Deferred.await(started)
      const notificationID = SessionMessage.ID.create()
      const wake = database.db
        .select({ restart: SessionInboxTable.wake_on_restart })
        .from(SessionInboxTable)
        .where(eq(SessionInboxTable.id, notificationID))
        .get()
        .pipe(Effect.orDie)
      yield* jobs.recordSubagentReport({
        notificationID,
        status: "completed",
        output: "done",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "review",
          description: "review",
          outstanding: [],
        },
      })
      yield* restart.resumeSuspendedSessions
      expect(yield* jobs.pendingBackground).toEqual([])
      expect(yield* wake).toEqual({ restart: true })
      expect(yield* execution.interrupt(parent)).toBe(true)
      yield* execution.awaitIdle(parent)
      expect(yield* wake).toEqual({ restart: false })
      yield* restart.resumeSuspendedSessions
      expect(yield* execution.isActive(parent)).toBe(false)
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)
    }),
  )

  it.effect("keeps an ambiguous report pending without blocking a healthy root", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_failed_sweep_parent")
      const child = Session.ID.make("ses_failed_sweep_child")
      const root = Session.ID.make("ses_failed_sweep_root")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedSessions(database, [root], { time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Inspect",
        },
        background: true,
        run: Effect.succeed("Recovered result"),
      })
      yield* jobs.wait({ id: child })

      const scope = yield* Scope.fork(yield* Effect.scope)
      const restarted = yield* Job.make.pipe(Scope.provide(scope))
      const rootDrained = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.gen(function* () {
            drained.push(sessionID)
            if (sessionID === root) yield* Deferred.succeed(rootDrained, undefined)
          }),
        undefined,
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(rootDrained)
      yield* Context.get(context, SessionExecution.Service).awaitIdle(root)
      expect(yield* restarted.pendingBackground).toHaveLength(1)
      expect(drained).toEqual([root])
    }),
  )

  it.effect("reconciles an outbox row whose notification was already delivered", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const parent = Session.ID.make("ses_outbox_delivered_parent")
      const child = Session.ID.make("ses_outbox_delivered_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      const notificationID = SessionMessage.ID.create()
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Delivered inspection",
        },
        notificationID,
        background: true,
        run: Effect.succeed("Recovered result"),
      })
      yield* jobs.wait({ id: child })
      // Crash after delivery but before the outbox row was cleared.
      yield* sessions.synthetic({
        id: notificationID,
        sessionID: parent,
        text: "Original completion",
        resume: false,
      })
      yield* SessionInbox.promote(database.db, bus, parent, "steer")
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(scope, () => Effect.void, undefined, restarted)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      expect(yield* restarted.pendingBackground).toEqual([])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      const messages = (yield* sessions.messages({ sessionID: parent })).filter((message) => message.type !== "idle")
      expect(messages).toMatchObject([{ id: notificationID, type: "synthetic", text: "Original completion" }])
    }),
  )

  it.effect("retains a subagent completion marker when synthetic admission conflicts", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const admission = yield* SessionInbox.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const parent = Session.ID.make("ses_completion_conflict_parent")
      const child = Session.ID.make("ses_completion_conflict_child")
      const healthy = Session.ID.make("ses_completion_conflict_healthy")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* seedSessions(database, [healthy], { time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Completed inspection",
        },
        run: Effect.succeed("Recovered result"),
      })
      yield* jobs.wait({ id: child })
      yield* jobs.background(child)
      const marker = (yield* jobs.pendingBackground)[0]
      if (!marker) return yield* Effect.die("background record missing")
      yield* admission.admit({
        id: marker.notificationID,
        sessionID: parent,
        item: { type: "user", payload: { text: "User input" }, delivery: "steer" },
      })

      const warnings: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message))
      })
      const drained: Session.ID[] = []
      const healthyDrained = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        Effect.sync(() => void drained.push(sessionID)).pipe(
          Effect.andThen(sessionID === healthy ? Deferred.succeed(healthyDrained, undefined) : Effect.void),
        ),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const exit = yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(
        Effect.provide(Logger.layer([logger])),
        Effect.exit,
      )
      // The conflict is logged and its marker retained, but it never aborts the sweep.
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* Deferred.await(healthyDrained)
      yield* execution.awaitIdle(healthy)
      expect(drained).toEqual([healthy])
      expect((yield* claims(database))[healthy]).toBe(false)
      expect(warnings.join("\n")).toContain("Failed to admit recovered subagent notification due to ID conflict")
      expect(yield* jobs.pendingBackground).toEqual([marker])
      expect(yield* sessions.inbox(parent)).toMatchObject([{ type: "user", payload: { text: "User input" } }])
    }),
  )

  for (const resumeAttempts of [1, 2]) {
    it.effect(`honors a suspended parent's restart budget after ${resumeAttempts} attempts before notifying it`, () =>
      Effect.gen(function* () {
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const jobs = yield* Job.Service
        const parent = Session.ID.make("ses_subagent_budget_parent")
        const children = [
          Session.ID.make("ses_subagent_budget_child_1"),
          Session.ID.make("ses_subagent_budget_child_2"),
        ]
        yield* seedSessions(database, [parent], { time_suspended: Date.now(), resume_attempts: resumeAttempts })
        yield* seedSessions(database, children, { parent_id: parent })
        const complete = yield* Deferred.make<string>()
        for (const child of children) {
          yield* jobs.start({
            id: child,
            type: "subagent",
            recovery: {
              kind: "subagent",
              parentSessionID: parent,
              childSessionID: child,
              agent: "explore",
              description: "Completed inspection",
            },
            run: Deferred.await(complete),
          })
          yield* jobs.background(child)
        }
        yield* Deferred.succeed(complete, "Recovered result")
        yield* Effect.forEach(children, (id) => jobs.wait({ id }), { discard: true })

        const draining = yield* Deferred.make<number | undefined>()
        const release = yield* Deferred.make<void>()
        const drained: Session.ID[] = []
        const continued: Session.ID[] = []
        yield* bus.project(SessionEvent.Synthetic, (event) =>
          Effect.sync(() => void continued.push(event.data.sessionID)),
        )
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const restarted = yield* Job.make.pipe(Scope.provide(scope))
        const context = yield* buildExecution(
          scope,
          ({ sessionID }) =>
            Effect.gen(function* () {
              drained.push(sessionID)
              yield* Deferred.succeed(draining, yield* attempts(database, sessionID))
              yield* Deferred.await(release)
            }),
          { maxAttempts: 2 },
          restarted,
        )
        const restart = Context.get(context, SessionRestart.Service)
        const execution = Context.get(context, SessionExecution.Service)
        yield* restart.resumeSuspendedSessions

        if (resumeAttempts < 2) {
          expect(yield* Deferred.await(draining)).toBe(1)
          expect(drained).toEqual([parent])
          expect(continued).toEqual([])
          yield* Deferred.succeed(release, undefined)
          yield* execution.awaitIdle(parent)
        }
        if (resumeAttempts === 2) {
          expect(drained).toEqual([])
          expect(continued).toEqual([])
        }
        expect((yield* claims(database))[parent]).toBe(resumeAttempts === 2)
        expect(yield* attempts(database, parent)).toBe(resumeAttempts === 2 ? 3 : 0)
        expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(0)
        expect(yield* restarted.pendingBackground).toHaveLength(2)
        yield* restart.resumeSuspendedSessions
        yield* execution.awaitIdle(parent)
        expect(drained).toHaveLength(resumeAttempts < 2 ? 1 : 0)
      }),
    )
  }

  it.effect("does not invent a terminal outcome for an unlinked quarantined child", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_subagent_exhausted_parent")
      const child = Session.ID.make("ses_subagent_exhausted_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now(), resume_attempts: 2 })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Exhausted inspection",
        },
        run: Effect.never,
      })
      yield* jobs.background(child)

      const parentWoken = yield* Deferred.make<void>()
      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.sync(() => void drained.push(sessionID)).pipe(
            Effect.andThen(Deferred.succeed(parentWoken, undefined)),
          ),
        { maxAttempts: 2 },
        restarted,
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      expect(drained).toEqual([])
      expect((yield* claims(database))[child]).toBe(true)
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* restarted.pendingBackground).toHaveLength(1)
    }),
  )

  it.effect("does not give a parked parent a second drain for unlinked child evidence", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = Session.ID.make("ses_restart_order_parent")
      const child = Session.ID.make("ses_restart_order_child")
      yield* seedSessions(database, [parent], { time_suspended: Date.now(), resume_attempts: 1 })
      yield* seedSessions(database, [child], { parent_id: parent, time_suspended: Date.now() })
      yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Fast inspection",
        },
        background: true,
        run: Effect.never,
      })

      const parentStarted = yield* Deferred.make<number | undefined>()
      const drained: Session.ID[] = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const restarted = yield* Job.make.pipe(Effect.provideService(Scope.Scope, scope))
      const context = yield* buildExecution(
        scope,
        ({ sessionID }) =>
          Effect.gen(function* () {
            drained.push(sessionID)
            if (sessionID === parent) yield* Deferred.succeed(parentStarted, yield* attempts(database, parent))
          }),
        { maxAttempts: 2 },
        restarted,
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions

      expect(yield* Deferred.await(parentStarted)).toBe(1)
      yield* Effect.forEach([child, parent], execution.awaitIdle, { discard: true })
      expect(drained).toEqual([parent])
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: true })
      expect(yield* restarted.pendingBackground).toHaveLength(1)
    }),
  )
})

describe("SessionExecution interrupt continuation", () => {
  it.effect("resumes only steering input after an interrupt with continue", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_steer")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["steer", "queue"])

      const draining = yield* Deferred.make<void>()
      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.suspend(() => {
          drains.push({ at: input.at, promotable: input.promotable })
          if (drains.length > 1) return Effect.void
          return Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      // The successor drain is steer-scoped: queued next-turn work stays parked.
      expect(drains).toEqual([
        { at: { _tag: "Fresh", forced: true }, promotable: "input" },
        { at: { _tag: "Fresh", forced: false }, promotable: "steer" },
      ])
    }),
  )

  it.effect("stays parked after an interrupt with continue when only queued work remains", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_parked")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["queue"])

      const draining = yield* Deferred.make<void>()
      const drains: Array<SessionInbox.Promotable | undefined> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.suspend(() => {
          drains.push(input.promotable)
          return Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      expect(drains).toEqual(["input"])
      expect(yield* execution.active).toEqual(new Set())
    }),
  )

  it.effect("an idle interrupt with continue resumes pending steers", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_idle")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["steer"])

      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.sync(() => void drains.push({ at: input.at, promotable: input.promotable })),
      )
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      expect(drains).toEqual([{ at: { _tag: "Fresh", forced: false }, promotable: "steer" }])
    }),
  )

  it.effect("an interrupt with continue resumes a queued compaction next in line", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_compaction")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, [{ delivery: "queue", type: "compaction" }])

      const draining = yield* Deferred.make<void>()
      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.suspend(() => {
          drains.push({ at: input.at, promotable: input.promotable })
          if (drains.length > 1) return Effect.void
          return Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(sessionID).pipe(Effect.forkScoped)
      yield* Deferred.await(draining)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      // Control work is housekeeping, not next-turn input: continue runs it.
      expect(drains).toEqual([
        { at: { _tag: "Fresh", forced: true }, promotable: "input" },
        { at: { _tag: "Fresh", forced: false }, promotable: "steer" },
      ])
    }),
  )

  it.effect("keeps a control item parked behind a queued prompt on continue", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_continue_control_behind")
      yield* seedSessions(database, [sessionID])
      yield* seedInbox(database, sessionID, ["queue", { delivery: "queue", type: "compaction" }])

      const drains: Array<{ at?: SessionRunner.Position; promotable?: SessionInbox.Promotable }> = []
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, (input) =>
        Effect.sync(() => void drains.push({ at: input.at, promotable: input.promotable })),
      )
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.interrupt(sessionID, { resume: true })
      yield* execution.awaitIdle(sessionID)

      // The queued prompt is next in line; the compaction behind it waits its turn.
      expect(drains).toEqual([])
    }),
  )
})

function seedBackground(
  jobs: Job.Interface,
  sessionID: Session.ID,
  background: ReadonlyArray<{ readonly id: string; readonly shellID: string; readonly command: string }>,
) {
  return Effect.forEach(
    background,
    (job) =>
      Effect.gen(function* () {
        yield* jobs.start({
          id: job.id,
          type: "shell",
          recovery: { kind: "shell", sessionID, shellID: job.shellID, command: job.command },
          run: Effect.never,
        })
        yield* jobs.background(job.id)
      }),
    { discard: true },
  )
}

/** Plain deliveries seed user prompts; objects seed control items. */
function seedInbox(
  database: Database.Service["Service"],
  sessionID: Session.ID,
  items: ReadonlyArray<
    SessionInbox.Delivery | { readonly delivery: SessionInbox.Delivery; readonly type: "compaction" }
  >,
) {
  return database.db
    .insert(SessionInboxTable)
    .values(
      items.map((item, index) => {
        const entry = typeof item === "string" ? { delivery: item, type: "user" as const } : item
        return {
          id: SessionMessage.ID.create(),
          session_id: sessionID,
          type: entry.type,
          payload: entry.type === "user" ? { text: "queued prompt" } : {},
          delivery: entry.delivery,
          enqueued_seq: index + 1,
        }
      }),
    )
    .run()
    .pipe(Effect.orDie)
}

function notices(database: Database.Interface) {
  return database.db.select().from(SessionWatchNoticeTable).orderBy(SessionWatchNoticeTable.event).all()
}

function watch(database: Database.Interface, id: Session.ID, destination?: Session.ID) {
  return Effect.gen(function* () {
    const owner = destination ?? Session.ID.make(`${id}_owner`)
    if (!destination) yield* seedSessions(database, [owner])
    yield* SessionWatch.create(database.db, {
      ownerID: owner,
      sessionID: id,
      destinationID: owner,
      scope: "{}",
      events: ["completed", "cancelled", "failed", "idle"],
      mode: "persistent",
      delivery: "record",
    })
  })
}

function seedSessions(
  database: Database.Service["Service"],
  sessionIDs: ReadonlyArray<Session.ID>,
  values: Partial<
    Pick<
      typeof SessionTable.$inferInsert,
      "time_suspended" | "resume_attempts" | "parent_id" | "permission" | "metadata"
    >
  > = {},
) {
  return Effect.gen(function* () {
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values(
        sessionIDs.map((id) => ({
          id,
          project_id: Project.ID.global,
          slug: id,
          directory: "/project",
          title: id,
          version: "test",
          ...values,
        })),
      )
      .run()
      .pipe(Effect.orDie)
    if (values.time_suspended !== undefined) {
      yield* SessionExecutionStore.make(database.db)
      const lineage = yield* database.db.select().from(SessionExecutionLineageTable).get().pipe(Effect.orDie)
      if (!lineage) return yield* Effect.die("Missing fixture execution lineage")
      yield* database.db
        .insert(SessionExecutionTable)
        .values(
          sessionIDs.map((session_id) => ({
            session_id,
            id: session_id,
            lineage: lineage.id,
            owner: "fixture-parked-owner",
            process: null,
            fence: 1,
            desired_active: true,
            state: values.resume_attempts === 2 ? ("recovery_needed" as const) : ("parked" as const),
            crash_attempts: values.resume_attempts === 2 ? 3 : (values.resume_attempts ?? 0),
            directory: "/project",
          })),
        )
        .pipe(Effect.orDie)
    }
  })
}

const seedHandoff = Effect.fnUntraced(function* (database: Database.Interface, sessionID: Session.ID, user = "user") {
  const row = yield* database.db.select().from(SessionExecutionTable).where(eq(SessionExecutionTable.session_id, sessionID)).get()
  if (!row) return yield* Effect.die("Missing execution")
  yield* database.db.insert(HandoffAction).values({
    session_id: sessionID,
    execution_id: row.id,
    directory: "/project",
    queue_id: "item",
    user_id: user,
    user_seq: 1,
    evidence: "fixture",
    boundaries: [],
    baseline: { providerID: "fixture", modelID: "test", variant: "default" },
    identity: {
      queueID: "item",
      userMessageID: user,
      ownerLineage: row.lineage,
      ownerInstance: row.owner,
      fence: row.fence,
      revision: 1,
      contextDigest: "fixture",
    },
  })
})

function claims(database: Database.Service["Service"]) {
  return database.db
    .select({ id: SessionTable.id, claimed: SessionTable.time_suspended })
    .from(SessionTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => Object.fromEntries(rows.map((row) => [row.id, row.claimed !== null]))),
    )
}

function attempts(database: Database.Service["Service"], sessionID: Session.ID) {
  return database.db
    .select({ attempts: SessionExecutionTable.crash_attempts })
    .from(SessionExecutionTable)
    .where(eq(SessionExecutionTable.session_id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.attempts),
    )
}

it.effect("safe recovery repair has two workers while its owners remain independently coordinated", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const ids = ["ses_prepare_one", "ses_prepare_two", "ses_prepare_three"].map((id) => Session.ID.make(id))
    yield* seedSessions(database, ids, { time_suspended: 1 })
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const entered = yield* Queue.unbounded<Session.ID>()
    const release = yield* Deferred.make<void>()
    let active = 0
    let maximum = 0
    let dispatches = 0
    const context = yield* buildExecution(
      scope,
      () =>
        Effect.sync(() => {
          dispatches++
        }),
      undefined,
      undefined,
      undefined,
      undefined,
      (input) =>
        Effect.gen(function* () {
          active++
          maximum = Math.max(maximum, active)
          yield* Queue.offer(entered, input.sessionID)
          yield* Deferred.await(release)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              active--
            }),
          ),
        ),
    )
    const execution = Context.get(context, SessionExecution.Service)
    const pending = yield* Effect.forEach(ids, (id) => execution.recover(id).pipe(Effect.forkChild))
    yield* Queue.take(entered)
    yield* Queue.take(entered)
    yield* Effect.yieldNow
    const observed = { active, queued: yield* Queue.size(entered) }
    yield* Deferred.succeed(release, undefined)
    yield* Effect.forEach(pending, Fiber.join)
    expect(observed).toEqual({ active: 2, queued: 0 })
    expect(maximum).toBe(2)
    expect(active).toBe(0)
    expect(dispatches).toBe(3)
  }),
)

it.effect("startup failure settles admission gates without making parked work ordinarily runnable", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const jobs = yield* Job.Service
    const sessionID = Session.ID.make("ses_startup_failed")
    yield* seedSessions(database, [sessionID], { time_suspended: 1 })
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    let dispatches = 0
    const context = yield* buildExecution(
      scope,
      () =>
        Effect.sync(() => {
          dispatches++
        }),
      undefined,
      { ...jobs, pendingBackground: Effect.die("Fixture startup failure") },
    )
    const execution = Context.get(context, SessionExecution.Service)
    const admission = yield* execution.awaitPrepared(sessionID).pipe(Effect.forkChild)
    expect(
      Exit.isFailure(yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions.pipe(Effect.exit)),
    ).toBe(true)
    yield* Fiber.join(admission)
    expect(Exit.isFailure(yield* execution.resume(sessionID).pipe(Effect.exit))).toBe(true)
    const ownership = yield* SessionExecutionStore.make(database.db)
    expect(yield* ownership.read(sessionID)).toMatchObject({
      state: "recovery_needed",
      reason: "Startup recovery failed before safe repair",
      crash_attempts: 0,
    })
    expect(dispatches).toBe(0)
  }),
)

it.effect("a new user wake after safe preparation uses the native coordinator after recovery completes", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const sessionID = Session.ID.make("ses_recovery_new_admission")
    yield* seedSessions(database, [sessionID], { time_suspended: 1 })
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const drains: boolean[] = []
    const context = yield* buildExecution(scope, (input) =>
      Effect.gen(function* () {
        drains.push(input.execution?.recovery === true)
        if (!input.execution?.recovery) return
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
      }),
    )
    const execution = Context.get(context, SessionExecution.Service)
    const recovery = yield* execution.recover(sessionID).pipe(Effect.forkChild)
    yield* Deferred.await(started)
    yield* execution.awaitPrepared(sessionID)
    const joined = yield* execution.recover(sessionID).pipe(Effect.forkChild)
    yield* execution.wake(sessionID, true)
    yield* Effect.yieldNow
    expect(joined.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(recovery)
    yield* Fiber.join(joined)
    expect(drains).toEqual([true, false])
  }),
)

it.effect("safe repair retries on caller-clock 250/500ms, quarantines at three and opens admission gates", () =>
  Effect.gen(function* () {
    const sessionID = Session.ID.make("ses_repair_budget")
    const database = yield* Database.Service
    yield* seedSessions(database, [sessionID], { time_suspended: 1 })
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const attempts = yield* Queue.unbounded<number>()
    let prepared = 0
    let dispatched = 0
    const context = yield* buildExecution(
      scope,
      () =>
        Effect.sync(() => {
          dispatched++
        }),
      undefined,
      undefined,
      undefined,
      undefined,
      () =>
        Effect.suspend(() => Queue.offer(attempts, ++prepared).pipe(Effect.andThen(Effect.die("safe repair failed")))),
    )
    const execution = Context.get(context, SessionExecution.Service)
    const recovery = yield* execution.recover(sessionID).pipe(Effect.forkChild)
    expect(yield* Queue.take(attempts)).toBe(1)
    const admission = yield* execution.awaitPrepared(sessionID).pipe(Effect.forkChild)
    yield* Effect.yieldNow
    expect(admission.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust(249)
    expect(prepared).toBe(1)
    yield* TestClock.adjust(1)
    expect(yield* Queue.take(attempts)).toBe(2)
    yield* Effect.yieldNow
    yield* TestClock.adjust(499)
    expect(prepared).toBe(2)
    yield* TestClock.adjust(1)
    expect(yield* Queue.take(attempts)).toBe(3)
    expect(Exit.isFailure(yield* Fiber.await(recovery))).toBe(true)
    yield* Fiber.join(admission)
    const ownership = yield* SessionExecutionStore.make(database.db)
    expect(yield* ownership.read(sessionID)).toMatchObject({
      state: "recovery_needed",
      preparation_attempts: 3,
      crash_attempts: 0,
    })
    expect(dispatched).toBe(0)
  }),
)

for (const stop of ["scope closure", "safe drain"] as const)
  it.effect(`${stop} during safe preparation backoff preserves its remaining durable deadline`, () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessionID = Session.ID.make("ses_preparation_shutdown")
      yield* seedSessions(database, [sessionID], { time_suspended: 1 })
      const failed = yield* Deferred.make<void>()
      const firstScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void))
      const first = yield* buildExecution(
        firstScope,
        () => Effect.die("Must not dispatch"),
        undefined,
        undefined,
        undefined,
        undefined,
        () => Deferred.succeed(failed, undefined).pipe(Effect.andThen(Effect.die("Safe repair failed"))),
      )
      const execution = Context.get(first, SessionExecution.Service)
      const recovering = yield* execution.recover(sessionID).pipe(Effect.forkChild)
      yield* Deferred.await(failed)
      yield* Effect.yieldNow
      yield* TestClock.adjust(100)
      if (stop === "safe drain") {
        yield* execution.configureRuntime(false)
        yield* execution.requestRuntime("shutdown")
        yield* execution.awaitRuntimeStop
        expect(yield* execution.runtimeStatus).toMatchObject({ phase: "stopping", active: 0, parked: 1 })
      }
      yield* Scope.close(firstScope, Exit.void)
      expect(Exit.isFailure(yield* Fiber.await(recovering))).toBe(true)
      const ownership = yield* SessionExecutionStore.make(database.db)
      expect(yield* ownership.read(sessionID)).toMatchObject({
        state: "parked",
        preparation_attempts: 1,
        preparation_retry_at: 250,
      })
      const replacementScope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(replacementScope, Exit.void))
      let repairs = 0
      let dispatches = 0
      const replacement = yield* buildExecution(
        replacementScope,
        () =>
          Effect.sync(() => {
            dispatches++
          }),
        undefined,
        undefined,
        undefined,
        undefined,
        () =>
          Effect.sync(() => {
            repairs++
          }),
      )
      const resumed = yield* Context.get(replacement, SessionExecution.Service)
        .recover(sessionID)
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* TestClock.adjust(149)
      expect(repairs).toBe(0)
      yield* TestClock.adjust(1)
      yield* Fiber.join(resumed)
      expect(repairs).toBe(1)
      expect(dispatches).toBe(1)
      expect(yield* ownership.read(sessionID)).toMatchObject({
        state: "completed",
        preparation_attempts: 0,
        preparation_retry_at: null,
      })
    }),
  )

it.effect("retained retry deadlines wait only their remainder outside both recovery worker permits", () =>
  Effect.gen(function* () {
    const sessionID = Session.ID.make("ses_repair_deadline")
    const waiting = Session.ID.make("ses_repair_deadline_second")
    const database = yield* Database.Service
    const unrelated = Session.ID.make("ses_unrelated_recovery_wait")
    yield* seedSessions(database, [sessionID, waiting], { time_suspended: 1 })
    yield* seedSessions(database, [unrelated])
    yield* database.db
      .update(SessionExecutionTable)
      .set({ retry_at: 1000 })
      .where(eq(SessionExecutionTable.state, "parked"))
      .pipe(Effect.orDie)
    yield* TestClock.adjust(400)
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const drained: Session.ID[] = []
    const context = yield* buildExecution(scope, (input) =>
      Effect.sync(() => {
        drained.push(input.sessionID)
      }),
    )
    const execution = Context.get(context, SessionExecution.Service)
    const recovery = yield* execution.recover(sessionID).pipe(Effect.forkChild)
    const second = yield* execution.recover(waiting).pipe(Effect.forkChild)
    yield* execution.awaitPrepared(sessionID)
    yield* execution.awaitPrepared(waiting)
    yield* execution.resume(unrelated)
    expect(drained).toEqual([unrelated])
    yield* TestClock.adjust(599)
    expect(drained).toEqual([unrelated])
    yield* TestClock.adjust(1)
    yield* Fiber.join(recovery)
    yield* Fiber.join(second)
    expect(drained.toSorted()).toEqual([unrelated, sessionID, waiting].toSorted())
    const ownership = yield* SessionExecutionStore.make(database.db)
    expect(yield* ownership.read(sessionID)).toMatchObject({
      state: "completed",
      retry_at: null,
      crash_attempts: 0,
      preparation_attempts: 0,
    })
  }),
)

it.effect("expired quota deadline dispatches immediately without a restarted relative wait", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const id = Session.ID.make("ses_expired_quota_deadline")
    yield* seedSessions(database, [id], { time_suspended: 1 })
    yield* database.db.update(SessionExecutionTable).set({ retry_at: 604_801_000 })
    yield* TestClock.adjust(604_801_001)
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    let dispatches = 0
    const context = yield* buildExecution(scope, () =>
      Effect.sync(() => {
        dispatches++
      }),
    )
    const recovery = yield* Context.get(context, SessionExecution.Service).recover(id).pipe(Effect.forkChild)
    yield* Fiber.join(recovery)
    expect(dispatches).toBe(1)
    expect(yield* database.db.select().from(SessionExecutionTable).get()).toMatchObject({
      state: "completed",
      retry_at: null,
      crash_attempts: 0,
      preparation_attempts: 0,
    })
  }),
)

it.effect("second drain preserves a recovered quota deadline and the third runtime waits only its remainder", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const id = Session.ID.make("ses_twice_parked_quota")
    yield* seedSessions(database, [id], { time_suspended: 1 })
    yield* database.db.update(SessionExecutionTable).set({ retry_at: 604_801_000 })
    yield* TestClock.adjust(604_800_000)
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    let dispatches = 0
    const context = yield* buildExecution(scope, () =>
      Effect.sync(() => {
        dispatches++
      }),
    )
    const execution = Context.get(context, SessionExecution.Service)
    yield* execution.configureRuntime(true)
    const recovery = yield* execution.recover(id).pipe(Effect.forkChild)
    yield* execution.awaitPrepared(id)
    yield* TestClock.adjust(400)
    yield* execution.requestRuntime("restart")
    yield* execution.awaitRuntimeStop
    yield* Fiber.await(recovery)
    const ownership = yield* SessionExecutionStore.make(database.db)
    const parked = yield* ownership.read(id)
    expect(parked).toMatchObject({ state: "parked", retry_at: 604_801_000, desired_active: true })
    expect(dispatches).toBe(0)
    yield* Scope.close(scope, Exit.void)
    const replacementScope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(replacementScope, Exit.void))
    const replacement = yield* buildExecution(replacementScope, () =>
      Effect.sync(() => {
        dispatches++
      }),
    )
    const next = Context.get(replacement, SessionExecution.Service)
    const resumed = yield* next.recover(id).pipe(Effect.forkChild)
    yield* next.awaitPrepared(id)
    yield* TestClock.adjust(599)
    expect(dispatches).toBe(0)
    expect(yield* ownership.read(id)).toMatchObject({ retry_at: 604_801_000 })
    yield* TestClock.adjust(1)
    yield* Fiber.join(resumed)
    expect(dispatches).toBe(1)
    expect(yield* ownership.read(id)).toMatchObject({
      state: "completed",
      retry_at: null,
      crash_attempts: 0,
      preparation_attempts: 0,
    })
  }),
)

it.effect("Stop during recovery repair invalidates intent and joins repair cleanup before idle", () =>
  Effect.gen(function* () {
    const sessionID = Session.ID.make("ses_repair_stop")
    const database = yield* Database.Service
    yield* seedSessions(database, [sessionID], { time_suspended: 1 })
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const started = yield* Deferred.make<void>()
    const cleaning = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const context = yield* buildExecution(
      scope,
      () => Effect.die("Must not dispatch"),
      undefined,
      undefined,
      undefined,
      undefined,
      () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release)))),
        ),
    )
    const execution = Context.get(context, SessionExecution.Service)
    const recovery = yield* execution.recover(sessionID).pipe(Effect.forkChild)
    yield* Deferred.await(started)
    const admission = yield* execution.awaitPrepared(sessionID).pipe(Effect.forkChild)
    yield* execution.interrupt(sessionID)
    yield* Deferred.await(cleaning)
    const idle = yield* execution.awaitIdle(sessionID).pipe(Effect.forkChild)
    yield* Effect.yieldNow
    expect(idle.pollUnsafe()).toBeUndefined()
    const ownership = yield* SessionExecutionStore.make(database.db)
    const stopping = yield* ownership.read(sessionID)
    const takeover = yield* ownership.begin(sessionID, false, true)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(idle)
    yield* Fiber.join(admission)
    expect(Exit.isFailure(yield* Fiber.await(recovery))).toBe(true)
    expect(stopping).toMatchObject({ state: "active", desired_active: false })
    expect(takeover).toBeUndefined()
    expect(yield* ownership.read(sessionID)).toMatchObject({ state: "cancelled", desired_active: false })
    expect(yield* ownership.begin(sessionID, true)).toBeUndefined()
  }),
)

/** Builds the local execution layer plus the restart actions against the test harness services. */
it.effect("PASS1 idle Stop cannot cancel another runtime's live generation", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const id = Session.ID.make("ses_pass1_foreign_stop")
    yield* seedSessions(database, [id])
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* buildExecution(scope, () => Effect.void)
    const foreign = yield* SessionExecutionStore.make(database.db)
    const permit = yield* foreign.begin(id)
    if (!permit) return yield* Effect.die("Missing foreign generation")
    expect(yield* Context.get(context, SessionExecution.Service).interrupt(id)).toBe(false)
    expect(yield* Context.get(context, SessionExecution.Service).interrupt(id, { resume: true })).toBe(false)
    expect(yield* foreign.read(id)).toEqual(permit)
    expect(yield* foreign.valid(permit)).toBe(true)
  }),
)

for (const scenario of ["foreground", "background", "stale parent"] as const) {
  it.effect(`enrolled ${scenario} child starts only through its original linked Job`, () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const inbox = yield* SessionInbox.Service
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const parent = Session.ID.create()
      const child = Session.ID.create()
      const model = Model.Ref.make({ id: Model.ID.make("fake"), providerID: Provider.ID.make("fake") })
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      yield* database.db.update(SessionTable).set({ agent: Agent.defaultID, model }).where(eq(SessionTable.id, child))
      const scope = yield* Scope.fork(yield* Effect.scope)
      const running = yield* Deferred.make<void>()
      const drains: Session.ID[] = []
      const context = yield* buildExecution(scope, ({ sessionID }) => {
        if (sessionID === parent) return Deferred.succeed(running, undefined).pipe(Effect.andThen(Effect.never))
        return Effect.sync(() => void drains.push(sessionID))
      })
      const execution = Context.get(context, SessionExecution.Service)
      const subagents = Context.get(
        yield* Layer.buildWithScope(SubagentJob.layer, scope).pipe(Effect.provideService(SessionExecution.Service, execution)),
        SubagentJob.Service,
      )
      yield* execution.resume(parent).pipe(Effect.forkIn(scope))
      yield* Deferred.await(running)
      const user = SessionMessage.ID.make("msg_enrolled_user")
      yield* inbox.admit({
        id: user,
        sessionID: parent,
        item: { type: "user", delivery: "queue", payload: { text: "task" } },
      })
      yield* SessionInbox.promoteExact(database.db, bus, parent, user, Effect.void)
      yield* seedHandoff(database, parent, user)
      const call = yield* seedToolCall(bus, parent, "task", "subagent")
      const promptID = SessionMessage.ID.create()
      const link = yield* subagents.prepare({
        prompt_id: promptID,
        child_id: child,
        parent_id: parent,
        parent_message_id: call.assistantMessageID,
        parent_call_id: call.callID,
        directory: "/project",
        agent: Agent.defaultID,
        model,
        description: "Enrolled child",
        source: "tool",
        input: {},
        mode: scenario === "stale parent" ? "foreground" : scenario,
      })
      if (!link) return yield* Effect.die("Missing original link")
      const children = yield* SessionChild.make(database.db, store, bus)
      const payload = { text: "child" }
      yield* children.prepare(promptID, payload)
      yield* inbox.admit({ id: promptID, sessionID: child, item: { type: "user", delivery: "steer", payload } })
      expect(yield* SessionHandoff.held(child)).toBe(true)
      expect(Exit.isFailure(yield* execution.resume(child).pipe(Effect.exit))).toBe(true)
      expect(yield* execution.recoverChild(promptID)).toBe(false)
      if (scenario === "stale parent")
        yield* database.db
          .update(SessionExecutionTable)
          .set({ fence: sql`${SessionExecutionTable.fence} + 1` })
          .where(eq(SessionExecutionTable.session_id, parent))
      const job = yield* subagents.start({
        kind: "subagent",
        parentSessionID: parent,
        childSessionID: child,
        parentMessageID: call.assistantMessageID,
        parentCallID: call.callID,
        promptID,
        agent: link.agent,
        description: link.description,
      })
      yield* jobs.wait({ id: job.id })
      expect(drains).toEqual(scenario === "stale parent" ? [] : [child])
      if (scenario === "stale parent") {
        expect(yield* SessionInbox.find(database.db, promptID)).toMatchObject({ sessionID: child })
        expect((yield* claims(database))[child]).toBe(false)
      }
      expect(Exit.isFailure(yield* execution.resume(child).pipe(Effect.exit))).toBe(true)
    }),
  )
}

function seedPreparedChild(parent: Session.ID, child: Session.ID, mode: "foreground" | "background" = "background") {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    yield* seedSessions(database, [child], { parent_id: parent, time_suspended: 1 })
    const model = Model.Ref.make({ id: Model.ID.make("fake"), providerID: Provider.ID.make("fake") })
    yield* database.db
      .update(SessionTable)
      .set({ agent: Agent.defaultID, model })
      .where(eq(SessionTable.id, child))
      .pipe(Effect.orDie)
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const marker = mode === "foreground"
      ? (yield* seedToolCall(bus, parent, "prepared-command", "subagent")).assistantMessageID
      : SessionMessage.ID.create()
    if (mode === "background") {
      yield* sessions.synthetic({ id: marker, sessionID: parent, text: "Prepared child command", resume: false })
      yield* SessionInbox.promoteExact(database.db, bus, parent, marker, Effect.void)
    }
    const children = yield* SessionChild.make(database.db, store, bus)
    const link = yield* children.register({
      prompt_id: SessionMessage.ID.create(),
      child_id: child,
      parent_id: parent,
      parent_message_id: marker,
      parent_call_id: "prepared-command",
      directory: "/project",
      agent: Agent.defaultID,
      model,
      description: "Prepared command",
      source: mode === "foreground" ? "tool" : "queue",
      input: {},
      mode,
    })
    if (!link) return yield* Effect.die("Missing prepared child link")
    yield* children.prepare(link.prompt_id, { text: "prepared child" })
    return link
  })
}

it.effect("prepared foreground children leave startup capacity for an independent root", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const roots = [1, 2, 3].map((n) => Session.ID.make(`ses_tree_${n}`))
    yield* seedSessions(database, roots, { time_suspended: 1 })
    const children = [1, 2].map((n) => Session.ID.make(`ses_tree_child_${n}`))
    for (const [index, child] of children.entries()) yield* seedPreparedChild(roots[index], child, "foreground")
    const started: Session.ID[] = []
    const entered = yield* Queue.unbounded<Session.ID>()
    const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
      Effect.gen(function* () {
        started.push(sessionID)
        yield* Queue.offer(entered, sessionID)
        yield* Effect.never
      }),
    )
    const execution = Context.get(context, SessionExecution.Service)
    yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
    expect(yield* Queue.take(entered)).toBe(children[0])
    yield* TestClock.adjust(2000)
    expect(yield* Queue.take(entered)).toBe(children[1])
    yield* TestClock.adjust(2000)
    expect(started).toEqual([...children, roots[2]])
    expect((yield* execution.active).size).toBe(5)
  }),
)

it.effect("linked reports awaiting busy parents leave notification capacity for a ready report", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const parents = [1, 2, 3].map((n) => Session.ID.make(`ses_busy_parent_${n}`))
    yield* seedSessions(database, parents)
    const links = yield* Effect.forEach(parents, (id, index) => seedPreparedChild(id, Session.ID.make(`ses_report_${index}`)))
    const inbox = yield* SessionInbox.Service
    for (const link of links) {
      yield* inbox.admit({
        id: link.prompt_id,
        sessionID: link.child_id,
        item: { type: "user", delivery: "steer", payload: { text: "prepared child" } },
      })
      const recovery = {
        kind: "subagent" as const,
        parentSessionID: link.parent_id,
        childSessionID: link.child_id,
        parentMessageID: link.parent_message_id,
        parentCallID: link.parent_call_id,
        promptID: link.prompt_id,
        agent: link.agent,
        description: link.description,
      }
      yield* database.db.insert(JobTable).values({
        notification_id: link.notification_id,
        id: SubagentJob.id(recovery),
        session_id: link.parent_id,
        child_session_id: link.child_id,
        kind: "subagent",
        title: link.description,
        status: "cancelled",
        recovery,
      }).pipe(Effect.orDie)
    }
    const started: Session.ID[] = []
    const entered = yield* Queue.unbounded<Session.ID>()
    const context = yield* buildExecution(yield* Scope.fork(yield* Effect.scope), ({ sessionID }) =>
      Effect.gen(function* () {
        started.push(sessionID)
        yield* Queue.offer(entered, sessionID)
        yield* Effect.never
      }),
    )
    const execution = Context.get(context, SessionExecution.Service)
    for (const parent of parents.slice(0, 2)) {
      yield* execution.wake(parent)
      expect(yield* Queue.take(entered)).toBe(parent)
    }
    yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
    expect(yield* Queue.take(entered)).toBe(parents[2])
    expect(started).toEqual(parents)
    const store = yield* SessionStore.Service
    expect((yield* store.message(links[2].notification_id))?.sessionID).toBe(parents[2])
  }),
)

it.effect("PASS1 startup releases a skipped background child's gate without waking its reverted parent", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const jobs = yield* Job.Service
    const parent = Session.ID.make("ses_reverted_parent")
    const child = Session.ID.make("ses_reverted_parent_child")
    yield* seedSessions(database, [parent])
    const ownership = yield* SessionExecutionStore.make(database.db)
    const permit = yield* ownership.begin(parent)
    if (!permit) return yield* Effect.die("Missing parent execution")
    const link = yield* seedPreparedChild(parent, child)
    const recovery = {
      kind: "subagent" as const,
      parentSessionID: parent,
      childSessionID: child,
      parentMessageID: link.parent_message_id,
      parentCallID: link.parent_call_id,
      promptID: link.prompt_id,
      agent: link.agent,
      description: link.description,
    }
    // Closing the old registry leaves a durable running job, not a local owner or a cancellation.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const previous = yield* Job.make
        yield* previous.start({
          id: SubagentJob.id(recovery),
          type: "subagent",
          recovery,
          notificationID: link.notification_id,
          background: true,
          run: Effect.never,
        })
      }),
    )
    expect(yield* ownership.settle(permit, "completed")).toBe(true)
    const completed = yield* ownership.read(parent)
    const revert = { messageID: link.parent_message_id, files: [] }
    yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID: parent, revert })
    expect(yield* jobs.pendingBackground).toMatchObject([{ status: "running", recovery }])

    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const drains: Session.ID[] = []
    const context = yield* buildExecution(scope, ({ sessionID }) => Effect.sync(() => void drains.push(sessionID)))
    const execution = Context.get(context, SessionExecution.Service)
    const waiter = yield* execution.awaitPrepared(child).pipe(Effect.forkChild({ startImmediately: true }))
    expect(waiter.pollUnsafe()).toBeUndefined()
    yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
    yield* TestClock.adjust(0)
    expect(drains).toEqual([])
    expect(yield* ownership.read(parent)).toEqual(completed)
    expect((yield* store.get(parent))?.revert).toEqual(revert)
    expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
    expect(waiter.pollUnsafe()).toBeDefined()
    yield* Fiber.join(waiter)
  }),
)

it.effect("PASS1 startup gates a recoverable child before its safe repair", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const parent = Session.ID.make("ses_pass1_gate_parent")
    const child = Session.ID.make("ses_pass1_gate_child")
    yield* seedSessions(database, [parent])
    yield* seedPreparedChild(parent, child)
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const context = yield* buildExecution(
      scope,
      () => Effect.void,
      undefined,
      undefined,
      undefined,
      undefined,
      () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    )
    const execution = Context.get(context, SessionExecution.Service)
    const waiter = yield* execution.awaitPrepared(child).pipe(Effect.forkChild({ startImmediately: true }))
    expect(waiter.pollUnsafe()).toBeUndefined()
    const recovery = yield* execution.recover(child).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(entered)
    expect(waiter.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(recovery)
    yield* Fiber.join(waiter)
  }),
)

for (const change of ["archive", "placement", "successor"] as const)
  it.effect(`PASS1 post-authorize ${change} status failure releases only its own fence and opens admission`, () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const id = Session.ID.make("ses_pass1_authorize_failure")
      yield* seedSessions(database, [id], { time_suspended: 1 })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      let dispatches = 0
      const context = yield* buildExecution(scope, () =>
        Effect.sync(() => {
          dispatches++
        }),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const session = yield* database.db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, id))
        .get()
        .pipe(Effect.orDie)
      if (!session) return yield* Effect.die("Missing Session")
      const inputScope = {
        sessionID: id,
        projectID: session.project_id,
        directory: AbsolutePath.make(session.directory),
      }
      const status = yield* execution.recoveryStatus(inputScope)
      if (!status.executionID || !status.lineage) return yield* Effect.die("Missing recovery identity")
      yield* database.db
        .run(
          sql.raw(`CREATE TRIGGER pass1_change_after_consent AFTER INSERT ON session_recovery_decision
      BEGIN UPDATE session_v2 SET ${change === "placement" ? "directory = '/changed'" : "time_archived = 1"} WHERE id = '${id}';
      ${change === "successor" ? `UPDATE session_execution SET owner = 'successor-owner', fence = fence + 1 WHERE session_id = '${id}';` : ""} END`),
        )
        .pipe(Effect.orDie)
      const waiter = yield* execution.awaitPrepared(id).pipe(Effect.forkChild({ startImmediately: true }))
      const result = yield* execution
        .continueRecovery({
          scope: inputScope,
          executionID: status.executionID,
          lineage: status.lineage,
          fence: status.fence,
          state: "parked",
          acknowledgeUncertainEffects: true,
          reason: "Controlled archive race",
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      const row = yield* database.db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, id))
        .get()
        .pipe(Effect.orDie)
      expect(row).toMatchObject({
        state: change === "successor" ? "active" : "parked",
        fence: status.fence + (change === "successor" ? 2 : 1),
        desired_active: true,
      })
      if (change === "successor") expect(row?.owner).toBe("successor-owner")
      expect(waiter.pollUnsafe()).toBeDefined()
      yield* Fiber.join(waiter)
      expect(dispatches).toBe(0)
      expect(yield* execution.isActive(id)).toBe(false)
    }),
  )

function buildExecution(
  scope: Scope.Closeable,
  drain: (
    input: Parameters<SessionRunner.Interface["drain"]>[0],
  ) => Effect.Effect<void | SessionRunner.DrainResult, SessionRunner.RunError, SessionInbox.Service>,
  options?: SessionRestart.Options,
  overrideJobs?: Job.Interface,
  shell?: Shell.Interface,
  // Extra Location services, such as those a recovered video job continues with.
  extra?: Layer.Layer<never>,
  prepare: (input: Parameters<SessionRunner.Interface["drain"]>[0]) => Effect.Effect<void> = () => Effect.void,
  restart?: {
    // Defaults to full_codemode on, as the locations that save durable data run.
    readonly flagOverrides?: string
  },
) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const jobs = overrideJobs ?? (yield* Job.Service)
    const sessions = yield* Session.Service
    const inbox = yield* SessionInbox.Service
    const queue = yield* SessionQueueRuntime.Service
    const sessionLayer = Layer.effect(
      Session.Service,
      Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        return Session.Service.of({
          ...sessions,
          synthetic: (input) =>
            sessions
              .synthetic({ ...input, resume: false })
              .pipe(Effect.tap(() => (input.resume === false ? Effect.void : execution.wake(input.sessionID)))),
        })
      }),
    )
    const runner = Layer.succeed(
      SessionRunner.Service,
      SessionRunner.Service.of({
        drain: (input) =>
          (input.execution?.prepare(prepare(input)) ?? Effect.void).pipe(
            Effect.andThen(input.execution?.ready ?? Effect.void),
            Effect.andThen(drain(input)),
            Effect.provideService(SessionInbox.Service, inbox),
            Effect.map((result) => result && result._tag === "Complete" ? result : SessionRunner.DrainResult.Complete()),
          ),
      }),
    )
    const locations = Layer.effect(
      LocationServiceMap.Service,
      makeLocationServiceMap(
        () =>
          // The local execution test only needs the Session runner (and the Shell, if given) from the Location graph.
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
          Layer.mergeAll(
            runner,
            Flag.testLayer([], { overrides: restart?.flagOverrides ?? "full_codemode" }),
            shell ? Layer.succeed(Shell.Service, shell) : Layer.empty,
            extra ?? Layer.empty,
          ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      ),
    )
    return yield* Layer.buildWithScope(
      SessionRestart.layer(options).pipe(
        Layer.provideMerge(sessionLayer),
        Layer.provideMerge(Layer.fresh(SessionExecution.layer)),
        Layer.provide(Layer.succeed(SessionQueueRuntime.Service, queue)),
        Layer.provide(Layer.succeed(Database.Service, database)),
        Layer.provide(Layer.succeed(Bus.Service, bus)),
        Layer.provide(Layer.succeed(SessionStore.Service, store)),
        Layer.provide(Layer.succeed(Job.Service, jobs)),
        Layer.provide(
          Layer.succeed(
            Shell.Daemon,
            Shell.Daemon.of({
              at: () => Effect.die("the harness has no daemon registry"),
              watch: (effect) => effect.pipe(Effect.ignore, Effect.forkIn(scope), Effect.asVoid),
              handoffPrepared: () => false,
            }),
          ),
        ),
        Layer.provide(Layer.succeed(SessionInbox.Service, inbox)),
        // Do not reuse the outer harness's selector with its already-captured Location map.
        Layer.provide(
          AppNodeBuilder.build(Instance.node, [
            LocationServiceMap.node.replace(locations),
            Config.node.replace(Config.testLayer([])),
            Watcher.node.replace(Watcher.configured({ enabled: false })),
            offlineModels,
          ]).pipe(Layer.fresh),
        ),
      ),
      scope,
    )
  })
}

/** Records a shell call the model made that is still running, as a killed server leaves it. */
function seedShellCall(bus: Bus.Interface, sessionID: Session.ID, callID: string) {
  return Effect.gen(function* () {
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
      started: 0,
    })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID, id: callID, name: "shell" })
    yield* bus.publish(SessionEvent.Tool.Called, {
      sessionID,
      assistantMessageID,
      id: callID,
      input: { command: "work" },
      executed: false,
    })
    return assistantMessageID
  })
}

/** Records a running tool call, with the durable data a previous server saved on its part when given. */
function seedToolCall(bus: Bus.Interface, sessionID: Session.ID, callID: string, name: string, data?: Schema.Json) {
  return Effect.gen(function* () {
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("build"),
      model: { id: ID.make("fake-model"), providerID: Provider.ID.make("fake") },
      started: 0,
    })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID, id: callID, name })
    yield* bus.publish(SessionEvent.Tool.Called, {
      sessionID,
      assistantMessageID,
      id: callID,
      input: {},
      executed: false,
    })
    if (data !== undefined)
      yield* bus.publish(SessionEvent.Tool.Durable, { sessionID, assistantMessageID, id: callID, data })
    return { assistantMessageID, callID }
  })
}

function shellCallState(store: SessionStore.Interface, sessionID: Session.ID) {
  return store.context(sessionID).pipe(
    Effect.map((messages) =>
      messages.flatMap((message) =>
        message.type === "assistant"
          ? message.content.flatMap((part) => (part.type === "tool" ? [part.state] : []))
          : [],
      ),
    ),
    Effect.map((states) => states[0]),
  )
}

function shellNotices(store: SessionStore.Interface, sessionID: Session.ID) {
  return store
    .context(sessionID)
    .pipe(
      Effect.map((messages) =>
        messages.filter((message) => message.type === "synthetic" && message.metadata?.source === "shell"),
      ),
    )
}
