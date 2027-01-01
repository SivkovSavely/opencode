import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { RuntimeRetirement } from "@opencode-ai/core/runtime-retirement"
import { HistoricalFence } from "@opencode-ai/core/historical-fence"
import { ManagedCommand } from "@opencode-ai/core/managed-command"
import { SessionHandoffRecovery } from "@opencode-ai/core/session/handoff-recovery"
import { SessionHandoffRecoveryQueue } from "@opencode-ai/core/session/handoff-recovery-queue"
import { SessionHandoffEnrollment } from "@opencode-ai/core/session/handoff-enrollment"
import { SessionCooperativePause } from "@opencode-ai/core/session/cooperative-pause"
import { SessionHandoffStore } from "@opencode-ai/core/session/handoff-store"
import { SessionHandoffV1 } from "@opencode-ai/schema/v1/session-handoff"
import { sql } from "drizzle-orm"
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  References,
  Schema,
  Scope,
  Semaphore,
  SynchronizedRef,
} from "effect"
import { randomUUID } from "node:crypto"
import { readFileSync, readlinkSync } from "node:fs"
import { hostname } from "node:os"
import { diagnosticErrorField, diagnosticText } from "@/util/diagnostic"
import { RecoveryTrace } from "@/diagnostics/recovery-trace"

export type Action = "restart" | "shutdown"
export type Phase = "running" | "draining" | "quiescent" | "stopping"
export type ExecutionState =
  | "active"
  | "retry_wait"
  | "parked"
  | "waiting_child"
  | "completed"
  | "cancelled"
  | "recovery_needed"
  | "cooperative_paused"

export class RuntimeDrainingError extends Schema.TaggedErrorClass<RuntimeDrainingError>()("RuntimeDrainingError", {
  message: Schema.String,
  reason: Schema.optional(Schema.Literal("retired")),
  rootSessionID: Schema.optional(Schema.String),
}) {}

export class ConfigReloadBusyError extends Schema.TaggedErrorClass<ConfigReloadBusyError>()(
  "ConfigReloadBusyError",
  {},
) {
  override get message() {
    return "Configuration reload requires an idle runtime"
  }
}

export class RuntimeFencedTransitionError extends Schema.TaggedErrorClass<RuntimeFencedTransitionError>()(
  "RuntimeFencedTransitionError",
  {
    message: Schema.String,
    sessionID: Schema.String,
    operation: Schema.String,
  },
) {}

export type ExecutionRecord = {
  sessionID: string
  directory: string
  ownerLineage: string
  ownerInstance: string
  fence: number
  state: ExecutionState
  retryAt?: number
  parentSessionID?: string
  parentMessageID?: string
  parentCallID?: string
  parentMode?: "foreground" | "background"
  parentNotificationState?: "pending" | "delivering" | "delivered"
  recoveryAttempts: number
  recoveryPreparationAttempts: number
  /** Exact enrolled generation whose durable startup hold this guarded claim may release. */
  handoffReservation?: string
  handoffRootSessionID?: string
  recoveryQueueFrame?: SessionHandoffRecoveryQueue.Frame
}

export type AdmissionResult = { manualRecovery: boolean; fence: number }

export type ManagedResult = { cleanup: "confirmed" | "failed" }
export type ManagedHandle<T extends ManagedResult> = { start: () => Promise<T>; cancel: () => Promise<T> }
export type ManagedAuthorization = (open: () => void) => Promise<boolean>

const RecoveryPhase = Context.Service<string>("@opencode/RuntimeLifecycle/RecoveryPhase")

export function withRecoveryPhase(phase: string) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      // Cause annotations preserve the innermost phase when an outer operation also fails.
      Effect.catchCause((cause) => Effect.failCause(Cause.annotate(cause, Context.make(RecoveryPhase, phase)))),
    )
}

export type CancellationTarget = { ownerLineage: string; ownerInstance: string; fence: number }

export type Interface = {
  readonly identity: {
    readonly lineage: string
    readonly instance: string
    readonly restartSupported: boolean
    readonly agentReconciliation?: true
  }
  readonly bindDatabase: (database: Database.Interface) => void
  /** Short durable mutations only; acquire before the database writer lock, without nesting. */
  readonly withDurableAdmission: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | RuntimeDrainingError, R>
  /** Cache invalidation only, while idle; the effect must not invoke runtime methods or durable mutations. */
  readonly withConfigReload: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | ConfigReloadBusyError, R>
  readonly finishStartupRecovery: (options?: { traceReady: true }) => Effect.Effect<void>
  readonly traceStartup: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly recoveryPrepared: (sessionID: string) => Effect.Effect<void>
  /** Each successful admission requires exactly one owner release, even after cancellation. */
  readonly admit: (
    input: AdmissionInput,
    options?: { noWait?: boolean },
  ) => Effect.Effect<AdmissionResult, RuntimeDrainingError>
  /** Inside the steering write transaction. Does not claim an execution or join a transition. */
  readonly checkSteeringAdmission: (input: AdmissionInput) => Effect.Effect<void, RuntimeDrainingError>
  readonly authorizeChild: (
    sessionID: string,
    parentSessionID: string,
    parentFence: number,
  ) => Effect.Effect<
    {
      prompt: object
      runner: object
    },
    RuntimeDrainingError,
    Scope.Scope
  >
  readonly retireRoot: (
    sessionID: string,
  ) => Effect.Effect<RuntimeRetirement.Result, RuntimeRetirement.RootRetirementError>
  readonly runManagedCommand: <T extends ManagedResult>(
    sessionID: string,
    prepare: (authorize: ManagedAuthorization) => Promise<ManagedHandle<T>>,
    executionFence?: number,
    /** Trusted assertion that the entire prepare callback cannot launch processes, including on rejection. */
    options?: { preparation: "process-free" },
  ) => Effect.Effect<T, ManagedCommand.AdmissionError>
  readonly commandStatus: (rootSessionID: string) => Effect.Effect<ManagedCommand.Status>
  readonly canCancel: (sessionID: string, target: CancellationTarget) => boolean
  /** Acquire in a caller-side mask/acquireUseRelease so success installs finishCancel before interruption. */
  readonly cancel: (
    sessionID: string,
    expected?: CancellationTarget,
    beforeRevoke?: Effect.Effect<void>,
    afterRevoke?: Effect.Effect<void>,
  ) => Effect.Effect<boolean>
  readonly withQueueResume: <E>(
    database: Database.Interface,
    sessionID: string,
    transaction: (restore: (empty: boolean) => Effect.Effect<void, RuntimeDrainingError>) => Effect.Effect<boolean, E>,
  ) => Effect.Effect<boolean, E | RuntimeDrainingError>
  readonly waitCancel: (sessionID: string) => Effect.Effect<void>
  /** Wait for local execution slots and every admitted owner to release; does not interrupt work. */
  readonly waitForIdle: (sessionID: string) => Effect.Effect<void>
  /** Acknowledge this cancellation owner only; does not release leases or imply work has stopped. */
  readonly finishCancel: (sessionID: string) => Effect.Effect<void>
  readonly verifyOwner: (
    sessionID: string,
    connection?: SessionHandoffRecovery.Connection,
  ) => Effect.Effect<"live" | "dead" | "unknown">
  readonly reconstructChild: (input: ReconstructedChildInput) => Effect.Effect<boolean>
  readonly setParentMode: (sessionID: string, mode: "foreground" | "background") => Effect.Effect<void>
  readonly claimParentNotification: (sessionID: string, parentCallID?: string) => Effect.Effect<boolean>
  readonly releaseParentNotificationClaim: (sessionID: string, parentCallID?: string) => Effect.Effect<void>
  readonly acknowledgeParentNotification: (sessionID: string, parentCallID?: string) => Effect.Effect<void>
  readonly scheduleNotification: (parentSessionID: string, effect: Effect.Effect<void>) => Effect.Effect<void>
  readonly progress: (sessionID: string) => Effect.Effect<void>
  readonly release: (sessionID: string, fence?: number) => Effect.Effect<void>
  readonly releaseInterrupted: (
    sessionID: string,
    fence: number,
    onPark?: Effect.Effect<void>,
  ) => Effect.Effect<"absent" | "active" | "parked">
  readonly beforeTurn: (sessionID: string) => Effect.Effect<boolean>
  readonly cooperativePause: (
    sessionID: string,
    directory: string,
    request: SessionHandoffV1.PauseRequest,
  ) => Effect.Effect<SessionHandoffV1.CooperativePauseReceipt, unknown>
  readonly cooperativeBoundary: (
    sessionID: string,
    terminal?: boolean,
  ) => Effect.Effect<"none" | "waiting" | "paused" | "terminal">
  readonly cooperativeResume: (
    sessionID: string,
    directory: string,
    request: SessionHandoffV1.ResumeRequest,
    run: (fence: number) => Effect.Effect<unknown, unknown>,
  ) => Effect.Effect<SessionHandoffV1.CooperativeResumeReceipt, unknown>
  readonly ownershipFence: (sessionID: string) => Effect.Effect<number | undefined>
  readonly checkpoint: (sessionID: string) => Effect.Effect<boolean>
  readonly retry: (sessionID: string, retryAt: number, attempt?: number) => Effect.Effect<void>
  readonly wakeRetry: (sessionID: string, attempt: number, retryAt: number) => Effect.Effect<boolean>
  readonly awaitRetryWake: (sessionID: string, attempt: number, retryAt: number) => Effect.Effect<void>
  readonly resumeRetry: (sessionID: string) => Effect.Effect<boolean>
  readonly park: (sessionID: string) => Effect.Effect<void>
  readonly complete: (sessionID: string) => Effect.Effect<void>
  readonly awaitDraining: Effect.Effect<void>
  readonly awaitDrain: Effect.Effect<void>
  readonly awaitStop: Effect.Effect<{ action: Action }>
  readonly request: (action: Action) => Effect.Effect<Status>
  readonly status: () => Effect.Effect<Status>
  readonly isParked: (sessionID: string) => Effect.Effect<boolean>
  readonly recover: (run: (record: ExecutionRecord) => Effect.Effect<unknown, unknown>) => Effect.Effect<void>
  readonly runHandoffRecovery: (
    records: ExecutionRecord[],
    run: (record: ExecutionRecord) => Effect.Effect<unknown, unknown>,
    onFailure?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>,
    onSuccess?: (connection: SessionHandoffRecovery.Connection) => Effect.Effect<void>,
  ) => Effect.Effect<void, RuntimeDrainingError>
}

export type Status = {
  state: Phase
  action?: Action
  active: number
  parked: number
  restartSupported: boolean
  lineage: string
  instance: string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/RuntimeLifecycle") {}

type Row = {
  id: string
  session_id: string
  directory: string
  owner_lineage: string
  owner_instance: string
  fence: number
  state: ExecutionState
  desired_active: number
  retry_at: number | null
  parent_session_id: string | null
  parent_message_id: string | null
  parent_call_id: string | null
  parent_mode: "foreground" | "background" | null
  parent_notification_state: "pending" | "delivering" | "delivered" | null
  recovery_preparation_attempts: number
  owner_host: string | null
  owner_machine_id: string | null
  owner_boot_id: string | null
  owner_pid_namespace: string | null
  owner_pid: number | null
  owner_start_time: string | null
  recovery_attempts: number
}

type LocalExecution = {
  fence: number
  leases: number
  recoveryOwner?: boolean
  retryRevoked?: Deferred.Deferred<void>
  mode: "active" | "retry_wait" | "parked"
  retryAt?: number
}

type LocalState = {
  phase: Phase
  action?: Action
  drainStarted: boolean
  active: Map<string, LocalExecution>
  leases: Map<string, { fence: number; count: number; released: Deferred.Deferred<boolean> }>
  startupPending: Map<string, Deferred.Deferred<boolean>>
  cancelling: Map<string, { deferred: Deferred.Deferred<boolean>; rootSessionID: string }>
  parentModeOverrides: Map<string, "foreground" | "background">
  notificationReady: Map<string, Deferred.Deferred<void>>
}

type AdmissionInput = {
  unattendedMessageID?: string
  sessionID: string
  directory: string
  parentSessionID?: string
  parentMessageID?: string
  parentCallID?: string
  parentMode?: "foreground" | "background"
  rejectCancelled?: boolean
  rejectRecoveryNeeded?: boolean
  manualRecovery?: boolean
  managedChildAuthorization?: object
  /** Internal capability for admission by the current recovery continuation. */
  recoveryFence?: number
}

type AdmissionDecision =
  | { _tag: "wait"; deferred: Deferred.Deferred<boolean> }
  | { _tag: "admitted"; result: AdmissionResult }

type ReconstructedChildInput = {
  sessionID: string
  directory: string
  parentSessionID: string
  parentMessageID: string
  parentCallID: string
  parentMode: "foreground" | "background"
}

type FencedTransitionInput = {
  sessionID: string
  operation: string
  fence: number
  expectedState: ExecutionState
  nextState: ExecutionState
  retryAt?: number
  ignoreRevoked?: boolean
}

type ReleaseResult = {
  released: boolean
  reason: "absent" | "lease_decrement" | "removed"
  phase: Phase
  mode?: LocalExecution["mode"]
  fence?: number
  leases?: number
  nextState?: ExecutionState
}

type RetryResult = {
  parked: boolean
  reason: "absent" | "scheduled" | "draining"
  phase: Phase
  mode?: LocalExecution["mode"]
  fence?: number
}

type ResumeResult = {
  resumed: boolean
  phase: Phase
  mode?: LocalExecution["mode"]
  fence?: number
}

type RecoveryPreparationRetry =
  | { status: "conflict" }
  | { status: "parked"; attempts: number; retryAt: number }
  | { status: "quarantined"; attempts: number }
  | { status: "retry"; attempts: number; retryAt: number }

export type MakeInput = {
  lineage: string
  instance?: string
  restartSupported?: boolean
  startupRecovery?: boolean
  agentReconciliation?: boolean
}

export const ProcessIdentity = Schema.Struct({
  host: Schema.String,
  machineID: Schema.String,
  bootID: Schema.String,
  pidNamespace: Schema.String,
  pid: Schema.Int,
  startTime: Schema.String,
})
export type ProcessIdentity = typeof ProcessIdentity.Type

export function processIdentity(): ProcessIdentity | undefined {
  if (process.platform !== "linux") return undefined
  try {
    const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8")
    const fields = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)
    const startTime = fields[19]
    const machineID = readFileSync("/etc/machine-id", "utf8").trim()
    const bootID = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
    const pidNamespace = readlinkSync(`/proc/${process.pid}/ns/pid`)
    if (!startTime || !machineID || !bootID || !pidNamespace) return undefined
    return { host: hostname(), machineID, bootID, pidNamespace, pid: process.pid, startTime }
  } catch {
    return undefined
  }
}

function ownerLiveness(
  row: Pick<
    Row,
    "owner_host" | "owner_machine_id" | "owner_boot_id" | "owner_pid_namespace" | "owner_pid" | "owner_start_time"
  >,
  owner: ProcessIdentity | undefined,
): "live" | "dead" | "unknown" {
  if (
    !owner ||
    row.owner_host !== owner.host ||
    row.owner_machine_id !== owner.machineID ||
    row.owner_boot_id !== owner.bootID ||
    row.owner_pid_namespace !== owner.pidNamespace ||
    row.owner_pid === null ||
    row.owner_start_time === null
  )
    return "unknown"
  try {
    const stat = readFileSync(`/proc/${row.owner_pid}/stat`, "utf8")
    const rest = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)
    const state = rest[0]
    const startTime = rest[19]
    if (!state || !startTime) return "unknown"
    if (state === "Z" || state === "X") return "dead"
    return startTime === row.owner_start_time ? "live" : "dead"
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      try {
        process.kill(row.owner_pid, 0)
        return "unknown"
      } catch (probeError) {
        if (probeError instanceof Error && "code" in probeError && probeError.code === "ESRCH") return "dead"
      }
    }
    return "unknown"
  }
}

export function processLiveness(identity: ProcessIdentity): "live" | "dead" | "unknown" {
  return ownerLiveness(
    {
      owner_host: identity.host,
      owner_machine_id: identity.machineID,
      owner_boot_id: identity.bootID,
      owner_pid_namespace: identity.pidNamespace,
      owner_pid: identity.pid,
      owner_start_time: identity.startTime,
    },
    processIdentity(),
  )
}

let active: Interface | undefined

export function setCurrent(runtime: Interface) {
  active = runtime
}

export function current() {
  return active
}

export function make(input: MakeInput, scope: Scope.Scope, database?: Database.Interface): Interface {
  const owner = processIdentity()
  const identity = {
    lineage: input.lineage,
    instance: input.instance ?? randomUUID(),
    restartSupported: input.restartSupported ?? false,
    ...(input.agentReconciliation ? { agentReconciliation: true as const } : {}),
  }
  const trace = RecoveryTrace.make(identity, scope)
  const traceStartup: Interface["traceStartup"] = (effect) => trace.track({}, effect)
  const startupReady = input.startupRecovery ? Deferred.makeUnsafe<void>() : undefined
  const ref = SynchronizedRef.makeUnsafe<LocalState>({
    phase: "running",
    drainStarted: false,
    active: new Map(),
    leases: new Map(),
    startupPending: new Map(),
    cancelling: new Map(),
    parentModeOverrides: new Map(),
    notificationReady: new Map(),
  })
  const drained = Deferred.makeUnsafe<void>()
  const draining = Deferred.makeUnsafe<void>()
  const stopped = Deferred.makeUnsafe<{ action: Action }>()
  const recoveryPermits = Semaphore.makeUnsafe(2)
  const notificationPermits = Semaphore.makeUnsafe(2)
  const recoverySetupPermits = new Set<string>()
  const recoveryStartPacing = Semaphore.makeUnsafe(1)
  let lastRecoveryStart: number | undefined
  const durableAdmission = Semaphore.makeUnsafe(1)
  const withDurablePermit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Effect.service(References.PreventSchedulerYield), (prevent) =>
      durableAdmission
        .withPermit(effect.pipe(Effect.provideService(References.PreventSchedulerYield, prevent)))
        // beta.83 can yield after taking a permit but before registering its release.
        .pipe(Effect.provideService(References.PreventSchedulerYield, true)),
    )
  const withDurableAdmission: Interface["withDurableAdmission"] = (effect) =>
    withDurablePermit(
      Effect.gen(function* () {
        if (SynchronizedRef.getUnsafe(ref).phase !== "running")
          return yield* new RuntimeDrainingError({ message: "Runtime is draining" })
        return yield* effect
      }),
    )
  const notificationClaims = new Set<string>()
  const notifications = new Set<object>()
  const idleWaiters = new Map<string, Deferred.Deferred<boolean>>()
  const retryWakes = new Map<string, { attempt: number; retryAt: number; deferred: Deferred.Deferred<void> }>()
  const recoveryPreparedSessions = new Set<string>()
  const releaseRecoverySetup = Effect.fnUntraced(function* (sessionID: string) {
    if (!recoverySetupPermits.delete(sessionID)) return
    yield* recoveryPermits.release(1)
    yield* RecoveryTrace.event("preparation-permit-released", { sessionID })
  })
  const databaseRef: { current?: Database.Interface } = { current: database }
  const managed = new Map<string, { sessionID: string; cancel: () => void }>()
  const executionPermits = new Map<string, ManagedCommand.Permit>()
  // Identity-only, single-use capabilities never cross the public HTTP schema.
  const childAuthorizations = new WeakMap<object, { sessionID: string; parentSessionID: string; parentFence: number }>()
  const childTaskOwners = new Map<string, object>()
  const withConfigReload: Interface["withConfigReload"] = (effect) =>
    withDurablePermit(
      Effect.flatMap(Effect.service(References.PreventSchedulerYield), (prevent) =>
        SynchronizedRef.modifyEffect(ref, (state) =>
          Effect.gen(function* () {
            if (
              state.phase !== "running" ||
              (startupReady && !Deferred.isDoneUnsafe(startupReady)) ||
              state.active.size > 0 ||
              state.leases.size > 0 ||
              state.startupPending.size > 0 ||
              state.cancelling.size > 0 ||
              managed.size > 0 ||
              executionPermits.size > 0 ||
              childTaskOwners.size > 0 ||
              notificationClaims.size > 0 ||
              notifications.size > 0
            )
              return yield* new ConfigReloadBusyError()
            return [
              yield* effect.pipe(Effect.provideService(References.PreventSchedulerYield, prevent)),
              state,
            ] as const
          }),
        )
          // The ref's nested semaphore has the same beta.83 acquisition gap as durableAdmission.
          .pipe(Effect.provideService(References.PreventSchedulerYield, true)),
      ),
    )
  // Preserve column order: this is compared with Core's persisted admission-generation snapshot.
  const managedAncestors = (database: Database.Interface, sessionID: string) =>
    database.db.all<{ id: string }>(sql`
      WITH RECURSIVE ancestors(id) AS (
        SELECT ${sessionID}
        UNION SELECT s.parent_id FROM session s JOIN ancestors a ON s.id = a.id WHERE s.parent_id IS NOT NULL
        UNION SELECT e.parent_session_id FROM runtime_execution e JOIN ancestors a ON e.session_id = a.id
          WHERE e.parent_session_id IS NOT NULL
      ) SELECT a.id, s.id AS projected, s.parent_id, e.parent_session_id AS execution_parent,
        e.fence, e.owner_instance, e.state, e.desired_active, r.session_id AS retired
        FROM ancestors a LEFT JOIN session s ON s.id = a.id
        LEFT JOIN runtime_execution e ON e.session_id = a.id
        LEFT JOIN runtime_retirement r ON r.session_id = a.id ORDER BY a.id
    `)

  const runManagedCommand = <T extends ManagedResult>(
    sessionID: string,
    prepare: (authorize: ManagedAuthorization) => Promise<ManagedHandle<T>>,
    executionFence?: number,
    options?: { preparation: "process-free" },
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const database = databaseRef.current ?? (yield* Database.Service)
        const state: { cancelled: boolean; authorizationAttempted: boolean; handle?: ManagedHandle<T> } = {
          cancelled: false,
          authorizationAttempted: false,
        }
        const cancel = () => {
          state.cancelled = true
          // The owned job below joins this same idempotent cancellation result.
          if (state.handle) void state.handle.cancel().catch(() => {})
        }
        const permit = yield* SynchronizedRef.modifyEffect(ref, (local) =>
          Effect.gen(function* () {
            if (local.phase !== "running" || local.cancelling.has(sessionID))
              return yield* new ManagedCommand.AdmissionError({ sessionID })
            const permit = yield* ManagedCommand.admit(database, sessionID, identity.instance, executionFence)
            const ancestors = yield* managedAncestors(database, sessionID)
            if (
              JSON.stringify(ancestors) !== permit.generation ||
              ancestors.some((row) => local.cancelling.has(row.id))
            ) {
              yield* ManagedCommand.settle(database, permit, true)
              return yield* new ManagedCommand.AdmissionError({ sessionID })
            }
            managed.set(permit.id, { sessionID, cancel })
            return [permit, local] as const
          }),
        )
        // This promise owns preparation, process handles and durable settlement even if the caller is interrupted.
        const polling = { done: false }
        const monitor = (async () => {
          while (!polling.done) {
            const owned = await Effect.runPromise(
              Effect.gen(function* () {
                const row = yield* database.db.get(sql`
                SELECT 1 FROM managed_command WHERE id = ${permit.id} AND owner_instance = ${identity.instance}
                  AND execution_generation = ${permit.generation} AND state IN ('pending', 'running')
              `)
                return !!row && JSON.stringify(yield* managedAncestors(database, sessionID)) === permit.generation
              }),
            )
            if (!owned) {
              cancel()
              return
            }
            await Bun.sleep(25)
          }
        })().catch(cancel)
        const job = (async () => {
          const handle = await prepare((open) => {
            state.authorizationAttempted = true
            return Effect.runPromise(
              SynchronizedRef.modifyEffect(ref, (local) =>
                Effect.gen(function* () {
                  if (state.cancelled || local.phase !== "running") return [false, local] as const
                  const ancestors = yield* managedAncestors(database, sessionID)
                  if (ancestors.some((row) => local.cancelling.has(row.id))) return [false, local] as const
                  const allowed = yield* ManagedCommand.authorize(database, permit, () => {
                    if (state.cancelled) throw new Error("Managed command was cancelled before gate authorization")
                    open()
                  })
                  return [allowed, local] as const
                }),
              ),
            )
          })
          state.handle = handle
          const result = await (state.cancelled ? handle.cancel() : handle.start())
          await Effect.runPromise(ManagedCommand.settle(database, permit, result.cleanup === "confirmed"))
          return result
        })()
          .catch(async (error: unknown) => {
            if (state.handle) {
              const result = await state.handle.cancel().catch(() => undefined)
              await Effect.runPromise(ManagedCommand.settle(database, permit, result?.cleanup === "confirmed"))
            }
            // No handle alone is not proof: an arbitrary prepare callback may already have launched work.
            if (!state.handle)
              await Effect.runPromise(
                ManagedCommand.settle(
                  database,
                  permit,
                  options?.preparation === "process-free" && !state.authorizationAttempted,
                ),
              )
            throw error
          })
          .finally(async () => {
            polling.done = true
            await monitor
            managed.delete(permit.id)
            await Effect.runPromise(checkQuiescent())
          })
        return yield* restore(Effect.promise(() => job)).pipe(Effect.onInterrupt(() => Effect.sync(cancel)))
      }),
    )

  const commandStatus = Effect.fn("RuntimeLifecycle.commandStatus")(function* (rootSessionID: string) {
    const database = databaseRef.current ?? (yield* Database.Service)
    if (yield* HistoricalFence.partialEvidence(database, rootSessionID)) return "unknown" as const
    const local = SynchronizedRef.getUnsafe(ref)
    const members = yield* database.db.all<{ session_id: string }>(sql`
      WITH RECURSIVE tree(session_id) AS (
        SELECT ${rootSessionID}
        UNION SELECT session_id FROM runtime_retirement_member WHERE root_session_id = ${rootSessionID}
        UNION SELECT s.id FROM session s JOIN tree t ON s.parent_id = t.session_id
        UNION SELECT e.session_id FROM runtime_execution e JOIN tree t ON e.parent_session_id = t.session_id
      ) SELECT session_id FROM tree
    `)
    if (members.some((row) => local.active.has(row.session_id) || local.leases.has(row.session_id)))
      return "draining" as const
    // Activity triggers persist uncertainty even after projected history is deleted.
    return yield* ManagedCommand.status(database, rootSessionID, new Set(managed.keys()))
  })

  const read = Effect.fnUntraced(function* (sessionID: string, connection?: SessionHandoffRecovery.Connection) {
    const database = connection ?? databaseRef.current ?? (yield* Database.Service)
    return decodeRow(yield* database.db.get(sql`SELECT * FROM runtime_execution WHERE session_id = ${sessionID}`))
  })

  const rejectRetired = Effect.fnUntraced(function* (input: AdmissionInput) {
    const database = databaseRef.current ?? (yield* Database.Service)
    const retired = yield* RuntimeRetirement.lookup(database, input.sessionID, input.parentSessionID)
    if (retired)
      return yield* new RuntimeDrainingError({
        message: "Session root is retired",
        reason: "retired",
        rootSessionID: retired.root_session_id,
      })
  })

  const waitForParentIdle = Effect.fnUntraced(function* (sessionID: string) {
    while (true) {
      const deferred = yield* SynchronizedRef.modify(ref, (state) => {
        const current = state.notificationReady.get(sessionID)
        if (current) return [current, state] as const
        const notificationReady = new Map(state.notificationReady)
        const created = Deferred.makeUnsafe<void>()
        notificationReady.set(sessionID, created)
        return [created, { ...state, notificationReady }] as const
      })
      const parent = yield* read(sessionID)
      const database = databaseRef.current ?? (yield* Database.Service)
      if (yield* RuntimeRetirement.lookup(database, sessionID)) {
        yield* notifyParentIdle(sessionID)
        return false
      }
      if (parent?.state === "cancelled") {
        yield* notifyParentIdle(sessionID)
        return false
      }
      if (!parent || parent.state === "completed") {
        yield* notifyParentIdle(sessionID)
        return true
      }
      if (
        parent.state === "active" &&
        parent.owner_instance !== identity.instance &&
        ownerLiveness(parent, owner) !== "dead"
      ) {
        yield* notifyParentIdle(sessionID)
        return false
      }
      yield* Deferred.await(deferred)
    }
  })

  const notifyParentIdle = Effect.fnUntraced(function* (sessionID: string) {
    const deferred = yield* SynchronizedRef.modify(ref, (state) => {
      const deferred = state.notificationReady.get(sessionID)
      if (!deferred) return [undefined, state] as const
      const notificationReady = new Map(state.notificationReady)
      notificationReady.delete(sessionID)
      return [deferred, { ...state, notificationReady }] as const
    })
    if (deferred) yield* Deferred.succeed(deferred, undefined).pipe(Effect.ignore)
  })

  const settleStartupPending = Effect.fnUntraced(function* (sessionID: string, prepared: boolean) {
    const pending = yield* SynchronizedRef.modify(ref, (state) => {
      const deferred = state.startupPending.get(sessionID)
      if (!deferred) return [undefined, state] as const
      const startupPending = new Map(state.startupPending)
      startupPending.delete(sessionID)
      return [deferred, { ...state, startupPending }] as const
    })
    if (pending) {
      yield* Deferred.succeed(pending, prepared).pipe(Effect.ignore)
      yield* RecoveryTrace.event("startup-pending-settled", { sessionID, prepared })
    }
  })

  const transition = Effect.fnUntraced(function* (
    input: FencedTransitionInput,
    database: SessionHandoffRecovery.Connection,
  ) {
    const updated = decodeRow(
      yield* database.db.get<Row>(sql`
      UPDATE runtime_execution
       SET state = ${input.nextState}, retry_at = ${input.retryAt ?? null},
           parent_notification_state = CASE
             WHEN ${input.nextState} = 'completed' AND parent_mode = 'background'
               THEN COALESCE(parent_notification_state, 'pending')
             ELSE parent_notification_state
           END,
           time_updated = ${Date.now()}
       WHERE session_id = ${input.sessionID}
         AND owner_lineage = ${identity.lineage}
         AND owner_instance = ${identity.instance}
         AND fence = ${input.fence}
         AND state = ${input.expectedState}
       RETURNING *
    `),
    )
    if (updated) return updated

    const current = yield* read(input.sessionID, database)
    if (
      input.ignoreRevoked &&
      (current?.desired_active !== 1 ||
        current.owner_lineage !== identity.lineage ||
        current.owner_instance !== identity.instance ||
        current.fence !== input.fence ||
        current.state !== input.expectedState)
    )
      return
    yield* Effect.logWarning("restart diagnostic fenced transition failed", {
      sessionID: input.sessionID,
      operation: input.operation,
      expectedOwnerLineage: identity.lineage,
      expectedOwnerInstance: identity.instance,
      expectedFence: input.fence,
      expectedState: input.expectedState,
      requestedNextState: input.nextState,
      requestedRetryAt: input.retryAt,
      currentPersistedRow: current ? rowFields(current) : undefined,
      currentRuntimeInstance: identity.instance,
    })
    return yield* Effect.die(
      new RuntimeFencedTransitionError({
        message: `Fenced ${input.operation} transition failed for session ${input.sessionID}`,
        sessionID: input.sessionID,
        operation: input.operation,
      }),
    )
  })

  const handoffCompletions = new Map<
    string,
    {
      fence: number
      finish: (connection: SessionHandoffRecovery.Connection) => Effect.Effect<unknown>
    }
  >()
  const update = Effect.fnUntraced(function* (input: FencedTransitionInput) {
    const database = databaseRef.current ?? (yield* Database.Service)
    if (input.nextState !== "completed") return yield* transition(input, database)
    // A completed tree must never become admissible before its action-owned evidence commits.
    return yield* database.db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const connection = { db: tx }
          const updated = yield* transition(input, connection)
          if (updated) {
            const completion = handoffCompletions.get(input.sessionID)
            if (completion?.fence === input.fence) yield* completion.finish(connection)
            yield* SessionHandoffRecovery.captureCurrent(
              connection,
              input.sessionID,
              (id) => verifyOwner(id, connection).pipe(Effect.provideService(Database.Service, database), Effect.orDie),
              processLiveness,
            ).pipe(Effect.orDie)
          }
          return updated
        }),
      { behavior: "immediate" },
    )
  })

  const claim = Effect.fnUntraced(function* (record: Row) {
    const database = databaseRef.current ?? (yield* Database.Service)
    const nextFence = record.fence + 1
    yield* Effect.logInfo("restart diagnostic recovery claim attempted", {
      ...rowFields(record),
      replacementInstance: identity.instance,
      nextFence,
      lineage: identity.lineage,
    })
    const claimed = decodeRow(
      yield* database.db.get<Row>(sql`
      UPDATE runtime_execution
      SET owner_instance = ${identity.instance}, owner_host = ${owner?.host ?? null},
          owner_machine_id = ${owner?.machineID ?? null}, owner_boot_id = ${owner?.bootID ?? null},
          owner_pid_namespace = ${owner?.pidNamespace ?? null}, owner_pid = ${owner?.pid ?? null},
          owner_start_time = ${owner?.startTime ?? null}, fence = ${nextFence},
           state = ${record.state === "active" || record.state === "waiting_child" || record.retry_at === null ? "active" : "retry_wait"},
           retry_at = ${record.state === "active" ? null : record.retry_at},
           recovery_attempts = ${record.recovery_attempts + (["active", "waiting_child"].includes(record.state) ? 1 : 0)},
          time_updated = ${Date.now()}
      WHERE session_id = ${record.session_id}
        AND owner_lineage = ${identity.lineage}
        AND owner_instance = ${record.owner_instance}
        AND fence = ${record.fence}
        AND state = ${record.state}
        AND desired_active = 1
      RETURNING *
    `),
    )
    if (!claimed) {
      yield* RecoveryTrace.event("execution-claim-conflict")
      const latest = decodeRow(
        yield* database.db.get(sql`SELECT * FROM runtime_execution WHERE session_id = ${record.session_id}`),
      )
      yield* Effect.logWarning("restart diagnostic recovery claim failed", {
        ...rowFields(record),
        replacementInstance: identity.instance,
        nextFence,
        current: latest ? rowFields(latest) : undefined,
      })
      return undefined
    }
    const result = toExecutionRecord(claimed)
    yield* RecoveryTrace.update({
      claimedFence: result.fence,
      recoveryAttempt: result.recoveryAttempts,
      preparationAttempt: result.recoveryPreparationAttempts,
    })
    yield* RecoveryTrace.event("execution-claimed")
    yield* Effect.logInfo("restart diagnostic recovery claim succeeded", {
      ...recordFields(result),
      newOwnerInstance: identity.instance,
      newState: result.state,
      newFence: result.fence,
      recoveryAttempts: result.recoveryAttempts,
    })
    return result
  })

  const checkQuiescent = Effect.fnUntraced(function* () {
    const local = SynchronizedRef.getUnsafe(ref)
    for (const [id, deferred] of idleWaiters) {
      if (local.active.has(id) || local.leases.has(id) || [...managed.values()].some((entry) => entry.sessionID === id))
        continue
      idleWaiters.delete(id)
      yield* Deferred.succeed(deferred, true)
    }
    const shouldStop = yield* SynchronizedRef.modify(ref, (state) => {
      if (state.phase !== "draining" || state.active.size > 0 || state.leases.size > 0 || managed.size > 0)
        return [false, state] as const
      return [true, { ...state, phase: "quiescent" }] as const
    })
    if (!shouldStop) return
    yield* Effect.logInfo("restart diagnostic quiescence transition", {
      phase: "draining -> quiescent -> stopping",
      lineage: identity.lineage,
      instance: identity.instance,
    })
    yield* Deferred.succeed(drained, undefined).pipe(Effect.ignore)
    yield* SynchronizedRef.update(ref, (state) => ({ ...state, phase: "stopping" as const }))
    yield* Deferred.succeed(stopped, { action: SynchronizedRef.getUnsafe(ref).action! }).pipe(Effect.ignore)
    yield* Effect.logInfo("runtime quiescent", { lineage: identity.lineage, instance: identity.instance })
  })

  Effect.runSync(
    Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        yield* withDurablePermit(
          SynchronizedRef.update(
            ref,
            (local): LocalState =>
              local.phase !== "running"
                ? local
                : {
                    ...local,
                    phase: "draining",
                    action: "shutdown",
                    drainStarted: true,
                  },
          ),
        )
        yield* Deferred.succeed(draining, undefined).pipe(Effect.ignore)
        for (const entry of managed.values()) entry.cancel()
        yield* checkQuiescent()
      }),
    ),
  )

  const parkRetrying = Effect.fnUntraced(function* () {
    const ids = [...SynchronizedRef.getUnsafe(ref).active.entries()]
      .filter(([, execution]) => execution.mode === "retry_wait")
      .map(([sessionID]) => sessionID)
    yield* Effect.logInfo("restart diagnostic retry executions selected for immediate parking", {
      sessionIDs: ids,
      count: ids.length,
      lineage: identity.lineage,
      instance: identity.instance,
    })
    yield* Effect.forEach(ids, park, { concurrency: "unbounded", discard: true })
  })

  const request = Effect.fn("RuntimeLifecycle.request")(function* (action: Action) {
    const result = yield* withDurablePermit(
      SynchronizedRef.modify(
        ref,
        (state): readonly [{ accepted: boolean; action?: Action; started: boolean }, LocalState] => {
          if (state.phase === "running") {
            return [
              { accepted: true, action, started: true },
              { ...state, phase: "draining", action, drainStarted: true },
            ] as const
          }
          if (state.action === action) return [{ accepted: true, action, started: false }, state] as const
          return [{ accepted: false, action: state.action, started: false }, state] as const
        },
      ),
    )
    if (result.accepted) {
      yield* Deferred.succeed(draining, undefined).pipe(Effect.ignore)
      yield* Effect.logInfo("runtime draining requested", {
        action,
        lineage: identity.lineage,
        instance: identity.instance,
      })
      if (result.started) {
        const local = SynchronizedRef.getUnsafe(ref).active
        yield* Effect.logInfo("restart diagnostic drain local execution snapshot", {
          action,
          count: local.size,
          lineage: identity.lineage,
          instance: identity.instance,
        })
        yield* Effect.forEach(
          [...local.entries()],
          ([sessionID, execution]) =>
            Effect.logInfo("restart diagnostic drain local execution", {
              sessionID,
              fence: execution.fence,
              leases: execution.leases,
              mode: execution.mode,
              retryAt: execution.retryAt,
              lineage: identity.lineage,
              instance: identity.instance,
            }),
          { concurrency: "unbounded", discard: true },
        )
      }
      yield* parkRetrying()
      yield* checkQuiescent()
    }
    return yield* status()
  })

  const rejectAdmission = (input: AdmissionInput, reason: string, row?: Row) =>
    Effect.gen(function* () {
      yield* rejectRetired(input)
      yield* Effect.logWarning("restart diagnostic admission durable claim failed", {
        sessionID: input.sessionID,
        reason,
        observed: row ? rowFields(row) : undefined,
        currentRuntimeLineage: identity.lineage,
        currentRuntimeInstance: identity.instance,
      })
      return yield* new RuntimeDrainingError({ message: reason })
    })

  const admitDurably = Effect.fnUntraced(
    function* (input: AdmissionInput, row: Row | undefined) {
      const database = databaseRef.current ?? (yield* Database.Service)
      const rootAdmission = yield* SessionHandoffRecovery.CurrentRootAdmission
      const taskAdmission = yield* SessionHandoffRecovery.CurrentNewTask
      const newTask =
        rootAdmission &&
        taskAdmission &&
        input.parentSessionID === rootAdmission.sessionID &&
        input.parentMessageID === taskAdmission.parentMessageID &&
        input.parentCallID === taskAdmission.parentCallID &&
        input.parentMode === "foreground" &&
        (yield* SessionHandoffEnrollment.newTaskAllowed(database, input.sessionID, {
          ownerLineage: identity.lineage,
          ownerInstance: identity.instance,
        }))
      const ownerChange = !row || row.owner_instance !== identity.instance
      const sessionIDs =
        input.parentSessionID === undefined ? [input.sessionID] : [input.sessionID, input.parentSessionID]
      const checkRecovery =
        input.recoveryFence === undefined &&
        (!ownerChange || (yield* SessionHandoffRecovery.mayMatchAdmission(database, sessionIDs)))
      if (checkRecovery && !newTask && (yield* SessionHandoffRecovery.heldAny(database, sessionIDs)))
        return yield* new RuntimeDrainingError({
          message: "Enrolled execution is held for guarded same-input recovery",
        })
      if (checkRecovery && ownerChange) {
        const protectedIDs = yield* SessionHandoffRecovery.installStartupHolds(
          database,
          identity.instance,
          (sessionID) => verifyOwner(sessionID).pipe(Effect.provideService(Database.Service, database), Effect.orDie),
        )
        if (
          protectedIDs.includes(input.sessionID) &&
          !(!row && input.parentSessionID && SynchronizedRef.getUnsafe(ref).active.has(input.parentSessionID))
        )
          return yield* new RuntimeDrainingError({
            message: "Enrolled ownership changes require guarded same-input recovery",
          })
      }
      yield* rejectRetired(input)
      yield* Effect.logInfo("restart diagnostic admission durable claim beginning", {
        sessionID: input.sessionID,
        observed: row ? rowFields(row) : undefined,
        currentRuntimeLineage: identity.lineage,
        currentRuntimeInstance: identity.instance,
        processIdentityAvailable: owner !== undefined,
      })

      // Bind the turn in the admission transaction. Nested leases share the fence;
      // a later interactive execution gets a new one even if goal.running survives.
      const bindTurn = (fence: number) => database.db.run(sql`
        UPDATE session SET metadata = json_set(coalesce(metadata, '{}'), '$.unattendedTurn',
          json_object('messageID', ${input.unattendedMessageID ?? null}, 'fence', ${fence}))
        WHERE id = ${input.sessionID}`)
      if (!row) {
        const inserted = decodeRow(
          yield* database.db.get<Row>(sql`
          INSERT INTO runtime_execution
            (id, session_id, directory, owner_lineage, owner_instance, owner_host, owner_machine_id, owner_boot_id,
             owner_pid_namespace, owner_pid, owner_start_time, fence, state, desired_active, retry_at,
             parent_session_id, parent_message_id, parent_call_id, parent_mode, recovery_attempts,
             time_created, time_updated)
            SELECT
              ${input.sessionID}, ${input.sessionID}, ${input.directory}, ${identity.lineage}, ${identity.instance},
              ${owner?.host ?? null}, ${owner?.machineID ?? null}, ${owner?.bootID ?? null},
              ${owner?.pidNamespace ?? null}, ${owner?.pid ?? null}, ${owner?.startTime ?? null},
             0, ${"active"}, 1, NULL, ${input.parentSessionID ?? null}, ${input.parentMessageID ?? null},
              ${input.parentCallID ?? null}, ${input.parentMode ?? null}, 0, ${Date.now()}, ${Date.now()}
            WHERE ${input.parentCallID === undefined ? 1 : 0} = 1
              OR NOT EXISTS (
                SELECT 1 FROM runtime_execution
                WHERE session_id = ${input.parentSessionID ?? null} AND state = ${"cancelled"}
              )
          ON CONFLICT (session_id) DO NOTHING
          RETURNING *
        `),
        )
        if (!inserted) {
          yield* rejectRetired(input)
          const current = yield* read(input.sessionID)
          yield* Effect.logWarning("restart diagnostic admission durable claim failed", {
            sessionID: input.sessionID,
            reason: current ? "insert compare-and-set conflict" : "insert returned no row",
            current: current ? rowFields(current) : undefined,
            currentRuntimeLineage: identity.lineage,
            currentRuntimeInstance: identity.instance,
          })
          if (current) return yield* rejectAdmission(input, "Session was admitted by another runtime", current)
          return yield* Effect.die(
            new RuntimeFencedTransitionError({
              message: `Durable admission failed for session ${input.sessionID}`,
              sessionID: input.sessionID,
              operation: "admit",
            }),
          )
        }
        yield* Effect.logInfo("restart diagnostic admission durable claim succeeded", {
          ...rowFields(inserted),
          takeover: false,
          currentRuntimeInstance: identity.instance,
        })
        if (input.unattendedMessageID) yield* bindTurn(inserted.fence)
        return { row: inserted, manualRecovery: false }
      }

      const unverifiedTakeover =
        row.state === "active" &&
        row.owner_instance !== identity.instance &&
        input.manualRecovery === true &&
        ownerLiveness(row, owner) !== "live"
      const manualRecovery = unverifiedTakeover || (input.manualRecovery === true && row.state === "recovery_needed")
      if (
        row.state === "active" &&
        (row.owner_lineage !== identity.lineage || row.owner_instance !== identity.instance)
      ) {
        if (row.owner_lineage !== identity.lineage || !unverifiedTakeover)
          return yield* rejectAdmission(input, "Session is owned by another runtime", row)
      }
      if (input.rejectCancelled && row.state === "cancelled")
        return yield* rejectAdmission(input, "Session was cancelled before background notification delivery", row)
      if (input.rejectRecoveryNeeded && row.state === "recovery_needed")
        return yield* rejectAdmission(
          input,
          "Session requires manual continuation before background notification delivery",
          row,
        )
      if (row.state === "parked") return yield* rejectAdmission(input, "Session is parked for recovery", row)
      if (row.state === "retry_wait") return yield* rejectAdmission(input, "Session is waiting for retry", row)
      if (row.state === "recovery_needed" && row.owner_lineage !== identity.lineage) {
        return yield* rejectAdmission(input, "Session requires recovery by its owning server identity", row)
      }
      if (!(["active", "completed", "cancelled", "recovery_needed"] as ExecutionState[]).includes(row.state)) {
        return yield* rejectAdmission(input, `Session cannot be admitted from state ${row.state}`, row)
      }

      const takeover = row.state !== "active" || unverifiedTakeover
      const nextFence = takeover ? row.fence + 1 : row.fence
      const parentSessionID =
        row.state === "active" ? row.parent_session_id : (input.parentSessionID ?? row.parent_session_id)
      const parentMessageID =
        row.state === "active" ? row.parent_message_id : (input.parentMessageID ?? row.parent_message_id)
      const parentCallID = row.state === "active" ? row.parent_call_id : (input.parentCallID ?? row.parent_call_id)
      const parentMode =
        row.state === "active" && row.parent_mode === "background"
          ? "background"
          : (input.parentMode ?? row.parent_mode)
      const claimed = decodeRow(
        yield* database.db.get<Row>(sql`
        UPDATE runtime_execution
        SET directory = ${input.directory}, owner_lineage = ${identity.lineage}, owner_instance = ${identity.instance},
            owner_host = ${owner?.host ?? null}, owner_machine_id = ${owner?.machineID ?? null},
            owner_boot_id = ${owner?.bootID ?? null}, owner_pid_namespace = ${owner?.pidNamespace ?? null},
            owner_pid = ${owner?.pid ?? null}, owner_start_time = ${owner?.startTime ?? null},
            fence = ${nextFence}, state = ${"active"}, desired_active = 1, retry_at = NULL,
            recovery_attempts = ${takeover && !manualRecovery ? 0 : row.recovery_attempts},
            recovery_preparation_attempts = ${takeover ? 0 : row.recovery_preparation_attempts},
            parent_session_id = ${parentSessionID},
            parent_message_id = ${parentMessageID},
            parent_call_id = ${parentCallID},
            parent_mode = ${parentMode},
            parent_notification_state = CASE
              WHEN ${parentCallID} IS NOT ${row.parent_call_id} THEN NULL
              ELSE parent_notification_state
            END,
            time_updated = ${Date.now()}
        WHERE session_id = ${row.session_id}
          AND owner_lineage = ${row.owner_lineage}
          AND owner_instance = ${row.owner_instance}
          AND fence = ${row.fence}
          AND state = ${row.state}
          AND desired_active = ${row.desired_active}
           AND (${input.rejectCancelled ? 0 : 1} = 1 OR state <> ${"cancelled"})
           AND (${input.rejectRecoveryNeeded ? 0 : 1} = 1 OR state <> ${"recovery_needed"})
           AND (
             ${input.parentCallID === undefined ? 1 : 0} = 1
             OR NOT EXISTS (
               SELECT 1 FROM runtime_execution parent
               WHERE parent.session_id = ${input.parentSessionID ?? null} AND parent.state = ${"cancelled"}
             )
           )
        RETURNING *
      `),
      )
      if (!claimed) {
        yield* rejectRetired(input)
        const current = yield* read(input.sessionID)
        yield* Effect.logWarning("restart diagnostic admission durable claim failed", {
          sessionID: input.sessionID,
          reason: "compare-and-set conflict",
          observed: rowFields(row),
          current: current ? rowFields(current) : undefined,
          currentRuntimeLineage: identity.lineage,
          currentRuntimeInstance: identity.instance,
        })
        return yield* Effect.die(
          new RuntimeFencedTransitionError({
            message: `Durable admission compare-and-set failed for session ${input.sessionID}`,
            sessionID: input.sessionID,
            operation: "admit",
          }),
        )
      }
      if (manualRecovery)
        yield* Effect.logWarning("session explicitly continued despite unverifiable prior owner", {
          sessionID: input.sessionID,
          previousOwnerInstance: row.owner_instance,
          previousOwnerPID: row.owner_pid,
          newFence: claimed.fence,
          note: "Uncertain tools are reconciled before the new model turn; verify state because the prior process may still be running.",
        })
      yield* Effect.logInfo("restart diagnostic admission durable claim succeeded", {
        ...rowFields(claimed),
        takeover,
        previousOwnerInstance: row.owner_instance,
        currentRuntimeInstance: identity.instance,
        manualRecovery,
      })
      if (input.unattendedMessageID) yield* bindTurn(claimed.fence)
      return { row: claimed, manualRecovery }
    },
    (effect) =>
      Effect.gen(function* () {
        const database = databaseRef.current ?? (yield* Database.Service)
        return yield* database.db.transaction(() => effect, { behavior: "immediate" })
      }),
  )

  const finishStartupRecovery = Effect.fn("RuntimeLifecycle.finishStartupRecovery")(function* (options?: {
    traceReady: true
  }) {
    if (!startupReady || Deferred.isDoneUnsafe(startupReady)) return
    const release = Deferred.succeed(startupReady, undefined)
    if (!options?.traceReady) {
      yield* release
      return
    }
    yield* traceStartup(
      release.pipe(
        Effect.tap((released) => (released ? RecoveryTrace.event("startup-ready") : Effect.void)),
        RecoveryTrace.phase("startup-ready"),
      ),
    )
  })

  const recoveryPrepared = Effect.fn("RuntimeLifecycle.recoveryPrepared")(function* (sessionID: string) {
    const current = SynchronizedRef.getUnsafe(ref).active.get(sessionID)
    const row = yield* read(sessionID).pipe(RecoveryTrace.phase("validate-preparation-owner-fence"))
    const owned =
      !!current &&
      row?.state === "active" &&
      row.owner_lineage === identity.lineage &&
      row.owner_instance === identity.instance &&
      row.fence === current.fence
    const database = databaseRef.current ?? (yield* Database.Service)
    const prepared =
      !!owned &&
      !!(yield* database.db
        .get(
          sql`
        UPDATE runtime_execution SET recovery_preparation_attempts = 0, time_updated = ${Date.now()}
        WHERE session_id = ${sessionID}
          AND owner_lineage = ${identity.lineage}
          AND owner_instance = ${identity.instance}
          AND fence = ${current.fence}
          AND state = ${"active"}
          AND desired_active = 1
        RETURNING session_id
       `,
        )
        .pipe(RecoveryTrace.phase("persist-recovery-prepared")))
    yield* RecoveryTrace.event("preparation-ownership-checked", { owned, prepared })
    if (prepared) recoveryPreparedSessions.add(sessionID)
    if (prepared) yield* releaseRecoverySetup(sessionID)
    yield* settleStartupPending(sessionID, prepared).pipe(RecoveryTrace.phase("settle-startup-pending"))
    if (prepared) yield* RecoveryTrace.settled("prepared")
  })

  const authorizeChild = Effect.fn("RuntimeLifecycle.authorizeChild")(function* (
    sessionID: string,
    parentSessionID: string,
    parentFence: number,
  ) {
    const prompt = {}
    const runner = {}
    yield* Effect.acquireRelease(
      SynchronizedRef.modifyEffect(ref, (state) =>
        Effect.gen(function* () {
          if (childTaskOwners.has(sessionID))
            return yield* new RuntimeDrainingError({ message: "Managed child already has a foreground Task owner" })
          childTaskOwners.set(sessionID, prompt)
          return [undefined, state] as const
        }),
      ),
      () =>
        Effect.sync(() => {
          if (childTaskOwners.get(sessionID) === prompt) childTaskOwners.delete(sessionID)
          childAuthorizations.delete(prompt)
          childAuthorizations.delete(runner)
        }),
    )
    const state = SynchronizedRef.getUnsafe(ref)
    if (state.active.get(parentSessionID)?.fence !== parentFence || !state.leases.has(parentSessionID))
      return yield* new RuntimeDrainingError({ message: "Managed child requires its live foreground parent" })
    const database = databaseRef.current ?? (yield* Database.Service)
    yield* ManagedCommand.reserveChild(database, sessionID, parentSessionID, parentFence).pipe(
      Effect.mapError(() => new RuntimeDrainingError({ message: "Managed child authorization was fenced" })),
    )
    const binding = { sessionID, parentSessionID, parentFence }
    childAuthorizations.set(prompt, binding)
    childAuthorizations.set(runner, binding)
    return { prompt, runner }
  })

  const checkSteeringAdmission = Effect.fn("RuntimeLifecycle.checkSteeringAdmission")(function* (
    input: AdmissionInput,
  ) {
    yield* rejectRetired(input)
    const row = yield* read(input.sessionID)
    const state = SynchronizedRef.getUnsafe(ref)
    if (state.phase !== "running") return yield* rejectAdmission(input, "Runtime is draining", row)
    const globalRecovery = startupReady && !Deferred.isDoneUnsafe(startupReady)
    if (globalRecovery || state.startupPending.has(input.sessionID)) {
      const snapshot = trace.snapshot(globalRecovery ? undefined : input.sessionID)
      return yield* rejectAdmission(
        input,
        `${globalRecovery ? "Runtime startup recovery" : "Target recovery"} is still preparing; phase=${snapshot?.phase ?? "unknown"}; elapsedMs=${snapshot?.elapsedMs ?? "unknown"}. This attempt did not admit steering; retry later with the same requestID.`,
        row,
      )
    }
    if (state.cancelling.has(input.sessionID))
      return yield* rejectAdmission(input, "Target cancellation is in progress; retry after explicit continuation", row)
    const database = databaseRef.current ?? (yield* Database.Service)
    if (yield* SessionCooperativePause.active(database, input.sessionID).pipe(Effect.orDie))
      return yield* rejectAdmission(input, "Session has an explicit cooperative pause barrier", row)
    if (yield* SessionHandoffRecovery.held(database, input.sessionID).pipe(Effect.orDie))
      return yield* rejectAdmission(input, "Enrolled execution is held for guarded same-input recovery", row)

    const local = state.active.get(input.sessionID)
    if ((!row || row.state === "completed") && !local && !state.leases.has(input.sessionID)) return
    if (
      row?.desired_active === 1 &&
      (row.state === "active" || row.state === "retry_wait") &&
      row.owner_lineage === identity.lineage &&
      row.owner_instance === identity.instance &&
      row.fence === local?.fence &&
      row.state === local.mode
    )
      return
    return yield* rejectAdmission(input, "Target is cancelled, held, finalizing, or owned by another runtime", row)
  })

  const admit = Effect.fn("RuntimeLifecycle.admit")(function* (input: AdmissionInput, options?: { noWait?: boolean }) {
    yield* rejectRetired(input)
    if (process.env.OPENCODE_MANAGED_PROFILE === "1" && input.parentMode === "background")
      return yield* new RuntimeDrainingError({ message: "Managed child execution must remain foreground" })
    if (
      process.env.OPENCODE_MANAGED_PROFILE === "1" &&
      process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST &&
      process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST.trim() !== "[]"
    )
      return yield* new RuntimeDrainingError({ message: "Managed model execution requires an empty plugin allowlist" })
    if (startupReady && input.recoveryFence === undefined && !Deferred.isDoneUnsafe(startupReady)) {
      if (options?.noWait) return yield* rejectAdmission(input, "Runtime startup recovery is in progress")
      yield* Deferred.await(startupReady).pipe(Effect.interruptible)
    }
    while (true) {
      const wait = yield* SynchronizedRef.modifyEffect(
        ref,
        Effect.fnUntraced(function* (state) {
          yield* rejectRetired(input)
          const row = yield* read(input.sessionID)
          if (
            yield* SessionCooperativePause.active(
              databaseRef.current ?? (yield* Database.Service),
              input.sessionID,
            ).pipe(Effect.orDie)
          )
            return yield* rejectAdmission(input, "Session has an explicit cooperative pause barrier", row)
          const local = state.active.get(input.sessionID)
          if (
            input.recoveryFence !== undefined &&
            (!local?.recoveryOwner ||
              local.mode !== "active" ||
              local.fence !== input.recoveryFence ||
              row?.fence !== input.recoveryFence ||
              row.owner_lineage !== identity.lineage ||
              row.owner_instance !== identity.instance ||
              row.desired_active !== 1 ||
              row.state !== "active")
          )
            return yield* rejectAdmission(input, "Recovery admission is no longer owned by this runtime", row)
          const cancelling = state.cancelling.get(input.sessionID)
          if (options?.noWait && cancelling)
            return yield* rejectAdmission(input, "Target cancellation is in progress", row)
          if (cancelling)
            return [{ _tag: "wait" as const, deferred: cancelling.deferred } as AdmissionDecision, state] as const
          const recovering = state.startupPending.get(input.sessionID)
          if (options?.noWait && recovering && input.recoveryFence === undefined)
            return yield* rejectAdmission(input, "Target recovery is still preparing", row)
          if (recovering && input.recoveryFence === undefined)
            return [{ _tag: "wait" as const, deferred: recovering } as AdmissionDecision, state] as const
          if (state.phase !== "running") {
            return yield* new RuntimeDrainingError({ message: "Runtime is draining" })
          }

          const parentMode = state.parentModeOverrides.get(input.sessionID)
          const admissionInput = parentMode ? { ...input, parentMode } : input
          if (process.env.OPENCODE_MANAGED_PROFILE === "1") {
            const database = databaseRef.current ?? (yield* Database.Service)
            const projected = yield* database.db.get<{
              parent_id: string | null
              managed_parent_id: string | null
            }>(sql`
              SELECT s.parent_id, m.parent_session_id AS managed_parent_id FROM session s
              LEFT JOIN managed_session_member m ON m.session_id = s.id WHERE s.id = ${input.sessionID}`)
            if (
              projected?.parent_id ||
              projected?.managed_parent_id ||
              row?.parent_session_id ||
              input.parentSessionID
            ) {
              const authorized = input.managedChildAuthorization
                ? childAuthorizations.get(input.managedChildAuthorization)
                : undefined
              const parent = authorized ? yield* read(authorized.parentSessionID) : undefined
              if (
                !authorized ||
                authorized.sessionID !== input.sessionID ||
                authorized.parentSessionID !== projected?.parent_id ||
                authorized.parentSessionID !== projected.managed_parent_id ||
                (input.parentSessionID !== undefined && authorized.parentSessionID !== input.parentSessionID) ||
                state.active.get(authorized.parentSessionID)?.fence !== authorized.parentFence ||
                !state.leases.has(authorized.parentSessionID) ||
                parent?.owner_instance !== identity.instance ||
                parent.fence !== authorized.parentFence ||
                parent.state !== "active" ||
                parent.desired_active !== 1
              )
                return yield* new RuntimeDrainingError({
                  message: "Managed foreground child requires private Task authorization",
                })
            }
          }
          if (input.rejectCancelled && row?.state === "cancelled")
            return yield* rejectAdmission(input, "Session was cancelled", row)
          const lease = state.leases.get(input.sessionID)
          if (lease && (!local || row?.desired_active !== 1 || row.state !== "active" || row.fence !== lease.fence)) {
            if (options?.noWait) return yield* rejectAdmission(input, "Target execution is transitioning", row)
            return [{ _tag: "wait" as const, deferred: lease.released } as AdmissionDecision, state] as const
          }
          if (local && (row?.desired_active !== 1 || row.state !== "active" || row.fence !== local.fence)) {
            if (options?.noWait) return yield* rejectAdmission(input, "Target execution is transitioning", row)
            const deferred = idleWaiters.get(input.sessionID) ?? Deferred.makeUnsafe<boolean>()
            idleWaiters.set(input.sessionID, deferred)
            return [{ _tag: "wait" as const, deferred } as AdmissionDecision, state] as const
          }
          if (local) {
            if (
              local.mode !== "active" ||
              !row ||
              row.state !== "active" ||
              row.owner_lineage !== identity.lineage ||
              row.owner_instance !== identity.instance ||
              row.fence !== local.fence
            ) {
              return yield* rejectAdmission(admissionInput, "Session is no longer owned by this runtime", row)
            }
            const claimed = yield* admitDurably(admissionInput, row)
            if (input.managedChildAuthorization) childAuthorizations.delete(input.managedChildAuthorization)
            const active = new Map(state.active)
            active.set(input.sessionID, {
              ...local,
              fence: claimed.row.fence,
              leases: local.leases + 1,
              mode: "active",
            })
            const parentModeOverrides = new Map(state.parentModeOverrides)
            parentModeOverrides.delete(input.sessionID)
            return [
              {
                _tag: "admitted" as const,
                result: { manualRecovery: claimed.manualRecovery, fence: claimed.row.fence },
              } as AdmissionDecision,
              { ...state, active, leases: addLease(state, input.sessionID, claimed.row.fence), parentModeOverrides },
            ] as const
          }

          const database = databaseRef.current ?? (yield* Database.Service)
          const permit =
            process.env.OPENCODE_MANAGED_PROFILE === "1"
              ? yield* ManagedCommand.beginExecution(
                  database,
                  input.sessionID,
                  identity.instance,
                  input.parentSessionID,
                ).pipe(
                  Effect.catchTag("ManagedCommandAdmissionError", () =>
                    Effect.fail(
                      new RuntimeDrainingError({ message: "Managed execution requires a live root session" }),
                    ),
                  ),
                )
              : undefined
          const claimed = yield* admitDurably(admissionInput, row).pipe(
            Effect.onError(() =>
              permit ? ManagedCommand.settle(database, permit, true).pipe(Effect.asVoid, Effect.orDie) : Effect.void,
            ),
          )
          if (permit) executionPermits.set(input.sessionID, permit)
          if (input.managedChildAuthorization) childAuthorizations.delete(input.managedChildAuthorization)
          const active = new Map(state.active)
          active.set(input.sessionID, { fence: claimed.row.fence, leases: 1, mode: "active" })
          const parentModeOverrides = new Map(state.parentModeOverrides)
          parentModeOverrides.delete(input.sessionID)
          return [
            {
              _tag: "admitted" as const,
              result: { manualRecovery: claimed.manualRecovery, fence: claimed.row.fence },
            } as AdmissionDecision,
            { ...state, active, leases: addLease(state, input.sessionID, claimed.row.fence), parentModeOverrides },
          ] as const
        }),
      )
      if (wait._tag === "admitted") return wait.result
      if (!(yield* Deferred.await(wait.deferred).pipe(Effect.interruptible)))
        return yield* rejectAdmission(
          input,
          "Automatic session recovery could not safely prepare the existing execution",
        )
    }
  })

  // Execution slots can be cancelled/parked independently of the fibers holding admitted leases.
  function addLease(state: LocalState, sessionID: string, fence: number) {
    const leases = new Map(state.leases)
    const current = leases.get(sessionID)
    leases.set(sessionID, {
      fence,
      count: (current?.count ?? 0) + 1,
      released: current?.released ?? Deferred.makeUnsafe<boolean>(),
    })
    return leases
  }

  const releaseLease = Effect.fnUntraced(function* (state: LocalState, sessionID: string, fence?: number) {
    const current = state.leases.get(sessionID)
    if (!current || (fence !== undefined && current.fence !== fence)) return state
    const leases = new Map(state.leases)
    if (current.count > 1) leases.set(sessionID, { ...current, count: current.count - 1 })
    if (current.count === 1) {
      const permit = executionPermits.get(sessionID)
      if (permit) {
        const database = databaseRef.current ?? (yield* Database.Service)
        yield* ManagedCommand.settle(database, permit, true)
        executionPermits.delete(sessionID)
      }
      leases.delete(sessionID)
      yield* Deferred.succeed(current.released, true)
    }
    return { ...state, leases }
  })

  // Parked parents keep their old owner until all foreground children have recovered.
  const waitingParents = new Map<string, Row>()
  const canCancel = (sessionID: string, target: CancellationTarget) => {
    if (target.ownerLineage !== identity.lineage) return false
    if (target.ownerInstance === identity.instance) return true
    const parent = waitingParents.get(sessionID)
    return parent?.owner_instance === target.ownerInstance && parent.fence === target.fence
  }

  const acquireCancellation = Effect.fnUntraced(function* (
    sessionID: string,
    expected?: CancellationTarget,
    beforeRevoke?: Effect.Effect<void>,
  ) {
    const database = databaseRef.current ?? (yield* Database.Service)
    const none: { session_id: string; fence: number }[] = []
    const decision = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(
        function* (state) {
          if (expected) {
            if (!canCancel(sessionID, expected))
              return [
                { owner: false as boolean, cancelled: [] as string[], recoveryRevocations: none, skipped: true },
                state,
              ] as const
            const row = yield* read(sessionID)
            if (
              !row ||
              row.owner_lineage !== expected.ownerLineage ||
              row.owner_instance !== expected.ownerInstance ||
              (row.owner_instance !== identity.instance && row.state !== "parked") ||
              row.fence !== expected.fence ||
              row.desired_active !== 1
            )
              return [
                { owner: false as boolean, cancelled: [] as string[], recoveryRevocations: none, skipped: true },
                state,
              ] as const
          }
          if (state.cancelling.has(sessionID)) {
            // A parent Stop marks descendants before their own queue has been blocked.
            if (!expected && beforeRevoke) yield* beforeRevoke
            return [{ owner: false as boolean, cancelled: [] as string[], recoveryRevocations: none }, state] as const
          }
          if (beforeRevoke) yield* beforeRevoke
          const cancelling = new Map(state.cancelling)
          cancelling.set(sessionID, { deferred: Deferred.makeUnsafe<boolean>(), rootSessionID: sessionID })
          // Independent commands use their durable permit as the generation, even without an execution row.
          yield* database.db.run(sql`
          WITH RECURSIVE descendants(id) AS (
            SELECT ${sessionID}
            UNION SELECT session_id FROM managed_command WHERE root_session_id = ${sessionID}
            UNION SELECT s.id FROM session s JOIN descendants d ON s.parent_id = d.id
            UNION SELECT e.session_id FROM runtime_execution e JOIN descendants d ON e.parent_session_id = d.id
          ) UPDATE managed_command SET state = 'unknown', time_updated = ${Date.now()}
            WHERE session_id IN (SELECT id FROM descendants) AND owner_instance <> ${identity.instance}
              AND state IN ('pending', 'running')
        `)
          if (yield* RuntimeRetirement.lookup(database, sessionID)) {
            const members = yield* database.db.all<{ session_id: string }>(sql`
            SELECT session_id FROM runtime_retirement_member WHERE root_session_id = ${sessionID}
            UNION SELECT ${sessionID} AS session_id
          `)
            for (const member of members) {
              if (cancelling.has(member.session_id)) continue
              cancelling.set(member.session_id, { deferred: Deferred.makeUnsafe<boolean>(), rootSessionID: sessionID })
            }
            // Fence revocation is not evidence that the caller has interrupted and joined the work.
            return [
              {
                owner: true as boolean,
                cancelled: members.map((member) => member.session_id),
                recoveryRevocations: none,
              },
              { ...state, cancelling },
            ] as const
          }
          const row = yield* read(sessionID)
          if (!row || row.owner_lineage !== identity.lineage)
            return [
              { owner: true as boolean, cancelled: [] as string[], recoveryRevocations: none },
              { ...state, cancelling },
            ] as const
          if (
            ![
              "active",
              "retry_wait",
              "parked",
              "waiting_child",
              "completed",
              "cancelled",
              "recovery_needed",
              "cooperative_paused",
            ].includes(row.state)
          )
            return [
              { owner: true as boolean, cancelled: [] as string[], recoveryRevocations: none },
              { ...state, cancelling },
            ] as const

          const updated = yield* database.db.all<{ session_id: string; fence: number }>(sql`
          WITH RECURSIVE descendants(session_id) AS (
            SELECT ${sessionID}
            UNION
            SELECT child.session_id
            FROM runtime_execution child
            JOIN descendants parent ON child.parent_session_id = parent.session_id
          )
          UPDATE runtime_execution
          SET state = ${"cancelled"}, desired_active = 0, fence = fence + 1, retry_at = NULL,
              time_updated = ${Date.now()}
          WHERE session_id IN (SELECT session_id FROM descendants)
            AND owner_lineage = ${identity.lineage}
            AND (
              state IN ('active', 'retry_wait', 'parked', 'waiting_child', 'cooperative_paused')
              OR (session_id = ${sessionID} AND state = ${"completed"})
              OR (session_id = ${sessionID} AND state = ${"recovery_needed"})
            )
            AND desired_active = 1
            AND (
              session_id <> ${sessionID}
              OR (owner_instance = ${row.owner_instance} AND fence = ${row.fence}
                  AND state = ${row.state} AND desired_active = ${row.desired_active})
            )
          RETURNING session_id, fence
        `)
          const startupPending = new Map(state.startupPending)
          const parentModeOverrides = new Map(state.parentModeOverrides)
          for (const item of updated) {
            yield* SessionCooperativePause.boundary(database, item.session_id, {
              ownerLineage: row.owner_lineage,
              ownerInstance: row.owner_instance,
              fence: row.fence,
            }).pipe(Effect.orDie)
            parentModeOverrides.delete(item.session_id)
            if (!cancelling.has(item.session_id))
              cancelling.set(item.session_id, { deferred: Deferred.makeUnsafe<boolean>(), rootSessionID: sessionID })
            const recovering = startupPending.get(item.session_id)
            if (recovering) {
              yield* Deferred.succeed(recovering, false).pipe(Effect.ignore)
            }
            startupPending.delete(item.session_id)
          }
          if (updated.length > 0)
            yield* Effect.logInfo("runtime execution cancelled by user", {
              sessionID,
              previousState: row.state,
              cancelledExecutions: updated.length,
              lineage: identity.lineage,
              instance: identity.instance,
            })
          return [
            { owner: true as boolean, cancelled: updated.map((item) => item.session_id), recoveryRevocations: updated },
            { ...state, cancelling, startupPending, parentModeOverrides },
          ] as const
        },
        (effect) => database.db.transaction(() => effect, { behavior: "immediate" }),
      ),
    )
    for (const item of decision.recoveryRevocations) {
      const local = SynchronizedRef.getUnsafe(ref).active.get(item.session_id)
      if (local?.retryRevoked && local.fence === item.fence - 1) yield* Deferred.succeed(local.retryRevoked, undefined)
    }
    return decision
  })

  const cancel = Effect.fn("RuntimeLifecycle.cancel")(
    (
      sessionID: string,
      expected?: CancellationTarget,
      beforeRevoke?: Effect.Effect<void>,
      afterRevoke?: Effect.Effect<void>,
    ) =>
      Effect.acquireUseRelease(
        acquireCancellation(sessionID, expected, beforeRevoke),
        (decision) =>
          Effect.gen(function* () {
            if ("skipped" in decision) return false
            for (const revoked of decision.recoveryRevocations)
              yield* trace.cancelled(revoked.session_id, revoked.fence - 1)
            for (const id of [sessionID, ...decision.cancelled]) retryWakes.delete(id)
            if (decision.owner && afterRevoke) yield* afterRevoke
            if (managed.size > 0) {
              const database = databaseRef.current ?? (yield* Database.Service)
              const commands = yield* database.db.all<{ session_id: string }>(sql`
              WITH RECURSIVE descendants(id) AS (
                SELECT ${sessionID}
                UNION SELECT session_id FROM managed_command WHERE root_session_id = ${sessionID}
                UNION SELECT s.id FROM session s JOIN descendants d ON s.parent_id = d.id
                UNION SELECT e.session_id FROM runtime_execution e JOIN descendants d ON e.parent_session_id = d.id
              ) SELECT id AS session_id FROM descendants
            `)
              for (const entry of managed.values())
                if (commands.some((command) => command.session_id === entry.sessionID)) entry.cancel()
            }
            if (!decision.owner) return false
            yield* Effect.logInfo("runtime cancellation acquired", {
              sessionID,
              cancelledExecutions: decision.cancelled.length,
            })
            yield* Effect.forEach([sessionID, ...decision.cancelled], notifyParentIdle, {
              concurrency: "unbounded",
              discard: true,
            })
            if (decision.cancelled.length > 0) yield* checkQuiescent()
            return true
          }),
        // Failure before ownership reaches the caller must not strand cancellation joiners.
        (decision, exit) => (decision.owner && Exit.isFailure(exit) ? finishCancel(sessionID) : Effect.void),
      ),
  )

  // Take the same lock as Stop before the queue transaction, never while holding its write lock.
  const withQueueResume: Interface["withQueueResume"] = (database, sessionID, transaction) =>
    SynchronizedRef.modifyEffect(ref, (state) =>
      Effect.gen(function* () {
        if (state.phase !== "running" || state.cancelling.has(sessionID) || state.startupPending.has(sessionID))
          return yield* new RuntimeDrainingError({ message: "Session cannot resume during drain, cancellation or recovery" })
        const restore = (empty: boolean) => Effect.gen(function* () {
          const row = decodeRow(yield* database.db.get(sql`SELECT * FROM runtime_execution WHERE session_id = ${sessionID}`))
          const parent = row?.parent_session_id ?? (yield* database.db.get<{ parent_id: string | null }>(sql`SELECT parent_id FROM session WHERE id = ${sessionID}`))?.parent_id
          if (
            (startupReady && !Deferred.isDoneUnsafe(startupReady)) ||
            (yield* RuntimeRetirement.lookup(database, sessionID, parent ?? undefined)) ||
            (yield* SessionHandoffRecovery.heldAny(database, parent ? [sessionID, parent] : [sessionID])) ||
            (yield* database.db.get(sql`SELECT 1 FROM session_handoff_recovery_queue_block
              WHERE session_id = ${sessionID} AND state IN ('owned', 'settling')`))
          ) return yield* new RuntimeDrainingError({ message: "Session is held for retirement or recovery" })
          if (row && !["completed", "active", "cancelled"].includes(row.state))
            return yield* new RuntimeDrainingError({ message: "Session is awaiting recovery or continuation" })
          if (!empty || row?.state !== "cancelled") return
          if (row.owner_lineage !== identity.lineage || state.leases.has(sessionID))
            return yield* new RuntimeDrainingError({ message: "Cancelled session is not eligible to resume" })
          // Restore idle eligibility without claiming a run or emitting a child completion notification.
          const updated = yield* database.db.get(sql`
            UPDATE runtime_execution SET state = 'completed', desired_active = 1, fence = fence + 1,
              parent_notification_state = NULL,
              time_updated = ${Date.now()}
            WHERE session_id = ${sessionID} AND owner_lineage = ${identity.lineage}
              AND owner_instance = ${row.owner_instance} AND fence = ${row.fence}
              AND state = 'cancelled' AND desired_active = 0
              AND NOT EXISTS (SELECT 1 FROM runtime_execution WHERE session_id = ${row.parent_session_id}
                AND state = 'cancelled')
            RETURNING fence`)
          if (!updated) return yield* new RuntimeDrainingError({ message: "Queue resume was fenced" })
        }).pipe(Effect.catchTag("EffectDrizzleQueryError", Effect.die))
        return [yield* transaction(restore), state] as const
      }),
    )

  const waitCancel = Effect.fn("RuntimeLifecycle.waitCancel")(function* (sessionID: string) {
    const marker = SynchronizedRef.getUnsafe(ref).cancelling.get(sessionID)
    if (marker) {
      yield* trace.eventFor(sessionID, "cancellation-deferred-wait")
      yield* Deferred.await(marker.deferred)
      yield* trace.eventFor(sessionID, "cancellation-deferred-resolved")
    }
  })

  const finishCancel = Effect.fn("RuntimeLifecycle.finishCancel")(function* (sessionID: string) {
    const deferreds = yield* SynchronizedRef.modify(ref, (state) => {
      const deferreds = [] as Deferred.Deferred<boolean>[]
      if (state.cancelling.get(sessionID)?.rootSessionID !== sessionID) return [deferreds, state] as const
      const cancelling = new Map(state.cancelling)
      for (const [id, marker] of cancelling) {
        if (marker.rootSessionID !== sessionID) continue
        cancelling.delete(id)
        deferreds.push(marker.deferred)
      }
      return [deferreds, { ...state, cancelling }] as const
    })
    yield* Effect.forEach(deferreds, (deferred) => Deferred.succeed(deferred, true), {
      concurrency: "unbounded",
      discard: true,
    })
    yield* checkQuiescent()
  }, Effect.uninterruptible)

  const waitForIdle = Effect.fn("RuntimeLifecycle.waitForIdle")(function* (sessionID: string) {
    // A paced startup claim has no lease yet. Preparation can also finish before the runner does.
    const pending = SynchronizedRef.getUnsafe(ref).startupPending.get(sessionID)
    if (pending) yield* Deferred.await(pending)
    const deferred = yield* SynchronizedRef.modify(ref, (state) => {
      if (
        !state.active.has(sessionID) &&
        !state.leases.has(sessionID) &&
        ![...managed.values()].some((entry) => entry.sessionID === sessionID)
      )
        return [undefined, state] as const
      const deferred = idleWaiters.get(sessionID) ?? Deferred.makeUnsafe<boolean>()
      idleWaiters.set(sessionID, deferred)
      return [deferred, state] as const
    })
    if (deferred) yield* Deferred.await(deferred)
  })

  const retireRoot = Effect.fn("RuntimeLifecycle.retireRoot")(function* (sessionID: string) {
    return yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        const database = databaseRef.current ?? (yield* Database.Service)
        const result = yield* RuntimeRetirement.retireRoot(database, sessionID)
        const startupPending = new Map(state.startupPending)
        const parentModeOverrides = new Map(state.parentModeOverrides)
        for (const id of result.sessionIDs) {
          const revoked = state.active.get(id)?.retryRevoked
          if (revoked) yield* Deferred.succeed(revoked, undefined)
          parentModeOverrides.delete(id)
          retryWakes.delete(id)
          recoveryPreparedSessions.delete(id)
          const pending = startupPending.get(id)
          if (pending) yield* Deferred.succeed(pending, false).pipe(Effect.ignore)
          startupPending.delete(id)
        }
        return [result, { ...state, startupPending, parentModeOverrides }] as const
      }),
    ).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          for (const entry of managed.values()) if (result.sessionIDs.includes(entry.sessionID)) entry.cancel()
        }),
      ),
      Effect.tap((result) => Effect.forEach(result.sessionIDs, notifyParentIdle, { discard: true })),
      Effect.uninterruptible,
    )
  })

  const verifyOwner = Effect.fn("RuntimeLifecycle.verifyOwner")(function* (
    sessionID: string,
    connection?: SessionHandoffRecovery.Connection,
  ) {
    const row = yield* read(sessionID, connection)
    if (!row || row.owner_lineage !== identity.lineage) return "unknown" as const
    return ownerLiveness(row, owner)
  })

  const reconstructChild = Effect.fn("RuntimeLifecycle.reconstructChild")(
    function* (input: ReconstructedChildInput) {
      if (process.env.OPENCODE_MANAGED_PROFILE === "1") return false
      const database = databaseRef.current ?? (yield* Database.Service)
      if (
        (yield* SessionHandoffRecovery.held(database, input.sessionID)) ||
        (yield* SessionHandoffRecovery.held(database, input.parentSessionID))
      )
        return false
      const parent = yield* read(input.parentSessionID)
      if (
        !parent ||
        parent.owner_lineage !== identity.lineage ||
        !["active", "waiting_child", "completed"].includes(parent.state) ||
        parent.desired_active !== 1 ||
        ownerLiveness(parent, owner) !== "dead"
      )
        return false

      const now = Date.now()
      const inserted = decodeRow(
        yield* database.db.get<Row>(sql`
        INSERT INTO runtime_execution
          (id, session_id, directory, owner_lineage, owner_instance, owner_host, owner_machine_id, owner_boot_id,
           owner_pid_namespace, owner_pid, owner_start_time, fence, state, desired_active, retry_at,
           parent_session_id, parent_message_id, parent_call_id, parent_mode, recovery_attempts,
           time_created, time_updated)
        SELECT
          ${input.sessionID}, ${input.sessionID}, ${input.directory}, parent.owner_lineage, parent.owner_instance,
          parent.owner_host, parent.owner_machine_id, parent.owner_boot_id, parent.owner_pid_namespace,
          parent.owner_pid, parent.owner_start_time, 0, ${"active"}, 1, NULL, parent.session_id,
          ${input.parentMessageID}, ${input.parentCallID}, ${input.parentMode}, 0, ${now}, ${now}
        FROM runtime_execution parent
        WHERE parent.session_id = ${input.parentSessionID}
          AND parent.directory = ${input.directory}
          AND parent.owner_lineage = ${parent.owner_lineage}
          AND parent.owner_instance = ${parent.owner_instance}
          AND parent.fence = ${parent.fence}
          AND parent.state = ${parent.state}
          AND parent.desired_active = 1
          AND NOT EXISTS (
            SELECT 1 FROM runtime_execution child WHERE child.session_id = ${input.sessionID}
          )
        RETURNING *
      `),
      )
      if (inserted) {
        yield* Effect.logWarning("runtime recovery reconstructed a missing Task child execution", {
          sessionID: input.sessionID,
          parentSessionID: input.parentSessionID,
          parentMessageID: input.parentMessageID,
          parentCallID: input.parentCallID,
          parentMode: input.parentMode,
          ownerInstance: inserted.owner_instance,
        })
        return true
      }
      return false
    },
    (effect) =>
      Effect.gen(function* () {
        const database = databaseRef.current ?? (yield* Database.Service)
        return yield* database.db.transaction(() => effect, { behavior: "immediate" })
      }),
  )

  const progress = Effect.fn("RuntimeLifecycle.progress")(function* (sessionID: string) {
    const current = SynchronizedRef.getUnsafe(ref).active.get(sessionID)
    if (!current) return
    const database = databaseRef.current ?? (yield* Database.Service)
    yield* database.db.get(sql`
      UPDATE runtime_execution
      SET recovery_attempts = 0, recovery_preparation_attempts = 0, time_updated = ${Date.now()}
      WHERE session_id = ${sessionID}
        AND owner_lineage = ${identity.lineage}
        AND owner_instance = ${identity.instance}
        AND fence = ${current.fence}
        AND state = ${"active"}
      RETURNING session_id
    `)
  })

  const setParentMode = Effect.fn("RuntimeLifecycle.setParentMode")(function* (
    sessionID: string,
    mode: "foreground" | "background",
  ) {
    if (process.env.OPENCODE_MANAGED_PROFILE === "1" && mode === "background")
      return yield* Effect.die(new Error("Managed child execution cannot be promoted"))
    yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        const row = yield* read(sessionID)
        if (
          !row ||
          row.owner_lineage !== identity.lineage ||
          !["active", "completed", "parked", "retry_wait", "waiting_child"].includes(row.state) ||
          (row.owner_instance !== identity.instance && ownerLiveness(row, owner) !== "dead")
        ) {
          const parentModeOverrides = new Map(state.parentModeOverrides)
          parentModeOverrides.set(sessionID, mode)
          return [undefined, { ...state, parentModeOverrides }] as const
        }
        const database = databaseRef.current ?? (yield* Database.Service)
        const updated = yield* database.db.get(sql`
          UPDATE runtime_execution
          SET parent_mode = ${mode},
              parent_notification_state = CASE
                WHEN ${mode} = 'background' AND state = 'completed'
                  THEN COALESCE(parent_notification_state, 'pending')
                ELSE parent_notification_state
              END,
              time_updated = ${Date.now()}
          WHERE session_id = ${sessionID}
            AND owner_lineage = ${row.owner_lineage}
            AND owner_instance = ${row.owner_instance}
            AND fence = ${row.fence}
            AND state = ${row.state}
            AND desired_active = ${row.desired_active}
          RETURNING session_id
        `)
        if (!updated) {
          const parentModeOverrides = new Map(state.parentModeOverrides)
          parentModeOverrides.set(sessionID, mode)
          return [undefined, { ...state, parentModeOverrides }] as const
        }
        const parentModeOverrides = new Map(state.parentModeOverrides)
        parentModeOverrides.delete(sessionID)
        return [undefined, { ...state, parentModeOverrides }] as const
      }),
    )
  })

  const acknowledgeParentNotification = Effect.fn("RuntimeLifecycle.acknowledgeParentNotification")(function* (
    sessionID: string,
    parentCallID?: string,
  ) {
    const database = databaseRef.current ?? (yield* Database.Service)
    const current = SynchronizedRef.getUnsafe(ref).active.get(sessionID)
    const row = yield* read(sessionID)
    if (!row || row.owner_instance !== identity.instance || (parentCallID && row.parent_call_id !== parentCallID))
      return
    const acknowledged = yield* database.db.get(sql`
      UPDATE runtime_execution
      SET parent_notification_state = ${"delivered"}, time_updated = ${Date.now()}
        WHERE session_id = ${sessionID}
          AND owner_lineage = ${identity.lineage}
          AND owner_instance = ${identity.instance}
          AND fence = ${row.fence}
          AND parent_mode = ${"background"}
          AND parent_call_id IS ${parentCallID ?? row.parent_call_id}
          AND parent_notification_state = ${"delivering"}
          AND (state = ${"completed"} OR (state = ${"active"} AND fence = ${current?.fence ?? -1}))
      RETURNING session_id
    `)
    if (acknowledged) notificationClaims.delete(`${sessionID}:${parentCallID ?? row.parent_call_id ?? ""}`)
  })

  const claimParentNotification = Effect.fn("RuntimeLifecycle.claimParentNotification")(
    function* (sessionID: string, parentCallID?: string) {
      const database = databaseRef.current ?? (yield* Database.Service)
      if (yield* SessionHandoffRecovery.held(database, sessionID)) return false
      const current = SynchronizedRef.getUnsafe(ref).active.get(sessionID)
      const row = yield* read(sessionID)
      if (
        !row ||
        row.parent_mode !== "background" ||
        row.parent_notification_state === "delivered" ||
        (parentCallID && row.parent_call_id !== parentCallID)
      )
        return false
      const claimID = `${sessionID}:${parentCallID ?? row.parent_call_id ?? ""}`
      if (notificationClaims.has(claimID)) return false
      notificationClaims.add(claimID)
      const completed = row.state === "completed"
      const recovering =
        row.state === "active" && current?.fence === row.fence && row.owner_instance === identity.instance
      const staleDelivery =
        row.parent_notification_state === "delivering" &&
        (row.owner_instance === identity.instance || ownerLiveness(row, owner) === "dead")
      const completedOwnerAvailable = row.owner_instance === identity.instance || ownerLiveness(row, owner) === "dead"
      if (!completed && !recovering) {
        notificationClaims.delete(claimID)
        return false
      }
      if (completed && !completedOwnerAvailable) {
        notificationClaims.delete(claimID)
        return false
      }
      if (row.parent_notification_state === "delivering" && !staleDelivery && !recovering) {
        notificationClaims.delete(claimID)
        return false
      }
      const claimed = decodeRow(
        yield* database.db.get<Row>(sql`
        UPDATE runtime_execution
        SET parent_notification_state = ${"delivering"},
            owner_instance = ${completed ? identity.instance : row.owner_instance},
            owner_host = ${completed ? (owner?.host ?? null) : row.owner_host},
            owner_machine_id = ${completed ? (owner?.machineID ?? null) : row.owner_machine_id},
            owner_boot_id = ${completed ? (owner?.bootID ?? null) : row.owner_boot_id},
            owner_pid_namespace = ${completed ? (owner?.pidNamespace ?? null) : row.owner_pid_namespace},
            owner_pid = ${completed ? (owner?.pid ?? null) : row.owner_pid},
            owner_start_time = ${completed ? (owner?.startTime ?? null) : row.owner_start_time},
            fence = ${completed ? row.fence + 1 : row.fence},
            time_updated = ${Date.now()}
        WHERE session_id = ${sessionID}
          AND owner_lineage = ${identity.lineage}
          AND owner_instance = ${row.owner_instance}
          AND fence = ${row.fence}
          AND state = ${row.state}
          AND parent_mode = ${"background"}
          AND parent_call_id IS ${parentCallID ?? row.parent_call_id}
          AND parent_notification_state IS ${row.parent_notification_state}
          AND NOT EXISTS (
            SELECT 1 FROM runtime_execution parent
            WHERE parent.session_id = runtime_execution.parent_session_id AND parent.state = ${"cancelled"}
          )
        RETURNING session_id
      `),
      )
      if (claimed) return true
      notificationClaims.delete(claimID)
      return false
    },
    (effect) =>
      Effect.gen(function* () {
        const database = databaseRef.current ?? (yield* Database.Service)
        return yield* SynchronizedRef.modifyEffect(ref, (state) =>
          database.db.transaction(() => effect.pipe(Effect.map((result) => [result, state] as const)), {
            behavior: "immediate",
          }),
        )
      }),
  )

  const releaseParentNotificationClaim = Effect.fn("RuntimeLifecycle.releaseParentNotificationClaim")(function* (
    sessionID: string,
    parentCallID?: string,
  ) {
    const database = databaseRef.current ?? (yield* Database.Service)
    const row = yield* read(sessionID)
    const callID = parentCallID ?? row?.parent_call_id ?? ""
    if (
      row?.owner_instance === identity.instance &&
      row.parent_mode === "background" &&
      row.parent_notification_state === "delivering"
    ) {
      yield* database.db.get(sql`
        UPDATE runtime_execution
        SET parent_notification_state = ${"pending"}, time_updated = ${Date.now()}
        WHERE session_id = ${sessionID}
          AND owner_lineage = ${identity.lineage}
          AND owner_instance = ${identity.instance}
          AND fence = ${row.fence}
          AND parent_mode = ${"background"}
          AND parent_call_id IS ${parentCallID ?? row.parent_call_id}
          AND parent_notification_state = ${"delivering"}
          AND (state = ${"completed"} OR state = ${"active"})
        RETURNING session_id
      `)
    }
    notificationClaims.delete(`${sessionID}:${callID}`)
  })

  const scheduleNotification = Effect.fn("RuntimeLifecycle.scheduleNotification")(function* (
    parentSessionID: string,
    effect: Effect.Effect<void>,
  ) {
    if (process.env.OPENCODE_MANAGED_PROFILE === "1") return
    yield* Effect.gen(function* () {
      yield* Effect.acquireRelease(
        SynchronizedRef.modify(ref, (state) => {
          const token = {}
          notifications.add(token)
          return [token, state] as const
        }),
        (token) => Effect.sync(() => notifications.delete(token)),
      )
      const database = databaseRef.current ?? (yield* Database.Service)
      if (yield* SessionHandoffRecovery.held(database, parentSessionID)) return
      const pending = SynchronizedRef.getUnsafe(ref).startupPending.get(parentSessionID)
      if (pending) yield* Deferred.await(pending)
      if (!(yield* waitForParentIdle(parentSessionID))) return
      if (yield* SessionHandoffRecovery.held(database, parentSessionID)) return
      yield* notificationPermits.withPermit(effect)
    }).pipe(Effect.scoped, Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)
  })

  const release = Effect.fn("RuntimeLifecycle.release")(function* (sessionID: string, fence?: number) {
    const result = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (previous) {
        const state = yield* releaseLease(previous, sessionID, fence)
        const current = state.active.get(sessionID)
        if (!current || (fence !== undefined && current.fence !== fence)) {
          const result: ReleaseResult = { released: false, reason: "absent", phase: state.phase }
          return [result, state] as const
        }
        if (current.leases > 1 || current.recoveryOwner) {
          const active = new Map(state.active)
          active.set(sessionID, { ...current, leases: Math.max(0, current.leases - 1) })
          const result: ReleaseResult = {
            released: false,
            reason: "lease_decrement",
            phase: state.phase,
            mode: current.mode,
            fence: current.fence,
            leases: current.leases,
          }
          return [result, { ...state, active }] as const
        }
        const row = yield* read(sessionID)
        const revoked =
          row?.desired_active !== 1 ||
          row.fence !== current.fence ||
          row.owner_instance !== identity.instance ||
          row.owner_lineage !== identity.lineage
        const nextState =
          row?.state === "cooperative_paused"
            ? "cooperative_paused"
            : revoked
              ? "cancelled"
              : state.phase === "draining"
                ? "parked"
                : "completed"
        if (!revoked && nextState !== "cooperative_paused")
          yield* update({
            sessionID,
            operation: "release",
            fence: current.fence,
            expectedState: current.mode === "retry_wait" ? "retry_wait" : "active",
            nextState,
            retryAt: nextState === "parked" && current.mode === "retry_wait" ? current.retryAt : undefined,
            ignoreRevoked: true,
          })
        const active = new Map(state.active)
        active.delete(sessionID)
        retryWakes.delete(sessionID)
        const result: ReleaseResult = {
          released: true,
          reason: "removed",
          phase: state.phase,
          mode: current.mode,
          fence: current.fence,
          leases: current.leases,
          nextState,
        }
        return [result, { ...state, active }] as const
      }),
    )
    yield* Effect.logInfo("restart diagnostic release", {
      sessionID,
      result: result.reason,
      phase: result.phase,
      mode: result.mode,
      fence: result.fence,
      leases: result.leases,
      nextState: result.nextState,
      lineage: identity.lineage,
      instance: identity.instance,
    })
    if (!result.released) {
      yield* checkQuiescent()
      return
    }
    if (result.nextState === "completed") yield* notifyParentIdle(sessionID)
    yield* Effect.logInfo("execution released", {
      sessionID,
      lineage: identity.lineage,
      instance: identity.instance,
    })
    yield* checkQuiescent()
  })

  const releaseInterrupted = Effect.fn("RuntimeLifecycle.releaseInterrupted")(function* (
    sessionID: string,
    fence: number,
    onPark?: Effect.Effect<void>,
  ) {
    const result = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (previous) {
        const state = yield* releaseLease(previous, sessionID, fence)
        const current = state.active.get(sessionID)
        if (!current || current.fence !== fence) return ["absent" as const, state] as const
        if (current.leases > 1 || current.recoveryOwner) {
          const active = new Map(state.active)
          active.set(sessionID, { ...current, leases: Math.max(0, current.leases - 1) })
          return ["active" as const, { ...state, active }] as const
        }
        const expectedState = current.mode === "retry_wait" ? "retry_wait" : "active"
        const transition = yield* Effect.exit(
          update({
            sessionID,
            operation: "park",
            fence: current.fence,
            expectedState,
            nextState: "parked",
            retryAt: current.mode === "retry_wait" ? current.retryAt : undefined,
          }),
        )
        if (Exit.isFailure(transition)) {
          const row = yield* read(sessionID)
          if (
            row?.owner_lineage === identity.lineage &&
            row.owner_instance === identity.instance &&
            row.fence === current.fence &&
            row.state === expectedState
          )
            return yield* Effect.failCause(transition.cause)
          const active = new Map(state.active)
          active.delete(sessionID)
          retryWakes.delete(sessionID)
          return ["absent" as const, { ...state, active }] as const
        }
        if (onPark) yield* onPark.pipe(Effect.catchCause(() => Effect.void))
        const active = new Map(state.active)
        active.delete(sessionID)
        retryWakes.delete(sessionID)
        return ["parked" as const, { ...state, active }] as const
      }),
    )
    if (result !== "active") yield* checkQuiescent()
    if (result !== "parked") return result
    return result
  })

  const park = Effect.fn("RuntimeLifecycle.park")(function* (sessionID: string) {
    const parked = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        const current = state.active.get(sessionID)
        if (!current) return [false, state] as const
        const row = yield* read(sessionID)
        if (row?.desired_active === 0) return [false, state] as const
        const database = databaseRef.current ?? (yield* Database.Service)
        if (yield* RuntimeRetirement.lookup(database, sessionID)) return [false, state] as const
        yield* update({
          sessionID,
          operation: "park",
          fence: current.fence,
          expectedState: current.mode === "retry_wait" ? "retry_wait" : "active",
          nextState: "parked",
          retryAt: current.mode === "retry_wait" ? current.retryAt : undefined,
        })
        const active = new Map(state.active)
        active.delete(sessionID)
        retryWakes.delete(sessionID)
        return [true, { ...state, active }] as const
      }),
    )
    if (!parked) {
      yield* Effect.logWarning("restart diagnostic park no-op; execution absent", {
        sessionID,
        lineage: identity.lineage,
        instance: identity.instance,
      })
      return
    }
    yield* Effect.logInfo("restart diagnostic execution parked", {
      sessionID,
      lineage: identity.lineage,
      instance: identity.instance,
    })
    yield* Effect.logInfo("execution parked", { sessionID, lineage: identity.lineage, instance: identity.instance })
    yield* checkQuiescent()
  })

  const complete = Effect.fn("RuntimeLifecycle.complete")(function* (sessionID: string) {
    const current = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        const current = state.active.get(sessionID)
        if (!current) return [undefined, state] as const
        if (current.leases > 0) {
          const active = new Map(state.active)
          active.set(sessionID, { ...current, recoveryOwner: false })
          return [null, { ...state, active }] as const
        }
        yield* update({
          sessionID,
          operation: "complete",
          fence: current.fence,
          expectedState: current.mode === "retry_wait" ? "retry_wait" : "active",
          nextState: "completed",
          ignoreRevoked: true,
        })
        const active = new Map(state.active)
        active.delete(sessionID)
        retryWakes.delete(sessionID)
        return [current.fence, { ...state, active }] as const
      }),
    )
    if (current === null) {
      yield* Effect.logInfo("restart diagnostic recovery completion retained admitted execution", {
        sessionID,
        lineage: identity.lineage,
        instance: identity.instance,
      })
      return
    }
    if (current === undefined) {
      yield* Effect.logWarning("restart diagnostic complete no-op; execution absent", {
        sessionID,
        lineage: identity.lineage,
        instance: identity.instance,
      })
      return
    }
    yield* Effect.logInfo("restart diagnostic execution marked completed", {
      sessionID,
      fence: current,
      lineage: identity.lineage,
      instance: identity.instance,
    })
    yield* notifyParentIdle(sessionID)
    yield* checkQuiescent()
  })

  const beforeTurn = Effect.fn("RuntimeLifecycle.beforeTurn")(function* (sessionID: string) {
    const allowed = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        const current = state.active.get(sessionID)
        if (state.phase !== "running" || current?.mode !== "active") return [false, state] as const
        const row = yield* read(sessionID)
        if (
          row?.state !== "active" ||
          row.desired_active !== 1 ||
          row.owner_lineage !== identity.lineage ||
          row.owner_instance !== identity.instance ||
          row.fence !== current.fence
        ) {
          yield* Effect.logWarning("restart diagnostic beforeTurn rejected; durable ownership lost", {
            sessionID,
            expectedOwnerLineage: identity.lineage,
            expectedOwnerInstance: identity.instance,
            expectedFence: current.fence,
            currentPersistedRow: row ? rowFields(row) : undefined,
            currentRuntimeInstance: identity.instance,
          })
          return [false, state] as const
        }
        return [true, state] as const
      }),
    )
    const current = SynchronizedRef.getUnsafe(ref).active.get(sessionID)
    const phase = SynchronizedRef.getUnsafe(ref).phase
    if (!allowed)
      yield* Effect.logInfo("restart diagnostic beforeTurn rejected", {
        sessionID,
        phase,
        mode: current?.mode,
        fence: current?.fence,
        lineage: identity.lineage,
        instance: identity.instance,
      })
    return allowed
  })

  const cooperativePause: Interface["cooperativePause"] = (sessionID, directory, request) =>
    withDurableAdmission(
      SynchronizedRef.modifyEffect(ref, (state) =>
        Effect.gen(function* () {
          const database = databaseRef.current
          if (!database) return yield* Effect.die("Cooperative pause requires a bound runtime database")
          const current = state.active.get(sessionID)
          const receipt = yield* SessionCooperativePause.admit(database, sessionID, directory, request, {
            ownerLineage: identity.lineage,
            ownerInstance: identity.instance,
            fence: current?.mode === "active" ? current.fence : -1,
          })
          return [receipt, state] as const
        }),
      ),
    )

  const cooperativeBoundary: Interface["cooperativeBoundary"] = (sessionID, terminal = false) =>
    withDurablePermit(
      SynchronizedRef.modifyEffect(ref, (state) =>
        Effect.gen(function* () {
          const current = state.active.get(sessionID)
          if (!current) return ["none" as const, state] as const
          const database = databaseRef.current
          if (!database) return yield* Effect.die("Cooperative pause requires a bound runtime database")
          const result = yield* SessionCooperativePause.boundary(
            database,
            sessionID,
            {
              ownerLineage: identity.lineage,
              ownerInstance: identity.instance,
              fence: current.fence,
            },
            terminal,
            (connection, row) =>
              Effect.gen(function* () {
                const snapshot = yield* SessionHandoffRecovery.inspect(
                  connection,
                  sessionID,
                  (id) =>
                    verifyOwner(id, connection).pipe(Effect.provideService(Database.Service, database), Effect.orDie),
                  processLiveness,
                  { queueID: row.queue_id, userMessageID: row.user_message_id },
                )
                const resources = [
                  ...snapshot.interruptedResources.map((resource) => ({ sessionID, resource })),
                  ...snapshot.descendants.flatMap((child) =>
                    child.interruptedResources.map((resource) => ({ sessionID: child.childSessionID, resource })),
                  ),
                ]
                for (const entry of resources) {
                  if (entry.resource.liveness === "dead" || entry.resource.liveness === "not_applicable") continue
                  if (entry.resource.resourceKind !== "process" || entry.resource.liveness !== "unknown") return false
                  const reconciled = yield* connection.db
                    .get(sql`SELECT 1 FROM session_handoff_receipt r, json_each(r.data,'$.legacyResourceReconciliations') a
            WHERE json_extract(r.data,'$.kind')='recovery' AND json_extract(r.data,'$.state')='applied'
              AND json_extract(r.data,'$.sessionID')=${sessionID}
              AND json_extract(r.data,'$.expected.queueID')=${row.queue_id} AND json_extract(r.data,'$.expected.userMessageID')=${row.user_message_id}
              AND json_extract(a.value,'$.sessionID')=${entry.sessionID} AND json_extract(a.value,'$.partID')=${entry.resource.partID}
              AND json_extract(a.value,'$.assistantMessageID')=${entry.resource.assistantMessageID} AND json_extract(a.value,'$.callID')=${entry.resource.callID}
              AND json_extract(a.value,'$.tool')=${entry.resource.tool} AND json_extract(a.value,'$.resourceRef') IS ${entry.resource.resourceRef}
              AND json_extract(a.value,'$.commandSHA256')=${entry.resource.commandSHA256 ?? null} LIMIT 1`)
                  if (!reconciled) return false
                }
                return true
              }).pipe(Effect.orDie),
          ).pipe(Effect.orDie)
          return [result, state] as const
        }),
      ),
    ).pipe(Effect.orDie)

  const cooperativeResume: Interface["cooperativeResume"] = (sessionID, directory, request, run) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const database = databaseRef.current
        if (!database) return yield* Effect.die("Cooperative resume requires a bound runtime database")
        const retry = yield* SessionHandoffStore.retryRequest(database, {
          sessionID,
          directory,
          queueID: request.expected.queueID,
          userMessageID: request.expected.userMessageID,
          requestID: request.requestID,
          kind: "cooperative_resume",
          payload: { ...request },
        })
        if (retry) return yield* Schema.decodeUnknownEffect(SessionHandoffV1.CooperativeResumeReceipt)(retry)
        // The old loop must finish finalizers before the original fence can be re-leased.
        if ((yield* SessionCooperativePause.pending(database, sessionID))?.state === "paused")
          yield* restore(waitForIdle(sessionID))
        const result = yield* withDurableAdmission(
          SynchronizedRef.modifyEffect(ref, (state) =>
            Effect.gen(function* () {
              const retry = yield* SessionHandoffStore.receipt(database, sessionID, request.requestID)
              const receipt = yield* SessionCooperativePause.resume(database, sessionID, directory, request, {
                ownerLineage: identity.lineage,
                ownerInstance: identity.instance,
                fence: request.expected.fence,
              })
              if (retry || receipt.state !== "resumed") return [{ receipt, start: Boolean(false) }, state] as const
              const active = new Map(state.active)
              active.set(sessionID, { fence: request.expected.fence, leases: 1, mode: "active" })
              return [
                { receipt, start: Boolean(true) },
                { ...state, active, leases: addLease(state, sessionID, request.expected.fence) },
              ] as const
            }),
          ),
        )
        if (result.start)
          yield* run(request.expected.fence).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("Cooperative continuation failed", recoveryFailureFields(cause, "cooperative-resume")),
            ),
            Effect.ensuring(release(sessionID, request.expected.fence).pipe(Effect.orDie)),
            Effect.provideService(Database.Service, database),
            Effect.forkIn(scope),
          )
        return result.receipt
      }),
    )

  const ownershipFence = Effect.fnUntraced(function* (sessionID: string) {
    const state = SynchronizedRef.getUnsafe(ref)
    const current = state.active.get(sessionID)
    if (state.phase !== "running" || (current?.mode !== "active" && current?.mode !== "retry_wait")) return
    const row = yield* read(sessionID)
    if (
      row?.desired_active !== 1 ||
      row.owner_lineage !== identity.lineage ||
      row.owner_instance !== identity.instance ||
      row.fence !== current.fence ||
      row.state !== current.mode
    )
      return
    return current.fence
  })

  const checkpoint = Effect.fn("RuntimeLifecycle.checkpoint")(function* (sessionID: string) {
    if (SynchronizedRef.getUnsafe(ref).phase === "running") {
      yield* Effect.logInfo("restart diagnostic checkpoint reached while running", {
        sessionID,
        lineage: identity.lineage,
        instance: identity.instance,
      })
      return yield* beforeTurn(sessionID)
    }
    yield* Effect.logInfo("restart diagnostic checkpoint rejected; parking execution", {
      sessionID,
      phase: SynchronizedRef.getUnsafe(ref).phase,
      lineage: identity.lineage,
      instance: identity.instance,
    })
    yield* park(sessionID)
    return false
  })

  const retry = Effect.fn("RuntimeLifecycle.retry")(function* (sessionID: string, retryAt: number, attempt = 0) {
    const deferred = yield* Deferred.make<void>()
    const result = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        const current = state.active.get(sessionID)
        if (!current) {
          const result: RetryResult = { parked: false, reason: "absent", phase: state.phase }
          return [result, state] as const
        }
        yield* update({
          sessionID,
          operation: "retry",
          fence: current.fence,
          expectedState: current.mode === "retry_wait" ? "retry_wait" : "active",
          nextState: "retry_wait",
          retryAt,
        })
        const active = new Map(state.active)
        if (state.phase === "running") {
          active.set(sessionID, { ...current, mode: "retry_wait", retryAt })
          retryWakes.set(sessionID, { attempt, retryAt, deferred })
        } else {
          active.delete(sessionID)
          retryWakes.delete(sessionID)
        }
        const result: RetryResult = {
          parked: state.phase !== "running",
          reason: state.phase === "running" ? "scheduled" : "draining",
          phase: state.phase,
          mode: current.mode,
          fence: current.fence,
        }
        return [result, { ...state, active }] as const
      }),
    )
    yield* Effect.logInfo("restart diagnostic retry transition", {
      sessionID,
      retryAt,
      result: result.reason,
      phase: result.phase,
      mode: result.mode,
      fence: result.fence,
      lineage: identity.lineage,
      instance: identity.instance,
    })
    if (result.parked) yield* checkQuiescent()
  })

  const wakeRetry = Effect.fn("RuntimeLifecycle.wakeRetry")(function* (
    sessionID: string,
    attempt: number,
    retryAt: number,
  ) {
    const state = SynchronizedRef.getUnsafe(ref)
    const current = state.active.get(sessionID)
    const wake = retryWakes.get(sessionID)
    if (
      state.phase !== "running" ||
      state.cancelling.has(sessionID) ||
      current?.mode !== "retry_wait" ||
      current.retryAt !== retryAt ||
      wake?.attempt !== attempt ||
      wake.retryAt !== retryAt
    )
      return false
    return yield* Deferred.succeed(wake.deferred, undefined)
  })

  const awaitRetryWake = Effect.fn("RuntimeLifecycle.awaitRetryWake")(function* (
    sessionID: string,
    attempt: number,
    retryAt: number,
  ) {
    const wake = retryWakes.get(sessionID)
    if (wake?.attempt !== attempt || wake.retryAt !== retryAt) return yield* Effect.never
    return yield* Deferred.await(wake.deferred)
  })

  const resumeRetry = Effect.fn("RuntimeLifecycle.resumeRetry")(function* (sessionID: string) {
    const result = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        const current = state.active.get(sessionID)
        const row = yield* read(sessionID)
        if (state.phase !== "running" || !current || current.mode !== "retry_wait" || row?.desired_active !== 1) {
          const result: ResumeResult = {
            resumed: false,
            phase: state.phase,
            mode: current?.mode,
            fence: current?.fence,
          }
          return [result, state] as const
        }
        yield* update({
          sessionID,
          operation: "resumeRetry",
          fence: current.fence,
          expectedState: "retry_wait",
          nextState: "active",
        })
        const active = new Map(state.active)
        active.set(sessionID, { ...current, mode: "active", retryAt: undefined })
        retryWakes.delete(sessionID)
        const result: ResumeResult = { resumed: true, phase: state.phase, mode: current.mode, fence: current.fence }
        return [result, { ...state, active }] as const
      }),
    )
    yield* Effect.logInfo("restart diagnostic resumeRetry", {
      sessionID,
      resumed: result.resumed,
      phase: result.phase,
      mode: result.mode,
      fence: result.fence,
      lineage: identity.lineage,
      instance: identity.instance,
    })
    return result.resumed
  })

  const awaitDraining = Deferred.await(draining)
  const awaitDrain = Deferred.await(drained)
  const awaitStop = Deferred.await(stopped)

  const quarantineExhaustedRecovery = Effect.fnUntraced(function* (row: Row) {
    const database = databaseRef.current ?? (yield* Database.Service)
    const quarantined = decodeRow(
      yield* database.db.get<Row>(sql`
        UPDATE runtime_execution
        SET state = ${"recovery_needed"}, fence = ${row.fence + 1}, retry_at = NULL, time_updated = ${Date.now()}
        WHERE session_id = ${row.session_id}
          AND owner_lineage = ${row.owner_lineage}
          AND owner_instance = ${row.owner_instance}
          AND fence = ${row.fence}
          AND state = ${row.state}
          AND desired_active = 1
        RETURNING *
      `),
    )
    if (quarantined) {
      yield* Effect.logWarning("automatic recovery budget exhausted; execution quarantined", {
        sessionID: row.session_id,
        attempts: row.recovery_attempts,
        newFence: quarantined.fence,
        currentRuntimeInstance: identity.instance,
      })
      return "quarantined" as const
    }

    const current = decodeRow(
      yield* database.db.get(sql`SELECT * FROM runtime_execution WHERE session_id = ${row.session_id}`),
    )
    yield* Effect.logWarning("automatic recovery quarantine compare-and-set failed", {
      sessionID: row.session_id,
      current: current ? rowFields(current) : undefined,
      currentRuntimeInstance: identity.instance,
    })
    return "conflict" as const
  })

  const claimForRecovery = Effect.fnUntraced(function* (row: Row) {
    const database = databaseRef.current ?? (yield* Database.Service)
    if (yield* SessionHandoffRecovery.held(database, row.session_id)) return undefined
    return yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        if (state.phase !== "running") return [undefined, state] as const
        if (state.leases.has(row.session_id)) return [undefined, state] as const
        const record = yield* database.db.transaction(
          () =>
            Effect.gen(function* () {
              if (yield* SessionHandoffRecovery.held(database, row.session_id)) return undefined
              return yield* claim(row)
            }),
          { behavior: "immediate" },
        )
        if (!record) return [undefined, state] as const
        const active = new Map(state.active)
        active.set(record.sessionID, {
          fence: record.fence,
          leases: 0,
          recoveryOwner: true,
          retryRevoked: record.state === "retry_wait" ? Deferred.makeUnsafe<void>() : undefined,
          mode: record.state === "retry_wait" ? "retry_wait" : "active",
          retryAt: record.retryAt,
        })
        return [record, { ...state, active }] as const
      }),
    )
  })

  const markRecoveryNeeded = Effect.fnUntraced(function* (sessionID: string) {
    const transitioned = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        const current = state.active.get(sessionID)
        if (!current) return [undefined, state] as const
        yield* update({
          sessionID,
          operation: "recovery_needed",
          fence: current.fence,
          expectedState: current.mode === "retry_wait" ? "retry_wait" : "active",
          nextState: "recovery_needed",
        })
        const active = new Map(state.active)
        active.delete(sessionID)
        retryWakes.delete(sessionID)
        return [current.fence, { ...state, active }] as const
      }),
    )
    if (transitioned !== undefined) yield* checkQuiescent()
    return transitioned
  })

  const retryRecoveryPreparation = Effect.fnUntraced(function* (record: ExecutionRecord) {
    const attempt = record.recoveryPreparationAttempts + 1
    const retryAt = (yield* Clock.currentTimeMillis) + Math.min(250 * 2 ** (attempt - 1), 5_000)
    const transition: RecoveryPreparationRetry = yield* SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (state) {
        const current = state.active.get(record.sessionID)
        if (!current || current.fence !== record.fence || current.mode !== "active")
          return [{ status: "conflict" } as RecoveryPreparationRetry, state] as const

        const quarantine = attempt >= 3
        const park = state.phase !== "running"
        const database = databaseRef.current ?? (yield* Database.Service)
        const updated = decodeRow(
          yield* database.db.get<Row>(sql`
            UPDATE runtime_execution
            SET recovery_preparation_attempts = recovery_preparation_attempts + 1,
                state = ${quarantine ? "recovery_needed" : park ? "parked" : "retry_wait"},
                fence = ${quarantine ? record.fence + 1 : record.fence},
                retry_at = ${quarantine ? null : retryAt},
                time_updated = ${Date.now()}
            WHERE session_id = ${record.sessionID}
              AND owner_lineage = ${identity.lineage}
              AND owner_instance = ${identity.instance}
              AND fence = ${record.fence}
              AND state = ${"active"}
              AND desired_active = 1
              AND recovery_preparation_attempts = ${record.recoveryPreparationAttempts}
            RETURNING *
          `),
        )
        if (!updated) return [{ status: "conflict" } as RecoveryPreparationRetry, state] as const

        const active = new Map(state.active)
        if (quarantine) {
          active.delete(record.sessionID)
          return [
            { status: "quarantined", attempts: updated.recovery_preparation_attempts } as RecoveryPreparationRetry,
            { ...state, active },
          ] as const
        }

        if (park) {
          active.delete(record.sessionID)
          return [
            { status: "parked", attempts: updated.recovery_preparation_attempts, retryAt } as RecoveryPreparationRetry,
            { ...state, active },
          ] as const
        }

        active.set(record.sessionID, { ...current, mode: "retry_wait", retryAt })
        return [
          { status: "retry", attempts: updated.recovery_preparation_attempts, retryAt } as RecoveryPreparationRetry,
          { ...state, active },
        ] as const
      }),
    )
    if (transition.status === "quarantined") {
      yield* Effect.logError("safe recovery preparation failures exhausted automatic recovery budget", {
        sessionID: record.sessionID,
        attempts: transition.attempts,
        fence: record.fence + 1,
        currentRuntimeInstance: identity.instance,
      })
      yield* checkQuiescent()
      return transition
    }
    if (transition.status === "retry") {
      yield* Effect.logWarning("safe recovery preparation failed; retry scheduled", {
        sessionID: record.sessionID,
        attempts: transition.attempts,
        retryAt: transition.retryAt,
        currentRuntimeInstance: identity.instance,
      })
      return transition
    }
    if (transition.status === "parked") {
      yield* Effect.logInfo("safe recovery preparation retry parked during runtime drain", {
        sessionID: record.sessionID,
        attempts: transition.attempts,
        retryAt: transition.retryAt,
        currentRuntimeInstance: identity.instance,
      })
      yield* checkQuiescent()
      return transition
    }
    yield* Effect.logWarning("safe recovery preparation retry compare-and-set failed", {
      sessionID: record.sessionID,
      expectedOwnerInstance: identity.instance,
      expectedFence: record.fence,
      expectedRecoveryPreparationAttempts: record.recoveryPreparationAttempts,
    })
    return transition
  })

  const recover = Effect.fn("RuntimeLifecycle.recover")(function* (
    run: (record: ExecutionRecord) => Effect.Effect<unknown, unknown>,
  ) {
    yield* RecoveryTrace.stage("runtime-startup-holds")
    const database = databaseRef.current ?? (yield* Database.Service)
    const protectedIDs = yield* SessionHandoffRecovery.installStartupHolds(database, identity.instance, (sessionID) =>
      verifyOwner(sessionID).pipe(Effect.provideService(Database.Service, database), Effect.orDie),
    )
    const intents = yield* database.db.all<{ session_id: string }>(
      sql`SELECT session_id FROM session_cooperative_pause WHERE state IN ('accepted','draining')`,
    )
    for (const intent of intents)
      yield* SessionCooperativePause.ownerLost(database, intent.session_id, (connection, sessionID) =>
        verifyOwner(sessionID, connection).pipe(Effect.provideService(Database.Service, database), Effect.orDie),
      )
    yield* RecoveryTrace.stage("candidate-scan")
    const candidates = yield* database.db.all<Row>(sql`
      WITH RECURSIVE cancelled(session_id) AS (
        SELECT session_id FROM runtime_execution WHERE state = ${"cancelled"}
        UNION
        SELECT child.session_id
        FROM runtime_execution child
        JOIN cancelled parent ON child.parent_session_id = parent.session_id
      )
      SELECT * FROM runtime_execution
      WHERE desired_active = 1 AND state NOT IN ('completed', 'cancelled', 'cooperative_paused')
        AND session_id NOT IN (SELECT session_id FROM session_cooperative_pause WHERE state IN ('accepted','draining','paused'))
        AND session_id NOT IN (SELECT session_id FROM cancelled)
        AND session_id NOT IN (SELECT session_id FROM session_handoff_recovery_hold)
        AND session_id NOT IN (SELECT value FROM json_each(${JSON.stringify(protectedIDs)}))
      ORDER BY time_updated ASC
    `)
    const activeOwnedElsewhere = candidates.filter(
      (row) =>
        (row.state === "active" || row.state === "waiting_child" || row.state === "retry_wait") &&
        row.owner_lineage === identity.lineage &&
        row.owner_instance !== identity.instance,
    )
    yield* RecoveryTrace.stage("candidate-ownership-verification")
    const ownership = activeOwnedElsewhere.map((row) => ({ row, liveness: ownerLiveness(row, owner) }))
    const deadOwners = ownership.filter((item) => item.liveness === "dead").map((item) => item.row)
    const unknownOwners = ownership.filter((item) => item.liveness === "unknown")
    yield* RecoveryTrace.event("ownership-scan", {
      candidates: candidates.length,
      checked: ownership.length,
      dead: deadOwners.length,
      unknown: unknownOwners.length,
    })
    const exhausted = deadOwners.filter((row) => row.recovery_attempts >= 3)
    const quarantines = yield* Effect.forEach(exhausted, quarantineExhaustedRecovery, {
      concurrency: 2,
    })
    yield* Effect.forEach(
      ownership.slice(0, 20),
      ({ row, liveness }) =>
        liveness === "unknown"
          ? Effect.logWarning("runtime recovery rejected because owner death could not be established", {
              sessionID: row.session_id,
              ownerInstance: row.owner_instance,
              reason: "Process identity is unavailable, foreign, inaccessible, or ambiguous; use explicit recovery.",
            })
          : Effect.logInfo("runtime recovery owner liveness verified", {
              sessionID: row.session_id,
              ownerInstance: row.owner_instance,
              ownerPID: row.owner_pid,
              liveness,
              automaticTakeover: liveness === "dead" && row.recovery_attempts < 3,
            }),
      { concurrency: 2, discard: true },
    )
    if (ownership.length > 20)
      yield* Effect.logInfo("runtime recovery owner diagnostics omitted", { omitted: ownership.length - 20 })
    const rows = candidates.filter(
      (row) =>
        row.owner_lineage === identity.lineage &&
        (((row.state === "active" || row.state === "waiting_child" || row.state === "retry_wait") &&
          deadOwners.includes(row) &&
          row.recovery_attempts < 3) ||
          (row.state === "parked" && row.owner_instance !== identity.instance)),
    )
    const eligibleSessionIDs = new Set(rows.map((row) => row.session_id))
    const quarantined = quarantines.filter((result) => result === "quarantined").length
    const conflicts = quarantines.length - quarantined
    yield* Effect.logInfo("runtime recovery ownership scan summary", {
      activeOtherOwner: activeOwnedElsewhere.length,
      deadOwner: deadOwners.length,
      unknownOwner: unknownOwners.length,
      exhaustedQuarantined: quarantined,
      quarantineConflicts: conflicts,
      currentLineage: identity.lineage,
      currentInstance: identity.instance,
    })
    const diagnosticRows = candidates.slice(0, 50)
    yield* Effect.forEach(
      diagnosticRows,
      (row) =>
        Effect.logInfo("restart diagnostic recovery candidate", {
          ...rowFields(row),
          ownerLineageMatches: row.owner_lineage === identity.lineage,
          eligibleForRecovery: eligibleSessionIDs.has(row.session_id),
          ownerLiveness: ownership.find((item) => item.row.session_id === row.session_id)?.liveness,
          currentLineage: identity.lineage,
          currentInstance: identity.instance,
        }),
      { concurrency: "unbounded", discard: true },
    )
    if (candidates.length > diagnosticRows.length)
      yield* Effect.logInfo("restart diagnostic recovery candidates omitted", {
        omitted: candidates.length - diagnosticRows.length,
        currentLineage: identity.lineage,
        currentInstance: identity.instance,
      })
    yield* Effect.logInfo("restart diagnostic recovery scan summary", {
      totalNonterminalDesiredActive: candidates.length,
      sameLineageCandidates: candidates.filter((row) => row.owner_lineage === identity.lineage).length,
      eligibleExecutions: rows.length,
      staleActiveFound: activeOwnedElsewhere.length,
      deadOwner: deadOwners.length,
      unknownOwner: unknownOwners.length,
      recoveryBudgetExhausted: exhausted.length,
      processIdentityAvailable: owner !== undefined,
      currentLineage: identity.lineage,
      currentInstance: identity.instance,
    })
    yield* RecoveryTrace.stage("foreground-dependency-scan")
    const relatedChildren = yield* database.db.all<Row>(sql`
      SELECT * FROM runtime_execution
      WHERE parent_session_id IS NOT NULL AND parent_mode = ${"foreground"}
    `)
    const unresolvedChildren = relatedChildren.filter((child) =>
      ["active", "parked", "retry_wait", "waiting_child", "recovery_needed"].includes(child.state),
    )
    const dependencies = new Map<string, string[]>()
    for (const child of unresolvedChildren) {
      if (!child.parent_session_id) continue
      dependencies.set(child.parent_session_id, [
        ...(dependencies.get(child.parent_session_id) ?? []),
        child.session_id,
      ])
    }
    const cycleIDs = recoveryDependencyCycles(dependencies)
    const results = new Map(rows.map((row) => [row.session_id, Deferred.makeUnsafe<boolean>()]))
    yield* RecoveryTrace.stage("install-startup-pending")
    const startupClaims = startupReady
      ? yield* SynchronizedRef.modify(ref, (state) => {
          const pending = new Map(state.startupPending)
          const claims = new Map<string, Deferred.Deferred<boolean>>()
          for (const row of rows) {
            const deferred = pending.get(row.session_id) ?? Deferred.makeUnsafe<boolean>()
            pending.set(row.session_id, deferred)
            claims.set(row.session_id, deferred)
          }
          return [claims, { ...state, startupPending: pending }] as const
        })
      : new Map<string, Deferred.Deferred<boolean>>()
    yield* RecoveryTrace.event("startup-pending-installed", { count: startupClaims.size })

    const settleStartupClaim = Effect.fnUntraced(function* (sessionID: string, prepared: boolean) {
      const deferred = startupClaims.get(sessionID)
      if (!deferred) return
      const current = SynchronizedRef.getUnsafe(ref).startupPending.get(sessionID)
      if (current !== deferred) return
      yield* settleStartupPending(sessionID, prepared)
    })

    const quarantineDependency = Effect.fnUntraced(function* (row: Row, reason: string) {
      const quarantined = decodeRow(
        yield* database.db.get<Row>(sql`
          UPDATE runtime_execution
          SET state = ${"recovery_needed"}, fence = ${row.fence + 1}, retry_at = NULL, time_updated = ${Date.now()}
          WHERE session_id = ${row.session_id}
            AND owner_lineage = ${row.owner_lineage}
            AND owner_instance = ${row.owner_instance}
            AND fence = ${row.fence}
            AND state = ${row.state}
            AND desired_active = ${row.desired_active}
          RETURNING *
        `),
      )
      yield* Effect.logWarning("runtime recovery parent dependency quarantined", {
        sessionID: row.session_id,
        reason,
        transitioned: quarantined !== undefined,
        fence: quarantined?.fence,
      })
    })

    const runClaimed = Effect.fnUntraced(function* (record: ExecutionRecord, permitHeld: boolean) {
      return yield* Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const remainingMs = record.retryAt === undefined ? 0 : Math.max(0, record.retryAt - now)
        if (record.retryAt !== undefined) {
          yield* Effect.logInfo("restart diagnostic recovery retry deadline", {
            ...recordFields(record),
            now,
            remainingMs,
            expired: remainingMs === 0,
          })
        }
        if (record.retryAt !== undefined && remainingMs > 0) {
          const local = SynchronizedRef.getUnsafe(ref).active.get(record.sessionID)
          if (!local?.retryRevoked || local.fence !== record.fence) return false
          const wake = yield* Effect.raceAllFirst([
            Effect.sleep(Duration.millis(remainingMs)).pipe(Effect.as("retry_deadline" as const)),
            awaitDraining.pipe(Effect.as("runtime_drain" as const)),
            Deferred.await(local.retryRevoked).pipe(Effect.as("revoked" as const)),
          ]).pipe(
            RecoveryTrace.phase("retry-deadline", {
              kind: "scheduled",
              retryAt: record.retryAt,
              waiter: "retry-deadline-or-draining-or-revoked",
            }),
          )
          yield* Effect.logInfo("restart diagnostic recovery retry wait ended", {
            sessionID: record.sessionID,
            retryAt: record.retryAt,
            wake,
            lineage: identity.lineage,
            instance: identity.instance,
          })
          if (wake === "revoked") return false
        }
        if (record.state === "retry_wait") {
          const resumed = yield* resumeRetry(record.sessionID).pipe(RecoveryTrace.phase("resume-retry"))
          if (!resumed) {
            yield* Effect.logWarning("restart diagnostic recovery exited without running", {
              ...recordFields(record),
              reason: SynchronizedRef.getUnsafe(ref).phase === "running" ? "resumeRetry_failed" : "runtime_drain",
              lineage: identity.lineage,
              instance: identity.instance,
            })
            return false
          }
        }
        const recoveryRecord = { ...record, state: "active" as const, retryAt: undefined }
        let preparationAttempts = record.recoveryPreparationAttempts
        yield* Effect.logInfo("restart diagnostic recovery run started", {
          ...recordFields(recoveryRecord),
          recoveryRecord,
        })
        while (true) {
          if (!(yield* beforeTurn(record.sessionID).pipe(RecoveryTrace.phase("validate-recovery-turn")))) return false
          recoveryPreparedSessions.delete(record.sessionID)
          // Recheck after acquiring the permit, not just before waiting for it.
          const work = Effect.gen(function* () {
            if (!permitHeld) yield* RecoveryTrace.event("preparation-permit-acquired")
            if (!(yield* beforeTurn(record.sessionID).pipe(RecoveryTrace.phase("validate-claimed-turn")))) return
            yield* RecoveryTrace.update({ preparationAttempt: preparationAttempts + 1 })
            yield* run(recoveryRecord).pipe(RecoveryTrace.phase("durable-preparation", { kind: "preparation" }))
            yield* Effect.logInfo("runtime recovery continuation returned successfully", {
              ...recordFields(recoveryRecord),
            })
            yield* complete(record.sessionID).pipe(withRecoveryPhase("execution-completion"))
          })
          const exit = yield* permitHeld
            ? Effect.exit(work)
            : recoveryPermits
                .withPermit(Effect.exit(work))
                .pipe(RecoveryTrace.phase("preparation-permit", { kind: "permit", waiter: "recovery-permits" }))
          if (Exit.isSuccess(exit)) break
          if (recoveryPreparedSessions.has(record.sessionID) || Cause.hasInterrupts(exit.cause))
            return yield* Effect.failCause(exit.cause)

          yield* Effect.logWarning("restart diagnostic recovery preparation failed", {
            ...recordFields(record),
            ...recoveryFailureFields(exit.cause, "preparation"),
            preparationAttempt: preparationAttempts + 1,
            rowTransitioned: false,
          })
          const retry = yield* retryRecoveryPreparation({
            ...record,
            recoveryPreparationAttempts: preparationAttempts,
          }).pipe(RecoveryTrace.phase("record-preparation-failure"))
          yield* RecoveryTrace.event("preparation-retry-decision", { status: retry.status })
          if (retry.status === "quarantined") return false
          if (retry.status === "conflict") return yield* Effect.failCause(exit.cause)
          if (retry.status === "parked") return false
          preparationAttempts = retry.attempts
          yield* RecoveryTrace.update({ preparationAttempt: preparationAttempts })
          const wake = yield* Effect.raceFirst(
            Effect.sleep(Duration.millis(Math.max(0, retry.retryAt - (yield* Clock.currentTimeMillis)))).pipe(
              Effect.as("retry_deadline" as const),
            ),
            awaitDraining.pipe(Effect.as("runtime_drain" as const)),
          ).pipe(
            RecoveryTrace.phase("preparation-retry", {
              kind: "scheduled",
              retryAt: retry.retryAt,
              waiter: "retry-deadline-or-draining",
            }),
          )
          yield* Effect.logInfo("runtime recovery preparation retry wait ended", {
            sessionID: record.sessionID,
            retryAt: retry.retryAt,
            wake,
            lineage: identity.lineage,
            instance: identity.instance,
          })
          if (!(yield* resumeRetry(record.sessionID).pipe(RecoveryTrace.phase("resume-preparation-retry"))))
            return false
        }
        if (record.parentMode === "background" && record.parentSessionID)
          yield* scheduleNotification(
            record.parentSessionID,
            run({ ...recoveryRecord, state: "completed", parentNotificationState: "pending" }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("background task recovery notification remains pending", {
                  ...recordFields(record),
                  ...recoveryFailureFields(cause, "child-notification"),
                  rowTransitioned: false,
                }),
              ),
            ),
          )
        return true
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              const fence = yield* markRecoveryNeeded(record.sessionID).pipe(
                Effect.catchCause((failure) =>
                  Effect.logError("restart diagnostic recovery transition failed", {
                    ...recordFields(record),
                    ...recoveryFailureFields(failure, "recovery-needed-transition"),
                    rowTransitioned: false,
                  }).pipe(Effect.as(undefined)),
                ),
              )
              yield* Effect.logWarning("restart diagnostic recovery interrupted", {
                ...recordFields(record),
                operation: "recovery",
                phase: "interrupted",
                claimedFence: record.fence,
                rowTransitioned: fence !== undefined,
                fence,
                lineage: identity.lineage,
                instance: identity.instance,
              })
            }),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const fence = yield* markRecoveryNeeded(record.sessionID).pipe(
              Effect.catchCause((failure) =>
                Effect.logError("restart diagnostic recovery transition failed", {
                  ...recordFields(record),
                  ...recoveryFailureFields(failure, "recovery-needed-transition"),
                  rowTransitioned: false,
                  lineage: identity.lineage,
                  instance: identity.instance,
                }).pipe(Effect.as(undefined)),
              ),
            )
            yield* Effect.logError("restart diagnostic recovery failed", {
              ...recordFields(record),
              ...recoveryFailureFields(
                cause,
                recoveryPreparedSessions.has(record.sessionID) ? "continuation" : "preparation",
              ),
              claimedFence: record.fence,
              recoveryPrepared: recoveryPreparedSessions.has(record.sessionID),
              rowTransitioned: fence !== undefined,
              fence,
              lineage: identity.lineage,
              instance: identity.instance,
            })
            return false
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            recoveryPreparedSessions.delete(record.sessionID)
            const row = yield* read(record.sessionID)
            if (row?.desired_active !== 1 || (yield* RuntimeRetirement.lookup(database, record.sessionID)))
              yield* complete(record.sessionID)
          }).pipe(Effect.orDie),
        ),
      )
    })

    yield* RecoveryTrace.stage("schedule-recovery-candidates")
    yield* Effect.forEach(
      rows,
      (row) =>
        Effect.gen(function* () {
          const completion = results.get(row.session_id)!
          const process = Effect.gen(function* () {
            yield* RecoveryTrace.event("candidate-startup-pending", { pending: startupClaims.has(row.session_id) })
            // Native replay cannot reconstruct the in-memory unattended executor or verifier binding.
            const unattended = yield* database.db.get(sql`
              SELECT 1 FROM session WHERE id = ${row.session_id}
                AND json_extract(metadata, '$.unattendedTurn.fence') = ${row.fence}
                AND json_extract(metadata, '$.unattendedTurn.messageID') IS NOT NULL
              UNION ALL SELECT 1 FROM session_goal_verifier WHERE session_id = ${row.session_id}
            `)
            if (unattended) {
              yield* quarantineDependency(row, "interrupted unattended goal turn")
              return false
            }
            if (cycleIDs.has(row.session_id)) {
              yield* quarantineDependency(row, "foreground Task dependency cycle")
              return false
            }
            const linked = unresolvedChildren.filter((child) => child.parent_session_id === row.session_id)
            const unavailable = linked.filter((child) => !results.has(child.session_id))
            if (unavailable.length > 0) {
              const unrecoverable = unavailable.some((child) => child.state === "recovery_needed")
              const reason = unrecoverable
                ? "foreground child is already quarantined"
                : "foreground child owner cannot be safely claimed"
              if (unrecoverable) yield* quarantineDependency(row, reason)
              else
                yield* Effect.logWarning("runtime recovery parent deferred for unresolved child", {
                  sessionID: row.session_id,
                  children: unavailable.map((child) => child.session_id),
                  reason,
                })
              return false
            }
            if (linked.length && row.state === "parked") waitingParents.set(row.session_id, row)
            const childResults = yield* Effect.forEach(linked, (child) =>
              Deferred.await(results.get(child.session_id)!),
            ).pipe(
              RecoveryTrace.phase("foreground-dependencies", {
                kind: "dependency",
                waiter: "foreground-child-completion",
                reason: "foreground child must complete before parent recovery",
                childIDs: linked.slice(0, 8).map((child) => child.session_id),
                childCount: linked.length,
              }),
              Effect.ensuring(
                Effect.sync(() => {
                  if (waitingParents.get(row.session_id) === row) waitingParents.delete(row.session_id)
                }),
              ),
            )
            if (childResults.some((success) => !success)) {
              const failedChildren = linked.filter((_, index) => childResults[index] === false)
              const latestChildren = yield* Effect.forEach(failedChildren, (child) => read(child.session_id))
              if (latestChildren.some((child) => child?.state === "recovery_needed"))
                yield* quarantineDependency(row, "foreground child recovery did not complete")
              else
                yield* Effect.logWarning("runtime recovery parent deferred after another child claim", {
                  sessionID: row.session_id,
                  children: failedChildren.map((child) => child.session_id),
                })
              return false
            }

            if (row.state === "active" || row.state === "waiting_child") {
              return yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  yield* recoveryPermits
                    .take(1)
                    .pipe(RecoveryTrace.phase("preparation-permit", { kind: "permit", waiter: "recovery-permits" }))
                  recoverySetupPermits.add(row.session_id)
                  yield* RecoveryTrace.event("preparation-permit-acquired")
                  return yield* restore(
                    Effect.gen(function* () {
                      const claim = () => claimForRecovery(row).pipe(RecoveryTrace.phase("ownership-claim"))
                      const record = startupReady
                        ? yield* recoveryStartPacing
                            .withPermit(
                              Effect.gen(function* () {
                                const now = yield* Clock.currentTimeMillis
                                const wait =
                                  lastRecoveryStart === undefined ? 0 : Math.max(0, lastRecoveryStart + 2_000 - now)
                                if (wait > 0)
                                  yield* Effect.sleep(Duration.millis(wait)).pipe(
                                    RecoveryTrace.phase("startup-pacing", { kind: "scheduled", retryAt: now + wait }),
                                  )
                                const record = yield* claim()
                                if (record) lastRecoveryStart = yield* Clock.currentTimeMillis
                                return record
                              }),
                            )
                            .pipe(
                              RecoveryTrace.phase("startup-pacing-permit", {
                                kind: "permit",
                                waiter: "recovery-start-pacing",
                              }),
                            )
                        : yield* claim()
                      if (!record) return false
                      return yield* runClaimed(record, true)
                    }),
                  )
                }).pipe(Effect.ensuring(releaseRecoverySetup(row.session_id))),
              )
            }
            const record = yield* claimForRecovery(row).pipe(RecoveryTrace.phase("ownership-claim"))
            if (!record) return false
            return yield* runClaimed(record, false)
          })
          yield* process.pipe(
            Effect.tap((success) => Deferred.succeed(completion, success)),
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                yield* Effect.logError("runtime recovery dependency scheduler failed", {
                  sessionID: row.session_id,
                  causeType: typeof cause,
                })
                yield* Deferred.succeed(completion, false)
              }),
            ),
            Effect.ensuring(
              Effect.gen(function* () {
                yield* Deferred.succeed(completion, false)
                yield* settleStartupClaim(row.session_id, false)
              }),
            ),
            (effect) =>
              trace.track(
                {
                  sessionID: row.session_id,
                  parentSessionID: row.parent_session_id ?? undefined,
                  previousFence: row.fence,
                  recoveryAttempt: row.recovery_attempts,
                  preparationAttempt: row.recovery_preparation_attempts,
                },
                effect,
              ),
            Effect.forkIn(scope, { startImmediately: true }),
          )
        }),
      { concurrency: "unbounded", discard: true },
    )

    const notificationCandidates = yield* database.db.all<Row>(sql`
      WITH RECURSIVE cancelled(session_id) AS (
        SELECT session_id FROM runtime_execution WHERE state = ${"cancelled"}
        UNION
        SELECT child.session_id
        FROM runtime_execution child
        JOIN cancelled parent ON child.parent_session_id = parent.session_id
      )
      SELECT * FROM runtime_execution
      WHERE desired_active = 1 AND state = ${"completed"}
        AND owner_lineage = ${identity.lineage}
        AND parent_mode = ${"background"}
        AND parent_notification_state IN ('pending', 'delivering')
        AND session_id NOT IN (SELECT session_id FROM cancelled)
        AND session_id NOT IN (SELECT value FROM json_each(${JSON.stringify(protectedIDs)}))
        AND session_id NOT IN (SELECT session_id FROM session_handoff_recovery_hold)
    `)
    const notifications = notificationCandidates.filter(
      (row) => row.owner_instance === identity.instance || ownerLiveness(row, owner) === "dead",
    )
    if (notifications.length < notificationCandidates.length)
      yield* Effect.logWarning("background notifications deferred because owner liveness was not established", {
        count: notificationCandidates.length - notifications.length,
      })
    yield* Effect.forEach(
      notifications,
      (row) => {
        if (!row.parent_session_id) return Effect.void
        return scheduleNotification(
          row.parent_session_id,
          run(toExecutionRecord(row)).pipe(
            Effect.catchCause((cause) => {
              const error = Cause.squash(cause)
              return Effect.logWarning("background task recovery notification remains pending", {
                sessionID: row.session_id,
                parentSessionID: row.parent_session_id,
                errorType: error instanceof Error ? error.name : typeof error,
              })
            }),
          ),
        )
      },
      { concurrency: "unbounded", discard: true },
    )
  })

  const status = Effect.fn("RuntimeLifecycle.status")(function* () {
    const database = databaseRef.current ?? (yield* Database.Service)
    const local = SynchronizedRef.getUnsafe(ref)
    const parked = yield* database.db.get<{ count: number }>(sql`
      SELECT count(*) as count FROM runtime_execution
      WHERE owner_lineage = ${identity.lineage} AND desired_active = 1 AND state IN ('parked', 'retry_wait')
    `)
    return {
      state: local.phase,
      action: local.action,
      active: new Set([
        ...local.active.keys(),
        ...local.leases.keys(),
        ...[...managed.values()].map((entry) => entry.sessionID),
      ]).size,
      parked: parked?.count ?? 0,
      restartSupported: identity.restartSupported,
      lineage: identity.lineage,
      instance: identity.instance,
    }
  })

  const isParked = Effect.fnUntraced(function* (sessionID: string) {
    if (SynchronizedRef.getUnsafe(ref).active.has(sessionID)) return false
    const row = yield* read(sessionID)
    return row?.state === "parked" || row?.state === "retry_wait"
  })

  const runHandoffRecovery: Interface["runHandoffRecovery"] = (records, run, onFailure, onSuccess) =>
    Effect.suspend(() => {
      const database = databaseRef.current
      if (!database)
        return Effect.fail(new RuntimeDrainingError({ message: "Guarded recovery requires a bound database" }))
      return Effect.gen(function* () {
        yield* SynchronizedRef.modifyEffect(ref, (state) =>
          Effect.gen(function* () {
            if (state.phase !== "running") return yield* new RuntimeDrainingError({ message: "Runtime is draining" })
            for (const record of records) {
              const row = yield* read(record.sessionID)
              if (
                state.active.has(record.sessionID) ||
                state.leases.has(record.sessionID) ||
                row?.owner_instance !== identity.instance ||
                row.owner_lineage !== identity.lineage ||
                row.fence !== record.fence ||
                row.state !== "active"
              )
                return yield* new RuntimeDrainingError({
                  message: "Guarded recovery ownership changed before scheduling",
                })
            }
            const active = new Map(state.active)
            for (const record of records)
              active.set(record.sessionID, { fence: record.fence, leases: 0, recoveryOwner: true, mode: "active" })
            return [undefined, { ...state, active }] as const
          }),
        )
        // The durable transaction has claimed the whole tree. Execute one dependency at a time, leaves first.
        const pending = new Map(records.map((record) => [record.sessionID, record]))
        const rootRecord = records.find((record) => record.sessionID === record.handoffRootSessionID)
        const control = rootRecord
          ? yield* database.db.get<{ data: string }>(sql`SELECT data FROM session_handoff_control
              WHERE session_id=${rootRecord.sessionID} AND reservation=${rootRecord.handoffReservation} AND state='active'`)
          : undefined
        const rootAdmission =
          rootRecord && control && rootRecord.handoffReservation
            ? {
                sessionID: rootRecord.sessionID,
                reservation: rootRecord.handoffReservation,
                ownerLineage: identity.lineage,
                ownerInstance: identity.instance,
                fence: rootRecord.fence,
                controlData: control.data,
              }
            : undefined
        const worker = Effect.gen(function* () {
          while (pending.size > 0) {
            const leaf = [...pending.values()].find(
              (record) => ![...pending.values()].some((child) => child.parentSessionID === record.sessionID),
            )
            if (!leaf) return yield* Effect.die(new Error("Guarded Task recovery dependency cycle"))
            if (!(yield* beforeTurn(leaf.sessionID)))
              return yield* Effect.die(new Error("Guarded recovery continuation lost its fence"))
            yield* run(leaf).pipe(
              Effect.provideService(SessionHandoffRecoveryQueue.CurrentFrame, leaf.recoveryQueueFrame),
              Effect.provideService(
                SessionHandoffRecovery.CurrentRootAdmission,
                leaf.sessionID === rootAdmission?.sessionID ? rootAdmission : undefined,
              ),
            )
            const rootSessionID =
              leaf.handoffRootSessionID ??
              records.find((record) => !records.some((parent) => parent.sessionID === record.parentSessionID))
                ?.sessionID
            if (rootSessionID && leaf.sessionID !== rootSessionID) {
              const snapshot = yield* SessionHandoffRecovery.inspect(
                database,
                rootSessionID,
                (sessionID) =>
                  verifyOwner(sessionID).pipe(Effect.provideService(Database.Service, database), Effect.orDie),
                processLiveness,
              )
              const child = snapshot.descendants.find((child) => child.childSessionID === leaf.sessionID)
              if (
                !child ||
                child.proof !== "verified" ||
                child.resultState === "none" ||
                child.resultState === "uncertain"
              )
                return yield* Effect.die(
                  new Error("Guarded Task continuation did not persist a safe actual child result"),
                )
            }
            yield* complete(leaf.sessionID)
            pending.delete(leaf.sessionID)
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              for (const record of pending.values()) yield* markRecoveryNeeded(record.sessionID)
              if (onFailure) yield* onFailure(cause)
              yield* Effect.logError("guarded same-input continuation failed; remaining dependencies stay held", {
                ...recoveryFailureFields(cause, "handoff-continuation"),
              })
            }),
          ),
        )
        const frames = records.flatMap((record) => (record.recoveryQueueFrame ? [record.recoveryQueueFrame] : []))
        if (frames.length === records.length && frames.length > 0) {
          const finish = (connection: SessionHandoffRecovery.Connection) =>
            SessionHandoffRecoveryQueue.finish(
              connection,
              frames,
              onSuccess ?? (() => Effect.void),
              (id) => verifyOwner(id, connection).pipe(Effect.provideService(Database.Service, database), Effect.orDie),
              processLiveness,
            ).pipe(
              Effect.tap((decision) =>
                decision.state === "held" && decision.reason !== "not_ready"
                  ? Effect.gen(function* () {
                      yield* connection.db
                        .run(sql`UPDATE session_handoff_recovery_queue_block SET reason=${decision.reason}
                    WHERE recovery_request_id=${frames[0]?.recoveryRequestID ?? null} AND state='owned'`)
                      yield* Effect.logWarning("guarded recovery queue restoration remains held", {
                        rootSessionID: frames[0]?.root.sessionID,
                        reason: decision.reason,
                      })
                    })
                  : Effect.void,
              ),
              Effect.orDie,
            )
          for (const record of records) handoffCompletions.set(record.sessionID, { fence: record.fence, finish })
        }
        yield* worker.pipe(Effect.forkIn(scope))
      }).pipe(Effect.provideService(Database.Service, database), Effect.catchTag("EffectDrizzleQueryError", Effect.die))
    })

  return {
    identity,
    traceStartup,
    withDurableAdmission,
    withConfigReload,
    bindDatabase(database: Database.Interface) {
      databaseRef.current = database
    },
    finishStartupRecovery,
    recoveryPrepared,
    admit,
    checkSteeringAdmission,
    authorizeChild,
    retireRoot,
    runManagedCommand,
    commandStatus,
    cancel,
    withQueueResume,
    waitCancel,
    waitForIdle,
    finishCancel,
    verifyOwner,
    reconstructChild,
    setParentMode,
    claimParentNotification,
    releaseParentNotificationClaim,
    acknowledgeParentNotification,
    scheduleNotification,
    progress,
    release,
    releaseInterrupted,
    beforeTurn,
    cooperativePause,
    cooperativeBoundary,
    cooperativeResume,
    ownershipFence,
    checkpoint,
    retry,
    wakeRetry,
    awaitRetryWake,
    resumeRetry,
    park,
    complete,
    awaitDraining,
    awaitDrain,
    awaitStop,
    request,
    status,
    canCancel,
    isParked,
    recover,
    runHandoffRecovery,
  } as Interface
}

export function unavailable(): Interface {
  const identity = { lineage: "unavailable", instance: "unavailable", restartSupported: false }
  const status = { state: "running" as const, active: 0, parked: 0, ...identity }
  return {
    identity,
    traceStartup: (effect) => effect,
    cooperativePause: () =>
      Effect.fail(new RuntimeDrainingError({ message: "Cooperative pause requires a tracked runtime" })),
    cooperativeBoundary: () => Effect.succeed("none"),
    cooperativeResume: () =>
      Effect.fail(new RuntimeDrainingError({ message: "Cooperative resume requires a tracked runtime" })),
    withDurableAdmission: (effect) => effect,
    checkSteeringAdmission: () => Effect.fail(new RuntimeDrainingError({ message: "Tracked runtime is unavailable" })),
    // Embedded runtimes have no lifecycle-owned work to exclude.
    withConfigReload: (effect) => effect,
    bindDatabase() {},
    finishStartupRecovery: () => Effect.void,
    recoveryPrepared: () => Effect.void,
    authorizeChild: () =>
      Effect.fail(new RuntimeDrainingError({ message: "Managed child requires a tracked runtime" })),
    admit: () =>
      Effect.suspend(() =>
        process.env.OPENCODE_MANAGED_PROFILE === "1"
          ? Effect.fail(new RuntimeDrainingError({ message: "Managed execution requires a tracked runtime" }))
          : Effect.succeed({ manualRecovery: false, fence: 0 }),
      ),
    retireRoot: (sessionID) =>
      Effect.fail(new RuntimeRetirement.RootRetirementError({ sessionID, reason: "unavailable" })),
    runManagedCommand: (sessionID) => Effect.fail(new ManagedCommand.AdmissionError({ sessionID })),
    commandStatus: () => Effect.succeed("unknown"),
    cancel: () => Effect.succeed(true),
    withQueueResume: (_, __, transaction) => transaction(() => Effect.void),
    waitCancel: () => Effect.void,
    waitForIdle: () => Effect.void,
    finishCancel: () => Effect.void,
    verifyOwner: () => Effect.succeed("unknown"),
    reconstructChild: () => Effect.succeed(false),
    setParentMode: () => Effect.void,
    claimParentNotification: () => Effect.succeed(false),
    releaseParentNotificationClaim: () => Effect.void,
    acknowledgeParentNotification: () => Effect.void,
    scheduleNotification: () => Effect.void,
    progress: () => Effect.void,
    release: () => Effect.void,
    releaseInterrupted: () => Effect.succeed("absent"),
    beforeTurn: () => Effect.succeed(true),
    ownershipFence: () => Effect.succeed(undefined),
    checkpoint: () => Effect.succeed(true),
    retry: () => Effect.void,
    wakeRetry: () => Effect.succeed(false),
    awaitRetryWake: () => Effect.never,
    resumeRetry: () => Effect.succeed(true),
    park: () => Effect.void,
    complete: () => Effect.void,
    awaitDraining: Effect.never,
    awaitDrain: Effect.never,
    awaitStop: Effect.never,
    request: () => Effect.succeed(status),
    status: () => Effect.succeed(status),
    canCancel: () => false,
    isParked: () => Effect.succeed(false),
    recover: () => Effect.void,
    runHandoffRecovery: () =>
      Effect.fail(new RuntimeDrainingError({ message: "Guarded recovery requires a tracked runtime" })),
  }
}

function decodeRow(value: unknown): Row | undefined {
  if (!value || typeof value !== "object") return
  return value as Row
}

export function recoveryFailureFields(cause: Cause.Cause<unknown>, phase: string) {
  const reasons = cause.reasons.slice(0, 4).map((reason) => {
    const failurePhase = diagnosticText(
      Context.getOrUndefined(Cause.reasonAnnotations(reason), RecoveryPhase) ?? phase,
      80,
    )
    if (reason._tag === "Interrupt")
      return { kind: reason._tag, phase: failurePhase, errorType: "Interrupt", fiberID: reason.fiberId }

    // Diagnostics must not replace the original failure, including errors with throwing accessors.
    try {
      const error = reason._tag === "Die" ? reason.defect : reason.error
      const errorType = diagnosticText(
        error instanceof Error ? (diagnosticErrorField(error, "name") ?? "Error") : typeof error,
        80,
      )
      const message =
        error instanceof Error
          ? (diagnosticErrorField(error, "message") ?? "Error message unavailable (accessor omitted)")
          : "Non-Error failure (payload omitted)"
      const errorMessage = diagnosticText(
        errorType === "SyntaxError"
          ? message
              .slice(0, 4096)
              .replace(
                /\b((?:unexpected|invalid|unrecognized)\s+(?:token|identifier|character))\b.*/i,
                "$1 [redacted data]",
              )
          : message,
        512,
      )
      const stack = error instanceof Error ? diagnosticErrorField(error, "stack") : undefined
      // Project before rendering: Effect's pretty printer otherwise traverses arbitrary error payloads and causes.
      const projected = Cause.annotate(
        Cause.die({
          name: errorType,
          message: errorMessage,
          stack: stack?.slice(0, 8192),
        }),
        Cause.reasonAnnotations(reason),
      )
      const errorStack = Cause.prettyErrors(projected)[0]
        ?.stack?.slice(0, 8192)
        .split("\n")
        .filter((line) => /^\s*at\s/.test(line))
        .slice(0, 8)
        .map((line) => diagnosticText(line, 384))
        .join("\n")
      return { kind: reason._tag, phase: failurePhase, errorType, errorMessage, errorStack }
    } catch {
      return { kind: reason._tag, phase: failurePhase, errorType: "Unknown", errorMessage: "Error details unavailable" }
    }
  })
  const first = reasons.find((reason) => reason.kind !== "Interrupt") ?? reasons[0]
  return {
    operation: diagnosticText(phase, 80),
    phase: first?.phase ?? diagnosticText(phase, 80),
    errorType: first?.errorType,
    errorMessage: first && "errorMessage" in first ? first.errorMessage : undefined,
    errorStack: first && "errorStack" in first ? first.errorStack : undefined,
    causeReasons: reasons,
    omittedCauseReasons: Math.max(0, cause.reasons.length - reasons.length),
  }
}

function rowFields(row: Row) {
  return {
    sessionID: row.session_id,
    directory: row.directory,
    state: row.state,
    desiredActive: row.desired_active === 1,
    retryAt: row.retry_at,
    ownerLineage: row.owner_lineage,
    ownerInstance: row.owner_instance,
    ownerPID: row.owner_pid,
    fence: row.fence,
    parentSessionID: row.parent_session_id,
    parentMessageID: row.parent_message_id,
    parentCallID: row.parent_call_id,
    parentMode: row.parent_mode ?? undefined,
    parentNotificationState: row.parent_notification_state ?? undefined,
    recoveryAttempts: row.recovery_attempts,
    recoveryPreparationAttempts: row.recovery_preparation_attempts,
  }
}

function recordFields(record: ExecutionRecord) {
  return {
    sessionID: record.sessionID,
    directory: record.directory,
    state: record.state,
    retryAt: record.retryAt,
    ownerLineage: record.ownerLineage,
    ownerInstance: record.ownerInstance,
    fence: record.fence,
    parentSessionID: record.parentSessionID,
    parentMessageID: record.parentMessageID,
    parentCallID: record.parentCallID,
    parentMode: record.parentMode,
    parentNotificationState: record.parentNotificationState,
    recoveryAttempts: record.recoveryAttempts,
    recoveryPreparationAttempts: record.recoveryPreparationAttempts,
  }
}

function toExecutionRecord(row: Row): ExecutionRecord {
  return {
    sessionID: row.session_id,
    directory: row.directory,
    ownerLineage: row.owner_lineage,
    ownerInstance: row.owner_instance,
    fence: row.fence,
    state: row.state,
    retryAt: row.retry_at ?? undefined,
    parentSessionID: row.parent_session_id ?? undefined,
    parentMessageID: row.parent_message_id ?? undefined,
    parentCallID: row.parent_call_id ?? undefined,
    parentMode: row.parent_mode ?? undefined,
    parentNotificationState: row.parent_notification_state ?? undefined,
    recoveryAttempts: row.recovery_attempts,
    recoveryPreparationAttempts: row.recovery_preparation_attempts,
  }
}

function recoveryDependencyCycles(dependencies: Map<string, string[]>) {
  const visiting: string[] = []
  const visited = new Set<string>()
  const cycles = new Set<string>()
  const visit = (sessionID: string) => {
    const cycleStart = visiting.indexOf(sessionID)
    if (cycleStart >= 0) {
      for (const item of visiting.slice(cycleStart)) cycles.add(item)
      return
    }
    if (visited.has(sessionID)) return
    visiting.push(sessionID)
    for (const child of dependencies.get(sessionID) ?? []) visit(child)
    visiting.pop()
    visited.add(sessionID)
  }
  for (const sessionID of dependencies.keys()) visit(sessionID)
  return cycles
}

const defaultLayer = Layer.succeed(Service)(unavailable())

export const node = LayerNode.make({ service: Service, layer: defaultLayer, deps: [Database.node] })

export * as RuntimeLifecycle from "./runtime-lifecycle"
