import type { SessionInfo, SessionMessageUser } from "@opencode/client/promise"
import type { ComposerSelection } from "@/composer/adapter"
import { createSimpleContext } from "@opencode/ui/context"
import { produce } from "solid-js/store"
import { Persist, persisted, removePersisted, draftPersistedKeys } from "@/runtime/persistence/storage"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { usePluginServers } from "@/runtime/plugin/servers"
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  startTransition,
  untrack,
  type Accessor,
} from "solid-js"
import type { NewSessionStartView } from "@/new-session/machine"
import { useLocation, useNavigate } from "@solidjs/router"
import { usePlatform } from "@/runtime/platform/platform"
import { useSettings } from "@/settings/model"
import { uuid } from "@opencode/util/uuid"
import { SessionTabsRemovedDetail } from "@/shell/titlebar/session-events"
import { sessionHref } from "@/shell/routes/session"
import { createTabMemory } from "./memory"
import { createSessionPreview } from "./preview"
import {
  latestClosedTime,
  nextTabAfterClose,
  pushClosedTab,
  removeClosedTabs,
  takeClosedTab,
  type ClosedTab,
} from "./closed"
import {
  createDraftComposerState,
  createMemoryComposerState,
  type ComposerState,
  type PromptModel,
} from "@/composer/state"
import { appendPrompt, promptLength } from "@/composer/prompt-parts"
import { tabKey, TabStorage } from "./schema"
import {
  addTabsToGroup,
  createGroup,
  flattenTabs,
  groupForTab,
  insertUngrouped,
  moveEntry,
  removeFromGroups,
  removeTabs,
  reorderTabs,
  replaceTab,
  type TabGroup,
  type TabEntry,
  type TabMove,
} from "./groups"
import { useCurrentRoute, type LayoutRoute } from "@/shell/state/layout"
import {
  INITIAL_TAB_PROMOTION_STATE,
  pendingPromotion,
  runsAfterCommit,
  transitionTabPromotion,
  type ComposerTarget,
  type TabPromotionCommit,
  type TabPromotionEffect,
  type TabPromotionEvent,
} from "./promotion-machine"
import {
  createTabsHydrationState,
  selectRecentTabKey,
  transitionTabsHydration,
  type TabsHydrationEffect,
  type TabsHydrationEvent,
} from "./hydration-machine"

export type SessionTab = typeof TabStorage.Session.Type

export type DraftTab = typeof TabStorage.Draft.Type

export type Tab = typeof TabStorage.Tab.Type

export type PendingSession = {
  cancel?: () => void
  draft: DraftTab
  message: SessionMessageUser
  selection: ComposerSelection
  composer: ComposerState
  view: Accessor<NewSessionStartView>
}

export type TabInfo = typeof TabStorage.Info.Type

export type TabRegion = "side" | "bottom"

export type TabRegionSize = "sessionWidth" | "bottomHeight" | "splitRatio"

export const draftHref = (draftID: string) => `/new-session?draftId=${encodeURIComponent(draftID)}`

export const tabHref = (tab: Tab) =>
  tab.type === "draft" ? draftHref(tab.draftID) : sessionHref(tab.server, tab.routeSessionId ?? tab.sessionId)

export { tabKey, type TabEntry, type TabGroup }

export function sessionHasOpenTab(tabs: Tab[], server: ServerConnection.Key, session: SessionInfo) {
  return sessionIDHasOpenTab(tabs, server, session.id)
}

export function findSessionTab(tabs: Tab[], server: ServerConnection.Key, sessionID: string) {
  return tabs.find(
    (tab) =>
      tab.type === "session" &&
      tab.server === server &&
      (tab.sessionId === sessionID || tab.routeSessionId === sessionID),
  )
}

export function sessionIDHasOpenTab(tabs: Tab[], server: ServerConnection.Key, sessionID: string) {
  return !!findSessionTab(tabs, server, sessionID)
}

/** Whether the route shows this tab, including a session tab that shows one of its child sessions. */
export function tabMatchesRoute(tab: Tab, route: LayoutRoute) {
  if (route.type === "draft") return tab.type === "draft" && tab.draftID === route.draftID

  return route.type === "session" && sessionIDHasOpenTab([tab], route.server, route.sessionId)
}

export const { use: useTabs, provider: TabsProvider } = createSimpleContext({
  name: "Tabs",
  gate: false,
  init: () => {
    const servers = useServers()
    const pluginServers = usePluginServers()
    const platform = usePlatform()
    const settings = useSettings()
    const currentServer = servers.list.find(servers.current)
    const schema = TabStorage.windowTabs(currentServer && ServerConnection.key(currentServer))
    const [entries, setEntries, _, ready] = persisted(Persist.window("tabs"), schema, [])
    const store = createMemo(() => flattenTabs(entries))
    const editTabs = (edit: (tab: Tab) => void) => setEntries(produce((items) => flattenTabs(items).forEach(edit)))

    const updateGroup = (id: string, patch: Partial<Pick<TabGroup, "name" | "color" | "collapsed">>) => {
      setEntries(produce((items) => {
        const group = items.find((item) => item.type === "group" && item.id === id)

        if (group?.type !== "group") return

        if (patch.name !== undefined) group.name = patch.name.trim()

        if (patch.color !== undefined) group.color = patch.color

        if (patch.collapsed !== undefined) group.collapsed = patch.collapsed
      }))
    }

    const [recent, setRecent, , recentReady] = persisted(Persist.window("tabs.recent"), TabStorage.Recent, {
      key: undefined,
    })

    const [info, setInfo, , infoReady] = persisted(Persist.window("tabs.info"), TabStorage.Infos, {})
    const [regions, setRegions, , regionsReady] = persisted(Persist.window("tabs.panes"), TabStorage.Regions, {})
    // Whether the side region is open in every tab while the shared side panel setting is on.
    const [sharedSide, setSharedSide] = persisted(Persist.window("tabs.panes.shared"), TabStorage.SharedSide, {})

    const shared = (region: TabRegion) => region === "side" && settings.general.sharedSidePanel()

    const [closed, setClosed, , closedReady] = persisted(Persist.window("tabs.closed"), TabStorage.Closed, [])
    const [promotion, setPromotion] = createSignal(INITIAL_TAB_PROMOTION_STATE)
    const holds = new Map<string, number>()

    const navigate = useNavigate()
    const location = useLocation()
    const memory = createTabMemory(getOwner())
    const namespace = (tab: Tab) => servers.drafts.namespace(tab.server) ?? "pending:preview"
    const currentRoute = useCurrentRoute()

    const [hydration, setHydration] = createSignal(
      createTabsHydrationState({ recent: recentReady(), closed: closedReady() }),
    )

    const dispatchHydration = (event: TabsHydrationEvent) => {
      const result = transitionTabsHydration(untrack(hydration), event)
      setHydration(result.state)
      result.effects.forEach(runHydrationEffect)
    }

    const runHydrationEffect = (effect: TabsHydrationEffect) => {
      if (effect.type === "recent.commit") return setRecent("key", effect.key)
      // Each operation runs on its own, so one that throws can't drop the ones queued after it.
      effect.ops.forEach((op) =>
        Promise.try(() => {
          if (op.kind === "update") return setClosed((stack) => op.update(stack))
          reopenClosedTabNow(op.target, op.options)
        }).catch((error) => console.error("[tabs] closed tab operation failed", error)),
      )
    }

    // Both run once each store loads, or fails to and runs from its initial value.
    createEffect(() => {
      if (recentReady()) untrack(() => dispatchHydration({ type: "recent.hydrated", persistedKey: recent.key }))
    })
    createEffect(() => {
      if (closedReady()) untrack(() => dispatchHydration({ type: "closed.hydrated" }))
    })
    onCleanup(() => dispatchHydration({ type: "disposed" }))

    const recentKey = () => selectRecentTabKey(hydration(), recent.key)

    const setRecentKey = (key: string | undefined) =>
      dispatchHydration({ type: "recent.set", key, persistedKey: untrack(() => recent.key) })

    const updateClosed = (update: (stack: ClosedTab[]) => ClosedTab[]) =>
      dispatchHydration({ type: "closed.op", op: { kind: "update", update } })

    const visibleTabs = createMemo(() => store().filter((tab) => !servers.isHidden(tab.server)))
    const isHiddenServerTab = (tab: Tab) => servers.isHidden(tab.server)
    const isHiddenClosedTab = (entry: ClosedTab) => servers.isHidden(entry.tab.server)

    function reopenClosedTabNow(target?: SessionTab, options?: { append?: boolean }) {
      const result = takeClosedTab(closed, store(), target, isHiddenClosedTab)

      if (result.stack.length === closed.length) return
      setClosed(() => result.stack)
      const entry = result.entry

      if (!entry) return
      const index = options?.append ? store().length : Math.min(entry.index, store().length)

      if (entry.info) setInfo(tabKey(entry.tab), entry.info)
      void startTransition(() => {
        setEntries((items) => insertUngrouped(items, entry.tab, index))
        navigateTab(entry.tab)
      })
    }

    const removeDraftPersisted = (draft: DraftTab) => {
      const ns = namespace(draft)

      for (const key of draftPersistedKeys()) {
        const target = Persist.draft(draft.draftID, key === "prompt" && ns ? `prompt:${ns}` : key)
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

    const removeRegions = (key: string) => {
      if (!regions[key]) return
      setRegions(
        produce((draft) => {
          delete draft[key]
        }),
      )
    }

    const dispatchPromotion = (event: Exclude<TabPromotionEvent, TabPromotionCommit>) => {
      const previous = untrack(promotion)
      const result = transitionTabPromotion(previous, event)

      if (result.state === previous) return false
      setPromotion(result.state)
      result.effects.forEach(runPromotionEffect)

      return true
    }

    // Commits a promotion event in one transition with the tab strip and route change `update` makes. Disposal waits
    // for the commit, so the outgoing screen never reads disposed tab memory.
    const commitPromotion = async (event: () => TabPromotionCommit, update?: () => void) => {
      const after: TabPromotionEffect[] = []

      await startTransition(() => {
        update?.()
        const previous = promotion()
        const result = transitionTabPromotion(previous, event())

        if (result.state === previous) return
        setPromotion(result.state)
        result.effects.forEach((effect) => {
          if (runsAfterCommit(effect)) {
            after.push(effect)

            return
          }

          runPromotionEffect(effect)
        })
      })
      after.forEach(runPromotionEffect)
    }

    const runPromotionEffect = (effect: TabPromotionEffect) => {
      if (effect.type === "composer.transfer") {
        if (promptLength(effect.composer.current())) {
          const value = promptLength(effect.target.current())
            ? appendPrompt(effect.target.current(), effect.composer.current())
            : effect.composer.current()

          effect.target.set(value, promptLength(value))
        }

        return
      }

      if (effect.type === "composer.recover") {
        const original = memory.get<ComposerState>(tabKey(effect.draft), "prompt", namespace(effect.draft))

        if (!original || !promptLength(effect.composer.current())) return
        // Nothing was submitted: recover both inputs in the original draft.
        const restored = appendPrompt(original.current(), effect.composer.current())
        original.set(restored, promptLength(restored))

        return
      }

      if (effect.type === "tab.restore") {
        const index = store().findIndex((tab) => tabKey(tab) === effect.key)

        if (index === -1) return
        const route = currentRoute()
        setEntries((items) => replaceTab(items, effect.key, effect.draft))

        if (recentKey() === effect.key) setRecentKey(tabKey(effect.draft))

        if (route.type === "session" && tabMatchesRoute(effect.session, route)) navigateTab(effect.draft)

        return
      }

      if (effect.type === "session.cleanup") {
        updateClosed((stack) => removeClosedTabs(stack, effect.session.server, [effect.session.sessionId]))
        memory.remove(effect.key)
        removeInfo(effect.key)
        removeRegions(effect.key)

        return
      }

      memory.remove(tabKey(effect.draft))
      removeDraftPersisted(effect.draft)
    }

    onCleanup(memory.dispose)
    onCleanup(() => dispatchPromotion({ type: "dispose" }))

    // A contributed server that is unlisted or whose plugin is down is still known: only its removal drops its tabs.
    const known = () =>
      new Set<string>([...servers.list.map(ServerConnection.key), ...pluginServers.entries().map((item) => item.key)])

    const serversReady = () => servers.hydrated() && pluginServers.ready()

    createEffect(() => {
      if (!ready() || !recentReady() || !serversReady()) return
      const serversSet = known()
      const next = store().filter((tab) => serversSet.has(tab.server))
      dispatchPromotion({ type: "keep.servers", servers: serversSet })

      if (next.length !== store().length) {
        for (const tab of store()) {
          if (!serversSet.has(tab.server)) {
            const key = tabKey(tab)
            memory.remove(key)
            removeInfo(key)
            removeRegions(key)
          }
        }

        const removed = new Set(store().filter((tab) => !serversSet.has(tab.server)).map(tabKey))
        setEntries((items) => removeTabs(items, removed))
      }

      if (recent.key && !next.some((tab) => tabKey(tab) === recent.key)) setRecentKey(undefined)
      const keys = new Set(next.map(tabKey))

      const previewTab = preview.current()

      if (previewTab) keys.add(tabKey(previewTab))

      for (const key of Object.keys(info)) {
        if (!keys.has(key)) removeInfo(key)
      }

      if (!regionsReady()) return

      for (const key of Object.keys(regions)) {
        if (!keys.has(key)) removeRegions(key)
      }
    })

    createEffect(() => {
      if (!closedReady() || !serversReady()) return
      const serversSet = known()
      const next = closed.filter((entry) => serversSet.has(entry.tab.server))

      if (next.length !== closed.length) setClosed(() => next)
    })

    // Leaving a hidden server's session or draft ensures hiding a server immediately removes its content from view.
    createEffect(() => {
      if (!ready() || !servers.hydrated()) return

      const currentPreview = preview.current()

      if (currentPreview && servers.isHidden(currentPreview.server)) preview.clear()

      const route = currentRoute()

      const hiddenRoute =
        (route.type === "session" && servers.isHidden(route.server)) ||
        (route.type === "draft" &&
          (() => {
            const draft = store().find((item) => item.type === "draft" && item.draftID === route.draftID)

            return !!draft && servers.isHidden(draft.server)
          })())

      if (!hiddenRoute) return

      const visible = visibleTabs()
      const next = visible.find((tab) => tabKey(tab) === recentKey()) ?? visible.at(-1)

      if (next) navigateTab(next)
      else navigate("/")
    })

    const navigateTab = (tab: Tab, destination?: { href: string; state: { transcriptSearch: string } }) => {
      const owner = groupForTab(entries, tabKey(tab))

      if (owner?.collapsed) updateGroup(owner.id, { collapsed: false })
      const href = destination?.href ?? tabHref(tab)
      const options = destination && { state: destination.state }

      if (preview.current()) {
        void startTransition(() => {
          preview.clear()
          setRecentKey(tabKey(tab))
          navigate(href, options)
        })

        return
      }

      setRecentKey(tabKey(tab))
      navigate(href, options)
    }

    const disposeTab = (tab: Tab) => {
      const key = tabKey(tab)

      if (holds.has(key)) return

      memory.remove(key)
      removeInfo(key)
      removeRegions(key)

      if (tab.type === "draft") removeDraftPersisted(tab)
    }

    const preview = createSessionPreview({
      tabs: () => store(),
      onKeep: (tab): SessionTab => actions.addSessionTab(tab),
      onNavigate: (tab, isPreview) => {
        if (isPreview) {
          navigate(tabHref(tab))

          return
        }

        navigateTab(tab)
      },
      onDiscard: disposeTab,
    })

    const previewRoute = () => {
      const current = preview.current()

      const route = currentRoute()

      return (
        !!current &&
        route.type === "session" &&
        current.server === route.server &&
        (current.sessionId === route.sessionId || current.routeSessionId === route.sessionId)
      )
    }

    // `abandon` names pending sessions that go with the tab for good, rather than staying revisitable after a close.
    const removeTab = (index: number, abandon: readonly string[] = []) => {
      const tab = store()[index]

      if (!tab) return

      // Closing the tab the route shows always moves the route, so nothing re-adds the tab for it.
      const nextTab = nextTabAfterClose(
        store(),
        index,
        !previewRoute() && tabMatchesRoute(tab, currentRoute()),
        isHiddenServerTab,
      )

      void commitPromotion(
        () => ({ type: "abandon", keys: abandon }),
        () => {
          setEntries((items) => removeTabs(items, new Set([tabKey(tab)])))

          if (nextTab === null) {
            setRecentKey(undefined)
            navigate("/")
          }

          if (nextTab) navigateTab(nextTab)
        },
      )
      disposeTab(tab)
    }

    // A sidebar that lists sessions in its own order, rather than as tabs, picks where the route goes when the session
    // it shows is removed. It answers false to leave the choice to the tab order.
    let removedSessionSuccessor: ((input: SessionTabsRemovedDetail) => boolean) | undefined

    const actions = {
      restoreReady() {
        if (!ready() || !recentReady() || !servers.hydrated()) return false

        if (pluginServers.ready()) return true
        // Plugin discovery only matters when a saved server is still missing.
        const listed = new Set(servers.list.map(ServerConnection.key))

        return (!recent.target || listed.has(recent.target.server)) && store().every((tab) => listed.has(tab.server))
      },
      restoreTab(source?: LayoutRoute) {
        const listed = new Set(servers.visible.map(ServerConnection.key))

        const open = store().filter((tab) => listed.has(tab.server))

        const current = preview.current()

        if (source) {
          const tab = open.find((tab) => tabMatchesRoute(tab, source))

          if (tab) return tab
        }

        if (current && listed.has(current.server)) return current

        return open.find((tab) => tabKey(tab) === recentKey()) ?? open.at(-1)
      },
      lastTarget: () => recent.target,
      rememberTarget(server: ServerConnection.Key, directory: string | undefined) {
        if (recent.target?.server === server && recent.target.directory === directory) return
        setRecent("target", { server, directory })
      },
      preview: preview.current,
      previewSession(tab: Omit<SessionTab, "type">) {
        void startTransition(() => preview.open(tab))
      },
      keepPreview(tab?: SessionTab) {
        void startTransition(() => preview.keep(tab))
      },
      closePreview() {
        if (!preview.current()) return
        void startTransition(() => {
          preview.clear()
          const visible = visibleTabs()
          const next = visible.find((tab) => tabKey(tab) === recentKey()) ?? visible.at(-1)

          if (next) {
            navigateTab(next)

            return
          }

          navigate("/")
        })
      },
      sessionTab(server: ServerConnection.Key, sessionID: string) {
        const current = preview.current()

        return (
          findSessionTab(store(), server, sessionID) ??
          (current ? findSessionTab([current], server, sessionID) : undefined)
        )
      },
      addSessionTab: (tab: Omit<SessionTab, "type">) => {
        const next = { type: "session" as const, ...tab }

        const current = preview.current()

        const existing = store().find(
          (item): item is SessionTab => item.type === "session" && tabKey(item) === tabKey(next),
        )

        if (existing) {
          if (current?.server === next.server && current.sessionId === next.sessionId) preview.release()

          return existing
        }

        void startTransition(() => {
          if (current?.server === next.server && current.sessionId === next.sessionId) preview.release()
          setEntries(
            produce((tabs) => {
              if (flattenTabs(tabs).some((item) => tabKey(item) === tabKey(next))) return
              tabs.push(next)
            }),
          )
        })

        return next
      },
      reorder(keys: string[]) {
        setEntries((items) => reorderTabs(items, keys))
      },
      moveEntry(move: TabMove) {
        setEntries((items) => moveEntry(items, move))
      },
      updateGroup,
      createGroup(target: string, keys: readonly string[], options?: { name?: string; color?: TabGroup["color"] }) {
        const id = `group:${uuid()}`

        const group: TabGroup = {
          type: "group", id, name: options?.name?.trim() ?? "", color: options?.color ?? "blue", collapsed: false, tabs: [],
        }

        setEntries((items) => createGroup(items, group, target, new Set(keys)))

        return id
      },
      addToGroup(id: string, keys: readonly string[]) {
        setEntries((items) => addTabsToGroup(items, id, new Set(keys)))
      },
      removeFromGroups(keys: readonly string[]) {
        setEntries((items) => removeFromGroups(items, new Set(keys)))
      },
      ungroup(id: string) {
        setEntries((items) => items.flatMap<TabEntry>((item) => item.type === "group" && item.id === id ? item.tabs : [item]))
      },
      draft(draftID: string) {
        const tab = store().find((item) => item.type === "draft" && item.draftID === draftID)

        if (!tab || tab.type !== "draft") throw new Error(`Draft not found: ${draftID}`)

        return tab
      },
      takeDraftSelection(draftID: string) {
        const tab = store().find((item) => item.type === "draft" && item.draftID === draftID)

        if (!tab) return
        const box = memory.get<{ range?: { start: number; end: number } }>(tabKey(tab), "initial-selection")
        const range = box?.range

        if (box) box.range = undefined

        return range
      },
      /** Opens a draft tab; pass `draftID` to know it before the draft opens. */
      async newDraft(
        draft: Omit<DraftTab, "type" | "draftID"> & { draftID?: string },
        prompt?: string,
        model?: PromptModel,
        options?: { selection?: { start: number; end: number }; groupID?: string },
      ) {
        if (!ready()) await ready.promise
        const draftID = draft.draftID ?? uuid()
        const tab = { ...draft, type: "draft" as const, draftID }
        memory.ensure(tabKey(tab), "prompt", (ns) => createDraftComposerState(draftID, { prompt, model }, ns), namespace(tab))

        if (options?.selection) {
          memory.ensure(tabKey(tab), "initial-selection", () => ({ range: options.selection }))
        }

        await startTransition(() => {
          preview.clear()
          setEntries(
            produce((tabs) => {
              if (flattenTabs(tabs).some((item) => tabKey(item) === tabKey(tab))) return
              const group = tabs.find((item) => item.type === "group" && item.id === options?.groupID)

              if (group?.type === "group") {
                group.tabs.push(tab)
                group.collapsed = false

                return
              }

              tabs.push(tab)
            }),
          )
          navigate(draftHref(draftID))
        })

        return tab
      },
      updateDraft(draftID: string, draft: Partial<Omit<DraftTab, "type" | "draftID">>) {
        void startTransition(() => {
          editTabs((tab) => {
            if (tab.type === "draft" && tab.draftID === draftID) Object.assign(tab, draft)
          })
        })
      },
      initializeDraftWorktrees(server: ServerConnection.Key, directory: string, worktree: string) {
        editTabs((tab) => {
          if (tab.type === "draft" && tab.server === server && tab.directory === directory && !tab.worktree)
            tab.worktree = worktree
        })
      },
      pendingSession(server: ServerConnection.Key, sessionID: string): PendingSession | undefined {
        const state = promotion()

        if (state.status !== "active") return undefined

        return pendingPromotion(state, tabKey({ type: "session", server, sessionId: sessionID }))
      },
      pendingSessionByKey(key: string): PendingSession | undefined {
        return pendingPromotion(promotion(), key)
      },
      prepareSession(
        draftID: string,
        session: Omit<SessionTab, "type">,
        preview: Omit<PendingSession, "draft" | "composer">,
      ) {
        // Snapshot the draft before replacing its store entry; keep its composer alive for rollback.
        const draft = { ...actions.draft(draftID) }
        const next = { type: "session" as const, ...session }
        const key = tabKey(next)
        const composer = createMemoryComposerState()
        let attempt = 0

        const ready = startTransition(() => {
          dispatchPromotion({ type: "prepare", key, session: next, pending: { draft, ...preview, composer } })
          const state = promotion()
          attempt = state.status === "active" ? state.attempt : 0
          const index = store().findIndex((tab) => tab.type === "draft" && tab.draftID === draftID)

          if (index === -1) {
            void commitPromotion(() => ({ type: "abandon", keys: [key] }))

            return
          }

          const active = location.pathname === "/new-session" && location.query.draftId === draftID
          setEntries((items) => replaceTab(items, tabKey(draft), next))

          if (recentKey() === tabKey(draft)) setRecentKey(key)

          if (active) navigateTab(next)
        })

        return {
          ready,
          async complete(target: ComposerTarget) {
            await ready

            if (!dispatchPromotion({ type: "complete.start", key, attempt, target })) return
            await memory.get<ComposerState>(key, "prompt", namespace(next))?.ready.promise
            await commitPromotion(() => ({ type: "complete.settled", key, attempt }))
          },
          async rollback(worktree?: string) {
            await ready

            if (!dispatchPromotion({ type: "rollback.start", key, attempt, worktree })) return
            await commitPromotion(() => ({
              type: "rollback.settled",
              key,
              attempt,
              open: store().some((tab) => tabKey(tab) === key),
            }))
          },
        }
      },
      removeTab: (index: number) => removeTab(index),
      // User-initiated close: records the tab so it can be reopened.
      // Cleanup paths (missing sessions, archive, server removal) go through
      // removeTab and friends directly and are not recorded.
      closeTab(index: number) {
        const tab = store()[index]

        if (!tab) return

        if (tab.type === "session") updateClosed((stack) => pushClosedTab(stack, tab, index, info[tabKey(tab)]))
        removeTab(index)
      },
      closeGroup(id: string) {
        const group = entries.find((entry) => entry.type === "group" && entry.id === id)

        if (group?.type !== "group") return
        const keys = group.tabs.map(tabKey)
        const index = store().findIndex((tab) => tabKey(tab) === keys[0])

        const keep = store().slice(index + keys.length).find((tab) => !isHiddenServerTab(tab)) ??
          store().slice(0, index).findLast((tab) => !isHiddenServerTab(tab))

        actions.closeTabs(keys, keep, id)
      },
      closeTabs(keys: string[], keep?: Tab, groupID?: string) {
        const removed = new Set(keys)

        const entries = store().flatMap((tab, index) => (removed.has(tabKey(tab)) ? [{ tab, index }] : []))

        // Recording right-to-left lets successive reopens restore the original positions.
        updateClosed((stack) =>
          entries
            .toReversed()
            .reduce((stack, entry) => pushClosedTab(stack, entry.tab, entry.index, info[tabKey(entry.tab)]), stack),
        )

        const route = currentRoute()
        const shown = !previewRoute() && entries.some((entry) => tabMatchesRoute(entry.tab, route))
        const remembered = recentKey()

        void startTransition(() => {
          setEntries((items) => removeTabs(items.filter((item) => item.type !== "group" || item.id !== groupID), removed))

          if (shown) {
            if (keep) navigateTab(keep)
            else {
              setRecentKey(undefined)
              navigate("/")
            }

            return
          }

          if (remembered && removed.has(remembered)) setRecentKey(keep && tabKey(keep))
        })
        entries.forEach((entry) => disposeTab(entry.tab))
      },
      lastClosedTime: () => latestClosedTime(closed, store(), isHiddenClosedTab),
      reopenClosedTab(target?: SessionTab, options?: { append?: boolean }) {
        dispatchHydration({ type: "closed.op", op: { kind: "reopen", target, options } })
      },
      removeSessionTab(input: Omit<SessionTab, "type">) {
        const current = preview.current()

        if (
          current?.server === input.server &&
          (current.sessionId === input.sessionId || current.routeSessionId === input.sessionId)
        )
          actions.closePreview()
        updateClosed((stack) => removeClosedTabs(stack, input.server, [input.sessionId]))
        const abandon = [tabKey({ type: "session", ...input })]

        const index = store().findIndex(
          (tab) =>
            tab.type === "session" &&
            tab.server === input.server &&
            (tab.sessionId === input.sessionId || tab.routeSessionId === input.sessionId),
        )

        if (index !== -1) {
          removeTab(index, abandon)

          return
        }

        void commitPromotion(() => ({ type: "abandon", keys: abandon }))
      },
      removeServer(key: ServerConnection.Key) {
        updateClosed((stack) => stack.filter((entry) => entry.tab.server !== key))
        dispatchPromotion({ type: "abandon.server", server: key })
        const drafts = store().flatMap((tab) => (tab.type === "draft" && tab.server === key ? [tab] : []))
        const removed = store().filter((tab) => tab.server === key).map(tabKey)
        setEntries((items) => removeTabs(items, new Set(removed)))

        if (preview.current()?.server === key) actions.closePreview()

        for (const key of removed) memory.remove(key)

        for (const key of removed) removeInfo(key)

        if (removed.some((key) => key === recentKey())) setRecentKey(undefined)

        for (const draft of drafts) removeDraftPersisted(draft)
      },
      /** Lets a sidebar choose the next session when the shown one is archived or deleted, until the returned cleanup. */
      setRemovedSessionSuccessor(successor: (input: SessionTabsRemovedDetail) => boolean) {
        removedSessionSuccessor = successor

        return () => {
          if (removedSessionSuccessor === successor) removedSessionSuccessor = undefined
        }
      },
      removeSessions: (input: SessionTabsRemovedDetail) => {
        const targetServer = input.server

        const current = preview.current()

        if (current?.server === targetServer && input.sessionIDs.includes(current.sessionId)) actions.closePreview()
        updateClosed((stack) => removeClosedTabs(stack, targetServer, input.sessionIDs))

        const removed = store()
          .filter(
            (tab) => tab.type === "session" && tab.server === targetServer && input.sessionIDs.includes(tab.sessionId),
          )
          .map(tabKey)

        const abandon = input.sessionIDs.map((sessionId) =>
          tabKey({ type: "session", server: targetServer, sessionId }),
        )

        void commitPromotion(
          () => ({ type: "abandon", keys: abandon }),
          () => {
            const route = currentRoute()
            const tabs = store()
            const keys = new Set(removed)
            const index = tabs.findIndex((tab) => tabMatchesRoute(tab, route) && keys.has(tabKey(tab)))
            setEntries((items) => removeTabs(items, keys))

            if (index !== -1 && !removedSessionSuccessor?.(input)) {
              const eligible = (tab: Tab) => tab.type === "session" && !keys.has(tabKey(tab)) && !isHiddenServerTab(tab)
              const next = tabs.slice(index + 1).find(eligible) ?? tabs.slice(0, index).findLast(eligible)

              if (next) navigateTab(next)
              else navigate("/")
            }

            if (removed.some((key) => key === recentKey())) setRecentKey(undefined)
          },
        )

        for (const key of removed) memory.remove(key)

        for (const key of removed) removeInfo(key)
      },
      rememberSessionInfo(tab: SessionTab, session: SessionInfo, prompted: boolean) {
        const key = tabKey(tab)
        const current = info[key]

        const next = {
          title: session.title,
          directory: session.location.directory,
          prompted: current?.prompted === true || prompted,
        }

        if (
          current &&
          current.title === next.title &&
          current.directory === next.directory &&
          current.prompted === next.prompted
        )
          return
        console.debug("[tabs] update persisted session info", { key, sessionID: session.id, current, next })
        setInfo(key, next)
      },
      select: navigateTab,
      addSessionRoute(server: ServerConnection.Key, rootID: string, session: { id: string; parentID?: string }) {
        return actions.addSessionTab({
          server,
          sessionId: rootID,
          routeSessionId: session.parentID ? session.id : undefined,
          routeParentId: session.parentID,
        })
      },
      /** Selects a verified route on its root tab, in this window's tab scope. */
      selectSessionRoute(
        server: ServerConnection.Key,
        rootID: string,
        session: { id: string; parentID?: string },
        destination?: Parameters<typeof navigateTab>[1],
      ) {
        batch(() => {
          const tab = actions.addSessionRoute(server, rootID, session)

          actions.rememberSessionRoute(tab, session.id, session.parentID)
          navigateTab({ ...tab, routeSessionId: session.id }, destination)
        })
      },
      remember(tab: Tab) {
        preview.activate(tab)
        const key = tabKey(tab)

        if (recentKey() !== key) setRecentKey(key)
      },
      rememberSessionRoute(tab: SessionTab, sessionId: string, parentId?: string) {
        const index = store().findIndex((item) => tabKey(item) === tabKey(tab))

        if (index === -1) {
          if (preview.current() === tab) preview.setRoute(sessionId, parentId)

          return
        }

        editTabs((item) => {
          if (item.type !== "session" || tabKey(item) !== tabKey(tab)) return
          item.routeSessionId = sessionId === item.sessionId ? undefined : sessionId
          item.routeParentId = sessionId === item.sessionId ? undefined : parentId
        })
      },
      toggleHome(input: { home: boolean; current?: Tab }) {
        if (input.home) {
          const current = preview.current()

          if (current && !isHiddenServerTab(current)) {
            navigate(tabHref(current))

            return
          }

          const tab = visibleTabs().find((tab) => tabKey(tab) === recentKey())

          if (tab) navigateTab(tab)

          return
        }

        if (input.current) {
          if (input.current !== preview.current()) setRecentKey(tabKey(input.current))
          navigate("/")

          return
        }

        navigate("/")
      },
      toggleAutomations(input: { automations: boolean; current?: Tab }) {
        if (input.automations) {
          const tab = visibleTabs().find((tab) => tabKey(tab) === recentKey())

          if (tab) {
            navigateTab(tab)

            return
          }

          navigate("/")

          return
        }

        if (input.current) {
          setRecentKey(tabKey(input.current))
        }

        navigate("/automations")
      },
      hold(tab: Tab) {
        const key = tabKey(tab)
        holds.set(key, (holds.get(key) ?? 0) + 1)

        return () => {
          const count = holds.get(key)

          if (!count) return

          if (count > 1) {
            holds.set(key, count - 1)

            return
          }

          holds.delete(key)

          if (!store().some((item) => tabKey(item) === key)) disposeTab(tab)
        }
      },
      state<T>(tab: Tab, name: string, init: (namespace?: string) => T) {
        return memory.ensure(tabKey(tab), name, init, name === "prompt" ? namespace(tab) : undefined)
      },
      stateValue<T>(tab: Tab, name: string) {
        return memory.get<T>(tabKey(tab), name, name === "prompt" ? namespace(tab) : undefined)
      },
      region(tab: Tab | undefined, region: TabRegion, fallback = false) {
        if (!tab) return fallback

        if (shared(region)) return sharedSide.opened ?? fallback

        return regions[tabKey(tab)]?.[region] ?? fallback
      },
      setRegion(tab: Tab | undefined, region: TabRegion, opened: boolean) {
        if (!tab) return

        if (shared(region)) return setSharedSide("opened", opened)

        const key = tabKey(tab)
        const current = regions[key]

        if (current?.[region] === opened) return

        if (!current) {
          setRegions(key, { [region]: opened })

          return
        }

        setRegions(key, region, opened)
      },
      regionSize(tab: Tab | undefined, size: TabRegionSize) {
        if (!tab) return

        return regions[tabKey(tab)]?.[size]
      },
      setRegionSize(tab: Tab | undefined, size: TabRegionSize, value: number) {
        if (!tab) return
        const key = tabKey(tab)
        const current = regions[key]

        if (current?.[size] === value) return

        if (!current) {
          setRegions(key, { [size]: value })

          return
        }

        setRegions(key, size, value)
      },
    }

    return {
      ...actions,
      entries,
      get store() {
        return store()
      },
      get visible() {
        return visibleTabs()
      },
      info,
      closed,
      ready,
      infoReady,
      recentReady,
      recentKey,
      closedReady,
      regionsReady,
    }
  },
})
