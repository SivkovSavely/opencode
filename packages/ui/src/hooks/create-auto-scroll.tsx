import { createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { createEventListener } from "@solid-primitives/event-listener"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import type { ScrollIntent } from "../components/scroll-view"

export interface AutoScrollOptions {
  working: () => boolean
  onUserInteracted?: () => void
  overflowAnchor?: "none" | "auto" | "dynamic"
  bottomThreshold?: number
}

export function createAutoScroll(options: AutoScrollOptions) {
  let settling = false
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let intentTimer: ReturnType<typeof setTimeout> | undefined
  let version = 0
  // Viewport changes invalidate old writes but are not user commands.
  let attachments = 0
  let owned: { top: number; height: number; client: number; correction: boolean } | undefined
  let downward: { height: number; top: number; last: number; observedHeight: number; client: number } | undefined
  let touchY: number | undefined
  let selected: { anchor: Node | null; anchorOffset: number; focus: Node | null; focusOffset: number; text: string } | undefined

  const threshold = () => options.bottomThreshold ?? 10
  // The transcript disables browser anchoring; other consumers retain their
  // native-scrollbar bottom behavior.
  const strict = options.overflowAnchor === "none"

  const clearIntent = () => {
    downward = undefined
    if (intentTimer) clearTimeout(intentTimer)
    intentTimer = undefined
  }

  const expireIntent = () => {
    if (intentTimer) clearTimeout(intentTimer)
    intentTimer = setTimeout(clearIntent, 1200)
  }

  const [store, setStore] = createStore({
    contentRef: undefined as HTMLElement | undefined,
    scrollRef: undefined as HTMLElement | undefined,
    userScrolled: false,
  })

  const active = () => options.working() || settling

  const distanceFromBottom = (el: HTMLElement) => {
    return el.scrollHeight - el.clientHeight - el.scrollTop
  }

  const canScroll = (el: HTMLElement) => {
    return el.scrollHeight - el.clientHeight > 1
  }

  // Call at the write site, not at scroll-event delivery. Delayed corrections
  // must capture the intent version when scheduled and pass it back here.
  const writeScroll = (purpose: "correction" | "navigation" | "bottom", write: () => void, expected = version) => {
    if (expected !== version) return false
    const el = store.scrollRef
    if (!el) return false
    if (purpose !== "correction") clearIntent()
    if (purpose === "navigation") {
      version++
      stop()
    }
    const top = el.scrollTop
    const height = el.scrollHeight
    write()
    if (top !== el.scrollTop || height !== el.scrollHeight) {
      owned = { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight, correction: purpose === "correction" }
      return true
    }
    if (owned && owned.top !== el.scrollTop) owned = undefined
    return true
  }

  const scrollToBottomNow = (behavior: ScrollBehavior) => {
    const el = store.scrollRef
    if (!el) return
    writeScroll("bottom", () => {
      if (behavior === "smooth") return el.scrollTo({ top: el.scrollHeight, behavior })
      el.scrollTop = el.scrollHeight
    })
  }

  const scrollToBottom = (force: boolean) => {
    if (!force && !active()) return

    if (force && store.userScrolled) setStore("userScrolled", false)

    const el = store.scrollRef
    if (!el) return

    if (!force && store.userScrolled) return

    const distance = distanceFromBottom(el)
    if (distance < 2) {
      return
    }

    // For auto-following content we prefer immediate updates to avoid
    // visible "catch up" animations while content is still settling.
    scrollToBottomNow("auto")
  }

  const stop = () => {
    clearIntent()
    if (store.userScrolled) return

    setStore("userScrolled", true)
    options.onUserInteracted?.()
  }

  const handleIntent = (delta: number, target: EventTarget | null, end = false) => {
    const el = store.scrollRef
    if (!el || !delta) return
    const element = target instanceof Element ? target : undefined
    let nested = element instanceof HTMLElement ? element : element?.parentElement
    while (nested && nested !== el && el.contains(nested)) {
      const style = getComputedStyle(nested)
      if (nested.hasAttribute("data-scrollable") || ["auto", "scroll", "overlay"].includes(style.overflowY)) {
        if (delta < 0 && nested.scrollTop > 0) return
        if (delta > 0 && distanceFromBottom(nested) > 1) return
        if (style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none") return
      }
      nested = nested.parentElement
    }
    version++
    owned = undefined
    clearIntent()
    if (!canScroll(el)) {
      if (end) scrollToBottom(true)
      return
    }
    if (delta < 0) stop()
    if (delta > 0) {
      downward = {
        height: el.scrollHeight,
        top: el.scrollTop,
        last: el.scrollTop,
        observedHeight: el.scrollHeight,
        client: el.clientHeight,
      }
      expireIntent()
      if (distanceFromBottom(el) <= 1) scrollToBottom(true)
    }
  }

  const handleScroll = () => {
    const el = store.scrollRef
    if (!el) return

    if (!canScroll(el)) {
      if (!strict && store.userScrolled) setStore("userScrolled", false)
      return
    }

    if (!strict && distanceFromBottom(el) < threshold()) {
      if (store.userScrolled) setStore("userScrolled", false)
      return
    }

    if (downward && (el.scrollHeight < downward.observedHeight || el.clientHeight !== downward.client)) {
      clearIntent()
    }

    if (
      owned?.correction && downward &&
      owned.height === el.scrollHeight && owned.client === el.clientHeight &&
      owned.top < owned.height - owned.client - 1 && el.scrollTop > owned.top &&
      el.scrollHeight >= downward.height && distanceFromBottom(el) <= 1
    ) {
      owned = undefined
      clearIntent()
      scrollToBottom(true)
      return
    }

    // A correction and native momentum may share one scroll event. Do not
    // attribute that event to the gesture, but retain it for later movement.
    if (owned && (owned.top === el.scrollTop || (owned.correction && downward))) {
      if (owned.correction && downward) {
        downward = { ...downward, top: el.scrollTop, last: el.scrollTop, observedHeight: el.scrollHeight, client: el.clientHeight }
      }
      owned = undefined
      return
    }
    owned = undefined

    if (
      downward &&
      el.scrollHeight >= downward.height &&
      el.scrollTop > downward.top &&
      distanceFromBottom(el) <= 1
    ) {
      clearIntent()
      scrollToBottom(true)
      return
    }

    if (downward) {
      if (el.scrollHeight >= downward.observedHeight && el.clientHeight === downward.client && el.scrollTop > downward.last) {
        expireIntent()
      }
      downward = {
        ...downward,
        last: Math.max(downward.last, el.scrollTop),
        observedHeight: el.scrollHeight,
        client: el.clientHeight,
      }
    }

    if (distanceFromBottom(el) < threshold()) return

    if (!store.userScrolled) stop()
  }

  const handleInteraction = () => {
    if (!active()) return
    const selection = window.getSelection()
    const text = selection?.toString()
    if (!selection || !text) {
      selected = undefined
      return
    }
    if (
      !selected || selected.anchor !== selection.anchorNode || selected.anchorOffset !== selection.anchorOffset ||
      selected.focus !== selection.focusNode || selected.focusOffset !== selection.focusOffset || selected.text !== text
    ) version++
    selected = {
      anchor: selection.anchorNode,
      anchorOffset: selection.anchorOffset,
      focus: selection.focusNode,
      focusOffset: selection.focusOffset,
      text,
    }
    stop()
  }

  const updateOverflowAnchor = (el: HTMLElement) => {
    const mode = options.overflowAnchor ?? "dynamic"

    if (mode === "none") {
      el.style.overflowAnchor = "none"
      return
    }

    if (mode === "auto") {
      el.style.overflowAnchor = "auto"
      return
    }

    el.style.overflowAnchor = store.userScrolled ? "auto" : "none"
  }

  createResizeObserver(
    () => store.contentRef,
    () => {
      const el = store.scrollRef
      if (el && !canScroll(el)) {
        if (!strict && store.userScrolled) setStore("userScrolled", false)
        return
      }
      if (!active()) return
      if (store.userScrolled) return
      // ResizeObserver fires after layout, before paint.
      // Keep the bottom locked in the same frame to avoid visible
      // "jump up then catch up" artifacts while streaming content.
      scrollToBottom(false)
    },
  )

  createEffect(
    on(options.working, (working: boolean) => {
      settling = false
      if (settleTimer) clearTimeout(settleTimer)
      settleTimer = undefined

      if (working) {
        if (!store.userScrolled) scrollToBottom(true)
        return
      }

      settling = true
      settleTimer = setTimeout(() => {
        settling = false
      }, 300)
    }),
  )

  createEffect(() => {
    // Track `userScrolled` even before `scrollRef` is attached, so we can
    // update overflow anchoring once the element exists.
    store.userScrolled
    const el = store.scrollRef
    if (!el) return
    updateOverflowAnchor(el)
  })

  createEventListener(
    () => store.scrollRef,
    "scrollgrab",
    (event) => {
      if (event.target !== store.scrollRef) return
      version++
      clearIntent()
    },
  )
  createEventListener(
    () => store.scrollRef,
    "scrollend",
    (event) => {
      if (event.target === store.scrollRef && touchY === undefined) clearIntent()
    },
  )
  createEventListener(
    () => store.scrollRef,
    "wheel",
    (event) => handleIntent(event.deltaY, event.target),
    { passive: true },
  )
  createEventListener(
    () => store.scrollRef,
    "keydown",
    (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && event.key !== " ")) return
      const element = event.target instanceof Element ? event.target : undefined
      if (element?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      if (event.key === " " && element?.closest('button, a[href], [role="button"]')) return
      const delta = {
        ArrowUp: -1,
        ArrowDown: 1,
        PageUp: -1,
        PageDown: 1,
        Home: -1,
        End: 1,
        " ": event.shiftKey ? -1 : 1,
      }[event.key]
      if (!delta) return
      const el = store.scrollRef
      const current = version
      queueMicrotask(() => {
        if (event.defaultPrevented || store.scrollRef !== el || version !== current) return
        handleIntent(delta, event.target, event.key === "End")
      })
    },
  )
  // ScrollView emits this before keyboard/portaled-thumb writes, not after the
  // browser's asynchronous scroll event or a streaming ResizeObserver callback.
  createEventListener(
    () => store.scrollRef,
    "scrollintent",
    (event) => {
      if (!(event instanceof CustomEvent) || !event.detail || typeof event.detail !== "object") return
      const intent = event.detail as ScrollIntent
      const el = store.scrollRef
      if (!el) return
      if (intent.type === "home") {
        handleIntent(-1, el)
        return
      }
      if (intent.type === "end") {
        version++
        clearIntent()
        scrollToBottom(true)
        return
      }
      if (intent.type !== "move" || !Number.isFinite(intent.delta) || !intent.delta) return
      // ScrollView owns this exact keyboard/thumb movement. Complete an
      // explicit bottom command here instead of authorizing a future event.
      if (intent.delta > 0 && intent.delta >= distanceFromBottom(el)) {
        version++
        clearIntent()
        scrollToBottom(true)
        return
      }
      if (!canScroll(el)) return
      handleIntent(intent.delta, el)
    },
  )
  createEventListener(
    () => store.scrollRef,
    "touchstart",
    (event) => {
      touchY = event.touches[0]?.clientY
    },
    { passive: true },
  )
  createEventListener(
    () => store.scrollRef,
    "touchmove",
    (event) => {
      const previous = touchY
      touchY = event.touches[0]?.clientY
      if (previous === undefined || touchY === undefined) return
      handleIntent(previous - touchY, event.target)
    },
    { passive: true },
  )
  createEventListener(
    () => store.scrollRef,
    "touchend",
    () => {
      touchY = undefined
    },
    { passive: true },
  )
  createEventListener(
    () => store.scrollRef,
    "touchcancel",
    () => {
      touchY = undefined
      clearIntent()
    },
    { passive: true },
  )

  onCleanup(() => {
    if (settleTimer) clearTimeout(settleTimer)
    clearIntent()
  })

  return {
    scrollRef: (el: HTMLElement | undefined) => {
      if (el === store.scrollRef) return
      touchY = undefined
      clearIntent()
      owned = undefined
      selected = undefined
      version++
      attachments++
      setStore("scrollRef", el)
    },
    contentRef: (el: HTMLElement | undefined) => setStore("contentRef", el),
    handleScroll,
    handleInteraction,
    writeScroll,
    // Reading the viewport makes pending navigation reactive to remounts.
    userIntentVersion: Object.assign(() => (store.scrollRef, version), { input: () => version - attachments }),
    pause: () => {
      version++
      stop()
    },
    resume: () => {
      version++
      clearIntent()
      if (store.userScrolled) setStore("userScrolled", false)
      scrollToBottom(true)
    },
    scrollToBottom: () => scrollToBottom(false),
    forceScrollToBottom: () => {
      version++
      clearIntent()
      scrollToBottom(true)
    },
    userScrolled: () => store.userScrolled,
  }
}
