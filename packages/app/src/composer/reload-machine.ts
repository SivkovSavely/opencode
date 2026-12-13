export type ConfigReloadState =
  | { readonly status: "idle"; readonly issued: number }
  | { readonly status: "reloading" | "refreshing" | "stale"; readonly attempt: number }
  | { readonly status: "disposed" }

export type ConfigReloadEvent =
  | { readonly type: "reload.requested" }
  | { readonly type: "reload.succeeded"; readonly attempt: number }
  | { readonly type: "reload.failed" | "refresh.failed" | "refresh.succeeded" | "refresh.retry"; readonly attempt: number }
  | { readonly type: "disposed" }

export type ConfigReloadEffect =
  | { readonly type: "reload.run"; readonly attempt: number }
  | { readonly type: "toast.pending.show" }
  | { readonly type: "toast.pending.dismiss" }
  | { readonly type: "toast.succeeded" }
  | { readonly type: "toast.failed" }
  | { readonly type: "refresh.run" | "toast.stale"; readonly attempt: number }

export type ConfigReloadTransition = {
  readonly state: ConfigReloadState
  readonly effects: readonly ConfigReloadEffect[]
}

export function createConfigReloadState(): ConfigReloadState {
  return { status: "idle", issued: 0 }
}

export function transitionConfigReload(state: ConfigReloadState, event: ConfigReloadEvent): ConfigReloadTransition {
  const unchanged = { state, effects: [] }

  if (state.status === "disposed") return unchanged

  if (event.type === "disposed") return { state: { status: "disposed" }, effects: [{ type: "toast.pending.dismiss" }] }

  if (event.type === "reload.requested" || event.type === "refresh.retry") {
    if (state.status !== "idle" && state.status !== "stale") return unchanged
    const retry = event.type === "refresh.retry"

    if (retry && (state.status !== "stale" || event.attempt !== state.attempt)) return unchanged
    const attempt = (state.status === "idle" ? state.issued : state.attempt) + 1

    return {
      state: { status: retry ? "refreshing" : "reloading", attempt },
      effects: [{ type: "toast.pending.show" }, { type: retry ? "refresh.run" : "reload.run", attempt }],
    }
  }

  if (state.status === "idle" || state.attempt !== event.attempt) return unchanged
  const attempt = state.attempt

  if (event.type === "reload.succeeded" && state.status === "reloading")
    return { state: { status: "refreshing", attempt }, effects: [{ type: "refresh.run", attempt }] }

  if (event.type === "refresh.failed" && state.status === "refreshing")
    return {
      state: { status: "stale", attempt },
      effects: [{ type: "toast.pending.dismiss" }, { type: "toast.stale", attempt }],
    }
  const success = event.type === "refresh.succeeded" && state.status === "refreshing"

  if (!success && !(event.type === "reload.failed" && state.status === "reloading")) return unchanged

  return {
    state: { status: "idle", issued: attempt },
    effects: [{ type: "toast.pending.dismiss" }, { type: success ? "toast.succeeded" : "toast.failed" }],
  }
}
