import type { SessionInfo } from "@opencode/client/promise"
import { useDialog } from "@opencode/ui/context/dialog"
import { Button } from "@opencode/ui/button"
import { DialogFooter, DialogHeader, DialogTitleGroup, Dialog } from "@opencode/ui/dialog"
import { prefersReducedMotion } from "@opencode/ui/motion"
import { hashKey, isCancelledError, onlineManager, useQuery, useQueryClient } from "@tanstack/solid-query"
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  type JSX,
  onCleanup,
  startTransition,
  untrack,
} from "solid-js"
import { notifySessionTabsRemoved } from "@/shell/titlebar/session-events"
import { HOME_SESSION_LIMIT, retainHomeSessions } from "@/home/sessions/index"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection } from "@/runtime/server/registry"
import { mergeRootSessionIndex } from "@/runtime/server/session-index"
import { useGlobal } from "@/runtime/server/runtime"
import { sessionHasOpenTab, useTabs } from "@/shell/tabs/tabs"
import { errorMessage } from "@/shell/layout/helpers"
import { useSessionTabAvatarState } from "@/shell/layout/project-avatar-state"
import { sessionTreeIDs } from "@/session/requests/session-request-tree"
import { pathKey } from "@/workspaces/path-key"
import { createSessionExporter } from "@/session/commands/export-session"
import { useSessionTitleRegenerator } from "@/session/commands/regenerate-title"
import {
  createSessionDeleteState,
  selectSessionDeleteView,
  SESSION_DELETE_TIMEOUT_MS,
  transitionSessionDelete,
  type SessionDeleteEffect,
  type SessionDeleteEvent,
} from "@/session/delete-machine"
import { usePlatform } from "@/runtime/platform/platform"
import { sessionLabel, sessionTitle } from "@/session/title"
import { showToast } from "@/shell/notifications/toast"
import { archiveHomeSession } from "./archive"
import {
  homeSessionsQuery,
  homeSessionsQueryKey,
  lookupHomeSession,
  projectSessionDirectories,
  projectSessionsQuery,
} from "./queries"
import {
  HOME_SESSIONS_STALE_MS,
  INITIAL_HOME_SESSIONS_LOAD_STATE,
  selectHomeSessionsListView,
  selectHomeSessionsSearchLoading,
  transitionHomeSessionsLoad,
  type HomeSessionsLoadEffect,
  type HomeSessionsLoadEvent,
  type HomeSessionsTarget,
  type HomeSessionsTimer,
} from "./load-machine"
import type { HomeController } from "../model"
import { buildHomeSessionRecords, homeProjectForSession, homeSessionLocation, type HomeSessionRecord } from "./records"

export type { HomeSessionRecord } from "./records"

export type HomeSessionGroup = {
  id: "today" | "yesterday" | "older"
  title: string
  sessions: HomeSessionRecord[]
}

export type OpenSessionOptions = { background?: boolean }

export function createHomeSessionsController(home: HomeController) {
  const tabs = useTabs()
  const dialog = useDialog()
  const language = useLanguage()
  const platform = usePlatform()
  const queryClient = useQueryClient()
  const global = useGlobal()
  const bookmarks = () => !!home.selection.value().bookmarks

  const projectDirectories = createMemo(() => {
    const selected = bookmarks() ? undefined : home.selection.value().directory

    if (!selected) return
    const project = home.project.selected()

    return project ? projectSessionDirectories(project) : [selected]
  })

  const [load, setLoad] = createSignal(INITIAL_HOME_SESSIONS_LOAD_STATE)
  // Bumped when the shared index cache changes, so lists written by the sidebar, a rename or a delete show here.
  const [cacheVersion, setCacheVersion] = createSignal(0)
  const loadTimers: Partial<Record<HomeSessionsTimer, ReturnType<typeof setTimeout>>> = {}

  // Each server owns separate Recent and Bookmarks caches; picking a project only filters Recent.
  const focus = createMemo(
    () => {
      const conn = home.server.focused()

      if (!conn) return
      const key = ServerConnection.key(conn)

      const marked = bookmarks()

      return {
        conn,
        key,
        marked,
        queryKey: homeSessionsQueryKey(conn, marked),
        connection: homeSessionsConnection(conn, key),
      }
    },
    undefined,
    { equals: (a, b) => a?.conn === b?.conn && a?.marked === b?.marked && a?.connection === b?.connection },
  )

  function homeSessionsConnection(
    conn: ServerConnection.Any,
    key: ServerConnection.Key,
  ): HomeSessionsTarget["connection"] {
    if (home.server.focusedContext()?.sdk.connection.status() === "connected") return "connected"
    const health = home.server.health(conn)

    if (global.serverSignedOut(key) || health?.type === "unauthorized" || health?.type === "auth") return "auth"

    if (health?.type === "incompatible") return "incompatible"

    if (health?.type === "unreachable" || health?.type === "stopped") return "offline"

    return "connecting"
  }

  function homeSessionsTarget(current = focus()): HomeSessionsTarget | undefined {
    if (!current) return
    const cache = queryClient.getQueryState<SessionInfo[]>(current.queryKey)
    const cached = cache?.data !== undefined

    return {
      server: current.key,
      connection: current.connection,
      cached,
      stale: !cached || cache.isInvalidated || Date.now() - cache.dataUpdatedAt >= HOME_SESSIONS_STALE_MS,
    }
  }

  // Effects run untracked: a dispatch from an effect must not subscribe it to the machine or the server list.
  const dispatchLoad = (event: HomeSessionsLoadEvent) =>
    untrack(() => {
      const previous = load()
      const next = transitionHomeSessionsLoad(previous, event)

      if (next.state !== previous) setLoad(next.state)
      next.effects.forEach(runLoadEffect)
    })

  function runLoadEffect(effect: HomeSessionsLoadEffect) {
    if (effect.type === "timer.start") {
      clearTimeout(loadTimers[effect.timer])
      loadTimers[effect.timer] = setTimeout(() => dispatchLoad(effect.event), effect.delayMs)

      return
    }

    if (effect.type === "timer.stop") {
      clearTimeout(loadTimers[effect.timer])
      loadTimers[effect.timer] = undefined

      return
    }

    // A probe that finds the server still away leaves the connection unchanged, so report the target again.
    if (effect.type === "probe.servers") {
      void global.servers.retry().then(() => dispatchLoad({ type: "context.changed", target: homeSessionsTarget() }))

      return
    }

    const current = focus()

    if (!current || current.key !== effect.server) return
    const conn = current.conn

    if (effect.type === "fetch.cancel") {
      void queryClient.cancelQueries({ queryKey: current.queryKey, exact: true })

      return
    }

    const attempt = effect.attempt
    const ctx = home.server.context(conn)

    if (!ctx) {
      dispatchLoad({ type: "fetch.failed", attempt, message: language.t("common.requestFailed") })

      return
    }

    // Through the shared query, so a fetch the sidebar already started is joined and the result lands in its cache.
    void queryClient.fetchQuery({ ...homeSessionsQuery(conn, ctx, current.marked), staleTime: 0 }).then(
      () => {
        // Cancelling a refresh can resolve with its previous (already invalidated) snapshot.
        if (current.marked && queryClient.getQueryState(current.queryKey)?.isInvalidated) refreshCancelled()
        dispatchLoad({ type: "fetch.succeeded", attempt, reducedMotion: prefersReducedMotion() })
      },
      (cause) => {
        if (current.marked && isCancelledError(cause) && refreshCancelled()) return
        dispatchLoad({ type: "fetch.failed", attempt, message: errorMessage(cause, language.t("common.requestFailed")) })
      },
    )

    function refreshCancelled() {
      const state = load()
      const target = focus()

      // The origin invalidates after cancelling an obsolete snapshot. A second cancel can revert to an
      // already-invalidated cache with no new invalidate notification. Only restart the live attempt.
      if (state.status !== "loading" && state.status !== "refreshing") return false
      if (state.attempt !== attempt || target?.conn !== conn || !target.marked) return false
      const next = homeSessionsTarget(target)

      if (next?.connection !== "connected") return false
      dispatchLoad({ type: "context.changed", target: undefined })
      dispatchLoad({ type: "context.changed", target: { ...next, stale: true } })
      return true
    }
  }

  createEffect((previous: ReturnType<typeof focus>) => {
    const current = focus()
    // Reset the phase, not the cache or attempt counter, when switching lists on the same server.
    if (previous && (previous.conn !== current?.conn || previous.marked !== current?.marked))
      dispatchLoad({ type: "context.changed", target: undefined })
    untrack(() => dispatchLoad({ type: "context.changed", target: homeSessionsTarget(current) }))
    return current
  })

  // The query refetched on invalidation and on reconnect while stale; the machine keeps both.
  onCleanup(
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated") return
      const family = event.query.queryKey[0]

      if (family !== "home-sessions" && family !== "home-bookmarks") return
      const current = untrack(focus)

      if (!current || event.query.queryHash !== hashKey(current.queryKey)) return
      setCacheVersion((version) => version + 1)

      if (event.action.type !== "invalidate" || current.connection !== "connected") return
      dispatchLoad({ type: "refresh", server: current.key })
    }),
  )
  onCleanup(
    onlineManager.subscribe((online) => {
      const target = untrack(homeSessionsTarget)

      if (!online || target?.connection !== "connected" || !target.stale) return
      dispatchLoad({ type: "refresh", server: target.server })
    }),
  )
  onCleanup(() => dispatchLoad({ type: "disposed" }))

  const fetchedSessions = createMemo(() => {
    // The machine settles after the cache write it reports, so a new phase always reads the new list.
    cacheVersion()
    load()
    const current = focus()

    return (current && queryClient.getQueryData<SessionInfo[]>(current.queryKey)) || []
  })

  const scoped = useQuery(() =>
    projectSessionsQuery(home.server.focused(), home.server.focusedContext(), projectDirectories()),
  )

  const indexedSessions = createMemo(() => {
    const ctx = home.server.focusedContext()
    const conn = home.server.focused()

    if (!ctx || !conn) return []

    const fetched = bookmarks()
      ? fetchedSessions()
      : [...fetchedSessions(), ...(scoped.isPending ? [] : (scoped.data?.().sessions ?? []))]
    const sessions = ctx.data.session
      .apply(mergeRootSessionIndex(fetched, ctx.data.session.known()))
      .filter((session) => session.time.archived === undefined)

    return bookmarks()
      ? sessions.filter((session) => session.experimental?.bookmarked)
      : retainHomeSessions(sessions, HOME_SESSION_LIMIT, Date.now())
  })

  const recordsFor = (sessions: () => SessionInfo[]) =>
    buildHomeSessionRecords({
      sessions,
      projectDirectories,
      projects: home.project.list,
      resolveProject: (session) => home.server.focusedContext()?.projects.forSession(session),
    })

  const allRecords = createMemo(() => recordsFor(indexedSessions))

  // Search adds the server's title matches to the index. They read through the live store like the index, so a rename,
  // archive or delete since the request shows; archived matches stay only when the search asked for them.
  const searchRecords = (found: readonly SessionInfo[] = [], archived = false) => {
    const ctx = home.server.focusedContext()

    if (!ctx || found.length === 0) return allRecords()
    const ids = new Set(found.map((session) => session.id))

    const matches = ctx.data.session
      .apply(mergeRootSessionIndex(found, ctx.data.session.known().filter((session) => ids.has(session.id))))
      .filter((session) =>
        bookmarks()
          ? session.time.archived === undefined && session.experimental?.bookmarked
          : archived || session.time.archived === undefined,
      )

    return recordsFor(() => [...matches, ...indexedSessions()])
  }

  const records = createMemo(() => (bookmarks() ? allRecords() : allRecords().slice(0, HOME_SESSION_LIMIT)))
  const groups = createMemo(() => groupSessions(records(), language))
  const prefetched = new Set<string>()

  const location = (record: HomeSessionRecord) => {
    const branch = home.server.focusedContext()?.data.location.vcs.info(record.session.location)?.branch.current

    return homeSessionLocation(record.session.location.directory, branch)
  }

  const syncLocations = (record?: HomeSessionRecord) => {
    if (platform.platform !== "desktop") return
    const ctx = home.server.focusedContext()

    if (!ctx) return

    if (record) {
      if (!ctx.data.location.info(record.session.location)) return
      void ctx.data.location.vcs.sync(record.session.location).catch(() => undefined)

      return
    }

    const locations = new Map(
      records()
        .filter((record) => !!ctx.data.location.info(record.session.location))
        .map((record) => [pathKey(record.session.location.directory), record.session.location] as const),
    )

    void Promise.allSettled(Array.from(locations.values(), (location) => ctx.data.location.vcs.sync(location)))
  }

  createEffect(() => {
    const ctx = home.server.focusedContext()
    const conn = home.server.focused()

    if (!ctx || !conn) return
    records()
      .slice(0, 2)
      .forEach((record) => {
        const key = `${ServerConnection.key(conn)}\0${record.session.id}`

        if (prefetched.has(key)) return
        prefetched.add(key)
        void untrack(() => ctx.data.session.sync(record.session.id)).catch(() => {})
      })
  })

  // A save the caller cancelled still updates the list if the server took it.
  const rename = async (server: ServerConnection.Key, session: SessionInfo, title: string, signal?: AbortSignal) => {
    const conn = home.server.list().find((item) => ServerConnection.key(item) === server)
    const ctx = conn ? home.server.context(conn) : undefined

    if (!conn || !ctx) return false
    const next = title.trim()

    if (!next || next === sessionLabel(session)) return true

    return ctx.sdk.api.session
      .update({ sessionID: session.id, title: next }, { signal })
      .then(() => {
        ctx.data.session.remember({ ...(ctx.data.session.get(session.id) ?? session), title: next })
        // Rename advances time.updated server-side; like the iOS app, the session moves when the list next reloads.
        for (const marked of [false, true]) {
          queryClient.setQueryData<SessionInfo[]>(homeSessionsQueryKey(conn, marked), (current) =>
            current?.map((item) => (item.id === session.id ? { ...item, title: next } : item)),
          )
        }

        return true
      })
      .catch((cause) => {
        if (signal?.aborted) return false
        showToast({
          title: language.t("common.requestFailed"),
          description: errorMessage(cause, language.t("common.requestFailed")),
        })

        return false
      })
  }

  const exporter = createSessionExporter()
  const titleRegenerator = useSessionTitleRegenerator()

  const serverContext = (server: ServerConnection.Key) => {
    const conn = home.server.list().find((item) => ServerConnection.key(item) === server)
    const ctx = conn ? home.server.context(conn) : undefined

    return conn && ctx ? { conn, ctx } : undefined
  }

  function DeleteDialog(props: { server: ServerConnection.Key; session: SessionInfo }) {
    const name = () => sessionTitle(props.session.title) ?? language.t("command.session.new")
    const [deleteState, setDeleteState] = createSignal(createSessionDeleteState(props.session.id))
    let timer: ReturnType<typeof setTimeout> | undefined

    const dispatch = (event: SessionDeleteEvent) => {
      const next = transitionSessionDelete(untrack(deleteState), event)

      if (next.state !== untrack(deleteState)) setDeleteState(next.state)
      next.effects.forEach(run)
    }

    // Read when the user confirms, before the delete hides the session and its children from the list.
    const deleteTarget = () => {
      const ctx = serverContext(props.server)?.ctx

      return ctx ? { removedIDs: sessionTreeIDs(ctx.data.session.list(), props.session.id) } : undefined
    }

    function run(effect: SessionDeleteEffect) {
      if (effect.type === "delete.run") {
        const target = serverContext(props.server)

        if (!target) return dispatch({ type: "delete.failed", attempt: effect.attempt, cause: undefined })
        const rows = homeRowTops()
        // The data layer hides the session at once, keeps it hidden after session.deleted, and shows it again if the
        // request fails, so the cached index drops it only once the server has.
        const request = Promise.try(() => target.ctx.data.session.remove(effect.sessionID))
        animateHomeRowsUp(rows)
        void request
          .finally(() => void queryClient.invalidateQueries({ queryKey: ["home-sessions", target.conn], exact: true }))
          .then(
            () => dispatch({ type: "delete.succeeded", attempt: effect.attempt, target: effect.target }),
            (cause: unknown) => dispatch({ type: "delete.failed", attempt: effect.attempt, cause }),
          )

        return
      }

      if (effect.type === "dialog.close") return dialog.close()

      if (effect.type === "session.removed") {
        const conn = serverContext(props.server)?.conn

        if (conn) {
          for (const marked of [false, true]) {
            queryClient.setQueryData<SessionInfo[]>(homeSessionsQueryKey(conn, marked), (current) =>
              current?.filter((item) => !effect.target.removedIDs.includes(item.id)),
            )
          }
        }
        notifySessionTabsRemoved({
          server: props.server,
          directory: props.session.location.directory,
          sessionIDs: [...effect.target.removedIDs],
        })

        return
      }

      if (effect.type === "toast.delete-failed")
        return showToast({
          title: language.t("session.delete.failed.title"),
          description:
            effect.cause === undefined
              ? undefined
              : errorMessage(effect.cause, language.t("session.delete.failed.title")),
        })

      clearTimeout(timer)
      timer = undefined

      if (effect.type === "timer.cancel") return
      timer = setTimeout(
        () => dispatch({ type: "delete.timed-out", attempt: effect.attempt }),
        SESSION_DELETE_TIMEOUT_MS,
      )
    }

    onCleanup(() => dispatch({ type: "disposed" }))
    const busy = () => selectSessionDeleteView(deleteState()).busy

    return (
      <Dialog fit>
        <DialogHeader hideClose>
          <DialogTitleGroup
            title={language.t("session.delete.title")}
            description={language.t("session.delete.confirm", { name: name() })}
          />
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" autofocus disabled={busy()} onClick={() => dispatch({ type: "cancel.requested" })}>
            {language.t("common.cancel")}
          </Button>
          <Button
            variant="danger"
            disabled={busy()}
            onClick={() => dispatch({ type: "confirm.requested", target: deleteTarget() })}
          >
            {language.t("session.delete.button")}
          </Button>
        </DialogFooter>
      </Dialog>
    )
  }

  function eligible(session: SessionInfo) {
    const current = home.server.focusedContext()?.data.session.apply([session])[0]
    return (
      !!current &&
      current.time.archived === undefined &&
      (!bookmarks() || (!current.parentID && !!current.experimental?.bookmarked))
    )
  }

  return {
    copy: {
      language,
    },
    data: {
      records,
      groups,
      bookmarks,
      listView: createMemo(() => selectHomeSessionsListView(load(), groups().length > 0)),
      loading: () => selectHomeSessionsSearchLoading(load()),
      retry: () => dispatchLoad({ type: "retry" }),
      searchRecords,
      /** The selected project's directories, which scope the server's title search; none searches the whole server. */
      searchDirectories: projectDirectories,
    },
    platform: {
      desktop: platform.platform === "desktop",
    },
    location: {
      value: location,
      sync: syncLocations,
    },
    session: {
      eligible,
      showProjectName: () => !home.project.selected(),
      server: () => home.selection.value().server,
      canCreate: () => !bookmarks() && !!home.project.newSession(),
      lookup: async (sessionID: string, signal?: AbortSignal) => {
        const ctx = home.server.focusedContext()

        if (!ctx) return
        const result = await lookupHomeSession(ctx, sessionID, signal)

        if (!result || ctx !== home.server.focusedContext() || !eligible(result)) return

        return buildHomeSessionRecords({
          sessions: () => [result],
          projectDirectories,
          projects: home.project.list,
          resolveProject: ctx.projects.forSession,
        })[0]
      },
      create: home.project.openNewSession,
      open: (session: SessionInfo, options?: OpenSessionOptions) => {
        const project = homeProjectForSession(session, home.project.list())
        const conn = home.server.focused()

        if (!conn) return
        const connKey = ServerConnection.key(conn)
        const directory = project?.worktree ?? session.location.directory
        const ctx = home.server.focusedContext()

        if (!ctx) return
        const owner = currentRoute()
        const selection = home.selection.value()
        const controller = new AbortController()
        openLookup = controller

        const owns = () =>
          !controller.signal.aborted &&
          currentRoute() === owner &&
          home.selection.value() === selection &&
          home.server.focusedContext() === ctx
        const open = (root: SessionInfo) => {
          if (!owns()) return

          if (!options?.background) void ctx.data.session.message.sync(session.id).catch(() => undefined)
          // Commit cache/project changes with navigation instead of rebuilding the outgoing Home list.
          void startTransition(() => {
            if (!owns()) return

            if (options?.background) tabs.addSessionRoute(connKey, root.id, session)
            else tabs.selectSessionRoute(connKey, root.id, session)
            // Keep the canonical record's server times: the list row may carry a local send bump.
            ctx.data.session.remember(ctx.data.session.get(session.id) ?? session)

            if (!options?.background) {
              ctx.projects.touch(ctx.projects.explicit(session.location.directory) ? session.location.directory : directory)
            }
          })
        }

        if (!options?.background) void ctx.data.session.message.sync(session.id).catch(() => undefined)
        // Commit cache/project changes with navigation instead of rebuilding
        // the outgoing Home list before leaving it.
        void startTransition(() => {
          const tab = tabs.addSessionTab({ server: connKey, sessionId: session.id })

          if (!options?.background) tabs.select(tab)
          // Keep the canonical record's server times: the list row may carry a local send bump.
          ctx.data.session.remember(ctx.data.session.get(session.id) ?? session)

          if (!options?.background) ctx.projects.touch(directory)
        })
      },
      archive: async (session: SessionInfo) => {
        const conn = home.server.focused()
        const ctx = home.server.focusedContext()

        if (!conn || !ctx) return
        await archiveHomeSession({
          server: ServerConnection.key(conn),
          session,
          // TODO: Restore archiving when the V2 client exposes a session archive API.
          archive: async (_sessionID) => Promise.reject(new Error("Session archiving is unavailable")),
          remove() {},
          onError: (cause) =>
            showToast({
              title: language.t("common.requestFailed"),
              description: errorMessage(cause, language.t("common.requestFailed")),
            }),
        })
      },
      rename,
      regenerateTitle: (server: ServerConnection.Key, session: SessionInfo) =>
        titleRegenerator.regenerate({ server, sessionID: session.id, previousTitle: session.title }),
      regeneratingTitle: (server: ServerConnection.Key, session: SessionInfo) =>
        titleRegenerator.regenerating({ server, sessionID: session.id }),
      export: (server: ServerConnection.Key, session: SessionInfo) =>
        exporter.export({ server, sessionID: session.id }),
      exporting: (server: ServerConnection.Key, session: SessionInfo) =>
        exporter.exporting({ server, sessionID: session.id }),
      showDelete: (server: ServerConnection.Key, session: SessionInfo) =>
        dialog.show(() => <DeleteDialog server={server} session={session} />),
    },
    tab: {
      isOpen: (record: HomeSessionRecord) => {
        const server = home.selection.value().server

        return !!server && sessionHasOpenTab(tabs.store, server, record.session)
      },
    },
  }
}

const HOME_ROW_SELECTOR = '[data-component="home-session-row-container"]'

function homeRowTops() {
  return new Map(
    Array.from(document.querySelectorAll<HTMLElement>(HOME_ROW_SELECTOR), (row) => {
      return [row.dataset.sessionId, row.getBoundingClientRect().top] as const
    }),
  )
}

// FLIP: rows below a removed row jump up in layout; play the difference back as a short transform.
function animateHomeRowsUp(tops: Map<string | undefined, number>) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return

  document.querySelectorAll<HTMLElement>(HOME_ROW_SELECTOR).forEach((row) => {
    const before = tops.get(row.dataset.sessionId)
    const delta = before === undefined ? 0 : before - row.getBoundingClientRect().top

    if (delta === 0) return
    row.animate([{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }], {
      duration: 180,
      easing: "cubic-bezier(0.645, 0.045, 0.355, 1)",
    })
  })
}

export function homeSessionSearchKey(record: HomeSessionRecord) {
  return `${pathKey(record.session.location.directory)}:${record.session.id}`
}

// Calendar day in the local time zone, comparable as a number.
function localDay(date: Date) {
  return date.getFullYear() * 10_000 + date.getMonth() * 100 + date.getDate()
}

export function groupSessions(
  records: HomeSessionRecord[],
  language: ReturnType<typeof useLanguage>,
): HomeSessionGroup[] {
  const now = new Date()
  const today = localDay(now)
  const yesterday = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))

  const day = (record: HomeSessionRecord) =>
    localDay(new Date(record.session.time.updated ?? record.session.time.created))

  const todaySessions = records.filter((record) => day(record) === today)
  const yesterdaySessions = records.filter((record) => day(record) === yesterday)
  const olderSessions = records.filter((record) => day(record) !== today && day(record) !== yesterday)

  const olderTitle =
    todaySessions.length === 0 && yesterdaySessions.length === 0
      ? language.t("sidebar.project.recentSessions")
      : language.t("home.sessions.group.older")

  return [
    { id: "today" as const, title: language.t("home.sessions.group.today"), sessions: todaySessions },
    { id: "yesterday" as const, title: language.t("home.sessions.group.yesterday"), sessions: yesterdaySessions },
    { id: "older" as const, title: olderTitle, sessions: olderSessions },
  ].filter((group) => group.sessions.length > 0)
}

export type HomeSessionsController = ReturnType<typeof createHomeSessionsController>

export function HomeSessionStatusController(props: {
  server: ServerConnection.Key
  record: HomeSessionRecord
  isOpenTab: (record: HomeSessionRecord) => boolean
  render: (state: { unread: Accessor<boolean>; loading: Accessor<boolean>; open: Accessor<boolean> }) => JSX.Element
}) {
  const avatar = useSessionTabAvatarState(
    () => props.server,
    () => props.record.session.id,
    () => true,
    // Home rows can come from the fetched index before the session is loaded.
    () => props.record.session,
  )

  return props.render({
    unread: avatar.unread,
    loading: avatar.loading,
    open: () => props.isOpenTab(props.record),
  })
}
