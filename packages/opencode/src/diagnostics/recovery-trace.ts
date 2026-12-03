import { Cause, Clock, Context, Deferred, Effect, Exit, Scope } from "effect"
import { Logging } from "@opencode-ai/core/observability/logging"

type Fields = {
  sessionID?: string
  parentSessionID?: string
  previousFence?: number
  claimedFence?: number
  recoveryAttempt?: number
  preparationAttempt?: number
}
type Details = {
  kind?: "preparation" | "dependency" | "permit" | "scheduled"
  waiter?: string
  childIDs?: readonly string[]
  childCount?: number
  reason?: string
  retryAt?: number
}
type Start = { clock: Clock.Clock; nanos: bigint; phaseStartTime: number }
type Frame = Start & {
  name: string
  path: string
  depth: number
  details: Details
  shared?: Shared
  warnings: number
  lastWarning: number
}
type Shared = { id: number; frames: Set<Frame>; followers: number }
type Track = Start & {
  fields: Fields
  identity: { lineage: string; instance: string }
  id: number
  frames: Set<Frame>
  stage?: Frame
  lastCompletedPhase?: string
  close: () => void
  watch: (frame: Frame) => void
  closed: boolean
}
type Binding = { track?: Track; shared?: Shared; parent?: Frame }

const Current = Context.Reference<Binding | undefined>("@opencode/RecoveryTrace", { defaultValue: () => undefined })
const limit = 256
const thresholds = [30_000, 120_000, 600_000]
let sharedID = 0

function begin(clock: Clock.Clock): Start {
  return { clock, nanos: clock.currentTimeNanosUnsafe(), phaseStartTime: clock.currentTimeMillisUnsafe() }
}

function elapsed(start: Start) {
  return Math.max(0, Number((start.clock.currentTimeNanosUnsafe() - start.nanos) / 1_000_000n))
}

function deepest(frames?: Set<Frame>) {
  let latest: Frame | undefined
  for (const frame of frames ?? []) if (!latest || frame.depth >= latest.depth) latest = frame
  return latest
}

function context(track: Track) {
  return {
    ...track.identity,
    ...track.fields,
    traceID: track.id,
    totalPreparationElapsedMs: elapsed(track),
    lastCompletedPhase: track.lastCompletedPhase,
  }
}

function location(frame: Frame) {
  const linked = frame.shared && deepest(frame.shared.frames)
  return {
    phase: linked ? `${frame.path} / ${linked.path}` : frame.path,
    phaseStartTime: (linked ?? frame).phaseStartTime,
    elapsedMs: elapsed(linked ?? frame),
    ...(linked ? { waiterElapsedMs: elapsed(frame) } : {}),
    ...frame.details,
    bootstrapID: frame.shared?.id,
  }
}

function breadcrumb(binding: Binding, frame: Frame, outcome: string) {
  const fields =
    binding.track && !binding.track.closed
      ? context(binding.track)
      : binding.shared?.followers
        ? { bootstrapID: binding.shared.id }
        : undefined
  if (!fields) return Effect.void
  const log = Effect.logInfo("startup recovery trace", { ...location(frame), ...fields, outcome })
  return outcome === "entered" ? log.pipe(Logging.writeThrough) : log
}

function outcome(exit: Exit.Exit<unknown, unknown>) {
  return Exit.isSuccess(exit) ? "completed" : Cause.hasInterrupts(exit.cause) ? "interrupted" : "failed"
}

function frame(clock: Clock.Clock, name: string, parent: Frame | undefined, details: Details): Frame {
  return {
    ...begin(clock),
    name,
    path: parent ? `${parent.path} / ${name}` : name,
    depth: parent ? parent.depth + 1 : 0,
    details: { kind: "preparation", ...details, childIDs: details.childIDs?.slice(0, 8) },
    warnings: 0,
    lastWarning: 0,
  }
}

function span(name: string, details: Details, shared?: Shared) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Current, (binding) => {
      if (!binding || binding.track?.closed || (shared && !binding.track)) return effect
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const clock = yield* Clock.Clock
          const currentStage = binding.track?.stage
          const parent =
            currentStage && currentStage.depth > (binding.parent?.depth ?? -1) ? currentStage : binding.parent
          const active = frame(clock, name, parent, details)
          active.shared = shared
          const frames = binding.track?.frames ?? binding.shared?.frames
          if (shared) shared.followers++
          frames?.add(active)
          binding.track?.watch(active)
          return yield* restore(
            breadcrumb(binding, active, "entered").pipe(
              Effect.andThen(effect),
              Effect.provideService(Current, { ...binding, parent: active }),
            ),
          ).pipe(
            Effect.onExit((exit) => {
              frames?.delete(active)
              if (shared) shared.followers--
              const log = breadcrumb(binding, active, outcome(exit))
              if (binding.track && Exit.isSuccess(exit)) binding.track.lastCompletedPhase = active.name
              return log
            }),
          )
        }),
      )
    })
}

export const phase = (name: string, details: Details = {}) => span(name, details)

// For a sequence of stages in one generator; nested phase() calls still have their own exits.
export const stage = (name: string, details: Details = {}) =>
  Effect.gen(function* () {
    const binding = yield* Current
    const track = binding?.track
    if (!track || track.closed) return
    if (track.stage) {
      yield* breadcrumb(binding, track.stage, "completed")
      track.frames.delete(track.stage)
      track.lastCompletedPhase = track.stage.name
    }
    const active = frame(yield* Clock.Clock, name, binding.parent, details)
    track.stage = active
    track.frames.add(active)
    track.watch(active)
    yield* breadcrumb(binding, active, "entered")
  })

export const update = (fields: Fields) =>
  Effect.map(Current, (binding) => {
    if (binding?.track && !binding.track.closed) Object.assign(binding.track.fields, fields)
  })

export const event = (name: string, fields: Record<string, string | number | boolean | undefined> = {}) =>
  Effect.flatMap(Current, (binding) =>
    binding?.track && !binding.track.closed
      ? Effect.logInfo("startup recovery trace", { ...context(binding.track), ...fields, event: name })
      : Effect.void,
  )

export const settled = (result: string) =>
  Effect.uninterruptible(
    Effect.gen(function* () {
      const binding = yield* Current
      const track = binding?.track
      if (!track || track.closed) return
      if (track.stage) yield* breadcrumb(binding, track.stage, "completed")
      track.close()
      yield* Effect.logInfo("startup recovery trace", { ...context(track), outcome: result })
    }),
  )

// A deferred runner may start the work from another caller's fiber.
export const bind = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Current, (binding) => effect.pipe(Effect.provideService(Current, binding)))

export function shared() {
  const operation: Shared = { id: ++sharedID, frames: new Set(), followers: 0 }
  return {
    run: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(Current, { shared: operation })),
    wait: (mode: "cold" | "initializing" | "cached") =>
      span(`instance.load.${mode}`, { waiter: "instance-bootstrap" }, operation),
  }
}

export function make(identity: Track["identity"], scope: Scope.Scope) {
  const tracked = new Set<Track>()
  let nextID = 0
  let monitor = false
  let wake = Deferred.makeUnsafe<void>()
  const closing = () => scope.state._tag === "Closed"
  const clear = () => {
    for (const active of tracked) active.close()
  }

  const recent = (sessionID?: string) => {
    if (closing()) return
    let result: Track | undefined
    for (const track of tracked)
      if (track.fields.sessionID === sessionID && (!result || track.id > result.id)) result = track
    return result
  }

  const tick = Effect.gen(function* () {
    if (closing()) return clear()
    let remaining = 16
    // At most 16 warnings per tick. Other due entries retain their deadline.
    for (const track of tracked) {
      const active = deepest(track.frames)
      if (!active) continue
      const waiting = elapsed(active)
      const threshold = thresholds[active.warnings] ?? active.lastWarning + 1_800_000
      if (waiting < threshold) continue
      active.warnings++
      active.lastWarning = waiting
      const fields = { ...context(track), ...location(active), outcome: "waiting", watchdogElapsedMs: waiting }
      if (active.details.kind === "preparation") yield* Effect.logWarning("startup recovery trace", fields)
      else yield* Effect.logInfo("startup recovery trace", fields)
      if (--remaining === 0) break
    }
  })

  const loop = Effect.whileLoop({
    while: () => !closing(),
    body: () => (tracked.size ? Effect.sleep("5 seconds").pipe(Effect.andThen(tick)) : Deferred.await(wake)),
    step: () => {},
  })

  return {
    snapshot: (sessionID?: string) => {
      const current = recent(sessionID)
      const active = deepest(current?.frames)
      return active ? location(active) : undefined
    },
    eventFor: (sessionID: string, name: string, fields: Record<string, boolean | string | number> = {}) =>
      Effect.suspend(() => {
        const track = recent(sessionID)
        return track ? event(name, fields).pipe(Effect.provideService(Current, { track })) : Effect.void
      }),
    cancelled: (sessionID: string, fence: number) =>
      Effect.forEach(
        tracked,
        (track) =>
          track.fields.sessionID === sessionID && (track.fields.claimedFence ?? track.fields.previousFence) === fence
            ? settled("cancelled").pipe(Effect.provideService(Current, { track }))
            : Effect.void,
        { discard: true },
      ),
    track: <A, E, R>(fields: Fields, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const clock = yield* Clock.Clock
          const track: Track = {
            ...begin(clock),
            identity,
            fields: { ...fields },
            id: ++nextID,
            frames: new Set(),
            closed: false,
            close: () => {
              track.closed = true
              tracked.delete(track)
              track.frames.clear()
              if (tracked.size === 0 && Deferred.isDoneUnsafe(wake)) wake = Deferred.makeUnsafe()
            },
            watch: (active) => {
              if (closing() || track.closed || tracked.has(track)) return
              if (tracked.size >= limit) {
                if (active.details.kind !== "preparation") return
                for (const prior of tracked) {
                  if (deepest(prior.frames)?.details.kind === "preparation") continue
                  tracked.delete(prior)
                  break
                }
                if (tracked.size >= limit) return
              }
              tracked.add(track)
              Deferred.doneUnsafe(wake, Effect.void)
            },
          }
          if (!monitor) {
            monitor = true
            yield* Scope.addFinalizer(scope, Effect.sync(clear))
            yield* loop.pipe(Effect.interruptible, Effect.forkIn(scope))
          }
          return yield* restore(
            effect.pipe(
              phase(
                fields.sessionID ? "candidate-scheduled" : "startup-initialization",
                fields.sessionID ? { kind: "scheduled" } : {},
              ),
              Effect.provideService(Current, { track }),
            ),
          ).pipe(
            Effect.onExit((exit) => {
              if (track.closed) return Effect.void
              const binding = { track }
              const log = track.stage ? breadcrumb(binding, track.stage, outcome(exit)) : Effect.void
              track.close()
              return log
            }),
          )
        }),
      ),
  }
}

export * as RecoveryTrace from "./recovery-trace"
