import type { OpenCodeEvent } from "@opencode-ai/client/promise"
import type { Event } from "@opencode-ai/sdk/v2/client"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { makeEventListener } from "@solid-primitives/event-listener"
import { type Accessor, batch, createEffect, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { authTokenFromCredentials, createApiForServer, createSdkForServer, type ServerApi } from "@/utils/server"
import { useLanguage } from "./language"
import { usePlatform } from "./platform"
import { ServerConnection, useServer } from "./server"
import { createRefCountMap } from "@/utils/refcount"
import { useGlobal } from "./global"
import { ServerScope } from "@/utils/server-scope"
import { createServerProtocol, type ServerProtocol } from "@/utils/server-protocol"
import { createCompatibleApi, type CompatibleApi } from "@/utils/server-compat"
import { metrics } from "@/diagnostics/metrics"

const isAbortError = (error: unknown) =>
  error !== null && typeof error === "object" && "name" in error && error.name === "AbortError"

const isStreamClosed = (error: unknown, signal?: AbortSignal) => isAbortError(error) || signal?.aborted === true
export type ServerEvent = Event & { current?: OpenCodeEvent }
type QueuedServerEvent = { directory: string; payload: ServerEvent }
type CurrentDelta = Extract<
  OpenCodeEvent,
  { type: "session.text.delta" | "session.reasoning.delta" | "session.tool.input.delta" | "session.compaction.delta" }
>

export function adaptServerEvent(event: OpenCodeEvent): ServerEvent {
  if (event.type === "permission.v2.asked") {
    return {
      id: event.id,
      type: "permission.asked",
      properties: {
        id: event.data.id,
        sessionID: event.data.sessionID,
        permission: event.data.action,
        patterns: event.data.resources,
        always: event.data.save ?? [],
        metadata: event.data.metadata ?? {},
        tool:
          event.data.source?.type === "tool"
            ? { messageID: event.data.source.messageID, callID: event.data.source.callID }
            : undefined,
      },
      current: event,
    } as ServerEvent
  }
  if (event.type === "permission.v2.replied")
    return { id: event.id, type: "permission.replied", properties: event.data, current: event } as ServerEvent
  if (event.type === "question.v2.asked")
    return { id: event.id, type: "question.asked", properties: event.data, current: event } as ServerEvent
  if (event.type === "question.v2.replied")
    return { id: event.id, type: "question.replied", properties: event.data, current: event } as ServerEvent
  if (event.type === "question.v2.rejected")
    return { id: event.id, type: "question.rejected", properties: event.data, current: event } as ServerEvent
  return { id: event.id, type: event.type, properties: event.data, current: event } as ServerEvent
}

const coalescedKey = (event: QueuedServerEvent) => {
  if (event.payload.type === "lsp.updated") return `lsp.updated:${event.directory}`
  if (event.payload.type === "message.part.updated") {
    const part = event.payload.properties.part
    return `message.part.updated:${event.directory}:${part.messageID}:${part.id}`
  }
  return undefined
}

export function enqueueServerEvent(queue: QueuedServerEvent[], event: QueuedServerEvent) {
  const key = coalescedKey(event)
  const previous = queue[queue.length - 1]
  if (key && previous && coalescedKey(previous) === key) {
    queue[queue.length - 1] = event
    return false
  }
  queue.push(event)
  return true
}

export function coalesceServerEvents(events: QueuedServerEvent[]) {
  const output: QueuedServerEvent[] = []
  events.forEach((event) => {
    const current = currentDelta(event.payload.current)
    if (current) {
      const previous = output[output.length - 1]
      const prior = currentDelta(previous?.payload.current)
      if (
        previous &&
        prior &&
        previous.directory === event.directory &&
        currentDeltaKey(prior) === currentDeltaKey(current)
      ) {
        const fragment = currentDeltaFragment(prior) + currentDeltaFragment(current)
        const data =
          current.type === "session.compaction.delta"
            ? { ...current.data, text: fragment }
            : { ...current.data, delta: fragment }
        output[output.length - 1] = {
          directory: event.directory,
          payload: {
            ...event.payload,
            properties: data,
            current: { ...current, data } as CurrentDelta,
          } as ServerEvent,
        }
        return
      }
      output.push(event)
      return
    }
    if (event.payload.type !== "message.part.delta") {
      output.push(event)
      return
    }
    const props = event.payload.properties
    const previous = output[output.length - 1]
    if (
      !previous ||
      previous.payload.type !== "message.part.delta" ||
      previous.directory !== event.directory ||
      previous.payload.properties.messageID !== props.messageID ||
      previous.payload.properties.partID !== props.partID ||
      previous.payload.properties.field !== props.field
    ) {
      output.push({
        directory: event.directory,
        payload: { ...event.payload, properties: { ...props } },
      })
      return
    }
    output[output.length - 1] = {
      directory: event.directory,
      payload: {
        ...event.payload,
        properties: { ...props, delta: previous.payload.properties.delta + props.delta },
      },
    }
  })
  return output
}

function currentDelta(event: OpenCodeEvent | undefined): CurrentDelta | undefined {
  if (
    event?.type === "session.text.delta" ||
    event?.type === "session.reasoning.delta" ||
    event?.type === "session.tool.input.delta" ||
    event?.type === "session.compaction.delta"
  )
    return event
}

function currentDeltaKey(event: CurrentDelta) {
  if (event.type === "session.tool.input.delta")
    return `${event.type}:${event.data.sessionID}:${event.data.assistantMessageID}:${event.data.callID}`
  if (event.type === "session.compaction.delta") return `${event.type}:${event.data.sessionID}`
  return `${event.type}:${event.data.sessionID}:${event.data.assistantMessageID}:${event.data.ordinal}`
}

function currentDeltaFragment(event: CurrentDelta) {
  return event.type === "session.compaction.delta" ? event.data.text : event.data.delta
}

function countReceivedEvent(type: string) {
  metrics.add("events.received")
  if (type === "sync") return metrics.add("events.ignoredSync")
  if (type === "message.part.delta") return metrics.add("events.delta")
  if (type.startsWith("message.")) return metrics.add("events.message")
  if (type === "session.status" || type === "session.idle" || type === "session.error")
    return metrics.add("events.status")
  metrics.add("events.other")
}

export function resumeStreamAfterPageShow(event: PageTransitionEvent, start: () => unknown) {
  if (!event.persisted) return
  start()
}

type ServerEventEmitter = ReturnType<typeof createGlobalEmitter<{ [key: string]: ServerEvent }>>
type ServerSDKBase = {
  server: ServerConnection.Any
  scope: ServerScope
  protocol: Promise<ServerProtocol>
  getProtocol: () => Promise<ServerProtocol>
  protocolKind: Accessor<ServerProtocol | undefined>
  protocolUnavailable: Accessor<boolean>
  retryProtocol: () => Promise<ServerProtocol>
  url: string
  client: ReturnType<typeof createSdkForServer>
  api: CompatibleApi
  apiForDirectory: (directory: string) => CompatibleApi
  currentApi: ServerApi
  event: {
    on: ServerEventEmitter["on"]
    listen: ServerEventEmitter["listen"]
    start: () => Promise<void> | undefined
  }
  createClient: (
    opts: Omit<Parameters<typeof createSdkForServer>[0], "server" | "fetch">,
  ) => ReturnType<typeof createSdkForServer>
}

function createServerSdkContextBase(
  connection: Accessor<ServerConnection.Any>,
  scope: ServerScope,
  platformFetch: typeof globalThis.fetch | undefined,
): ServerSDKBase {
  const abort = new AbortController()
  const server = connection()
  const transport = (fetch: typeof globalThis.fetch) =>
    Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const http = connection().http
        if (http.password)
          request.headers.set(
            "Authorization",
            `Basic ${authTokenFromCredentials({ username: http.username, password: http.password })}`,
          )
        return fetch(request)
      },
      { preconnect: fetch.preconnect },
    )

  const eventFetch = (() => {
    if (!platformFetch || !server) return
    try {
      const url = new URL(server.http.url)
      const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1"
      if (url.protocol === "http:" && !loopback) return platformFetch
    } catch {
      return
    }
  })()

  const apiFetch = transport(platformFetch ?? globalThis.fetch)
  const streamFetch = transport(eventFetch ?? globalThis.fetch)
  const endpoint = { url: server.http.url }
  const eventApi = createApiForServer({ server: endpoint, fetch: streamFetch })
  const eventSdk = createSdkForServer({
    signal: abort.signal,
    fetch: streamFetch,
    server: endpoint,
  })
  const emitter = createGlobalEmitter<{
    [key: string]: ServerEvent
  }>()
  const [protocol, setProtocol] = createStore<{ kind?: ServerProtocol; unavailable: boolean }>({ unavailable: false })

  type Queued = QueuedServerEvent
  const FLUSH_FRAME_MS = 16
  const STREAM_YIELD_MS = 8
  const RECONNECT_DELAY_MS = 250

  let queue: Queued[] = []
  let buffer: Queued[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = 0
  // Use the queued events' protocol for batch metrics, even if detection has since changed.
  let queueHasV2 = false
  let queuedAt: number | undefined
  let stopMetrics: VoidFunction | undefined
  const protocolState = createServerProtocol(() => connection().http, platformFetch ?? globalThis.fetch, {
    onUnavailable: (value) => setProtocol("unavailable", value),
    onChange(protocol, previous) {
      stopMetrics?.()
      stopMetrics =
        protocol === "v1"
          ? metrics.source(() => {
              if (queueHasV2) return {}
              return {
                "events.queueDepth": queue.length,
                "events.queueOldestMs": queuedAt === undefined ? 0 : performance.now() - queuedAt,
              }
            })
          : undefined
      setProtocol("kind", protocol)
      if (previous && previous !== protocol)
        emitter.emit("global", {
          id: "server-protocol-changed",
          type: "server.connected",
          properties: {},
        } as ServerEvent)
    },
  })

  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = undefined

    if (queue.length === 0) return

    const startedAt = !queueHasV2 && metrics.enabled ? performance.now() : undefined
    if (startedAt !== undefined && queuedAt !== undefined) metrics.max("events.queueWaitMaxMs", startedAt - queuedAt)
    queuedAt = undefined
    queueHasV2 = false
    const events = queue
    queue = buffer
    buffer = events
    queue.length = 0

    last = Date.now()
    const output = coalesceServerEvents(events)
    batch(() => {
      output.forEach((event) => emitter.emit(event.directory, event.payload))
    })

    if (startedAt !== undefined) {
      const duration = performance.now() - startedAt
      metrics.add("events.processed", output.length)
      metrics.add("events.coalesced", events.length - output.length)
      metrics.add("events.batches")
      metrics.add("events.batchDurationMs", duration)
      metrics.max("events.batchMaxMs", duration)
      metrics.max("events.batchMaxSize", output.length)
    }
    buffer.length = 0
  }

  const schedule = () => {
    if (timer) return
    const elapsed = Date.now() - last
    timer = setTimeout(flush, Math.max(0, FLUSH_FRAME_MS - elapsed))
  }

  let streamErrorLogged = false
  const wait = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve()
      const done = () => {
        clearTimeout(timeout)
        signal?.removeEventListener("abort", done)
        resolve()
      }
      const timeout = setTimeout(done, ms)
      signal?.addEventListener("abort", done, { once: true })
    })
  let attempt: AbortController | undefined
  let run: Promise<void> | undefined
  let started = false
  let generation = 0

  const start = () => {
    if (started) return run
    started = true
    const active = ++generation
    const previous = run
    const current = (async () => {
      if (previous) await previous
      let v1RetryDelay = 3_000
      // oxlint-disable-next-line no-unmodified-loop-condition -- `started` is set to false by stop() which also aborts; both flags are checked to allow graceful exit
      while (!abort.signal.aborted && started && generation === active) {
        const controller = new AbortController()
        const signal = controller.signal
        attempt = controller
        const onAbort = () => controller.abort()
        abort.signal.addEventListener("abort", onAbort)
        let kind: ServerProtocol | undefined
        let reconnectDelay = RECONNECT_DELAY_MS
        try {
          kind = await protocolState.get()
          if (signal.aborted || generation !== active) return
          const events =
            kind === "v1"
              ? (
                  await eventSdk.global.event({
                    signal,
                    // Revalidate the API between retries rather than letting the SDK retry forever.
                    sseMaxRetryAttempts: 1,
                    onSseError: (error) => {
                      if (isStreamClosed(error, signal)) return
                      metrics.add("events.failures")
                      reconnectDelay = v1RetryDelay
                      v1RetryDelay = Math.min(30_000, v1RetryDelay * 2)
                    },
                  })
                ).stream
              : eventApi.event.subscribe({ signal })
          let yielded = Date.now()
          for await (const event of events) {
            if (signal.aborted || generation !== active) break
            v1RetryDelay = 3_000
            streamErrorLogged = false
            const legacy = "payload" in event
            if (kind === "v1" && legacy && metrics.enabled) countReceivedEvent(event.payload.type)
            if (legacy && event.payload.type === "sync") continue
            const directory = legacy ? (event.directory ?? "global") : (event.location?.directory ?? "global")
            const payload = legacy ? (event.payload as Event) : adaptServerEvent(event)
            const appended = enqueueServerEvent(queue, { directory, payload })
            if (kind === "v2") queueHasV2 = true
            if (!queueHasV2 && metrics.enabled) {
              queuedAt ??= performance.now()
              if (appended) metrics.max("events.queueHighWater", queue.length)
              if (!appended) metrics.add("events.coalesced")
            }
            if (appended) schedule()

            if (Date.now() - yielded < STREAM_YIELD_MS) continue
            yielded = Date.now()
            await wait(0)
          }
        } catch (error) {
          const closed = isStreamClosed(error, signal)
          if (kind === "v1" && !closed) metrics.add("events.failures")
          if (!closed && !streamErrorLogged) {
            streamErrorLogged = true
            console.error("[global-sdk] event stream failed", {
              url: server.http.url,
              fetch: eventFetch ? "platform" : "webview",
              error,
            })
          }
        } finally {
          abort.signal.removeEventListener("abort", onAbort)
        }

        if (signal.aborted || !started || generation !== active) return
        await wait(reconnectDelay, signal)
        if (signal.aborted || !started || generation !== active) return
        if (kind === "v1") metrics.add("events.reconnects")
        await protocolState.refresh().catch((error) => {
          if (!abort.signal.aborted) throw error
        })
      }
    })().finally(() => {
      if (run !== current) return
      run = undefined
      attempt = undefined
      flush()
    })
    run = current
    return run
  }

  const stop = () => {
    started = false
    generation++
    attempt?.abort()
  }

  let credentials = `${server.http.url}\0${server.http.username ?? ""}\0${server.http.password ?? ""}`
  createEffect(() => {
    const http = connection().http
    const next = `${http.url}\0${http.username ?? ""}\0${http.password ?? ""}`
    if (credentials === next) return
    credentials = next
    const restart = started
    if (restart) stop()
    void protocolState.invalidate().catch(() => {})
    if (restart) void start()
  })

  onMount(() => {
    makeEventListener(window, "pagehide", stop)
    makeEventListener(window, "pageshow", (event) => resumeStreamAfterPageShow(event, start))
  })

  onCleanup(() => {
    stop()
    abort.abort()
    protocolState.dispose()
    flush()
    stopMetrics?.()
  })

  const sdk = createSdkForServer({
    server: endpoint,
    fetch: apiFetch,
    throwOnError: true,
  })
  const currentApi: ServerApi = createApiForServer({ server: endpoint, fetch: apiFetch })
  const legacy = (directory?: string) =>
    createSdkForServer({
      server: endpoint,
      fetch: apiFetch,
      throwOnError: true,
      directory,
    })
  const api = createCompatibleApi({ protocol: protocolState.get, current: currentApi, legacy })
  const apiForDirectory = (directory: string) =>
    createCompatibleApi({ protocol: protocolState.get, current: currentApi, legacy, directory })

  return {
    get server() {
      return connection()
    },
    scope,
    get protocol() {
      return protocolState.get()
    },
    getProtocol: protocolState.get,
    protocolKind: () => protocol.kind,
    protocolUnavailable: () => protocol.unavailable,
    retryProtocol: protocolState.retry,
    url: server.http.url,
    client: sdk,
    api,
    apiForDirectory,
    currentApi,
    event: {
      on: emitter.on.bind(emitter),
      listen: emitter.listen.bind(emitter),
      start,
    },
    createClient(opts: Omit<Parameters<typeof createSdkForServer>[0], "server" | "fetch">) {
      return createSdkForServer({
        server: endpoint,
        fetch: apiFetch,
        ...opts,
      })
    },
  }
}

export type ServerSDK = ServerSDKBase & {
  ensureDirSdkContext: (directory: string) => ReturnType<typeof createDirSdkContext>
}

export function createServerSdkContext(
  server: ServerConnection.Any | Accessor<ServerConnection.Any>,
  scope: ServerScope,
  platformFetch = usePlatform().fetch,
): ServerSDK {
  const sdk = createServerSdkContextBase(typeof server === "function" ? server : () => server, scope, platformFetch)
  return Object.assign(sdk, {
    ensureDirSdkContext: createRefCountMap((dir) => createDirSdkContext(dir, sdk)),
  })
}

export const { use: useServerSDK, provider: ServerSDKProvider } = createSimpleContext({
  name: "ServerSDK",
  // Returns an accessor so the resolved server can change reactively (e.g. a
  // /new-session draft retargeting its server) without re-instantiating the subtree.
  init: (props: { server?: Accessor<ServerConnection.Any | undefined> }) => {
    const global = useGlobal()
    const language = useLanguage()
    const server = useServer()

    return createMemo<ServerSDK>(() => {
      const conn = props.server?.() ?? server.current
      if (!conn) throw new Error(language.t("error.serverSDK.noServerAvailable"))
      return global.ensureServerCtx(conn).sdk
    })
  },
})

export function useServerProtocol() {
  const serverSDK = useServerSDK()
  return createMemo(() => serverSDK().protocolKind())
}

type SDKEventMap = {
  [key in Event["type"]]: Extract<ServerEvent, { type: key }>
}

function createDirSdkContext(directory: string, serverSDK: ServerSDKBase) {
  const client = serverSDK.createClient({
    directory,
    throwOnError: true,
  })

  const emitter = createGlobalEmitter<SDKEventMap>()

  const unsub = serverSDK.event.on(directory, (event) => {
    emitter.emit(event.type, event)
  })
  onCleanup(unsub)

  return {
    scope: serverSDK.scope,
    get protocol() {
      return serverSDK.protocol
    },
    directory,
    client,
    api: serverSDK.apiForDirectory(directory),
    apiForDirectory: serverSDK.apiForDirectory,
    event: emitter,
    get url() {
      return serverSDK.url
    },
    createClient(opts: Parameters<typeof serverSDK.createClient>[0]) {
      return serverSDK.createClient(opts)
    },
  }
}
