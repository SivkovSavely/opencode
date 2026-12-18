import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionTab, Tab } from "../src/context/tabs"
import { createTabGroupStatus } from "../src/pages/layout/session-tab-status"

const a: SessionTab = { type: "session", server: "a" as SessionTab["server"], sessionId: "same" }
const b = { ...a, server: "b" as SessionTab["server"] }

test("only idle unseen completions count, including after restart, pending requests and reads", () => {
  createRoot((dispose) => {
    const [state, set] = createStore({ exists: false, busy: false, pending: "", unseen: ["error"] })
    const group = createTabGroupStatus(
      () => [a],
      () =>
        state.exists
          ? {
              working: state.busy,
              pending: !!state.pending,
              unseen: () => state.unseen.map((type) => ({ type })),
            }
          : undefined,
    )
    const flags = () => [group.working(), group.unread()]
    set("exists", true)
    expect(flags()).toEqual([false, false])
    set("unseen", ["error", "turn-complete"])
    expect(flags()).toEqual([false, true])
    set("busy", true)
    expect(flags()).toEqual([true, false])
    set("pending", "question")
    expect(flags()).toEqual([false, false])
    set({ busy: false, pending: "permission" })
    expect(flags()).toEqual([false, false])
    set("pending", "")
    expect(flags()).toEqual([false, true])
    set("exists", false)
    expect(flags()).toEqual([false, false])
    set("exists", true)
    set("unseen", [])
    expect(flags()).toEqual([false, false])
    dispose()
  })
})

test("moves isolate equal IDs on different servers and ignore unavailable sessions and drafts", () => {
  createRoot((dispose) => {
    const [tabs, move] = createSignal<Tab[]>([a, b])
    const group = createTabGroupStatus(tabs, (tab) =>
      tab.sessionId === "same"
        ? {
            working: tab.server === a.server,
            pending: false,
            unseen: () => [{ type: "turn-complete" }],
          }
        : undefined,
    )
    const flags = () => [group.working(), group.unread()]
    expect(flags()).toEqual([true, true])
    move([b])
    expect(flags()).toEqual([false, true])
    move([a])
    expect(flags()).toEqual([true, false])
    move([
      { ...a, sessionId: "missing" },
      { type: "draft", draftID: "same", directory: "/", server: a.server },
    ])
    expect(flags()).toEqual([false, false])
    move([])
    expect(flags()).toEqual([false, false])
    dispose()
  })
})
