export type TimelineBinding = {
  viewport: HTMLDivElement
  content: HTMLDivElement
  revealMessage: (id: string) => void
  revealTarget: (target: { messageID: string; partID?: string }) => void
  scrollToEnd: () => void
  history: { capture: () => void; restore: (done: boolean) => void; cancel: () => void }
}

export function createTimelineRegistration(publish: (binding: TimelineBinding | undefined) => void) {
  let sequence = 0
  let latest = 0
  let active: { id: number; binding: TimelineBinding } | undefined
  return (current: () => boolean) => {
    const id = ++sequence
    let disposed = false
    const update = (binding: TimelineBinding | undefined) => {
      if (!binding) {
        if (active?.id !== id) return false
        active = undefined
        publish(undefined)
        return false
      }
      // A detached predecessor must never reclaim a successor's controller.
      if (disposed || !current() || id < latest) return false
      if (!binding.viewport.isConnected || !binding.viewport.contains(binding.content)) return update(undefined)
      latest = id
      active = { id, binding }
      publish(binding)
      return true
    }
    return {
      update,
      owns: (viewport: HTMLDivElement) =>
        !disposed && current() && active?.id === id && active.binding.viewport === viewport && viewport.isConnected,
      dispose: () => {
        disposed = true
        update(undefined)
      },
    }
  }
}

export type TimelineRegistration = ReturnType<ReturnType<typeof createTimelineRegistration>>

export function timelineConnection(
  registration: TimelineRegistration,
  read: () => TimelineBinding | undefined,
  cancel: () => void,
) {
  return (connected = true) => {
    // A removal can be delivered after the same node is already back in the DOM.
    const binding = connected ? read() : undefined
    if (binding?.viewport.isConnected) {
      registration.update(binding)
      return
    }
    registration.update(undefined)
    cancel()
  }
}
