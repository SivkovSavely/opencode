import { canScrollKey } from "@opencode/ui/scroll-view"
import type { TimelineFollow } from "./follow"
import { END_EPSILON, MIN_OVERFLOW } from "./machine"

type Viewport = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">

const pointerDown = { type: "pointer.down" } as const

const pointerUp = { type: "pointer.up" } as const

export function createScrollGesture(follow: TimelineFollow) {
  // Reuse the last sample as the baseline for the next native scroll.
  const event = {
    type: "scroll" as const,
    scrollTop: 0,
    previousTop: 0,
    maxScroll: 0,
    previousMaxScroll: 0,
    correction: false,
  }

  const intent = { type: "scroll.intent" as const, upward: false, overflow: false }
  let correctionTop: number | undefined

  function sample(root: Viewport) {
    event.scrollTop = root.scrollTop
    event.maxScroll = root.scrollHeight - root.clientHeight
  }

  function scroll(root: Viewport) {
    event.previousTop = event.scrollTop
    event.previousMaxScroll = event.maxScroll
    sample(root)
    event.correction =
      correctionTop !== undefined && Math.abs(event.scrollTop - Math.min(event.maxScroll, correctionTop)) <= END_EPSILON
    correctionTop = undefined
    follow.dispatch(event)

    return event.scrollTop !== event.previousTop
  }

  return {
    sample,
    scroll,
    correction(top: number | undefined) {
      correctionTop = top
    },
    intent(root: Viewport, upward: boolean) {
      const state = follow.peek()
      const max = root.scrollHeight - root.clientHeight

      // Repeated keys and wheel events can arrive before the first scroll notification.
      if (upward || state.type !== "detached" || !state.downward || max < event.maxScroll) {
        event.scrollTop = root.scrollTop
        event.maxScroll = max
      }

      intent.upward = upward
      intent.overflow = max > MIN_OVERFLOW
      follow.dispatch(intent)
    },
    press(root: Viewport) {
      sample(root)
      correctionTop = undefined
      follow.dispatch(pointerDown)
    },
    release(root?: Viewport) {
      const state = follow.peek()

      if (state.type === "anchored" || state.gesture !== "pointer") return

      // The thumb writes synchronously, but its last scroll can be delivered after pointerup.
      if (root) scroll(root)
      follow.dispatch(pointerUp)
    },
  }
}

export function scrollKeyOwner(root: HTMLElement, target: EventTarget | null, key: Parameters<typeof canScrollKey>[1]) {
  let owner = target instanceof Element ? target.closest<HTMLElement>("[data-scrollable]") : null

  while (owner && owner !== root) {
    if (!root.contains(owner) || canScrollKey(owner, key)) return owner
    const style = getComputedStyle(owner)
    const boundary = style.getPropertyValue("overscroll-behavior-y") || style.overscrollBehavior

    if (boundary === "contain" || boundary === "none") return owner
    owner = owner.parentElement?.closest<HTMLElement>("[data-scrollable]") ?? null
  }

  return root
}
