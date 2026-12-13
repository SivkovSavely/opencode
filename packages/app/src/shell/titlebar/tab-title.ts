import { isFallbackTitle } from "@opencode/util/session-title-fallback"
import { containsDirectory, getFilename, sameDirectory } from "@opencode/util/path"
import type { Prompt } from "@/composer/state"

export function draftTitle(prompt: Prompt) {
  let title = ""
  let length = 0
  let space = false

  for (const part of prompt) {
    if (!("content" in part)) continue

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

type Checkout = { directory: string; id: string; canonical: string }

export function workspaceLabel(
  alias: string,
  target: Checkout | undefined,
  result?: { target: Checkout; location: { directory: string; project: Checkout } },
) {
  if (!target || result?.target !== target) return alias
  const { directory, project } = result.location

  if (
    !sameDirectory(directory, target.directory) ||
    project.id !== target.id ||
    !sameDirectory(project.canonical, target.canonical) ||
    sameDirectory(project.directory, project.canonical) ||
    !containsDirectory(project.directory, directory)
  )
    return alias

  return `${alias} \u00b7 ${getFilename(project.directory)}`
}

export function sessionTabTitle(title: string | undefined, fallback: string) {
  return !title || isFallbackTitle(title) ? fallback : title
}
