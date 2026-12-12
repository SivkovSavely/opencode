export * as RecoveryTrace from "./recovery-trace.js"

import { Global } from "@opencode/util/global"
import { Cause, Clock, Deferred, Effect, Exit, Scope } from "effect"
import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import path from "node:path"

type Phase =
  | "bootstrap"
  | "gates"
  | "sweep"
  | "candidate"
  | "claim"
  | "repair"
  | "dependencies"
  | "runner"
  | "backoff"
  | "permit"
  | "prepare"
type Outcome = "entered" | "waiting" | "completed" | "failed" | "interrupted" | "superseded"
type Frame = {
  traceID: number
  phase: Phase
  start: bigint
  due: number
  previousFence?: number
  fence?: number
  attempt?: number
}

function outcome(exit: Exit.Exit<unknown, unknown>) {
  return Exit.isSuccess(exit) ? "completed" : Cause.hasInterrupts(exit.cause) ? "interrupted" : "failed"
}

export const make = Effect.fnUntraced(function* (directory = Global.Path.log) {
  const clock = yield* Clock.Clock
  const scope: Scope.Scope = yield* Effect.scope
  const bootstrapID = randomUUID()
  const file = path.join(directory, "startup-recovery.jsonl")
  const active = new Map<
    string | symbol,
    Frame & {
      stage: (phase: Phase, fields?: Pick<Frame, "previousFence" | "fence" | "attempt">, result?: Outcome) => void
      end: (result: Outcome) => void
    }
  >()
  let next = 0
  let disabled = false
  let wake = Deferred.makeUnsafe<void>()
  const elapsed = (start: bigint) => Number((clock.currentTimeNanosUnsafe() - start) / 1_000_000n)

  // Entry must be visible even when the next synchronous call blocks the event loop.
  function write(row: object) {
    if (disabled || scope.state._tag === "Closed") return
    try {
      const line = JSON.stringify({ time: clock.currentTimeMillisUnsafe(), bootstrapID, ...row }) + "\n"
      const size = statSync(file, { throwIfNoEntry: false })?.size
      if (size === undefined) mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (size !== undefined && size + line.length > 1024 * 1024) renameSync(file, file + ".1")
      appendFileSync(file, line, { mode: 0o600 })
    } catch {
      disabled = true
      active.clear()
    }
  }

  function emit(frame: Frame, outcome: Outcome) {
    const { traceID, phase, previousFence, fence, attempt } = frame
    write({ traceID, phase, previousFence, fence, attempt, outcome, elapsedMs: elapsed(frame.start) })
  }

  yield* Effect.gen(function* () {
    while (scope.state._tag !== "Closed" && !disabled) {
      if (!active.size) {
        wake = Deferred.makeUnsafe()
        yield* Deferred.await(wake)
      }
      yield* Effect.sleep("5 seconds")
      let remaining = 16
      for (const frame of active.values()) {
        const ms = elapsed(frame.start)
        if (ms < frame.due) continue
        emit(frame, "waiting")
        frame.due = frame.due === 30_000 ? 120_000 : frame.due === 120_000 ? 600_000 : ms + 1_800_000
        if (--remaining === 0) break
      }
    }
  }).pipe(Effect.interruptible, Effect.forkScoped)

  function start(key: string | symbol, phase: Phase) {
    if (disabled || scope.state._tag === "Closed") return
    const prior = active.get(key)
    if (prior) emit(prior, "superseded")
    if (active.size >= 256 && !prior) return
    const frame = {
      traceID: ++next,
      phase,
      start: clock.currentTimeNanosUnsafe(),
      due: 30_000,
      stage(
        phase: Phase,
        fields: Pick<Frame, "previousFence" | "fence" | "attempt"> = {},
        result: Outcome = "completed",
      ) {
        if (active.get(key) !== frame) return
        emit(frame, result)
        Object.assign(frame, fields, { phase, start: clock.currentTimeNanosUnsafe(), due: 30_000 })
        emit(frame, "entered")
      },
      end(result: Outcome) {
        if (active.get(key) !== frame) return
        active.delete(key)
        emit(frame, result)
      },
    }
    active.set(key, frame)
    Deferred.doneUnsafe(wake, Effect.void)
    emit(frame, "entered")
    return frame
  }

  return {
    current: (id: string) => active.get(id),
    track:
      (phase: Phase, id?: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          const frame = start(id ?? Symbol(), phase)
          if (!frame) return effect
          return effect.pipe(Effect.onExit((exit) => Effect.sync(() => frame.end(outcome(exit)))))
        }),
    scan:
      (scan: "jobs" | "roots" | "children") =>
      <A extends readonly unknown[], E, R>(effect: Effect.Effect<A, E, R>) =>
        process.env.OPENCODE_STARTUP_RECOVERY_DIAGNOSTICS !== "1"
          ? effect
          : Effect.suspend(() => {
              const start = clock.currentTimeNanosUnsafe()
              write({ scan, outcome: "entered" })
              return effect.pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    write({
                      scan,
                      outcome: outcome(exit),
                      elapsedMs: elapsed(start),
                      count: Exit.isSuccess(exit) ? exit.value.length : undefined,
                    })
                  }),
                ),
              )
            }),
  }
})
