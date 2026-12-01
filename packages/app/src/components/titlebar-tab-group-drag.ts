import { entryKey, projectMove, type TabDestination, type TabEntry } from "@/context/tab-groups"

type Point = { x: number; y: number }
const selector = "[data-tab-row]:not([hidden])"

export function startGroupDrag(
  list: HTMLElement,
  viewport: HTMLElement,
  entries: TabEntry[],
  source: string,
  vertical: boolean,
  start: Point,
) {
  const rows = new Map(Array.from(list.querySelectorAll<HTMLElement>(selector), (el) => [el.dataset.tabRow!, el]))
  const sourceRow = rows.get(source)
  if (!sourceRow) return
  const rtl = !vertical && getComputedStyle(list).direction === "rtl"
  const axis = (point: Point, rect: DOMRect) =>
    vertical ? point.y - rect.top : rtl ? rect.right - point.x : point.x - rect.left
  const offset = (el: HTMLElement) => (vertical ? el.offsetTop : el.offsetLeft)
  const size = (el: HTMLElement) => (vertical ? el.offsetHeight : el.offsetWidth)
  const measure = (key: string) => {
    const el = rows.get(key)
    if (!el) return
    return { key, head: rtl ? list.clientWidth - offset(el) - size(el) : offset(el), size: size(el) }
  }
  const whole = entries.find((entry) => entry.type === "group" && entry.id === source)
  const carried = [
    sourceRow,
    ...(whole?.type === "group" ? whole.tabs.flatMap((tab) => rows.get(entryKey(tab)) ?? []) : []),
  ]
  const moving = new Map(carried.map((el) => [el, offset(el)]))
  const carriedFirst = Math.min(...moving.values())
  const carriedLast = Math.max(...carried.map((el) => offset(el) + size(el)))
  const animations = new Map<HTMLElement, Animation>()
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches
  const initial = axis(start, list.getBoundingClientRect())
  const gap = parseFloat(getComputedStyle(list)[vertical ? "rowGap" : "columnGap"]) || 0
  let lastProjection: number | undefined
  let point = start
  let next = entries
  let nextSibling = sourceRow.nextSibling
  for (const el of carried) el.dataset.tabCarried = ""

  function target(at: number, current: TabEntry[]): TabDestination | undefined {
    // Hit-test layout offsets, not FLIP transforms or the row following the pointer.
    const origin = measure(source)!
    const carriedEnd = whole && carried.length > 1 ? measure(carried.at(-1)!.dataset.tabRow!)! : origin
    if (at >= origin.head && at <= carriedEnd.head + carriedEnd.size) return
    for (const entry of current) {
      const key = entryKey(entry)
      if (key === source) continue
      const header = measure(key)
      if (!header) continue
      const members =
        entry.type === "group" && !entry.collapsed ? entry.tabs.flatMap((tab) => measure(entryKey(tab)) ?? []) : []
      const last = members.at(-1) ?? header
      const end = last.head + last.size
      if (whole || entry.type !== "group" || entry.collapsed) {
        if (at < (header.head + end) / 2) return { before: key }
        continue
      }
      if (at < header.head + header.size * 0.3) return { before: key }
      if (at > end + (members.length ? gap / 2 : -header.size * 0.3)) continue
      const before = members.find((item) => at < item.head + item.size / 2)?.key
      return { group: key, before }
    }
    return {}
  }

  function flip(positions: Map<HTMLElement, DOMRect>) {
    for (const [el, start] of positions) {
      const end = el.getBoundingClientRect()
      if (!end.width || !end.height) continue
      const delta = vertical ? start.top - end.top : start.left - end.left
      if (Math.abs(delta) < 0.5) continue
      const translate = vertical ? `translateY(${delta}px)` : `translateX(${delta}px)`
      animations.set(
        el,
        el.animate([{ transform: translate }, { transform: "none" }], {
          duration: 180,
          easing: "cubic-bezier(0.25, 1, 0.5, 1)",
        }),
      )
    }
  }

  function capture(elements: HTMLElement[]) {
    if (reduce) return new Map<HTMLElement, DOMRect>()
    const positions = new Map(elements.map((el) => [el, el.getBoundingClientRect()]))
    for (const el of elements) {
      animations.get(el)?.cancel()
      animations.delete(el)
    }
    return positions
  }

  function dispose() {
    for (const el of carried) {
      el.style.removeProperty("translate")
      delete el.dataset.tabCarried
    }
    for (const animation of animations.values()) animation.cancel()
  }

  return {
    get result() {
      return next
    },
    restoreProjectedDOM() {
      // The pinned Solid provider restores the sortable source's pre-drag sibling
      // before onDragEnd. Put it back where Solid's keyed list expects it before
      // committing or discarding the projection.
      if (
        sourceRow.parentNode === list &&
        sourceRow.nextSibling !== nextSibling &&
        (!nextSibling || nextSibling.parentNode === list)
      ) {
        list.insertBefore(sourceRow, nextSibling)
      }
    },
    move(render: (entries: TabEntry[]) => void, position?: Point) {
      if (position) point = position
      const rect = list.getBoundingClientRect()
      const at = axis(point, rect)
      const view = viewport.getBoundingClientRect()
      // Feedback:none leaves no dnd-kit shape to constrain. Clamp the carried block
      // against the scroller in the same space as layout offsets, including autoscroll.
      const low = (vertical ? view.top - rect.top : view.left - rect.left) - carriedFirst
      const high = (vertical ? view.bottom - rect.top : view.right - rect.left) - carriedLast
      const raw = (rtl ? -1 : 1) * (at - initial)
      const constrained = Math.min(Math.max(raw, Math.min(low, high)), Math.max(low, high))
      // A projection moves its own hit zones. Require a small pointer/scroll movement
      // before considering the newly shifted geometry again.
      const candidate =
        lastProjection === undefined || Math.abs(at - lastProjection) >= 4 ? target(at, next) : undefined
      if (candidate) {
        const projected = projectMove(next, source, candidate)
        if (projected !== next) {
          const before = capture(Array.from(rows.values()).filter((el) => !moving.has(el)))
          next = projected
          render(next)
          nextSibling = sourceRow.nextSibling
          lastProjection = at
          flip(before)
        }
      }
      for (const [el, origin] of moving) {
        const delta = origin - offset(el) + constrained
        el.style.translate = vertical ? `0 ${delta}px` : `${delta}px 0`
      }
    },
    settle() {
      const before = capture(Array.from(rows.values()))
      dispose()
      // onDragEnd batches the persisted commit and removal of the projection.
      queueMicrotask(() => {
        if (list.isConnected) flip(before)
      })
    },
    dispose,
  }
}
