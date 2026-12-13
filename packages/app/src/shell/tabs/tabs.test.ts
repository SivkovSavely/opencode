import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { createRoot, getOwner, onCleanup } from "solid-js"
import { createTabMemory } from "./memory"
import {
  latestClosedTime,
  listClosedTabs,
  nextTabAfterClose,
  pushClosedTab,
  removeClosedTabs,
  takeClosedTab,
  type ClosedTab,
} from "./closed"
import {
  findSessionTab,
  sessionIDHasOpenTab,
  tabHref,
  tabKey,
  tabMatchesRoute,
  type SessionTab,
  type Tab,
} from "./tabs"
import { Schema } from "effect"
import { TabStorage } from "./schema"
import { addTabsToGroup, createGroup, insertUngrouped, moveEntry, removeFromGroups, type TabGroup } from "./groups"
import { createDraftOwners, ServerConnection } from "@/runtime/server/registry"
import { endpointCredentials } from "@/runtime/server/machine"
import { createStore } from "solid-js/store"
import { Persistence } from "@/runtime/persistence/schema"

const server = ServerConnection.Key.make("local\nhttp://localhost:4096")

const decodeTabs = Schema.decodeUnknownSync(Persistence.withInitial(TabStorage.Tabs, []))

function sessionTab(sessionId: string): SessionTab {
  return { type: "session", server, sessionId }
}

describe("tab migration", () => {
  test("only fills missing servers from a captured window server", () => {
    const decode = Schema.decodeUnknownSync(Persistence.withInitial(TabStorage.windowTabs(server), []))
    expect(decode([{ type: "session", sessionId: "a" }, { ...sessionTab("b"), server: null }])).toEqual([sessionTab("a")])
  })

  test("menu actions preserve global order and empty blocks; reopen never splits a group", () => {
    const a = sessionTab("a")
    const b = sessionTab("b")
    const c = sessionTab("c")
    const group: TabGroup = { type: "group", id: "group:g", name: "", collapsed: false, color: "blue", tabs: [] }
    const old = { ...group, id: "group:old", collapsed: true, tabs: [b] }
    const keys = new Set([tabKey(c), tabKey(b), tabKey(a)])
    const grouped = createGroup([a, old, c], group, tabKey(b), keys)
    const empty = { ...old, tabs: [] }
    const full = { ...group, tabs: [a, b, c] }
    expect(grouped).toEqual([empty, full])
    expect(moveEntry(grouped, { key: group.id, before: old.id })).toEqual([full, empty])
    expect(moveEntry(grouped, { key: tabKey(a), group: old.id })).toEqual(grouped)
    const released = removeFromGroups(grouped, keys)
    expect(released).toEqual([empty, group, a, b, c])
    expect(addTabsToGroup(released, old.id, keys)).toEqual([{ ...full, id: old.id }, group])
    expect(insertUngrouped(grouped, sessionTab("d"), 2)).toEqual([empty, full, sessionTab("d")])
  })

  test("keeps first valid tabs across blocks and releases direct members of broken groups", () => {
    const a = sessionTab("a")
    const b = sessionTab("b")
    const c = sessionTab("c")
    const group = { type: "group", id: "group:g", name: 7, collapsed: 1, color: "invalid" }

    const restored = decodeTabs([
      { ...a, server: 1 },
      { ...group, tabs: [a, { ...group, tabs: [c] }] },
      { ...group, tabs: [a, b] },
      { ...group, id: "group:", tabs: [c] },
      a,
      { ...group, id: "group:empty", tabs: [c] },
    ])

    const saved = { ...group, name: "", collapsed: false, color: "gray" }
    expect(restored).toEqual([{ ...saved, type: "group", color: "gray", tabs: [a] }, b, c, { ...saved, type: "group", color: "gray", id: "group:empty", tabs: [] }])
    expect(decodeTabs(Schema.encodeSync(TabStorage.Tabs)(restored))).toEqual(restored)
  })

  test("round trips draft MCP choices without changing older drafts", () => {
    const legacy: Tab = { type: "draft", draftID: "legacy-draft", server, directory: "/project" }

    const draft: Tab = {
      ...legacy,
      draftID: "mcp-draft",
      worktree: "create",
      mcp: { target: "new-worktree", states: { first: true, second: false } },
    }

    const restored = decodeTabs([legacy, draft])
    expect(restored).toEqual([legacy, draft])
    expect(decodeTabs(Schema.encodeSync(TabStorage.Tabs)(restored))).toEqual([legacy, draft])
  })

  const dropped: { name: string; stored: unknown; expected: Tab[] }[] = [
    {
      name: "null and malformed tabs",
      stored: [null, sessionTab("a"), { type: "session", server }, { type: "unknown", server }, "invalid"],
      expected: [sessionTab("a")],
    },
    { name: "tabs without a server", stored: [{ type: "session", sessionId: "a" }], expected: [] },
    { name: "null top-level data", stored: null, expected: [] },
    { name: "object top-level data", stored: {}, expected: [] },
  ]

  test.each(dropped)("drops $name", ({ stored, expected }) => {
    expect(decodeTabs(stored)).toEqual(expected)
  })

  test("preserves the active child route and drops an invalid one", () => {
    expect(decodeTabs([{ ...sessionTab("root"), routeSessionId: "child", routeParentId: "parent" }])).toEqual([
      { ...sessionTab("root"), routeSessionId: "child", routeParentId: "parent" },
    ])
    expect(decodeTabs([{ ...sessionTab("parent"), routeSessionId: 1 }])).toEqual([sessionTab("parent")])
    expect(decodeTabs([{ ...sessionTab("parent"), routeSessionId: "child", routeParentId: 1 }])).toEqual([
      { ...sessionTab("parent"), routeSessionId: "child" },
    ])
  })

  test("encodes only canonical tabs and preserves drafts", () => {
    const draft: Tab = { type: "draft", server, draftID: "draft", directory: "/project", branch: "main" }

    const tabs = decodeTabs([
      { ...sessionTab("root"), routeSessionId: "root", routeParentId: "stale", legacy: true },
      draft,
    ])

    expect(tabs).toEqual([sessionTab("root"), draft])
    expect(Schema.encodeSync(TabStorage.Tabs)(tabs)).toEqual(tabs)
    expect(decodeTabs(Schema.encodeSync(TabStorage.Tabs)(tabs))).toEqual(tabs)
  })

  test("salvages valid closed session tabs", () => {
    expect(
      Schema.decodeUnknownSync(Persistence.withInitial(TabStorage.Closed, []))([
        { tab: sessionTab("a"), index: 1 },
        { tab: sessionTab("b"), index: -1 },
        { tab: { type: "draft", server, draftID: "d", directory: "/project" }, index: 0 },
        null,
      ]),
    ).toEqual([{ tab: sessionTab("a"), index: 1 }])
  })

  test("validates auxiliary tab state", () => {
    expect(
      Schema.decodeUnknownSync(Persistence.withInitial(TabStorage.Recent, { key: undefined }))({ key: 1 }),
    ).toEqual({ key: undefined })
    expect(Schema.decodeUnknownSync(TabStorage.Infos)({})).toEqual({})
    expect(Schema.decodeUnknownSync(TabStorage.Regions)({})).toEqual({})
    expect(Schema.decodeUnknownSync(TabStorage.Infos)({ tab: { title: "Title", directory: "/project" } })).toEqual({
      tab: { title: "Title", directory: "/project" },
    })

    // The removed terminal dock's fields decode away.
    const regions = Schema.decodeUnknownSync(TabStorage.Regions)({
      tab: { review: true, sessionWidth: 300, terminal: true, terminalHeight: 300 },
    })

    expect(regions).toEqual({ tab: { side: true, sessionWidth: 300 } })
    expect(Schema.encodeSync(TabStorage.Regions)(regions)).toEqual({ tab: { review: true, sessionWidth: 300 } })
    expect(() => Schema.decodeUnknownSync(TabStorage.Regions)({ tab: { review: "yes" } })).toThrow()
  })
})

test("session tab identity stays rooted while its href follows the child route", () => {
  const parent = sessionTab("parent")
  const child = { ...parent, routeSessionId: "child" }

  expect(tabKey(child)).toBe(tabKey(parent))
  expect(tabHref(child)).toContain("/session/child")
})

test("finds open root and routed session tabs", () => {
  const tab = { ...sessionTab("root"), routeSessionId: "child" }
  const tabs = [tab]

  expect(findSessionTab(tabs, server, "root")).toBe(tab)
  expect(findSessionTab(tabs, server, "child")).toBe(tab)
  expect(findSessionTab(tabs, server, "closed")).toBeUndefined()
  expect(sessionIDHasOpenTab(tabs, server, "root")).toBe(true)
  expect(sessionIDHasOpenTab(tabs, server, "child")).toBe(true)
  expect(sessionIDHasOpenTab(tabs, server, "closed")).toBe(false)
  expect(sessionIDHasOpenTab(tabs, ServerConnection.Key.make("other"), "root")).toBe(false)
})

test("a tab owns the route that shows it, including its child session, whichever tab was remembered", () => {
  const tab = { ...sessionTab("root"), routeSessionId: "child" }
  const draft: Tab = { type: "draft", draftID: "draft", server, directory: "/project" }

  expect(tabMatchesRoute(tab, { type: "session", server, sessionId: "root" })).toBe(true)
  expect(tabMatchesRoute(tab, { type: "session", server, sessionId: "child" })).toBe(true)
  expect(tabMatchesRoute(tab, { type: "session", server, sessionId: "other" })).toBe(false)
  expect(tabMatchesRoute(tab, { type: "session", server: ServerConnection.Key.make("other"), sessionId: "root" })).toBe(
    false,
  )
  expect(tabMatchesRoute(draft, { type: "draft", draftID: "draft" })).toBe(true)
  expect(tabMatchesRoute(draft, { type: "draft", draftID: "other" })).toBe(false)
  expect(tabMatchesRoute(tab, { type: "home" })).toBe(false)
  expect(tabMatchesRoute(tab, { type: "settings" })).toBe(false)
})

describe("tab memory", () => {
  test("the composer has no writable namespace until the current credentials are checked", () => {
    createRoot((dispose) => {
      const [http, setHttp] = createStore({ url: "https://example.test", password: "first" })
      const key = ServerConnection.Key.make(http.url)
      const owners = createDraftOwners(() => [{ type: "http", http }])
      expect(owners.namespace(key)).toBeUndefined()
      owners.report({ key, auth: endpointCredentials(http), result: { type: "healthy", draftOwner: "A" } })
      expect(owners.namespace(key)).toBeTruthy()
      setHttp("password", "replacement")
      expect(owners.namespace(key)).toBeUndefined()
      dispose()
    })
  })

  test.each([undefined, "older-password"])("ownerless connection restores its own durable draft (%s)", (password) => {
    createRoot((dispose) => {
      const http = { url: "https://example.test", password }
      const key = ServerConnection.Key.make(http.url)

      const load = (draftID = "saved") => {
        const owners = createDraftOwners(() => [{ type: "http", http, draftID }])
        owners.report({ key, auth: endpointCredentials(http), result: { type: "healthy" } })

        return owners.namespace(key)
      }

      const first = load()
      expect(first).toBeTruthy()
      expect(first).not.toContain("older-password")
      expect(load()).toBe(first)
      expect(load("replacement")).not.toBe(first)
      dispose()
    })
  })

  test("only matching proof restores a prompt and attachment after credential replacement", () => {
    createRoot((dispose) => {
      const [http, setHttp] = createStore({ url: "https://example.test", password: "original" })
      const key = ServerConnection.Key.make(http.url)
      const owners = createDraftOwners(() => [{ type: "http", http }])
      const memory = createTabMemory(getOwner())
      const draft = { text: "private", files: ["private.txt"] }
      const preview = () => memory.get("tab", "prompt", owners.namespace(key))

      const prove = (draftOwner?: string, auth = endpointCredentials(http)) =>
        owners.report({ key, auth, result: { type: "healthy", draftOwner } })

      const old = endpointCredentials(http)
      prove("store-A")

      memory.ensure("tab", "prompt", () => draft, owners.namespace(key))
      setHttp("password", "replacement")
      expect(preview()).toBeUndefined()
      prove("store-A", old)
      expect(preview()).toBeUndefined()
      prove()
      expect(preview()).toBeUndefined()
      prove("store-A")
      expect(preview()).toEqual(draft)
      owners.report({ key, auth: endpointCredentials(http), result: { type: "unreachable" } })
      expect(preview()).toEqual(draft)
      prove("store-B")
      expect(preview()).toBeUndefined()
      prove("store-A")
      expect(preview()).toEqual(draft)
      prove()
      expect(preview()).toBeUndefined()
      memory.dispose()
      dispose()
    })
  })

  test("keeps state until its tab is removed", () => {
    createRoot((dispose) => {
      const memory = createTabMemory(getOwner())
      let disposed = 0

      const first = memory.ensure("tab", "prompt", () => {
        onCleanup(() => disposed++)

        return { value: "prompt" }
      })

      expect(memory.ensure("tab", "prompt", () => ({ value: "other" }))).toBe(first)
      expect(memory.get<typeof first>("tab", "prompt")).toBe(first)
      expect(memory.get("missing", "prompt")).toBeUndefined()
      expect(memory.ensure("other", "prompt", () => ({ value: "other" }))).not.toBe(first)

      memory.remove("tab")
      expect(disposed).toBe(1)
      expect(memory.ensure("tab", "prompt", () => ({ value: "new" }))).not.toBe(first)
      dispose()
    })
  })
})

describe("closed tab stack", () => {
  afterEach(() => setSystemTime())

  test("records session tabs with their index and close time", () => {
    setSystemTime(1_000)

    const stack = pushClosedTab([], sessionTab("a"), 2, {
      title: "Alpha",
      directory: "/project",
      prompted: true,
    })

    expect(stack).toEqual([
      {
        tab: sessionTab("a"),
        index: 2,
        info: { title: "Alpha", directory: "/project", prompted: true },
        closed: 1_000,
      },
    ])
  })

  test("reports when the tab a reopen would take closed, counting untimed closes as oldest", () => {
    setSystemTime(2_000)

    const stack = pushClosedTab([{ tab: sessionTab("a"), index: 0 }], sessionTab("b"), 1)

    expect(latestClosedTime(stack, [])).toBe(2_000)
    expect(latestClosedTime(stack, [sessionTab("b")])).toBe(0)
    expect(latestClosedTime(stack, [sessionTab("a"), sessionTab("b")])).toBeUndefined()
  })

  test("ignores draft tabs", () => {
    const draft: Tab = { type: "draft", draftID: "d1", server, directory: "/tmp" }

    expect(pushClosedTab([], draft, 0)).toEqual([])
  })

  test("caps the stack size", () => {
    const stack = Array.from({ length: 105 }, (_, i) => i).reduce<ClosedTab[]>(
      (acc, i) => pushClosedTab(acc, sessionTab(`s${i}`), i),
      [],
    )

    expect(stack).toHaveLength(25)
    expect(stack[0]?.tab.sessionId).toBe("s80")
    expect(stack.at(-1)?.tab.sessionId).toBe("s104")
  })

  test("keeps only the newest close record for a session", () => {
    setSystemTime(3_000)

    const stack = pushClosedTab(
      pushClosedTab([], sessionTab("a"), 1, { title: "Old", directory: "/old", prompted: true }),
      sessionTab("a"),
      3,
      { title: "New", directory: "/new", prompted: true },
    )

    expect(stack).toEqual([
      { tab: sessionTab("a"), index: 3, info: { title: "New", directory: "/new", prompted: true }, closed: 3_000 },
    ])
  })

  test("pops the most recently closed tab", () => {
    const stack = [
      { tab: sessionTab("a"), index: 0 },
      { tab: sessionTab("b"), index: 1 },
    ]

    const result = takeClosedTab(stack, [])

    expect(result.entry?.tab.sessionId).toBe("b")
    expect(result.stack).toEqual([{ tab: sessionTab("a"), index: 0 }])
  })

  test("skips entries whose tab is already open", () => {
    const stack = [
      { tab: sessionTab("a"), index: 0 },
      { tab: sessionTab("b"), index: 1 },
    ]

    const result = takeClosedTab(stack, [sessionTab("b")])

    expect(result.entry?.tab.sessionId).toBe("a")
    expect(result.stack).toEqual([])
  })

  test("lists closed tabs from newest to oldest and excludes open tabs", () => {
    const stack = [
      { tab: sessionTab("a"), index: 0 },
      { tab: sessionTab("b"), index: 1 },
      { tab: sessionTab("c"), index: 2 },
    ]

    expect(listClosedTabs(stack, [sessionTab("b")]).map((entry) => entry.tab.sessionId)).toEqual(["c", "a"])
  })

  test("deduplicates previously stored close records", () => {
    const stack = [
      { tab: sessionTab("a"), index: 0 },
      { tab: sessionTab("b"), index: 1 },
      { tab: sessionTab("a"), index: 2 },
    ]

    expect(listClosedTabs(stack, []).map((entry) => [entry.tab.sessionId, entry.index])).toEqual([
      ["a", 2],
      ["b", 1],
    ])
  })

  test("takes a selected closed tab without removing newer entries", () => {
    const stack = [
      { tab: sessionTab("a"), index: 0 },
      { tab: sessionTab("b"), index: 1 },
      { tab: sessionTab("c"), index: 2 },
    ]

    const result = takeClosedTab(stack, [], sessionTab("a"))

    expect(result.entry?.tab.sessionId).toBe("a")
    expect(result.stack.map((entry) => entry.tab.sessionId)).toEqual(["b", "c"])
  })

  test("returns no entry when everything is open or empty", () => {
    expect(takeClosedTab([], []).entry).toBeUndefined()

    const result = takeClosedTab([{ tab: sessionTab("a"), index: 0 }], [sessionTab("a")])
    expect(result.entry).toBeUndefined()
    expect(result.stack).toEqual([])
  })

  test("purges removed sessions", () => {
    const stack = [
      { tab: sessionTab("a"), index: 0 },
      { tab: sessionTab("b"), index: 1 },
    ]

    expect(removeClosedTabs(stack, server, ["a"])).toEqual([{ tab: sessionTab("b"), index: 1 }])
  })

  test("does not navigate when a background tab closes", () => {
    const tabs = [sessionTab("a"), sessionTab("b"), sessionTab("c")]

    expect(nextTabAfterClose(tabs, 1, false)).toBeUndefined()
    expect(nextTabAfterClose(tabs, 1, true)).toEqual(sessionTab("c"))
    expect(nextTabAfterClose([sessionTab("a")], 0, true)).toBeNull()
  })

  test("skips hidden servers when reopening closed tabs or picking the next tab after close", () => {
    const hiddenServer = ServerConnection.Key.make("https://hidden.example.test")
    const hiddenTab = (sessionId: string): SessionTab => ({ type: "session", server: hiddenServer, sessionId })
    const skipHidden = (entry: { tab: SessionTab }) => entry.tab.server === hiddenServer

    const stack = [
      { tab: sessionTab("a"), index: 0, closed: 10 },
      { tab: hiddenTab("h1"), index: 1, closed: 20 },
    ]

    const result = takeClosedTab(stack, [], undefined, skipHidden)
    expect(result.entry?.tab).toEqual(sessionTab("a"))
    // The hidden server's closed tab stays in the stack so unhiding restores it.
    expect(result.stack.map((entry) => entry.tab)).toEqual([hiddenTab("h1")])

    const tabs = [sessionTab("a"), sessionTab("b"), hiddenTab("h1")]
    expect(nextTabAfterClose(tabs, 1, true, (tab) => tab.server === hiddenServer)).toEqual(sessionTab("a"))
    expect(
      nextTabAfterClose([sessionTab("a"), hiddenTab("h1")], 0, true, (tab) => tab.server === hiddenServer),
    ).toBeNull()
  })
})
