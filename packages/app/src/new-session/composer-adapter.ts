import { Predicate } from "effect"
import { base64Encode } from "@opencode/util/encode"
import { Session } from "@opencode/schema/session"
import type { LocationGetOutput } from "@opencode/client/promise"
import type { Data } from "@opencode/client/solid"
import { createEffect, createMemo, createSignal, onCleanup, startTransition, untrack } from "solid-js"
import type { ComposerSession, NewSessionComposerAdapter } from "@/composer/adapter"
import { createTabComposerState, useComposerState } from "@/composer/persistence"
import { createComposerControls, createComposerModelSelection } from "@/composer/selection"
import { createComposerProjectControls } from "./project/controller"
import { useLanguage } from "@/runtime/i18n/language"
import { useLocal } from "@/providers/models/selection"
import { useData, useServer } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { useTabs } from "@/shell/tabs/tabs"
import { createWorktree, PlacementError, verifyPlacement, WorktreeCleanupError } from "@/workspaces/create"
import { useWorkspaceLocation } from "@/workspaces/location"
import { showToast } from "@/shell/notifications/toast"
import type { DraftMcpControls } from "./mcp"
import {
  createNewSessionStartState,
  isNewSessionStartActive,
  transitionNewSessionStart,
  viewNewSessionStart,
  type NewSessionStartEffect,
  type NewSessionStartEvent,
  type NewSessionStartTransition,
} from "./machine"

// The phase each request runs in, which its timer ends.
const PHASES = { "worktree.create": "worktree", "mcp.prepare": "mcp", "session.create": "session" } as const

type PreparedSession = {
  destination: string
  api: ReturnType<typeof useServerSDK>["api"]
  id: Session.ID
  project?: LocationGetOutput["project"]
  status: "reserved" | "dispatched" | "ambiguous" | "acknowledged"
  directory?: string
}

// Lives in the draft's tab memory, so an attempt outlives the draft screen that the pending tab replaces.
export function createNewSessionStartStore() {
  const [state, setState] = createSignal(createNewSessionStartState())
  // Only one attempt is active at a time, and one that has settled runs no further effects.
  let runner: { attempt: number; run: (effect: NewSessionStartEffect) => Promise<void> } | undefined
  let prepared: PreparedSession | undefined

  const commit = (result: NewSessionStartTransition) => {
    setState(result.state)
    const current = runner

    if (!isNewSessionStartActive(result.state)) runner = undefined
    result.effects.forEach((effect) => {
      if (current?.attempt !== effect.attempt) return
      void Promise.try(() => current.run(effect)).catch((cause: unknown) => console.error("[new-session]", cause))
    })
  }

  const dispatch = (event: NewSessionStartEvent) => {
    const current = untrack(state)
    const result = transitionNewSessionStart(current, event)

    if (result.state === current) return

    if (
      (event.type === "cancel" || event.type === "timed-out") &&
      isNewSessionStartActive(current) &&
      prepared?.id === current.sessionID &&
      (prepared.status === "reserved" || (event.type === "cancel" && prepared.status === "dispatched"))
    )
      prepared = { ...prepared, id: Session.ID.create(), status: "reserved" }

    commit(result)
  }

  onCleanup(() => dispatch({ type: "dispose" }))

  return {
    view: createMemo(() => viewNewSessionStart(state())),
    dispatch,
    preparation: {
      async create(
        record: PreparedSession,
        session: ReturnType<typeof useData>["session"],
        input: Parameters<Data["session"]["create"]>[0] & { id: Session.ID; location: { directory: string } },
        projectID: string,
        signal: AbortSignal,
        api: () => PreparedSession["api"],
      ) {
        const fresh = record.status === "reserved" && !session.get(input.id)
        record.directory = input.location.directory
        record.status = fresh ? "dispatched" : "ambiguous"

        const created = await session.create(input).request

        if (
          created.id !== input.id ||
          created.location.directory !== input.location.directory ||
          created.projectID !== projectID
        )
          throw new PlacementError(input.location.directory)

        if (signal.aborted) {
          if (record.status !== "dispatched" || api() !== record.api) return

          // Retire the ID before DELETE can race a retry. Explicit Stop already replaced it.
          if (prepared === record) prepared = { ...record, id: Session.ID.create(), status: "reserved" }

          await session.remove(input.id)

          return
        }

        record.status = "acknowledged"
      },
      forDestination(destination: string, api: PreparedSession["api"], owned: boolean): PreparedSession {
        if (owned && prepared?.destination === destination && prepared.api === api) {
          // Claim the timed-out request before any retry lookup yields to its late response.
          if (prepared.status === "dispatched") prepared.status = "ambiguous"

          return prepared
        }

        const record: PreparedSession = { destination, api, id: Session.ID.create(), status: "reserved" }

        if (owned) prepared = record

        return record
      },
      invalidate(destination: string, api: PreparedSession["api"]) {
        if (prepared && (prepared.destination !== destination || prepared.api !== api)) prepared = undefined
      },
      forget(record: PreparedSession) {
        if (prepared === record) prepared = undefined
      },
    },
    // Opens the attempt's runner, which shows the pending tab, only when the machine accepts the start.
    start(
      event: Extract<NewSessionStartEvent, { type: "start" }>,
      open: (attempt: number) => (effect: NewSessionStartEffect) => Promise<void>,
    ) {
      const current = untrack(state)
      const result = transitionNewSessionStart(current, event)

      if (result.state === current || !isNewSessionStartActive(result.state)) return false
      runner = { attempt: result.state.attempt, run: open(result.state.attempt) }
      commit(result)

      return true
    },
  }
}

export type NewSessionStartStore = ReturnType<typeof createNewSessionStartStore>

type Started = Awaited<ReturnType<NewSessionComposerAdapter["start"]>>

export function createNewSessionComposerAdapter(props: {
  draftID: string
  worktree: () => string
  root: () => string
  branch: () => string | undefined
  workspaceName?: () => { name: string; revision: string } | undefined
  submitted: () => void
  mcp: DraftMcpControls
  start: NewSessionStartStore
}) {
  const prompt = useComposerState()
  const state = prompt.capture()
  const local = useLocal()
  const data = useData()
  const server = useServer()
  const serverSDK = useServerSDK()
  const tabs = useTabs()
  const location = useWorkspaceLocation()
  const language = useLanguage()
  const model = createComposerModelSelection({ agent: () => local.agent.current() })
  const controls = createComposerControls({ model })
  const liveDraft = () => tabs.store.find((tab) => tab.type === "draft" && tab.draftID === props.draftID)

  const ownsPlacement = () => {
    const draft = liveDraft()

    return draft?.type === "draft" && draft.server === server.key && draft.directory === location().ref.directory
  }

  const destination = (worktree = props.worktree(), branch = props.branch()) => {
    const name = worktree === "create" ? props.workspaceName?.() : undefined

    return JSON.stringify([serverSDK.scope, location().ref.directory, worktree, branch, name?.revision])
  }

  createEffect(() => {
    if (ownsPlacement()) props.start.preparation.invalidate(destination(), serverSDK.api)
  })

  const capture = (): NewSessionComposerAdapter["start"] => {
    const api = serverSDK.api
    const scope = serverSDK.scope
    const currentLocation = { ...location().ref }
    const projectDirectory = props.root()
    const source = location().current?.project ?? data.location.info(currentLocation)?.project
    const project = source && { ...source }
    const worktree = props.worktree()
    const name = props.workspaceName?.()?.name
    const branch = props.branch()
    const mcp = props.mcp.capture()

    const draftSelection = () => JSON.stringify([local.agent.selected(), state.model.current()])
    const selected = draftSelection()
    const requested = destination(worktree, branch)

    // Disposed route accessors retain their old values. The live tab must still name this placement.
    const stillCurrent = () =>
      ownsPlacement() && serverSDK.api === api && destination() === requested && props.root() === projectDirectory

    const stale = () => serverSDK.api !== api || (ownsPlacement() && destination() !== requested)

    const createdSession = (id: Session.ID, directory: string): ComposerSession => ({
      id,
      directory,
      handoff: server.ctx.handoff.forSession(id),
      api: api.session,
      file: api.file,
      data,
      current: () => data.session.get(id),
      admitted: (messageID) => data.session.input.has(id, messageID) || !!data.session.message.get(id, messageID),
    })

    return async (selection, _submission, message, options) => {
      const signal = options?.signal

      if (signal?.aborted || stale() || !worktree) return
      // Bind retries to the original owner, not to mutable resolution metadata.
      const owned = stillCurrent()
      const existing = props.start.preparation.forDestination(requested, api, owned)

      const sourceProject =
        existing.project ?? project ?? (await api.location.get({ location: currentLocation }, { signal })).project

      if (signal?.aborted || stale()) return

      existing.project = sourceProject

      const defer = options?.deferPromotion || !owned || !stillCurrent()

      const directory = existing.directory ?? (worktree === "main" ? sourceProject.canonical : worktree)

      const sessionID = existing.id
      const settled = Promise.withResolvers<Started>()

      const promote = (id: Session.ID, directory: string) =>
        startTransition(() => {
          const edited = draftSelection() !== selected
          local.session.promote(directory, id, {
            agent: edited ? (local.agent.current()?.name ?? selection.agent) : selection.agent,
            model: edited ? (model.key() ?? selection.model) : selection.model,
            variant: edited ? model.variant.current() : selection.variant,
            choices: model.remembered(),
          })
        })

      const accepted = props.start.start(
        {
          type: "start",
          sessionID,
          workspace:
            directory === "create"
              ? { type: "new", projectDirectory: currentLocation.directory, branch }
              : { type: "existing", directory },
          mcp,
          toggling: directory !== "create" && props.mcp.toggling(directory),
        },
        (attempt) => {
          const cancel = () => props.start.dispatch({ type: "cancel", attempt })
          signal?.addEventListener("abort", cancel, { once: true })

          const pending = defer
            ? undefined
            : tabs.prepareSession(
                props.draftID,
                { server: server.key, sessionId: sessionID },
                {
                  message,
                  selection,
                  view: () => {
                    const view = props.start.view()

                    return view.directory ? view : { ...view, directory: existing.directory, cancellable: true }
                  },
                  cancel: options?.stop ?? cancel,
                },
              )

          // A checkout already acknowledged and bootstrapped can be retried; an in-flight one cleans up on Stop.
          const ended = new AbortController()
          let timer: ReturnType<typeof setTimeout> | undefined

          const end = () => {
            clearTimeout(timer)
            ended.abort()
            signal?.removeEventListener("abort", cancel)
          }

          return async (effect) => {
            // Settles before awaiting the tab, so a disposed attempt starts no request.
            if (effect.type === "attempt.abort") {
              end()
              settled.resolve(undefined)

              return
            }

            if (effect.type === "tab.rollback" || effect.type === "session.promote") end()

            if (
              effect.type === "worktree.create" ||
              effect.type === "mcp.prepare" ||
              effect.type === "session.create"
            ) {
              const phase = PHASES[effect.type]

              clearTimeout(timer)
              timer = setTimeout(() => props.start.dispatch({ type: "timed-out", attempt, phase }), effect.timeoutMs)
            }

            await pending?.ready

            if (
              effect.type === "mcp.prepare" ||
              effect.type === "session.create" ||
              effect.type === "worktree.create"
            ) {
              if (ended.signal.aborted) return

              if (stale()) return cancel()

              const target = effect.type === "worktree.create" ? currentLocation.directory : effect.directory
              const root = target === currentLocation.directory ? sourceProject.directory : target

              try {
                const fresh = await api.location.get({ location: { directory: target } }, { signal: ended.signal })
                verifyPlacement(fresh, target, sourceProject, root)
              } catch (error) {
                const type = `${PHASES[effect.type]}.failed` as const

                return props.start.dispatch({ type, attempt, message: errorMessage(language, error) })
              }

              if (stale()) return cancel()
            }

            if (effect.type === "worktree.create") {
              if (ended.signal.aborted) return
              props.start.dispatch(
                await createWorktree({
                  api,
                  data,
                  directory: effect.projectDirectory,
                  project: sourceProject,
                  branch: effect.branch,
                  name,
                  signal: ended.signal,
                }).then(
                  (directory) => {
                    if (!directory) return { type: "cancel", attempt } as const
                    existing.directory = directory

                    return { type: "worktree.created", attempt, directory } as const
                  },
                  (error) => {
                    const message = errorMessage(language, error)
                    // This is the one late error the user must see: an owned checkout remains on disk.

                    if (ended.signal.aborted && error instanceof WorktreeCleanupError)
                      showToast({ title: language.t("prompt.toast.worktreeCreateFailed.title"), description: message })

                    return { type: "worktree.failed", attempt, message } as const
                  },
                ),
              )

              return
            }

            if (effect.type === "mcp.prepare") {
              if (ended.signal.aborted) return
              props.start.dispatch(
                await props.mcp.prepare(effect.directory, effect.mcp, ended.signal).then(
                  (prepared) => ({ type: prepared ? "mcp.prepared" : "mcp.failed", attempt }) as const,
                  (error) => ({ type: "mcp.failed", attempt, message: errorMessage(language, error) }) as const,
                ),
              )

              return
            }

            if (effect.type === "session.create") {
              if (ended.signal.aborted) return

              try {
                // A selected checkout can disappear after discovery. Never let a failed check fall back to Main.
                await api.file.list({ location: { directory: effect.directory }, path: "." })

                if (ended.signal.aborted) return

                if (stale()) return cancel()

                if (existing.status !== "acknowledged") {
                  await props.start.preparation.create(
                    existing,
                    data.session,
                    {
                      id: effect.sessionID,
                      agent: selection.agent,
                      model: {
                        id: selection.model.modelID,
                        providerID: selection.model.providerID,
                        variant: selection.variant,
                      },
                      location: { directory: effect.directory },
                    },
                    sourceProject.id,
                    ended.signal,
                    () => serverSDK.api,
                  )

                  if (ended.signal.aborted) return
                }

                if (stale()) return cancel()

                props.start.dispatch({ type: "session.created", attempt, deferPromotion: true })
              } catch (error) {
                props.start.dispatch({ type: "session.failed", attempt, message: errorMessage(language, error) })
              }

              return
            }

            if (effect.type === "session.promote") {
              const id = effect.sessionID
              const directory = effect.directory
              const tab = { type: "session", server: server.key, sessionId: id } as const
              const release = tabs.hold(tab)
              const target = createTabComposerState(tabs, tab, scope, { dir: base64Encode(directory), id })

              settled.resolve({
                session: createdSession(id, directory),
                cleanupReady: Promise.resolve(target.ready.promise).then(() => target.flush()),
                release,
                interrupt: async () => {
                  await api.session.interrupt({ sessionID: id, resume: true })
                },
                rollback: pending ? () => pending.rollback() : undefined,
                async complete(transfer) {
                  if (serverSDK.api !== api || (!pending && !stillCurrent())) return false

                  const replacement =
                    pending ??
                    tabs.prepareSession(
                      props.draftID,
                      { server: server.key, sessionId: id },
                      {
                        message,
                        selection,
                        view: () => ({
                          status: "session.new.starting",
                          directory,
                          preparingMcp: false,
                          cancellable: false,
                        }),
                      },
                    )

                  await replacement.ready
                  transfer?.(target.capture())
                  await promote(id, directory)
                  await replacement.complete(target.capture())
                  props.start.preparation.forget(existing)

                  return true
                },
              })

              return
            }

            if (effect.type === "toast" || effect.type === "toast.timed-out") {
              showToast({
                variant: effect.title === "session.summary.mcp.prepareFailed" ? "error" : undefined,
                title: language.t(effect.title),
                description: effect.type === "toast" ? effect.message : language.t("session.new.timedOut"),
              })

              return
            }

            if (effect.worktree) {
              data.project.invalidate()
              await data.project.sync().catch(() => undefined)
            }

            if (effect.worktree && (pending || stillCurrent())) {
              existing.destination = JSON.stringify([
                scope,
                currentLocation.directory,
                effect.worktree.directory,
                undefined,
                undefined,
              ])

              if (!pending) tabs.updateDraft(props.draftID, { worktree: effect.worktree.directory, branch: undefined })
            }

            if (pending) await pending.rollback(effect.worktree?.directory)

            if (effect.worktree) props.mcp.remember(effect.worktree.directory, effect.worktree.mcp)
            settled.resolve(undefined)
          }
        },
      )

      if (!accepted) return

      return settled.promise
    }
  }

  const adapter: NewSessionComposerAdapter = {
    kind: "new-session",
    origin: JSON.stringify([props.draftID, server.key, location().ref.directory]),
    state,
    ready: prompt.ready,
    controls,
    working: () => false,
    submitted: props.submitted,
    capture,
    start: (...args) => capture()(...args),
  }

  return {
    adapter,
    project: createComposerProjectControls({ draftId: props.draftID, worktree: props.worktree }),
    model,
    ready: prompt.ready,
  }
}

function errorMessage(language: ReturnType<typeof useLanguage>, cause: unknown) {
  if (cause instanceof PlacementError) return language.t("common.requestFailed")

  if (cause instanceof WorktreeCleanupError)
    return language.t("prompt.toast.worktreeCleanupFailed.description", { directory: cause.directory })

  if (Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)) return cause.message

  if (
    Predicate.hasProperty(cause, "data") &&
    Predicate.hasProperty(cause.data, "message") &&
    Predicate.isString(cause.data.message) &&
    cause.data.message
  )
    return cause.data.message

  return language.t("common.requestFailed")
}
