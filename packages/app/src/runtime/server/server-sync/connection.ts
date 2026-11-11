import { createEffect, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import type { ServerConnectionStatus } from "../client"
import { transitionConnectionSync, type ConnectionSyncEvent, type ConnectionSyncState } from "./machine"

export function createConnectionSync(input: {
  status: Accessor<ServerConnectionStatus>
  invalidate: () => void
  connected: (info: { restart: boolean }) => void
}) {
  const [connection, setConnection] = createSignal<ConnectionSyncState>({ type: "idle" })

  function dispatch(event: ConnectionSyncEvent) {
    const result = transitionConnectionSync(untrack(connection), event)
    setConnection(result.state)
    result.effects.forEach((effect) => {
      if (effect.type === "invalidate") return input.invalidate()
      input.connected({ restart: effect.restart })
    })
  }

  createEffect(() => {
    const status = input.status()
    untrack(() => dispatch({ type: "status.changed", status }))
  })
  onCleanup(() => dispatch({ type: "disposed" }))

  function handleEvent(event: { type: string }) {
    if (event.type !== "server.connected") return
    dispatch({ type: "handshake.received" })
  }

  return { handleEvent, live: () => connection().type === "live" }
}
