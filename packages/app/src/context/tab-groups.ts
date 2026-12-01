import type { Tab } from "./tabs"
import { sessionHref } from "@/utils/session-route"

export type TabGroupColor = "orange" | "yellow" | "cyan" | "green" | "red" | "pink" | "blue" | "purple" | "gray"
export type TabGroup = {
  type: "group"
  id: string
  name: string
  color: TabGroupColor
  collapsed: boolean
  tabs: Tab[]
}
export type TabEntry = Tab | TabGroup

export const TAB_GROUP_COLORS: readonly TabGroupColor[] = [
  "orange",
  "yellow",
  "cyan",
  "green",
  "red",
  "pink",
  "blue",
  "purple",
  "gray",
]

export function groupColor(color: TabGroupColor): string {
  return `var(--v2-avatar-bg-${color})`
}

export const tabKey = (tab: Tab) =>
  tab.type === "draft" ? `draft:${tab.draftID}` : `${tab.server}\n${sessionHref(tab.server, tab.sessionId)}`
export const entryKey = (entry: TabEntry) => (entry.type === "group" ? entry.id : tabKey(entry))

export function flattenTabs(entries: readonly TabEntry[]): Tab[] {
  return entries.flatMap((entry) => (entry.type === "group" ? entry.tabs : [entry]))
}

export function groupForTab(entries: readonly TabEntry[], key: string): TabGroup | undefined {
  return entries.find((entry) => entry.type === "group" && entry.tabs.some((tab) => entryKey(tab) === key)) as
    | TabGroup
    | undefined
}

export function removeTabs(entries: readonly TabEntry[], keys: ReadonlySet<string>): TabEntry[] {
  return entries
    .map((entry) =>
      entry.type === "group" && entry.tabs.some((tab) => keys.has(tabKey(tab)))
        ? { ...entry, tabs: entry.tabs.filter((tab) => !keys.has(tabKey(tab))) }
        : entry,
    )
    .filter((entry) => entry.type === "group" || !keys.has(entryKey(entry)))
}

export function replaceTab(entries: readonly TabEntry[], key: string, next: Tab): TabEntry[] {
  if (!flattenTabs(entries).some((tab) => tabKey(tab) === key)) return [...entries]
  const replacement = tabKey(next)
  const without = replacement === key ? entries : removeTabs(entries, new Set([replacement]))
  return without.map((entry) => {
    if (entry.type !== "group") return tabKey(entry) === key ? next : entry
    if (!entry.tabs.some((tab) => tabKey(tab) === key)) return entry
    return { ...entry, tabs: entry.tabs.map((tab) => (tabKey(tab) === key ? next : tab)) }
  })
}

export function insertUngrouped(entries: readonly TabEntry[], tab: Tab, index: number): TabEntry[] {
  const existing = flattenTabs(entries).some((item) => entryKey(item) === entryKey(tab))
  if (existing) return [...entries]
  const target = Math.max(0, Math.min(index, flattenTabs(entries).length))
  let position = 0
  const at = entries.findIndex((entry) => {
    const size = entry.type === "group" ? entry.tabs.length : 1
    const before = target <= position || (entry.type === "group" && target <= position + size / 2)
    position += size
    return before
  })
  return at < 0 ? [...entries, tab] : [...entries.slice(0, at), tab, ...entries.slice(at)]
}

export function addTabsToGroup(entries: readonly TabEntry[], id: string, keys: ReadonlySet<string>): TabEntry[] {
  const destination = entries.find((entry) => entry.type === "group" && entry.id === id)
  if (!destination || destination.type !== "group") return [...entries]
  const selectedKeys = new Set<string>()
  const selected = flattenTabs(entries).filter((tab) => {
    const key = entryKey(tab)
    if (!keys.has(key) || selectedKeys.has(key) || destination.tabs.some((item) => entryKey(item) === key)) return false
    selectedKeys.add(key)
    return true
  })
  const remaining = removeTabs(entries, new Set(selected.map(entryKey)))
  return remaining.map((entry) =>
    entry.type === "group" && entry.id === id
      ? { ...entry, collapsed: false, tabs: [...entry.tabs, ...selected] }
      : entry,
  )
}

export function createGroup(
  entries: readonly TabEntry[],
  group: TabGroup,
  targetKey: string,
  keys: ReadonlySet<string>,
): TabEntry[] {
  const selectedKeys = new Set<string>()
  const selected = flattenTabs(entries).filter((tab) => {
    const key = entryKey(tab)
    if (!keys.has(key) || selectedKeys.has(key)) return false
    selectedKeys.add(key)
    return true
  })
  const sourceIndex = entries.findIndex((entry) =>
    entry.type === "group" ? entry.tabs.some((tab) => entryKey(tab) === targetKey) : entryKey(entry) === targetKey,
  )
  if (sourceIndex < 0 || !selected.length) return [...entries]
  const at = sourceIndex + (entries[sourceIndex]?.type === "group" ? 1 : 0)
  return [
    ...removeTabs(entries.slice(0, at), selectedKeys),
    { ...group, tabs: selected },
    ...removeTabs(entries.slice(at), selectedKeys),
  ]
}

export function ungroup(entries: readonly TabEntry[], id: string): TabEntry[] {
  return entries.flatMap((entry) => (entry.type === "group" && entry.id === id ? entry.tabs : [entry]))
}

export function removeFromGroups(entries: readonly TabEntry[], keys: ReadonlySet<string>): TabEntry[] {
  return entries.flatMap((entry) => {
    if (entry.type !== "group") return [entry]
    const selected = entry.tabs.filter((tab) => keys.has(tabKey(tab)))
    return selected.length
      ? [{ ...entry, tabs: entry.tabs.filter((tab) => !keys.has(tabKey(tab))) }, ...selected]
      : [entry]
  })
}

export type TabDestination = { before?: string; group?: string }

export function projectMove(entries: TabEntry[], source: string, destination: TabDestination): TabEntry[] {
  if (destination.before === source) return entries
  const item =
    entries.find((entry) => entryKey(entry) === source) ?? flattenTabs(entries).find((tab) => tabKey(tab) === source)
  if (!item) return entries
  const without =
    item.type === "group" ? entries.filter((entry) => entry !== item) : removeTabs(entries, new Set([source]))
  if (destination.group) {
    const group = without.find((entry): entry is TabGroup => entry.type === "group" && entry.id === destination.group)
    if (item.type === "group" || !group || group.collapsed) return entries
    const index = destination.before
      ? group.tabs.findIndex((tab) => tabKey(tab) === destination.before)
      : group.tabs.length
    if (index < 0) return entries
    return without.map((entry) =>
      entry === group ? { ...group, tabs: [...group.tabs.slice(0, index), item, ...group.tabs.slice(index)] } : entry,
    )
  }
  const index = destination.before
    ? without.findIndex((entry) => entryKey(entry) === destination.before)
    : without.length
  if (index < 0) return entries
  return [...without.slice(0, index), item, ...without.slice(index)]
}
