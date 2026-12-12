export const interval = 2000

export type Visibility = "visible" | "hidden" | "frozen"

type Clock = { wall: number; time: number }

export type Pulse = { visibility: Visibility; dropped: number; metrics?: Metrics }

export type Metrics = { deltas: number; statuses: number; delay: number; cost: number }

export type Sample = Pulse & {
  run: number
  at: number
  kind: "start" | "summary" | "lifecycle" | "gap" | "recovery" | "suspension"
  duration?: number
}

type State = Clock & { visibility: Visibility; since: number; status: "tracking" | "suspected" }

export function monitor(clock: Clock, visibility: Visibility): State {
  return { ...clock, visibility, since: clock.time, status: "tracking" }
}

export function transition(state: ReturnType<typeof monitor>, clock: Clock, pulse?: Visibility) {
  const elapsed = Math.max(clock.wall - state.wall, clock.time - state.time)
  const duration = Math.round(clock.time - state.since)
  const next = monitor(clock, pulse ?? state.visibility)

  if (elapsed >= 15_000) return { state: next, kind: "suspension", duration: Math.round(elapsed) } as const

  if (pulse) {
    if (state.status === "suspected") return { state: next, kind: "recovery", duration } as const

    if (pulse !== state.visibility) return { state: next, kind: "lifecycle" } as const

    return { state: next }
  }

  next.since = state.since
  next.status = state.status

  if (state.status === "tracking" && state.visibility === "visible" && clock.time - state.since >= 15_000) {
    next.status = "suspected"

    return { state: next, kind: "gap", duration } as const
  }

  return { state: next }
}
