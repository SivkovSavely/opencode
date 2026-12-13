export * as SessionExecution from "./execution.js"
import { ManagedCommand } from "../managed-command.js"

import { setImmediate } from "node:timers/promises"
import { and, eq } from "drizzle-orm"
import { Cause, Clock, Context, Deferred, Effect, Exit, FiberSet, Layer, Semaphore } from "effect"
import { Bus } from "../bus.js"
import { CodeModeJob } from "../codemode/job.js"
import { Database } from "../database/database.js"
import { SessionHandoff } from "./handoff.js"
import { CooperativePause } from "./cooperative-pause.js"
import { HandoffAction, HandoffMember, HandoffRequest } from "./handoff.sql.js"
import type { RecoveryReceipt, RecoveryRequest } from "@opencode/schema/session-handoff"
import { Job } from "../job.js"
import { Instance } from "../instance/service.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { SessionEvent } from "./event.js"
import { SessionInbox } from "./inbox.js"
import { SubagentReport } from "./execution/subagent-report.js"
import { SessionRunCoordinator } from "./run-coordinator.js"
import { SessionQueueRuntime } from "./queue-runtime.js"
import { SessionRunner } from "./runner/index.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { SessionSynthetic } from "./synthetic.js"
import { SessionWatch } from "./watch.js"
import { SessionWatchDelivery } from "./watch-delivery.js"
import { AfterCommit } from "../database/after-commit.js"
import { LocationServiceMap } from "../location-service-map.js"
import { LocationReload } from "../location-reload.js"
import { toSessionError } from "./to-session-error.js"
import { SessionExecutionStore } from "./execution/store.js"
import { RecoveryTrace } from "./execution/recovery-trace.js"
import { StepFailedError } from "./error.js"
import { SessionChild } from "./child.js"
import { SubagentCompletion } from "./subagent-completion.js"
import { SessionMessage } from "./message.js"
import { SessionRecovery } from "@opencode/schema/session-recovery"
import { ExecutionRecovery } from "./execution/recovery.js"
import { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { HangDiagnostics } from "../hang-diagnostics.js"
import { RootRetirementError, RuntimeDrainingError, SessionRetirement } from "./retirement.js"
import { RetirementCoverage } from "./retirement-coverage.js"
import { ManagedTask } from "./managed-task.js"

type RecoveryRepair = (sessionID: SessionSchema.ID, guard: Effect.Effect<void>) => Effect.Effect<void>

export interface Startup {
  readonly claimed: Deferred.Deferred<boolean>
  readonly prepared: Effect.Effect<void>
  readonly resume: Effect.Effect<void>
}

export interface Interface {
  readonly startupTrace?: Effect.Success<ReturnType<typeof RecoveryTrace.make>>
  /** Capture local ownership under SQL; the returned cleanup joins only after commit. */
  readonly captureCleanup: (
    sessionIDs: readonly SessionSchema.ID[],
    options?: { readonly keepLinks?: boolean },
  ) => Effect.Effect<Effect.Effect<void>>
  /** Commits the permanent barrier before scheduling local cancellation; never joins cleanup. */
  readonly retire: (rootID: SessionSchema.ID) => Effect.Effect<SessionRetirement.Result, RootRetirementError>
  readonly runtimeStatus: Effect.Effect<RuntimeLifecycle.Status>
  readonly reload: (rebuild: Effect.Effect<void, Instance.Error>) => Effect.Effect<boolean, Instance.Error>
  readonly activity: LocationReload.Interface["activity"]
  /** Listener owners enable controls only when they consume awaitRuntimeStop. */
  readonly configureRuntime: (restartSupported: boolean) => Effect.Effect<void>
  readonly requestRuntime: (action: RuntimeLifecycle.Action) => Effect.Effect<RuntimeLifecycle.Status, StepFailedError>
  readonly awaitRuntimeStop: Effect.Effect<void>
  readonly pauseHandoff: (
    sessionID: SessionSchema.ID,
    input: SessionHandoff.PauseRequest,
  ) => Effect.Effect<SessionHandoff.CooperativePauseReceipt, SessionHandoff.Error | RuntimeDrainingError>
  readonly resumeHandoff: (
    sessionID: SessionSchema.ID,
    input: SessionHandoff.ResumeRequest,
  ) => Effect.Effect<SessionHandoff.CooperativeResumeReceipt, SessionHandoff.Error | RuntimeDrainingError>
  readonly recoverHandoff: (
    sessionID: SessionSchema.ID,
    input: RecoveryRequest,
  ) => Effect.Effect<RecoveryReceipt, SessionHandoff.Error | RuntimeDrainingError>
  readonly recoveryStatus: (
    scope: SessionRecovery.Scope,
  ) => Effect.Effect<SessionRecovery.Status, ExecutionRecovery.Error | RuntimeDrainingError>
  readonly continueRecovery: (
    input: SessionRecovery.Continue,
  ) => Effect.Effect<SessionRecovery.Status, ExecutionRecovery.Error | RuntimeDrainingError>
  readonly awaitPrepared: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly prepareRecovery: Effect.Effect<ReadonlyArray<SessionSchema.ID>>
  readonly canRepair: (sessionID: SessionSchema.ID, notice?: "shell" | "report") => Effect.Effect<boolean>
  readonly discardWorker: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly adoptWorker: (
    sessionID: SessionSchema.ID,
    repair: RecoveryRepair,
    prepare: RecoveryRepair,
  ) => Effect.Effect<void>
  readonly deferRecovery: (reason?: string, only?: ReadonlySet<SessionSchema.ID>) => Effect.Effect<void>
  readonly recover: (
    sessionID: SessionSchema.ID,
    repair?: RecoveryRepair,
    startup?: Startup,
  ) => Effect.Effect<void, SessionRunner.RunError>
  readonly notify: (
    sessionID: SessionSchema.ID,
    messageID: SessionMessage.ID,
    guard?: Effect.Effect<boolean>,
    notifications?: Semaphore.Semaphore,
    authorize?: Effect.Effect<boolean>,
  ) => Effect.Effect<boolean, SessionRunner.RunError>
  readonly deliverWatches?: Effect.Effect<void>
  readonly recoverChild: (
    promptID: SessionMessage.ID,
    repair?: RecoveryRepair,
    startup?: Startup,
  ) => Effect.Effect<boolean, SessionRunner.RunError>
  /** Snapshots active execution owned by this process. */
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  readonly controlGeneration: (sessionID: SessionSchema.ID) => Effect.Effect<string | undefined>
  readonly controlCancel: (sessionID: SessionSchema.ID, generation: string) => Effect.Effect<boolean>
  /** Checks process-local ownership, including interruption cleanup and terminal settlement. */
  readonly isActive: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  readonly live?: (sessionID: SessionSchema.ID) => Effect.Effect<SessionMessage.Selection | undefined>
  readonly steer?: (sessionID: SessionSchema.ID, seq: number) => void
  readonly withAdmission: SessionRunCoordinator.Coordinator<SessionSchema.ID, SessionRunner.RunError>["withAdmission"]
  /**
   * Starts execution while idle or joins the active execution. `continued` picks up a turn a
   * restart interrupted, so queued prompts keep waiting until that turn ends.
   */
  readonly resume: (
    sessionID: SessionSchema.ID,
    options?: { readonly continued?: boolean; readonly initialPrompt?: SessionMessage.ID },
  ) => Effect.Effect<void, SessionRunner.RunError>
  /** Registers newly recorded work. Repeated wakeups may coalesce. */
  readonly wake: (sessionID: SessionSchema.ID, user?: boolean) => Effect.Effect<void>
  /** Releases only the matching locally owned scheduled model retry; never admits work. */
  readonly retryNow: (sessionID: SessionSchema.ID, retry: { attempt: number; at: number }) => Effect.Effect<boolean>
  /**
   * Interrupt active work owned by this process. Idle interruption is a no-op. Resolves once
   * the interruption is accepted; cleanup settles asynchronously in the execution fiber.
   * Returns whether an active execution was interrupted. Compose with `awaitIdle` when
   * settlement matters.
   */
  readonly interrupt: (
    sessionID: SessionSchema.ID,
    options?: {
      readonly resume?: boolean
      /** SQL-only receipt transfer, in the same transaction as the fence cancellation. */
      readonly retainDelete?: (pendingPrompt?: SessionMessage.ID) => Effect.Effect<boolean>
    },
  ) => Effect.Effect<boolean>
  /** Resolves once this process owns no active execution for the Session. Returns immediately when idle and never starts work. */
  readonly awaitIdle: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

/** Routes execution from a Session ID to its selected instance's runner. */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionExecution") {}

type InterruptReason = "user" | "shutdown"
type OpeningClaim = { permit?: SessionExecutionStore.Permit; stopped?: true }

export function terminal(exit: Exit.Exit<void, SessionRunner.RunError>, reason?: InterruptReason) {
  if (Exit.isSuccess(exit)) return { type: "succeeded" as const }
  if (Cause.hasInterrupts(exit.cause)) return { type: "interrupted" as const, reason: reason ?? "shutdown" }
  return { type: "failed" as const, error: toSessionError(Cause.squash(exit.cause)) }
}

/** Process-local execution: drains run in this process using the selected instance. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const instances = yield* Instance.Service
    const bus = yield* Bus.Service
    const jobs = yield* Job.Service
    const inbox = yield* SessionInbox.Service
    const scope = yield* Effect.scope
    const queue = yield* SessionQueueRuntime.Service
    const database = yield* Database.Service
    const db = database.db
    const held = (id: SessionSchema.ID) =>
      SessionHandoff.held(id).pipe(Effect.provideService(Database.Service, database))
    const startupTrace = yield* RecoveryTrace.make()
    const ownership = yield* SessionExecutionStore.make(db).pipe(startupTrace.track("bootstrap"))
    const managedRuns = new Map<SessionSchema.ID, object>()
    const evidence = (
      kind: string,
      permit: SessionExecutionStore.Permit,
      fields: Parameters<typeof HangDiagnostics.diagnostics.mark>[1] = {},
    ) => {
      if (!HangDiagnostics.diagnostics.enabled) return
      HangDiagnostics.diagnostics.mark(kind, {
        ...fields,
        sessionID: permit.session_id,
        executionID: permit.id,
        instance: permit.owner,
        lineage: permit.lineage,
        fence: permit.fence,
      })
    }
    let phase: RuntimeLifecycle.Status["phase"] = "running"
    let action: RuntimeLifecycle.Action | undefined
    let available = false
    let restartSupported = false
    if (HangDiagnostics.diagnostics.enabled) {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          HangDiagnostics.diagnostics.mark("runtime.scope.closed", {
            phase,
            action,
            instance: ownership.owner,
            lineage: ownership.lineage,
          }),
        ),
      )
      HangDiagnostics.diagnostics.mark("runtime.phase", {
        phase,
        instance: ownership.owner,
        lineage: ownership.lineage,
      })
    }
    const draining = Deferred.makeUnsafe<void>()
    const stopped = Deferred.makeUnsafe<void>()
    const failedSettlements = new Set<SessionSchema.ID>()
    const forkRuntime = yield* FiberSet.makeRuntime<never, void, never>()
    const lifecycleLock = yield* Semaphore.make(1)
    const shared = yield* Effect.serviceOption(LocationReload.Service)
    const reload = shared._tag === "Some" ? shared.value : LocationReload.make()
    const workerTransfer = yield* Semaphore.make(1)
    const checkpoint = Effect.suspend(() => (phase === "running" ? Effect.void : Effect.interrupt))
    const wait = (milliseconds: number) =>
      Effect.raceFirst(Effect.sleep(milliseconds), Deferred.await(draining)).pipe(Effect.andThen(checkpoint))
    const requireRunning = Effect.suspend(() =>
      phase === "running"
        ? Effect.void
        : Effect.fail(
            new StepFailedError({
              error: { type: "runtime.draining", message: "Runtime execution admission is closed for safe drain" },
            }),
          ),
    )
    const recoveryControl = yield* ExecutionRecovery.make(db, ownership)
    const children = yield* SessionChild.make(db, store, bus)
    const childPrompts = new Map<SessionSchema.ID, SessionMessage.ID>()
    const notices = new Map<
      SessionSchema.ID,
      OpeningClaim & { id: SessionMessage.ID; guard?: Effect.Effect<boolean> }
    >()
    const noticeLocks = new Map<SessionSchema.ID, ReturnType<typeof Semaphore.makeUnsafe>>()
    const noticeUnavailable = Symbol("Exact notification cannot start")
    const dependencyError = (message: string, deferred = false) =>
      new StepFailedError({
        error: {
          type: deferred ? "execution.dependency-deferred" : "execution.dependency",
          message,
        },
      })
    const checkCycles = (
      id: SessionSchema.ID,
      path: ReadonlySet<SessionSchema.ID> = new Set(),
    ): Effect.Effect<void, SessionRunner.RunError> =>
      Effect.gen(function* () {
        if (path.has(id)) return yield* dependencyError("Foreground child dependency cycle; automatic recovery stopped")
        const next = new Set([...path, id])
        for (const link of yield* children.waiting(id))
          if (link.mode === "foreground") yield* checkCycles(link.child_id, next)
      })
    const permits = new Map<SessionSchema.ID, SessionExecutionStore.Permit>()
    const selections = new WeakMap<SessionExecutionStore.Permit, SessionMessage.Selection>()
    const steers = new WeakMap<SessionExecutionStore.Permit, Set<number>>()
    const openingClaims = new Map<SessionSchema.ID, OpeningClaim>()
    const retries = new Map<
      SessionSchema.ID,
      { permit: SessionExecutionStore.Permit; attempt: number; at: number; wake: Deferred.Deferred<void> }
    >()
    const pendingStarts = new Map<SessionSchema.ID, SessionExecutionStore.Record>()
    const recovering = new Set<SessionSchema.ID>()
    const guarded = new Set<SessionExecutionStore.Permit>()
    const paused = new Map<SessionSchema.ID, SessionExecutionStore.Permit>()
    const resumed = new WeakSet<SessionExecutionStore.Permit>()
    const continuation = new WeakMap<SessionExecutionStore.Permit, SessionRunner.Position>()
    const cancelPermit = Effect.fnUntraced(function* (permit: SessionExecutionStore.Permit) {
      const slot = yield* CooperativePause.read(db, permit.session_id)
      if (!CooperativePause.active(slot) || slot?.execution_id !== permit.id) return yield* ownership.cancel(permit)
      yield* SessionHandoff.abortPause(permit.session_id, permit).pipe(
        Effect.provideService(Database.Service, database),
      )
      const row = yield* ownership.read(permit.session_id)
      return !!row && isRetiredRevocation(permit, row)
    })
    const completedRecovery = new Set<SessionSchema.ID>()
    const linkedPeriods = new Set<SessionSchema.ID>()
    const linkedStarts = new Map<SessionSchema.ID, SessionMessage.ID>()
    const initialPrompts = new Map<SessionSchema.ID, SessionMessage.ID>()
    const repairs = new Map<SessionSchema.ID, RecoveryRepair>()
    const adopted = new Map<SessionSchema.ID, RecoveryRepair>()
    const wakeThrough = new Map<SessionSchema.ID, number>()
    const gates = new Map<SessionSchema.ID, Deferred.Deferred<void>>()
    const startups = new Map<SessionSchema.ID, Startup>()
    for (const id of yield* ownership.roots(true).pipe(startupTrace.track("gates"))) {
      if (yield* held(id)) continue
      gates.set(id, Deferred.makeUnsafe<void>())
      if (gates.size % 128 === 0) yield* Effect.promise(() => setImmediate())
    }
    const workers = yield* Semaphore.make(2)
    const openGate = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const gate = gates.get(sessionID)
        if (gate) yield* Deferred.succeed(gate, undefined)
        gates.delete(sessionID)
      })
    yield* Effect.addFinalizer(() => Effect.forEach([...gates.keys()], openGate, { discard: true }))
    const awaitPrepared = (sessionID: SessionSchema.ID) =>
      Effect.suspend(() => {
        const gate = gates.get(sessionID)
        return gate ? Deferred.await(gate) : Effect.void
      })
    const admitRuntime = (sessionID: SessionSchema.ID, initialPrompt?: SessionMessage.ID) =>
      SessionRetirement.assertOpen(db, sessionID).pipe(
        Effect.andThen(requireRunning),
        Effect.andThen(
          Effect.raceFirst(awaitPrepared(sessionID), Deferred.await(draining).pipe(Effect.andThen(requireRunning))),
        ),
        Effect.andThen(requireRunning),
        Effect.andThen(SessionRetirement.assertOpen(db, sessionID)),
        Effect.andThen(held(sessionID)),
        Effect.flatMap((blocked) => (blocked && !initialPrompt ? Effect.fail(lost()) : Effect.succeed(blocked))),
      )
    const releaseChildGates = (
      sessionID: SessionSchema.ID,
      seen = new Set<SessionSchema.ID>(),
      terminalOnly = false,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (seen.has(sessionID)) return
        seen.add(sessionID)
        for (const link of yield* children.links(sessionID)) {
          if (yield* coordinator.isActive(link.child_id)) continue
          if (terminalOnly && (!(yield* children.validate(link)) || !(yield* children.result(link)))) continue
          yield* openGate(link.child_id)
          yield* releaseChildGates(link.child_id, seen, terminalOnly)
        }
      })
    const lost = () =>
      new StepFailedError({
        error: {
          type: "execution.ownership",
          message: "Execution ownership or active intent changed; continuation was refused",
        },
      })
    const requireOwned = (permit: SessionExecutionStore.Permit) =>
      ownership.valid(permit).pipe(
        Effect.flatMap((valid) => {
          if (valid) return Effect.void
          evidence("execution.fence.rejected", permit)
          return lost()
        }),
        Effect.andThen(
          ManagedTask.running(managedRuns.get(permit.session_id), ManagedTask.assertRun(db, permit.session_id)),
        ),
      )
    const reportLifecycle = <A>(sessionID: SessionSchema.ID, effect: Effect.Effect<A>) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to publish Session execution lifecycle", cause).pipe(
                Effect.annotateLogs({ sessionID }),
              ),
        ),
        Effect.asVoid,
      )
    // Write-ahead claim: starting records the durable intent that a turn is in flight, in the same
    // transaction as the started event. Terminals release it — except shutdown interruption, which
    // preserves the claim so the next server start resumes the turn. A claim that survives with no
    // terminal is the signature of a process that died without teardown (crash, SIGKILL, eviction);
    // recovery is a property of the database, never of a shutdown hook that may not run.
    // The report coordinator is built first so the run coordinator's hooks can use it, while its
    // wake and draining dependencies bind late to the coordinator the hooks belong to.
    const holder: {
      coordinator?: SessionRunCoordinator.Coordinator<SessionSchema.ID, SessionRunner.RunError, InterruptReason>
    } = {}
    const wake = (sessionID: SessionSchema.ID) =>
      Effect.suspend(() =>
        phase === "running" && holder.coordinator && !gates.has(sessionID)
          ? holder.coordinator.wake(sessionID)
          : Effect.void,
      )
    const background = CodeModeJob.make(jobs, SessionSynthetic.make(store, inbox, wake), scope)
    const subagentReport = SubagentReport.make({
      store,
      jobs,
      inbox,
      wake: (sessionID, exact) => {
        if (!exact) return wake(sessionID)
        // A recovered child's answer is not permission to run the parent's backlog.
        // Never join the parent from its child's settlement hook.
        return awaitPrepared(sessionID).pipe(
          Effect.andThen(service.notify(sessionID, exact, children.notificationAncestry(sessionID))),
          Effect.ignoreCause({ log: "Warn", message: "Failed to wake parent for isolated subagent report" }),
          Effect.forkIn(scope),
          Effect.asVoid,
        )
      },
      draining: Effect.suspend<ReadonlySet<SessionSchema.ID>, never, never>(() =>
        holder.coordinator ? holder.coordinator.draining : Effect.succeed(new Set<SessionSchema.ID>()),
      ),
    })
    const trackLinkedPeriod = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, starting = false) {
      if (linkedPeriods.has(sessionID)) return
      if (childPrompts.has(sessionID)) {
        linkedPeriods.add(sessionID)
        return
      }
      const active = yield* jobs.linkedSubagents(sessionID)
      for (const recovery of active) {
        if (!recovery.promptID) continue
        const link = yield* children.read(recovery.promptID)
        if (!link || link.cancelled || !link.current || !children.matches(link, recovery)) continue
        linkedPeriods.add(sessionID)
        // A Job arriving later may own a follow-up, but not a stop before this period's first delivery.
        if (starting && active.length === 1 && (yield* children.validate(link, true)))
          linkedStarts.set(sessionID, link.prompt_id)
      }
    })
    const retiredSettlement = Symbol("Retired execution settlement")
    const isRetiredRevocation = (permit: SessionExecutionStore.Permit, current: SessionExecutionStore.Record) =>
      current.owner === permit.owner &&
      current.id === permit.id &&
      current.fence === permit.fence + 1 &&
      current.state === "cancelled" &&
      !current.desired_active
    const capture = Effect.fnUntraced(function* (
      permit: SessionExecutionStore.Permit,
      event: "completed" | "failed" | "cancelled",
    ) {
      const source = { sessionID: permit.session_id, executionID: permit.id }
      yield* SessionWatch.capture(db, { ...source, event }).pipe(Effect.orDie)
      yield* SessionWatch.capture(db, { ...source, event: "idle" }).pipe(Effect.orDie)
    })
    const cancelBeforeStart = (record: SessionExecutionStore.Record): Effect.Effect<boolean> =>
      db
        .transaction(
          () =>
            Effect.gen(function* () {
              if (!(yield* ownership.cancelBeforeStart(record))) return false
              yield* capture(record, "cancelled")
              yield* AfterCommit.add(deliverWatches)
              return true
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    const settleOnCommit = (permit: SessionExecutionStore.Permit, state: SessionExecutionStore.Record["state"]) => ({
      commit: () =>
        Effect.gen(function* () {
          if (!(yield* ownership.settle(permit, state))) {
            evidence("execution.settlement.rejected", permit)
            const current = yield* ownership.read(permit.session_id)
            if (
              current &&
              isRetiredRevocation(permit, current) &&
              (yield* SessionRetirement.blockingRoot(db, permit.session_id))
            )
              // Abort the entire Bus transaction, including its stale terminal event and projections.
              return yield* Effect.die(retiredSettlement)
            return yield* Effect.die(new Error("Stale execution settlement refused"))
          }
          if (state !== "parked" && state !== "recovery_needed")
            yield* store.release(permit.session_id, wakeThrough.get(permit.session_id))
          if (state === "completed" || state === "failed" || state === "cancelled") {
            yield* SessionHandoff.finish(permit.session_id, permit).pipe(
              Effect.provideService(Database.Service, database),
            )
            yield* capture(permit, state)
          }
        }),
    })
    const runRecovery = (
      sessionID: SessionSchema.ID,
      repair?: RecoveryRepair,
      startup?: Startup,
    ): Effect.Effect<void, SessionRunner.RunError> =>
      Effect.gen(function* () {
        yield* SessionRetirement.assertOpen(db, sessionID)
        const previous = yield* ownership.read(sessionID)
        yield* checkpoint
        if (previous && !pendingStarts.has(sessionID)) pendingStarts.set(sessionID, previous)
        if (repair) repairs.set(sessionID, repair)
        if (startup) startups.set(sessionID, startup)
        startupTrace.current(sessionID)?.stage("claim", { previousFence: previous?.fence })
        recovering.add(sessionID)
        HangDiagnostics.diagnostics.mark("recovery.requested", {
          sessionID,
          instance: ownership.owner,
          lineage: ownership.lineage,
        })
        yield* coordinator.run(sessionID, false, true)
      }).pipe(startupTrace.track("candidate", sessionID))
    const drain = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      at: SessionRunner.Position,
      promotable: SessionInbox.Promotable,
    ): Effect.fn.Return<void, SessionRunner.RunError> {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      const permit = permits.get(sessionID)
      if (!permit) return yield* lost()
      yield* checkpoint
      yield* requireOwned(permit)
      if (paused.get(sessionID) === permit) return
      const recovery = recovering.has(sessionID) && !completedRecovery.has(sessionID)
      const startup = recovery ? startups.get(sessionID) : undefined
      const isolated = recovery || notices.has(sessionID)
      const trace = recovery ? startupTrace.current(sessionID) : undefined
      const repair = repairs.get(sessionID)
      if (recovery && repair) {
        yield* repair(sessionID, checkpoint.pipe(Effect.andThen(requireOwned(permit)), Effect.orDie))
        repairs.delete(sessionID)
      }
      const promptID = childPrompts.get(sessionID)
      if (promptID)
        yield* ManagedTask.running(
          managedRuns.get(sessionID),
          SessionInbox.promoteExact(
            db,
            bus,
            sessionID,
            promptID,
            requireOwned(permit).pipe(Effect.orDie, Effect.andThen(checkpoint)),
          ).pipe(Effect.provideService(SessionInbox.Service, inbox)),
        )
      trace?.stage("dependencies")
      // The ledger already interrupted Task calls. Ordinary repair could replay a child
      // or replace the interruption with a later successful result.
      const waiting = guarded.has(permit) ? [] : yield* children.waiting(sessionID)
      if (recovery || waiting.length > 0) {
        yield* checkCycles(sessionID)
        for (const link of waiting) {
          if (link.mode !== "foreground") continue
          if (yield* held(link.child_id)) return yield* dependencyError("Foreground child requires handoff", true)
          yield* checkpoint
          if (!gates.has(link.child_id)) gates.set(link.child_id, Deferred.makeUnsafe<void>())
          const repairChild = (owner?: object) =>
            Effect.gen(function* () {
              yield* requireOwned(permit)
              if (!(yield* children.validate(link)))
                return yield* dependencyError("Foreground child linkage or placement does not match")
              if (!(yield* children.result(link))) {
                const record = yield* ownership.read(link.child_id)
                if (record?.state === "recovery_needed" || record?.state === "cancelled" || record?.state === "failed")
                  return yield* dependencyError("Foreground child requires reconciliation")
                if (
                  record &&
                  (record.state === "active" || record.state === "retry_wait") &&
                  (yield* ownership.liveness(record.process)) !== "dead"
                )
                  return yield* dependencyError("Foreground child owner is live or unknown; parent deferred", true)
                if (!link.prepared) return yield* dependencyError("Child prompt preparation was not durably recorded")
                yield* requireOwned(permit)
                yield* inbox
                  .admit({
                    id: link.prompt_id,
                    sessionID: link.child_id,
                    item: { type: "user", payload: link.prepared, delivery: "steer" },
                    commit: () => requireOwned(permit).pipe(Effect.orDie, Effect.andThen(checkpoint)),
                  })
                  .pipe(Effect.orDie)
                yield* requireOwned(permit)
                yield* ownership.prepareChild(link.child_id)
                childPrompts.set(link.child_id, link.prompt_id)
                if (!owner) yield* runRecovery(link.child_id, repair, startup)
                if (owner) {
                  const credential = yield* ManagedTask.starting(owner, ManagedTask.consumeRun(db, link.child_id))
                  if (!credential) return yield* Effect.die(new Error("Managed repair run capability missing"))
                  managedRuns.set(link.child_id, credential)
                  yield* runRecovery(link.child_id, repair, startup).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        if (managedRuns.get(link.child_id) === credential) managedRuns.delete(link.child_id)
                      }),
                    ),
                  )
                }
                // A prepared descendant released our slot. Reacquire before setting up
                // another sibling or the parent, without reopening parent admission.
                if (startup) yield* startup.resume
                yield* checkpoint
                yield* requireOwned(permit)
              }
              if (!(yield* children.settle(link, requireOwned(permit).pipe(Effect.orDie))))
                return yield* dependencyError("Could not verify the result for the current foreground child prompt")
              evidence("task.settled", permit, {
                parentID: link.parent_id,
                childID: link.child_id,
                promptID: link.prompt_id,
                messageID: link.parent_message_id,
                callID: link.parent_call_id,
              })
            })
          yield* (
            (yield* ManagedTask.read(db, link.child_id))
              ? Effect.acquireUseRelease(
                  ManagedTask.repair(db, store, permit, link).pipe(
                    Effect.provideService(ManagedCommand.Current, permit),
                  ),
                  (owner) => ManagedTask.prompting(owner, repairChild(owner)),
                  (owner) =>
                    Effect.gen(function* () {
                      const cleanup = yield* captureCleanup([link.child_id], { keepLinks: true })
                      yield* cleanup
                      yield* ManagedTask.release(db, bus, owner)
                    }),
                )
              : repairChild()
          ).pipe(Effect.ensuring(openGate(link.child_id)))
        }
      }
      trace?.stage("runner")
      const prepare: SessionRunner.Execution["prepare"] = (effect) =>
        Effect.gen(function* () {
          while (true) {
            yield* requireOwned(permit)
            const previous = yield* ownership.read(sessionID)
            if (previous?.preparation_retry_at !== null && previous?.preparation_retry_at !== undefined) {
              trace?.stage("backoff")
              yield* wait(Math.max(0, previous.preparation_retry_at - (yield* Clock.currentTimeMillis)))
            }
            yield* checkpoint
            trace?.stage("permit", { attempt: (previous?.preparation_attempts ?? 0) + 1 })
            const setup = requireOwned(permit).pipe(
              Effect.andThen(checkpoint),
              Effect.andThen(() => {
                trace?.stage("prepare")
                return effect
              }),
            )
            const result = yield* Effect.exit(recovery ? workers.withPermit(setup) : setup)
            if (Exit.isSuccess(result)) {
              yield* requireOwned(permit)
              if (!(yield* ownership.prepared(permit))) return yield* lost()
              evidence("execution.prepared", permit)
              trace?.end("completed")
              yield* openGate(sessionID)
              if (startup) yield* startup.prepared
              return result.value
            }
            if (!recovery || Cause.hasInterrupts(result.cause)) return yield* Effect.failCause(result.cause)
            trace?.stage("runner", {}, "failed")
            const attempts = yield* ownership.preparationFailed(permit)
            if (attempts === undefined || attempts >= 3) return yield* Effect.failCause(result.cause)
          }
        })
      const next = continuation.get(permit)
      continuation.delete(permit)
      // The isolated drain never sweeps the inbox. Deliver only this paused action's child results.
      if (next) {
        const action = yield* db
          .select()
          .from(HandoffAction)
          .where(
            and(
              eq(HandoffAction.session_id, sessionID),
              eq(HandoffAction.execution_id, permit.id),
              eq(HandoffAction.finished, false),
            ),
          )
          .get()
          .pipe(Effect.orDie)
        if (!action) return yield* lost()
        for (const notice of yield* CooperativePause.notifications(db, action)) {
          if (!notice.pending) continue
          const guard = Effect.gen(function* () {
            yield* requireOwned(permit)
            const verified = yield* CooperativePause.notifications(db, action)
            if (!verified.some((item) => item.id === notice.id)) return yield* lost()
          }).pipe(Effect.orDie)
          const delivered = yield* SessionInbox.promoteExact(
            db,
            bus,
            sessionID,
            SessionMessage.ID.make(notice.id),
            guard,
          ).pipe(Effect.provideService(SessionInbox.Service, inbox))
          if (!delivered) return yield* lost()
        }
      }
      const result = yield* SessionRunner.Service.use((runner) =>
        runner.drain({
          sessionID,
          at: next ?? (recovery && at._tag === "Fresh" ? { ...at, forced: true } : at),
          promotable,
          interruption: () => coordinator.interruption(sessionID),
          stopReason: () => service.interrupt(sessionID).pipe(Effect.asVoid),
          execution: {
            select: (selection) => {
              if (selection) selections.set(permit, selection)
              else selections.delete(permit)
            },
            managed: Object.freeze({
              session_id: permit.session_id,
              id: permit.id,
              owner: permit.owner,
              lineage: permit.lineage,
              fence: permit.fence,
            }),
            checkpoint: checkpoint.pipe(Effect.andThen(SessionRetirement.assertOpen(db, sessionID)), Effect.orDie),
            wait: (milliseconds) =>
              Effect.suspend(() => {
                const retry = retries.get(sessionID)
                if (!retry || retry.permit !== permit)
                  return wait(milliseconds).pipe(
                    Effect.andThen(SessionRetirement.assertOpen(db, sessionID)),
                    Effect.orDie,
                  )
                evidence("retry.wait", permit, { at: retry.at, attempt: retry.attempt, phase })
                return Effect.raceFirst(wait(milliseconds), Deferred.await(retry.wake)).pipe(
                  Effect.andThen(checkpoint),
                  Effect.andThen(SessionRetirement.assertOpen(db, sessionID)),
                  Effect.orDie,
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (retries.get(sessionID) === retry) retries.delete(sessionID)
                      evidence("retry.wait.ended", permit, {
                        at: retry.at,
                        attempt: retry.attempt,
                        phase,
                        cause:
                          coordinator.interruption(sessionID) === "user"
                            ? "user"
                            : phase !== "running"
                              ? "runtime-drain"
                              : undefined,
                      })
                    }),
                  ),
                )
              }),
            recovery: isolated,
            retain: (assistantID, attemptID, callID, evidence) =>
              ownership.retain(permit, assistantID, attemptID, callID, evidence),
            valid: ownership.valid(permit),
            settlementValid: ownership.settlementValid(permit),
            guard: requireOwned(permit),
            prepare,
            ready: Effect.gen(function* () {
              yield* requireOwned(permit)
              const row = yield* ownership.read(sessionID)
              if (row?.retry_at !== null && row?.retry_at !== undefined) {
                evidence("retry.retained.wait", permit, { at: row.retry_at, phase })
                yield* wait(Math.max(0, row.retry_at - (yield* Clock.currentTimeMillis)))
                yield* requireOwned(permit)
                yield* checkpoint
                if (!(yield* ownership.retry(permit, null))) return yield* lost()
              }
            }),
            progress: ownership.progress(permit).pipe(Effect.asVoid),
            retry: (at, attempt) =>
              Effect.gen(function* () {
                if (!(yield* ownership.retry(permit, at))) return yield* lost()
                evidence(at === null ? "retry.cleared" : "retry.parked", permit, { at, attempt, phase })
                retries.delete(sessionID)
                if (at !== null && attempt !== undefined)
                  retries.set(sessionID, { permit, attempt, at, wake: Deferred.makeUnsafe<void>() })
              }),
          },
        }),
      ).pipe(
        Effect.provideServiceEffect(CodeModeJob.Current, background),
        instances.provide(session),
        (effect) => ManagedTask.running(managedRuns.get(sessionID), effect),
        Effect.tapCause(() =>
          Effect.sync(() => {
            selections.delete(permit)
          }),
        ),
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID })),
        ),
      )
      if (result._tag === "Complete" && result.type === "paused") {
        const slot = yield* CooperativePause.read(db, sessionID)
        if (slot?.state !== "paused" || slot.execution_id !== permit.id) return yield* lost()
        if (result.next) continuation.set(permit, result.next)
        paused.set(sessionID, permit)
        return
      }
      return yield* SessionRunner.DrainResult.$match(result, {
        Complete: () =>
          Effect.sync(() => {
            if (recovery) completedRecovery.add(sessionID)
            // A coalesced wake owns its own promotion scope, not the opening notice's isolation.
            notices.delete(sessionID)
          }),
        Moved: (result) =>
          ownership
            .relocate(permit)
            .pipe(Effect.flatMap((valid) => (valid ? drain(sessionID, result.at, promotable) : lost()))),
        Reloaded: (result) => drain(sessionID, result.at, promotable),
      })
    })
    const coordinator = yield* SessionRunCoordinator.make<SessionSchema.ID, SessionRunner.RunError, InterruptReason>({
      activity: reload.activity,
      started: (sessionID, claimUserIntent): Effect.Effect<void> =>
        Effect.gen(function* () {
          // Authorized recovery can be admitted before its coordinator fiber starts.
          yield* checkpoint
          // Bind before the started publication yields to SQLite so a cancel arriving during
          // that window still matches this generation.
          const before = yield* jobs.currentGeneration(sessionID)
          yield* trackLinkedPeriod(sessionID, true)
          const notice = notices.get(sessionID)
          const event = yield* notice
            ? Effect.gen(function* () {
                // A recoverable claim must never exist without the exact notification in history.
                const [event] = yield* bus.publishAll([
                  [
                    SessionEvent.Execution.Started,
                    { sessionID },
                    {
                      commit: (): Effect.Effect<void> =>
                        Effect.gen(function* () {
                          yield* checkpoint
                          const pending = yield* SessionInbox.find(db, notice.id)
                          if (pending?.sessionID !== sessionID || pending.type !== "synthetic")
                            return yield* Effect.die(noticeUnavailable)
                          if (
                            !(yield* children.retainedNotificationAllowed(sessionID, notice.id)) ||
                            (notice.guard && !(yield* notice.guard))
                          )
                            return yield* Effect.die(noticeUnavailable)
                          const row = yield* ownership.read(sessionID)
                          if (row && row.state !== "completed") return yield* Effect.die(noticeUnavailable)
                          if (yield* held(sessionID)) return yield* Effect.die(noticeUnavailable)
                          const permit = yield* ownership.begin(sessionID)
                          if (!permit) return yield* Effect.die(noticeUnavailable)
                          yield* requireOwned(permit).pipe(Effect.orDie)
                          yield* store.claim(sessionID)
                          // Stop can use this candidate before publishAll returns. Its fenced SQL
                          // update can only succeed if this transaction actually commits.
                          notice.permit = permit
                        }),
                    },
                  ],
                  [
                    SessionEvent.InboxDelivered,
                    { sessionID, inboxID: notice.id },
                    {
                      // The coordinator start hook is uninterruptible. Honor a Stop accepted before commit.
                      commit: () =>
                        Effect.suspend(() =>
                          notice.stopped || coordinator.interruption(sessionID) === "user"
                            ? Effect.die(noticeUnavailable)
                            : Effect.void,
                        ),
                    },
                  ],
                ])
                if (!notice.permit) return yield* lost().pipe(Effect.orDie)
                permits.set(sessionID, notice.permit)
                yield* queue.begin(sessionID, true)
                return event
              })
            : Effect.gen(function* () {
                const opening: OpeningClaim = {}
                const permit = yield* Effect.gen(function* () {
                  yield* coordinator.withAdmission(sessionID, () =>
                    Effect.sync(() => void openingClaims.set(sessionID, opening)),
                  )
                  const permit = yield* db
                    .transaction(() =>
                      Effect.gen(function* () {
                        yield* ManagedTask.running(managedRuns.get(sessionID), ManagedTask.assertRun(db, sessionID))
                        const existing = permits.get(sessionID)
                        if (existing && guarded.has(existing)) {
                          if (!(yield* ownership.valid(existing))) return
                        } else if (yield* held(sessionID)) {
                          // Only the original Job may make the first claim. Recheck the live parent
                          // and exact, undelivered prompt in the same writer as ownership.begin.
                          const prompt = initialPrompts.get(sessionID)
                          if (!prompt || linkedStarts.get(sessionID) !== prompt) return
                          const link = yield* children.read(prompt)
                          if (!link || link.source !== "tool" || link.child_id !== sessionID) return
                          const parent = permits.get(link.parent_id)
                          if (
                            !parent ||
                            parent.id !== link.parent_execution_id ||
                            !coordinator.isRunning(link.parent_id)
                          )
                            return
                          if (!(yield* ownership.valid(parent)) || !(yield* ownership.unclaimed(sessionID))) return
                          const member = yield* db
                            .select()
                            .from(HandoffMember)
                            .where(eq(HandoffMember.prompt_id, prompt))
                            .get()
                          if (
                            !member ||
                            member.child_id !== sessionID ||
                            member.parent_id !== link.parent_id ||
                            member.assistant_id !== link.parent_message_id ||
                            member.call_id !== link.parent_call_id ||
                            member.mode !== link.mode ||
                            member.notification_id !== link.notification_id ||
                            !(yield* children.validate(link)) ||
                            !(yield* children.validate(link, true)) ||
                            !(yield* SessionInbox.find(db, prompt))
                          )
                            return
                        }
                        if (existing) yield* claimUserIntent()
                        const permit =
                          existing ?? (yield* ownership.begin(sessionID, recovering.has(sessionID), claimUserIntent))
                        // Stop either vetoes the uncommitted claim or observes its candidate and fences it in SQL.
                        if (opening.stopped || coordinator.interruption(sessionID) === "user")
                          return yield* Effect.interrupt
                        opening.permit = permit
                        return permit
                      }),
                    )
                    .pipe(Effect.orDie)
                  if (permit) permits.set(sessionID, permit)
                  const startup = startups.get(sessionID)
                  if (startup && permit) yield* Deferred.succeed(startup.claimed, true)
                  if (permit) startupTrace.current(sessionID)?.stage("repair", { fence: permit.fence })
                  return permit
                }).pipe(Effect.ensuring(Effect.sync(() => void openingClaims.delete(sessionID))))
                if (!permit) return yield* lost().pipe(Effect.orDie)
                yield* requireOwned(permit).pipe(Effect.orDie)
                // Pause kept this fence's queue intent open. Beginning recovery would block it as failed.
                if (!resumed.delete(permit)) yield* queue.begin(sessionID, recovering.has(sessionID))
                return yield* bus.publish(
                  SessionEvent.Execution.Started,
                  { sessionID },
                  { commit: () => requireOwned(permit).pipe(Effect.andThen(store.claim(sessionID)), Effect.orDie) },
                )
              })
          const permit = permits.get(sessionID)
          if (!permit) return yield* lost().pipe(Effect.orDie)
          const bound = before?.running ? before : yield* jobs.currentGeneration(sessionID)
          if (!notice && !recovering.has(sessionID)) wakeThrough.set(sessionID, event.durable.seq)
          subagentReport.started(sessionID, {
            startedSeq: event.durable.seq,
            boundGeneration: bound?.running ? bound.generation : undefined,
            isolated: !!notice || recovering.has(sessionID),
          })
          evidence("execution.started", permit)
        }),
      drain: (sessionID, force, promotable, continued) =>
        trackLinkedPeriod(sessionID).pipe(
          Effect.andThen(
            drain(sessionID, continued ? { _tag: "Continue", step: 1 } : { _tag: "Fresh", forced: force }, promotable),
          ),
        ),
      // One terminal observation per busy period, covering every coalesced drain.
      settled: (sessionID, exit, reason) =>
        reportLifecycle(
          sessionID,
          Effect.gen(function* () {
            const permit = permits.get(sessionID)
            if (!permit) {
              const pending = pendingStarts.get(sessionID)
              if (reason === "user" && pending && (yield* cancelBeforeStart(pending))) {
                yield* cancelDescendants(sessionID)
                return
              }
              // Native Jobs may be cancelled before the coordinator publishes Started.
              // Do not release a claim or synthesize an unbound result in this path.
              if (
                reason !== "user" ||
                !(yield* jobs.isCancelled(sessionID)) ||
                !(yield* ownership.unclaimed(sessionID))
              )
                return
              const outcome = { type: "interrupted", reason: "user" } as const
              const report = yield* subagentReport.prepare(
                sessionID,
                outcome,
                () =>
                  ownership
                    .unclaimed(sessionID)
                    .pipe(
                      Effect.flatMap((ok) =>
                        ok
                          ? Effect.void
                          : Effect.die(new Error("Creation-tick report conflicts with an execution claim")),
                      ),
                    ),
                true,
              )
              yield* publishTerminal(bus, sessionID, outcome, report.commit)
              yield* report.deliver.pipe(
                Effect.ignoreCause({ log: "Error", message: "Subagent report delivery failed" }),
              )
              return
            }
            const current = yield* ownership.read(sessionID)
            const slot = yield* CooperativePause.read(db, sessionID)
            if (slot?.execution_id === permit.id && current) {
              if (slot.state === "terminal" && isRetiredRevocation(permit, current))
                return yield* queue.end(sessionID, true)
              if (slot.state === "paused" && (yield* ownership.valid(permit))) {
                // ACK ends this coordinator period, not the durable execution.
                paused.set(sessionID, permit)
                return
              }
            }
            // Retirement owns exactly one terminal revocation. A foreign/successor owner
            // still goes through the ordinary lost-fence failure path below.
            if (
              (yield* SessionRetirement.blockingRoot(db, sessionID)) &&
              (!current || isRetiredRevocation(permit, current))
            ) {
              yield* queue.end(sessionID, true)
              evidence("execution.settled", permit, { state: "cancelled", cause: "retired" })
              return
            }
            if (current?.owner !== permit.owner || current.fence !== permit.fence || current.id !== permit.id) {
              evidence("execution.settlement.rejected", permit)
              return yield* Effect.die(new Error("Execution settlement fence lost"))
            }
            const outcome = !current.desired_active
              ? { type: "interrupted" as const, reason: "user" as const }
              : terminal(exit, reason)
            if (current.state === "recovery_needed") return yield* queue.end(sessionID, outcome.type !== "succeeded")
            const state =
              outcome.type === "succeeded"
                ? "completed"
                : outcome.type === "interrupted"
                  ? outcome.reason === "shutdown"
                    ? "parked"
                    : "cancelled"
                  : outcome.error.type === "execution.dependency-deferred"
                    ? "parked"
                    : recovering.has(sessionID)
                      ? "recovery_needed"
                      : "failed"
            const { commit } = settleOnCommit(permit, state)
            const published = () =>
              evidence("execution.settled", permit, {
                state,
                outcome: outcome.type,
                cause:
                  outcome.type === "interrupted"
                    ? outcome.reason
                    : outcome.type === "failed"
                      ? outcome.error.type
                      : undefined,
              })
            if (
              (outcome.type === "interrupted" && outcome.reason === "shutdown") ||
              state === "parked" ||
              state === "recovery_needed" ||
              managedRuns.has(sessionID) ||
              linkedPeriods.has(sessionID)
            ) {
              yield* queue.end(
                sessionID,
                outcome.type !== "succeeded",
                publishTerminal(bus, sessionID, outcome, commit),
              )
              published()
              if (state !== "parked" && state !== "recovery_needed") yield* deliverWatches
              return
            }
            // Claim the Job generation before cancelling it so the settlement commit owns its outbox row.
            const settlement = yield* subagentReport.prepare(sessionID, outcome, commit)
            if (outcome.type === "interrupted") yield* jobs.cancel(sessionID)
            yield* queue.end(
              sessionID,
              outcome.type !== "succeeded",
              publishTerminal(bus, sessionID, outcome, settlement.commit),
            )
            published()
            yield* deliverWatches
            // Post-commit delivery is best effort: a retained outbox marker is recovered on the
            // next restart, and a delivery defect must not fail the settled hook.
            yield* settlement.deliver.pipe(
              Effect.ignoreCause({ log: "Error", message: "Subagent report delivery failed" }),
            )
          }).pipe(
            Effect.catchDefect((defect) => {
              if (defect !== retiredSettlement) return Effect.die(defect)
              return queue.end(sessionID, true).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    const permit = permits.get(sessionID)
                    if (permit) evidence("execution.settled", permit, { state: "cancelled", cause: "retired" })
                  }),
                ),
              )
            }),
            Effect.ensuring(
              Effect.gen(function* () {
                const permit = permits.get(sessionID)
                if (permit) guarded.delete(permit)
                permits.delete(sessionID)
                retries.delete(sessionID)
                pendingStarts.delete(sessionID)
                startups.delete(sessionID)
                recovering.delete(sessionID)
                completedRecovery.delete(sessionID)
                wakeThrough.delete(sessionID)
                linkedPeriods.delete(sessionID)
                linkedStarts.delete(sessionID)
                initialPrompts.delete(sessionID)
                repairs.delete(sessionID)
                childPrompts.delete(sessionID)
                notices.delete(sessionID)
                subagentReport.clear(sessionID)
                yield* openGate(sessionID)
                yield* releaseChildGates(sessionID, new Set(), Exit.isSuccess(exit))
              }),
            ),
            Effect.tapCause(() =>
              Effect.sync(() => {
                failedSettlements.add(sessionID)
                HangDiagnostics.diagnostics.mark("execution.settlement.failed", {
                  sessionID,
                  phase,
                  instance: ownership.owner,
                  lineage: ownership.lineage,
                })
              }),
            ),
          ),
        ),
    })
    holder.coordinator = coordinator

    yield* queue.bind(
      (sessionID, mode) =>
        admitRuntime(sessionID).pipe(Effect.andThen(coordinator.wake(sessionID, mode)), Effect.ignore),
      awaitPrepared,
    )
    const workerRecovery: Pick<Interface, "canRepair" | "discardWorker" | "adoptWorker"> = {
      canRepair: (sessionID, notice) =>
        Effect.gen(function* () {
          if (phase !== "running" || (yield* held(sessionID))) return false
          const active = yield* coordinator.isActive(sessionID)
          if (active && notice !== "report") return false
          if ((yield* ManagedTask.read(db, sessionID)) || (yield* SessionRetirement.blockingRoot(db, sessionID)))
            return false
          const session = yield* store.get(sessionID)
          if (!session) return true // Deleted owner: only the orphaned outbox remains.
          if (session.revert) return false
          const row = yield* ownership.read(sessionID)
          if (!row) return !active && (yield* ownership.unclaimed(sessionID))
          if (
            row.lineage !== ownership.lineage ||
            row.directory !== session.location.directory ||
            row.workspace_id !== (session.location.workspaceID ?? null)
          )
            return false
          // A terminal report can join the local inbox while its parent is running. It
          // does not acquire the execution, and Stop retires its wake with the permit.
          if (active) {
            const permit = permits.get(sessionID)
            return (
              !!permit &&
              row.id === permit.id &&
              row.owner === permit.owner &&
              row.fence === permit.fence &&
              row.desired_active
            )
          }
          if (!row.desired_active) return row.state === "completed"
          if (row.state === "recovery_needed") return notice === "shell"
          if (row.state === "parked") return true
          return (
            (row.state === "active" || row.state === "retry_wait") &&
            row.crash_attempts < 3 &&
            (yield* ownership.liveness(row.process)) === "dead"
          )
        }),
      discardWorker: (sessionID) =>
        Effect.gen(function* () {
          if (yield* held(sessionID)) return
          const row = yield* ownership.read(sessionID)
          if (row && (yield* cancelBeforeStart(row))) yield* openGate(sessionID)
          adopted.delete(sessionID)
        }),
      adoptWorker: (sessionID, repair, prepare) =>
        workerTransfer.withPermit(
          coordinator.withAdmission(sessionID, (active) =>
            Effect.gen(function* () {
              if (active || (yield* held(sessionID)) || !(yield* ownership.read(sessionID))?.desired_active) return
              yield* checkpoint
              // Transfer the child's in-flight work under a recovery fence, without
              // starting a turn. Only the script's wait may resume the parked child.
              yield* Effect.acquireUseRelease(
                ownership.begin(sessionID, true),
                (permit) => {
                  if (!permit) return Effect.die(lost())
                  const guard = checkpoint.pipe(Effect.andThen(requireOwned(permit)), Effect.orDie)
                  return guard.pipe(Effect.andThen(prepare(sessionID, guard)))
                },
                (permit) =>
                  permit
                    ? settleOnCommit(permit, "parked")
                        .commit()
                        .pipe(Effect.tapCause(() => Effect.sync(() => failedSettlements.add(sessionID))))
                    : Effect.void,
              )
              adopted.set(sessionID, repair)
            }),
          ),
        ),
    }
    const taskStopRequested = (link: SessionChild.Link) =>
      HangDiagnostics.diagnostics.mark("task.stop.requested", {
        parentID: link.parent_id,
        childID: link.child_id,
        promptID: link.prompt_id,
        messageID: link.parent_message_id,
        callID: link.parent_call_id,
        instance: ownership.owner,
        lineage: ownership.lineage,
      })
    const cancelDescendants = (sessionID: SessionSchema.ID, seen = new Set<SessionSchema.ID>()): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (seen.has(sessionID)) return
        const direct = seen.size === 0
        seen.add(sessionID)
        for (const link of yield* children.links(sessionID)) {
          if (!link.current || link.cancelled) continue
          // Retire the stopped parent's own receipts even if its child has since been reused.
          // For deeper descendants, retire receipts only when the child stop is also authorized.
          const retire = children.cancel(sessionID, link.prompt_id)
          if (!(yield* children.validate(link, true))) {
            if (direct) yield* retire
            continue
          }
          const message = yield* store.message(link.prompt_id)
          if (!message) {
            const exact = childPrompts.get(link.child_id) ?? linkedStarts.get(link.child_id)
            const permit = exact === link.prompt_id ? permits.get(link.child_id) : undefined
            const cancelled = yield* inbox
              .cancel({ id: link.prompt_id, sessionID: link.child_id }, () =>
                Effect.gen(function* () {
                  const current = yield* children.read(link.prompt_id)
                  if (!current?.current || current.cancelled || (permit && !(yield* ownership.cancel(permit))))
                    return yield* Effect.die(new SessionInbox.LifecycleConflict({ id: link.prompt_id }))
                  yield* retire
                }),
              )
              .pipe(
                Effect.as(true),
                Effect.catchTag("SessionInbox.LifecycleConflict", () => Effect.succeed(false)),
              )
            if (!cancelled) {
              if (direct) yield* retire
              continue
            }
            taskStopRequested(link)
            const jobID = `child:${link.child_id}:${link.prompt_id}`
            if ((yield* jobs.get(jobID))?.notificationID === link.notification_id) yield* jobs.cancel(jobID)
            if (permit) {
              yield* queue.stop(link.child_id)
              yield* coordinator.interrupt(link.child_id, "user")
              yield* cancelDescendants(link.child_id, seen)
            }
            continue
          }
          if (message.sessionID !== link.child_id || message.message.type !== "user") {
            if (direct) yield* retire
            continue
          }
          const stopped = yield* db
            .transaction(
              () =>
                Effect.gen(function* () {
                  if (!(yield* children.validate(link, true))) return
                  const record = yield* ownership.read(link.child_id)
                  if (!record || record.lineage !== ownership.lineage) return
                  const permit = permits.get(link.child_id)
                  if (permit) {
                    if (!(yield* ownership.cancel(permit))) return
                  } else if (record.state === "completed") {
                    if (!(yield* children.result(link))) return
                  } else if (!(yield* cancelBeforeStart(record))) return
                  yield* retire
                  return { local: permit !== undefined }
                }),
              { behavior: "immediate" },
            )
            .pipe(Effect.orDie)
          if (!stopped) {
            if (direct) yield* retire
            continue
          }
          taskStopRequested(link)
          if (stopped.local) {
            yield* queue.stop(link.child_id)
            yield* coordinator.interrupt(link.child_id, "user")
          }
          const jobID = `child:${link.child_id}:${link.prompt_id}`
          if ((yield* jobs.get(jobID))?.notificationID === link.notification_id) yield* jobs.cancel(jobID)
          yield* cancelDescendants(link.child_id, seen)
        }
      })
    const runtimeStatus = Effect.gen(function* () {
      const active = yield* coordinator.active
      return {
        phase,
        action,
        available,
        restartSupported,
        lineage: ownership.lineage,
        instance: ownership.owner,
        active: new Set([...active, ...failedSettlements]).size,
        parked: yield* ownership.parked,
        settlementFailures: failedSettlements.size,
      }
    })
    const captureCleanup: Interface["captureCleanup"] = (sessionIDs, options) =>
      Effect.gen(function* () {
        const commands = ManagedCommand.capture(sessionIDs)
        const stops = yield* Effect.forEach(sessionIDs, (id) => coordinator.captureStop(id, "user"))
        const capturedJobs = yield* jobs.captureSession(sessionIDs)
        return Effect.gen(function* () {
          for (const id of sessionIDs) {
            retries.delete(id)
            pendingStarts.delete(id)
            yield* openGate(id)
          }
          const exits = yield* Effect.forEach(
            [
              ...commands,
              ...stops,
              ...capturedJobs,
              ...sessionIDs.flatMap((id) => [queue.stop(id), ...(options?.keepLinks ? [] : [children.cancel(id)])]),
            ],
            Effect.exit,
            { concurrency: "unbounded" },
          )
          const failures = exits.filter(Exit.isFailure)
          for (const failure of failures) yield* Effect.logError("Prune cleanup failed", failure.cause)
          if (failures[0]) return yield* Effect.failCause(failures[0].cause)
          if (sessionIDs.some((id) => failedSettlements.has(id)))
            return yield* Effect.die(new Error("Pruned Session terminal settlement failed; cleanup remains unknown"))
        })
      })
    // Recovery may reuse an execution ID, but not its ownership fence.
    const generation = (permit: SessionExecutionStore.Permit) => `${permit.id}:${permit.owner}:${permit.fence}`
    const locations = yield* Effect.serviceOption(LocationServiceMap.Service)
    const deliverWatches: Effect.Effect<void> =
      locations._tag === "None"
        ? Effect.void
        : SessionWatchDelivery.make(
            db,
            inbox,
            scope,
            locations.value,
            (id) => phase === "running" && !gates.has(id) && !failedSettlements.has(id),
            (...args) => service.notify(...args),
          ).kick
    type Transfer = { permit: SessionExecutionStore.Permit; link?: SessionChild.Link }
    const runHandoff = (batch: Transfer[]) =>
      Effect.gen(function* () {
        for (const { permit, link } of batch) {
          const id = permit.session_id
          const ran = yield* coordinator.runWhenIdle(
            id,
            Effect.gen(function* () {
              if (permits.has(id) || !(yield* ownership.valid(permit))) return
              yield* checkpoint
              return () => {
                if (link) linkedPeriods.add(id)
                guarded.add(permit)
                permits.set(id, permit)
                recovering.add(id)
              }
            }),
          )
          const row = yield* ownership.read(id)
          if (
            !ran ||
            row?.state !== "completed" ||
            row.id !== permit.id ||
            row.owner !== permit.owner ||
            row.lineage !== permit.lineage ||
            row.fence !== permit.fence
          )
            return yield* lost()
          if (
            link &&
            (!(yield* children.validate(link, true)) || (yield* children.result(link))?.status !== "completed")
          )
            return yield* lost()
        }
        // A terminal parent is never a recovery member. Only a committed, exact
        // background notification may start a new isolated generation.
        const notices: SessionChild.Link[] = []
        for (const { link } of batch) {
          if (link?.mode !== "background") continue
          yield* checkpoint
          const result = yield* children.result(link)
          if (result?.status !== "completed" || !(yield* children.claim(link))) return yield* lost()
          const delivered = yield* children
            .deliver(
              link,
              (commit) =>
                inbox.admit({
                  id: link.notification_id,
                  sessionID: link.parent_id,
                  item: {
                    type: "synthetic",
                    delivery: "steer",
                    payload: SessionInbox.SyntheticPayload.make(SubagentCompletion.linkedPayload(link, result)),
                  },
                  commit,
                }),
              children
                .result(link)
                .pipe(Effect.map((current) => current?.status === "completed" && current.output === result.output)),
            )
            .pipe(Effect.ensuring(children.release(link)))
          if (!delivered) return yield* lost()
          yield* jobs.completeBackground(link.notification_id, link.parent_id)
          notices.push(link)
        }
        for (const link of notices) {
          yield* checkpoint
          yield* service.notify(link.parent_id, link.notification_id, children.notificationAncestry(link.parent_id))
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            for (const { permit } of batch) {
              if (permits.get(permit.session_id) !== permit) yield* ownership.settle(permit, "recovery_needed")
            }
            yield* Effect.logError("Guarded handoff stopped before batch completion", cause)
          }),
        ),
      )
    const service: Interface = Service.of({
      deliverWatches,
      startupTrace,
      ...workerRecovery,
      captureCleanup,
      retire: (rootID) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const result = yield* SessionRetirement.make(db).retire(rootID)
            for (const sessionID of result.sessionIDs) ManagedCommand.revoke(sessionID)
            for (const sessionID of result.sessionIDs) {
              retries.delete(sessionID)
              pendingStarts.delete(sessionID)
              yield* openGate(sessionID)
              yield* coordinator.interrupt(sessionID, "user")
              // Each existing owner cancels independently; a slow finalizer must not
              // hold SQL, the HTTP response, or cancellation of another member.
              for (const cleanup of [
                queue.stop(sessionID),
                jobs.cancelSession(sessionID).pipe(Effect.asVoid),
                children.cancel(sessionID),
              ])
                forkRuntime(
                  cleanup.pipe(
                    Effect.catchCause((cause) =>
                      Effect.logError("Retired Session local cleanup failed", cause).pipe(
                        Effect.annotateLogs({ sessionID }),
                      ),
                    ),
                  ),
                )
            }
            const active = yield* coordinator.active
            return {
              ...result,
              commandStatus: result.sessionIDs.some((id) => active.has(id))
                ? "draining"
                : !(yield* ManagedCommand.unresolved(db, rootID)) &&
                    (yield* RetirementCoverage.confirmedEmpty(db, rootID))
                  ? "drained"
                  : "unknown",
            }
          }),
        ),
      runtimeStatus,
      activity: reload.activity,
      reload: (rebuild) =>
        Effect.gen(function* () {
          const result = yield* lifecycleLock.withPermitsIfAvailable(1)(
            reload.exclusive(
              Effect.gen(function* () {
                if (phase !== "running" || failedSettlements.size || (yield* coordinator.active).size) return false
                if ((yield* jobs.runningBackground).length || (yield* ManagedCommand.unresolved(db))) return false
                yield* rebuild
                return true
              }),
            ),
          )
          return result._tag === "Some" && result.value._tag === "Some" && result.value.value
        }).pipe(Effect.uninterruptible),
      configureRuntime: (supported) =>
        Effect.sync(() => {
          available = true
          restartSupported = supported
          HangDiagnostics.diagnostics.mark("runtime.configured", {
            phase,
            instance: ownership.owner,
            lineage: ownership.lineage,
          })
        }),
      awaitRuntimeStop: Deferred.await(stopped),
      requestRuntime: (requested) =>
        Effect.uninterruptible(
          lifecycleLock.withPermit(
            Effect.gen(function* () {
              if (!available || (requested === "restart" && !restartSupported))
                return yield* new StepFailedError({
                  error: { type: "runtime.unavailable", message: "Requested runtime action is unavailable" },
                })
              if (phase !== "running") return yield* runtimeStatus
              phase = "draining"
              action = requested
              HangDiagnostics.diagnostics.mark("runtime.phase", {
                phase,
                action,
                instance: ownership.owner,
                lineage: ownership.lineage,
              })
              yield* Deferred.succeed(draining, undefined)
              yield* Effect.logInfo("runtime safe drain requested", {
                action,
                lineage: ownership.lineage,
                instance: ownership.owner,
              })
              forkRuntime(
                Effect.gen(function* () {
                  const active = yield* coordinator.active
                  yield* Effect.forEach(active, coordinator.awaitIdle, { concurrency: "unbounded", discard: true })
                  // Boot-time worker transfers hold a fence but have no coordinator drain to join.
                  yield* workerTransfer.withPermit(Effect.void)
                  if (failedSettlements.size > 0 || (yield* ManagedCommand.unresolved(db))) {
                    HangDiagnostics.diagnostics.mark("runtime.drain.blocked", {
                      phase,
                      action,
                      count: failedSettlements.size,
                      instance: ownership.owner,
                      lineage: ownership.lineage,
                    })
                    yield* Effect.logError("runtime drain blocked by failed execution settlement", {
                      count: failedSettlements.size,
                    })
                    return
                  }
                  phase = "quiescent"
                  HangDiagnostics.diagnostics.mark("runtime.phase", {
                    phase,
                    action,
                    instance: ownership.owner,
                    lineage: ownership.lineage,
                  })
                  yield* Effect.yieldNow
                  phase = "stopping"
                  HangDiagnostics.diagnostics.mark("runtime.phase", {
                    phase,
                    action,
                    instance: ownership.owner,
                    lineage: ownership.lineage,
                  })
                  yield* Deferred.succeed(stopped, undefined)
                }),
              )
              return yield* runtimeStatus
            }),
          ),
        ),
      recoveryStatus: recoveryControl.status,
      pauseHandoff: (sessionID, input) =>
        lifecycleLock.withPermit(
          Effect.gen(function* () {
            if (phase !== "running")
              return yield* new SessionHandoff.Error({ code: "runtime_draining", message: "Runtime is draining" })
            yield* SessionRetirement.assertOpen(db, sessionID)
            return yield* db
              .transaction(
                () =>
                  Effect.gen(function* () {
                    const receipt = yield* SessionHandoff.pause(sessionID, input).pipe(
                      Effect.provideService(Database.Service, database),
                    )
                    if (
                      receipt.state === "accepted" &&
                      (input.expected.ownerInstance !== ownership.owner || !coordinator.isRunning(sessionID))
                    )
                      return yield* new SessionHandoff.Error({
                        code: "conflict",
                        message: "Execution is not locally active",
                      })
                    return receipt
                  }),
                { behavior: "immediate" },
              )
              .pipe(Effect.catchTag("SqlError", Effect.die))
          }),
        ),
      resumeHandoff: (sessionID, input) =>
        Effect.gen(function* () {
          const slot = yield* CooperativePause.read(db, sessionID)
          if (slot?.state === "paused" && slot.request_id === input.pauseRequestID)
            yield* coordinator.awaitIdle(sessionID)
          return yield* Effect.uninterruptible(
            lifecycleLock.withPermit(
              Effect.gen(function* () {
                if (phase !== "running")
                  return yield* new SessionHandoff.Error({ code: "runtime_draining", message: "Runtime is draining" })
                yield* SessionRetirement.assertOpen(db, sessionID)
                const permit = paused.get(sessionID)
                const result = yield* db
                  .transaction(
                    () =>
                      Effect.gen(function* () {
                        const prior = yield* db
                          .select({ id: HandoffRequest.request_id })
                          .from(HandoffRequest)
                          .where(eq(HandoffRequest.request_id, input.requestID))
                          .get()
                          .pipe(Effect.orDie)
                        const receipt = yield* SessionHandoff.resumePause(sessionID, input).pipe(
                          Effect.provideService(Database.Service, database),
                        )
                        if (prior || receipt.state !== "resumed") return { receipt }
                        if (
                          !permit ||
                          permit.owner !== ownership.owner ||
                          permit.fence !== receipt.resumeFence ||
                          !(yield* ownership.valid(permit)) ||
                          (yield* coordinator.isActive(sessionID))
                        )
                          return yield* new SessionHandoff.Error({
                            code: "conflict",
                            message: "Paused execution is not locally owned",
                          })
                        return { receipt, permit }
                      }),
                    { behavior: "immediate" },
                  )
                  .pipe(Effect.catchTag("SqlError", Effect.die))
                if (result.permit) {
                  paused.delete(sessionID)
                  resumed.add(result.permit)
                  guarded.add(result.permit)
                  permits.set(sessionID, result.permit)
                  recovering.add(sessionID)
                  yield* coordinator.wake(sessionID)
                }
                return result.receipt
              }),
            ),
          )
        }),
      recoverHandoff: (sessionID, input) =>
        Effect.gen(function* () {
          if (phase !== "running")
            return yield* new SessionHandoff.Error({ code: "runtime_draining", message: "Runtime is draining" })
          yield* SessionRetirement.assertOpen(db, sessionID)
          // Host verification must not hold up an unrelated runtime drain.
          const transfer = yield* SessionHandoff.prepareRecovery(sessionID, input).pipe(
            Effect.provideService(Database.Service, database),
          )
          return yield* lifecycleLock.withPermit(
            Effect.gen(function* () {
              if (phase !== "running")
                return yield* new SessionHandoff.Error({ code: "runtime_draining", message: "Runtime is draining" })
              yield* SessionRetirement.assertOpen(db, sessionID)
              // Only the writer creating the receipt may schedule it, even after a lost response.
              const { receipt, batch } = yield* db
                .transaction(
                  () =>
                    Effect.gen(function* () {
                      const prior = yield* db
                        .select({ id: HandoffRequest.request_id })
                        .from(HandoffRequest)
                        .where(eq(HandoffRequest.request_id, input.requestID))
                        .get()
                        .pipe(Effect.orDie)
                      const receipt = yield* transfer.pipe(Effect.provideService(Database.Service, database))
                      const batch: Transfer[] = []
                      if (prior) return { receipt, batch }
                      const members = yield* db
                        .select()
                        .from(HandoffMember)
                        .where(eq(HandoffMember.queue_id, input.expected.queueID))
                        .pipe(Effect.orDie)
                      for (const member of receipt.members) {
                        const id = member.sessionID
                        const child = members.find((m) => m.child_id === id)
                        const link = child && (yield* children.read(child.prompt_id))
                        const row = yield* ownership.read(id)
                        if (
                          (id !== sessionID && (!link || link.child_id !== id)) ||
                          !row ||
                          row.id !== member.executionID ||
                          row.fence !== member.fence ||
                          row.lineage !== ownership.lineage ||
                          row.state !== "active" ||
                          !(yield* ownership.valid(row)) ||
                          permits.has(id) ||
                          (yield* coordinator.isActive(id))
                        )
                          return yield* new SessionHandoff.Error({
                            code: "conflict",
                            message: "Handoff ownership changed",
                          })
                        batch.push({ permit: row, link })
                      }
                      return { receipt, batch }
                    }),
                  { behavior: "immediate" },
                )
                .pipe(Effect.catchTag("SqlError", Effect.die))
              if (batch.length) forkRuntime(runHandoff(batch))
              return receipt
            }).pipe(Effect.uninterruptible),
          )
        }),
      continueRecovery: (input) =>
        Effect.uninterruptible(
          lifecycleLock.withPermit(
            Effect.gen(function* () {
              yield* ManagedTask.reject(db, input.scope.sessionID)
              yield* SessionRetirement.assertOpen(db, input.scope.sessionID)
              yield* requireRunning.pipe(
                Effect.mapError(
                  () => new ExecutionRecovery.Error({ code: "conflict", message: "Runtime is draining" }),
                ),
              )
              if (yield* coordinator.isActive(input.scope.sessionID))
                return yield* new ExecutionRecovery.Error({
                  code: "conflict",
                  message: "Local execution or cleanup is still active",
                })
              const permit = yield* recoveryControl.authorize(input)
              evidence("recovery.authorized", permit, { state: "admitted" })
              permits.set(input.scope.sessionID, permit)
              recovering.add(input.scope.sessionID)
              if (!gates.has(input.scope.sessionID)) gates.set(input.scope.sessionID, Deferred.makeUnsafe<void>())
              const status = yield* recoveryControl.status(input.scope).pipe(
                Effect.onExit((exit) =>
                  Exit.isSuccess(exit)
                    ? Effect.void
                    : ownership.relinquish(permit).pipe(
                        Effect.ensuring(
                          Effect.gen(function* () {
                            if (permits.get(input.scope.sessionID) !== permit) return
                            permits.delete(input.scope.sessionID)
                            recovering.delete(input.scope.sessionID)
                            yield* openGate(input.scope.sessionID)
                          }),
                        ),
                      ),
                ),
              )
              yield* coordinator.wake(input.scope.sessionID)
              return status
            }),
          ),
        ),
      awaitPrepared,
      notify: (sessionID, messageID, guard, notifications, authorize) =>
        Effect.suspend(() => {
          const lock = noticeLocks.get(sessionID) ?? Semaphore.makeUnsafe(1)
          noticeLocks.set(sessionID, lock)
          return lock.withPermit(
            Effect.gen(function* () {
              yield* ManagedTask.reject(db, sessionID)
              yield* admitRuntime(sessionID)
              // Only the head notice for this parent may occupy a startup slot.
              if (notifications)
                yield* Effect.acquireRelease(notifications.take(1), () => notifications.release(1), {
                  interruptible: true,
                })
              const ran = yield* coordinator
                .runWhenIdle(
                  sessionID,
                  Effect.gen(function* () {
                    yield* SessionRetirement.assertOpen(db, sessionID)
                    yield* requireRunning
                    const row = yield* ownership.read(sessionID)
                    if (row && row.state !== "completed") return
                    const pending = yield* SessionInbox.find(db, messageID)
                    if (!pending || pending.sessionID !== sessionID || pending.type !== "synthetic") return
                    if (guard && !(yield* guard)) return
                    // Recheck after all admission waits, outside the SQL-only start guard.
                    if (authorize && !(yield* authorize)) return
                    yield* requireRunning
                    return () => {
                      notices.set(sessionID, { id: messageID, guard })
                    }
                  }),
                )
                .pipe(
                  Effect.catchDefect((error) =>
                    error === noticeUnavailable ? Effect.succeed(false) : Effect.die(error),
                  ),
                )
              if (!ran) return false
              HangDiagnostics.diagnostics.mark("notification.parent.settled", {
                sessionID,
                messageID,
                instance: ownership.owner,
                lineage: ownership.lineage,
              })
              return true
            }).pipe(Effect.scoped),
          )
        }),
      recoverChild: (promptID, repair, startup) =>
        Effect.gen(function* () {
          yield* requireRunning
          const link = yield* children.read(promptID)
          if (!link) return false
          if ((yield* held(link.parent_id)) || (yield* held(link.child_id))) return false
          yield* ManagedTask.reject(db, link.child_id)
          if (!gates.has(link.child_id)) gates.set(link.child_id, Deferred.makeUnsafe<void>())
          return yield* Effect.gen(function* () {
            if (!link || !(yield* children.validate(link))) return false
            if (yield* children.result(link)) return true
            if (!link.prepared) return false
            const record = yield* ownership.read(link.child_id)
            if (record && ["cancelled", "recovery_needed", "failed", "completed"].includes(record.state)) return false
            if (
              record &&
              ["active", "retry_wait"].includes(record.state) &&
              (yield* ownership.liveness(record.process)) !== "dead"
            )
              return false
            yield* inbox
              .admit({
                id: link.prompt_id,
                sessionID: link.child_id,
                item: { type: "user", payload: link.prepared, delivery: "steer" },
              })
              .pipe(Effect.orDie)
            if (!(yield* children.validate(link))) return false
            yield* requireRunning
            yield* ownership.prepareChild(link.child_id)
            HangDiagnostics.diagnostics.mark("task.recovery.admitted", {
              parentID: link.parent_id,
              childID: link.child_id,
              promptID: link.prompt_id,
              messageID: link.parent_message_id,
              callID: link.parent_call_id,
            })
            childPrompts.set(link.child_id, link.prompt_id)
            yield* runRecovery(link.child_id, repair, startup)
            return (yield* children.result(link)) !== undefined
          }).pipe(Effect.ensuring(openGate(link.child_id)))
        }),
      deferRecovery: (reason, only) =>
        Effect.forEach(
          [...gates.keys()].filter((id) => !only || (only.has(id) && !recovering.has(id))),
          (sessionID) =>
            (reason === undefined
              ? Effect.void
              : held(sessionID).pipe(
                  Effect.flatMap((blocked) => (blocked ? Effect.void : ownership.defer(sessionID, reason))),
                )
            ).pipe(
              Effect.ensuring(openGate(sessionID)),
              Effect.catchCause((cause) => Effect.logError("Failed to defer Session recovery", cause)),
            ),
          { discard: true },
        ),
      prepareRecovery: Effect.gen(function* () {
        const ids = new Set(yield* ownership.roots())
        HangDiagnostics.diagnostics.mark("recovery.roots", {
          count: ids.size,
          instance: ownership.owner,
          lineage: ownership.lineage,
        })
        let scanned = 0
        for (const sessionID of yield* ownership.roots(true)) {
          if (++scanned % 32 === 0) yield* Effect.promise(() => setImmediate())
          if (yield* held(sessionID)) {
            ids.delete(sessionID)
            yield* openGate(sessionID)
            continue
          }
          const session = yield* store.get(sessionID)
          if (session?.parentID) {
            if (yield* ManagedTask.read(db, sessionID)) {
              yield* openGate(sessionID)
              continue
            }
            const link = (yield* children.links(session.parentID)).find(
              (link) => link.current && link.child_id === sessionID,
            )
            if (!link || !(yield* children.validate(link))) {
              yield* openGate(sessionID)
              continue
            }
            if (yield* children.result(link)) {
              yield* openGate(sessionID)
              continue
            }
          }
          if (!gates.has(sessionID) && !(yield* coordinator.isActive(sessionID)))
            gates.set(sessionID, Deferred.makeUnsafe<void>())
        }
        return [...ids]
      }),
      recover: (sessionID, repair, startup) =>
        Effect.gen(function* () {
          yield* ManagedTask.reject(db, sessionID)
          yield* requireRunning
          if (yield* held(sessionID)) {
            yield* openGate(sessionID)
            return yield* lost()
          }
          if (yield* coordinator.isActive(sessionID)) {
            if (startup) return
            if (!recovering.has(sessionID)) return yield* lost()
            return yield* coordinator.run(sessionID, false, true)
          }
          if (!gates.has(sessionID)) gates.set(sessionID, Deferred.makeUnsafe<void>())
          yield* runRecovery(sessionID, repair, startup)
        }),
      active: coordinator.active,
      controlGeneration: Effect.fnUntraced(function* (sessionID) {
        const permit = permits.get(sessionID)
        if (!permit || !coordinator.isRunning(sessionID) || !(yield* ownership.controllable(permit))) return
        if (permits.get(sessionID) === permit && coordinator.isRunning(sessionID)) return generation(permit)
      }),
      controlCancel: (sessionID, expected) =>
        coordinator.withAdmission(sessionID, () =>
          Effect.gen(function* () {
            const permit = permits.get(sessionID)
            if (!permit || generation(permit) !== expected || !coordinator.isRunning(sessionID)) return false
            const cancelled = yield* db
              .transaction(
                () =>
                  Effect.gen(function* () {
                    if (!(yield* ownership.controllable(permit)) || !coordinator.isRunning(sessionID)) return false
                    if (!(yield* cancelPermit(permit))) return false
                    yield* SessionStore.retireWakes(db, sessionID)
                    return true
                  }),
                { behavior: "immediate" },
              )
              .pipe(Effect.orDie)
            if (!cancelled) return false
            // Admission also fences the coordinator's handoff to a successor.
            ManagedCommand.revoke(sessionID)
            yield* coordinator.interrupt(sessionID, "user")
            yield* queue.stop(sessionID)
            yield* cancelDescendants(sessionID)
            return true
          }).pipe(Effect.uninterruptible),
        ),
      isActive: coordinator.isActive,
      steer: (sessionID, seq) => {
        const permit = permits.get(sessionID)
        if (!permit) return
        const pending = steers.get(permit) ?? new Set<number>()
        steers.set(permit, pending.add(seq))
      },
      live: Effect.fnUntraced(function* (sessionID) {
        const permit = permits.get(sessionID)
        if (!permit) return
        const latest = yield* SessionInbox.latestSelection(db, sessionID, steers.get(permit))
        if (!(yield* ownership.valid(permit))) return
        if (permits.get(sessionID) === permit && !coordinator.interruption(sessionID))
          return latest ?? selections.get(permit)
      }),
      withAdmission: coordinator.withAdmission,
      interrupt: (sessionID, options) =>
        Effect.gen(function* () {
          HangDiagnostics.diagnostics.mark("stop.requested", { sessionID, phase, cause: "user" })
          const retainDelete = options?.retainDelete
          if (retainDelete) {
            const accepted = yield* coordinator.withStarted(sessionID, (active) =>
              Effect.gen(function* () {
                if (!active) return false
                const permit = permits.get(sessionID)
                if (!permit) return yield* lost().pipe(Effect.orDie)
                const cancelled = yield* db
                  .transaction(
                    () =>
                      Effect.gen(function* () {
                        if (!(yield* cancelPermit(permit))) {
                          const record = yield* ownership.read(sessionID)
                          if (
                            record?.id !== permit.id ||
                            record.fence !== permit.fence ||
                            record.owner !== permit.owner
                          )
                            return yield* lost().pipe(Effect.orDie)
                          return false
                        }
                        yield* SessionStore.retireWakes(db, sessionID)
                        // Linked prompts never settle through the legacy child-wide reporter too.
                        if (yield* retainDelete(childPrompts.get(sessionID) ?? linkedStarts.get(sessionID)))
                          linkedPeriods.add(sessionID)
                        return true
                      }),
                    { behavior: "immediate" },
                  )
                  .pipe(Effect.orDie)
                if (cancelled) yield* coordinator.interrupt(sessionID, "user")
                return cancelled
              }).pipe(Effect.uninterruptible),
            )
            ManagedCommand.revoke(sessionID)
            yield* queue.stop(sessionID)
            if (accepted) yield* cancelDescendants(sessionID)
            HangDiagnostics.diagnostics.mark("stop.acknowledged", { sessionID, accepted, phase })
            return accepted
          }
          ManagedCommand.revoke(sessionID)
          // Queue preparation has its own local fenced claims, even while the runner is idle.
          yield* queue.stop(sessionID)
          const stopped = yield* coordinator.withAdmission(sessionID, (active) =>
            Effect.uninterruptible(
              Effect.gen(function* () {
                const opening = notices.get(sessionID) ?? openingClaims.get(sessionID)
                const permit = permits.get(sessionID) ?? opening?.permit ?? paused.get(sessionID)
                if (opening && !permit) opening.stopped = true
                const cancelled = yield* db
                  .transaction(() =>
                    Effect.gen(function* () {
                      if (permit && !(yield* cancelPermit(permit))) return false
                      if (active || permit) yield* SessionStore.retireWakes(db, sessionID)
                      return true
                    }),
                  )
                  .pipe(Effect.orDie)
                if (!cancelled) {
                  // A second Stop still supersedes local admissions queued during cleanup or settlement.
                  if (active && !(yield* coordinator.draining).has(sessionID))
                    yield* coordinator.interrupt(sessionID, "user")
                  return
                }
                if (paused.delete(sessionID)) yield* queue.end(sessionID, true)
                const interrupted = active ? yield* coordinator.interrupt(sessionID, "user") : !!permit
                return { active, permit, interrupted }
              }),
            ),
          )
          if (!stopped) return false
          if (!stopped.active && !stopped.permit) {
            if (!options?.resume) return false
            const row = yield* ownership.read(sessionID)
            if (row && row.state !== "completed") return false
          }
          if (stopped.permit) yield* cancelDescendants(sessionID)
          const { interrupted } = stopped
          HangDiagnostics.diagnostics.mark("stop.acknowledged", { sessionID, accepted: interrupted, phase })
          if (!options?.resume) return interrupted
          // Resume steering input and between-turn control work from the interrupted
          // intent. Queued next-turn prompts stay parked: a steer-scoped drain never
          // promotes them, and a control item behind a queued prompt waits its turn.
          // Interruption acknowledges before cleanup settles, so this wake usually lands
          // on the stopping execution's doorbell and starts the successor at settle.
          // Reading the inbox concurrently with the dying drain is safe: delivery consumes
          // rows inside uninterruptible publications, so a steer row is either still
          // promotable here or was fully delivered and needs no resumption.
          const next = yield* SessionInbox.boundary(db, sessionID, "control")
          if (next._tag === "Control" || next._tag === "Promote") {
            if (phase !== "running" || (yield* held(sessionID))) return interrupted
            yield* coordinator.wake(sessionID, "steer", true)
          }
          return interrupted
        }),
      resume: (sessionID, options) =>
        Effect.gen(function* () {
          const credential = yield* ManagedTask.consumeRun(db, sessionID)
          const prompt = options?.initialPrompt
          if (yield* admitRuntime(sessionID, prompt)) {
            if (!prompt || credential || options?.continued) return yield* lost()
            const ran = yield* coordinator.runWhenIdle(
              sessionID,
              Effect.gen(function* () {
                yield* requireRunning
                return () => initialPrompts.set(sessionID, prompt)
              }),
            )
            if (!ran) return yield* lost()
            return
          }
          // A restored agent() wait owns only the interrupted turn, not new user intent.
          const repair = adopted.get(sessionID)
          if (repair) {
            adopted.delete(sessionID)
            return yield* service.recover(sessionID, repair)
          }
          if (credential) managedRuns.set(sessionID, credential)
          yield* coordinator.run(sessionID, !options?.continued, options?.continued).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (credential && managedRuns.get(sessionID) === credential) managedRuns.delete(sessionID)
              }),
            ),
          )
        }),
      wake: (sessionID, user) =>
        ManagedTask.reject(db, sessionID).pipe(
          Effect.andThen(admitRuntime(sessionID)),
          Effect.andThen(
            Effect.sync(() => {
              HangDiagnostics.diagnostics.mark("execution.wake.requested", {
                sessionID,
                phase,
                cause: user ? "user" : "advisory",
              })
            }),
          ),
          Effect.andThen(coordinator.wake(sessionID, "input", user)),
          Effect.ignore,
        ),
      retryNow: Effect.fn("SessionExecution.retryNow")(function* (sessionID, input) {
        yield* ManagedTask.reject(db, sessionID)
        const retry = retries.get(sessionID)
        if (phase !== "running" || !retry || retry.attempt !== input.attempt || retry.at !== input.at) return false
        if (permits.get(sessionID) !== retry.permit || !(yield* ownership.valid(retry.permit))) return false
        const row = yield* ownership.read(sessionID)
        if (row?.state !== "retry_wait" || row.retry_at !== input.at) return false
        if (phase !== "running" || retries.get(sessionID) !== retry) return false
        const accepted = yield* Deferred.succeed(retry.wake, undefined)
        evidence("retry.wake.acknowledged", retry.permit, { attempt: input.attempt, at: input.at, accepted, phase })
        return accepted
      }),
      awaitIdle: coordinator.awaitIdle,
    })
    return service
  }),
)

/** Publishes the terminal event with the settlement's atomic commit. */
function publishTerminal(
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  outcome: ReturnType<typeof terminal>,
  commit: (seq: number) => Effect.Effect<void>,
) {
  if (outcome.type === "succeeded") return bus.publish(SessionEvent.Execution.Succeeded, { sessionID }, { commit })
  if (outcome.type === "interrupted") {
    return bus.publish(SessionEvent.Execution.Interrupted, { sessionID, reason: outcome.reason }, { commit })
  }
  return bus.publish(SessionEvent.Execution.Failed, { sessionID, error: outcome.error }, { commit })
}

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    SessionStore.node,
    Instance.node,
    Bus.node,
    Database.node,
    Job.node,
    SessionInbox.node,
    SessionQueueRuntime.node,
    LocationServiceMap.node,
    LocationReload.node,
  ],
})

/** Low-level compatibility layer for callers that only need durable Session recording. */
export const noop = () =>
  Service.of({
    captureCleanup: () => Effect.succeed(Effect.void),
    activity: (effect) => effect,
    reload: () => Effect.succeed(false),
    retire: (rootID) => Effect.fail(new RootRetirementError({ reason: "unavailable", rootID })),
    runtimeStatus: Effect.succeed({
      phase: "unavailable",
      available: false,
      restartSupported: false,
      lineage: "",
      instance: "",
      active: 0,
      parked: 0,
      settlementFailures: 0,
    }),
    configureRuntime: () => Effect.void,
    requestRuntime: () =>
      Effect.fail(
        new StepFailedError({ error: { type: "runtime.unavailable", message: "Runtime lifecycle is unavailable" } }),
      ),
    awaitRuntimeStop: Effect.never,
    pauseHandoff: () =>
      Effect.fail(new SessionHandoff.Error({ code: "conflict", message: "Execution is unavailable" })),
    resumeHandoff: () =>
      Effect.fail(new SessionHandoff.Error({ code: "conflict", message: "Execution is unavailable" })),
    recoverHandoff: () =>
      Effect.fail(new SessionHandoff.Error({ code: "conflict", message: "Execution is unavailable" })),
    recoveryStatus: () =>
      Effect.fail(new ExecutionRecovery.Error({ code: "conflict", message: "Execution is unavailable" })),
    continueRecovery: () =>
      Effect.fail(new ExecutionRecovery.Error({ code: "conflict", message: "Execution is unavailable" })),
    awaitPrepared: () => Effect.void,
    prepareRecovery: Effect.succeed([]),
    canRepair: () => Effect.succeed(false),
    discardWorker: () => Effect.void,
    adoptWorker: () => Effect.void,
    deferRecovery: () => Effect.void,
    recover: () => Effect.void,
    notify: () => Effect.succeed(false),
    recoverChild: () => Effect.succeed(false),
    active: Effect.succeed(new Set()),
    controlGeneration: () => Effect.succeed(undefined),
    controlCancel: () => Effect.succeed(false),
    isActive: () => Effect.succeed(false),
    withAdmission: (_sessionID, admit) => Effect.suspend(() => admit(false)),
    resume: () => Effect.void,
    wake: () => Effect.void,
    retryNow: () => Effect.succeed(false),
    interrupt: () => Effect.succeed(false),
    awaitIdle: () => Effect.void,
  })

export const noopLayer = Layer.succeed(Service, noop())
