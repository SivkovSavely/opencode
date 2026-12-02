import type { QueryClient } from "@tanstack/solid-query"

const counter = (description: string, unit: "count" | "ms" | "bytes" = "count") => ({
  kind: "counter" as const,
  unit,
  description,
})
const gauge = (description: string, unit: "count" | "ms" | "bytes" = "count") => ({
  kind: "gauge" as const,
  unit,
  description,
})
const max = (description: string, unit: "count" | "ms" = "count") => ({ kind: "max" as const, unit, description })
const gaugeMax = (description: string, unit: "count" | "ms" | "bytes" = "count") => ({
  kind: "gaugeMax" as const,
  unit,
  description,
})

export const metricDefinitions = Object.freeze({
  "metrics.sourcesOmitted": gauge("Live gauge sources omitted after the source cap"),
  "events.received": counter("Events yielded to the app by the stream, before filtering or coalescing"),
  "events.ignoredSync": counter("Legacy sync events filtered before enqueue"),
  "events.processed": counter("Coalesced events delivered to the app event bus"),
  "events.coalesced": counter("Events removed by enqueue replacement or batch merging"),
  "events.delta": counter("Received message part and streaming session deltas"),
  "events.message": counter("Received non-delta message and part events"),
  "events.status": counter("Received session status, idle, and error events"),
  "events.other": counter("Received events not in the other categories"),
  "events.queueDepth": gauge("Events waiting to be flushed across streams"),
  "events.queueOldestMs": gaugeMax("Age of the oldest observed waiting batch", "ms"),
  "events.queueHighWater": max("Highest observed depth of an individual stream queue"),
  "events.queueWaitMaxMs": max("Longest observed enqueue-to-flush wait of a batch", "ms"),
  "events.batches": counter("Nonempty event flushes"),
  "events.batchDurationMs": counter("Total time spent coalescing and dispatching batches", "ms"),
  "events.batchMaxMs": max("Longest coalescing and dispatch batch", "ms"),
  "events.batchMaxSize": max("Most events dispatched in an individual coalesced batch"),
  "events.reconnects": counter("App-level reconnect attempts after a stream ends"),
  "events.failures": counter("Non-abort stream failures observed by the app or the V1 SSE SDK"),
  "reducer.sessionSamples": counter("Timed session reducer calls (1 in 32)"),
  "reducer.sessionMs": counter("Total time of sampled session reducer calls", "ms"),
  "reducer.globalSamples": counter("Timed global reducer calls (1 in 32)"),
  "reducer.globalMs": counter("Total time of sampled global reducer calls", "ms"),
  "reducer.directorySamples": counter("Timed directory reducer calls (1 in 32)"),
  "reducer.directoryMs": counter("Total time of sampled directory reducer calls", "ms"),
  "session.infoEntries": gauge("Entries tracked by the session info LRU"),
  "session.contentTracked": gauge("Sessions tracked by the session content LRU"),
  "session.pinned": gauge("Distinct pinned sessions"),
  "session.protected": gauge("Distinct sessions protected at each store's last content eviction check"),
  "session.active": gauge("Non-idle sessions at each store's last content eviction check"),
  "session.messagesSampled": gauge("Messages in up to 256 tracked sessions per store"),
  "session.sourceMessagesSampled": gauge("Source messages in up to 256 tracked sessions per store"),
  "session.partsSampled": gauge("Parts in lists of up to 256 sampled messages per store"),
  "session.textBytesSampled": gauge(
    "Estimated UTF-16 bytes of text/reasoning and their delta buffers in up to 256 sampled parts per store",
    "bytes",
  ),
  "session.toolOutputBytesSampled": gauge("Estimated UTF-16 bytes of completed tool output in sampled parts", "bytes"),
  "session.largestMessagesSampled": gaugeMax("Largest message-list length among sampled sessions"),
  "session.largestPayloadBytesSampled": gaugeMax(
    "Largest per-session subtotal of sampled text, reasoning, delta buffers and completed tool output (UTF-16 estimate)",
    "bytes",
  ),
  "session.largestToolOutputBytesSampled": gaugeMax(
    "Largest individual completed tool output among sampled parts (UTF-16 estimate)",
    "bytes",
  ),
  "session.sampleCapped": gauge("Session stores with at least one truncated content scan"),
  "session.infoEvictions": counter("Session info LRU entries evicted"),
  "session.contentEvictions": counter("Session IDs passed through content eviction, including explicit eviction"),
  "session.contentEvictionCalls": counter("Nonempty session content eviction calls"),
  "session.contentEvictionMs": counter("Total synchronous time spent dropping session content and metadata", "ms"),
  "session.infoPending": gauge("Session info requests tracked as pending"),
  "session.messagesPending": gauge("Session message requests tracked as pending"),
  "session.todosPending": gauge("Session todo requests tracked as pending"),
  "session.optimisticSessions": gauge("Sessions with pending optimistic messages"),
  "session.pendingPartSessions": gauge("Sessions tracked by pending part state"),
  "session.orphanPartSessions": gauge("Sessions tracked by orphan part state"),
  "session.removedMessageSessions": gauge("Sessions tracked by removed message state"),
  "session.deltaBases": gauge("Tracked part delta bases"),
  "file.contentEntries": gauge("Entries in the file content LRU"),
  "file.contentBytes": gauge("Existing file content LRU byte estimate", "bytes"),
  "file.contentEvictions": counter("File content LRU entries evicted"),
  "file.loadsPending": gauge("File content requests tracked as pending"),
  "directory.stores": gauge("Resident directory stores"),
  "directory.active": gauge("Activated directory stores"),
  "directory.pinned": gauge("Distinct pinned directory keys"),
  "directory.pinRefs": gauge("Total directory pin references"),
  "directory.evictions": counter("Directory stores evicted by the capacity or idle policy"),
  "directory.bootPending": gauge("Directory bootstraps tracked as pending"),
  "directory.sessionListsPending": gauge("Directory session list requests tracked as pending"),
  "directory.sdkEntries": gauge("Cached directory SDK clients"),
  "refresh.queued": gauge("Queued root or directory refresh jobs"),
  "refresh.coalesced": counter("Refresh requests merged into an existing queued job"),
  "refresh.rootStarted": counter("Root refresh queue jobs started"),
  "refresh.directoriesStarted": counter("Directory refresh queue jobs started"),
  "refresh.configStarted": counter("Config reload refreshes started"),
  "refresh.configDirectories": counter("Directory stores included in config reload work"),
  "tabs.open": gauge("Open tabs after flattening groups"),
  "tabs.draftsSampled": gauge("Draft tabs among the first 256 open tabs per window"),
  "tabs.sampleCapped": gauge("Tab stores with more than 256 open tabs"),
  "tabs.memoryTabs": gauge("Tab keys with retained in-memory state"),
  "tabs.memoryEntries": gauge("Retained named state roots in tab memory"),
  "timeline.active": gauge("Resident message timeline instances"),
  "timeline.mounts": counter("Message timeline mounts"),
  "timeline.disposals": counter("Message timeline disposals"),
  "timeline.rows": gauge("Projected timeline rows"),
  "timeline.renderedRows": gauge("Virtual rows in the render range, including overscan"),
  "timeline.measurements": gauge("Live virtualizer measured size entries"),
  "timeline.cachedSessions": gauge("Saved timeline measurement snapshots"),
  "timeline.cachedMeasurements": gauge("Measurement entries in saved timeline snapshots"),
  "timeline.cacheEvictions": counter("Saved timeline snapshots evicted by the capacity limit"),
  "timeline.rowMounts": counter("Virtual timeline row mounts"),
  "timeline.rowDisposals": counter("Virtual timeline row disposals"),
  "query.entries": gauge("Entries in observed TanStack query caches"),
  "query.fetching": gauge("Queries in fetching state"),
  "query.fetches": counter("TanStack query fetch starts, excluding internal retries"),
  "query.failures": counter("Failed TanStack query attempts, including retries"),
  "persist.cacheEntries": gauge("Entries in the web persistence string cache"),
  "persist.cacheBytes": gauge("UTF-16 value bytes in the web persistence string cache", "bytes"),
  "persist.cacheEvictions": counter("Web persistence string cache entries evicted by its caps"),
  "persist.reads": counter("Reads requested from web persistence wrappers"),
  "persist.writes": counter("Writes attempted by web persistence wrappers"),
  "persist.writtenBytes": counter("UTF-16 value bytes successfully written to web persistence", "bytes"),
  "persist.writeMs": counter("Total synchronous web persistence write time, including quota recovery", "ms"),
  "persist.quotaFailures": counter("LocalStorage quota errors on initial writes and retries"),
  "persist.storageEvictions": counter("LocalStorage entries removed by quota recovery"),
  "persist.fallbackScopes": gauge("Web persistence scopes disabled after a storage failure"),
})

type Definitions = typeof metricDefinitions
type Names<K extends Definitions[keyof Definitions]["kind"]> = {
  [N in keyof Definitions]: Definitions[N]["kind"] extends K ? N : never
}[keyof Definitions]
type Gauges = Partial<Record<Names<"gauge" | "gaugeMax">, number>>
type Source = { read: () => Gauges; onEnabled?: (enabled: boolean) => void }

const SOURCE_LIMIT = 128
const REDUCER_SAMPLE_EVERY = 32
const sources = new Set<WeakRef<Source>>()
const globals: Gauges = {}
const reducerCalls = { session: 0, global: 0, directory: 0 }
type Reducer = keyof typeof reducerCalls
let omitted = 0
let enabled = false
let interval: Record<string, number> = {}

function valid(value: number) {
  return Number.isFinite(value) && value >= 0
}

export const metrics = {
  get enabled() {
    return enabled
  },
  setEnabled(next: boolean) {
    if (enabled === next) return
    enabled = next
    interval = {}
    reducerCalls.session = reducerCalls.global = reducerCalls.directory = 0
    for (const ref of sources) {
      const source = ref.deref()
      if (!source) sources.delete(ref)
      source?.onEnabled?.(next)
    }
  },
  add(name: Names<"counter">, value = 1) {
    if (
      !enabled ||
      !Object.hasOwn(metricDefinitions, name) ||
      metricDefinitions[name].kind !== "counter" ||
      !valid(value)
    )
      return
    interval[name] = (interval[name] ?? 0) + value
  },
  max(name: Names<"max">, value: number) {
    if (!enabled || !Object.hasOwn(metricDefinitions, name) || metricDefinitions[name].kind !== "max" || !valid(value))
      return
    interval[name] = Math.max(interval[name] ?? 0, value)
  },
  reducerStart(category: Reducer) {
    if (!enabled) return
    const calls = reducerCalls[category]
    reducerCalls[category] = (calls + 1) % REDUCER_SAMPLE_EVERY
    if (calls === 0) return performance.now()
  },
  reducerEnd(category: Reducer, startedAt: number | undefined) {
    if (startedAt === undefined) return
    metrics.add(`reducer.${category}Samples`)
    metrics.add(`reducer.${category}Ms`, performance.now() - startedAt)
  },
  // Module-wide scalar accounting is kept current so gauges work on the first enabled sample.
  gauge(name: Names<"gauge">, value: number) {
    if (!Object.hasOwn(metricDefinitions, name) || metricDefinitions[name].kind !== "gauge" || !valid(value)) return
    globals[name] = value
  },
  // The caller must retain the disposer for the source's lifetime (e.g. via onCleanup).
  source(read: Source["read"], onEnabled?: Source["onEnabled"]): VoidFunction {
    if (typeof WeakRef !== "function") return () => {}
    if (sources.size >= SOURCE_LIMIT) {
      for (const ref of sources) if (!ref.deref()) sources.delete(ref)
    }
    if (sources.size >= SOURCE_LIMIT) {
      omitted++
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        omitted--
      }
    }
    const source = { read, onEnabled }
    const ref = new WeakRef(source)
    sources.add(ref)
    if (enabled) onEnabled?.(true)
    return () => {
      if (ref.deref() === source && sources.delete(ref) && enabled) onEnabled?.(false)
    }
  },
  observeQueries(client: QueryClient | undefined): VoidFunction {
    if (!client) return () => {}
    let entries = 0
    let active = 0
    let unsubscribe: VoidFunction | undefined
    return metrics.source(
      () => ({ "query.entries": entries, "query.fetching": active }),
      (enabled) => {
        if (!enabled) {
          unsubscribe?.()
          unsubscribe = undefined
          return
        }
        const cache = client.getQueryCache()
        // Reseed after the disabled interval without scanning on every snapshot.
        const initial = cache.getAll()
        const pending = initial.filter((query) => query.state.fetchStatus === "fetching")
        const fetching = new WeakSet(pending)
        entries = initial.length
        active = pending.length
        unsubscribe = cache.subscribe((event) => {
          if (event.type === "added") entries++
          if (event.type === "removed") entries--
          if (event.type !== "added" && event.type !== "removed" && event.type !== "updated") return
          if (event.type !== "removed" && event.query.state.fetchStatus === "fetching") {
            if (!fetching.has(event.query)) {
              fetching.add(event.query)
              active++
            }
          } else if (fetching.delete(event.query)) active--
          if (event.type !== "updated") return
          if (event.action.type === "fetch") metrics.add("query.fetches")
          if (
            event.action.type === "failed" ||
            (event.action.type === "error" && event.action.error?.name !== "CancelledError")
          )
            metrics.add("query.failures")
        })
      },
    )
  },
  take(): Record<string, number> {
    if (!enabled) return {}
    const result: Record<string, number> = { ...interval, ...globals }
    interval = {}
    if (omitted) result["metrics.sourcesOmitted"] = omitted
    for (const ref of sources) {
      const source = ref.deref()
      if (!source) {
        sources.delete(ref)
        continue
      }
      for (const [name, value] of Object.entries(source.read())) {
        if (!Object.hasOwn(metricDefinitions, name) || !valid(value)) continue
        const kind = metricDefinitions[name as keyof Definitions].kind
        if (kind === "gauge") result[name] = (result[name] ?? 0) + value
        if (kind === "gaugeMax") result[name] = Math.max(result[name] ?? 0, value)
      }
    }
    return result
  },
}
