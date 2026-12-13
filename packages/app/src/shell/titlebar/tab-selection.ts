import { sameDirectory } from "@opencode/util/path"

export type TabSelection = { keys: string[]; anchor?: string }

export function selectTabs(
  state: TabSelection,
  visible: string[],
  active: string | undefined,
  key: string,
  range: boolean,
): TabSelection {
  if (!range) {
    const keys = state.keys.filter((item) => visible.includes(item) && item !== key)

    if (!state.keys.includes(key)) keys.push(key)

    return { keys, anchor: key }
  }

  const anchor = [state.anchor, active].find((item) => item && visible.includes(item)) ?? key
  const start = visible.indexOf(anchor)
  const end = visible.indexOf(key)

  return { anchor, keys: visible.slice(Math.min(start, end), Math.max(start, end) + 1) }
}

export function menuKeys(keys: string[], order: string[], target: string) {
  return keys.includes(target) ? order.filter((key) => keys.includes(key)) : [target]
}

export function openedProject<T extends { worktree: string }>(
  opened: readonly T[],
  directory: string,
  resolved?: string,
) {
  return (
    opened.find((item) => sameDirectory(item.worktree, directory)) ??
    (resolved ? opened.find((item) => sameDirectory(item.worktree, resolved)) : undefined)
  )
}
