export type Drag =
  | { type: "idle" }
  | { type: "drag"; id: string; pointer: number }
  | { type: "drop"; id: string; target: string }

export type Gesture =
  | { type: "press"; id: string; pointer: number }
  | { type: "release"; pointer: number; target?: string }
  | { type: "cancel" }
  | { type: "step"; ids: string[]; id: string; offset: number }
  | { type: "frame"; ids: string[] }

const idle: Drag = { type: "idle" }

type Result = { state: Drag; order?: string[] }

export function transition(state: Drag, event: Gesture): Result {
  if (event.type === "cancel") return { state: idle }

  if (event.type === "press" && state.type === "idle") {
    return { state: { type: "drag", id: event.id, pointer: event.pointer } }
  }

  if (event.type === "release" && state.type === "drag" && state.pointer === event.pointer) {
    if (!event.target || state.id === event.target) return { state: idle }

    return { state: { type: "drop", id: state.id, target: event.target } }
  }

  if (event.type === "step" && state.type === "idle") {
    const from = event.ids.indexOf(event.id)

    return move(event.ids, from, from + event.offset)
  }

  if (event.type === "frame" && state.type === "drop") {
    return move(event.ids, event.ids.indexOf(state.id), event.ids.indexOf(state.target))
  }

  return { state }
}

function move(ids: string[], from: number, to: number) {
  if (from < 0 || to < 0 || to >= ids.length) return { state: idle }
  const order = ids.slice()
  order.splice(to, 0, ...order.splice(from, 1))

  return { state: idle, order }
}
