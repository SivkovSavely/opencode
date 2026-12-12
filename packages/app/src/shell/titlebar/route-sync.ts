import { batch, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import type { SessionInfo } from "@opencode/client/promise"
import { useLayout } from "@/shell/state/layout"
import { useGlobal } from "@/runtime/server/runtime"
import { tabKey, useTabs } from "@/shell/tabs/tabs"
import { useProjectNavigation } from "@/shell/project-navigation"
import { tabProjectDirectory } from "@/shell/tabs/project-sessions"
import { rootSession } from "@/shell/routes/session"
import { useSettings } from "@/settings/model"
import {
  cachedRootID,
  INITIAL_ROUTE_TAB_STATE,
  transitionRouteTab,
  type RouteTabEffect,
  type RouteTabEvent,
  type RouteTarget,
} from "./route-machine"

// A root lookup that has not answered by then counts as failed, so the route can still take a tab once it resolves.
const RESOLVE_TIMEOUT_MS = 15_000

/** Keeps the tab strip in step with the route: finds the tab that shows it, and adds (outside Inbox) or remembers it. */
export function createRouteTabSync() {
  const layout = useLayout()
  const global = useGlobal()
  const tabs = useTabs()
  const projectNavigation = useProjectNavigation()
  const settings = useSettings()
  const [routeState, setRouteState] = createSignal(INITIAL_ROUTE_TAB_STATE)
  const lookups = new Map<number, { controller: AbortController; timer: ReturnType<typeof setTimeout> }>()

  const preparing = createMemo(() => {
    const route = layout.route()

    return route.type === "session" && !!tabs.pendingSession(route.server, route.sessionId)
  })

  const session = createMemo(() => {
    const route = layout.route()

    if (route.type !== "session" || preparing()) return

    return global.serverCtx(route.server)?.data.session.get(route.sessionId)
  })

  const rootID = createMemo(() => {
    const route = layout.route()

    if (route.type !== "session") return

    if (preparing()) return route.sessionId
    const ctx = global.serverCtx(route.server)

    return ctx && cachedRootID(route.sessionId, ctx.data.session.get)
  })

  const currentTab = createMemo(() => {
    const route = layout.route()

    if (route.type === "draft")
      return tabs.store.find((item) => item.type === "draft" && item.draftID === route.draftID)

    if (route.type !== "session") return
    const root = rootID()

    if (root) {
      const tab = tabs.sessionTab(route.server, root)

      return tab?.type === "session" && tab.sessionId === root ? tab : undefined
    }

    // Keep an explicitly selected root/descendant route while its cache fills, never infer an intermediate root.
    const direct = tabs.sessionTab(route.server, route.sessionId)

    return direct?.type === "session" && (!session()?.parentID || direct.routeSessionId === route.sessionId)
      ? direct
      : undefined
  })

  // Home's project selection is shared across windows; this window's last project can differ.
  createEffect(() => {
    if (!projectNavigation() || !tabs.recentReady() || !tabs.infoReady()) return
    const tab = currentTab()

    if (!tab) return
    const route = layout.route()

    const directory = tabProjectDirectory(
      global.serverCtx(tab.server),
      tab,
      tabs.info[tabKey(tab)]?.directory,
      route.type === "session" ? route.sessionId : undefined,
    )

    untrack(() => tabs.rememberTarget(tab.server, directory))
  })

  const dispatch = (event: RouteTabEvent) =>
    untrack(() => {
      const previous = routeState()
      const result = transitionRouteTab(previous, event)

      if (result.state !== previous) setRouteState(result.state)
      result.effects.forEach(run)
    })

  const run = (effect: RouteTabEffect) => {
    if (effect.type === "session.resolve") {
      resolve(effect.attempt, effect.target)

      return
    }

    if (effect.type === "attempt.abort") {
      const lookup = lookups.get(effect.attempt)

      if (!lookup) return
      clearTimeout(lookup.timer)
      lookup.controller.abort()
      lookups.delete(effect.attempt)

      return
    }

    if (effect.type === "tab.add") {
      tabs.addSessionTab({ server: effect.server, sessionId: effect.sessionID })

      return
    }

    if (effect.type === "tab.route") {
      tabs.rememberSessionRoute(effect.tab, effect.sessionID, effect.parentID)

      return
    }

    tabs.remember(effect.tab)
  }

  const resolve = (attempt: number, target: RouteTarget) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), RESOLVE_TIMEOUT_MS)
    lookups.set(attempt, { controller, timer })
    const ctx = global.serverCtx(target.server)
    const owner = layout.route()

    const owns = () =>
      lookups.get(attempt)?.controller === controller &&
      layout.route() === owner &&
      global.serverCtx(target.server) === ctx

    const lookup = async () => {
      if (!ctx) throw new Error("Server is not connected")
      const fetched: SessionInfo[] = []

      const fetch = async (sessionID: string) => {
        const info = await ctx.sdk.api.session.get({ sessionID }, { signal: controller.signal })

        if (!owns() || controller.signal.aborted) throw new Error("Route lookup lost its owner")
        fetched.push(info)

        return info
      }

      // The routed session is always refreshed; only a request failure falls back to its cached record.
      const read = await ctx.sdk.api.session
        .get({ sessionID: target.sessionID }, { signal: controller.signal })
        .catch(() => undefined)

      const info = read ?? ctx.data.session.get(target.sessionID)

      if (info?.id !== target.sessionID) throw new Error(`Session identity mismatch: ${target.sessionID}`)

      if (read) fetched.push(read)

      const root = await rootSession(info, (sessionID) => {
        const cached = ctx.data.session.get(sessionID)

        return cached ? Promise.resolve(cached) : fetch(sessionID)
      })

      if (!owns() || controller.signal.aborted) throw new Error("Route lookup lost its owner")
      batch(() => fetched.forEach(ctx.data.session.remember))

      return root
    }

    // A stale or aborted attempt's result is rejected by the machine.
    void lookup()
      .then(
        (root) => ({ type: "resolve.succeeded", attempt, target, rootID: root.id }) as const,
        () => ({ type: "resolve.failed", attempt, target }) as const,
      )
      .then((event) => {
        const owned = owns()
        clearTimeout(timer)
        lookups.delete(attempt)

        if (owned) dispatch(event)
      })
  }

  createEffect(() => {
    const route = layout.route()
    const ctx = route.type === "session" ? global.serverCtx(route.server) : undefined

    dispatch({
      type: "sync",
      snapshot: {
        route,
        ready: tabs.ready(),
        tab: currentTab(),
        preview: tabs.preview(),
        recentKey: tabs.recentKey(),
        pending: preparing(),
        session: session(),
        rootID: rootID(),
        serverReady: !!ctx,
        addsTabs: settings.appearance.tabLayout() !== "inbox",
      },
    })
  })

  onCleanup(() => dispatch({ type: "dispose" }))

  return { currentTab, session, preparing }
}
