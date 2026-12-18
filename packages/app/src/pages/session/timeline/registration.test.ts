import { expect, test } from "bun:test"
import { createTimelineRegistration, type TimelineBinding } from "./registration"

function binding(): TimelineBinding {
  const viewport = document.createElement("div")
  const content = document.createElement("div")
  viewport.append(content)
  document.body.append(viewport)
  return {
    viewport,
    content,
    revealMessage: () => {},
    revealTarget: () => {},
    scrollToEnd: () => {},
    history: { capture: () => {}, restore: () => {}, cancel: () => {} },
  }
}

test("successor owns the entire bundle despite stale cleanup and late registration", () => {
  let active: TimelineBinding | undefined
  const claim = createTimelineRegistration((value) => (active = value))
  const first = claim(() => true)
  const second = claim(() => true)
  const a = binding()
  const b = binding()
  expect(first.update(a)).toBe(true)
  expect(second.update(b)).toBe(true)
  first.update(undefined)
  expect(first.update(a)).toBe(false)
  first.dispose()
  expect(active).toBe(b)
  expect(first.owns(a.viewport)).toBe(false)
  expect(second.owns(b.viewport)).toBe(true)
  second.dispose()
  expect(active).toBeUndefined()
  expect(second.update(b)).toBe(false)
  a.viewport.remove()
  b.viewport.remove()
})

test("rejects detached, mismatched and obsolete session bundles", () => {
  let active: TimelineBinding | undefined
  let current = true
  const registration = createTimelineRegistration((value) => (active = value))(() => current)
  const a = binding()
  a.viewport.remove()
  expect(registration.update(a)).toBe(false)
  document.body.append(a.viewport)
  expect(registration.update(a)).toBe(true)
  a.content.remove()
  expect(registration.update(a)).toBe(false)
  expect(active).toBeUndefined()
  a.viewport.append(a.content)
  current = false
  expect(registration.update(a)).toBe(false)
  expect(registration.owns(a.viewport)).toBe(false)
  a.viewport.remove()
})
