import type { Message, Part, UserMessage } from "@opencode-ai/sdk/v2"
import { useLocation, useNavigate } from "@solidjs/router"
import { createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js"
import { messageIdFromHash, searchMessageTargetFromHash, type SearchMessageTarget } from "./message-id-from-hash"

export const jumpToLatestVisible = (scroll: { overflow: boolean; jump: boolean }, paused: boolean) =>
  scroll.overflow && (scroll.jump || paused)

export const useSessionHashScroll = (input: {
  sessionKey: () => string
  sessionID: () => string | undefined
  messagesReady: () => boolean
  visibleUserMessages: () => UserMessage[]
  messages?: () => Message[]
  parts?: (messageID: string) => Part[]
  userMessageForTarget?: (target: SearchMessageTarget) => UserMessage | undefined
  historyMore: () => boolean
  historyLoading: () => boolean
  loadMore: (sessionID: string) => Promise<void>
  currentMessageId: () => string | undefined
  pendingMessage: () => string | undefined
  setPendingMessage: (value: string | undefined) => void
  setActiveMessage: (message: UserMessage | undefined) => void
  autoScroll: {
    pause: () => void
    forceScrollToBottom: () => void
    userIntentVersion?: (() => number) & { input?: () => number }
    writeScroll?: (purpose: "navigation" | "bottom", write: () => void, expected?: number) => boolean
  }
  scroller: () => HTMLDivElement | undefined
  anchor: (id: string) => string
  revealMessage?: (id: string) => void
  revealTarget?: (target: SearchMessageTarget) => void
  scheduleScrollState: (el: HTMLDivElement) => void
  consumePendingMessage: (key: string) => string | undefined
}) => {
  const visibleUserMessages = createMemo(() => input.visibleUserMessages())
  const messageById = createMemo(() => new Map(visibleUserMessages().map((m) => [m.id, m])))
  let pendingKey = ""
  let clearing = false
  let clearedSession: string | undefined
  let navigation = 0
  let searchNavigation: {
    hash: string
    sessionKey: string
    applied: boolean
    version: number
    input: number
    root?: HTMLDivElement
  } = { hash: "", sessionKey: "", applied: false, version: 0, input: 0 }
  const searchHistoryRequests = new Map<
    string,
    { count: number; attempts: number; inFlight: boolean; retry: boolean }
  >()
  const [historyRetry, setHistoryRetry] = createSignal(0)

  const location = useLocation()
  const navigate = useNavigate()
  const version = () => input.autoScroll.userIntentVersion?.() ?? 0
  const userInput = () => input.autoScroll.userIntentVersion?.input?.() ?? version()
  const valid = (generation: number, sessionKey: string) => {
    if (generation !== navigation || input.sessionKey() !== sessionKey) return false
    const root = input.scroller()
    const current = version()
    if (
      root &&
      (!searchNavigation.applied || input.pendingMessage()) &&
      userInput() === searchNavigation.input
    ) {
      searchNavigation.root = root
      searchNavigation.version = current
    }
    return current === searchNavigation.version && !!root && searchNavigation.root === root
  }
  const write = (purpose: "navigation" | "bottom", action: () => void) => {
    const target = searchNavigation
    const success = input.autoScroll.writeScroll
      ? input.autoScroll.writeScroll(purpose, action, target.version)
      : (action(), true)
    if (success && searchNavigation === target) {
      target.version = version()
      target.input = userInput()
    }
    return success
  }

  const frames = new Set<number>()
  let highlightTimer: number | undefined
  let highlightedElement: HTMLElement | undefined
  const queue = (fn: () => void) => {
    const id = requestAnimationFrame(() => {
      frames.delete(id)
      fn()
    })
    frames.add(id)
  }
  const cancel = () => {
    for (const id of frames) cancelAnimationFrame(id)
    frames.clear()
  }

  const clearMessageHash = () => {
    navigation++
    cancel()
    if (location.hash) {
      clearing = true
      clearedSession = input.sessionKey()
    }
    input.consumePendingMessage(input.sessionKey())
    if (input.pendingMessage()) input.setPendingMessage(undefined)
    if (!location.hash) return
    navigate(location.pathname + location.search, { replace: true })
  }

  const updateHash = (id: string) => {
    const hash = `#${input.anchor(id)}`
    if (location.hash === hash) return
    clearing = false
    if (searchNavigation.applied) searchNavigation.hash = hash
    navigate(location.pathname + location.search + hash, {
      replace: true,
    })
  }

  const scrollToElement = (el: HTMLElement, behavior: ScrollBehavior) => {
    const root = input.scroller()
    if (!root) return false

    const a = el.getBoundingClientRect()
    const b = root.getBoundingClientRect()
    const sticky = root.querySelector("[data-session-title]")
    const inset = sticky instanceof HTMLElement ? sticky.offsetHeight : 0
    const top = Math.max(0, a.top - b.top + root.scrollTop - inset)
    root.scrollTo({ top, behavior })
    return true
  }

  const seek = (id: string, behavior: ScrollBehavior, generation: number, sessionKey: string, left = 4): boolean => {
    if (!valid(generation, sessionKey)) return false
    let found = false
    write("navigation", () => {
      input.revealMessage?.(id)
      const el = input.scroller()?.querySelector<HTMLElement>(`#${CSS.escape(input.anchor(id))}`)
      if (el) found = scrollToElement(el, behavior)
    })
    if (found) {
      searchNavigation.applied = true
      return true
    }
    if (left <= 0) return false
    queue(() => {
      seek(id, behavior, generation, sessionKey, left - 1)
    })
    return false
  }

  const scrollToMessage = (message: UserMessage, behavior: ScrollBehavior = "smooth") => {
    cancel()
    searchNavigation.version = version()
    searchNavigation.input = userInput()
    searchNavigation.root = input.scroller()
    const generation = navigation
    const sessionKey = input.sessionKey()
    if (input.currentMessageId() !== message.id) input.setActiveMessage(message)

    if (seek(message.id, behavior, generation, sessionKey)) {
      updateHash(message.id)
      return
    }

    updateHash(message.id)
  }

  const seekSearchTarget = (
    target: SearchMessageTarget,
    behavior: ScrollBehavior,
    generation: number,
    sessionKey: string,
    left = 32,
  ) => {
    if (!valid(generation, sessionKey)) return
    const selector = target.partID
      ? `[data-timeline-message-id="${CSS.escape(target.messageID)}"][data-timeline-part-id="${CSS.escape(target.partID)}"]`
      : `[data-search-message-id="${CSS.escape(target.messageID)}"]`
    const result: { element?: HTMLElement } = {}
    write("navigation", () => {
      input.revealTarget?.(target)
      const element = input.scroller()?.querySelector<HTMLElement>(selector)
      if (element && scrollToElement(element, behavior)) result.element = element
    })
    if (result.element) {
      const element = result.element
      searchNavigation.applied = true
      highlightedElement?.classList.remove("timeline-search-target")
      if (highlightTimer !== undefined) window.clearTimeout(highlightTimer)
      highlightedElement = element
      element.classList.add("timeline-search-target")
      highlightTimer = window.setTimeout(() => {
        element.classList.remove("timeline-search-target")
        if (highlightedElement === element) highlightedElement = undefined
        highlightTimer = undefined
      }, 1800)
      return
    }
    if (left > 0) {
      queue(() => seekSearchTarget(target, behavior, generation, sessionKey, left - 1))
    }
  }

  const applySearchTarget = (
    target: SearchMessageTarget,
    behavior: ScrollBehavior,
    generation: number,
    sessionKey: string,
  ) => {
    const message = input.messages?.().find((item) => item.id === target.messageID)
    if (!message) return
    if (target.partID && !input.parts?.(target.messageID).some((part) => part.id === target.partID)) return
    const userMessage = input.userMessageForTarget?.(target)
    if (!userMessage) return
    if (!valid(generation, sessionKey)) return
    if (input.currentMessageId() !== userMessage.id) input.setActiveMessage(userMessage)
    seekSearchTarget(target, behavior, generation, sessionKey)
  }

  const applyHash = (behavior: ScrollBehavior, generation = navigation, sessionKey = input.sessionKey()) => {
    const hash = location.hash.slice(1)
    if (!hash) {
      if (!write("bottom", input.autoScroll.forceScrollToBottom)) return
      searchNavigation.applied = true
      const el = input.scroller()
      if (el) input.scheduleScrollState(el)
      return
    }

    const searchTarget = searchMessageTargetFromHash(hash)
    if (messageIdFromHash(hash) && searchNavigation.applied) return
    if (searchTarget) {
      applySearchTarget(searchTarget, behavior, generation, sessionKey)
      return
    }

    const messageId = messageIdFromHash(hash)
    if (messageId) {
      const msg = messageById().get(messageId)
      if (msg) {
        scrollToMessage(msg, behavior)
        return
      }
      write("navigation", () => {})
      return
    }

    const target = document.getElementById(hash)
    if (target) {
      write("navigation", () => scrollToElement(target, behavior))
      return
    }

    if (!write("bottom", input.autoScroll.forceScrollToBottom)) return
    const el = input.scroller()
    if (el) input.scheduleScrollState(el)
  }

  createEffect(() => {
    const hash = location.hash
    const sessionKey = input.sessionKey()
    if (hash !== searchNavigation.hash || sessionKey !== searchNavigation.sessionKey) {
      navigation++
      if (hash || sessionKey !== searchNavigation.sessionKey) {
        clearedSession = undefined
        clearing = false
      }
      searchNavigation = {
        hash,
        sessionKey,
        applied: false,
        version: untrack(version),
        input: untrack(userInput),
        root: untrack(input.scroller),
      }
    }
    const generation = navigation
    cancel()
    if (!hash) clearing = false
    // Clearing an anchor is not a request to resume following the timeline.
    if (!hash && clearedSession === sessionKey) return
    if (clearing) return
    if (!input.sessionID() || !input.messagesReady()) return
    if (!hash) {
      if (searchNavigation.applied || untrack(input.pendingMessage)) return
      // Registration can happen after the first frame, or replace a suspended viewport.
      version()
    }
    const searchTarget = searchMessageTargetFromHash(hash)
    if (searchTarget) {
      // Keep tracking target updates until the seek succeeds; an explicit retry rearms it.
      historyRetry()
      if (searchNavigation.applied) return
      version()
      input.parts?.(searchTarget.messageID)
      input.messages?.()
    }
    queue(() => {
      if (!valid(generation, sessionKey) || location.hash !== hash || !input.messagesReady()) return
      applyHash("auto", generation, sessionKey)
    })
  })

  createEffect(() => {
    if (!input.sessionID() || !input.messagesReady()) return

    visibleUserMessages()

    const searchTarget = searchMessageTargetFromHash(location.hash)
    if (searchTarget) return

    let targetId = input.pendingMessage()
    if (!targetId) {
      const key = input.sessionKey()
      if (pendingKey !== key) {
        pendingKey = key
        const next = input.consumePendingMessage(key)
        if (next) {
          input.setPendingMessage(next)
          targetId = next
        }
      }
    }

    if (!targetId && !clearing) targetId = messageIdFromHash(location.hash)
    if (!targetId) return

    const pending = input.pendingMessage() === targetId
    const msg = messageById().get(targetId)
    if (!msg) return

    if (input.currentMessageId() === targetId && !pending) return

    const generation = navigation
    const sessionKey = input.sessionKey()
    if (!valid(generation, sessionKey)) return
    cancel()
    queue(() => {
      if (!valid(generation, sessionKey) || !input.messagesReady()) return
      if (pending) input.setPendingMessage(undefined)
      scrollToMessage(msg, "auto")
    })
  })

  createEffect(() => {
    historyRetry()
    const sessionID = input.sessionID()
    if (!sessionID || !input.messagesReady()) return

    visibleUserMessages()

    const searchTarget = searchMessageTargetFromHash(location.hash)
    if (searchTarget) {
      const messageLoaded = input.messages?.().some((message) => message.id === searchTarget.messageID)
      const userMessageLoaded = input.userMessageForTarget?.(searchTarget)
      if (messageLoaded && userMessageLoaded) return
      if (!input.historyMore() || input.historyLoading()) return
      const sessionKey = input.sessionKey()
      const requestKey = `${sessionKey}\0${searchTarget.messageID}\0${searchTarget.partID ?? ""}`
      const count = input.messages?.().length ?? 0
      const previous = searchHistoryRequests.get(requestKey)
      if (previous?.inFlight) return
      if (previous && count <= previous.count && previous.attempts >= 2) return
      const attempts = previous && count <= previous.count ? previous.attempts + 1 : 1
      const request = { count, attempts, inFlight: true, retry: false }
      searchHistoryRequests.set(requestKey, request)
      void input.loadMore(sessionID).then(
        () => {
          if (searchHistoryRequests.get(requestKey) === request) {
            if (request.retry || (input.sessionKey() === sessionKey && (input.messages?.().length ?? 0) > count))
              searchHistoryRequests.delete(requestKey)
            else searchHistoryRequests.set(requestKey, { count, attempts, inFlight: false, retry: false })
          }
          if (input.sessionKey() === sessionKey) setHistoryRetry((value) => value + 1)
        },
        () => {
          if (searchHistoryRequests.get(requestKey) === request) {
            if (request.retry) searchHistoryRequests.delete(requestKey)
            else searchHistoryRequests.set(requestKey, { count, attempts: 2, inFlight: false, retry: false })
          }
          if (input.sessionKey() === sessionKey) setHistoryRetry((value) => value + 1)
        },
      )
      return
    }

    let targetId = input.pendingMessage()
    if (!targetId && !clearing) targetId = messageIdFromHash(location.hash)
    if (!targetId) return
    if (messageById().has(targetId)) return
    if (!input.historyMore() || input.historyLoading()) return

    void input.loadMore(sessionID)
  })

  onMount(() => {
    if (typeof window !== "undefined" && "scrollRestoration" in window.history) {
      window.history.scrollRestoration = "manual"
    }
    const repeatSearchNavigation = () => {
      const target = searchMessageTargetFromHash(location.hash)
      if (!target) return
      ++navigation
      const sessionKey = input.sessionKey()
      cancel()
      searchNavigation.applied = false
      searchNavigation.version = version()
      searchNavigation.input = userInput()
      searchNavigation.root = input.scroller()
      if (!input.sessionID() || !input.messagesReady()) return
      const requestKey = `${sessionKey}\0${target.messageID}\0${target.partID ?? ""}`
      const request = searchHistoryRequests.get(requestKey)
      if (request?.inFlight) request.retry = true
      else searchHistoryRequests.delete(requestKey)
      setHistoryRetry((value) => value + 1)
    }
    window.addEventListener("opencode:repeat-search-navigation", repeatSearchNavigation)
    onCleanup(() => window.removeEventListener("opencode:repeat-search-navigation", repeatSearchNavigation))
  })

  onCleanup(() => {
    navigation++
    cancel()
    if (highlightTimer !== undefined) window.clearTimeout(highlightTimer)
    highlightedElement?.classList.remove("timeline-search-target")
  })

  return {
    clearMessageHash,
    scrollToMessage,
    applyHash,
  }
}
