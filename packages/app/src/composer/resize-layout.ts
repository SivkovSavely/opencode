import { createEffect, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { clampHeight, type Category } from "./resize-machine"

export function createComposerLayout(category: Category, preferred: () => number | undefined) {
  let root!: HTMLDivElement
  const [box, setBox] = createStore({ max: 4096, auto: 60, anchor: 0, room: 0 })
  const current = createMemo(() => clampHeight(preferred() ?? box.auto, box.max))
  const top = () => box.anchor - (current() - Math.min(box.auto, box.max)) / 2

  onMount(() => {
    const draft = category === "draft"

    const panel = root.closest<HTMLElement>(
      draft ? '[data-component="new-session"]' : '[data-slot="session-chat-panel"]',
    )

    const content = root.closest<HTMLElement>(
      draft ? '[data-slot="draft-content"]' : '[data-component="session-composer-dock"]',
    )

    const viewport = root.querySelector<HTMLElement>('[data-component="composer-scroll"]')
    const editor = root.querySelector<HTMLElement>('[data-component="composer-editor"]')

    if (!panel || !content || !viewport || !editor) return

    let width = 0
    let previous = 0

    const measure = () => {
      if (!panel.clientHeight || !viewport.offsetHeight || viewport.parentElement?.hasAttribute("data-history-preview"))
        return
      const height = panel.clientHeight
      const chrome = content.offsetHeight - viewport.offsetHeight
      const above = root.getBoundingClientRect().top - content.getBoundingClientRect().top
      const anchor = Math.max(12, Math.min(height * 0.25375, height - chrome - 112))
      const below = height - chrome - anchor - 52
      // Both edges need room for half the growth, independent of how many lines are typed later.
      const limit = draft ? Math.min(60 + 2 * (anchor - 12), 2 * below - Math.min(180, below)) : height - chrome - 112
      const max = clampHeight(Math.floor(limit), 4096)
      const room = draft ? above : root.getBoundingClientRect().top - panel.getBoundingClientRect().top
      // Only reveal a caret that was visible before the viewport shrank. Never scroll the page or timeline.
      const before = previous
      previous = viewport.clientHeight

      if (previous < before && document.activeElement === editor) {
        const selection = document.getSelection()

        if (selection?.isCollapsed && selection.rangeCount && editor.contains(selection.anchorNode)) {
          const caret = selection.getRangeAt(0).getBoundingClientRect()
          const bottom = caret.bottom - viewport.getBoundingClientRect().top

          if (caret.height && bottom <= before && bottom > previous - 16) viewport.scrollTop += bottom - previous + 16
        }
      }

      setBox({ max, anchor, room })

      if (preferred() === undefined) setBox("auto", viewport.offsetHeight)
      // A manual box stays fixed while typing. Only actual reflow changes its centering baseline.
      else if (draft && editor.clientWidth !== width) {
        const range = document.createRange()
        range.selectNodeContents(editor)
        const style = getComputedStyle(editor)
        const line = parseFloat(style.lineHeight)

        const natural =
          Math.ceil(range.getBoundingClientRect().height / line) * line +
          parseFloat(style.paddingTop) +
          parseFloat(style.paddingBottom)

        setBox("auto", clampHeight(natural, 180))
      }

      width = editor.clientWidth
    }

    const observer = new ResizeObserver(measure)

    for (const element of [panel, content, viewport]) observer.observe(element)
    measure()
    onCleanup(() => observer.disconnect())

    if (draft) {
      createEffect(() => {
        content.style.top = `${top()}px`
      })
      onCleanup(() => content.style.removeProperty("top"))
    }
  })

  return {
    ref: (element: HTMLDivElement) => (root = element),
    current,
    max: () => box.max,
    style: () => ({
      "--composer-height": preferred() === undefined ? undefined : `${current()}px`,
      "--composer-limit": `${preferred() === undefined ? Math.min(box.max, 180) : box.max}px`,
      "--composer-suggestions-room": `${Math.max(64, Math.min(320, box.room + (category === "draft" ? top() : 0) - 16))}px`,
    }),
  }
}
