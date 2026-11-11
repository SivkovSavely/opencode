export type RecoveryState =
  | { type: "idle" }
  | { type: "scheduled" }
  | { type: "running" }
  | { type: "disposed" }

type RecoveryEvent = { type: "schedule" } | { type: "start" } | { type: "settled" } | { type: "dispose" }

export function transitionRecovery(state: RecoveryState, event: RecoveryEvent): RecoveryState {
  if (event.type === "dispose") return { type: "disposed" }

  if (event.type === "schedule" && state.type === "idle") return { type: "scheduled" }

  if (event.type === "start" && state.type === "scheduled") return { type: "running" }

  if (event.type === "settled" && state.type === "running") return { type: "idle" }

  return state
}
