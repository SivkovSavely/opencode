import { createStore } from "solid-js/store"
import { Schema } from "effect"
import { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import type { OpenCodeClient } from "../promise/index.js"

/** One captured server/client per confirmation, shared by the Web and full-screen TUI. */
export function createRuntimeLifecycle(
  api: OpenCodeClient["experimental"]["runtime"],
  action: RuntimeLifecycle.Action,
) {
  const [state, setState] = createStore<{
    phase: "loading" | "ready" | "unavailable" | "pending" | "accepted" | "rejected" | "uncertain" | "failed"
    status?: RuntimeLifecycle.Status
  }>({ phase: "loading" })
  const decode = Schema.decodeUnknownSync(RuntimeLifecycle.Status)
  const load = () =>
    api
      .status()
      .then((value) => {
        const status = decode(value)
        setState({
          status,
          phase: status.available && (action !== "restart" || status.restartSupported) ? "ready" : "unavailable",
        })
      })
      .catch(() => setState("phase", "failed"))
  const confirm = async () => {
    if (state.phase !== "ready") return
    setState("phase", "pending")
    await api[action]()
      .then((value) => {
        const status = decode(value)
        if (!status.action || status.phase === "running" || !status.available) {
          setState("phase", "uncertain")
          return
        }
        setState({ phase: "accepted", status })
      })
      .catch((error: unknown) =>
        setState(
          "phase",
          error instanceof Error && (error.name === "InvalidRequestError" || error.name === "UnauthorizedError")
            ? "rejected"
            : "uncertain",
        ),
      )
  }
  return { state, load, confirm }
}
