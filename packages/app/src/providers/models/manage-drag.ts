import { useDialogLayer } from "@opencode/ui/context/dialog"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { transition, type Drag, type Gesture } from "./manage-machine"

export function createManageDrag(ids: () => string[], reorder: (move: () => string[] | undefined) => void) {
  const layer = useDialogLayer()
  const [state, setState] = createSignal<Drag>({ type: "idle" })
  const [target, setTarget] = createSignal<string>()
  let scroll: HTMLElement
  let x = 0
  let y = 0

  const at = (x: number, y: number) => {
    const card = scroll.ownerDocument.elementFromPoint(x, y)?.closest<HTMLElement>("[data-provider]")

    if (card && scroll.contains(card)) return card.dataset.provider
  }

  const dispatch = (event: Gesture) => {
    const result = transition(state(), event)
    setState(result.state)

    return result.order
  }

  const cancel = () => dispatch({ type: "cancel" })
  layer?.setEscapeHandler(() => {
    if (state().type === "idle") return false
    cancel()

    return true
  })
  onCleanup(cancel)

  createEffect(() => {
    const drag = state()

    if (drag.type === "idle") return

    if (layer?.closing() || !ids().includes(drag.id)) return cancel()

    if (drag.type === "drop") {
      const frame = requestAnimationFrame(() => {
        if (state() === drag) reorder(() => dispatch({ type: "frame", ids: scroll.isConnected ? ids() : [] }))
      })

      onCleanup(() => cancelAnimationFrame(frame))

      return
    }

    const tick = () => {
      const rect = scroll.getBoundingClientRect()
      setTarget(at(x, y))

      if (y < rect.top + 32) scroll.scrollTop -= 12

      if (y > rect.bottom - 32) scroll.scrollTop += 12
      frame = requestAnimationFrame(tick)
    }

    let frame = requestAnimationFrame(tick)
    window.addEventListener("blur", cancel)
    onCleanup(() => {
      window.removeEventListener("blur", cancel)
      cancelAnimationFrame(frame)
      setTarget(undefined)
    })
  })

  return {
    ref: (element: HTMLElement) => (scroll = element),
    target,
    press(id: string, event: PointerEvent & { currentTarget: HTMLButtonElement }) {
      if (event.button !== 0 || !event.isPrimary || state().type !== "idle" || !ids().includes(id)) return
      event.currentTarget.setPointerCapture(event.pointerId)
      x = event.clientX
      y = event.clientY
      dispatch({ type: "press", id, pointer: event.pointerId })
    },
    move(event: PointerEvent) {
      const drag = state()

      if (drag.type !== "drag" || drag.pointer !== event.pointerId) return
      x = event.clientX
      y = event.clientY
    },
    release(event: PointerEvent) {
      dispatch({ type: "release", pointer: event.pointerId, target: at(event.clientX, event.clientY) })
    },
    lost(event: PointerEvent) {
      const drag = state()

      if (drag.type === "drag" && drag.pointer === event.pointerId) cancel()
    },
    step(id: string, event: KeyboardEvent & { currentTarget: HTMLButtonElement }) {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
      event.preventDefault()
      event.stopPropagation()
      const offset = event.key === "ArrowUp" ? -1 : 1
      reorder(() => dispatch({ type: "step", ids: ids(), id, offset }))
      event.currentTarget.focus({ preventScroll: true })
      event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })
    },
  }
}
