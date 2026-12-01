import type { Prompt } from "@/context/prompt-state"

export function draftTitle(prompt: Prompt) {
  let title = ""
  let length = 0
  let space = false
  for (const part of prompt) {
    if (part.type === "image") continue
    for (const char of part.content) {
      if (/\s/.test(char)) {
        space = length > 0
        continue
      }
      if (space) {
        title += " "
        if (++length === 250) return title
        space = false
      }
      title += char
      if (++length === 250) return title
    }
  }
  return title || undefined
}
