import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client"
import { createClientConnection, createPersistentPtyClient } from "@opencode/client/solid"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { createEffect, onCleanup, untrack } from "solid-js"
import { createSimpleContext } from "./helper"
import { createMediaCache } from "../util/media"
import { useLog } from "./log"
import { createQueueAPI } from "../queue/api"
import { createQueueController } from "../queue/controller"

type ManagedService = {
  reconnect: (signal: AbortSignal) => Promise<{ api: OpenCodeClient; url?: string; headers?: Record<string, string> }>
  restart: () => Promise<void>
}

type ClientEventMap = { [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }

export const {
  use: useClient,
  provider: ClientProvider,
  context: ClientContext,
} = createSimpleContext({
  name: "Client",
  init: (props: {
    api: OpenCodeClient
    url?: string
    headers?: Record<string, string>
    service?: ManagedService
    reconnectDelay?: number
  }) => {
    const log = useLog({ component: "client" })
    const service = props.service
    const events = createGlobalEmitter<ClientEventMap>()
    let api = props.api
    let url = props.url
    let headers = props.headers
    let persistentPty = url ? createPersistentPtyClient(api, { url }) : undefined
    const media = createMediaCache(() => api)
    const queue = createQueueController(createQueueAPI(() => api))

    const connection = createClientConnection(api, {
      reconnectDelay: props.reconnectDelay,
      reconnect: service
        ? async (signal) => {
            const next = await service.reconnect(signal)
            const changed = next.url !== undefined && next.url !== url
            api = next.api
            if (next.url) url = next.url
            headers = next.headers
            if (url) persistentPty = createPersistentPtyClient(api, { url })
            if (changed) queue.reset()
            return api
          }
        : undefined,
      onEvent(event) {
        if (event.type === "session.queue.changed") queue.changed(event.data.sessionID, event.data.revision)
        events.emit(event.type, event)
      },
      log,
    })

    onCleanup(() => {
      queue.dispose()
      events.clear()
    })
    createEffect(() => {
      connection.status()
      connection.attempt()
      untrack(() => queue.reconnect())
    })

    return {
      get api() {
        return api
      },
      get url() {
        return url
      },
      get headers() {
        return headers
      },
      get persistentPty() {
        if (!persistentPty) throw new Error("Persistent terminal server endpoint is unavailable")
        return persistentPty
      },
      event: {
        on: events.on,
        listen: events.listen,
      },
      connection,
      media,
      queue,
      restart: service?.restart,
    }
  },
})
