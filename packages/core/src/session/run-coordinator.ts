export * as SessionRunCoordinator from "./run-coordinator.js"

import { withoutParentSpan } from "@opencode/util/observability/tracing"
import { Deferred, Effect, Exit, Fiber, FiberSet, Scope } from "effect"
import type { Promotable } from "./inbox.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"

/** Serializes execution for each key while allowing different keys to run concurrently. */
export interface Coordinator<Key, E, Reason = never> {
  /** Snapshots keys with an execution owned by this coordinator. */
  readonly active: Effect.Effect<ReadonlySet<Key>>
  /** Snapshots keys genuinely draining: owned and not stopping. Settlement windows are excluded. */
  readonly draining: Effect.Effect<ReadonlySet<Key>>
  /** Checks ownership for one key, including cleanup and terminal settlement. */
  readonly isActive: (key: Key) => Effect.Effect<boolean>
  /** Excludes startup, interruption cleanup and terminal settlement. */
  readonly isRunning: (key: Key) => boolean
  /** Short admission only: no execution joins, preparation, queue operations or wake inside. */
  readonly withAdmission: <A, E2, R>(
    key: Key,
    admit: (active: boolean) => Effect.Effect<A, E2, R>,
  ) => Effect.Effect<A, E2, R>
  /** Run a short operation with either no local owner or a fully started local owner. */
  readonly withStarted: <A, E2, R>(
    key: Key,
    admit: (active: boolean) => Effect.Effect<A, E2, R>,
  ) => Effect.Effect<A, E2, R>
  /** Joins the current period, authorizing and forcing an unopened start, or reserves a successor after Stop or refusal. */
  readonly run: (key: Key, user?: boolean, continued?: boolean) => Effect.Effect<void, E>
  /** After local settlement, checks readiness and reserves an idle execution under admission. */
  readonly runWhenIdle: (key: Key, prepare: Effect.Effect<(() => void) | undefined, E>) => Effect.Effect<boolean, E>
  /** Rings the doorbell. User authorization travels only with this start or pending wake. */
  readonly wake: (key: Key, scope?: Promotable, user?: boolean) => Effect.Effect<void>
  /**
   * Stops the active execution and clears its doorbell. No-op when idle. Resolves once the
   * interruption is accepted, not when cleanup settles: the execution fiber finishes its
   * finalizers and settled hook on its own time. Returns whether an active execution was
   * interrupted.
   */
  readonly interrupt: (key: Key, reason?: Reason) => Effect.Effect<boolean>
  /** Why the key's execution is being stopped, once `interrupt` stopped it; undefined for teardown or when running. */
  readonly interruption: (key: Key) => Reason | undefined
  /** Resolves once no execution is active for the key. Returns immediately when already idle and never starts work. */
  readonly awaitIdle: (key: Key) => Effect.Effect<void>
  /** Capture this busy period, not a later owner reusing the key. Invoke only after commit. */
  readonly captureStop: (key: Key, reason?: Reason) => Effect.Effect<Effect.Effect<void>>
}

/**
 * One execution is a busy period for one key: one fiber that drains from the first wake
 * until the key would stay idle. `pendingWake` is the doorbell: work recorded during the
 * execution rings it with the scope that work needs, and the execution loop drains again
 * instead of ending. The doorbell closes the gap between a drain's last eligibility check
 * and the idle transition, since those cannot be one atomic step. `done` resolves joiners
 * with this execution's exit.
 */
type Execution<E, Reason> = {
  readonly done: Deferred.Deferred<void, E>
  readonly ready: Deferred.Deferred<void>
  started: boolean
  forceFirstDrain: boolean
  startUser?: boolean
  advisoryRefused?: true
  owner?: Fiber.Fiber<void>
  scope: Promotable
  pendingWake?: { scope: Promotable; user: boolean }
  pendingResumes?: Set<Deferred.Deferred<void, E>>
  stopping: boolean
  interruptionReason?: Reason
}

/**
 * ```text
 *              wake | run
 *      idle ──────────────▶ execution (one fiber)
 *                             drain ⟲ doorbell rung mid-drain
 *                             │ exit (settled hook runs)
 *      doorbell quiet ◀───────┴───────▶ doorbell rung
 *      idle, waiters get exit          successor execution,
 *                                      waiters get this exit
 * ```
 */
export const make = <Key, E, Reason = never>(options: {
  readonly activity?: <A, E2, R>(effect: Effect.Effect<A, E2, R>) => Effect.Effect<A, E2, R>
  readonly drain: (key: Key, force: boolean, scope: Promotable, continued: boolean) => Effect.Effect<void, E>
  /** Runs before the first drain. Consume intent when deciding whether the durable claim can open. */
  readonly started?: (key: Key, claimUserIntent: (required?: boolean) => Effect.Effect<boolean>) => Effect.Effect<void>
  /**
   * Runs in the execution fiber for every exit, including interruption, after the final
   * drain and before the execution settles (waiters resolve after it completes).
   */
  readonly settled?: (key: Key, exit: Exit.Exit<void, E>, reason?: Reason) => Effect.Effect<void>
}): Effect.Effect<Coordinator<Key, E, Reason>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const executions = new Map<Key, Execution<E, Reason>>()
    const activity = options.activity ?? ((effect) => effect)
    const admission = KeyedMutex.makeUnsafe<Key>()
    const fork = yield* FiberSet.makeRuntime<never, void, never>().pipe(withoutParentSpan)

    const loop = (
      key: Key,
      execution: Execution<E, Reason>,
      force: boolean,
      continued: boolean,
    ): Effect.Effect<void, E> =>
      Effect.suspend(() => options.drain(key, force, execution.scope, continued)).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (execution.stopping || execution.pendingWake === undefined) return Effect.void
            execution.scope = execution.pendingWake.scope
            execution.pendingWake = undefined
            // Trampoline so drains that complete synchronously cannot grow the stack.
            return Effect.yieldNow.pipe(Effect.andThen(loop(key, execution, false, false)))
          }),
        ),
      )

    const start = (key: Key, force: boolean, scope: Promotable, user = false, continued = false) => {
      const execution: Execution<E, Reason> = {
        done: Deferred.makeUnsafe<void, E>(),
        ready: Deferred.makeUnsafe<void>(),
        started: false,
        forceFirstDrain: force,
        startUser: user,
        scope,
        stopping: false,
      }
      executions.set(key, execution)
      const claimUserIntent = (required = false) =>
        Effect.suspend(() => {
          if (execution.stopping) return Effect.interrupt
          const user = execution.startUser === true
          execution.startUser = undefined
          if (required && !user) execution.advisoryRefused = true
          return Effect.succeed(user)
        })
      // The leading yield lets `owner` be assigned before the drain can settle, and keeps
      // failing self-waking executions from growing the stack across successor starts.
      // Drains start one tick after wake; callers observe progress through events or run.
      execution.owner = fork(
        Effect.yieldNow.pipe(
          Effect.andThen(
            Effect.uninterruptible(
              (options.started?.(key, claimUserIntent) ?? Effect.void).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    execution.startUser = undefined
                    execution.started = true
                    Deferred.doneUnsafe(execution.ready, Effect.void)
                  }),
                ),
              ),
            ),
          ),
          Effect.andThen(Effect.suspend(() => loop(key, execution, execution.forceFirstDrain, continued))),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              execution.owner = undefined
              execution.startUser = undefined
              Deferred.doneUnsafe(execution.ready, Effect.void)
            }).pipe(Effect.andThen(options.settled?.(key, exit, execution.interruptionReason) ?? Effect.void)),
          ),
          Effect.onExit((exit) => admission.withLock(key)(Effect.sync(() => settle(key, execution, exit)))),
          Effect.exit,
          Effect.asVoid,
        ),
      )
      return execution
    }

    const settle = (key: Key, execution: Execution<E, Reason>, exit: Exit.Exit<void, E>) => {
      const resumes = execution.pendingResumes
      const wake = execution.pendingWake
      // Hand off a cleanup-era Resume before any advisory wake can reserve the successor.
      if (resumes?.size) {
        const next = start(key, true, "input", true)
        for (const resume of resumes) Deferred.doneUnsafe(resume, Deferred.await(next.done))
      } else if (wake) start(key, false, wake.scope, wake.user)
      else executions.delete(key)
      Deferred.doneUnsafe(execution.done, exit)
    }

    const isActive = (key: Key) => Effect.sync(() => executions.has(key))

    const run = (key: Key, user = false, continued = false): Effect.Effect<void, E> =>
      Effect.suspend(() => {
        let unregister: (() => void) | undefined
        return admission
          .withLock(key)(
            Effect.sync(() => {
              const execution = executions.get(key) ?? start(key, true, "input", user, continued)
              // Settlement has already decided its result; late work belongs to the successor.
              if (execution.owner && !execution.stopping && !(user && execution.advisoryRefused)) {
                if (user && !execution.started) {
                  // A successful claim can consume authorization before the start hook finishes.
                  if (execution.startUser !== undefined) execution.startUser = true
                  execution.forceFirstDrain = true
                  execution.scope = "input"
                }
                return Deferred.await(execution.done)
              }
              if (!user)
                return Deferred.await(execution.done).pipe(Effect.ignoreCause, Effect.andThen(run(key, false, continued)))
              // A fresh user request after a refusal waits for one authorized successor, not the refused exit.
              const waiter = Deferred.makeUnsafe<void, E>()
              const resumes = (execution.pendingResumes ??= new Set())
              resumes.add(waiter)
              unregister = () => void resumes.delete(waiter)
              return Deferred.await(waiter)
            }),
          )
          .pipe(
            // Never hold admission while joining a busy period or its cleanup.
            Effect.flatten,
            Effect.ensuring(Effect.sync(() => unregister?.())),
          )
      })

    const wake = (key: Key, scope: Promotable = "input", user = false) =>
      admission.withLock(key)(
        Effect.sync(() => {
          const execution = executions.get(key)
          if (execution !== undefined) {
            // Coalesced wakes keep the widest scope: "input" subsumes "steer".
            execution.pendingWake = {
              scope: execution.pendingWake?.scope === "input" ? "input" : scope,
              user: user || execution.pendingWake?.user === true,
            }
            return
          }
          start(key, false, scope, user)
        }),
      )

    const interrupt = (key: Key, reason?: Reason): Effect.Effect<boolean> =>
      Effect.sync(() => {
        const execution = executions.get(key)
        if (!execution) return false
        // Even when the owner is already stopping or settling, Stop supersedes admissions made so far.
        execution.startUser = undefined
        execution.pendingWake = undefined
        const resumes = execution.pendingResumes
        execution.pendingResumes = undefined
        const owner = execution.stopping ? undefined : execution.owner
        if (owner) {
          execution.stopping = true
          execution.interruptionReason = reason
          // Acknowledge without joining finalizers.
          fork(Fiber.interrupt(owner))
        }
        if (resumes) for (const resume of resumes) Deferred.doneUnsafe(resume, Effect.interrupt)
        return owner !== undefined
      })

    // One execution's `done` already spans coalesced continuations; re-check after it
    // settles to cover a successor execution started by a late doorbell.
    const awaitIdle = (key: Key): Effect.Effect<void> =>
      Effect.suspend(() => {
        const execution = executions.get(key)
        if (execution === undefined) return Effect.void
        return Deferred.await(execution.done).pipe(Effect.ignoreCause, Effect.andThen(awaitIdle(key)))
      })

    const interruption = (key: Key) => executions.get(key)?.interruptionReason

    const draining = Effect.sync(
      () =>
        new Set(
          [...executions.entries()].flatMap(([key, execution]) =>
            execution.owner !== undefined && !execution.stopping ? [key] : [],
          ),
        ),
    )

    const captureStop = (key: Key, reason?: Reason) =>
      Effect.sync(() => {
        const execution = executions.get(key)
        return execution
          ? Effect.gen(function* () {
              yield* admission.withLock(key)(
                Effect.suspend(() =>
                  executions.get(key) === execution ? interrupt(key, reason) : Effect.succeed(false),
                ),
              )
              yield* Deferred.await(execution.done).pipe(Effect.ignoreCause)
            })
          : Effect.void
      })
    return {
      active: Effect.sync(() => new Set(executions.keys())),
      draining,
      isActive,
      isRunning: (key) => {
        const execution = executions.get(key)
        return !!execution?.started && !!execution.owner && !execution.stopping
      },
      withAdmission: (key, admit) => activity(admission.withLock(key)(Effect.suspend(() => admit(executions.has(key))))),
      withStarted: (key, admit) =>
        Effect.gen(function* () {
          for (;;) {
            const current = yield* admission.withLock(key)(
              Effect.gen(function* () {
                const execution = executions.get(key)
                if (execution && !execution.owner)
                  return { type: "wait" as const, effect: Deferred.await(execution.done).pipe(Effect.ignoreCause) }
                if (execution && !execution.started)
                  return { type: "wait" as const, effect: Deferred.await(execution.ready) }
                return { type: "admit" as const, value: yield* admit(!!execution) }
              }),
            )
            if (current.type === "admit") return current.value
            yield* current.effect
          }
        }),
      run: (...args) => activity(run(...args)),
      runWhenIdle: (key: Key, prepare: Effect.Effect<(() => void) | undefined, E>) =>
        Effect.gen(function* () {
          for (;;) {
            const reservation = yield* admission.withLock(key)(
              Effect.gen(function* () {
                const active = executions.get(key)
                if (active) return { busy: active.done }
                const prepared = yield* prepare
                if (!prepared) return
                return yield* Effect.sync(() => {
                  prepared()
                  return { started: start(key, true, "input").done }
                })
              }),
            )
            if (!reservation) return false
            if ("started" in reservation) return yield* Deferred.await(reservation.started).pipe(Effect.as(true))
            // Wait on the observed busy period, not a second activity snapshot that can miss its exit.
            yield* Deferred.await(reservation.busy).pipe(Effect.ignoreCause)
          }
        }).pipe(activity),
      wake: (...args) => activity(wake(...args)),
      interrupt,
      interruption,
      awaitIdle,
      captureStop,
    }
  })
