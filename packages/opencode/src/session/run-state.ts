import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstanceState } from "@/effect/instance-state"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Runner } from "@/effect/runner"
import { BackgroundJob } from "@/background/job"
import { Effect, Latch, Layer, Scope, Context, Option, Cause } from "effect"
import { Session } from "./session"
import { MessageID, SessionID } from "./schema"
import { SessionStatus } from "./status"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { RecoveryTrace } from "@/diagnostics/recovery-trace"
import { SessionQueue } from "./queue"
import { randomUUID } from "node:crypto"

export interface Interface {
  readonly admit: <E>(
    sessionID: SessionID,
    prepare: (active?: SessionV1.User["model"], executionID?: string) => Effect.Effect<SessionV1.User | undefined, E>,
    options?: { executionID?: string; assignment?: boolean },
  ) => Effect.Effect<void, E>
  readonly withdraw: <E>(
    sessionID: SessionID,
    messageID: SessionV1.User["id"],
    mutation: Effect.Effect<void, E>,
  ) => Effect.Effect<void, E>
  readonly observe: (sessionID: SessionID, parent: SessionV1.User, visible: ReadonlySet<string>) => Effect.Effect<void>
  readonly beginExecution: (sessionID: SessionID, parentID: MessageID) => Effect.Effect<void>
  readonly assertNotBusy: (sessionID: SessionID) => Effect.Effect<void, Session.BusyError>
  readonly workerActive: (sessionID: SessionID) => Effect.Effect<string | null>
  readonly workerPromptID: (sessionID: SessionID) => Effect.Effect<string | null>
  readonly workerExecution: (sessionID: SessionID) => Effect.Effect<string | null>
  readonly workerShell: (sessionID: SessionID) => Effect.Effect<"Shell" | "ShellThenRun" | null>
  readonly reconcileWorkerSteers: (sessionID: SessionID) => Effect.Effect<void>
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly ensureRunning: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
  ) => Effect.Effect<SessionV1.WithParts>
  readonly enqueue: <E = never>(
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
    prepare?: (active?: SessionV1.User["model"], idle?: boolean) => Effect.Effect<SessionV1.User, E>,
    options?: { idle?: boolean; executionID?: string; assignment?: boolean; onAdmitted?: Effect.Effect<void> },
  ) => Effect.Effect<SessionV1.WithParts, E>
  readonly startIfIdle: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts, never, Scope.Scope>,
    prepare: Effect.Effect<boolean, never, Scope.Scope>,
    explicit?: boolean,
  ) => Effect.Effect<boolean>
  readonly startShell: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
    ready?: Latch.Latch,
  ) => Effect.Effect<SessionV1.WithParts, Session.BusyError | RuntimeLifecycle.RuntimeDrainingError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunState") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const queue = yield* SessionQueue.Service
    const runtime = Option.getOrElse(
      yield* Effect.serviceOption(RuntimeLifecycle.Service),
      () => RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable(),
    )

    const state = yield* InstanceState.make(
      Effect.fn("SessionRunState.state")(function* () {
        const scope = yield* Scope.Scope
        const runners = new Map<SessionID, Runner.Runner<SessionV1.WithParts>>()
        const selections = new Map<SessionID, SessionV1.User[]>()
        const executions = new Map<SessionID, { id: string; activeID?: string }>()
        const freshExecution = (sessionID: SessionID) => {
          const next: { id: string; activeID?: string } = { id: randomUUID() }
          executions.set(sessionID, next)
          return next
        }
        const execution = (sessionID: SessionID) => {
          const current = executions.get(sessionID)
          if (current) return current
          return freshExecution(sessionID)
        }
        const select = (parent: SessionV1.User, assignment = true) => {
          const current =
            assignment && runners.get(parent.sessionID)?.state._tag === "Idle"
              ? freshExecution(parent.sessionID)
              : execution(parent.sessionID)
          if (assignment) current.activeID ??= parent.id
          const admitted = selections.get(parent.sessionID)
          if (admitted) admitted.push(parent)
          else selections.set(parent.sessionID, [parent])
        }
        yield* Effect.addFinalizer(
          Effect.fnUntraced(function* () {
            yield* Effect.forEach(runners.values(), (runner) => runner.cancelWithReason("scope"), {
              concurrency: "unbounded",
              discard: true,
            })
            runners.clear()
          }),
        )
        return { runners, selections, executions, execution, freshExecution, select, scope }
      }),
    )

    const runner = Effect.fn("SessionRunState.runner")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(sessionID)
      if (existing) return existing
      const next = Runner.make<SessionV1.WithParts>(data.scope, {
        onIdle: Effect.gen(function* () {
          if (next.busy) return
          const executionID = data.executions.get(sessionID)?.id
          data.runners.delete(sessionID)
          data.selections.delete(sessionID)
          data.executions.delete(sessionID)
          if (executionID)
            yield* queue
              .discardWorkerSteers(sessionID, executionID)
              .pipe(
                Effect.catchIf(
                  (error) => error.reason === "archived" || error.reason === "not_found" || error.reason === "scope",
                  () => Effect.void,
                ),
                Effect.orDie,
              )
          if (yield* runtime.isParked(sessionID)) {
            yield* status.set(sessionID, { type: "busy" })
            return
          }
          yield* status.set(sessionID, { type: "idle" })
        }),
        onBusy: status.set(sessionID, { type: "busy" }),
      })
      data.runners.set(sessionID, next)
      return next
    })

    // Cancellation belongs to each waiter, not to the shared session runner.
    const onCancellation = <E>(
      work: Effect.Effect<SessionV1.WithParts, E>,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
    ) =>
      work.pipe(
        Effect.catchCause((cause) =>
          Cause.squash(cause) instanceof Runner.Cancelled ? onInterrupt : Effect.failCause(cause),
        ),
      )

    const assertNotBusy = Effect.fn("SessionRunState.assertNotBusy")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(sessionID)
      if (existing?.busy) yield* busyError(sessionID)
    })

    const workerActive = Effect.fn("SessionRunState.workerActive")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const current = data.runners.get(sessionID)
      const runnerState = current?.state._tag
      if (runnerState !== "Running" && runnerState !== "RunningQueued") return null
      return data.executions.get(sessionID)?.id ?? null
    })

    const workerPromptID = Effect.fn("SessionRunState.workerPromptID")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const current = data.runners.get(sessionID)
      const runnerState = current?.state._tag
      if (runnerState !== "Running" && runnerState !== "RunningQueued") return null
      return data.executions.get(sessionID)?.activeID ?? null
    })

    const workerExecution = Effect.fn("SessionRunState.workerExecution")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const current = data.runners.get(sessionID)
      if (!current?.busy) return null
      return data.executions.get(sessionID)?.id ?? null
    })

    const workerShell = Effect.fn("SessionRunState.workerShell")(function* (sessionID: SessionID) {
      const current = (yield* runner(sessionID)).state._tag
      return current === "Shell" || current === "ShellThenRun" ? current : null
    })

    const reconcileWorkerSteers = Effect.fn("SessionRunState.reconcileWorkerSteers")(function* (sessionID: SessionID) {
      const current = yield* runner(sessionID)
      yield* current.admit(() =>
        current.busy ? Effect.void : queue.discardOrphanWorkerSteers(sessionID).pipe(Effect.orDie),
      )
    })

    const cancel = Effect.fn("SessionRunState.cancel")(function* (sessionID: SessionID) {
      const pending = [sessionID]
      const cancelled = new Set<SessionID>()
      while (pending.length > 0) {
        const current = pending.pop()!
        if (cancelled.has(current)) continue
        cancelled.add(current)
        yield* cancelBackgroundJobs(background, current)
        const data = yield* InstanceState.get(state)
        const existing = data.runners.get(current)
        if (existing) yield* existing.cancel
        else yield* status.set(current, { type: "idle" })
        yield* sessions.cancelTitle(current)
        const children = yield* sessions.children(current)
        pending.push(...children.map((child) => child.id))
      }
    })

    const ensureRunning = Effect.fn("SessionRunState.ensureRunning")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
    ) {
      yield* RecoveryTrace.event("runner.entry")
      const data = yield* InstanceState.get(state)
      const saved = data.executions.has(sessionID)
        ? undefined
        : yield* queue.workerControl(sessionID).pipe(Effect.orDie)
      const current = yield* runner(sessionID)
      if (current.state._tag === "Idle" && !data.executions.has(sessionID)) {
        const execution = data.freshExecution(sessionID)
        execution.activeID = saved?.promptID ?? undefined
      }
      data.execution(sessionID)
      return yield* onCancellation(current.ensureRunning(work), onInterrupt)
    })

    const activeModel = Effect.fn("SessionRunState.activeModel")(function* (sessionID: SessionID, active: boolean) {
      if (!active) return
      const data = yield* InstanceState.get(state)
      const parent = data.selections.get(sessionID)?.at(-1)
      if (!parent) return
      const response = yield* sessions
        .findMessage(sessionID, (message) => message.info.role === "assistant" && message.info.parentID === parent.id)
        .pipe(Effect.orDie)
      if (Option.isSome(response) && response.value.info.role === "assistant") {
        const assistant = response.value.info
        // Runner cleanup can lag the durable terminal response. Tool steps still own the turn.
        if (
          assistant.time.completed &&
          (assistant.error ||
            (assistant.finish &&
              !["tool-calls", "unknown"].includes(assistant.finish) &&
              !response.value.parts.some(
                (part) =>
                  part.type === "tool" &&
                  !part.metadata?.providerExecuted &&
                  !(
                    part.state.status === "error" &&
                    part.state.metadata?.interrupted === true &&
                    part.state.metadata?.crashInterrupted !== true
                  ) &&
                  !(part.tool === "StructuredOutput" && assistant.structured !== undefined),
              )))
        )
          return
      }
      return parent.model
    })

    const enqueue = Effect.fn("SessionRunState.enqueue")(function* <E = never>(
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
      prepare?: (active?: SessionV1.User["model"], idle?: boolean) => Effect.Effect<SessionV1.User, E>,
      options?: { idle?: boolean; executionID?: string; assignment?: boolean; onAdmitted?: Effect.Effect<void> },
    ) {
      const data = yield* InstanceState.get(state)
      let selected: SessionV1.User | undefined
      let queued = false
      return yield* onCancellation(
        (yield* runner(sessionID)).enqueue(
          Effect.gen(function* () {
            if (queued && selected && options?.assignment !== false) {
              const execution = data.freshExecution(sessionID)
              execution.activeID = selected.id
              yield* queue.workerPromptSet(sessionID, selected.id).pipe(Effect.orDie)
            }
            return yield* work
          }),
          prepare
            ? (active, idle) =>
                options?.idle && !idle
                  ? Effect.die(new Error("Worker execution changed before admission"))
                  : activeModel(sessionID, active).pipe(
                      Effect.flatMap(prepare),
                      Effect.tap((parent) =>
                        Effect.gen(function* () {
                          yield* Effect.sync(() => {
                            selected = parent
                            queued = !idle && options?.assignment !== false
                            data.select(parent, options?.assignment !== false)
                          })
                          if (idle && options?.assignment !== false)
                            yield* queue.workerPromptSet(sessionID, parent.id).pipe(Effect.orDie)
                        }),
                      ),
                      Effect.asVoid,
                    )
            : undefined,
          options?.onAdmitted,
        ),
        onInterrupt,
      )
    })

    const admit = Effect.fn("SessionRunState.admit")(function* <E>(
      sessionID: SessionID,
      prepare: (active?: SessionV1.User["model"], executionID?: string) => Effect.Effect<SessionV1.User | undefined, E>,
      options?: { executionID?: string; assignment?: boolean },
    ) {
      const data = yield* InstanceState.get(state)
      const current = yield* runner(sessionID)
      return yield* current.admit((active) =>
        options?.executionID && (!active || data.executions.get(sessionID)?.id !== options.executionID)
          ? Effect.die(new Error("Worker execution changed before admission"))
          : activeModel(sessionID, active).pipe(
              Effect.flatMap((model) => prepare(model, data.execution(sessionID).id)),
              Effect.tap((parent) =>
                parent
                  ? Effect.sync(() => {
                       data.select(parent, options?.assignment !== false)
                       const execution = data.executions.get(sessionID)
                       if (options?.assignment !== false && execution) execution.activeID ??= parent.id
                    })
                  : Effect.void,
              ),
            ),
      )
    })

    const withdraw: Interface["withdraw"] = Effect.fn("SessionRunState.withdraw")(
      function* (sessionID, messageID, mutation) {
        const data = yield* InstanceState.get(state)
        const current = yield* runner(sessionID)
        yield* current.admit(() =>
          mutation.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                const admitted = data.selections.get(sessionID)
                if (admitted)
                  data.selections.set(
                    sessionID,
                    admitted.filter((parent) => parent.id !== messageID),
                  )
              }),
            ),
          ),
        )
      },
    )

    const observe = Effect.fn("SessionRunState.observe")(function* (
      sessionID: SessionID,
      parent: SessionV1.User,
      visible: ReadonlySet<string>,
    ) {
      const data = yield* InstanceState.get(state)
      const current = yield* runner(sessionID)
      const saved = yield* queue.workerControl(sessionID).pipe(Effect.orDie)
      yield* current.admit(() =>
        Effect.sync(() => {
          const execution = data.execution(sessionID)
          execution.activeID ??= saved.promptID ?? parent.id
          const admitted = data.selections.get(sessionID) ?? []
          // Keep the observed parent as fallback for admissions made after this snapshot.
          const seen = admitted.findLastIndex((item) => visible.has(item.id))
          data.selections.set(sessionID, [parent, ...admitted.slice(seen + 1)])
        }),
      )
    })

    const beginExecution = Effect.fn("SessionRunState.beginExecution")(function* (
      sessionID: SessionID,
      parentID: MessageID,
    ) {
      const data = yield* InstanceState.get(state)
      const current = yield* runner(sessionID)
      yield* current.admit(() =>
        Effect.gen(function* () {
          yield* Effect.sync(() => {
            const execution = data.freshExecution(sessionID)
            execution.activeID = parentID
          })
          yield* queue.workerPromptSet(sessionID, parentID).pipe(Effect.orDie)
        }),
      )
    })

    const startShell = Effect.fn("SessionRunState.startShell")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
      ready?: Latch.Latch,
    ) {
      return yield* onCancellation((yield* runner(sessionID)).startShell(work, ready), onInterrupt).pipe(
        Effect.catchTag("RunnerBusy", () => Effect.fail(busyError(sessionID))),
      )
    })

    const startIfIdle = Effect.fn("SessionRunState.startIfIdle")(function* (
      sessionID: SessionID,
      _onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts, never, Scope.Scope>,
      prepare: Effect.Effect<boolean, never, Scope.Scope>,
      explicit?: boolean,
    ) {
      const data = yield* InstanceState.get(state)
      const current = yield* runner(sessionID)
      return yield* current.startIfIdle(
        Effect.gen(function* () {
          if (!data.executions.has(sessionID)) {
            const saved = yield* queue.workerControl(sessionID).pipe(Effect.orDie)
            const execution = data.freshExecution(sessionID)
            execution.activeID = saved.promptID ?? undefined
          }
          data.execution(sessionID)
          return yield* work
        }),
        prepare,
        explicit,
      )
    })

    return Service.of({
      admit,
      withdraw,
      observe,
      beginExecution,
      assertNotBusy,
      workerActive,
      workerPromptID,
      workerExecution,
      workerShell,
      reconcileWorkerSteers,
      cancel,
      ensureRunning,
      enqueue,
      startShell,
      startIfIdle,
    })
  }),
)

const cancelBackgroundJobs = Effect.fn("SessionRunState.cancelBackgroundJobs")(function* (
  background: BackgroundJob.Interface,
  sessionID: SessionID,
) {
  const jobs = yield* background.list()
  const pending = new Set<string>([sessionID])
  const cancelled = new Set<string>()
  const matches = (job: BackgroundJob.Info) => {
    if (job.status !== "running") return false
    if (cancelled.has(job.id)) return false
    if (pending.has(job.id)) return true
    if (typeof job.metadata?.sessionId === "string" && pending.has(job.metadata.sessionId)) return true
    return typeof job.metadata?.parentSessionId === "string" && pending.has(job.metadata.parentSessionId)
  }
  let batch = jobs.filter(matches)
  while (batch.length > 0) {
    yield* Effect.forEach(
      batch,
      (job) =>
        background.cancel(job.id).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              cancelled.add(job.id)
              pending.add(job.id)
              if (typeof job.metadata?.sessionId === "string") pending.add(job.metadata.sessionId)
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    )
    batch = jobs.filter(matches)
  }
})

function busyError(sessionID: SessionID) {
  return new Session.BusyError({ sessionID })
}

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [BackgroundJob.node, Session.node, SessionQueue.node, SessionStatus.node],
})

export * as SessionRunState from "./run-state"
