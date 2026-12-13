import { createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { allocateWidths, transition, type StripMove, type StripRow, type StripState } from "./tab-strip-machine"

export function createStripLayout(input: {
  list: () => HTMLDivElement
  scroll: () => HTMLDivElement
  vertical: () => boolean
  version: () => string
  rows: () => StripRow[]
  commit: (move: StripMove) => void
}) {
  const [state, setState] = createSignal<StripState>({ type: "idle" })

  const rows = createMemo(() => {
    const current = state()

    return current.type === "dragging" ? current.rows : input.rows()
  })

  const elements = () => Array.from(input.list().querySelectorAll<HTMLElement>(":scope > [data-strip-key]"))
  const animations = new Map<HTMLElement, Animation>()

  const stop = () => {
    animations.forEach((animation) => animation.cancel())
    animations.clear()
  }

  // Compact container queries hide titles. Measure outside the strip at intrinsic width.
  const probe = document.createElement("span")
  probe.style.cssText = "position:fixed;inset:0 auto auto 0;visibility:hidden;white-space:pre;width:max-content"
  const widths = new WeakMap<HTMLElement, number>()

  function layout() {
    const list = input.list()
    const vertical = input.vertical()
    const gap = parseFloat(vertical ? getComputedStyle(list).rowGap : getComputedStyle(list).columnGap) || 0
    list.style.setProperty("--strip-gap", `${gap}px`)

    const items = Array.from(
      list.querySelectorAll<HTMLElement>(":scope > [data-strip-key], :scope > [data-titlebar-tab-slot]"),
    )

    if (!vertical) {
      const space = input.scroll().clientWidth - gap * (list.childElementCount - 1)

      const sizes = items.map((item) => {
        const header = item.hasAttribute("data-strip-header")
        const min = header ? 80 : 28

        if (item.querySelector('[data-editing="true"]') && widths.has(item)) return { width: widths.get(item)!, min }

        const lines = item.querySelectorAll(
          '[data-slot="tab-title"], [data-slot="tab-project"], [data-tab-group-chip], [data-tab-measure]',
        )

        const text = Math.max(
          0,
          ...Array.from(lines, (line) => {
            const style = getComputedStyle(line)
            probe.style.font = style.font
            probe.style.letterSpacing = style.letterSpacing
            probe.style.fontVariationSettings = style.fontVariationSettings
            probe.textContent = line.textContent

            return probe.getBoundingClientRect().width
          }),
        )

        const link = item.querySelector<HTMLElement>("[data-titlebar-tab-link]")
        const avatar = link?.firstElementChild
        const icon = avatar && !avatar.hasAttribute("data-titlebar-tab-title") ? 16 + 6 : 0

        const width = Math.ceil(text + (header ? min : 6 + icon + 28))
        widths.set(item, width)

        return { width, min }
      })

      const allocated = allocateWidths(sizes, space)
      items.forEach((item, index) => item.style.setProperty("--strip-width", `${allocated[index]}px`))
    }

    // Each header owns one continuous edge. Layout offsets ignore the flying row and any settling transforms.
    const start = (item: HTMLElement) => (vertical ? item.offsetTop : item.offsetLeft)
    const end = (item: HTMLElement) => start(item) + (vertical ? item.offsetHeight : item.offsetWidth)
    items.forEach((header, index) => {
      if (!header.hasAttribute("data-strip-header")) return
      const first = items[index + 1]
      let last = index

      while (items[last + 1]?.dataset.stripGroup === header.dataset.stripKey) last++

      const size =
        last === index ? 0 : Math.max(end(first), end(items[last])) - Math.min(start(first), start(items[last]))

      header.style.setProperty("--strip-edge", `${size}px`)
    })
  }

  let frame = 0

  function schedule() {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      layout()

      if (state().type !== "idle" || input.list().dataset.dragging) return
      input
        .list()
        .querySelector<HTMLElement>('[data-titlebar-tab-slot][data-active="true"]')
        ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" })
    })
  }

  let blocked: number | undefined

  onMount(() => {
    const list = input.list()
    const listeners = new AbortController()
    const signal = listeners.signal

    // Escape may precede pointerup by any amount. A new press starts a fresh gesture.
    list.addEventListener(
      "pointerdown",
      () => {
        blocked = undefined
      },
      { capture: true, signal },
    )
    list.addEventListener(
      "click",
      (event) => {
        if (blocked === undefined || event.pointerId !== blocked) return
        blocked = undefined
        event.preventDefault()
        event.stopPropagation()
      },
      { capture: true, signal },
    )
    list.addEventListener(
      "touchmove",
      (event) => {
        if (event.touches.length === 1 && event.cancelable && state().type === "dragging") event.preventDefault()
      },
      { passive: false, signal },
    )

    document.body.append(probe)
    const observer = new ResizeObserver(schedule)
    observer.observe(input.scroll())
    const mutations = new MutationObserver(schedule)
    mutations.observe(input.list(), {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-active", "data-editing", "data-orientation", "data-dragging", "data-strip-group"],
    })
    mutations.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "dir", "class"] })
    document.fonts?.addEventListener("loadingdone", schedule)
    schedule()
    onCleanup(() => {
      listeners.abort()
      probe.remove()
      observer.disconnect()
      mutations.disconnect()
      document.fonts?.removeEventListener("loadingdone", schedule)
      cancelAnimationFrame(frame)
      stop()
    })
  })

  let cancel = () => {}

  createEffect(() => {
    input.version()
    stop()
    cancel()
  })
  onCleanup(() => cancel())

  function press(event: PointerEvent) {
    if (event.button || !event.isPrimary || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return

    if (
      !(event.target instanceof Element) ||
      event.target.closest(
        '[data-slot="tab-close"], [data-group-menu-trigger], [data-no-drag], input, [contenteditable]',
      )
    )
      return
    const source = event.target.closest<HTMLElement>("[data-strip-key]")
    const key = source?.dataset.stripKey

    if (!source || !key || state().type !== "idle") return
    stop()
    const touch = event.pointerType === "touch"
    const held = performance.now() + 220
    const vertical = input.vertical()
    const list = input.list()
    const scroll = input.scroll()
    const sign = !vertical && getComputedStyle(list).direction === "rtl" ? -1 : 1
    const point = (e: PointerEvent) => (vertical ? e.clientY : e.clientX)
    const origin = () => (vertical ? list.getBoundingClientRect().top : list.getBoundingClientRect().left)
    const offset = (el: HTMLElement) => (vertical ? el.offsetTop : el.offsetLeft)
    const length = (el: HTMLElement) => (vertical ? el.offsetHeight : el.offsetWidth)
    const grab = point(event) - origin() - offset(source)
    const version = input.version()
    let pointer = point(event)
    let tick = 0
    setState(transition(state(), { type: "press", key, rows: rows(), version, at: sign * (pointer - origin()) }).state)

    function update(release = false) {
      const current = state()

      if (current.type === "idle") return
      const items = elements()
      const at = sign * (pointer - origin())

      const slots = items.map((item) => {
        const start = sign * offset(item) - (sign < 0 ? length(item) : 0)

        return { start, end: start + length(item) }
      })

      const next = transition(
        current,
        release ? { type: "release", version: input.version() } : { type: "move", slots, at },
      )

      const changed = next.state !== current
      const before = changed ? items.map((item) => item.getBoundingClientRect()) : []

      if (changed) {
        stop()

        if (next.move && current.rows !== input.rows()) input.commit(next.move)
        setState(next.state)
        layout()
      }

      const flying = next.state.type === "dragging"
      const viewport = scroll.getBoundingClientRect()
      const start = vertical ? viewport.top : viewport.left
      const end = vertical ? viewport.bottom : viewport.right
      const delta = Math.max(start, Math.min(end - length(source!), pointer - grab)) - origin() - offset(source!)

      const reduced =
        document.documentElement.dataset.motion === "reduce" ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches

      items.forEach((item, index) => {
        const carry = flying && (item === source || item.dataset.stripGroup === key)
        item.style.translate = carry ? (vertical ? `0 ${delta}px` : `${delta}px`) : ""
        item.toggleAttribute("data-strip-flying", carry)

        if (!changed || carry || reduced) return
        const rect = item.getBoundingClientRect()
        const x = before[index].left - rect.left
        const y = before[index].top - rect.top

        if (!x && !y) return
        animations.set(
          item,
          item.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: "none" }], {
            duration: 180,
            easing: "cubic-bezier(.2,0,0,1)",
          }),
        )
      })
      cancelAnimationFrame(tick)

      if (!flying) return
      const step = pointer < start + 24 ? -12 : pointer > end - 24 ? 12 : 0

      if (step)
        tick = requestAnimationFrame(() => {
          const previous = origin()

          if (vertical) scroll.scrollTop += step
          else scroll.scrollLeft += step

          if (origin() !== previous) update()
        })
    }

    const listeners = new AbortController()
    const options = { signal: listeners.signal, capture: true }

    const finish = (release: boolean) => {
      listeners.abort()
      cancel = () => {}

      cancelAnimationFrame(tick)

      if (state().type === "dragging") blocked = event.pointerId

      if (release) return update(true)
      stop()
      setState(transition(state(), { type: "cancel" }).state)
      elements().forEach((item) => {
        item.style.translate = ""
        item.removeAttribute("data-strip-flying")
      })
    }

    cancel = () => finish(false)
    window.addEventListener(
      "pointermove",
      (e) => {
        if (e.pointerId !== event.pointerId) return

        if (touch && state().type === "pressed") {
          if (Math.hypot(e.clientX - event.clientX, e.clientY - event.clientY) < 8) return

          if (performance.now() < held) return cancel()
        }

        pointer = point(e)
        update()
      },
      options,
    )
    window.addEventListener(
      "pointerup",
      (e) => {
        if (e.pointerId === event.pointerId) finish(true)
      },
      options,
    )
    window.addEventListener("pointercancel", cancel, options)
    // Pressing a tab blurs the composer before the first pointer move.
    window.addEventListener("blur", cancel, { signal: listeners.signal })
    window.addEventListener("resize", cancel, options)
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") cancel()
      },
      options,
    )
    scroll.addEventListener(
      "scroll",
      () => {
        if (state().type === "dragging") update()
      },
      options,
    )
  }

  return { rows, press, dragging: () => state().type === "dragging" }
}
