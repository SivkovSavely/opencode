import { DataProvider, type TurnDiffInput } from "@opencode/session-ui/context"
import { MarkdownProvider, type ReadMarkdownImage } from "@opencode/session-ui/context/markdown"
import { useNavigate, useParams } from "@solidjs/router"
import { useQuery } from "@tanstack/solid-query"
import { createMemo, onCleanup, untrack, type ParentProps } from "solid-js"
import { useProviders } from "@/providers/catalog/providers"
import { LocalProvider } from "@/providers/models/selection"
import type { ServerConnection } from "@/runtime/server/registry"
import { rootSession, sessionHref } from "@/shell/routes/session"
import { useServer } from "@/runtime/server/current"
import { useGlobal } from "@/runtime/server/runtime"
import { useServerSDK } from "@/runtime/server/client"
import { findSessionTab, useTabs } from "@/shell/tabs/tabs"
import { readLocalImage } from "@/runtime/server/image"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import { createTurnDiffCache } from "@/session/timeline/turn-diffs"
import { useSettings } from "@/settings/model"
import { useCurrentRoute } from "@/shell/state/layout"

export function SessionUIProvider(
  props: ParentProps<{
    directory: string
    server: ServerConnection.Key
  }>,
) {
  const navigate = useNavigate()
  const params = useParams()
  const server = useServer()
  const global = useGlobal()
  const data = server.ctx.data
  const currentRoute = useCurrentRoute()
  const serverSDK = useServerSDK()
  const tabs = useTabs()
  const language = useLanguage()
  const settings = useSettings()
  const directory = () => props.directory
  let active = true
  onCleanup(() => {
    active = false
  })

  const owns = (owner: ReturnType<typeof currentRoute>) =>
    active &&
    owner === currentRoute() &&
    owner.type === "session" &&
    owner.server === props.server &&
    owner.server === server.key &&
    global.serverCtx(owner.server) === server.ctx

  const readImage = createMemo<ReadMarkdownImage>(() => {
    const dir = directory()

    return (path, signal) => readLocalImage(serverSDK.api, dir, path, signal)
  })

  const href = (sessionID: string) => sessionHref(props.server, sessionID)

  const navigateToSession = async (sessionID: string) => {
    const owner = currentRoute()

    if (owner.type !== "session" || !owns(owner)) return
    const parentID = owner.sessionId

    const session =
      data.session.get(sessionID) ?? (await serverSDK.api.session.get({ sessionID }).catch(() => undefined))

    if (
      !owns(owner) ||
      !session ||
      session.id !== sessionID ||
      session.id === parentID ||
      session.parentID !== parentID ||
      session.time.archived
    )
      return
    data.session.remember(session)

    const tab = tabs.store.find(
      (item) =>
        item.type === "session" &&
        item.server === owner.server &&
        (item.sessionId === parentID || item.routeSessionId === parentID),
    )

    if (tab?.type === "session") tabs.rememberSessionRoute(tab, sessionID, parentID)
    await data.session.sync(sessionID).catch(() => undefined)

    if (!owns(owner)) return
    navigate(sessionHref(owner.server, sessionID))
  }

  const openReferencedSession = async (sessionID: string) => {
    const owner = currentRoute()

    if (!owns(owner)) return
    // The transcript may mention a session from another server (or one that was deleted).
    // Resolve it on this server before touching tabs or the current route.
    const session = await serverSDK.api.session.get({ sessionID }).catch(() => undefined)

    if (!owns(owner)) return

    if (!session || session.id !== sessionID || session.time.archived) {
      showToast({ title: language.t("session.error.notFound") })

      return
    }

    data.session.remember(session)

    const root = await rootSession(session, async (id) => {
      const cached = data.session.get(id)

      if (cached) return cached
      const ancestor = await serverSDK.api.session.get({ sessionID: id })

      if (!owns(owner)) throw new Error("Session navigation owner changed")
      data.session.remember(ancestor)

      return ancestor
    }).catch(() => undefined)

    if (!root || !owns(owner)) return

    const tab = tabs.addSessionTab({
      server: server.key,
      sessionId: root.id,
      routeSessionId: session.parentID ? session.id : undefined,
      routeParentId: session.parentID,
    })

    if (tab.type === "session") tabs.rememberSessionRoute(tab, session.id, session.parentID)
    tabs.select(tab)
  }

  const sessionTitle = (id: string) => {
    const session = data.session.get(id)

    return session && !session.time.archived ? session.title || language.t("command.session.new") : undefined
  }

  const providers = useProviders(directory)

  const config = useQuery(() => ({
    queryKey: [serverSDK.scope, "session-ui-config", directory()],
    enabled: serverSDK.connection.status() === "connected",
    queryFn: () => serverSDK.api.config.get({ location: { directory: directory() } }),
  }))

  onCleanup(
    serverSDK.event.on("config.updated", (event) => {
      if (event.location && event.location.directory !== directory()) return
      void config.refetch()
    }),
  )

  // Matches the server: the highest-priority document that sets `experimental` decides.
  const backgroundCompaction = () =>
    config.data
      ?.flatMap((entry) => (entry.type === "document" && entry.info.experimental ? [entry.info.experimental] : []))
      .at(-1)?.background_compaction === true

  // Turn diffs live in the routed tab's in-memory state, so they outlast timeline remounts and go when the tab closes.
  // A cached timeline keeps the source it had while routed, so a child keeps its tab's diffs after the tab returns to
  // the parent. A route without an open tab, such as one whose tab is closing, loads into a loose cache rather than
  // tab state nothing would remove.
  const looseTurnDiffs = createTurnDiffCache()

  const turnDiffCache = createMemo(() => {
    const tab = params.id ? findSessionTab(tabs.store, props.server, params.id) : undefined

    return tab ? untrack(() => tabs.state(tab, "turnDiffs", createTurnDiffCache)) : looseTurnDiffs
  })

  const turnDiff = createMemo(() => {
    const cache = turnDiffCache()

    return {
      get: cache.get,
      load: (input: TurnDiffInput) => cache.load(input, () => serverSDK.api.session.diff(input)),
    }
  })

  const sessionUIData = createMemo(() => ({
    provider: providers.ready()
      ? { all: providers.all(), default: providers.default(), connected: providers.connected().map((item) => item.id) }
      : undefined,
    session: data.session.list(),
    session_status: Object.fromEntries(
      data.session
        .list()
        .map((session) => [
          session.id,
          data.session.status(session.id) === "running" ? ({ type: "busy" } as const) : ({ type: "idle" } as const),
        ]),
    ),
    session_diff: {},
  }))

  return (
    <LocalProvider>
      <DataProvider
        data={sessionUIData()}
        directory={directory()}
        sessionID={params.id}
        agents={settings.visibility.customAgents()}
        shellRunning={(id) => !!data.shell.get(id)}
        shellOutput={(input, options) => serverSDK.api.shell.output(input, options)}
        readMedia={(uri, mime, signal) => serverSDK.media.load(uri, mime, signal)}
        peekMedia={(uri, mime) => serverSDK.media.peek(uri, mime)}
        turnDiff={turnDiff()}
        onNavigateToSession={navigateToSession}
        onSessionHref={href}
        backgroundCompaction={backgroundCompaction()}
      >
        <MarkdownProvider readImage={readImage()} openSession={openReferencedSession} sessionTitle={sessionTitle}>
          {props.children}
        </MarkdownProvider>
      </DataProvider>
    </LocalProvider>
  )
}
