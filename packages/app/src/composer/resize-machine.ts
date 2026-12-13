export type Category = "draft" | "session"

type Start = { type: "start"; category: Category; pointer: number; y: number; height: number; max: number; limit?: number }

type Event =
  | Start
  | { type: "move" | "release"; pointer: number; y: number }
  | { type: "cancel"; pointer: number }

export const idle = Object.freeze({ type: "idle" })

type State = typeof idle | { type: "drag"; start: Start; height: number }

type Transition = { state: State; commit?: number }

export function clampHeight(height: number, max: number) {
  return Math.max(60, Math.min(Math.round(height), Math.floor(max), 4096))
}

export function transition(state: State, event: Event): Transition {
  if (event.type === "start") return { state: { type: "drag", start: event, height: event.height } }

  if (state.type === "idle" || state.start.pointer !== event.pointer) return { state }

  if (event.type === "cancel") return { state: idle }
  const start = state.start

  const delta = (start.y - event.y) * (start.category === "draft" ? 2 : 1)
  // An upward drag from the local ceiling cannot grow this panel and could shrink larger peers.
  const limit = start.height === start.max ? start.max : (start.limit ?? 4096)
  const height = clampHeight(start.height + delta, limit)

  if (event.type === "release") return height === start.height ? { state: idle } : { state: idle, commit: height }

  return { state: state.height === height ? state : { ...state, height } }
}
