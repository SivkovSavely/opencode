import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { Session } from "@opencode-ai/sdk/v2"
import { createSessionTabState } from "../src/components/titlebar-tab-session"

test("restored tabs remain selectable without loading sessions or messages and follow activation", () => {
  createRoot((dispose) => {
    const [loaded, setLoaded] = createSignal<Session>()
    const requests: string[] = []
    const cache = {
      peek: (id: string) => (loaded()?.id === id ? loaded() : undefined),
      resolve: (id: string) => requests.push(id),
      sync: (id: string) => requests.push(id),
    }
    const tabs = Array.from({ length: 67 }, (_, i) =>
      createSessionTabState(() => cache, () => String(i), () => undefined),
    )
    expect(tabs.every((tab) => tab.visible() && !tab.session())).toBe(true)
    setLoaded({ id: "3", title: "Live" } as Session)
    expect(tabs.flatMap((tab) => tab.session()?.title ?? [])).toEqual(["Live"])
    expect(requests).toEqual([])
    dispose()
  })
})

test("a persisted title keeps a tab visible while its server is unavailable", () => {
  createRoot((dispose) => {
    const tab = createSessionTabState(() => undefined, () => "3", () => "Saved")
    expect(tab.visible()).toBe(true)
    expect(tab.session()).toBeUndefined()
    dispose()
  })
})
