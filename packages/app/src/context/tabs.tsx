import type { Session } from "@opencode-ai/sdk/v2/client"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { createStore, produce } from "solid-js/store"
import { Persist, persisted, removePersisted, draftPersistedKeys } from "@/utils/persist"
import { ServerConnection, useServer } from "./server"
import { createEffect, createMemo, getOwner, onCleanup, startTransition } from "solid-js"
import { useLocation, useNavigate, useParams } from "@solidjs/router"
import { usePlatform } from "./platform"
import { uuid } from "@/utils/uuid"
import { SessionTabsRemovedDetail } from "@/components/titlebar-session-events"
import { sessionHref } from "@/utils/session-route"
import { createTabMemory } from "./tab-memory"
import { pushClosedTab, removeClosedTabs, takeClosedTab, type ClosedTab } from "./closed-tabs"
import { createDraftPromptSession, type PromptModel } from "./prompt-state"
import { migrateTabEntries } from "./tab-migration"
import { metrics } from "@/diagnostics/metrics"
import type { WorkspaceName } from "@/utils/workspace-name"
import {
  addTabsToGroup,
  createGroup,
  flattenTabs,
  groupForTab,
  insertUngrouped,
  removeFromGroups,
  removeTabs,
  replaceTab,
  tabKey,
  ungroup,
  type TabEntry,
  type TabGroup,
} from "./tab-groups"

export { tabKey } from "./tab-groups"

export type SessionTab = {
  type: "session"
  server: ServerConnection.Key
  sessionId: string
}

export type DraftTab = {
  type: "draft"
  draftID: string
  server: ServerConnection.Key
  directory: string
  worktree?: string
  workspaceName?: WorkspaceName
}

export type Tab = SessionTab | DraftTab

export type TabInfo = {
  title?: string
  directory?: string
  projectID?: string
}

type RecentTab = {
  key?: string
}

export const draftHref = (draftID: string) => `/new-session?draftId=${encodeURIComponent(draftID)}`

export const tabHref = (tab: Tab) =>
  tab.type === "draft" ? draftHref(tab.draftID) : sessionHref(tab.server, tab.sessionId)

export function sessionHasOpenTab(tabs: Tab[], server: ServerConnection.Key, session: Session) {
  return tabs.some((tab) => tab.type === "session" && tab.server === server && tab.sessionId === session.id)
}

export const { use: useTabs, provider: TabsProvider } = createSimpleContext({
  name: "Tabs",
  gate: false,
  init: () => {
    const server = useServer()
    const platform = usePlatform()
    const fallback = server.key
    const [entries, setEntries, _, ready] = persisted(
      {
        ...Persist.window("tabs"),
        migrate: (value: unknown) => migrateTabEntries(value, fallback),
      },
      createStore<TabEntry[]>([]),
    )
    const openTabs = createMemo(() => flattenTabs(entries))
    onCleanup(
      metrics.source(() => {
        const tabs = openTabs()
        const count = Math.min(tabs.length, 256)
        let drafts = 0
        for (let i = 0; i < count; i++) if (tabs[i].type === "draft") drafts++
        return {
          "tabs.open": tabs.length,
          "tabs.draftsSampled": drafts,
          "tabs.sampleCapped": Number(tabs.length > count),
        }
      }),
    )
    const [recent, setRecent, , recentReady] = persisted(Persist.window("tabs.recent"), createStore<RecentTab>({}))
    const [info, setInfo] = persisted(Persist.window("tabs.info"), createStore<Record<string, TabInfo>>({}))
    const [closed, setClosed, , closedReady] = persisted(Persist.window("tabs.closed"), createStore<ClosedTab[]>([]))

    const params = useParams()
    const navigate = useNavigate()
    const location = useLocation()
    const memory = createTabMemory(getOwner())

    const closing = new Set<string>()
    let recentWrite = 0
    let recentValue: string | undefined

    const recentKey = () => (recentWrite ? recentValue : recent.key)

    const setRecentKey = (key: string | undefined) => {
      const write = ++recentWrite
      recentValue = key
      if (recentReady()) {
        setRecent("key", key)
        return
      }
      void recentReady.promise?.then(() => {
        if (write === recentWrite) setRecent("key", key)
      })
    }

    const updateClosed = (update: (stack: ClosedTab[]) => ClosedTab[]) => {
      const apply = () => setClosed((stack) => update(stack))
      if (closedReady()) {
        apply()
        return
      }
      void closedReady.promise?.then(apply)
    }

    const removeDraftPersisted = (draftID: string) => {
      for (const key of draftPersistedKeys()) {
        const target = Persist.draft(draftID, key)
        removePersisted(key === "prompt" ? Persist.prompt(target) : target, platform)
      }
    }

    const removeInfo = (key: string) => {
      if (!info[key]) return
      setInfo(
        produce((draft) => {
          delete draft[key]
        }),
      )
    }

    onCleanup(memory.dispose)

    createEffect(() => {
      if (!ready() || !recentReady()) return
      const servers = new Set(server.list.map(ServerConnection.key))
      const store = openTabs()
      const next = store.filter((tab) => servers.has(tab.server))
      if (next.length !== store.length) {
        for (const tab of store) {
          if (!servers.has(tab.server)) {
            const key = tabKey(tab)
            memory.remove(key)
            removeInfo(key)
          }
        }
        setEntries((current) =>
          removeTabs(current, new Set(store.filter((tab) => !servers.has(tab.server)).map(tabKey))),
        )
      }
      if (recent.key && !next.some((tab) => tabKey(tab) === recent.key)) setRecentKey(undefined)
      const keys = new Set(next.map(tabKey))
      for (const key of Object.keys(info)) {
        if (!keys.has(key)) removeInfo(key)
      }
    })

    createEffect(() => {
      if (!closedReady()) return
      const servers = new Set(server.list.map(ServerConnection.key))
      const next = closed.filter((entry) => servers.has(entry.tab.server))
      if (next.length !== closed.length) setClosed(() => next)
    })

    const editGroup = (id: string, patch: Partial<Pick<TabGroup, "name" | "color" | "collapsed">>) => {
      const index = entries.findIndex((entry) => entry.type === "group" && entry.id === id)
      if (index < 0) return
      setEntries(
        index,
        produce((entry) => Object.assign(entry, patch)),
      )
    }

    const navigateTab = (tab: Tab) => {
      const group = groupForTab(entries, tabKey(tab))
      if (group?.collapsed) editGroup(group.id, { collapsed: false })
      const href = tabHref(tab)
      setRecentKey(tabKey(tab))
      navigate(href)
    }

    const close = (keys: ReadonlySet<string>, record: boolean, group?: string) => {
      const store = openTabs()
      const removed = store.filter((tab) => keys.has(tabKey(tab)))
      const current = store.findIndex(
        (tab) => recentKey() === tabKey(tab) || tabHref(tab) === location.pathname + location.search,
      )
      const active = store[current]
      const next =
        active && keys.has(tabKey(active)) && location.pathname !== "/"
          ? (store.slice(current + 1).find((tab) => !keys.has(tabKey(tab))) ??
            store.slice(0, current).findLast((tab) => !keys.has(tabKey(tab))) ??
            null)
          : undefined
      for (const tab of removed) {
        const key = tabKey(tab)
        closing.add(key)
        if (record && tab.type === "session") updateClosed((stack) => pushClosedTab(stack, tab, store.indexOf(tab)))
      }
      void startTransition(() => {
        setEntries((current) =>
          removeTabs(current, keys).filter((entry) => entry.type !== "group" || entry.id !== group),
        )
        if (next === null) {
          setRecentKey(undefined)
          navigate("/")
        }
        if (next) navigateTab(next)
      }).finally(() => removed.forEach((tab) => closing.delete(tabKey(tab))))
      for (const tab of removed) {
        memory.remove(tabKey(tab))
        removeInfo(tabKey(tab))
        if (tab.type === "draft") removeDraftPersisted(tab.draftID)
      }
    }

    const removeTab = (index: number) => {
      const tab = openTabs()[index]
      if (tab) close(new Set([tabKey(tab)]), false)
    }

    const actions = {
      addSessionTab: (tab: Omit<SessionTab, "type">) => {
        const next = { type: "session" as const, ...tab }
        const key = tabKey(next)
        const existing = openTabs().find((item) => tabKey(item) === key)
        if (existing) return existing
        if (closing.has(key)) return next
        void startTransition(() => {
          if (!closing.has(key) && !openTabs().some((tab) => tabKey(tab) === key)) setEntries(entries.length, next)
        })
        return next
      },
      reorder(keys: string[]) {
        if (entries.some((entry) => entry.type === "group")) return
        const byKey = new Map(openTabs().map((tab) => [tabKey(tab), tab]))
        const next = keys.map((key) => byKey.get(key)).filter((tab): tab is Tab => !!tab)
        if (next.length === byKey.size && new Set(keys).size === next.length) setEntries(() => next)
      },
      editGroup,
      createGroup(target: string, keys: ReadonlySet<string>, defaults: Pick<TabGroup, "name" | "color">) {
        const id = `group:${uuid()}`
        setEntries((current) =>
          createGroup(current, { type: "group", id, ...defaults, collapsed: false, tabs: [] }, target, keys),
        )
        return id
      },
      moveToGroup(id: string, keys: ReadonlySet<string>) {
        setEntries((current) => addTabsToGroup(current, id, keys))
      },
      removeFromGroups(keys: ReadonlySet<string>) {
        setEntries((current) => removeFromGroups(current, keys))
      },
      ungroup(id: string) {
        setEntries((current) => ungroup(current, id))
      },
      closeGroup(id: string) {
        const group = entries.find((entry): entry is TabGroup => entry.type === "group" && entry.id === id)
        if (group) close(new Set(group.tabs.map(tabKey)), true, id)
      },
      removeWorkspaceTabs(server: Tab["server"], tabs: Tab[], ids: Set<string>) {
        updateClosed((stack) => removeClosedTabs(stack, server, [...ids]))
        close(new Set(tabs.map(tabKey)), false)
      },
      commitOrganization(next: TabEntry[]) {
        setEntries(() => next)
      },
      draft(draftID: string) {
        const tab = openTabs().find((item) => item.type === "draft" && item.draftID === draftID)
        return tab?.type === "draft" ? tab : undefined
      },
      async newDraft(
        draft: Omit<DraftTab, "type" | "draftID">,
        prompt?: string,
        model?: PromptModel,
        groupID?: string,
      ) {
        if (!ready()) await ready.promise
        const draftID = uuid()
        const tab = { type: "draft" as const, draftID, ...draft }
        memory.ensure(tabKey(tab), "prompt", () => createDraftPromptSession(draftID, { prompt, model }))
        await startTransition(() => {
          const index = groupID ? entries.findIndex((entry) => entry.type === "group" && entry.id === groupID) : -1
          if (index < 0) setEntries(entries.length, tab)
          if (index >= 0)
            setEntries(
              index,
              produce((entry) => {
                if (entry.type !== "group") return
                entry.tabs.push(tab)
                entry.collapsed = false
              }),
            )
          navigateTab(tab)
        })
        return tab
      },
      updateDraft(
        draftID: string,
        draft: Partial<Omit<DraftTab, "type" | "draftID">>,
        scope?: Pick<DraftTab, "server" | "directory">,
      ) {
        void startTransition(() => {
          setEntries(
            produce((current) => {
              const tab = flattenTabs(current).find((tab) => tab.type === "draft" && tab.draftID === draftID)
              if (
                tab?.type !== "draft" ||
                (scope && (tab.server !== scope.server || tab.directory !== scope.directory))
              )
                return
              Object.assign(tab, draft)
            }),
          )
        })
      },
      async promoteDraft(
        draft: Pick<DraftTab, "draftID" | "server" | "directory">,
        sessionId: string,
        handoff: (active: boolean) => void,
      ) {
        const key = `draft:${draft.draftID}`
        const next = { type: "session" as const, server: draft.server, sessionId }
        // Keep the replacement and navigation atomic so /new-session never renders
        // after its backing draft tab has been removed from the store.
        let replaced = false
        await startTransition(() => {
          const current = actions.draft(draft.draftID)
          if (
            !current ||
            current.server !== draft.server ||
            current.directory !== draft.directory ||
            closing.has(key) ||
            !server.list.some((conn) => ServerConnection.key(conn) === draft.server)
          )
            return
          const active = location.pathname === "/new-session" && location.query.draftId === draft.draftID
          handoff(active)
          setEntries((current) => replaceTab(current, key, next))
          replaced = true
          if (recentKey() === key) setRecentKey(tabKey(next))
          if (active) navigateTab(next)
        })
        if (!replaced) return
        memory.remove(key)
        removeDraftPersisted(draft.draftID)
      },
      removeTab,
      // User-initiated close: records the tab so it can be reopened.
      // Cleanup paths (missing sessions, archive, server removal) go through
      // removeTab and friends directly and are not recorded.
      closeTab(index: number) {
        const tab = openTabs()[index]
        if (tab) close(new Set([tabKey(tab)]), true)
      },
      reopenClosedTab() {
        if (!closedReady() || !ready()) {
          void Promise.all([closedReady.promise, ready.promise]).then(() => actions.reopenClosedTab())
          return
        }
        const result = takeClosedTab(closed, openTabs())
        if (result.stack.length === closed.length) return
        setClosed(() => result.stack)
        const entry = result.entry
        if (!entry) return
        void startTransition(() => {
          setEntries((current) => insertUngrouped(current, entry.tab, entry.index))
          navigateTab(entry.tab)
        })
      },
      removeSessionTab(input: Omit<SessionTab, "type">) {
        updateClosed((stack) => removeClosedTabs(stack, input.server, [input.sessionId]))
        const index = openTabs().findIndex(
          (tab) => tab.type === "session" && tab.server === input.server && tab.sessionId === input.sessionId,
        )
        if (index !== -1) removeTab(index)
      },
      removeServer(key: ServerConnection.Key) {
        updateClosed((stack) => stack.filter((entry) => entry.tab.server !== key))
        const drafts = openTabs().flatMap((tab) => (tab.type === "draft" && tab.server === key ? [tab.draftID] : []))
        const removed = openTabs()
          .filter((tab) => tab.server === key)
          .map(tabKey)
        setEntries((current) => removeTabs(current, new Set(removed)))
        for (const key of removed) memory.remove(key)
        for (const key of removed) removeInfo(key)
        if (recent.key && removed.includes(recent.key)) setRecentKey(undefined)
        for (const draftID of drafts) removeDraftPersisted(draftID)
        if (server.key === key) navigate("/")
      },
      removeSessions: (input: SessionTabsRemovedDetail) => {
        const targetServer = input.server ?? server.key
        updateClosed((stack) => removeClosedTabs(stack, targetServer, input.sessionIDs))
        const removed = openTabs()
          .filter(
            (tab) => tab.type === "session" && tab.server === targetServer && input.sessionIDs.includes(tab.sessionId),
          )
          .map(tabKey)
        void startTransition(() => {
          const tabs = openTabs()
          const sessionIDs = new Set(input.sessionIDs)
          const currentHref =
            targetServer === server.key && params.dir && params.id
              ? tabHref({
                  type: "session",
                  server: targetServer,
                  sessionId: params.id,
                })
              : undefined
          const currentIndex = currentHref
            ? tabs.findIndex(
                (tab) => tab.type === "session" && tab.server === targetServer && tabHref(tab) === currentHref,
              )
            : -1
          const currentTab = tabs[currentIndex]
          const removedCurrent =
            currentTab?.type === "session" && currentTab.server === targetServer && sessionIDs.has(currentTab.sessionId)

          const keys = new Set(removed)
          setEntries((current) => removeTabs(current, keys))
          const recent = recentKey()
          if (recent && keys.has(recent)) setRecentKey(undefined)
          if (!removedCurrent) return
          const canSelect = (tab: Tab) => tab.type === "session" && !keys.has(tabKey(tab))
          const nextTab =
            tabs.slice(currentIndex + 1).find(canSelect) ?? tabs.slice(0, currentIndex).findLast(canSelect)
          if (nextTab) navigateTab(nextTab)
          if (!nextTab) navigate("/")
        })
        for (const key of removed) memory.remove(key)
        for (const key of removed) removeInfo(key)
      },
      rememberSessionInfo(tab: SessionTab, session: Session) {
        const key = tabKey(tab)
        const next = { title: session.title, directory: session.directory, projectID: session.projectID }
        const current = info[key]
        if (
          current?.title === next.title &&
          current.directory === next.directory &&
          current.projectID === next.projectID
        )
          return
        setInfo(key, next)
      },
      select: navigateTab,
      remember(tab: Tab) {
        const key = tabKey(tab)
        if (recentKey() !== key) setRecentKey(key)
      },
      toggleHome(input: { home: boolean; current?: Tab }) {
        if (input.home) {
          const tab = openTabs().find((tab) => tabKey(tab) === recentKey())
          if (tab) navigateTab(tab)
          return
        }
        if (input.current) {
          setRecentKey(tabKey(input.current))
          navigate("/")
          return
        }
        navigate("/")
      },
      state<T>(tab: Tab, name: string, init: () => T) {
        return memory.ensure(tabKey(tab), name, init)
      },
      stateValue<T>(tab: Tab, name: string) {
        return memory.get<T>(tabKey(tab), name)
      },
      holdState(tab: SessionTab, name: string) {
        const key = tabKey(tab)
        const release = memory.hold(key, name)
        return (discard = false) =>
          release(discard || closing.has(key) || !openTabs().some((tab) => tabKey(tab) === key))
      },
    }

    return {
      ...actions,
      get store() {
        return openTabs()
      },
      entries,
      info,
      ready,
      recentReady,
    }
  },
})
