import {
  DataProvider,
  type McpAppSource,
  type SecretRequestHost,
  type SecretRequestPending,
  type ToolFileSource,
  type TurnDiffInput,
} from "@opencode/session-ui/context"
import type { ExperimentalSecretSetInput } from "@opencode/client/promise"
import { Option, Schema } from "effect"
import { MarkdownProvider, type ReadMarkdownImage } from "@opencode/session-ui/context/markdown"
import { useNavigate, useParams } from "@solidjs/router"
import { createEffect, createMemo, createSignal, on, onCleanup, untrack, type ParentProps } from "solid-js"
import { useProviders } from "@/providers/catalog/providers"
import { LocalProvider } from "@/providers/models/selection"
import type { ServerConnection } from "@/runtime/server/registry"
import { rootSession, sessionHref } from "@/shell/routes/session"
import { useServer } from "@/runtime/server/current"
import { useGlobal } from "@/runtime/server/runtime"
import { useServerSDK } from "@/runtime/server/client"
import { usePlatform } from "@/runtime/platform/platform"
import { formatServerError, isSessionNotFoundError } from "@/runtime/server/errors"
import { findSessionTab, useTabs } from "@/shell/tabs/tabs"
import { readLocalImage } from "@/runtime/server/image"
import { mediaExperiment, setMediaExperimentEnabled } from "@opencode/session-ui/media/experiment"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import { SessionExportProvider } from "@/session/commands/export-session"
import { createTurnDiffCache } from "@/session/timeline/turn-diffs"
import { SessionReferenceMenu, type SessionReferenceMenuTarget } from "@/session/session-reference-menu"
import { useSettings } from "@/settings/model"
import { useCurrentRoute } from "@/shell/state/layout"
import {
  INITIAL_SESSION_UI_NAVIGATE_STATE,
  transitionSessionUINavigate,
  type SessionNavigateOrigin,
  type SessionUINavigateEffect,
  type SessionUINavigateEvent,
} from "./session-ui-navigate-machine"
import {
  createSessionReferenceLookupState,
  transitionSessionReferenceLookup,
  type SessionReferenceLookupEffect,
  type SessionReferenceLookupEvent,
} from "./session-reference-lookup-machine"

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
  const platform = usePlatform()
  const directory = () => props.directory

  createEffect(() => setMediaExperimentEnabled(settings.general.transcriptMedia()))

  const readImage = createMemo<ReadMarkdownImage>(() => {
    const dir = directory()

    // The media experiment also looks for a file where agents commonly mean.
    const lookup = mediaExperiment.enabled && mediaExperiment.lookup

    // With it, video and audio are read too, and a file that is not there yet is read again on the next mount, not
    // retried on a timer.
    const media = mediaExperiment.enabled

    return (path, signal) => readLocalImage(serverSDK.api, dir, path, signal, { lookup, missingIsEmpty: media, media })
  })

  const href = (sessionID: string) => sessionHref(props.server, sessionID)

  // The store keeps tool-result files without their bytes (`omitToolFileData`), so a tile reads its file again from
  // the message its call is in.
  const toolFile: ToolFileSource = {
    peek: (input) => serverSDK.toolFiles.peek(input.callID, input.index),
    read(input, signal) {
      const messageID = data.session.message
        .list(input.sessionID)
        .findLast(
          (message) =>
            message.type === "assistant" &&
            message.content.some((part) => part.type === "tool" && part.id === input.callID),
        )?.id

      if (!messageID) return Promise.resolve(undefined)

      return serverSDK.toolFiles.load({ ...input, messageID }, signal)
    },
  }

  const origin = (): SessionNavigateOrigin => ({ server: props.server, sessionID: params.id, route: currentRoute() })
  const [navigation, setNavigation] = createSignal(INITIAL_SESSION_UI_NAVIGATE_STATE)
  const lookups = new Map<number, AbortController>()

  const owns = (owner: SessionNavigateOrigin) =>
    owner.route === currentRoute() && owner.server === server.key && global.serverCtx(owner.server) === server.ctx

  const currentAttempt = (attempt: number) => {
    const state = untrack(navigation)

    return state.status === "resolving" && state.attempt === attempt && owns(state.origin) ? state : undefined
  }

  const dispatchNavigation = (event: SessionUINavigateEvent) => {
    const previous = untrack(navigation)
    const next = transitionSessionUINavigate(previous, event)

    if (next.state !== previous) setNavigation(next.state)
    next.effects.forEach(runNavigation)
  }

  function runNavigation(effect: SessionUINavigateEffect) {
    if (effect.type === "child.sync") {
      const state = currentAttempt(effect.attempt)

      if (!state || state.origin.route?.type !== "session") return
      const parentID = state.origin.route.sessionId
      const sessionID = effect.targetSessionID

      void Promise.try(async () => {
        const cached = data.session.get(sessionID)
        const child = cached ?? (await serverSDK.api.session.get({ sessionID }))

        if (!currentAttempt(effect.attempt) || !validChild(child)) return false

        if (!cached) data.session.remember(child)
        await data.session.sync(sessionID).catch(() => undefined)

        return validChild(data.session.get(sessionID))

        function validChild(info: typeof cached) {
          return info?.id === sessionID && info.parentID === parentID && info.time.archived === undefined
        }
      }).then(
        (valid) => {
          if (!currentAttempt(effect.attempt)) return
          dispatchNavigation({ type: valid ? "child.synced" : "child.rejected", attempt: effect.attempt })
        },
        () => {
          if (currentAttempt(effect.attempt)) dispatchNavigation({ type: "child.rejected", attempt: effect.attempt })
        },
      )

      return
    }

    if (effect.type === "child.navigate") {
      // The tab remembers the child only when the screen goes there, so it never disagrees with the route.
      const tab = effect.origin.sessionID ? tabs.sessionTab(effect.origin.server, effect.origin.sessionID) : undefined

      if (tab?.type === "session") tabs.rememberSessionRoute(tab, effect.targetSessionID, effect.origin.sessionID)
      navigate(sessionHref(effect.origin.server, effect.targetSessionID))

      return
    }

    if (effect.type === "referenced.lookup") {
      // The transcript may mention a session from another server (or one that was deleted).
      // Resolve it on this server before touching tabs or the current route.
      const controller = new AbortController()
      lookups.set(effect.attempt, controller)
      const fetch = (sessionID: string) => serverSDK.api.session.get({ sessionID }, { signal: controller.signal })
      void Promise.try(async () => {
        const session = await fetch(effect.targetSessionID)

        if (session.id !== effect.targetSessionID || session.time.archived !== undefined) return
        const root = await rootSession(session, (id) => Promise.resolve(data.session.get(id) ?? fetch(id)))

        return { session, rootID: root.id }
      })
        .finally(() => lookups.delete(effect.attempt))
        .then(
          (resolved) => {
            if (!currentAttempt(effect.attempt)) return
            dispatchNavigation(
              resolved
                ? { type: "referenced.resolved", attempt: effect.attempt, ...resolved }
                : { type: "referenced.missing", attempt: effect.attempt },
            )
          },
          (cause: unknown) => {
            if (!currentAttempt(effect.attempt)) return
            dispatchNavigation(
              isSessionNotFoundError(cause, effect.targetSessionID)
                ? { type: "referenced.missing", attempt: effect.attempt }
                : { type: "referenced.failed", attempt: effect.attempt, cause },
            )
          },
        )

      return
    }

    if (effect.type === "referenced.abort") {
      lookups.get(effect.attempt)?.abort()
      lookups.delete(effect.attempt)

      return
    }

    if (effect.type === "referenced.open") {
      tabs.selectSessionRoute(effect.server, effect.rootID, effect.session)

      return
    }

    if (effect.type === "toast.not-found") return showToast({ title: language.t("session.error.notFound") })

    showToast({ title: formatServerError(effect.cause, language.t, language.t("common.requestFailed")) })
  }

  createEffect(
    on(origin, (current) => dispatchNavigation({ type: "origin.changed", origin: current }), { defer: true }),
  )
  onCleanup(() => dispatchNavigation({ type: "disposed" }))

  const navigateToSession = (sessionID: string) => {
    const owner = untrack(origin)

    if (owner.route?.type === "session" && owns(owner))
      dispatchNavigation({ type: "child.requested", origin: owner, targetSessionID: sessionID })
  }

  const openReferencedSession = (sessionID: string) =>
    dispatchNavigation({ type: "referenced.requested", origin: untrack(origin), targetSessionID: sessionID })

  let referenceLookup = createSessionReferenceLookupState()
  const referenceLookups = new Map<number, AbortController>()

  const dispatchReferenceLookup = (event: SessionReferenceLookupEvent) => {
    const next = transitionSessionReferenceLookup(referenceLookup, event)

    referenceLookup = next.state
    next.effects.forEach((effect) =>
      Promise.try(() => runReferenceLookup(effect)).catch((cause: unknown) =>
        console.error("[session.reference]", cause),
      ),
    )
  }

  function runReferenceLookup(effect: SessionReferenceLookupEffect) {
    if (effect.type === "abort-all") {
      referenceLookups.forEach((controller) => controller.abort())
      referenceLookups.clear()

      return
    }

    if (effect.type === "remember") return data.session.remember(effect.session)
    const controller = new AbortController()
    referenceLookups.set(effect.attempt, controller)
    void Promise.try(() => serverSDK.api.session.get({ sessionID: effect.sessionID }, { signal: controller.signal }))
      .finally(() => referenceLookups.delete(effect.attempt))
      .then(
        (session) =>
          dispatchReferenceLookup({ type: "resolved", sessionID: effect.sessionID, attempt: effect.attempt, session }),
        () => dispatchReferenceLookup({ type: "unavailable", sessionID: effect.sessionID, attempt: effect.attempt }),
      )
  }

  createEffect(
    on(
      () => props.server,
      () => dispatchReferenceLookup({ type: "server.changed" }),
      { defer: true },
    ),
  )
  onCleanup(() => dispatchReferenceLookup({ type: "disposed" }))

  const sessionTitle = (id: string) => {
    if (id === params.id) return
    const session = data.session.get(id)

    // Markdown calls this inside its render effect.
    if (!session) untrack(() => dispatchReferenceLookup({ type: "requested", sessionID: id }))

    return session && !session.time.archived ? session.title || language.t("command.session.new") : undefined
  }

  const [referenceMenu, setReferenceMenu] = createSignal<SessionReferenceMenuTarget>()

  const providers = useProviders(directory)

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
      state: cache.state,
      load: (input: TurnDiffInput) => cache.load(input, (signal) => serverSDK.api.session.diff(input, { signal })),
    }
  })

  // The web app's CSP reaches the srcdoc frame a view loads in and blocks its inline scripts, so views show on desktop only.
  const mcpApp = (): McpAppSource | undefined =>
    platform.platform === "desktop"
      ? {
          read: (input, signal) =>
            serverSDK.api.experimental.mcp.app
              .resource({ ...input, location: { directory: directory() } }, { signal })
              .then((result) => result.data),
          call: (input) =>
            serverSDK.api.experimental.mcp.app
              .call({ ...input, location: { directory: directory() } })
              .then((result) => result.data),
          openLink: (url) => platform.openExternal(url),
          version: platform.version ?? "unknown",
        }
      : undefined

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

  const SecretFormMeta = Schema.Struct({
    kind: Schema.Literal("env-secret"),
    name: Schema.String,
    reason: Schema.optionalKey(Schema.String),
    projectID: Schema.optionalKey(Schema.String),
    defaultScope: Schema.optionalKey(Schema.Literals(["global", "project"])),
    tool: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
  })

  const decodeSecretMeta = Schema.decodeUnknownOption(SecretFormMeta)

  const secretRequest: SecretRequestHost = {
    pending: (query) => {
      const sid = params.id

      if (!sid) return undefined
      const forms = data.session.form.list(sid) ?? []

      const match =
        (query.callID
          ? forms.find((form) => Option.getOrUndefined(decodeSecretMeta(form.metadata))?.tool?.id === query.callID)
          : undefined) ??
        (query.name
          ? forms.find((form) => Option.getOrUndefined(decodeSecretMeta(form.metadata))?.name === query.name)
          : undefined)

      if (!match) return undefined
      const meta = Option.getOrUndefined(decodeSecretMeta(match.metadata))

      if (!meta) return undefined
      const sessionLocation = data.session.get(sid)?.location

      const pending: SecretRequestPending = {
        formID: match.id,
        sessionID: match.sessionID,
        name: meta.name,
        reason: meta.reason,
        defaultScope: meta.defaultScope ?? (meta.projectID ? "project" : "global"),
        projectID: meta.projectID,
        location: sessionLocation,
      }

      return pending
    },
    save: async (input) => {
      const payload: ExperimentalSecretSetInput =
        input.scope === "project" && input.projectID
          ? { name: input.name, value: input.value, scope: input.scope, projectID: input.projectID }
          : { name: input.name, value: input.value, scope: "global" }

      await serverSDK.api.experimental.secret.set(payload)
      await data.session.form.reply(
        {
          sessionID: input.sessionID,
          formID: input.formID,
          answer: { status: "saved", scope: input.scope },
        },
        input.location,
      )
      showToast({
        variant: "success",
        title: language.t("settings.secrets.toast.saved", { name: input.name }),
      })
    },
    dismiss: async (input) => {
      await data.session.form.cancel(
        {
          sessionID: input.sessionID,
          formID: input.formID,
        },
        input.location,
      )
    },
  }

  return (
    <LocalProvider>
      <DataProvider
        data={sessionUIData()}
        directory={directory()}
        sessionID={params.id}
        agents={settings.visibility.customAgents()}
        flags={data.location.flags.list({ directory: directory() })}
        shellRunning={(id) => !!data.shell.get(id)}
        shellOutput={(input, options) => serverSDK.api.shell.output(input, options)}
        readMedia={(uri, mime, signal) => serverSDK.media.load(uri, mime, signal)}
        peekMedia={(uri, mime) => serverSDK.media.peek(uri, mime)}
        toolFile={toolFile}
        mcpApp={mcpApp()}
        turnDiff={turnDiff()}
        secretRequest={secretRequest}
        onNavigateToSession={navigateToSession}
        onSessionHref={href}
      >
        <MarkdownProvider
          readImage={readImage()}
          openSession={openReferencedSession}
          sessionTitle={sessionTitle}
          sessionMenu={(target) => setReferenceMenu({ ...target })}
          codeWrap={settings.general.wrapCodeBlocks()}
        >
          <SessionExportProvider>{props.children}</SessionExportProvider>
          <SessionReferenceMenu
            target={referenceMenu()}
            currentSessionID={params.id}
            onOpenSession={openReferencedSession}
            onClose={() => setReferenceMenu(undefined)}
          />
        </MarkdownProvider>
      </DataProvider>
    </LocalProvider>
  )
}
