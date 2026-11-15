export * as SessionExecution from "./execution.js"
import { ManagedCommand } from "../managed-command.js"

import { Cause, Clock, Context, Deferred, Effect, Exit, FiberSet, Layer, Semaphore } from "effect"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Job } from "../job.js"
import { Instance } from "../instance/service.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { SessionEvent } from "./event.js"
import { SessionRunCoordinator } from "./run-coordinator.js"
import { SessionQueueRuntime } from "./queue-runtime.js"
import { SessionRunner } from "./runner/index.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { toSessionError } from "./to-session-error.js"
import { SessionInbox } from "./inbox.js"
import { SessionExecutionStore } from "./execution/store.js"
import { StepFailedError } from "./error.js"
import { SessionChild } from "./child.js"
import { SessionMessage } from "./message.js"
import { SessionRecovery } from "@opencode/schema/session-recovery"
import { ExecutionRecovery } from "./execution/recovery.js"
import { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { HangDiagnostics } from "../hang-diagnostics.js"
import { RootRetirementError, RuntimeDrainingError, SessionRetirement } from "./retirement.js"
import { RetirementCoverage } from "./retirement-coverage.js"
import { ManagedTask } from "./managed-task.js"

export interface Interface {
  /** Capture local ownership under SQL; the returned cleanup joins only after commit. */
  readonly captureCleanup: (
    sessionIDs: readonly SessionSchema.ID[],
    options?: { readonly keepLinks?: boolean },
  ) => Effect.Effect<Effect.Effect<void>>
  /** Commits the permanent barrier before scheduling local cancellation; never joins cleanup. */
  readonly retire: (rootID: SessionSchema.ID) => Effect.Effect<SessionRetirement.Result, RootRetirementError>
  readonly runtimeStatus: Effect.Effect<RuntimeLifecycle.Status>
  /** Listener owners enable controls only when they consume awaitRuntimeStop. */
  readonly configureRuntime: (restartSupported: boolean) => Effect.Effect<void>
  readonly requestRuntime: (action: RuntimeLifecycle.Action) => Effect.Effect<RuntimeLifecycle.Status, StepFailedError>
  readonly awaitRuntimeStop: Effect.Effect<void>
  readonly recoveryStatus: (
    scope: SessionRecovery.Scope,
  ) => Effect.Effect<SessionRecovery.Status, ExecutionRecovery.Error | RuntimeDrainingError>
  readonly continueRecovery: (
    input: SessionRecovery.Continue,
  ) => Effect.Effect<SessionRecovery.Status, ExecutionRecovery.Error | RuntimeDrainingError>
  readonly awaitPrepared: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly prepareRecovery: Effect.Effect<ReadonlyArray<SessionSchema.ID>>
  readonly deferRecovery: (reason?: string) => Effect.Effect<void>
  readonly recover: (sessionID: SessionSchema.ID) => Effect.Effect<void, SessionRunner.RunError>
  readonly notify: (
    sessionID: SessionSchema.ID,
    messageID: SessionMessage.ID,
  ) => Effect.Effect<boolean, SessionRunner.RunError>
  readonly recoverChild: (promptID: SessionMessage.ID) => Effect.Effect<boolean, SessionRunner.RunError>
  /** Snapshots active execution owned by this process. */
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** Checks process-local ownership, including interruption cleanup and terminal settlement. */
  readonly isActive: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Short SQL admission fenced against this process's start and final idle transitions. */
  readonly withAdmission: SessionRunCoordinator.Coordinator<SessionSchema.ID, never>["withAdmission"]
  /** Starts execution while idle or joins the active execution. */
  readonly resume: (sessionID: SessionSchema.ID) => Effect.Effect<void, SessionRunner.RunError>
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
    },
  ) => Effect.Effect<boolean>
  /** Resolves once this process owns no active execution for the Session. Returns immediately when idle and never starts work. */
  readonly awaitIdle: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

/** Routes execution from a Session ID to its selected instance's runner. */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionExecution") {}

type InterruptReason = "user" | "shutdown"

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
    const queue = yield* SessionQueueRuntime.Service
    const db = (yield* Database.Service).db
    const ownership = yield* SessionExecutionStore.make(db)
    const managedRuns = new Map<SessionSchema.ID, object>()
    const evidence = (
      kind: string,
      permit: SessionExecutionStore.Permit,
      fields: Parameters<typeof HangDiagnostics.diagnostics.mark>[1] = {},
    ) =>
      HangDiagnostics.diagnostics.mark(kind, {
        ...fields,
        sessionID: permit.session_id,
        executionID: permit.id,
        instance: permit.owner,
        lineage: permit.lineage,
        fence: permit.fence,
      })
    let phase: RuntimeLifecycle.Status["phase"] = "running"
    let action: RuntimeLifecycle.Action | undefined
    let available = false
    let restartSupported = false
    HangDiagnostics.diagnostics.mark("runtime.phase", { phase, instance: ownership.owner, lineage: ownership.lineage })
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
    const draining = Deferred.makeUnsafe<void>()
    const stopped = Deferred.makeUnsafe<void>()
    const failedSettlements = new Set<SessionSchema.ID>()
    const forkRuntime = yield* FiberSet.makeRuntime<never, void, never>()
    const lifecycleLock = yield* Semaphore.make(1)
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
    const admission = yield* SessionInbox.Service
    const childPrompts = new Map<SessionSchema.ID, SessionMessage.ID>()
    const notices = new Map<SessionSchema.ID, SessionMessage.ID>()
    const noticeLocks = new Map<SessionSchema.ID, ReturnType<typeof Semaphore.makeUnsafe>>()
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
    const retries = new Map<
      SessionSchema.ID,
      { permit: SessionExecutionStore.Permit; attempt: number; at: number; wake: Deferred.Deferred<void> }
    >()
    const pendingStarts = new Map<SessionSchema.ID, SessionExecutionStore.Record>()
    const recovering = new Set<SessionSchema.ID>()
    const completedRecovery = new Set<SessionSchema.ID>()
    const userIntents = new Set<SessionSchema.ID>()
    const gates = new Map<SessionSchema.ID, Deferred.Deferred<void>>()
    for (const id of yield* ownership.roots(true)) gates.set(id, Deferred.makeUnsafe<void>())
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
    const admitRuntime = (sessionID: SessionSchema.ID) =>
      SessionRetirement.assertOpen(db, sessionID).pipe(
        Effect.andThen(requireRunning),
        Effect.andThen(
          Effect.raceFirst(awaitPrepared(sessionID), Deferred.await(draining).pipe(Effect.andThen(requireRunning))),
        ),
        Effect.andThen(requireRunning),
        Effect.andThen(SessionRetirement.assertOpen(db, sessionID)),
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
    const retiredSettlement = Symbol("Retired execution settlement")
    const isRetiredRevocation = (permit: SessionExecutionStore.Permit, current: SessionExecutionStore.Record) =>
      current.owner === permit.owner &&
      current.id === permit.id &&
      current.fence === permit.fence + 1 &&
      current.state === "cancelled" &&
      !current.desired_active
    const settleOnCommit = (permit: SessionExecutionStore.Permit, state: SessionExecutionStore.Record["state"]) => ({
      commit: () =>
        Effect.gen(function* () {
          if (!(yield* ownership.settle(permit, state))) {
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
          if (state !== "parked" && state !== "recovery_needed") yield* store.release(permit.session_id)
        }),
    })
    const runRecovery = (sessionID: SessionSchema.ID): Effect.Effect<void, SessionRunner.RunError> =>
      Effect.gen(function* () {
        yield* SessionRetirement.assertOpen(db, sessionID)
        const previous = yield* ownership.read(sessionID)
        if (previous && !pendingStarts.has(sessionID)) pendingStarts.set(sessionID, previous)
        recovering.add(sessionID)
        HangDiagnostics.diagnostics.mark("recovery.requested", {
          sessionID,
          instance: ownership.owner,
          lineage: ownership.lineage,
        })
        yield* coordinator.run(sessionID)
      })
    const drain = Effect.fnUntraced(function* (
      sessionID: SessionSchema.ID,
      force: boolean,
      continuation?: SessionRunner.Continuation,
      promotable: SessionInbox.Promotable = "input",
      stepped = false,
    ): Effect.fn.Return<void, SessionRunner.RunError> {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      const permit = permits.get(sessionID)
      if (!permit) return yield* lost()
      yield* checkpoint
      yield* requireOwned(permit)
      const recovery = recovering.has(sessionID) && !completedRecovery.has(sessionID)
      const isolated = recovery || notices.has(sessionID)
      const promptID = childPrompts.get(sessionID) ?? notices.get(sessionID)
      if (promptID)
        yield* ManagedTask.running(
          managedRuns.get(sessionID),
          SessionInbox.promoteExact(db, bus, sessionID, promptID, requireOwned(permit).pipe(Effect.orDie)),
        )
      const waiting = yield* children.waiting(sessionID)
      if (recovery || waiting.length > 0) {
        yield* checkCycles(sessionID)
        for (const link of waiting) {
          if (link.mode !== "foreground") continue
          yield* checkpoint
          if (!gates.has(link.child_id)) gates.set(link.child_id, Deferred.makeUnsafe<void>())
          const repair = (owner?: object) =>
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
                yield* admission
                  .admit({
                    id: link.prompt_id,
                    sessionID: link.child_id,
                    item: { type: "user", payload: link.prepared, delivery: "steer" },
                  })
                  .pipe(Effect.orDie)
                yield* requireOwned(permit)
                yield* ownership.prepareChild(link.child_id)
                childPrompts.set(link.child_id, link.prompt_id)
                if (!owner) yield* runRecovery(link.child_id)
                if (owner) {
                  const credential = yield* ManagedTask.starting(owner, ManagedTask.consumeRun(db, link.child_id))
                  if (!credential) return yield* Effect.die(new Error("Managed repair run capability missing"))
                  managedRuns.set(link.child_id, credential)
                  yield* runRecovery(link.child_id).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        if (managedRuns.get(link.child_id) === credential) managedRuns.delete(link.child_id)
                      }),
                    ),
                  )
                }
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
                  (owner) => ManagedTask.prompting(owner, repair(owner)),
                  (owner) =>
                    Effect.gen(function* () {
                      const cleanup = yield* captureCleanup([link.child_id], { keepLinks: true })
                      yield* cleanup
                      yield* ManagedTask.release(db, bus, owner)
                    }),
                )
              : repair()
          ).pipe(Effect.ensuring(openGate(link.child_id)))
        }
      }
      const prepare: SessionRunner.Execution["prepare"] = (effect) =>
        Effect.gen(function* () {
          while (true) {
            yield* requireOwned(permit)
            const previous = yield* ownership.read(sessionID)
            if (previous?.preparation_retry_at !== null && previous?.preparation_retry_at !== undefined)
              yield* wait(Math.max(0, previous.preparation_retry_at - (yield* Clock.currentTimeMillis)))
            yield* checkpoint
            const result = yield* workers
              .withPermit(requireOwned(permit).pipe(Effect.andThen(effect)))
              .pipe(Effect.exit)
            if (Exit.isSuccess(result)) {
              yield* requireOwned(permit)
              if (!(yield* ownership.prepared(permit))) return yield* lost()
              evidence("execution.prepared", permit)
              yield* openGate(sessionID)
              return result.value
            }
            if (!recovery || Cause.hasInterrupts(result.cause)) return yield* Effect.failCause(result.cause)
            const attempts = yield* ownership.preparationFailed(permit)
            if (attempts === undefined || attempts >= 3) return yield* Effect.failCause(result.cause)
          }
        })
      const result = yield* SessionRunner.Service.use((runner) =>
        runner.drain({
          sessionID,
          force: recovery || force,
          continuation,
          promotable,
          stepped,
          execution: {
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
                        cause: phase === "running" ? "deadline-or-wake" : "runtime-drain",
                      })
                    }),
                  ),
                )
              }),
            recovery: isolated,
            retain: (assistantID, attemptID, callID, evidence) =>
              ownership.retain(permit, assistantID, attemptID, callID, evidence),
            valid: ownership.valid(permit),
            guard: requireOwned(permit),
            prepare,
            ready: Effect.gen(function* () {
              yield* requireOwned(permit)
              const row = yield* ownership.read(sessionID)
              if (row?.retry_at !== null && row?.retry_at !== undefined) {
                evidence("retry.retained.wait", permit, { at: row.retry_at, phase })
                yield* wait(Math.max(0, row.retry_at - (yield* Clock.currentTimeMillis)))
                yield* requireOwned(permit)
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
        instances.provide(session),
        (effect) => ManagedTask.running(managedRuns.get(sessionID), effect),
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("Failed to drain Session", cause).pipe(Effect.annotateLogs({ sessionID })),
        ),
      )
      return yield* SessionRunner.DrainResult.$match(result, {
        Complete: () =>
          Effect.sync(() => {
            if (recovery) completedRecovery.add(sessionID)
          }),
        Moved: (result) =>
          ownership
            .relocate(permit)
            .pipe(
              Effect.flatMap((valid) =>
                valid ? drain(sessionID, false, result.continuation, promotable, result.stepped) : lost(),
              ),
            ),
        Reloaded: (result) => drain(sessionID, result.force, result.continuation, promotable, result.stepped),
      })
    })
    const coordinator = yield* SessionRunCoordinator.make<SessionSchema.ID, SessionRunner.RunError, InterruptReason>({
      started: (sessionID) =>
        Effect.gen(function* () {
          // An admitted/authorized owner may not have started before drain won.
          // Its interruption must park the permit, not quarantine a failed recovery.
          yield* checkpoint
          const permit = yield* db
            .transaction(() =>
              Effect.gen(function* () {
                yield* ManagedTask.running(managedRuns.get(sessionID), ManagedTask.assertRun(db, sessionID))
                return (
                  permits.get(sessionID) ??
                  (yield* ownership.begin(sessionID, recovering.has(sessionID), userIntents.delete(sessionID)))
                )
              }),
            )
            .pipe(Effect.orDie)
          if (!permit) return yield* lost().pipe(Effect.orDie)
          yield* requireOwned(permit).pipe(Effect.orDie)
          permits.set(sessionID, permit)
          yield* queue.begin(sessionID)
          yield* bus.publish(
            SessionEvent.Execution.Started,
            { sessionID },
            { commit: () => requireOwned(permit).pipe(Effect.andThen(store.claim(sessionID)), Effect.orDie) },
          )
          evidence("execution.started", permit)
        }),
      drain: (sessionID, force, promotable) => drain(sessionID, force, undefined, promotable),
      // One terminal observation per busy period, covering every coalesced drain.
      settled: (sessionID, exit, reason) =>
        reportLifecycle(
          sessionID,
          Effect.gen(function* () {
            const permit = permits.get(sessionID)
            if (!permit) {
              const pending = pendingStarts.get(sessionID)
              if (reason === "user" && pending && (yield* ownership.cancelBeforeStart(pending))) {
                yield* cancelDescendants(sessionID)
                yield* children.cancel(sessionID)
              }
              return
            }
            const current = yield* ownership.read(sessionID)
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
            if (outcome.type === "succeeded") {
              yield* queue.end(
                sessionID,
                false,
                bus
                  .publish(SessionEvent.Execution.Succeeded, { sessionID }, settleOnCommit(permit, "completed"))
                  .pipe(Effect.asVoid),
              )
              evidence("execution.settled", permit, { state: "completed", outcome: "succeeded" })
              return
            }
            yield* queue.end(sessionID, true)
            if (outcome.type === "interrupted") {
              // Deliberate stops release the claim; shutdown keeps it for restart continuity.
              if (outcome.reason !== "shutdown") yield* jobs.cancel(sessionID)
              yield* bus.publish(
                SessionEvent.Execution.Interrupted,
                { sessionID, reason: outcome.reason },
                settleOnCommit(permit, outcome.reason === "shutdown" ? "parked" : "cancelled"),
              )
              evidence("execution.settled", permit, {
                state: outcome.reason === "shutdown" ? "parked" : "cancelled",
                outcome: "interrupted",
                cause: outcome.reason,
              })
              return
            }
            yield* bus.publish(
              SessionEvent.Execution.Failed,
              {
                sessionID,
                error: outcome.error,
              },
              settleOnCommit(
                permit,
                outcome.error.type === "execution.dependency-deferred"
                  ? "parked"
                  : recovering.has(sessionID)
                    ? "recovery_needed"
                    : "failed",
              ),
            )
            evidence("execution.settled", permit, {
              outcome: "failed",
              cause: outcome.error.type,
              state:
                outcome.error.type === "execution.dependency-deferred"
                  ? "parked"
                  : recovering.has(sessionID)
                    ? "recovery_needed"
                    : "failed",
            })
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
                permits.delete(sessionID)
                retries.delete(sessionID)
                pendingStarts.delete(sessionID)
                recovering.delete(sessionID)
                completedRecovery.delete(sessionID)
                childPrompts.delete(sessionID)
                notices.delete(sessionID)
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

    yield* queue.bind(
      (sessionID, mode) =>
        admitRuntime(sessionID).pipe(Effect.andThen(coordinator.wake(sessionID, mode)), Effect.ignore),
      awaitPrepared,
    )
    const cancelDescendants = (sessionID: SessionSchema.ID, seen = new Set<SessionSchema.ID>()): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (seen.has(sessionID)) return
        seen.add(sessionID)
        for (const link of yield* children.links(sessionID)) {
          if (!(yield* children.validate(link, true))) continue
          const record = yield* ownership.read(link.child_id)
          if (!record || record.lineage !== ownership.lineage) continue
          const permit = permits.get(link.child_id)
          if (permit) {
            if (!(yield* ownership.cancel(permit))) continue
            HangDiagnostics.diagnostics.mark("task.stop.requested", {
              parentID: sessionID,
              childID: link.child_id,
              promptID: link.prompt_id,
              messageID: link.parent_message_id,
              callID: link.parent_call_id,
            })
            yield* queue.stop(link.child_id)
            yield* coordinator.interrupt(link.child_id, "user")
          } else if (record.state !== "completed" || !(yield* children.result(link))) continue
          yield* cancelDescendants(link.child_id, seen)
          yield* children.cancel(sessionID, link.prompt_id)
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
            userIntents.delete(id)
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
    return Service.of({
      captureCleanup,
      retire: (rootID) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            const result = yield* SessionRetirement.make(db).retire(rootID)
            for (const sessionID of result.sessionIDs) ManagedCommand.revoke(sessionID)
            for (const sessionID of result.sessionIDs) {
              retries.delete(sessionID)
              pendingStarts.delete(sessionID)
              userIntents.delete(sessionID)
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
      notify: (sessionID, messageID) =>
        Effect.suspend(() => {
          const lock = noticeLocks.get(sessionID) ?? Semaphore.makeUnsafe(1)
          noticeLocks.set(sessionID, lock)
          return lock.withPermit(
            Effect.gen(function* () {
              yield* ManagedTask.reject(db, sessionID)
              yield* admitRuntime(sessionID)
              if (yield* coordinator.isActive(sessionID)) return false
              const row = yield* ownership.read(sessionID)
              if (row && row.state !== "completed") return false
              const pending = yield* SessionInbox.find(db, messageID)
              if (!pending || pending.sessionID !== sessionID || pending.type !== "synthetic") return false
              notices.set(sessionID, messageID)
              yield* coordinator.run(sessionID)
              HangDiagnostics.diagnostics.mark("notification.parent.settled", {
                sessionID,
                messageID,
                instance: ownership.owner,
                lineage: ownership.lineage,
              })
              return true
            }),
          )
        }),
      recoverChild: (promptID) =>
        Effect.gen(function* () {
          yield* requireRunning
          const link = yield* children.read(promptID)
          if (!link) return false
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
            yield* admission
              .admit({
                id: link.prompt_id,
                sessionID: link.child_id,
                item: { type: "user", payload: link.prepared, delivery: "steer" },
              })
              .pipe(Effect.orDie)
            if (!(yield* children.validate(link))) return false
            yield* ownership.prepareChild(link.child_id)
            HangDiagnostics.diagnostics.mark("task.recovery.admitted", {
              parentID: link.parent_id,
              childID: link.child_id,
              promptID: link.prompt_id,
              messageID: link.parent_message_id,
              callID: link.parent_call_id,
            })
            childPrompts.set(link.child_id, link.prompt_id)
            yield* runRecovery(link.child_id)
            return (yield* children.result(link)) !== undefined
          }).pipe(Effect.ensuring(openGate(link.child_id)))
        }),
      deferRecovery: (reason) =>
        Effect.forEach(
          [...gates.keys()],
          (sessionID) =>
            (reason === undefined ? Effect.void : ownership.defer(sessionID, reason)).pipe(
              Effect.ensuring(openGate(sessionID)),
              Effect.catchCause((cause) => Effect.logError("Failed to defer Session recovery", cause)),
            ),
          { discard: true },
        ),
      prepareRecovery: Effect.gen(function* () {
        const ids = yield* ownership.roots()
        HangDiagnostics.diagnostics.mark("recovery.roots", {
          count: ids.length,
          instance: ownership.owner,
          lineage: ownership.lineage,
        })
        for (const sessionID of yield* ownership.roots(true)) {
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
        return ids
      }),
      recover: (sessionID) =>
        Effect.gen(function* () {
          yield* ManagedTask.reject(db, sessionID)
          yield* requireRunning
          if (yield* coordinator.isActive(sessionID)) {
            if (!recovering.has(sessionID)) return yield* lost()
            return yield* coordinator.run(sessionID)
          }
          if (!gates.has(sessionID)) gates.set(sessionID, Deferred.makeUnsafe<void>())
          yield* runRecovery(sessionID)
        }),
      active: coordinator.active,
      isActive: coordinator.isActive,
      withAdmission: coordinator.withAdmission,
      interrupt: (sessionID, options) =>
        Effect.gen(function* () {
          HangDiagnostics.diagnostics.mark("stop.requested", { sessionID, phase, cause: "user" })
          ManagedCommand.revoke(sessionID)
          // Queue preparation has its own local fenced claims, even while the runner is idle.
          yield* queue.stop(sessionID)
          const active = yield* coordinator.isActive(sessionID)
          if (!active) {
            if (!options?.resume) return false
            const row = yield* ownership.read(sessionID)
            if (row && row.state !== "completed") return false
          }
          const permit = permits.get(sessionID)
          if (permit && !(yield* ownership.cancel(permit))) return false
          if (permit) {
            yield* cancelDescendants(sessionID)
            yield* children.cancel(sessionID)
          }
          const interrupted = active ? yield* coordinator.interrupt(sessionID, "user") : false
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
          const next = yield* SessionInbox.nextPromotable(db, sessionID, "input")
          if (next === undefined) return interrupted
          if (next.delivery === "steer" || next.type === "compaction" || next.type === "move") {
            if (phase !== "running") return interrupted
            userIntents.add(sessionID)
            yield* coordinator.wake(sessionID, "steer")
          }
          return interrupted
        }),
      resume: (sessionID) =>
        Effect.gen(function* () {
          const credential = yield* ManagedTask.consumeRun(db, sessionID)
          yield* admitRuntime(sessionID)
          if (credential) managedRuns.set(sessionID, credential)
          userIntents.add(sessionID)
          yield* coordinator.run(sessionID).pipe(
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
              if (user) userIntents.add(sessionID)
              HangDiagnostics.diagnostics.mark("execution.wake.requested", {
                sessionID,
                phase,
                cause: user ? "user" : "advisory",
              })
            }),
          ),
          Effect.andThen(coordinator.wake(sessionID)),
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
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    SessionStore.node,
    Instance.node,
    Bus.node,
    Database.node,
    Job.node,
    SessionQueueRuntime.node,
    SessionInbox.node,
  ],
})

/** Low-level compatibility layer for callers that only need durable Session recording. */
export const noop = () =>
  Service.of({
    captureCleanup: () => Effect.succeed(Effect.void),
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
    recoveryStatus: () =>
      Effect.fail(new ExecutionRecovery.Error({ code: "conflict", message: "Execution is unavailable" })),
    continueRecovery: () =>
      Effect.fail(new ExecutionRecovery.Error({ code: "conflict", message: "Execution is unavailable" })),
    awaitPrepared: () => Effect.void,
    prepareRecovery: Effect.succeed([]),
    deferRecovery: () => Effect.void,
    recover: () => Effect.void,
    notify: () => Effect.succeed(false),
    recoverChild: () => Effect.succeed(false),
    active: Effect.succeed(new Set()),
    isActive: () => Effect.succeed(false),
    withAdmission: (_sessionID, admit) => Effect.suspend(() => admit(false)),
    resume: () => Effect.void,
    wake: () => Effect.void,
    retryNow: () => Effect.succeed(false),
    interrupt: () => Effect.succeed(false),
    awaitIdle: () => Effect.void,
  })

export const noopLayer = Layer.succeed(Service, noop())
