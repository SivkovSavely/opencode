import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createTimelineFollow } from "./follow"
import { createScrollGesture, scrollKeyOwner } from "./gesture"

test("a second downward input before scroll delivery preserves progress to the end", () => {
  createRoot((dispose) => {
    const follow = createTimelineFollow(() => "session")
    const gesture = createScrollGesture(follow)
    const root = { scrollTop: 960, scrollHeight: 1500, clientHeight: 500 }
    follow.dispatch({ type: "detach" })
    gesture.intent(root, false)
    root.scrollTop = 1000
    gesture.intent(root, false)
    gesture.scroll(root)
    expect(follow.following()).toBe(true)
    dispose()
  })
})

test.each([
  { direction: "up", from: 1000, to: 995, following: false },
  { direction: "down", from: 995, to: 1000, following: true },
])("a thumb drag $direction released before scroll delivery owns its final movement", ({ from, to, following }) => {
  createRoot((dispose) => {
    const follow = createTimelineFollow(() => "session")
    const gesture = createScrollGesture(follow)
    const root = { scrollTop: from, scrollHeight: 1500, clientHeight: 500 }
    gesture.sample(root)

    if (from < 1000) follow.dispatch({ type: "detach" })
    gesture.press(root)
    root.scrollTop = to
    gesture.release(root)
    gesture.scroll(root)
    expect(follow.following()).toBe(following)
    root.scrollTop = from
    gesture.scroll(root)
    expect(follow.following()).toBe(following)
    dispose()
  })
})

test("an inner edge only chains past ancestors that cannot consume or contain the gesture", () => {
  const root = document.createElement("div")
  const outer = document.createElement("div")
  const inner = document.createElement("div")
  root.append(outer)
  outer.append(inner)
  document.body.append(root)

  for (const element of [outer, inner]) {
    element.dataset.scrollable = ""
    Object.defineProperties(element, { clientHeight: { value: 100 }, scrollHeight: { value: 200 } })
  }

  outer.scrollTop = 50
  expect(scrollKeyOwner(root, inner, "up") === outer).toBe(true)
  outer.scrollTop = 0
  expect(scrollKeyOwner(root, inner, "up") === root).toBe(true)
  outer.style.setProperty("overscroll-behavior-y", "contain")
  expect(scrollKeyOwner(root, inner, "up") === outer).toBe(true)
  expect(scrollKeyOwner(root, inner, "down") === inner).toBe(true)
  root.remove()
})
