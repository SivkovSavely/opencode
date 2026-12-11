import { afterEach, expect, test, vi } from "bun:test"
import { createRoot } from "solid-js"
import { createAutoScroll } from "../../ui/src/hooks/create-auto-scroll"

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((dispose) => dispose()))

function setup(mode: "none" | "dynamic" = "none") {
  const el = document.createElement("div")
  el.dataset.scrollable = ""
  document.body.append(el)
  const size = { height: 1000, client: 400, top: 600 }
  Object.defineProperties(el, {
    scrollHeight: { get: () => size.height },
    clientHeight: { get: () => size.client },
    scrollTop: {
      get: () => size.top,
      set: (top: number) => (size.top = Math.max(0, Math.min(top, size.height - size.client))),
    },
  })
  const hook = createRoot((dispose) => {
    cleanups.push(dispose, () => el.remove())
    const hook = createAutoScroll({ working: () => true, overflowAnchor: mode })
    hook.scrollRef(el)
    return hook
  })
  const wheel = (deltaY: number, target = el) =>
    target.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true }))
  return { el, size, hook, wheel }
}

test("pause survives temporary nonoverflow and subsequent growth", () => {
  const { hook, size } = setup()
  hook.pause()
  size.height = 400
  size.top = 0
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  size.height = 1200
  hook.scrollToBottom()
  expect(size.top).toBe(0)
})

test("explicit pause while detached survives reattachment", () => {
  const { hook, el, size } = setup()
  hook.scrollRef(undefined)
  hook.pause()
  hook.scrollRef(el)
  size.top = 200
  hook.scrollToBottom()
  expect(hook.userScrolled()).toBe(true)
  expect(size.top).toBe(200)
})

test("viewport changes invalidate writes without changing input identity", () => {
  const { hook, el } = setup()
  const version = hook.userIntentVersion()
  const input = hook.userIntentVersion.input()
  hook.scrollRef(undefined)
  hook.scrollRef(el)
  expect(hook.userIntentVersion()).toBe(version + 2)
  expect(hook.userIntentVersion.input()).toBe(input)
  expect(hook.writeScroll("correction", () => {}, version)).toBe(false)
  hook.scrollRef(undefined)
  hook.pause()
  hook.scrollRef(el)
  expect(hook.userIntentVersion.input()).toBe(input + 1)
})

test("delayed bottom scroll after upward wheel cannot undo pause", () => {
  const { hook, wheel } = setup()
  wheel(-40)
  expect(hook.userScrolled()).toBe(true)
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("nested upward wheel pauses only when it chains to the timeline", () => {
  const { hook, el, wheel } = setup()
  const nested = document.createElement("div")
  nested.dataset.scrollable = ""
  Object.defineProperty(nested, "scrollTop", { value: 30, writable: true })
  el.append(nested)
  wheel(-40, nested)
  expect(hook.userScrolled()).toBe(false)
  nested.scrollTop = 0
  wheel(-40, nested)
  expect(hook.userScrolled()).toBe(true)
})

test("upward wheel respects every nested scroll boundary", () => {
  const { hook, el, wheel } = setup()
  const outer = document.createElement("div")
  const inner = document.createElement("div")
  outer.dataset.scrollable = ""
  inner.dataset.scrollable = ""
  Object.defineProperty(outer, "scrollTop", { value: 30, writable: true })
  Object.defineProperty(inner, "scrollTop", { value: 0, writable: true })
  outer.append(inner)
  el.append(outer)
  wheel(-40, inner)
  expect(hook.userScrolled()).toBe(false)
  outer.scrollTop = 0
  wheel(-40, inner)
  expect(hook.userScrolled()).toBe(true)
})

test("nested overscroll containment prevents upward wheel chaining", () => {
  const { hook, el, wheel } = setup()
  const nested = document.createElement("div")
  nested.dataset.scrollable = ""
  nested.style.overflowY = "auto"
  nested.style.overscrollBehaviorY = "contain"
  el.append(nested)
  wheel(-40, nested)
  expect(hook.userScrolled()).toBe(false)
})

test("unmarked nested overflow container owns wheel until its boundary", () => {
  const { hook, el, wheel } = setup()
  const nested = document.createElement("div")
  nested.style.overflowY = "auto"
  Object.defineProperties(nested, {
    scrollTop: { value: 30, writable: true },
    scrollHeight: { value: 300 },
    clientHeight: { value: 100 },
  })
  el.append(nested)
  wheel(-40, nested)
  expect(hook.userScrolled()).toBe(false)
  nested.scrollTop = 0
  wheel(-40, nested)
  expect(hook.userScrolled()).toBe(true)
})

test("upward input on a nonoverflowing viewport does not pause future following", () => {
  const { hook, size, wheel } = setup()
  size.height = 400
  size.top = 0
  wheel(-40)
  expect(hook.userScrolled()).toBe(false)
  size.height = 1000
  hook.scrollToBottom()
  expect(size.top).toBe(600)
})

test("queued programmatic bottom scroll immediately after downward input cannot resume", async () => {
  const { hook, size, wheel } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  await Promise.resolve().then(() => {
    hook.writeScroll("correction", () => { size.top = 600 })
    hook.handleScroll()
  })
  expect(hook.userScrolled()).toBe(true)
})

test("delayed scroll following paused navigation cannot resume", () => {
  const { hook, wheel, size } = setup()
  size.top = 100
  wheel(40)
  hook.pause()
  hook.writeScroll("navigation", () => { size.top = 600 })
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("explicit downward wheel return to bottom restores responsive following", () => {
  const { hook, wheel, size } = setup()
  wheel(-40)
  size.top = 300
  hook.handleScroll()
  wheel(400)
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
  size.height = 1200
  hook.scrollToBottom()
  expect(size.top).toBe(800)
})

test("keyboard or custom thumb intent pauses before delayed scroll and growth", () => {
  const { hook, el, size } = setup()
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "move", delta: -40 } }))
  expect(hook.userScrolled()).toBe(true)
  hook.handleScroll()
  size.height = 1200
  hook.scrollToBottom()
  expect(size.top).toBe(600)
})

test("downward custom thumb intent returns a paused timeline to follow", () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.top = 200
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "move", delta: 400 } }))
  size.top = 600
  el.dispatchEvent(new Event("scroll"))
  expect(hook.userScrolled()).toBe(false)
})

test("layout clamping after a downward gesture is not an explicit return to bottom", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 300
  wheel(40)
  size.height = 600
  size.top = 200
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("a downward gesture from a detached viewport cannot resume its replacement", () => {
  const { hook, el, wheel, size } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  hook.scrollRef(undefined)
  size.top = 600
  hook.scrollRef(el)
  el.dispatchEvent(new Event("scroll"))
  expect(hook.userScrolled()).toBe(true)
})

test("upward input while collapsed invalidates an earlier downward gesture", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  size.height = 400
  size.top = 0
  wheel(-40)
  size.height = 1000
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

function touch(el: HTMLElement, type: string, y?: number) {
  const event = new Event(type, { bubbles: true })
  Object.defineProperty(event, "touches", { value: y === undefined ? [] : [{ clientY: y }] })
  el.dispatchEvent(event)
}

test("touch momentum landing at bottom resumes without another gesture", () => {
  const { hook, el, size } = setup()
  touch(el, "touchstart", 100)
  touch(el, "touchmove", 140)
  expect(hook.userScrolled()).toBe(true)
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  size.top = 200
  touch(el, "touchmove", 80)
  size.top = 400
  hook.handleScroll()
  touch(el, "touchend")
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
  size.height = 1200
  hook.scrollToBottom()
  expect(size.top).toBe(800)
})

test("owned thumb target resumes directly without relying on a later scroll callback", () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.top = 200
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "move", delta: 400 } }))
  expect(hook.userScrolled()).toBe(false)
  expect(size.top).toBe(600)
})

test("partial owned thumb movement cannot authorize a queued programmatic return", async () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.top = 200
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "move", delta: 40 } }))
  await Promise.resolve().then(() => {
    hook.writeScroll("correction", () => { size.top = 600 })
    el.dispatchEvent(new Event("scroll"))
  })
  expect(hook.userScrolled()).toBe(true)
})

test("explicit bottom command resumes even when navigation already put the viewport at bottom", () => {
  const { hook, el } = setup()
  hook.pause()
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "end" } }))
  expect(hook.userScrolled()).toBe(false)
})

test("stationary thumb movement at bottom does not resume a paused reader", () => {
  const { hook, el } = setup()
  hook.pause()
  el.dispatchEvent(new Event("scrollgrab"))
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "move", delta: 0 } }))
  expect(hook.userScrolled()).toBe(true)
})

test("tagged End at bottom resumes a paused reader", () => {
  const { hook, el } = setup()
  hook.pause()
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "end" } }))
  expect(hook.userScrolled()).toBe(false)
})

test("tagged Home at top cancels navigation and stays paused", () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.top = 0
  const version = hook.userIntentVersion()
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "home" } }))
  expect(hook.writeScroll("navigation", () => { size.top = 200 }, version)).toBe(false)
  expect(hook.userScrolled()).toBe(true)
})

test("contained downward input cannot resume or authorize a later programmatic return", async () => {
  const { hook, el, size, wheel } = setup()
  hook.pause()
  const nested = document.createElement("div")
  nested.style.overflowY = "auto"
  nested.style.overscrollBehaviorY = "contain"
  el.append(nested)
  // Even with the outer viewport at bottom, only the nested region owns this input.
  wheel(40, nested)
  expect(hook.userScrolled()).toBe(true)
  size.top = 200
  wheel(40, nested)
  await Promise.resolve().then(() => {
    hook.writeScroll("correction", () => { size.top = 600 })
    hook.handleScroll()
  })
  expect(hook.userScrolled()).toBe(true)
})

test("stale automatic writes are cancelled even for same-millisecond intents", () => {
  const { hook, wheel, size } = setup()
  const version = hook.userIntentVersion()
  wheel(-40)
  size.top = 200
  wheel(40)
  expect(hook.userIntentVersion()).toBe(version + 2)
  expect(hook.writeScroll("correction", () => { size.top = 600 }, version)).toBe(false)
  expect(hook.userScrolled()).toBe(true)
})

test("downward wheel reaching the grown bottom resumes after coalesced scroll delivery", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 200
  wheel(400)
  size.height = 1200
  size.top = 800
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
  size.height = 1400
  hook.scrollToBottom()
  expect(size.top).toBe(1000)
})

test("touch momentum reaching the grown bottom resumes after touchend", () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.top = 200
  touch(el, "touchstart", 100)
  touch(el, "touchmove", 50)
  touch(el, "touchend")
  size.height = 1200
  size.top = 800
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
})

test("crossing the old bottom after growth does not pull the reader to the new bottom", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 200
  wheel(400)
  size.height = 2000
  size.top = 650
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  expect(size.top).toBe(650)
})

test("downward intent near the bottom does not resume before reaching it", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 595
  wheel(1)
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  expect(size.top).toBe(595)
})

test("wheel reaching the previous bottom waits for the current bottom after growth", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 200
  wheel(400)
  size.top = 600
  size.height = 1200
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  expect(size.top).toBe(600)
  size.top = 800
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
  expect(size.top).toBe(800)
})

test("touch momentum reaching the previous bottom waits for the current bottom after growth", () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.top = 200
  touch(el, "touchstart", 100)
  touch(el, "touchmove", 50)
  touch(el, "touchend")
  size.top = 600
  size.height = 1200
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  expect(size.top).toBe(600)
  size.top = 800
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
  expect(size.top).toBe(800)
})

test("native keyboard scrolling pauses and resumes a plain viewport", async () => {
  const { hook, el, size } = setup()
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }))
  await Promise.resolve()
  expect(hook.userScrolled()).toBe(true)
  size.top = 200
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }))
  await Promise.resolve()
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
})

test("prevented or editable native keyboard input does not affect following", async () => {
  const { hook, el } = setup()
  const input = document.createElement("input")
  el.append(input)
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))
  el.addEventListener("keydown", (event) => event.preventDefault(), { once: true })
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true, cancelable: true }))
  await Promise.resolve()
  expect(hook.userScrolled()).toBe(false)
})

test("native keyboard intent respects every nested scroll and containment boundary", async () => {
  const { hook, el } = setup()
  const outer = document.createElement("div")
  const inner = document.createElement("div")
  outer.dataset.scrollable = ""
  inner.dataset.scrollable = ""
  Object.defineProperties(outer, {
    scrollTop: { value: 30, writable: true },
    scrollHeight: { value: 200 },
    clientHeight: { value: 100 },
  })
  Object.defineProperties(inner, {
    scrollTop: { value: 0 },
    scrollHeight: { value: 100 },
    clientHeight: { value: 100 },
  })
  outer.append(inner)
  el.append(outer)
  const up = () => inner.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))
  up()
  await Promise.resolve()
  expect(hook.userScrolled()).toBe(false)
  outer.scrollTop = 0
  inner.style.overscrollBehaviorY = "contain"
  up()
  await Promise.resolve()
  expect(hook.userScrolled()).toBe(false)
  inner.style.overscrollBehaviorY = "auto"
  up()
  await Promise.resolve()
  expect(hook.userScrolled()).toBe(true)
})

test("a deferred keyboard intent cannot override a newer wheel gesture", async () => {
  const { hook, el, wheel, size } = setup()
  hook.pause()
  size.top = 200
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }))
  wheel(400)
  size.top = 600
  hook.handleScroll()
  await Promise.resolve()
  expect(hook.userScrolled()).toBe(false)
})

test("a later user gesture supersedes a correction before a coalesced scroll", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 200
  hook.writeScroll("correction", () => { size.top = 300 })
  wheel(400)
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
})

test("a correction coalesced after downward input cannot resume follow", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 200
  wheel(400)
  hook.writeScroll("correction", () => { size.top = 600 })
  size.height = 1200
  size.top = 800
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("an owned correction preserves deferred navigation's intent version", () => {
  const { hook, size } = setup()
  hook.pause()
  size.top = 200
  const version = hook.userIntentVersion()
  hook.writeScroll("correction", () => { size.top = 300 })
  hook.handleScroll()
  expect(hook.userIntentVersion()).toBe(version)
  expect(hook.writeScroll("navigation", () => { size.top = 400 }, version)).toBe(true)
  expect(size.top).toBe(400)
})

test("layout clamping to bottom cannot resume follow or invalidate deferred navigation", () => {
  const { hook, size } = setup()
  hook.pause()
  size.top = 400
  const version = hook.userIntentVersion()
  size.height = 700
  size.top = 300
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  expect(hook.userIntentVersion()).toBe(version)
  expect(hook.writeScroll("navigation", () => { size.top = 100 }, version)).toBe(true)
  expect(size.top).toBe(100)
})

test("same-height scroll anchoring is not user intent", () => {
  const { hook, size } = setup()
  hook.pause()
  size.top = 200
  const version = hook.userIntentVersion()
  // Anchoring can reach the bottom without changing either measured height.
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  expect(hook.userIntentVersion()).toBe(version)
})

test("text selection cannot authorize a scroll-only return to follow", () => {
  const { hook, el, size } = setup()
  el.textContent = "Selected timeline text"
  const selection = window.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(el)
  selection.removeAllRanges()
  selection.addRange(range)
  cleanups.push(() => selection.removeAllRanges())
  hook.handleInteraction()
  expect(hook.userScrolled()).toBe(true)
  size.top = 200
  hook.handleScroll()
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("a new text selection invalidates deferred navigation only once", () => {
  const { hook, el, size } = setup()
  el.textContent = "Selected timeline text"
  hook.pause()
  const selection = window.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(el)
  selection.removeAllRanges()
  selection.addRange(range)
  cleanups.push(() => selection.removeAllRanges())
  const previous = hook.userIntentVersion()
  hook.handleInteraction()
  const selected = hook.userIntentVersion()
  expect(selected).toBe(previous + 1)
  expect(hook.writeScroll("navigation", () => { size.top = 200 }, previous)).toBe(false)
  hook.handleInteraction()
  expect(hook.userIntentVersion()).toBe(selected)
})

test("zero-distance Home cancels deferred navigation without resuming a paused reader", () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.top = 0
  const version = hook.userIntentVersion()
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "home" } }))
  expect(hook.writeScroll("navigation", () => { size.top = 200 }, version)).toBe(false)
  expect(hook.userScrolled()).toBe(true)
  expect(size.top).toBe(0)
})

test("zero-distance Home on nonoverflowing content does not resume following", () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.height = 400
  size.top = 0
  const version = hook.userIntentVersion()
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "home" } }))
  expect(hook.userScrolled()).toBe(true)
  expect(hook.userIntentVersion()).toBe(version + 1)
})

test("other scroll consumers retain legacy return to bottom", () => {
  const { hook, size } = setup("dynamic")
  hook.pause()
  size.top = 200
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
})

test("other scroll consumers retain legacy nonoverflow reset", () => {
  const { hook, size } = setup("dynamic")
  hook.pause()
  size.height = 400
  size.top = 0
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
})

test("coalesced correction ending short followed by movement to bottom resumes", () => {
  const { hook, size, wheel } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  hook.writeScroll("correction", () => { size.top = 300 })
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
})

test("coalesced correction and changed geometry stays paused", () => {
  const { hook, size, wheel } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  hook.writeScroll("correction", () => { size.top = 300 })
  size.height = 800
  size.top = 400
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("scrollend invalidates an old downward gesture", () => {
  const { hook, el, size, wheel } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  el.dispatchEvent(new Event("scrollend"))
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("nested scrollend does not cancel timeline momentum", () => {
  const { hook, el, size, wheel } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  const nested = document.createElement("div")
  el.append(nested)
  nested.dispatchEvent(new Event("scrollend", { bubbles: true }))
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
})

test("downward gesture expires without scrollend", () => {
  vi.useFakeTimers()
  try {
    const { hook, size, wheel } = setup()
    hook.pause()
    size.top = 200
    wheel(40)
    vi.advanceTimersByTime(1300)
    size.top = 600
    hook.handleScroll()
    expect(hook.userScrolled()).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

test("continuous touch momentum remains active beyond the inactivity limit", () => {
  vi.useFakeTimers()
  try {
    const { hook, el, size } = setup()
    hook.pause()
    size.top = 200
    touch(el, "touchstart", 100)
    touch(el, "touchmove", 50)
    touch(el, "touchend")
    vi.advanceTimersByTime(900)
    size.top = 350
    hook.handleScroll()
    vi.advanceTimersByTime(900)
    size.top = 500
    hook.handleScroll()
    vi.advanceTimersByTime(900)
    size.top = 600
    hook.handleScroll()
    expect(hook.userScrolled()).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

test("growing geometry without forward movement cannot keep a gesture alive", () => {
  vi.useFakeTimers()
  try {
    const { hook, el, size } = setup()
    hook.pause()
    size.top = 200
    touch(el, "touchstart", 100)
    touch(el, "touchmove", 50)
    touch(el, "touchend")
    vi.advanceTimersByTime(900)
    size.height = 1100
    hook.handleScroll()
    vi.advanceTimersByTime(900)
    size.height = 1200
    size.top = 800
    hook.handleScroll()
    expect(hook.userScrolled()).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

test("touch momentum remains active while streaming continuously grows content", () => {
  vi.useFakeTimers()
  try {
    const { hook, el, size } = setup()
    hook.pause()
    size.top = 200
    touch(el, "touchstart", 100)
    touch(el, "touchmove", 50)
    touch(el, "touchend")
    vi.advanceTimersByTime(900)
    size.height = 1100
    size.top = 350
    hook.handleScroll()
    vi.advanceTimersByTime(900)
    size.height = 1200
    size.top = 500
    hook.handleScroll()
    vi.advanceTimersByTime(900)
    size.top = 800
    hook.handleScroll()
    expect(hook.userScrolled()).toBe(false)
    size.height = 1400
    hook.scrollToBottom()
    expect(size.top).toBe(1000)
  } finally {
    vi.useRealTimers()
  }
})

test("shrink after intermediate growth cannot be mistaken for a bottom return", () => {
  const { hook, size, wheel } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  size.height = 1400
  size.top = 500
  hook.handleScroll()
  size.height = 1200
  size.top = 800
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("viewport growth and clamping cannot be mistaken for a bottom return", () => {
  const { hook, size, wheel } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  size.client = 500
  size.top = 500
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("correction scrolls do not extend a gesture's inactivity lifetime", () => {
  vi.useFakeTimers()
  try {
    const { hook, size, wheel } = setup()
    hook.pause()
    size.top = 200
    wheel(40)
    vi.advanceTimersByTime(1000)
    hook.writeScroll("correction", () => { size.top = 300 })
    hook.handleScroll()
    vi.advanceTimersByTime(201)
    size.top = 600
    hook.handleScroll()
    expect(hook.userScrolled()).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

test("stationary scroll notifications do not extend a gesture's inactivity lifetime", () => {
  vi.useFakeTimers()
  try {
    const { hook, size, wheel } = setup()
    hook.pause()
    size.top = 200
    wheel(40)
    vi.advanceTimersByTime(1000)
    hook.handleScroll()
    vi.advanceTimersByTime(201)
    size.top = 600
    hook.handleScroll()
    expect(hook.userScrolled()).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

test("reversing without new input does not renew downward momentum", () => {
  vi.useFakeTimers()
  try {
    const { hook, size, wheel } = setup()
    hook.pause()
    size.top = 200
    wheel(40)
    size.top = 350
    hook.handleScroll()
    vi.advanceTimersByTime(900)
    size.top = 300
    hook.handleScroll()
    size.top = 320
    hook.handleScroll()
    vi.advanceTimersByTime(301)
    size.top = 600
    hook.handleScroll()
    expect(hook.userScrolled()).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

test("scrollgrab invalidates scheduled navigation without resuming", () => {
  const { hook, el, size } = setup()
  hook.pause()
  const version = hook.userIntentVersion()
  el.dispatchEvent(new Event("scrollgrab"))
  expect(hook.userScrolled()).toBe(true)
  expect(hook.writeScroll("navigation", () => { size.top = 200 }, version)).toBe(false)
})

test("stationary scrollgrab leaves a following reader following", () => {
  const { hook, el } = setup()
  const version = hook.userIntentVersion()
  el.dispatchEvent(new Event("scrollgrab"))
  expect(hook.userScrolled()).toBe(false)
  expect(hook.userIntentVersion()).toBe(version + 1)
})

for (const command of ["resume", "forceScrollToBottom"] as const) {
  test(`${command} invalidates scheduled navigation even at bottom`, () => {
    const { hook, size } = setup()
    hook.pause()
    const version = hook.userIntentVersion()
    hook[command]()
    expect(hook.writeScroll("navigation", () => { size.top = 200 }, version)).toBe(false)
    expect(size.top).toBe(600)
  })
}

test("touch momentum resumes after an intervening correction scroll", () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.top = 200
  touch(el, "touchstart", 100)
  touch(el, "touchmove", 50)
  touch(el, "touchend")
  hook.writeScroll("correction", () => { size.top = 300 })
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
})

test("a correction to bottom cannot resume on repeated scroll notifications", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  hook.writeScroll("correction", () => { size.top = 600 })
  hook.handleScroll()
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("a no-op correction does not consume subsequent momentum", () => {
  const { hook, wheel, size } = setup()
  hook.pause()
  size.top = 200
  wheel(40)
  hook.writeScroll("correction", () => {})
  size.top = 600
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
})

test("a no-op correction preserves ownership of an earlier write until its scroll event", () => {
  const { hook, size } = setup()
  size.top = 200
  hook.writeScroll("correction", () => { size.top = 300 })
  hook.writeScroll("correction", () => { size.top = 300 })
  size.height = 1200
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(false)
  hook.scrollToBottom()
  expect(size.top).toBe(800)
})

test("a no-op correction discards ownership when the offset has changed", () => {
  const { hook, size } = setup()
  size.top = 200
  hook.writeScroll("correction", () => { size.top = 300 })
  size.top = 250
  hook.writeScroll("correction", () => { size.top = 250 })
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("a no-op correction does not create scroll ownership", () => {
  const { hook, size } = setup()
  size.top = 200
  hook.writeScroll("correction", () => { size.top = 200 })
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
})

test("native End explicitly resumes while content does not overflow", async () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.height = 400
  size.top = 0
  hook.handleScroll()
  expect(hook.userScrolled()).toBe(true)
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }))
  await Promise.resolve()
  expect(hook.userScrolled()).toBe(false)
  size.height = 1000
  hook.scrollToBottom()
  expect(size.top).toBe(600)
})

test("ScrollView bottom command resumes while content does not overflow", () => {
  const { hook, el, size } = setup()
  hook.pause()
  size.height = 400
  size.top = 0
  el.dispatchEvent(new CustomEvent("scrollintent", { detail: { type: "end" } }))
  expect(hook.userScrolled()).toBe(false)
})
