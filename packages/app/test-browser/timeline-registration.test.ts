import { afterEach, expect, test } from "bun:test"
import { batch, createRoot, createSignal } from "solid-js"
import type { Virtualizer } from "@tanstack/solid-virtual"
import { createAutoScroll } from "../../ui/src/hooks/create-auto-scroll"
import { createSessionOwnership } from "@/pages/session/session-ownership"
import { jumpToLatestVisible } from "@/pages/session/use-session-hash-scroll"
import { observeElementOffsetReconnectAware } from "@/pages/session/timeline/observe-element-offset"
import {
  createTimelineRegistration,
  timelineConnection,
  type TimelineBinding,
} from "@/pages/session/timeline/registration"

const cleanups: (() => void)[] = []
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((cleanup) => cleanup()),
)

function setup() {
  return createRoot((dispose) => {
    cleanups.push(dispose)
    const [key, setKey] = createSignal("a")
    const ownership = createSessionOwnership(key)
    const autoScroll = createAutoScroll({ working: () => true, overflowAnchor: "none" })
    let active: TimelineBinding | undefined
    const claim = createTimelineRegistration((binding) => {
      active = binding
      batch(() => {
        autoScroll.scrollRef(binding?.viewport)
        autoScroll.contentRef(binding?.content)
      })
    })
    const mount = () => {
      const owner = ownership.capture()
      const registration = claim(owner.current)
      const route = document.createElement("main")
      const viewport = document.createElement("div")
      const content = document.createElement("div")
      viewport.dataset.scrollable = ""
      route.append(viewport)
      viewport.append(content)
      const size = { top: 600, height: 1000, client: 400 }
      Object.defineProperties(viewport, {
        scrollTop: { get: () => size.top, set: (top: number) => (size.top = top) },
        scrollHeight: { get: () => size.height },
        clientHeight: { get: () => size.client },
      })
      const calls: string[] = []
      const binding: TimelineBinding = {
        viewport,
        content,
        revealMessage: (id) => calls.push(id),
        revealTarget: (target) => calls.push(target.partID ?? target.messageID),
        scrollToEnd: () => calls.push("end"),
        history: {
          capture: () => calls.push("capture"),
          restore: () => calls.push("restore"),
          cancel: () => calls.push("cancel"),
        },
      }
      const instance = {
        scrollElement: viewport,
        targetWindow: window,
        scrollOffset: 600,
        options: { horizontal: false, isRtl: false, isScrollingResetDelay: 0, useScrollendEvent: false },
      } as unknown as Virtualizer<HTMLDivElement, HTMLDivElement>
      const stop = observeElementOffsetReconnectAware(
        instance,
        (offset) => (instance.scrollOffset = offset),
        timelineConnection(
          registration,
          () => binding,
          () => calls.push("cancelScroll"),
        ),
      )
      cleanups.push(() => {
        registration.dispose()
        stop?.()
        route.remove()
      })
      return { route, viewport, content, size, binding, registration, calls }
    }
    return { autoScroll, mount, setKey, active: () => active }
  })
}

// MutationObserver delivery is a task boundary, not a timed reconnect poll.
const mutations = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test("detached mount registers on connection; stale cleanup cannot break wheel pause or latest", async () => {
  const state = setup()
  const first = state.mount()
  document.body.append(first.route)
  await mutations()
  expect(state.active()).toBe(first.binding)
  first.route.remove()
  await mutations()
  expect(state.active()).toBeUndefined()

  const second = state.mount()
  expect(state.active()).toBeUndefined()
  document.body.append(second.route)
  await mutations()
  expect(state.active()).toBe(second.binding)
  first.registration.dispose()
  document.body.append(first.route)
  await mutations()
  expect(state.active()).toBe(second.binding)
  expect(first.registration.owns(first.viewport)).toBe(false)

  const version = state.autoScroll.userIntentVersion()
  second.viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }))
  second.size.top = 200
  state.autoScroll.handleScroll()
  expect(state.autoScroll.userScrolled()).toBe(true)
  expect(jumpToLatestVisible({ overflow: true, jump: false }, state.autoScroll.userScrolled())).toBe(true)
  expect(state.autoScroll.writeScroll("bottom", () => (second.size.top = 600), version)).toBe(false)
  expect(second.size.top).toBe(200)
  expect(state.active()?.content).toBe(second.content)
  state.active()?.revealMessage("message")
  state.active()?.revealTarget({ messageID: "message", partID: "part" })
  state.active()?.history.capture()
  state.active()?.history.restore(true)
  state.active()?.history.cancel()
  state.active()?.scrollToEnd()
  expect(second.calls).toEqual(["cancelScroll", "message", "part", "capture", "restore", "cancel", "end"])
  expect(first.calls).toEqual(["cancelScroll", "cancelScroll"])
})

test("same-task reinsert cancels pending scroll and rejects writes from the previous attachment", async () => {
  const state = setup()
  const timeline = state.mount()
  document.body.append(timeline.route)
  await mutations()
  timeline.calls.length = 0
  const version = state.autoScroll.userIntentVersion()
  timeline.route.remove()
  document.body.append(timeline.route)
  await mutations()
  expect(state.active()).toBe(timeline.binding)
  expect(state.autoScroll.writeScroll("bottom", () => (timeline.size.top = 0), version)).toBe(false)
  expect(timeline.size.top).toBe(600)
  expect(timeline.calls).toEqual(["cancelScroll"])
  expect(state.autoScroll.writeScroll("correction", () => (timeline.size.top = 500))).toBe(true)
  expect(timeline.size.top).toBe(500)
})

test("reconnection restores one owner's bundle without resuming paused follow", async () => {
  const state = setup()
  const timeline = state.mount()
  document.body.append(timeline.route)
  await mutations()
  state.autoScroll.pause()
  timeline.size.top = 200
  const version = state.autoScroll.userIntentVersion()
  timeline.route.remove()
  await mutations()
  expect(state.active()).toBeUndefined()
  expect(state.autoScroll.writeScroll("correction", () => {}, version)).toBe(false)
  document.body.append(timeline.route)
  await mutations()
  expect(state.active()).toBe(timeline.binding)
  expect(state.autoScroll.userScrolled()).toBe(true)
  expect(state.autoScroll.writeScroll("correction", () => {}, version)).toBe(false)
  const current = state.autoScroll.userIntentVersion()
  expect(state.autoScroll.writeScroll("correction", () => (timeline.size.top += 50), current)).toBe(true)
  expect(timeline.size.top).toBe(250)
})

test("a delayed previous-session connection cannot replace current navigation", async () => {
  const state = setup()
  const old = state.mount()
  state.setKey("b")
  document.body.append(old.route)
  await mutations()
  expect(state.active()).toBeUndefined()
  const current = state.mount()
  document.body.append(current.route)
  await mutations()
  old.registration.dispose()
  expect(state.active()).toBe(current.binding)
  expect(current.registration.owns(current.viewport)).toBe(true)
})
