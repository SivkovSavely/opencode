import type { useMarkdown } from "../context/markdown"
import { writeClipboard } from "./copy"
import { INITIAL_COPY_FEEDBACK_STATE, transitionCopyFeedback } from "./copy-machine"

const absolute = /^(?:\/|[a-z]:[/\\])/i

function resolvePath(path: string, directory: string) {
  const relative = !absolute.test(path)

  if (relative && !absolute.test(directory)) return
  const joined = relative ? `${directory.replace(/\/$/, "")}/${path}` : path
  const source = joined.startsWith("/") ? joined : joined.replaceAll("\\", "/")

  if (/^\/\/|[\x00-\x1f\x7f-\x9f]/.test(source)) return
  const prefix = source.startsWith("/") ? "/" : source.slice(0, 3)
  const parts: string[] = []

  for (const part of source.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue

    if (part === "..") parts.pop()
    else parts.push(part)
  }

  return prefix + parts.join("/")
}

export function setupLocalLinks(root: HTMLDivElement, markdown: ReturnType<typeof useMarkdown>) {
  let state = INITIAL_COPY_FEEDBACK_STATE

  const activate = (event: MouseEvent | KeyboardEvent) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return
    const key = event instanceof KeyboardEvent

    if (key ? event.key !== "Enter" : event.button !== 0) return
    const link = event.target.closest<HTMLAnchorElement>("a[data-local-link]")

    if (!link) {
      if (key || event.target.closest("a")) return
      const code = event.target.closest(':not(pre) > code[data-inline-code-kind="path"]')
      const path = code?.textContent?.trim()

      if (!path || !markdown?.openLocalFile) return
      event.preventDefault()

      return markdown.openLocalFile(path)
    }

    const path = link.dataset.localLink

    if (!path || (key && link !== event.target)) return
    const owner = markdown?.pathCopy

    if (!owner || !link.hasAttribute("data-copy-path")) {
      if (!markdown?.openLocalFile) return
      event.preventDefault()

      return markdown.openLocalFile(path)
    }

    event.preventDefault()

    if (key && (event.repeat || event.isComposing || document.activeElement !== link)) return

    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || document.getSelection()?.isCollapsed === false)
      return
    const text = resolvePath(path, owner.directory)

    if (!text) return
    const next = transitionCopyFeedback(state, { type: "copy.requested", text })
    state = next.state

    for (const effect of next.effects) {
      if (effect.type !== "write") continue

      const settle = (copied: boolean) => {
        const result = transitionCopyFeedback(state, {
          type: copied ? "copy.succeeded" : "copy.failed",
          attempt: effect.attempt,
        })

        if (state === result.state) return
        // Toast lifetime belongs to the host, not the button reset timer.
        state = transitionCopyFeedback(result.state, { type: "disposed" }).state

        if (markdown?.pathCopy === owner && link.isConnected && root.contains(link) && link.dataset.localLink === path)
          owner.report(copied)
      }

      void Promise.try(() =>
        navigator.clipboard ? navigator.clipboard.writeText(text).then(() => true) : writeClipboard(text),
      ).then(settle, () => settle(false))
    }
  }

  root.addEventListener("click", activate)
  root.addEventListener("keydown", activate)

  return () => {
    state = transitionCopyFeedback(state, { type: "disposed" }).state
    root.removeEventListener("click", activate)
    root.removeEventListener("keydown", activate)
  }
}
