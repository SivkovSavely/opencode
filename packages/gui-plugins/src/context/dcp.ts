import type { ExperimentalSessionDcpInput, SessionDcpSnapshot } from "@opencode/client/promise"
import { createSignal } from "solid-js"

type Snapshot = SessionDcpSnapshot

type Scope = ExperimentalSessionDcpInput

type Target = Scope & {
  client: { experimental: { session: { dcp(input: Scope, options: { signal: AbortSignal }): Promise<Snapshot> } } }
}

type State =
  | { status: "idle" | "error"; snapshot?: never }
  | { status: "loading"; snapshot?: Snapshot }
  | { status: "ready"; snapshot: Snapshot }

export function createDcpReader(signal: AbortSignal) {
  const [state, setState] = createSignal<State>({ status: "idle" })
  let current: Target | undefined
  let request: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function select(next?: Target) {
    if (next && signal.aborted) return

    if (
      current &&
      next &&
      current.client === next.client &&
      current.sessionID === next.sessionID &&
      current.directory === next.directory &&
      current.workspaceID === next.workspaceID
    )
      return

    clearTimeout(timer)
    request?.abort()
    request = undefined
    current = next
    setState({ status: "idle" })

    if (next) void refresh()
  }

  async function refresh() {
    if (!current || request || signal.aborted) return

    clearTimeout(timer)
    const { client, ...scope } = current
    const controller = new AbortController()
    request = controller
    setState((previous) => ({ status: "loading", snapshot: previous.snapshot }))

    let snapshot: Snapshot | undefined

    try {
      snapshot = await client.experimental.session.dcp(scope, { signal: controller.signal })
    } catch {
      // Transport failures stay local; never render server error details.
    }

    if (controller.signal.aborted) return

    request = undefined
    timer = setTimeout(refresh, 10_000)
    setState(snapshot?.sessionID === scope.sessionID ? { status: "ready", snapshot } : { status: "error" })
  }

  signal.addEventListener("abort", () => select(undefined), { once: true })

  return { state, select, refresh }
}
