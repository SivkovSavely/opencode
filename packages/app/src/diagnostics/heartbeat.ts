import { stallMs, type Clock, type DiagnosticRecord, type PageState } from "./schema"

type Observation = Required<Pick<DiagnosticRecord, "gapMs">> & Pick<DiagnosticRecord, "kind" | "reason">

export function heartbeatMonitor(start: Clock, initial: PageState) {
  let state = initial
  let lastCheck = start
  let lastBeat = start.monotonicTime
  let eligibleSince = lastBeat
  let suspected = false

  // Both clocks matter: performance.now() can stop ticking during system sleep.
  function schedulingGap(now: Clock): Observation | undefined {
    const elapsed = Math.max(now.wallTime - lastCheck.wallTime, now.monotonicTime - lastCheck.monotonicTime)
    lastCheck = now
    if (elapsed < stallMs) return
    eligibleSince = now.monotonicTime
    return { kind: "worker-gap", gapMs: elapsed, reason: "unknown-suspension" }
  }

  return {
    check(now: Clock): Observation[] {
      const gap = schedulingGap(now)
      if (gap) return [gap]
      if (state !== "visible" || suspected || now.monotonicTime - eligibleSince < stallMs) return []
      suspected = true
      return [{ kind: "gap", gapMs: now.monotonicTime - lastBeat, reason: "suspected-foreground-stall" }]
    },
    arrive(now: Clock, next: PageState): Observation[] {
      const gap = schedulingGap(now)
      const recovery: Observation | undefined =
        suspected && next !== "ended" ? { kind: "recovery", gapMs: now.monotonicTime - lastBeat } : undefined
      lastBeat = now.monotonicTime
      eligibleSince = lastBeat
      suspected = false
      state = next
      return [gap, recovery].filter((item) => item !== undefined)
    },
  }
}
