import { observeElementOffset, type Virtualizer } from "@tanstack/solid-virtual"

export function observeElementOffsetReconnectAware<TScrollElement extends Element, TItemElement extends Element>(
  instance: Virtualizer<TScrollElement, TItemElement>,
  callback: (offset: number, isScrolling: boolean) => void,
  onConnection?: (connected: boolean) => void,
) {
  let active = true
  const element = instance.scrollElement
  const readOffset = (el: Element) =>
    instance.options.horizontal ? el.scrollLeft * (instance.options.isRtl ? -1 : 1) : el.scrollTop
  const deliver = (offset: number, isScrolling: boolean) => {
    if (!active) return
    // Core's debounced scroll-end replays the last event even if layout reset the viewport.
    callback(!isScrolling && element?.isConnected ? readOffset(element) : offset, isScrolling)
  }
  const cleanupOffset = observeElementOffset(instance, deliver)
  const targetWindow = instance.targetWindow
  const main = element?.closest("main")
  const root = main?.isConnected ? main : element?.ownerDocument.body
  if (element) onConnection?.(element.isConnected)
  if (!element || !targetWindow || !root)
    return () => {
      active = false
      cleanupOffset?.()
    }

  let removed = !element.isConnected
  let frame: number | undefined
  const clearCheck = () => {
    if (frame === undefined) return
    targetWindow.cancelAnimationFrame(frame)
    frame = undefined
  }
  const startCheck = () => {
    clearCheck()
    const deadline = targetWindow.performance.now() + instance.options.isScrollingResetDelay
    let framesAfterDeadline = 0
    const check = (time: number) => {
      frame = undefined
      if (element.isConnected) {
        const offset = readOffset(element)
        if (instance.scrollOffset === null || Math.abs(offset - instance.scrollOffset) > 1) callback(offset, false)
      }
      if (time >= deadline) framesAfterDeadline += 1
      if (framesAfterDeadline >= 2) return
      frame = targetWindow.requestAnimationFrame(check)
    }
    frame = targetWindow.requestAnimationFrame(check)
  }
  const observer = new targetWindow.MutationObserver((records) => {
    if (!active) return
    records.forEach((record) => {
      if (record.target === element || element.contains(record.target)) return
      if (mutationNodesContainElement(record.removedNodes, element)) {
        removed = true
        clearCheck()
        onConnection?.(false)
      }
      if (!removed || !element.isConnected || !mutationNodesContainElement(record.addedNodes, element)) return
      removed = false
      onConnection?.(true)
      startCheck()
    })
  })
  // Session routes are replaced below persistent main; body is the fallback for isolated hosts.
  observer.observe(root, { childList: true, subtree: true })

  return () => {
    active = false
    observer.disconnect()
    clearCheck()
    cleanupOffset?.()
  }
}

export function mutationNodesContainElement(nodes: Iterable<Node>, element: Element) {
  return [...nodes].some((node) => node === element || node.contains(element))
}
