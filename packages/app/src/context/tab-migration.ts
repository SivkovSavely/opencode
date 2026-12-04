import type { ServerConnection } from "./server"
import type { Tab } from "./tabs"
import { TAB_GROUP_COLORS, tabKey, type TabEntry } from "./tab-groups"
import { isWorkspaceName } from "@/utils/workspace-name"

export function migrateTabs(value: unknown, fallback: ServerConnection.Key): Tab[] {
  if (!Array.isArray(value)) return []
  return value.flatMap<Tab>((tab) => {
    if (!tab || typeof tab !== "object") return []
    if ("server" in tab && typeof tab.server !== "string") return []
    const server = ("server" in tab ? tab.server : fallback) as ServerConnection.Key
    if (tab.type === "session" && typeof tab.sessionId === "string") {
      return [{ type: tab.type, server, sessionId: tab.sessionId }]
    }
    if (
      tab.type === "draft" &&
      typeof tab.draftID === "string" &&
      typeof tab.directory === "string" &&
      (tab.worktree === undefined || typeof tab.worktree === "string")
    ) {
      const workspace = tab.workspaceName
      const workspaceName =
        tab.worktree === "create" && isWorkspaceName(workspace?.name) && isWorkspaceName(workspace?.generated)
          ? {
              name: workspace.name,
              generated: workspace.generated,
              ...(typeof workspace.revision === "string" && { revision: workspace.revision }),
            }
          : undefined
      return [
        {
          type: tab.type,
          server,
          draftID: tab.draftID,
          directory: tab.directory,
          worktree: tab.worktree,
          ...(workspaceName && { workspaceName }),
        },
      ]
    }
    return []
  })
}

export function migrateTabEntries(value: unknown, fallback: ServerConnection.Key): TabEntry[] {
  if (!Array.isArray(value)) return []
  const tabs = new Set<string>()
  const groups = new Set<string>()
  const entries: TabEntry[] = []
  const addTab = (input: unknown, destination: TabEntry[]) => {
    const migrated = migrateTabs([input], fallback)[0]
    if (!migrated) return
    const key = tabKey(migrated)
    if (tabs.has(key)) return
    tabs.add(key)
    destination.push(migrated)
  }
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue
    if ((raw as { type?: unknown }).type !== "group") {
      addTab(raw, entries)
      continue
    }
    const item = raw as Record<string, unknown>
    if (typeof item.id !== "string" || !item.id.startsWith("group:") || item.id.length <= 6 || groups.has(item.id)) {
      if (Array.isArray(item.tabs)) for (const member of item.tabs) addTab(member, entries)
      continue
    }
    groups.add(item.id)
    const members: Tab[] = []
    if (Array.isArray(item.tabs)) for (const member of item.tabs) addTab(member, members)
    const color = TAB_GROUP_COLORS.find((color) => color === item.color) ?? "gray"
    entries.push({
      type: "group",
      id: item.id,
      name: typeof item.name === "string" ? item.name : "",
      color,
      collapsed: item.collapsed === true,
      tabs: members,
    })
  }
  return entries
}
