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
  let paddingAnimation: Animation | undefined
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches
  const initial = axis(start, list.getBoundingClientRect())
  const gap = parseFloat(getComputedStyle(list)[vertical ? "rowGap" : "columnGap"]) || 0
  let lastProjection: number | undefined
  let point = start
  let next = entries
  let nextSibling = sourceRow.nextSibling
  const boundaries = new Map<string, HTMLElement>()
  list.dataset.tabGroupDragging = ""
  for (const el of carried) {
    el.dataset.tabCarried = ""
    el.dataset.tabPaddingTransition = ""
  }

  function updateBoundaries() {
    for (const entry of next) {
      if (entry.type !== "group") continue
      const members = entry.collapsed ? [] : entry.tabs.flatMap((tab) => rows.get(entryKey(tab)) ?? [])
      const visible = members.filter((el) => !el.hidden)
      if (!visible.length) {
        boundaries.get(entry.id)?.remove()
        boundaries.delete(entry.id)
        continue
      }
      const existing = boundaries.has(entry.id)
      let line = boundaries.get(entry.id)
      if (!line) {
        line = document.createElement("span")
        line.dataset.titlebarTabBoundary = ""
        line.dataset.groupId = entry.id
        line.setAttribute("aria-hidden", "true")
        list.append(line)
        boundaries.set(entry.id, line)
      }
      const rect = line.getBoundingClientRect()
      const container = list.getBoundingClientRect()
      const previous = existing
        ? {
            start: vertical ? rect.top - container.top + list.scrollTop : rect.left - container.left + list.scrollLeft,
            extent: vertical ? rect.height : rect.width,
          }
        : undefined
      const first = Math.min(...visible.map(offset))
      const last = Math.max(...visible.map((el) => offset(el) + size(el)))
      const start = first - (vertical ? 4 : rtl ? 0 : 6)
      const extent = last - first + (vertical ? 4 : 6)
      line.style.background = getComputedStyle(visible[0]).getPropertyValue("--tab-group-color")
      if (vertical) {
        line.style.top = `${start}px`
        line.style.height = `${extent}px`
      } else {
        line.style.left = `${start}px`
        line.style.width = `${extent}px`
      }
      if (previous && !(whole?.type === "group" && entry.id === whole.id) && !reduce) {
        line.getAnimations().forEach((animation) => animation.cancel())
        const shift = previous.start - start
        const scale = previous.extent / extent
        if (Math.abs(shift) >= 0.5 || Math.abs(scale - 1) >= 0.01) {
          line.animate(
            [
              {
                transform: vertical
                  ? `translateY(${shift}px) scaleY(${scale})`
                  : `translateX(${shift}px) scaleX(${scale})`,
              },
              { transform: "none" },
            ],
            {
              duration: 180,
              easing: "cubic-bezier(0.25, 1, 0.5, 1)",
            },
          )
        }
      }
      line.style.transformOrigin = "left top"
    }
  }
  updateBoundaries()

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
    paddingAnimation?.cancel()
    paddingAnimation = undefined
    for (const el of carried) {
      el.style.removeProperty("translate")
      delete el.dataset.tabCarried
      delete el.dataset.tabPaddingTransition
    }
    for (const animation of animations.values()) animation.cancel()
    for (const line of boundaries.values()) line.remove()
    boundaries.clear()
    delete list.dataset.tabGroupDragging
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
          const padding = vertical && !reduce ? getComputedStyle(sourceRow).paddingInlineStart : undefined
          const group = sourceRow.dataset.groupId
          const before = capture(Array.from(rows.values()).filter((el) => !moving.has(el)))
          next = projected
          render(next)
          updateBoundaries()
          if (padding !== undefined && group !== sourceRow.dataset.groupId) {
            paddingAnimation?.cancel()
            const end = getComputedStyle(sourceRow).paddingInlineStart
            if (padding !== end) {
              paddingAnimation = sourceRow.animate([{ paddingInlineStart: padding }, { paddingInlineStart: end }], {
                duration: 180,
                easing: "cubic-bezier(0.25, 1, 0.5, 1)",
              })
            }
          }
          nextSibling = sourceRow.nextSibling
          lastProjection = at
          flip(before)
        }
      }
      for (const [el, origin] of moving) {
        const delta = origin - offset(el) + constrained
        el.style.translate = vertical ? `0 ${delta}px` : `${delta}px 0`
      }
      if (whole?.type === "group") {
        boundaries
          .get(whole.id)
          ?.style.setProperty(
            "translate",
            vertical
              ? `0 ${moving.get(sourceRow)! - offset(sourceRow) + constrained}px`
              : `${moving.get(sourceRow)! - offset(sourceRow) + constrained}px 0`,
          )
      }
    },
    settle(commit: boolean, updateLayout: () => void) {
      const before = capture(Array.from(rows.values()))
      const padding = vertical && !reduce ? getComputedStyle(sourceRow).paddingInlineStart : undefined
      const group = sourceRow.dataset.groupId
      for (const el of carried) {
        el.style.removeProperty("translate")
        delete el.dataset.tabCarried
      }
      for (const animation of animations.values()) animation.cancel()
      animations.clear()
      let active = true
      const cancel = () => {
        if (!active) return
        active = false
        for (const animation of animations.values()) animation.cancel()
        animations.clear()
        paddingAnimation?.cancel()
        paddingAnimation = undefined
        for (const el of carried) delete el.dataset.tabPaddingTransition
        for (const line of boundaries.values()) {
          line.getAnimations().forEach((animation) => animation.cancel())
          line.remove()
        }
        boundaries.clear()
        delete list.dataset.tabGroupDragging
      }
      // onDragEnd batches the persisted commit and removal of the projection.
      queueMicrotask(() => {
        if (!active || !list.isConnected) return cancel()
        updateLayout()
        if (!commit) {
          next = entries
          updateBoundaries()
        }
        if (padding !== undefined && sourceRow.isConnected) {
          if (group !== sourceRow.dataset.groupId) {
            paddingAnimation?.cancel()
            paddingAnimation = undefined
          }
          if (!paddingAnimation && commit && group === sourceRow.dataset.groupId) {
            paddingAnimation = sourceRow
              .getAnimations()
              .find((animation) =>
                (animation.effect as KeyframeEffect)
                  .getKeyframes()
                  .some((frame) =>
                    ["paddingInlineStart", "padding-inline-start", "paddingLeft", "paddingRight"].some(
                      (property) => property in frame,
                    ),
                  ),
              )
          }
          if (!paddingAnimation) {
            sourceRow.style.paddingInlineStart = padding
            getComputedStyle(sourceRow).paddingInlineStart
            sourceRow.style.removeProperty("padding-inline-start")
          }
          if (paddingAnimation) {
            const animation = paddingAnimation
            animation.onfinish = () => {
              if (!sourceRow.hasAttribute("data-tab-carried")) delete sourceRow.dataset.tabPaddingTransition
              if (paddingAnimation === animation) paddingAnimation = undefined
            }
          }
        }
        flip(before)
        const primary = Array.from(animations.values())
        const finalEntries = commit ? next : entries
        const lines: Animation[] = []
        for (const [id, line] of boundaries) {
          const entry = finalEntries.find((item) => item.type === "group" && item.id === id)
          const members =
            entry?.type === "group" && !entry.collapsed
              ? entry.tabs.flatMap((tab) => rows.get(entryKey(tab)) ?? []).filter((el) => !el.hidden)
              : []
          if (!members.length) {
            line.remove()
            continue
          }
          const current = line.getBoundingClientRect()
          line.getAnimations().forEach((animation) => animation.cancel())
          line.style.removeProperty("translate")
          const first = Math.min(...members.map(offset))
          const last = Math.max(...members.map((el) => offset(el) + size(el)))
          const start = first - (vertical ? 4 : rtl ? 0 : 6)
          const extent = last - first + (vertical ? 4 : 6)
          if (vertical) {
            line.style.top = `${start}px`
            line.style.height = `${extent}px`
          } else {
            line.style.left = `${start}px`
            line.style.width = `${extent}px`
          }
          line.style.transformOrigin = "left top"
          const target = line.getBoundingClientRect()
          const dx = current.left - target.left
          const dy = current.top - target.top
          const sx = target.width ? current.width / target.width : 1
          const sy = target.height ? current.height / target.height : 1
          const transform = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`
          line.style.transform = transform
          line.getBoundingClientRect()
          const animation = line.animate([{ transform }, { transform: "none" }], {
            duration: reduce ? 0 : 180,
            easing: "cubic-bezier(0.25, 1, 0.5, 1)",
          })
          animation.onfinish = () => line.style.removeProperty("transform")
          lines.push(animation)
        }
        Promise.allSettled([...primary, ...lines].map((animation) => animation.finished)).then(() => {
          if (!active) return
          for (const line of boundaries.values()) line.remove()
          boundaries.clear()
          delete list.dataset.tabGroupDragging
          if (!paddingAnimation || paddingAnimation.playState === "finished")
            for (const el of carried) delete el.dataset.tabPaddingTransition
        })
      })
      return cancel
    },
    dispose,
  }
}
