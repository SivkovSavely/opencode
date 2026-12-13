import { matchKeybind, parseKeybind } from "./command"

export function promptDelivery(event: KeyboardEvent, touch: boolean) {
  if (touch || event.key !== "Enter" || event.shiftKey) return

  if (event.ctrlKey || event.metaKey) return { alternate: true }

  if (event.altKey) return { first: true }
}

export function promptDefault(id: string, swapped: boolean) {
  if (id === "prompt.send") return swapped ? "shift+enter" : "enter"

  if (id === "prompt.newline") return swapped ? "enter" : "shift+enter"
}

// Settings lists these shortcuts, but only the focused editor dispatches them.
export function promptKeys(swapped: boolean, send?: string, newline?: string) {
  const submit = parseKeybind(send ?? promptDefault("prompt.send", swapped)!)
  const line = parseKeybind(newline ?? promptDefault("prompt.newline", swapped)!)

  return (event: KeyboardEvent, list?: "active" | "empty", text = "") => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    const modified = event.metaKey || event.ctrlKey || event.altKey
    const enter = event.key === "Enter"
    const lf = matchKeybind(line, event)
    // Native alternate and first delivery are independent of the primary binding.
    const send = matchKeybind(submit, event) || (!lf && enter && modified && !event.shiftKey)

    if (send && event.repeat) return "consume"

    if (list && send && /^\s*\/queue(?:\s|$)/.test(text)) return "send"

    if (list === "active" && !modified && !event.shiftKey && (enter || event.key === "Tab"))
      return event.repeat ? "consume" : "complete"

    if (send) return list === "empty" ? "consume" : "send"

    if (lf) return "newline"

    if (enter && !modified) return "consume"
  }
}
