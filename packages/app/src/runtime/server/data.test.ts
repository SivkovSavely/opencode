import { afterEach, expect, setSystemTime, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, type CreateDataInput } from "@opencode/client/solid"
import { OpenCode, type OpenCodeEvent, type SessionInfo, type SessionNotFoundError } from "@opencode/client/promise"
import { Data } from "effect"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { loadHomeBookmarks } from "@/home/sessions/index"
import { mergeRecentSessions } from "@/shell/titlebar/recent-sessions-model"
import {
  createDesktopData,
  createSessionBookmarks,
  createSessionMutations,
  createSessionRecency,
  createSessionRefresh,
} from "./data"
import { mergeRootSessionIndex } from "./session-index"

const session: SessionInfo = {
  id: "ses_test",
  projectID: "project",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
  location: { directory: "/project" },
}

type EventData = {
  [key: string]: string | number | boolean | null | EventData | readonly EventData[]
}

afterEach(() => setSystemTime())

function setupDesktop(fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const handlers = new Map<string, Set<(event: OpenCodeEvent) => void>>()
  let seq = 0

  const setup = createRoot((dispose) => {
    const api = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: Object.assign(fetch, { preconnect: () => {} }),
    })

    const on: CreateDataInput["event"]["on"] = (type, handler) => {
      const set = handlers.get(type) ?? new Set()
      // SAFETY: this test emitter mirrors the SDK event API; handlers are invoked only for their own event type.
      const erased = handler as (event: OpenCodeEvent) => void
      set.add(erased)
      handlers.set(type, set)

      return () => set.delete(erased)
    }

    const events: CreateDataInput["event"] = {
      on,
      listen(handler) {
        listeners.add(handler)

        return () => listeners.delete(handler)
      },
    }

    const data = createDesktopData({
      data: createData({
        api: () => api,
        directory: "/project",
        connection: { status: () => "connected" },
        event: events,
      }),
      remove: async () => {},
      bookmark: {
        update: (sessionID, bookmarked) => api.session.update({ sessionID, experimental: { bookmarked } }),
        get: (sessionID) => api.session.get({ sessionID }),
      },
    })

    return { data, dispose }
  })

  const emit = (type: OpenCodeEvent["type"], created: number, data: EventData = {}) => {
    seq++

    // SAFETY: the envelope matches the event's wire shape; `emit` is only called with the payload for `type`.
    const event = {
      id: `evt_${seq}`,
      type,
      created,
      durable: { aggregateID: session.id, seq, version: 1 },
      data: { sessionID: session.id, ...data },
    } as OpenCodeEvent

    listeners.forEach((listener) => listener({ name: type, details: event }))
    handlers.get(type)?.forEach((handler) => handler(event))
  }

  return {
    ...setup,
    emit,
    seed: (updated: number) => setup.data.session.remember({ ...session, time: { created: 0, updated } }),
  }
}

function desktopData(
  update: () => Promise<void> = async () => {},
  get: () => Promise<SessionInfo> = async () => {
    throw new Error("Unexpected API read")
  },
  confirm: () => Promise<SessionInfo> = async () => session,
) {
  return createRoot((dispose) => {
    const event = createGlobalEmitter<{ [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }>()

    const api = OpenCode.make({
      baseUrl: "http://synthetic.local",
      fetch: Object.assign(
        async (input: RequestInfo | URL) => {
          const url = new URL(input instanceof Request ? input.url : input.toString())

          if (url.pathname === "/api/session") return Response.json({ data: [], cursor: {} })

          return Response.json({ data: await get() })
        },
        { preconnect: fetch.preconnect },
      ),
    })

    const native = createData({ api: () => api, directory: "/project", event })

    const data = createDesktopData({
      data: native,
      remove: async () => {},
      bookmark: { update, get: confirm },
    })

    return { dispose, event, native, data }
  })
}

test.each(
  [
    { older: "native", newer: "family", marked: true, archived: undefined },
    { older: "native", newer: "filtered", marked: true, archived: undefined },
    { older: "filtered", newer: "native", marked: false, archived: 20 },
    { older: "native", newer: "absent", marked: false, archived: undefined },
    { older: "absent", newer: "native", marked: true, archived: undefined },
  ].flatMap((pair) => [false, true].map((reverse) => ({ ...pair, reverse }))),
)("overlapping $older/$newer reads retain later-started state (reverse=$reverse)", async (input) => {
  const older = Promise.withResolvers<SessionInfo>()
  const newer = Promise.withResolvers<SessionInfo>()

  const requests = [input.older, input.newer].flatMap((source, index) =>
    source === "native" || source === "family" ? [index === 0 ? older : newer] : [],
  )

  const setup = desktopData(undefined, () => requests.shift()!.promise)

  const load = (source: string, response: typeof older) => {
    if (source === "native") {
      setup.native.session.invalidate(session.id)

      return setup.native.session.sync(session.id)
    }

    if (source === "family") return setup.native.session.sync(session.id, { children: true })

    return setup.data.session.loadBookmarks(async () => {
      const info = await response.promise

      return source === "absent" ? [] : [info]
    })
  }

  try {
    setup.native.session.remember(structuredClone(session))

    if (input.newer !== "family") setup.data.session.bookmark.changed(session.id, !input.marked)
    const first = load(input.older, older)
    const second = load(input.newer, newer)

    const oldInfo = {
      ...structuredClone(session),
      experimental: { bookmarked: !input.marked },
      time: { ...session.time, archived: input.marked && input.older === "native" ? 10 : undefined },
    }

    const newInfo = {
      ...structuredClone(session),
      experimental: { bookmarked: input.marked },
      time: { ...session.time, archived: input.archived },
    }

    if (input.reverse) {
      newer.resolve(newInfo)
      await second
      older.resolve(oldInfo)
      await first
    }

    if (!input.reverse) {
      older.resolve(oldInfo)
      await first
      newer.resolve(newInfo)
      await second
    }

    expect(setup.data.session.get(session.id)?.experimental?.bookmarked).toBe(input.marked)
    expect(setup.data.session.get(session.id)?.time.archived).toBe(input.archived)
  } finally {
    setup.dispose()
  }
})

test.each(
  ["native", "Home"].flatMap((source) =>
    ["refresh", "newer event", "pending write"].map((kind) => ({ source, kind })),
  ),
)(
  "$source authoritative refresh reconciles overlays but protects $kind",
  async ({ source, kind }) => {
    const response = Promise.withResolvers<SessionInfo>()
    const write = Promise.withResolvers<void>()
    const setup = desktopData(() => write.promise, () => response.promise)

    try {
      setup.native.session.remember(structuredClone(session))
      setup.data.session.bookmark.changed(session.id, false)
      setup.event.emit("session.archived", {
        id: "evt_archive",
        created: 10,
        type: "session.archived",
        durable: { aggregateID: session.id, seq: 1, version: 1 },
        data: { sessionID: session.id },
      })
      // Local snapshots are not authoritative refreshes.
      setup.native.session.remember({ ...structuredClone(session), experimental: { bookmarked: true } })
      expect(setup.data.session.get(session.id)?.experimental?.bookmarked).toBe(false)
      const pending = kind === "pending write" ? setup.data.session.bookmark.toggle(session) : undefined
      setup.native.session.invalidate(session.id)

      const loading =
        source === "native"
          ? setup.native.session.sync(session.id)
          : setup.data.session.load(async () => [await response.promise])

      if (kind === "newer event") {
        setup.data.session.bookmark.changed(session.id, false)
        setup.event.emit("session.archived", {
          id: "evt_new_archive",
          created: 20,
          type: "session.archived",
          durable: { aggregateID: session.id, seq: 2, version: 1 },
          data: { sessionID: session.id },
        })
      }

      if (kind === "pending write") {
        write.resolve()
        await pending
      }

      response.resolve({ ...structuredClone(session), experimental: { bookmarked: kind !== "pending write" } })
      await loading
      expect(setup.data.session.get(session.id)?.experimental?.bookmarked).toBe(kind !== "newer event")
      expect(setup.data.session.get(session.id)?.time.archived).toBe(kind === "newer event" ? 20 : undefined)
      write.resolve()
      await pending
    } finally {
      setup.dispose()
    }
  },
)

test.each(["success", "recovery"])("loads starting during a write cannot overwrite its settled %s", async (kind) => {
  const write = Promise.withResolvers<void>()
  const response = Promise.withResolvers<SessionInfo[]>()

  const state = createSessionBookmarks({
    update: () => write.promise,
    get: async () => ({ ...session, experimental: { bookmarked: true } }),
  })

  const pending = state.toggle(session)
  const settled = pending.catch((cause: unknown) => cause)

  const loading = state.load(() => response.promise, {
    ids: [session.id],
    get: () => session,
    confirm: async () => session,
  })

  if (kind === "success") write.resolve()

  if (kind === "recovery") write.reject(new Error("committed but disconnected"))
  await settled
  expect(state.pending(session.id)).toBe(false)
  expect(state.value(session.id)).toBe(true)
  response.resolve([])
  await loading
  expect(state.value(session.id)).toBe(true)
})

test.each(["archived", "child", "unknown", "eligible"])(
  "filtered bookmark absence reconciles only known eligible roots (%s)",
  async (kind) => {
    const setup = desktopData()

    const info: SessionInfo = { ...session, experimental: { bookmarked: true } }

    if (kind === "archived") info.time = { ...session.time, archived: 10 }

    if (kind === "child") info.parentID = "ses_parent"

    try {
      if (kind !== "unknown") setup.native.session.remember(structuredClone(info))
      setup.data.session.bookmark.changed(info.id, true)
      await setup.data.session.loadBookmarks(async () => [])
      expect(setup.data.session.apply([info])[0].experimental?.bookmarked).toBe(kind !== "eligible")
    } finally {
      setup.dispose()
    }
  },
)

test.each(["archived", "unmarked", "failed", "deleted"])(
  "filtered absence confirms a marked root before changing its Info (%s)",
  async (kind) => {
    const info = { ...structuredClone(session), experimental: { bookmarked: true } }

    const setup = desktopData(undefined, undefined, async () => {
      if (kind === "failed") throw new Error("Confirmation unavailable")

      if (kind === "deleted") {
        const errors = Data.taggedEnum<SessionNotFoundError>()

        throw errors.SessionNotFoundError({ sessionID: session.id, message: "Session not found" })
      }

      return {
        ...structuredClone(info),
        experimental: { bookmarked: kind !== "unmarked" },
        time: { ...info.time, archived: kind === "archived" ? 10 : undefined },
      }
    })

    try {
      setup.native.session.remember(structuredClone(info))
      setup.data.session.bookmark.changed(info.id, true)
      await setup.data.session.loadBookmarks(async () => [])

      if (kind === "deleted") {
        expect(setup.data.session.get(info.id)).toBeUndefined()
        expect(setup.data.session.apply([info])).toEqual([])

        return
      }

      expect(setup.data.session.get(info.id)?.experimental?.bookmarked).toBe(kind !== "unmarked")
      expect(setup.data.session.get(info.id)?.time.archived).toBe(kind === "archived" ? 10 : undefined)

      if (kind !== "archived") return
      setup.event.emit("session.archived", {
        id: "evt_delayed_archive",
        created: 10,
        type: "session.archived",
        durable: { aggregateID: info.id, seq: 1, version: 1 },
        data: { sessionID: info.id },
      })
      await setup.data.session.loadBookmarks(async () => [])
      expect(setup.data.session.get(info.id)?.experimental?.bookmarked).toBe(true)
      expect(setup.data.session.get(info.id)?.time.archived).toBe(10)
    } finally {
      setup.dispose()
    }
  },
)

test.each([
  ["bookmark event", 10],
  ["archive event", 20],
  ["settled write", 10],
  ["newer read", undefined],
])(
  "absence confirmation cannot overwrite a %s",
  async (kind, archived) => {
    const arrived = Promise.withResolvers<void>()
    const response = Promise.withResolvers<SessionInfo>()
    const info = { ...structuredClone(session), experimental: { bookmarked: true } }

    const setup = desktopData(undefined, undefined, () => {
      arrived.resolve()

      return response.promise
    })

    try {
      setup.native.session.remember(structuredClone(info))
      setup.data.session.bookmark.changed(info.id, true)
      const loading = setup.data.session.loadBookmarks(async () => [])
      await arrived.promise

      if (kind === "bookmark event") setup.data.session.bookmark.changed(info.id, false)

      if (kind === "archive event")
        setup.event.emit("session.archived", {
          id: "evt_newer_archive",
          created: 20,
          type: "session.archived",
          durable: { aggregateID: info.id, seq: 1, version: 1 },
          data: { sessionID: info.id },
        })

      if (kind === "settled write") await setup.data.session.bookmark.toggle(info)

      if (kind === "newer read")
        await setup.data.session.load(async () => [{ ...info, experimental: { bookmarked: false } }])
      response.resolve({ ...info, time: { ...info.time, archived: 10 } })
      await loading
      expect(setup.data.session.get(info.id)?.experimental?.bookmarked).toBe(kind === "archive event")
      expect(setup.data.session.get(info.id)?.time.archived).toBe(archived)
    } finally {
      setup.dispose()
    }
  },
)

test("filtered absence does not GET ordinary unmarked records", async () => {
  let confirmations = 0

  const setup = desktopData(undefined, undefined, async () => {
    confirmations++

    return session
  })

  try {
    setup.native.session.remember(structuredClone(session))
    await setup.data.session.loadBookmarks(async () => [])
    expect(setup.data.session.get(session.id)?.experimental?.bookmarked ?? false).toBe(false)
    expect(confirmations).toBe(0)
  } finally {
    setup.dispose()
  }
})

test.each(["before", "during", "restored", "unknown archive", "deleted", "bookmark", "pending"])(
  "filtered bookmark absence preserves current state across %s events or writes",
  async (kind) => {
    const write = Promise.withResolvers<void>()
    const setup = desktopData(() => write.promise)
    const info = { ...session, experimental: { bookmarked: kind !== "pending" } }
    const response = Promise.withResolvers<SessionInfo[]>()

    const archive = () =>
      setup.event.emit("session.archived", {
        id: "evt_archive",
        created: 10,
        type: "session.archived",
        durable: { aggregateID: info.id, seq: 1, version: 1 },
        data: { sessionID: info.id },
      })

    try {
      if (kind !== "unknown archive") setup.native.session.remember(structuredClone(info))

      if (kind !== "pending") setup.data.session.bookmark.changed(info.id, true)

      if (kind === "before" || kind === "restored" || kind === "unknown archive") archive()
      const loading = setup.data.session.loadBookmarks(() => response.promise)

      if (kind === "during") archive()

      if (kind === "restored")
        setup.event.emit("session.unarchived", {
          id: "evt_restore",
          created: 11,
          type: "session.unarchived",
          durable: { aggregateID: info.id, seq: 2, version: 1 },
          data: { sessionID: info.id },
        })

      if (kind === "deleted")
        setup.event.emit("session.deleted", {
          id: "evt_delete",
          created: 11,
          type: "session.deleted",
          durable: { aggregateID: info.id, seq: 2, version: 2 },
          data: { sessionID: info.id },
        })

      if (kind === "bookmark") setup.data.session.bookmark.changed(info.id, true)
      const pending = kind === "pending" ? setup.data.session.bookmark.toggle(info) : undefined
      response.resolve([])
      await loading

      if (kind === "pending") {
        expect(setup.data.session.get(session.id)?.experimental?.bookmarked).toBe(true)
        expect(setup.data.session.bookmark.pending(session.id)).toBe(true)
      } else if (kind === "deleted") {
        expect(setup.data.session.apply([info])).toEqual([])
      } else {
        expect(setup.data.session.apply([info])[0].experimental?.bookmarked).toBe(true)
        expect(setup.data.session.apply([info])[0].time.archived).toBe(
          kind === "before" || kind === "during" || kind === "unknown archive" ? 10 : undefined,
        )
      }

      write.resolve()
      await pending
    } finally {
      setup.dispose()
    }
  },
)

test("origin data replays bookmark and archive events over stale Home responses without inventing unknown sessions", async () => {
  const setup = desktopData()

  try {
    const stale = { ...session, title: "original", experimental: { bookmarked: true } }
    const snapshot = structuredClone(stale)
    const response = Promise.withResolvers<void>()

    const loading = setup.data.session.loadBookmarks(() =>
      loadHomeBookmarks(async () => {
        await response.promise

        return { data: [snapshot], cursor: {} }
      }),
    )

    setup.native.session.remember(structuredClone(stale))
    setup.event.emit("session.bookmark.changed", {
      id: "evt_bookmark",
      created: 100,
      type: "session.bookmark.changed",
      durable: { aggregateID: session.id, seq: 1, version: 1 },
      data: { sessionID: session.id, bookmarked: false },
    })
    expect(setup.native.session.get(session.id)).toMatchObject({
      title: "original",
      time: { updated: 0 },
      experimental: { bookmarked: false },
    })
    response.resolve()
    expect(setup.data.session.apply(await loading)[0]).toMatchObject({
      title: "original",
      time: { updated: 0 },
      experimental: { bookmarked: false },
    })
    setup.event.emit("session.bookmark.changed", {
      id: "evt_unknown",
      created: 101,
      type: "session.bookmark.changed",
      durable: { aggregateID: "ses_unknown", seq: 1, version: 1 },
      data: { sessionID: "ses_unknown", bookmarked: true },
    })
    expect(setup.data.session.get("ses_unknown")).toBeUndefined()
    expect(setup.data.session.apply([])).toEqual([])
    setup.event.emit("session.archived", {
      id: "evt_archive",
      created: 102,
      type: "session.archived",
      durable: { aggregateID: session.id, seq: 2, version: 1 },
      data: { sessionID: session.id },
    })
    expect(setup.data.session.apply([stale])[0].time.archived).toBe(102)
    setup.event.emit("session.unarchived", {
      id: "evt_restore",
      created: 103,
      type: "session.unarchived",
      durable: { aggregateID: session.id, seq: 3, version: 1 },
      data: { sessionID: session.id },
    })
    expect(
      setup.data.session.apply([{ ...stale, time: { ...stale.time, archived: 102 } }])[0].time.archived,
    ).toBeUndefined()
    await setup.data.session.loadBookmarks(async () => [snapshot])
    expect(setup.data.session.apply([stale])[0].experimental?.bookmarked).toBe(true)
    await setup.data.session.loadBookmarks(async () => [])
    expect(setup.data.session.apply([stale])[0].experimental?.bookmarked).toBe(false)
  } finally {
    setup.dispose()
  }
})

test("bookmark recovery stays in its origin and never overwrites a newer event", async () => {
  const update = Promise.withResolvers<void>()
  const recovery = Promise.withResolvers<SessionInfo>()
  const other = Promise.withResolvers<void>()
  const a = createSessionBookmarks({ update: () => update.promise, get: () => recovery.promise })
  const b = createSessionBookmarks({ update: () => other.promise, get: async () => session })
  const request = a.toggle(session)
  expect(a.value(session.id)).toBe(true)
  expect(a.pending(session.id)).toBe(true)
  expect(b.value(session.id)).toBeUndefined()
  const otherRequest = b.toggle(session)
  update.reject(new Error("offline"))
  a.changed(session.id, true)
  recovery.resolve({ ...session, title: "stale unrelated title", experimental: { bookmarked: false } })
  await expect(request).rejects.toThrow("offline")
  expect(a.value(session.id)).toBe(true)
  expect(a.pending(session.id)).toBe(false)
  expect(b.value(session.id)).toBe(true)
  expect(b.pending(session.id)).toBe(true)
  other.resolve()
  await otherRequest
  expect(b.pending(session.id)).toBe(false)
  expect(session.title).toBeUndefined()
})

test.each([true, false])(
  "bookmark failure reconciles GET or restores prior when GET fails (%s)",
  async (getSucceeds) => {
    const state = createSessionBookmarks({
      update: async () => {
        throw new Error("offline")
      },
      get: async () => {
        if (!getSucceeds) throw new Error("offline")

        return { ...session, experimental: { bookmarked: true } }
      },
    })

    await expect(state.toggle(session)).rejects.toThrow("offline")
    expect(state.value(session.id)).toBe(getSucceeds)
    expect(state.pending(session.id)).toBe(false)
  },
)

test("bookmark pending suppresses duplicate requests and child commands", async () => {
  const release = Promise.withResolvers<void>()
  const writes: boolean[] = []

  const state = createSessionBookmarks({
    update: async (_, value) => {
      writes.push(value)
      await release.promise
    },
    get: async () => session,
  })

  await state.toggle({ ...session, parentID: "ses_parent" })
  const request = state.toggle(session)
  await state.toggle(session)
  expect(writes).toEqual([true])
  release.resolve()
  await request
  expect(state.pending(session.id)).toBe(false)
})

test("different sessions in one origin can remain pending independently", async () => {
  const a = Promise.withResolvers<void>()
  const b = Promise.withResolvers<void>()

  const state = createSessionBookmarks({
    update: (id) => (id === session.id ? a.promise : b.promise),
    get: async () => session,
  })

  const first = state.toggle(session)
  const second = state.toggle({ ...session, id: "ses_other" })
  expect(state.pending("ses_other")).toBe(true)
  a.resolve()
  await first
  expect(state.pending(session.id)).toBe(false)
  expect(state.pending("ses_other")).toBe(true)
  expect(state.value("ses_other")).toBe(true)
  b.resolve()
  await second
})

test("keeps a removed session hidden after its deletion event, for lists cached before it", async () => {
  const release = Promise.withResolvers<void>()
  const mutation = createSessionMutations(async () => release.promise)

  const request = mutation.remove(session.id)
  expect(mutation.apply([session])).toEqual([])
  release.resolve()
  await request
  expect(mutation.apply([session])).toEqual([])

  mutation.deleted(session.id)
  expect(mutation.apply([session])).toEqual([])
})

test("hides a session another client deleted", () => {
  const mutation = createSessionMutations(async () => {})
  mutation.deleted(session.id)
  expect(mutation.apply([session])).toEqual([])
})

test("rolls back a failed removal", async () => {
  const release = Promise.withResolvers<void>()

  const mutation = createSessionMutations(async () => {
    await release.promise
    throw new Error("offline")
  })

  const request = mutation.remove(session.id)
  expect(mutation.apply([session])).toEqual([])
  release.resolve()
  await expect(request).rejects.toThrow("offline")
  expect(mutation.apply([session])).toEqual([session])
})

test("treats SessionNotFoundError on removal as already deleted", async () => {
  const mutation = createSessionMutations(async () => {
    throw JSON.parse('{"_tag":"SessionNotFoundError","sessionID":"ses_test","message":"Session not found: ses_test"}')
  })

  await expect(mutation.remove(session.id)).resolves.toBeUndefined()
  expect(mutation.apply([session])).toEqual([])
})

test("passive session events do not promote a session", () => {
  const setup = setupDesktop(async () => Response.json({ data: { ...session, time: { created: 0, updated: 10 } } }))

  try {
    setup.seed(10)
    setup.emit("session.inbox.enqueued", 51, {
      inboxID: "msg_input",
      item: { type: "user", payload: { text: "Hello" }, delivery: "steer" },
    })
    setup.emit("session.step.started", 52, {
      assistantMessageID: "msg_assistant",
      agent: "build",
      model: { providerID: "provider", id: "model" },
      started: 52,
    })
    setup.emit("session.step.ended", 53, {
      assistantMessageID: "msg_assistant",
      finish: "stop",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    setup.emit("session.step.failed", 54, { assistantMessageID: "msg_assistant", error: { type: "unknown" } })
    setup.emit("session.agent.selected", 55, { agent: "plan" })
    setup.emit("session.model.selected", 56, { model: { providerID: "provider", id: "model" } })
    setup.emit("session.metadata.updated", 57, { metadata: { source: "test" } })
    setup.emit("session.permissions", 58, { permissions: [] })
    setup.emit("session.moved", 59, { location: { directory: "/project" }, projectID: "project" })
    setup.emit("session.archived", 60)
    setup.emit("session.unarchived", 61)
    setup.emit("session.viewed", 62, { idle: 10 })

    expect(setup.data.session.apply([{ ...session, time: { created: 0, updated: 10 } }])[0].time.updated).toBe(10)
    expect(setup.data.session.get(session.id)?.time.updated).toBe(10)
  } finally {
    setup.dispose()
  }
})

test("after a reload, Recent shows the order a restarted window shows for the same server data", () => {
  const other = { ...session, id: "ses_other", time: { created: 0, updated: 20 } }
  const running = setupDesktop(async () => Response.json({ data: session }))
  const restarted = setupDesktop(async () => Response.json({ data: session }))

  const order = (setup: typeof running, snapshot: SessionInfo[]) =>
    mergeRecentSessions("server", snapshot, setup.data.session.known(), (rows) =>
      setup.data.session.apply(rows, { reloads: true }),
    ).map((entry) => entry.session.id)

  try {
    // The running window renamed the session, which advanced its server time. It keeps its row until a reload.
    running.seed(10)
    running.emit("session.renamed", 30, { title: "Renamed" })
    expect(order(running, [other, { ...session, time: { created: 0, updated: 10 } }])).toEqual([
      "ses_other",
      session.id,
    ])

    const reloaded = [{ ...session, title: "Renamed", time: { created: 0, updated: 30 } }, other]
    restarted.seed(30)
    expect(order(running, reloaded)).toEqual([session.id, "ses_other"])
    expect(order(restarted, reloaded)).toEqual([session.id, "ses_other"])
  } finally {
    running.dispose()
    restarted.dispose()
  }
})

// The live record lags the server after a rename, model or agent change, step or metadata update, while a reloaded
// list shows the newer time. A send must still bump past it until a newer record arrives.
test("a send after a list showed a time ahead of the live record still bumps until the server passes it", () => {
  const setup = setupDesktop(async () => Response.json({ data: { ...session, time: { created: 0, updated: 10 } } }))

  try {
    setup.seed(10)
    setup.data.session.apply([{ ...session, time: { created: 0, updated: 50 } }], { reloads: true })
    setSystemTime(new Date(1_000))
    setup.data.session.acceptSend(session.id)

    const at = (updated: number) =>
      setup.data.session.apply([{ ...session, time: { created: 0, updated } }], { reloads: true })[0].time.updated

    expect(setup.data.session.get(session.id)?.time.updated).toBe(10)
    expect(at(50)).toBe(1_000)
    expect(at(51)).toBe(51)
  } finally {
    setup.dispose()
  }
})

test("a projected send bump merged through an index never becomes a server time", () => {
  const setup = setupDesktop(async () => Response.json({ data: session }))

  try {
    setup.seed(10)
    setSystemTime(new Date(1_000))
    setup.data.session.acceptSend(session.id)

    // A list rendered the projected row, then merged it with a fetched copy whose idle did not advance.
    const projected = setup.data.session.apply([{ ...session, time: { created: 0, updated: 10 } }])
    expect(projected[0].time.updated).toBe(1_000)

    const merged = mergeRootSessionIndex(projected, [
      { ...session, title: "Fetched", time: { created: 0, updated: 20 } },
    ])

    expect(setup.data.session.apply(merged)[0].time.updated).toBe(1_000)

    // The server caught up behind the local clock. A laundered 1,000 would have pinned the session there.
    expect(setup.data.session.apply([{ ...session, time: { created: 0, updated: 150 } }])[0].time.updated).toBe(150)
  } finally {
    setup.dispose()
  }
})

test("an accepted send promotes immediately and survives a stale fetch until the server catches up", () => {
  const setup = setupDesktop(async () => Response.json({ data: session }))

  try {
    setup.seed(100)
    setSystemTime(new Date(1_000))
    setup.data.session.acceptSend(session.id)

    expect(setup.data.session.apply([{ ...session, time: { created: 0, updated: 100 } }])[0].time.updated).toBe(1_000)
    expect(setup.data.session.apply([{ ...session, time: { created: 0, updated: 90 } }])[0].time.updated).toBe(1_000)
    expect(setup.data.session.apply([{ ...session, time: { created: 0, updated: 100 } }])[0].time.updated).toBe(1_000)

    // The server accepted the send, but its clock is behind ours. The send is no longer protected.
    expect(setup.data.session.apply([{ ...session, time: { created: 0, updated: 150 } }])[0].time.updated).toBe(150)

    // A stale list fetch after the catch-up must not demote it again.
    expect(setup.data.session.apply([{ ...session, time: { created: 0, updated: 100 } }])[0].time.updated).toBe(150)
  } finally {
    setup.dispose()
  }
})

test("send catch-up does not depend on the order records are applied", () => {
  const stale = { ...session, time: { created: 0, updated: 90 } }
  const fresh = { ...session, time: { created: 0, updated: 150 } }

  const batch = (records: SessionInfo[]) => {
    const recency = createSessionRecency()
    recency.acceptSend(session.id, { ...session, time: { created: 0, updated: 100 } }, 1_000)

    return recency.apply(records).map((item) => item.time.updated)
  }

  // The whole batch settles first, so a stale copy cannot briefly show the local bump beside a fresh copy.
  expect(batch([stale, fresh])).toEqual([150, 150])
  expect(batch([fresh, stale])).toEqual([150, 150])
  expect(batch([stale])).toEqual([1_000])

  const sequence = (records: SessionInfo[]) => {
    const recency = createSessionRecency()
    recency.acceptSend(session.id, { ...session, time: { created: 0, updated: 100 } }, 1_000)
    records.forEach((record) => recency.apply([record]))

    return recency.apply([stale])[0].time.updated
  }

  expect(sequence([stale, fresh])).toBe(150)
  expect(sequence([fresh, stale])).toBe(150)
})

test("remember restores the raw server time after apply projected a send bump", () => {
  const setup = setupDesktop(async () => Response.json({ data: session }))

  try {
    setup.seed(100)
    setSystemTime(new Date(1_000))
    setup.data.session.acceptSend(session.id)

    const bumped = setup.data.session.apply([{ ...session, time: { created: 0, updated: 100 } }])[0]
    expect(bumped.time.updated).toBe(1_000)
    setup.emit("session.bookmark.changed", 109, { bookmarked: true })
    setup.emit("session.archived", 110)
    const overlaid = setup.data.session.apply([bumped])[0]
    expect(overlaid).toMatchObject({ experimental: { bookmarked: true }, time: { archived: 110, updated: 1_000 } })
    setup.data.session.remember(overlaid)

    expect(setup.data.session.get(session.id)?.time.updated).toBe(100)
    // A synthetic value must not have settled the pending send and raised its floor.
    expect(setup.data.session.apply([{ ...session, time: { created: 0, updated: 150 } }])[0].time.updated).toBe(150)
  } finally {
    setup.dispose()
  }
})

test("bounds per-session recency state", () => {
  const recency = createSessionRecency()

  for (let index = 0; index < 600; index++) recency.acceptSend(`ses_${index}`, undefined, 100_000 + index)

  expect(recency.apply([{ ...session, id: "ses_0", time: { created: 0, updated: 0 } }])[0].time.updated).toBe(0)
})

test("reading passively synced metadata leaves an accepted send pending for indexed lists", () => {
  const recency = createSessionRecency()
  const indexed = { ...session, time: { created: 0, updated: 10 } }
  recency.acceptSend(session.id, indexed, 1_000)
  expect(recency.project({ ...session, time: { created: 0, updated: 20 } }).time.updated).toBe(1_000)
  expect(recency.apply([indexed])[0].time.updated).toBe(1_000)
})

test("a shutdown interruption does not refresh the session", async () => {
  let gets = 0

  const setup = setupDesktop(async () => {
    gets++

    return Response.json({ data: session })
  })

  try {
    setup.seed(10)
    setup.emit("session.execution.interrupted", 50, { reason: "shutdown" })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(gets).toBe(0)
  } finally {
    setup.dispose()
  }
})

test.each(["loaded", "listed"] as const)("an execution end refreshes a %s root exactly once", async (source) => {
  let gets = 0
  const requested = Promise.withResolvers<void>()
  const refreshed = { ...session, time: { created: 0, updated: 50 } }

  const setup = setupDesktop(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())

    if (url.pathname === `/api/session/${session.id}`) {
      gets++
      requested.resolve()

      return Response.json({ data: refreshed })
    }

    return Response.json({ data: [] })
  })

  try {
    if (source === "loaded") setup.seed(10)
    else setup.data.session.apply([session])
    setup.emit("session.execution.succeeded", 50)
    await requested.promise
    await setup.data.session.sync(session.id)

    expect(gets).toBe(1)
    const info = setup.data.session.get(session.id)
    expect(info?.time.updated).toBe(50)
    expect(setup.data.session.apply(info ? [info] : [])[0]?.time.updated).toBe(50)
  } finally {
    setup.dispose()
  }
})

test.each(["child", "unknown", "self-reloading"] as const)(
  "an execution end skips an unloaded %s session",
  async (source) => {
    let gets = 0

    const setup = setupDesktop(async () => {
      gets++

      return Response.json({ data: session })
    })

    try {
      if (source === "child") setup.data.session.apply([{ ...session, parentID: "ses_parent" }])

      // Recent reloads its snapshot at run end, so its roots need no separate refresh.
      if (source === "self-reloading") setup.data.session.apply([session], { reloads: true })

      setup.emit("session.execution.succeeded", 50)
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(gets).toBe(0)
      expect(setup.data.session.get(session.id)).toBeUndefined()
    } finally {
      setup.dispose()
    }
  },
)

test("coalesces overlapping refreshes for one session and keeps a queued one", async () => {
  const calls: string[] = []
  const gates = new Map<string, () => void>()

  const refresh = createSessionRefresh(
    (sessionID) =>
      new Promise<void>((resolve) => {
        calls.push(sessionID)
        gates.set(`${sessionID}:${calls.length}`, resolve)
      }),
  )

  const first = refresh("ses_a")
  refresh("ses_a")
  refresh("ses_a")
  expect(calls).toEqual(["ses_a"])

  gates.get("ses_a:1")?.()
  await first
  expect(calls).toEqual(["ses_a", "ses_a"])

  gates.get("ses_a:2")?.()
  await Promise.resolve()
  expect(calls).toEqual(["ses_a", "ses_a"])
})

test("projects external session.archived and session.unarchived onto unloaded cached sessions", () => {
  const setup = setupDesktop(async () => Response.json({ data: session }))
  const cachedA = { ...session, id: "ses_a", time: { created: 1, updated: 10 } }
  const cachedB = { ...session, id: "ses_b", time: { created: 2, updated: 20 } }
  const cachedC = { ...session, id: "ses_c", time: { created: 3, updated: 30 } }

  try {
    // Rapid parallel archive events for sessions that were never loaded into store.session.info.
    setup.emit("session.archived", 100, { sessionID: cachedA.id })
    setup.emit("session.archived", 101, { sessionID: cachedB.id })

    const afterArchive = setup.data.session.apply([cachedA, cachedB, cachedC])

    expect(afterArchive.map((item) => [item.id, item.time.archived])).toEqual([
      ["ses_a", 100],
      ["ses_b", 101],
      ["ses_c", undefined],
    ])

    expect(
      mergeRecentSessions("server", [cachedA, cachedB, cachedC], setup.data.session.known(), (rows) =>
        setup.data.session.apply(rows, { reloads: true }),
      ).map((entry) => entry.session.id),
    ).toEqual(["ses_c"])

    // Unarchiving clears the archived marker on a stale archived snapshot without loading the session first.
    setup.emit("session.unarchived", 150, { sessionID: cachedA.id })

    const afterUnarchive = setup.data.session.apply([
      { ...cachedA, time: { created: 1, updated: 100, archived: 100 } },
      { ...cachedB, time: { created: 2, updated: 101, archived: 101 } },
    ])

    expect(afterUnarchive.map((item) => [item.id, item.time.archived])).toEqual([
      ["ses_a", undefined],
      ["ses_b", 101],
    ])

    // A strictly newer server snapshot (e.g. after reconnect) wins over an older live override.
    const refetched = setup.data.session.apply([
      { ...cachedA, time: { created: 1, updated: 200, archived: 200 } },
      { ...cachedB, time: { created: 2, updated: 200, archived: undefined } },
    ])

    expect(refetched.map((item) => [item.id, item.time.archived])).toEqual([
      ["ses_a", 200],
      ["ses_b", undefined],
    ])
  } finally {
    setup.dispose()
  }
})
