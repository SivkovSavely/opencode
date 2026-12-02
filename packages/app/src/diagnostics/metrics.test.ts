import { afterEach, expect, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import type { Message } from "@opencode-ai/sdk/v2/client"
import { QueryClient } from "@tanstack/solid-query"
import { createRoot } from "solid-js"
import { unwrap } from "solid-js/store"
import {
  getFileContentEntryCount,
  evictContentLru,
  resetFileContentLru,
  setFileContentBytes,
} from "../context/file/content-cache"
import { createRefreshQueue } from "../context/global-sync/queue"
import { createServerSession } from "../context/server-session"
import { metricDefinitions, metrics } from "./metrics"

afterEach(() => metrics.setEnabled(false))

test("starts off and does not read live gauges or count disabled work", () => {
  let reads = 0
  const dispose = metrics.source(() => ({ "tabs.open": ++reads }))
  try {
    metrics.add("events.received")
    expect(metrics.take()).toEqual({})
    expect(reads).toBe(0)
    metrics.setEnabled(true)
    const snapshot = metrics.take()
    expect(snapshot["events.received"]).toBeUndefined()
    expect(snapshot["tabs.open"]).toBe(1)
  } finally {
    dispose()
  }
})

test("drains counters and maxima without resetting live gauges", () => {
  metrics.setEnabled(true)
  const dispose = metrics.source(() => ({ "events.queueDepth": 3 }))
  try {
    metrics.add("events.received", 2)
    metrics.add("events.received")
    metrics.max("events.queueHighWater", 5)
    metrics.max("events.queueHighWater", 4)
    metrics.setEnabled(true)
    const snapshot = metrics.take()
    expect(snapshot).toMatchObject({ "events.received": 3, "events.queueHighWater": 5, "events.queueDepth": 3 })
    const next = metrics.take()
    expect(next["events.received"]).toBeUndefined()
    expect(next["events.queueHighWater"]).toBeUndefined()
    expect(next["events.queueDepth"]).toBe(3)
  } finally {
    dispose()
  }
})

test("sums live gauges, takes the oldest queue age and removes disposed sources", () => {
  metrics.setEnabled(true)
  const first = metrics.source(() => ({ "events.queueDepth": 2, "events.queueOldestMs": 5 }))
  const second = metrics.source(() => ({ "events.queueDepth": 1, "events.queueOldestMs": 9 }))
  try {
    expect(metrics.take()).toMatchObject({ "events.queueDepth": 3, "events.queueOldestMs": 9 })
    second()
    expect(metrics.take()).toMatchObject({ "events.queueDepth": 2, "events.queueOldestMs": 5 })
  } finally {
    first()
    second()
  }
})

test("drops invalid readings and starts a fresh interval after toggling off", () => {
  metrics.setEnabled(true)
  const dispose = metrics.source(() => ({ "tabs.open": -2, "directory.private/path": 3 }))
  try {
    metrics.add("events.received", 6)
    metrics.setEnabled(false)
    metrics.setEnabled(true)
    metrics.add("events.received", NaN)
    metrics.add("server.private-url" as "events.received")
    const snapshot = metrics.take()
    expect(snapshot["events.received"]).toBeUndefined()
    expect(snapshot["server.private-url"]).toBeUndefined()
    expect(snapshot["tabs.open"]).toBeUndefined()
    expect(snapshot["directory.private/path"]).toBeUndefined()
  } finally {
    dispose()
  }
})

test("caps live probes and reports omitted sources until disposal", () => {
  const disposers = Array.from({ length: 130 }, () => metrics.source(() => ({ "tabs.open": 1 })))
  try {
    metrics.setEnabled(true)
    expect(metrics.take()).toMatchObject({ "tabs.open": 128, "metrics.sourcesOmitted": 2 })
    disposers.at(-1)!()
    expect(metrics.take()).toMatchObject({ "tabs.open": 128, "metrics.sourcesOmitted": 1 })
  } finally {
    disposers.forEach((dispose) => dispose())
  }
})

test("skips live probes when WeakRef is unavailable without disabling counters", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WeakRef")!
  Object.defineProperty(globalThis, "WeakRef", { ...descriptor, value: undefined })
  try {
    const dispose = metrics.source(() => ({ "tabs.open": 1 }))
    metrics.setEnabled(true)
    metrics.add("events.received")
    expect(metrics.take()).toMatchObject({ "events.received": 1 })
    expect(metrics.take()["tabs.open"]).toBeUndefined()
    dispose()
  } finally {
    Object.defineProperty(globalThis, "WeakRef", descriptor)
  }
})

test("times one reducer call out of 32 independently per fixed category", () => {
  expect(metrics.reducerStart("session")).toBeUndefined()
  metrics.setEnabled(true)
  for (let i = 0; i < 33; i++) metrics.reducerEnd("session", metrics.reducerStart("session"))
  metrics.reducerEnd("directory", metrics.reducerStart("directory"))
  const snapshot = metrics.take()
  expect(snapshot).toMatchObject({ "reducer.sessionSamples": 2, "reducer.directorySamples": 1 })
  expect(snapshot["reducer.sessionMs"]).toBeGreaterThanOrEqual(0)
  expect(snapshot["reducer.directoryMs"]).toBeGreaterThanOrEqual(0)
  expect(snapshot["reducer.globalSamples"]).toBeUndefined()
  expect(metrics.take()["reducer.sessionSamples"]).toBeUndefined()
})

test("query observation is optional and only subscribes and seeds while diagnostics are enabled", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
  const cache = client.getQueryCache()
  const result = Promise.withResolvers<string>()
  metrics.observeQueries(undefined)()
  const dispose = metrics.observeQueries(client)
  const fetch = client.fetchQuery({ queryKey: ["pending"], queryFn: () => result.promise })
  try {
    expect(cache.hasListeners()).toBe(false)
    metrics.setEnabled(true)
    expect(cache.hasListeners()).toBe(true)
    expect(metrics.take()).toMatchObject({ "query.entries": 1, "query.fetching": 1 })
    expect(await client.fetchQuery<string>({ queryKey: ["other"], queryFn: () => "done" })).toBe("done")
    expect(metrics.take()).toMatchObject({ "query.entries": 2, "query.fetching": 1, "query.fetches": 1 })
    metrics.setEnabled(false)
    expect(cache.hasListeners()).toBe(false)
    result.resolve("done")
    await fetch
    client.removeQueries({ queryKey: ["other"] })
    metrics.setEnabled(true)
    expect(metrics.take()).toMatchObject({ "query.entries": 1, "query.fetching": 0 })
  } finally {
    result.resolve("done")
    await fetch
    dispose()
    client.clear()
  }
  expect(cache.hasListeners()).toBe(false)
  expect(metrics.take()["query.entries"]).toBeUndefined()
})

test("samples queued refresh work and counts repeated requests without running them while paused", () => {
  const queue = createRefreshQueue({ paused: () => true, bootstrap: async () => {}, bootstrapInstance: () => {} })
  try {
    queue.push("/fixture")
    metrics.setEnabled(true)
    queue.push("/fixture", { priority: true })
    queue.refresh()
    queue.refresh()
    expect(metrics.take()).toMatchObject({ "refresh.queued": 2, "refresh.coalesced": 2 })
    queue.clear("/fixture")
    expect(metrics.take()["refresh.queued"]).toBe(1)
  } finally {
    queue.dispose()
  }
  expect(metrics.take()["refresh.queued"]).toBeUndefined()
})

test("reports existing file LRU counts at enablement and counts only actual evictions", () => {
  resetFileContentLru()
  try {
    for (let i = 0; i < 41; i++) setFileContentBytes(`file-${i}`, 100)
    metrics.setEnabled(true)
    expect(metrics.take()).toMatchObject({ "file.contentEntries": 41, "file.contentBytes": 4100 })
    const evicted: string[] = []
    evictContentLru(new Set(["file-0"]), (key) => evicted.push(key))
    expect(evicted).toEqual(["file-1"])
    expect(getFileContentEntryCount()).toBe(40)
    const snapshot = metrics.take()
    expect(snapshot).toMatchObject({ "file.contentEntries": 40, "file.contentBytes": 4000, "file.contentEvictions": 1 })
    expect(Object.keys(snapshot).every((key) => Object.hasOwn(metricDefinitions, key))).toBe(true)
  } finally {
    resetFileContentLru()
  }
})

const message = (id: string, sessionID: string): Message => ({
  id,
  sessionID,
  role: "user",
  time: { created: 1 },
  agent: "build",
  model: { providerID: "provider", modelID: "model" },
})

test("counts a tracked part list but bounds payload reads without enumerating the part index", () => {
  const { dispose, session } = createRoot((dispose) => ({
    dispose,
    session: createServerSession(createOpencodeClient()),
  }))
  try {
    session.pin("fixture")
    session.set("message", "fixture", [
      ...Array.from({ length: 300 }, (_, i) => message(`older-${i}`, "fixture")),
      message("message", "fixture"),
    ])
    session.set(
      "part",
      "message",
      Array.from({ length: 300 }, (_, i) => ({
        type: "text" as const,
        id: `part-${i}`,
        sessionID: "fixture",
        messageID: "message",
        text: "ab",
      })),
    )
    session.set("part_text_accum_delta", "part-0", "abc")
    const raw = unwrap(session.data)
    let enumerations = 0
    let lookups = 0
    raw.part = new Proxy(raw.part, {
      get(target, key, receiver) {
        lookups++
        return Reflect.get(target, key, receiver)
      },
      ownKeys(target) {
        enumerations++
        return Reflect.ownKeys(target)
      },
    })
    metrics.setEnabled(true)
    expect(metrics.take()).toMatchObject({
      "session.messagesSampled": 301,
      "session.partsSampled": 300,
      "session.textBytesSampled": 1030,
      "session.sampleCapped": 1,
    })
    expect(enumerations).toBe(0)
    expect(lookups).toBeLessThanOrEqual(256)
  } finally {
    dispose()
  }
  expect(metrics.take()["session.partsSampled"]).toBeUndefined()
})

test("reports largest sampled session payload and tool output without summing per-session maxima", () => {
  const { dispose, stores } = createRoot((dispose) => ({
    dispose,
    stores: [createServerSession(createOpencodeClient()), createServerSession(createOpencodeClient())],
  }))
  try {
    for (const [i, store] of stores.entries()) {
      const id = `fixture-${i}`
      store.pin(id)
      store.set("message", id, [message(id, id)])
      store.set("part", id, [
        { type: "text", id: "text", messageID: id, sessionID: id, text: "abc" },
        {
          type: "tool",
          id: "tool",
          messageID: id,
          sessionID: id,
          callID: "call",
          tool: "fixture",
          state: {
            status: "completed",
            input: {},
            output: i ? "output" : "ab",
            title: "fixture",
            metadata: {},
            time: { start: 0, end: 1 },
          },
        },
      ])
    }
    metrics.setEnabled(true)
    expect(metrics.take()).toMatchObject({
      "session.partsSampled": 4,
      "session.textBytesSampled": 12,
      "session.toolOutputBytesSampled": 16,
      "session.largestPayloadBytesSampled": 18,
      "session.largestToolOutputBytesSampled": 12,
    })
  } finally {
    dispose()
  }
})

test("reuses protection counts from touch and times only nonempty content evictions", () => {
  const { dispose, session } = createRoot((dispose) => ({
    dispose,
    session: createServerSession(createOpencodeClient()),
  }))
  try {
    session.set("session_status", "active", { type: "busy" })
    session.set("session_status", "idle", { type: "idle" })
    session.pin("pinned")
    metrics.setEnabled(true)
    expect(metrics.take()).toMatchObject({ "session.protected": 2, "session.active": 1 })
    session.evict("active")
    expect(metrics.take()["session.contentEvictionCalls"]).toBeUndefined()
    session.evict("idle")
    const snapshot = metrics.take()
    expect(snapshot).toMatchObject({ "session.contentEvictions": 1, "session.contentEvictionCalls": 1 })
    expect(snapshot["session.contentEvictionMs"]).toBeGreaterThanOrEqual(0)
    expect(session.data.session_status.idle).toBeUndefined()
  } finally {
    dispose()
  }
})
