import { tabKey, type TabStorage } from "./schema"
import type { Tab } from "./tabs"

export type TabGroup = typeof TabStorage.Group.Type

export type TabEntry = Tab | TabGroup

export type TabMove = { key: string; before?: string; group?: string }

export function moveEntry(entries: TabEntry[], move: TabMove) {
  const key = (item: TabEntry) => item.type === "group" ? item.id : tabKey(item)
  const block = entries.find((item) => key(item) === move.key)
  const source = block ?? flattenTabs(entries).find((tab) => tabKey(tab) === move.key)

  if (!source) return entries
  const rest = block ? entries.filter((item) => item !== block) : removeTabs(entries, new Set([move.key]))

  if (!move.group) {
    const index = move.before ? rest.findIndex((item) => key(item) === move.before) : rest.length

    return index < 0 ? entries : rest.toSpliced(index, 0, source)
  }

  if (source.type === "group") return entries
  const group = rest.find((item) => item.type === "group" && item.id === move.group)

  if (group?.type !== "group" || group.collapsed) return entries
  const index = move.before ? group.tabs.findIndex((item) => key(item) === move.before) : group.tabs.length

  if (index < 0) return entries

  return rest.map((item) => item === group ? { ...group, tabs: group.tabs.toSpliced(index, 0, source) } : item)
}

export function flattenTabs(entries: readonly TabEntry[]): Tab[] {
  return entries.flatMap((entry) => (entry.type === "group" ? entry.tabs : [entry]))
}

export function groupForTab(entries: readonly TabEntry[], key: string) {
  return entries.find((entry): entry is TabGroup => entry.type === "group" && entry.tabs.some((tab) => tabKey(tab) === key))
}

export function removeTabs(entries: readonly TabEntry[], keys: ReadonlySet<string>) {
  return entries.flatMap<TabEntry>((entry) => {
    if (entry.type !== "group") return keys.has(tabKey(entry)) ? [] : [entry]
    const tabs = entry.tabs.filter((tab) => !keys.has(tabKey(tab)))

    return [tabs.length === entry.tabs.length ? entry : { ...entry, tabs }]
  })
}

export function replaceTab(entries: TabEntry[], key: string, next: Tab) {
  if (!flattenTabs(entries).some((tab) => tabKey(tab) === key)) return entries
  const remaining = key === tabKey(next) ? entries : removeTabs(entries, new Set([tabKey(next)]))
  const replace = (tab: Tab) => (tabKey(tab) === key ? next : tab)

  return remaining.map((entry) => {
    if (entry.type !== "group") return replace(entry)

    return entry.tabs.some((tab) => tabKey(tab) === key) ? { ...entry, tabs: entry.tabs.map(replace) } : entry
  })
}

export function insertUngrouped(entries: TabEntry[], tab: Tab, index: number) {
  if (flattenTabs(entries).some((item) => tabKey(item) === tabKey(tab))) return entries
  let position = 0

  const at = entries.findIndex((entry) => {
    const size = entry.type === "group" ? entry.tabs.length : 1
    const before = index <= position + size / 2
    position += size

    return before
  })

  return entries.toSpliced(at < 0 ? entries.length : at, 0, tab)
}

export function createGroup(entries: TabEntry[], group: TabGroup, target: string, keys: ReadonlySet<string>) {
  const index = entries.findIndex((entry) =>
    entry.type === "group" ? entry.tabs.some((tab) => tabKey(tab) === target) : tabKey(entry) === target,
  )

  if (index < 0) return entries
  const tabs = flattenTabs(entries).filter((tab) => keys.has(tabKey(tab)))

  if (!tabs.length) return entries
  const at = entries[index]?.type === "group" ? index + 1 : index

  return [...removeTabs(entries.slice(0, at), keys), { ...group, tabs }, ...removeTabs(entries.slice(at), keys)]
}

export function addTabsToGroup(entries: TabEntry[], id: string, keys: ReadonlySet<string>) {
  const group = entries.find((entry) => entry.type === "group" && entry.id === id)

  if (group?.type !== "group") return entries
  const moved = new Set(keys)

  for (const tab of group.tabs) moved.delete(tabKey(tab))
  const tabs = flattenTabs(entries).filter((tab) => moved.has(tabKey(tab)))

  return removeTabs(entries, moved).map((entry) =>
    entry.type === "group" && entry.id === id ? { ...entry, collapsed: false, tabs: [...entry.tabs, ...tabs] } : entry,
  )
}

export function removeFromGroups(entries: TabEntry[], keys: ReadonlySet<string>) {
  return entries.flatMap<TabEntry>((entry) => {
    if (entry.type !== "group") return [entry]
    const moved = entry.tabs.filter((tab) => keys.has(tabKey(tab)))

    if (!moved.length) return [entry]

    return [{ ...entry, tabs: entry.tabs.filter((tab) => !keys.has(tabKey(tab))) }, ...moved]
  })
}

export function reorderTabs(entries: TabEntry[], keys: string[]) {
  const selected = new Set(keys)
  const tabs = new Map(flattenTabs(entries).map((tab) => [tabKey(tab), tab]))

  if (selected.size !== keys.length || keys.some((key) => !tabs.has(key))) return entries
  let index = 0
  const move = (tab: Tab) => (selected.has(tabKey(tab)) ? tabs.get(keys[index++]!)! : tab)

  return entries.map((entry) => (entry.type === "group" ? { ...entry, tabs: entry.tabs.map(move) } : move(entry)))
}
