import type { ContextItem, Prompt, usePrompt } from "@/context/prompt"
import { unwrap } from "solid-js/store"

type PromptTarget = ReturnType<ReturnType<typeof usePrompt>["capture"]>

export function createPromptSubmissionState(input: {
  target: PromptTarget
  prompt: Prompt
  context: (ContextItem & { key: string })[]
}) {
  const initial = input.target
  const prompt = structuredClone(unwrap(input.prompt))
  const context = structuredClone(unwrap(input.context))
  let target = input.target
  let cleared: Prompt | undefined
  const unchanged = () =>
    JSON.stringify(initial.current()) === JSON.stringify(prompt) &&
    JSON.stringify(initial.context.items()) === JSON.stringify(context)
  let transferredChanges = false
  let transferredState: string | undefined
  let preserveDestination = false

  const transferChanges = () => {
    if (preserveDestination && target.dirty() && initial.dirty()) {
      // The session can be opened and edited before the draft's first admission completes.
      const separator = { type: "text" as const, content: "\n\n", start: 0, end: 0 }
      let end = 0
      target.set(
        [...target.current(), separator, ...initial.current()].map((part) => {
          if (part.type === "image") return part
          const start = end
          end += part.content.length
          return { ...part, start, end }
        }),
        target.cursor(),
      )
    } else if (!preserveDestination || !target.dirty()) target.set(initial.current(), initial.cursor())
    if (!preserveDestination) target.context.items().forEach((item) => target.context.remove(item.key))
    initial.context.items().forEach(({ key, ...item }) => {
      if (
        preserveDestination &&
        item.type === "file" &&
        item.comment?.trim() &&
        context.some((sent) => sent.key === key && JSON.stringify(sent) === JSON.stringify({ key, ...item }))
      ) {
        return
      }
      target.context.add(item)
    })
    transferredChanges = true
    transferredState = JSON.stringify([initial.current(), initial.context.items()])
  }

  return {
    prompt,
    context,
    unchanged,
    target: () => target,
    clear(preserveChanges = false) {
      const currentState = JSON.stringify([initial.current(), initial.context.items()])
      if (initial !== target && !unchanged() && transferredState !== currentState) transferChanges()
      if (preserveChanges && !unchanged() && !transferredChanges) return false
      if (initial !== target) initial.reset()
      if (!transferredChanges && !preserveDestination) target.reset()
      cleared = target.current()
      return true
    },
    retarget(next: PromptTarget, keepDestination = false) {
      if (next === initial) return
      target = next
      preserveDestination = keepDestination
      if (unchanged()) {
        if (!preserveDestination) context.forEach(next.context.add)
        return
      }
      transferChanges()
    },
    current: (value: PromptTarget) => target === value,
    restore() {
      if (cleared !== undefined && target.current() !== cleared) return
      return { target, prompt, context }
    },
  }
}
