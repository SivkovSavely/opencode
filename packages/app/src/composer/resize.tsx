import { batch, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { clampHeight, idle, transition, type Category } from "./resize-machine"

export function createResizeGroup() {
  const [state, setState] = createSignal<ReturnType<typeof transition>["state"]>(idle)

  return {
    state,
    dispatch(event: Parameters<typeof transition>[1]) {
      const next = transition(state(), event)
      setState(next.state)

      return next.commit
    },
    preview(category: Category) {
      const drag = state()

      if (drag.type === "drag" && drag.start.category === category && drag.height !== drag.start.height)
        return drag.height
    },
  }
}

export function ComposerResizeHandle(props: {
  label: string
  category: Category
  group: ReturnType<typeof createResizeGroup>
  current: number
  max: number
  preferenceMax?: number
  onCommit: (height: number | undefined) => void
}) {
  let handle!: HTMLDivElement

  const owner = createMemo(() => {
    const state = props.group.state()

    return state.type === "drag" ? state.start : undefined
  })

  const cancel = (pointer: number) => props.group.dispatch({ type: "cancel", pointer })

  const reset = () => {
    const start = owner()

    if (start) cancel(start.pointer)
    props.onCommit(undefined)
  }

  createEffect(() => {
    const start = owner()

    if (!start || !handle.hasPointerCapture(start.pointer)) return
    const blur = () => cancel(start.pointer)
    const select = document.body.style.userSelect
    document.body.style.userSelect = "none"
    window.addEventListener("blur", blur)
    onCleanup(() => {
      window.removeEventListener("blur", blur)
      document.body.style.userSelect = select

      if (props.group.state().type === "drag" && owner() === start) cancel(start.pointer)

      if (handle.hasPointerCapture(start.pointer)) handle.releasePointerCapture(start.pointer)
    })
  })

  return (
    <div
      ref={handle}
      data-component="composer-resize-handle"
      class="absolute inset-x-0 top-0 z-30 mx-auto grid h-3 w-14 -translate-y-1/2 cursor-row-resize touch-none place-items-center rounded-sm"
      role="separator"
      tabIndex={0}
      aria-label={props.label}
      aria-orientation="horizontal"
      aria-valuemin={60}
      aria-valuemax={props.max}
      aria-valuenow={props.current}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return
        event.preventDefault()
        const start = owner()

        if (start) cancel(start.pointer)
        handle.setPointerCapture(event.pointerId)
        props.group.dispatch({
          type: "start",
          pointer: event.pointerId,
          category: props.category,
          height: props.current,
          max: props.max,
          limit: props.preferenceMax ?? props.max,
          y: event.clientY,
        })
      }}
      onPointerMove={(event) => {
        if (!owner()) return
        props.group.dispatch({ type: "move", pointer: event.pointerId, y: event.clientY })
      }}
      onPointerUp={(event) => {
        batch(() => {
          const height = props.group.dispatch({
            type: "release",
            pointer: event.pointerId,
            y: event.clientY,
          })

          if (height !== undefined) props.onCommit(height)
        })
      }}
      onPointerCancel={(event) => cancel(event.pointerId)}
      onLostPointerCapture={(event) => cancel(event.pointerId)}
      onDblClick={reset}
      onKeyDown={(event) => {
        if (!["ArrowUp", "ArrowDown", "Home", "End", "Enter"].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()

        if (event.key === "Enter") return reset()
        const start = owner()

        if (start) cancel(start.pointer)

        const bound = event.key === "Home" ? 60 : props.max

        const next =
          event.key === "Home" || event.key === "End" ? bound : props.current + (event.key === "ArrowUp" ? 16 : -16)

        const height = clampHeight(next, props.max)

        if (height !== props.current) props.onCommit(height)
      }}
    >
      <span class="pointer-events-none h-1 w-8 rounded-full bg-v2-text-text-faint" />
    </div>
  )
}
