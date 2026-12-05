import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { MAX_COMPOSER_HEIGHT, useSettings, type ComposerCategory } from "@/context/settings"
import { useLanguage } from "@/context/language"

export function createComposerResize(options: {
  category: () => ComposerCategory
  min: number
  draft?: { panel: () => HTMLElement; content: () => HTMLElement; autoMax: number }
}) {
  const settings = useSettings().appearance
  const [root, setRoot] = createSignal<HTMLElement>()
  const [editorRegion, setEditorRegion] = createSignal<HTMLElement>()
  const [bounds, setBounds] = createSignal({ max: MAX_COMPOSER_HEIGHT, panel: 0, chrome: 0, above: 0, composer: 0 })
  const [scroll, setScroll] = createSignal(0)
  const [autoHeight, setAutoHeight] = createSignal(options.min)
  const preferred = () => settings.composerHeight(options.category())
  const draftAnchor = () => {
    const { panel, chrome } = bounds()
    return Math.max(12, Math.min(panel * 0.25375, panel - chrome - options.min - 52))
  }
  const max = createMemo(() => {
    const { max, panel, chrome } = bounds()
    if (!options.draft || !panel) return Math.max(options.min, max)
    const anchor = draftAnchor()
    const roomBelow = panel - chrome - 52 - anchor
    // Both edges must have room to move by half the editor's growth. Bound the
    // top at the shortest automatic height and the bottom at the tallest, so
    // typing or clearing text never changes the manual limit.
    const fromTop = options.min + 2 * (anchor - 12)
    const fromBottom = 2 * roomBelow - Math.min(options.draft.autoMax, roomBelow)
    return Math.max(options.min, Math.floor(Math.min(max, fromTop, fromBottom)))
  })
  const baseline = () => Math.min(autoHeight(), max())
  const clamp = (height: number) => Math.max(options.min, Math.min(Math.round(height), max()))
  const height = createMemo(() => {
    const value = preferred()
    return value === undefined ? undefined : clamp(value)
  })

  createEffect(() => {
    const composer = root()
    const editor = editorRegion()
    if (!composer || !editor) return
    const dock = composer.closest<HTMLElement>('[data-component="session-prompt-dock"]')
    const panel = options.draft?.panel() ?? dock?.parentElement
    if (!panel) return
    const content = options.draft?.content() ?? dock!

    let editorWidth = 0
    let scrollportWidth = 0
    const measureDraft = () => {
      if (!options.draft || !editor.clientWidth) return
      // The editor box may already have the manual height (e.g. on reload).
      // Measure the laid-out lines, not that box, for the automatic anchor.
      const style = getComputedStyle(editor)
      const line = parseFloat(style.lineHeight)
      if (!line) return
      editorWidth = editor.offsetWidth
      scrollportWidth = editor.clientWidth
      const text = document.createRange()
      text.selectNodeContents(editor)
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      const natural = Math.ceil(text.getBoundingClientRect().height / line) * line + padding
      setAutoHeight(Math.max(options.min, Math.min(options.draft.autoMax, natural)))
    }
    const measure = () => {
      // Inactive panels can be mounted but hidden. Never use a zero-size layout as a drag baseline.
      if (!panel.clientHeight || !editor.offsetHeight) return
      // Only automatic mode follows wrapping changes caused by scrollbars.
      const auto = preferred() === undefined
      if (
        options.draft ? editorWidth !== editor.offsetWidth || (auto && scrollportWidth !== editor.clientWidth) : auto
      ) {
        if (options.draft) measureDraft()
        else setAutoHeight(editor.offsetHeight)
      }
      const fixed = options.draft
        ? 0
        : Array.from(panel.children).reduce((sum, child) => {
            if (child === dock || child.hasAttribute("data-composer-timeline")) return sum
            return sum + (child as HTMLElement).offsetHeight
          }, 0)
      // Subtract only non-editor space so a resize never feeds its own height back into the limit.
      const chrome = content.offsetHeight - editor.offsetHeight
      const above = composer.getBoundingClientRect().top - (options.draft ? content : panel).getBoundingClientRect().top
      const panelHeight = panel.clientHeight
      const composerHeight = composer.offsetHeight
      const max = Math.min(MAX_COMPOSER_HEIGHT, panelHeight - chrome - fixed - (options.draft ? 64 : 112))
      setBounds((old) =>
        old.max === max &&
        old.panel === panelHeight &&
        old.chrome === chrome &&
        old.above === above &&
        old.composer === composerHeight
          ? old
          : { max, panel: panelHeight, chrome, above, composer: composerHeight },
      )
    }
    const observer = new ResizeObserver(measure)
    observer.observe(panel)
    observer.observe(content)
    observer.observe(editor)
    if (!options.draft) {
      for (const child of panel.children) observer.observe(child)
    }
    untrack(measure)
    onCleanup(() => observer.disconnect())
    if (!options.draft) return
    createEffect(() => {
      if (preferred() === undefined) measureDraft()
    })
    const mutations = new MutationObserver(() => {
      if (preferred() === undefined) measureDraft()
    })
    mutations.observe(editor, { childList: true, characterData: true, subtree: true })
    const onScroll = () => setScroll(panel.scrollTop)
    onScroll()
    panel.addEventListener("scroll", onScroll, { passive: true })
    onCleanup(() => {
      mutations.disconnect()
      panel.removeEventListener("scroll", onScroll)
    })
  })

  const draftTop = () => {
    const { panel, chrome } = bounds()
    const editorHeight = height() ?? baseline()
    const start = draftAnchor() - (editorHeight - baseline()) / 2
    return Math.max(12, Math.min(start, panel - chrome - editorHeight - 52))
  }
  const current = () => height() ?? baseline()
  const suggestions = createMemo(() => {
    const { panel, above, composer } = bounds()
    if (!panel) return
    const top = above + (options.draft ? draftTop() - scroll() : 0)
    const below = panel - top - composer
    const openBelow = !!options.draft && top < 104 && below > top
    const space = openBelow ? below : top
    return { below: openBelow, maxHeight: Math.max(40, Math.min(320, Math.floor(space - 12))) }
  })
  return {
    setRoot,
    setEditorRegion,
    height,
    availableHeight: max,
    min: options.min,
    max,
    current,
    reset: () => settings.setComposerHeight(options.category(), undefined),
    set: (value: number) => {
      const next = clamp(value)
      if (next !== current()) settings.setComposerHeight(options.category(), next)
    },
    begin: () => {
      const start = current()
      const resize = settings.beginComposerResize(options.category())
      return {
        move: (dy: number) => {
          const next = clamp(start - dy * (options.draft ? 2 : 1))
          resize.preview(next === start ? undefined : next)
        },
        finish: resize.finish,
      }
    },
    // Keep the original percent-based layout when it fits. On short panels, leave room
    // for the project controls and provider tip, then let the whole draft block scroll.
    draftTop: () => (bounds().panel ? `${draftTop()}px` : "25.375%"),
    suggestions,
  }
}

export type ComposerResize = ReturnType<typeof createComposerResize>

export function ComposerResizeHandle(props: { resize: ComposerResize }) {
  const language = useLanguage()
  let stop: ((commit: boolean) => void) | undefined
  let move: ((event: PointerEvent) => void) | undefined
  let pointer: number | undefined
  onCleanup(() => stop?.(false))

  return (
    <div
      data-component="composer-resize-handle"
      class="absolute inset-x-0 top-0 z-30 mx-auto grid h-3 w-14 -translate-y-1/2 cursor-row-resize touch-none place-items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-icon-info-active"
      role="separator"
      tabIndex={0}
      aria-label={language.t("ui.promptInput.label")}
      aria-orientation="horizontal"
      aria-valuemin={props.resize.min}
      aria-valuemax={props.resize.max()}
      aria-valuenow={props.resize.current()}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || stop) return
        event.preventDefault()
        const element = event.currentTarget
        pointer = event.pointerId
        element.setPointerCapture(pointer)
        const start = event.clientY
        const select = document.body.style.userSelect
        document.body.style.userSelect = "none"
        const drag = props.resize.begin()
        const cancel = () => stop?.(false)
        window.addEventListener("blur", cancel)
        move = (event) => {
          if (event.clientY !== start || moved) {
            moved = true
            drag.move(event.clientY - start)
          }
        }
        let moved = false
        stop = (commit) => {
          stop = undefined
          move = undefined
          pointer = undefined
          window.removeEventListener("blur", cancel)
          document.body.style.userSelect = select
          if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId)
          drag.finish(commit)
        }
      }}
      onPointerMove={(event) => {
        if (event.pointerId === pointer) move?.(event)
      }}
      onPointerUp={(event) => {
        if (event.pointerId === pointer) stop?.(true)
      }}
      onPointerCancel={(event) => {
        if (event.pointerId === pointer) stop?.(false)
      }}
      onLostPointerCapture={(event) => {
        if (event.pointerId === pointer) stop?.(false)
      }}
      onDblClick={() => props.resize.reset()}
      onKeyDown={(event) => {
        const key = event.key
        if (!["ArrowUp", "ArrowDown", "Home", "End", "Enter"].includes(key)) return
        event.preventDefault()
        event.stopPropagation()
        if (key === "Enter") return props.resize.reset()
        if (key === "Home") return props.resize.set(props.resize.min)
        if (key === "End") return props.resize.set(props.resize.max())
        props.resize.set(props.resize.current() + (key === "ArrowUp" ? 16 : -16))
      }}
    >
      <span class="pointer-events-none h-1 w-8 rounded-full bg-icon-weak" />
    </div>
  )
}
