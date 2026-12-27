import { expect, spyOn, test } from "bun:test"
import type { Message, Part, UserMessage } from "@opencode-ai/sdk/v2"
import { MemoryRouter, Route, createMemoryHistory, useLocation, useNavigate } from "@solidjs/router"
import { createSignal } from "solid-js"
import { createComponent, render } from "solid-js/web"
import { jumpToLatestVisible, useSessionHashScroll } from "../src/pages/session/use-session-hash-scroll"
import { createAutoScroll } from "../../ui/src/hooks/create-auto-scroll"

const user = (id: string) => ({ id, role: "user" }) as UserMessage
const search = (id: string) => `#search:${encodeURIComponent(JSON.stringify({ messageID: id }))}`
const searchPart = (id: string, partID: string) =>
  `#search:${encodeURIComponent(JSON.stringify({ messageID: id, partID }))}`
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

test("jump to latest remains available while follow is paused at the bottom of an overflowing timeline", () => {
  expect(jumpToLatestVisible({ overflow: true, jump: false }, true)).toBe(true)
  expect(jumpToLatestVisible({ overflow: true, jump: false }, false)).toBe(false)
  expect(jumpToLatestVisible({ overflow: true, jump: true }, false)).toBe(true)
  expect(jumpToLatestVisible({ overflow: false, jump: false }, true)).toBe(false)
})

function setup(hash: string, initial: UserMessage[], more = false, initialScroller = true) {
  const [messages, setMessages] = createSignal<Message[]>(initial)
  const [parts, setParts] = createSignal<Part[]>([])
  const [pending, setPending] = createSignal<string | undefined>()
  const [active, setActive] = createSignal<string | undefined>()
  const [session, setSession] = createSignal("a")
  const [scrollerReady, setScrollerReady] = createSignal(initialScroller)
  const [messagesReady, setMessagesReady] = createSignal(true)
  const [following, setFollowing] = createSignal(true)
  const history = createMemoryHistory()
  const requests: { resolve: () => void }[] = []
  const scrolls: number[] = []
  const purposes: string[] = []
  let bottoms = 0
  let version = 0
  let attachments = 0
  const host = document.createElement("div")
  let scroller = document.createElement("div")
  scroller.scrollTo = (options) => scrolls.push((options as ScrollToOptions).top ?? 0)
  document.body.append(host, scroller)
  history.set({ value: `/${hash}`, replace: true, scroll: false })
  let clear = () => {}
  let replace = (_hash: string) => {}
  let currentHash = () => ""
  const Page = () => {
    const navigate = useNavigate()
    const location = useLocation()
    replace = (hash) => navigate(`/${hash}`, { replace: true, scroll: false })
    currentHash = () => location.hash
    const hook = useSessionHashScroll({
      sessionKey: session,
      sessionID: session,
      messagesReady,
      visibleUserMessages: () => messages().filter((message): message is UserMessage => message.role === "user"),
      messages,
      parts,
      userMessageForTarget: (target) =>
        messages().find(
          (message): message is UserMessage => message.id === target.messageID && message.role === "user",
        ),
      historyMore: () => more,
      historyLoading: () => false,
      loadMore: () => new Promise<void>((resolve) => requests.push({ resolve })),
      currentMessageId: active,
      pendingMessage: pending,
      setPendingMessage: setPending,
      setActiveMessage: (message) => setActive(message?.id),
      autoScroll: {
        pause: () => {
          version++
          setFollowing(false)
        },
        userIntentVersion: Object.assign(() => (scrollerReady(), version), { input: () => version - attachments }),
        writeScroll: (purpose: "correction" | "navigation" | "bottom", write: () => void, expected = version) => {
          if (expected !== version || !scrollerReady()) return false
          purposes.push(purpose)
          if (purpose === "navigation") {
            version++
            setFollowing(false)
          }
          write()
          return true
        },
        forceScrollToBottom: () => {
          bottoms++
          setFollowing(true)
        },
      },
      scroller: () => (scrollerReady() ? scroller : undefined),
      anchor: (id) => `message-${id}`,
      scheduleScrollState: () => {},
      consumePendingMessage: () => undefined,
    })
    clear = hook.clearMessageHash
    return document.createElement("div")
  }
  const dispose = render(
    () =>
      createComponent(MemoryRouter, {
        history,
        get children() {
          return createComponent(Route, { path: "/", component: Page })
        },
      }),
    host,
  )
  const element = (id: string) => {
    const el = document.createElement("div")
    el.dataset.searchMessageId = id
    scroller.append(el)
    return el
  }
  return {
    setMessages,
    setPending,
    setParts,
    setSession,
    setScrollerReady: (ready: boolean) => {
      if (ready !== scrollerReady()) {
        version++
        attachments++
      }
      setScrollerReady(ready)
    },
    replaceScroller: () => {
      scroller.remove()
      version++
      attachments++
      setScrollerReady(false)
      scroller = document.createElement("div")
      scroller.scrollTo = (options) => scrolls.push((options as ScrollToOptions).top ?? 0)
      document.body.append(scroller)
      version++
      attachments++
      setScrollerReady(true)
    },
    setMessagesReady,
    requests,
    scrolls,
    purposes,
    bottoms: () => bottoms,
    following,
    pause: () => {
      version++
      setFollowing(false)
    },
    sameMillisecondIntent: () => {
      version++
      setFollowing(false)
    },
    pauseBeforeScroll: () => {
      version++
      setFollowing(false)
    },
    markGesture: () => {
      version++
    },
    resume: () => setFollowing(true),
    replace: (hash: string) => replace(hash),
    hash: () => currentHash(),
    clear: () => clear(),
    get scroller() {
      return scroller
    },
    element,
    dispose: () => {
      dispose()
      host.remove()
      scroller.remove()
    },
  }
}

test("a hashless switch waits for its viewport and follows only once", async () => {
  const app = setup("", [user("a")], false, false)
  try {
    await frame()
    expect(app.bottoms()).toBe(0)
    app.setScrollerReady(true)
    await frame()
    expect(app.bottoms()).toBe(1)
    app.replaceScroller()
    await frame()
    expect(app.bottoms()).toBe(1)
  } finally {
    app.dispose()
  }
})

test("a pending switch follows the replacement viewport unless the user intervenes", async () => {
  const app = setup("", [user("a")])
  try {
    app.replaceScroller()
    await frame()
    expect(app.bottoms()).toBe(1)
    app.setSession("b")
    app.pause()
    app.replaceScroller()
    await frame()
    expect(app.bottoms()).toBe(1)
    expect(app.following()).toBe(false)
  } finally {
    app.dispose()
  }
})

test("new messages do not force the timeline to bottom without a hash", async () => {
  const app = setup("", [user("a")])
  try {
    await frame()
    const before = app.bottoms()
    expect(before).toBe(1)
    app.setMessages([user("a"), user("b")])
    await frame()
    expect(app.bottoms()).toBe(before)
  } finally {
    app.dispose()
  }
})

test("an initial empty-hash frame does not override a newer manual pause", async () => {
  const app = setup("", [user("a")])
  try {
    app.pause()
    await frame()
    expect(app.following()).toBe(false)
    expect(app.bottoms()).toBe(0)
  } finally {
    app.dispose()
  }
})

test("an initial empty-hash frame respects a pause before its scroll event", async () => {
  const app = setup("", [user("a")])
  try {
    app.pauseBeforeScroll()
    await frame()
    expect(app.following()).toBe(false)
    expect(app.bottoms()).toBe(0)
  } finally {
    app.dispose()
  }
})

test("a new scroll gesture cancels an empty-hash frame even when already paused", async () => {
  const app = setup("", [user("a")])
  try {
    app.pause()
    app.setSession("b")
    app.markGesture()
    await frame()
    expect(app.following()).toBe(false)
    expect(app.bottoms()).toBe(0)
  } finally {
    app.dispose()
  }
})

test("two intents in the same millisecond cancel a queued empty-hash frame before scroll delivery", async () => {
  const app = setup("", [user("a")])
  try {
    app.pause()
    app.setSession("b")
    app.sameMillisecondIntent()
    await frame()
    expect(app.following()).toBe(false)
    expect(app.bottoms()).toBe(0)
  } finally {
    app.dispose()
  }
})

test("real same-millisecond wheel intents cancel a queued session navigation", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1234)
  const host = document.createElement("div")
  const scroller = document.createElement("div")
  Object.defineProperties(scroller, {
    scrollHeight: { value: 1000 },
    clientHeight: { value: 400 },
    scrollTop: { value: 300, writable: true },
  })
  document.body.append(host, scroller)
  const [session, setSession] = createSignal("a")
  let auto!: ReturnType<typeof createAutoScroll>
  let bottoms = 0
  const Page = () => {
    auto = createAutoScroll({ working: () => true })
    auto.scrollRef(scroller)
    useSessionHashScroll({
      sessionKey: session,
      sessionID: session,
      messagesReady: () => true,
      visibleUserMessages: () => [],
      historyMore: () => false,
      historyLoading: () => false,
      loadMore: async () => {},
      currentMessageId: () => undefined,
      pendingMessage: () => undefined,
      setPendingMessage: () => {},
      setActiveMessage: () => {},
      autoScroll: {
        ...auto,
        forceScrollToBottom: () => {
          bottoms++
          auto.resume()
        },
      },
      scroller: () => scroller,
      anchor: (id) => id,
      scheduleScrollState: () => {},
      consumePendingMessage: () => undefined,
    })
    return document.createElement("div")
  }
  const dispose = render(
    () =>
      createComponent(MemoryRouter, {
        get children() {
          return createComponent(Route, { path: "/", component: Page })
        },
      }),
    host,
  )
  try {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true }))
    setSession("b")
    const before = auto.userIntentVersion()
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true }))
    expect(auto.userIntentVersion()).toBe(before + 1)
    await frame()
    expect(auto.userScrolled()).toBe(true)
    expect(bottoms).toBe(0)
  } finally {
    dispose()
    host.remove()
    scroller.remove()
    clock.mockRestore()
  }
})

for (const command of ["resume", "forceScrollToBottom"] as const)
  for (const deferred of [false, true])
    test(`${command} at the bottom supersedes ${deferred ? "a deferred seek" : "queued search navigation"}`, async () => {
      const host = document.createElement("div")
      const scroller = document.createElement("div")
      Object.defineProperties(scroller, {
        scrollHeight: { value: 1000 },
        clientHeight: { value: 400 },
        scrollTop: { value: 600, writable: true },
      })
      let scrolls = 0
      scroller.scrollTo = () => scrolls++
      const target = document.createElement("div")
      target.dataset.searchMessageId = "a"
      if (!deferred) scroller.append(target)
      document.body.append(host, scroller)
      const history = createMemoryHistory()
      history.set({ value: `/${search("a")}`, replace: true, scroll: false })
      let auto!: ReturnType<typeof createAutoScroll>
      const Page = () => {
        auto = createAutoScroll({ working: () => true })
        auto.scrollRef(scroller)
        useSessionHashScroll({
          sessionKey: () => "a",
          sessionID: () => "a",
          messagesReady: () => true,
          visibleUserMessages: () => [user("a")],
          messages: () => [user("a")],
          userMessageForTarget: () => user("a"),
          historyMore: () => false,
          historyLoading: () => false,
          loadMore: async () => {},
          currentMessageId: () => undefined,
          pendingMessage: () => undefined,
          setPendingMessage: () => {},
          setActiveMessage: () => {},
          autoScroll: auto,
          scroller: () => scroller,
          anchor: (id) => id,
          scheduleScrollState: () => {},
          consumePendingMessage: () => undefined,
        })
        return document.createElement("div")
      }
      const dispose = render(
        () =>
          createComponent(MemoryRouter, {
            history,
            get children() {
              return createComponent(Route, { path: "/", component: Page })
            },
          }),
        host,
      )
      try {
        if (deferred) {
          await frame()
          expect(auto.userScrolled()).toBe(true)
        }
        const before = auto.userIntentVersion()
        auto[command]()
        expect(auto.userIntentVersion()).toBeGreaterThan(before)
        if (deferred) scroller.append(target)
        await frame()
        expect(target.classList.contains("timeline-search-target")).toBe(false)
        expect(scrolls).toBe(0)
        expect(auto.userScrolled()).toBe(false)
      } finally {
        dispose()
        host.remove()
        scroller.remove()
      }
    })

test("a search target arriving after a newer user intent does not navigate", async () => {
  const app = setup(search("a"), [], true)
  try {
    const a = app.element("a")
    await frame()
    app.sameMillisecondIntent()
    app.setMessages([user("a")])
    app.requests[0]!.resolve()
    await Promise.resolve()
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(false)
    expect(app.scrolls).toHaveLength(0)
  } finally {
    app.dispose()
  }
})

test("an explicit repeat after a stale search loads its target", async () => {
  const app = setup(search("a"), [], true)
  try {
    const a = app.element("a")
    app.sameMillisecondIntent()
    app.setMessages([user("a")])
    app.requests[0]!.resolve()
    await Promise.resolve()
    await frame()
    expect(app.scrolls).toHaveLength(0)
    window.dispatchEvent(new Event("opencode:repeat-search-navigation"))
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(true)
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("an empty-hash navigation does not resume after an interaction while messages load", async () => {
  const app = setup("", [user("a")])
  try {
    app.setMessagesReady(false)
    app.sameMillisecondIntent()
    app.setMessagesReady(true)
    await frame()
    expect(app.bottoms()).toBe(0)
  } finally {
    app.dispose()
  }
})

test("a pending search rebinds after a viewport replacement", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    const a = app.element("a")
    app.setScrollerReady(false)
    app.setScrollerReady(true)
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(true)
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("a new session still follows when the previous session was paused", async () => {
  const app = setup("", [user("a")])
  try {
    app.pause()
    app.setSession("b")
    await frame()
    expect(app.following()).toBe(true)
    expect(app.bottoms()).toBe(1)
  } finally {
    app.dispose()
  }
})

test("a new interaction after switching sessions cancels that session's initial follow", async () => {
  const app = setup("", [user("a")])
  try {
    app.pause()
    app.setSession("b")
    app.pause()
    await frame()
    expect(app.following()).toBe(false)
    expect(app.bottoms()).toBe(0)
  } finally {
    app.dispose()
  }
})

test("a newer pause cancels a queued search target", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    const a = app.element("a")
    app.pause()
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(false)
    expect(app.scrolls).toHaveLength(0)
  } finally {
    app.dispose()
  }
})

test("new messages do not reapply a completed search navigation", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.element("a")
    await frame()
    expect(app.scrolls).toHaveLength(1)
    app.setMessages([user("a"), user("b")])
    await frame()
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("a completed search is not reapplied after a viewport remount", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.element("a")
    await frame()
    expect(app.scrolls).toHaveLength(1)
    app.setScrollerReady(false)
    app.setScrollerReady(true)
    await frame()
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("hash navigation and empty-hash navigation use their respective scroll purposes", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.element("a")
    await frame()
    expect(app.purposes).toEqual(["navigation"])
    app.replace("")
    await Promise.resolve()
    await frame()
    expect(app.purposes).toEqual(["navigation", "bottom"])
  } finally {
    app.dispose()
  }
})

test("replacing a search before its frame applies only the new target", async () => {
  const app = setup(search("a"), [user("a"), user("b")])
  try {
    const a = app.element("a")
    const b = app.element("b")
    app.replace(search("b"))
    await Promise.resolve()
    expect(app.hash()).toBe(search("b"))
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(false)
    expect(b.classList.contains("timeline-search-target")).toBe(true)
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("a cleared search is not restored when its history request finishes", async () => {
  const app = setup(search("a"), [], true)
  try {
    const a = app.element("a")
    expect(app.requests).toHaveLength(1)
    app.clear()
    app.setMessages([user("a")])
    app.requests[0]!.resolve()
    await Promise.resolve()
    await frame()
    expect(app.hash()).toBe("")
    expect(a.classList.contains("timeline-search-target")).toBe(false)
    expect(app.scrolls).toHaveLength(0)
  } finally {
    app.dispose()
  }
})

test("clearing a search does not resume following after a newer manual pause", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.element("a")
    await frame()
    expect(app.following()).toBe(false)
    app.resume()
    app.clear()
    await Promise.resolve()
    expect(app.hash()).toBe("")
    app.pause()
    await frame()
    expect(app.following()).toBe(false)
    expect(app.bottoms()).toBe(0)
  } finally {
    app.dispose()
  }
})

test("clearing a hash while messages are unready does not resume when they become ready", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.setMessagesReady(false)
    app.clear()
    await Promise.resolve()
    app.setMessagesReady(true)
    await frame()
    expect(app.hash()).toBe("")
    expect(app.bottoms()).toBe(0)
  } finally {
    app.dispose()
  }
})

test("an empty hash in another session still navigates to the bottom after clearing", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.clear()
    await Promise.resolve()
    await frame()
    app.setSession("b")
    await frame()
    expect(app.bottoms()).toBe(1)
  } finally {
    app.dispose()
  }
})

test("an external navigation to an empty hash still navigates to the bottom", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.replace("")
    await Promise.resolve()
    await frame()
    expect(app.bottoms()).toBe(1)
  } finally {
    app.dispose()
  }
})

test("a later external empty-hash navigation is not suppressed by an earlier clear", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.clear()
    await Promise.resolve()
    await frame()
    expect(app.bottoms()).toBe(0)
    app.replace(search("a"))
    await Promise.resolve()
    await frame()
    app.replace("")
    await Promise.resolve()
    await frame()
    expect(app.bottoms()).toBe(1)
  } finally {
    app.dispose()
  }
})

test("a search applies after its target is loaded from history", async () => {
  const app = setup(search("a"), [], true)
  try {
    const a = app.element("a")
    expect(app.requests).toHaveLength(1)
    app.setMessages([user("a")])
    app.requests[0]!.resolve()
    await Promise.resolve()
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(true)
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("a pending search survives a viewport remount while history loads", async () => {
  const app = setup(search("a"), [], true)
  try {
    expect(app.requests).toHaveLength(1)
    app.setScrollerReady(false)
    app.setScrollerReady(true)
    const a = app.element("a")
    app.setMessages([user("a")])
    app.requests[0]!.resolve()
    await Promise.resolve()
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(true)
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("an input while detached supersedes a pending search after remount", async () => {
  const app = setup(search("a"), [], true)
  try {
    app.setScrollerReady(false)
    app.pause()
    app.setScrollerReady(true)
    const a = app.element("a")
    app.setMessages([user("a")])
    app.requests[0]!.resolve()
    await Promise.resolve()
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(false)
    expect(app.scrolls).toHaveLength(0)
  } finally {
    app.dispose()
  }
})

for (const pause of [false, true])
  test(`real viewport remount ${pause ? "respects detached input" : "retries against the new root"}`, async () => {
    const host = document.createElement("div")
    const oldRoot = document.createElement("div")
    const newRoot = document.createElement("div")
    const oldTarget = document.createElement("div")
    const newTarget = document.createElement("div")
    oldTarget.dataset.searchMessageId = "a"
    newTarget.dataset.searchMessageId = "a"
    oldRoot.append(oldTarget)
    newRoot.append(newTarget)
    document.body.append(host, oldRoot, newRoot)
    let oldScrolls = 0
    let newScrolls = 0
    oldRoot.scrollTo = () => oldScrolls++
    newRoot.scrollTo = () => newScrolls++
    const history = createMemoryHistory()
    history.set({ value: `/${search("a")}`, replace: true, scroll: false })
    let root: HTMLDivElement | undefined = oldRoot
    let auto!: ReturnType<typeof createAutoScroll>
    const Page = () => {
      auto = createAutoScroll({ working: () => true })
      auto.scrollRef(root)
      useSessionHashScroll({
        sessionKey: () => "a", sessionID: () => "a", messagesReady: () => true,
        visibleUserMessages: () => [user("a")], messages: () => [user("a")],
        userMessageForTarget: () => user("a"), historyMore: () => false, historyLoading: () => false,
        loadMore: async () => {}, currentMessageId: () => undefined, pendingMessage: () => undefined,
        setPendingMessage: () => {}, setActiveMessage: () => {}, autoScroll: auto,
        scroller: () => root, anchor: (id) => id, scheduleScrollState: () => {}, consumePendingMessage: () => undefined,
      })
      return document.createElement("div")
    }
    const dispose = render(() => createComponent(MemoryRouter, {
      history,
      get children() { return createComponent(Route, { path: "/", component: Page }) },
    }), host)
    try {
      root = undefined
      auto.scrollRef(undefined)
      if (pause) auto.pause()
      root = newRoot
      auto.scrollRef(newRoot)
      await frame()
      expect(oldScrolls).toBe(0)
      expect(oldTarget.classList.contains("timeline-search-target")).toBe(false)
      expect(newScrolls).toBe(pause ? 0 : 1)
      expect(newTarget.classList.contains("timeline-search-target")).toBe(!pause)
    } finally {
      dispose()
      host.remove()
      oldRoot.remove()
      newRoot.remove()
    }
  })

test("a cleared search cancels its queued seek for a not-yet-rendered target", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    await frame()
    app.clear()
    await Promise.resolve()
    const a = app.element("a")
    await frame()
    expect(app.hash()).toBe("")
    expect(a.classList.contains("timeline-search-target")).toBe(false)
    expect(app.scrolls).toHaveLength(0)
  } finally {
    app.dispose()
  }
})

test("a search applies after its target part loads", async () => {
  const app = setup(searchPart("a", "p"), [user("a")])
  try {
    const el = document.createElement("div")
    el.dataset.timelineMessageId = "a"
    el.dataset.timelinePartId = "p"
    app.scroller.append(el)
    try {
      await frame()
      expect(app.scrolls).toHaveLength(0)
      app.setParts([{ id: "p" } as Part])
      await frame()
      expect(el.classList.contains("timeline-search-target")).toBe(true)
      expect(app.scrolls).toHaveLength(1)
    } finally {
      el.remove()
    }
  } finally {
    app.dispose()
  }
})

test("an explicit repeat reapplies the search once without reapplying on later updates", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.element("a")
    await frame()
    expect(app.scrolls).toHaveLength(1)
    window.dispatchEvent(new Event("opencode:repeat-search-navigation"))
    await frame()
    expect(app.scrolls).toHaveLength(2)
    app.setMessages([user("a"), user("b")])
    await frame()
    expect(app.scrolls).toHaveLength(2)
  } finally {
    app.dispose()
  }
})

test("a completed part search is not reapplied when parts update", async () => {
  const app = setup(searchPart("a", "p"), [user("a")])
  try {
    const el = document.createElement("div")
    el.dataset.timelineMessageId = "a"
    el.dataset.timelinePartId = "p"
    app.scroller.append(el)
    try {
      app.setParts([{ id: "p" } as Part])
      await frame()
      expect(app.scrolls).toHaveLength(1)
      app.setParts([{ id: "p" } as Part, { id: "other" } as Part])
      await frame()
      expect(app.scrolls).toHaveLength(1)
    } finally {
      el.remove()
    }
  } finally {
    app.dispose()
  }
})

test("a search keeps seeking until its target is rendered", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    await frame()
    expect(app.scrolls).toHaveLength(0)
    const a = app.element("a")
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(true)
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("a newer intent cancels a search seek before its target renders", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    await frame()
    app.sameMillisecondIntent()
    const a = app.element("a")
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(false)
    expect(app.scrolls).toHaveLength(0)
  } finally {
    app.dispose()
  }
})

test("a still-pending search retries after a later message update", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    for (let i = 0; i < 35; i++) await frame()
    const a = app.element("a")
    app.setMessages([user("a"), user("b")])
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(true)
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("switching sessions cancels a queued search seek", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    await frame()
    app.setMessages([])
    app.setSession("b")
    const a = app.element("a")
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(false)
    expect(app.scrolls).toHaveLength(0)
  } finally {
    app.dispose()
  }
})

test("an ordinary message hash scrolls once its message is loaded", async () => {
  const app = setup("#message-a", [], true)
  try {
    const el = document.createElement("div")
    el.id = "message-a"
    app.scroller.append(el)
    try {
      expect(app.requests).toHaveLength(1)
      app.setMessages([user("a")])
      app.requests[0]!.resolve()
      await frame()
      expect(app.scrolls).toHaveLength(1)
    } finally {
      el.remove()
    }
  } finally {
    app.dispose()
  }
})

for (const state of ["pending", "intent", "session", "complete"] as const)
  test(`ordinary message navigation across remount: ${state}`, async () => {
    const app = setup("#message-a", state === "complete" ? [user("a")] : [], true)
    try {
      if (state === "complete") {
        const target = document.createElement("div")
        target.id = "message-a"
        app.scroller.append(target)
        await frame()
        expect(app.scrolls).toHaveLength(1)
      } else {
        expect(app.requests).toHaveLength(1)
        await frame()
      }
      app.replaceScroller()
      if (state === "intent") app.pause()
      if (state === "session") {
        app.setMessagesReady(false)
        app.setSession("b")
      }
      const target = document.createElement("div")
      target.id = "message-a"
      app.scroller.append(target)
      app.setMessages([user("a")])
      if (state === "complete") {
        app.setMessagesReady(false)
        app.setMessagesReady(true)
      }
      if (state !== "complete") app.requests[0]!.resolve()
      await frame()
      await frame()
      expect(app.scrolls).toHaveLength(state === "pending" || state === "complete" ? 1 : 0)
    } finally {
      app.dispose()
    }
  })

test("a pending message survives a viewport remount while history loads", async () => {
  const app = setup("", [], true)
  try {
    await frame()
    app.setPending("a")
    expect(app.requests).toHaveLength(1)
    app.replaceScroller()
    const target = document.createElement("div")
    target.id = "message-a"
    app.scroller.append(target)
    app.setMessages([user("a")])
    app.requests[0]!.resolve()
    await frame()
    await frame()
    expect(app.scrolls).toHaveLength(1)
    expect(app.hash()).toBe("#message-a")
  } finally {
    app.dispose()
  }
})

for (const delayed of [false, true])
  test(`ordinary navigation uses the replacement viewport with ${delayed ? "a delayed target" : "duplicate IDs"}`, async () => {
    const app = setup("#message-a", [], true)
    const oldRoot = app.scroller
    try {
      const oldTarget = document.createElement("div")
      oldTarget.id = "message-a"
      oldTarget.getBoundingClientRect = () => ({ top: 100 }) as DOMRect
      oldRoot.append(oldTarget)
      await frame()
      app.replaceScroller()
      document.body.insertBefore(oldRoot, app.scroller)
      const target = document.createElement("div")
      target.id = "message-a"
      target.getBoundingClientRect = () => ({ top: 250 }) as DOMRect
      if (!delayed) app.scroller.append(target)
      app.setMessages([user("a")])
      app.requests[0]!.resolve()
      await frame()
      if (delayed) {
        expect(app.scrolls).toEqual([])
        app.scroller.append(target)
        await frame()
      }
      expect(app.scrolls).toEqual([250])
    } finally {
      oldRoot.remove()
      app.dispose()
    }
  })

test("a pending message scrolls after its message loads", async () => {
  const app = setup("", [], true)
  try {
    const el = document.createElement("div")
    el.id = "message-a"
    app.scroller.append(el)
    try {
      await frame()
      app.setPending("a")
      expect(app.requests).toHaveLength(1)
      app.setMessages([user("a")])
      app.requests[0]!.resolve()
      await frame()
      expect(app.scrolls).toHaveLength(1)
      await Promise.resolve()
      expect(app.hash()).toBe("#message-a")
    } finally {
      el.remove()
    }
  } finally {
    app.dispose()
  }
})

test("a completed search stays complete if target data disappears and returns", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.element("a")
    await frame()
    expect(app.scrolls).toHaveLength(1)
    app.setMessages([])
    await frame()
    app.setMessages([user("a")])
    await frame()
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("repeating a search before its target loads still reveals it when ready", async () => {
  const app = setup(search("a"), [], true)
  try {
    const a = app.element("a")
    window.dispatchEvent(new Event("opencode:repeat-search-navigation"))
    await frame()
    expect(app.scrolls).toHaveLength(0)
    app.setMessages([user("a")])
    app.requests[0]!.resolve()
    await Promise.resolve()
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(true)
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})

test("repeating a completed search while messages are unready reapplies it when ready", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.element("a")
    await frame()
    expect(app.scrolls).toHaveLength(1)
    app.setMessagesReady(false)
    window.dispatchEvent(new Event("opencode:repeat-search-navigation"))
    app.setMessagesReady(true)
    await frame()
    expect(app.scrolls).toHaveLength(2)
  } finally {
    app.dispose()
  }
})

test("the same search is applied again after switching sessions", async () => {
  const app = setup(search("a"), [user("a")])
  try {
    app.element("a")
    await frame()
    app.setSession("b")
    await frame()
    app.setSession("a")
    await frame()
    expect(app.scrolls).toHaveLength(3)
  } finally {
    app.dispose()
  }
})

test("a search keeps seeking if its scroller is not ready yet", async () => {
  const app = setup(search("a"), [user("a")], false, false)
  try {
    const a = app.element("a")
    await frame()
    expect(app.scrolls).toHaveLength(0)
    app.setScrollerReady(true)
    await frame()
    expect(a.classList.contains("timeline-search-target")).toBe(true)
    expect(app.scrolls).toHaveLength(1)
  } finally {
    app.dispose()
  }
})
