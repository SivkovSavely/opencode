import { Predicate } from "effect"
import { base64Encode } from "@opencode/util/encode"
import { Session } from "@opencode/schema/session"
import { createSignal, startTransition } from "solid-js"
import type { NewSessionComposerAdapter } from "@/composer/adapter"
import { useComposerState } from "@/composer/persistence"
import { createComposerControls, createComposerModelSelection } from "@/composer/selection"
import { createComposerProjectControls } from "./project/controller"
import { useLanguage } from "@/runtime/i18n/language"
import { useLocal } from "@/providers/models/selection"
import { useData, useServer } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { useTabs } from "@/shell/tabs/tabs"
import { useWorkspaceLocation } from "@/workspaces/location"
import { createWorktree, WorktreeCleanupError } from "@/workspaces/create"
import { showToast } from "@/shell/notifications/toast"
import { SessionRouteKey, SessionStateKey } from "@/runtime/server/scope"
import { createSessionMessageHandoff } from "@/session/handoff"
import type { DraftMcpControls } from "./mcp"

export function createNewSessionComposerAdapter(props: {
  draftID: string
  worktree: () => string
  branch: () => string | undefined
  submitted: () => void
  mcp: DraftMcpControls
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
  let prepared: { key: string; id?: string; directory?: string } | undefined
  const [working, setWorking] = createSignal(false)
  let interrupt = () => Promise.resolve()

  const capture = (): NewSessionComposerAdapter["start"] => {
    const draftID = props.draftID
    const currentDirectory = location().directory
    const api = serverSDK.api
    const scope = serverSDK.scope
    const serverKey = server.key
    let admitted: string | undefined
    interrupt = async () => {
      if (admitted) await api.session.interrupt({ sessionID: admitted })
    }

    const projectDirectory = data.location.info({ directory: currentDirectory })?.project.canonical ?? currentDirectory

    const worktree = props.worktree()
    const branch = props.branch()
    const destination = JSON.stringify([scope, currentDirectory, projectDirectory, worktree, branch])
    const draftSelection = JSON.stringify([local.agent.selected(), prompt.model.current()])
    const stillCurrent = () => {
      const draft = tabs.store.find((tab) => tab.type === "draft" && tab.draftID === draftID)

      // Disposed route memos retain their old values after a server/directory remount.
      if (draft?.type !== "draft" || draft.server !== serverKey || draft.directory !== currentDirectory) return false
      return (
        JSON.stringify([
          serverSDK.scope,
          location().directory,
          data.location.info({ directory: location().directory })?.project.canonical ?? location().directory,
          props.worktree(),
          props.branch(),
        ]) === destination
      )
    }
    const mcp = props.mcp.capture()
    return async (selection, submission, message, options) => {
      // Late acknowledgements mutate only this destination's preparation, never a newer operation's cache.
      const preparation: NonNullable<typeof prepared> = prepared?.key === destination ? prepared : { key: destination }
      prepared = preparation
      const id = preparation.id ?? Session.ID.create()
      if (options?.signal?.aborted) return
      const cancellation = new AbortController()
      const signal = options?.signal ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation.signal
      setWorking(true)
      try {
        const pending =
          worktree === "create" && !options?.deferPromotion
            ? tabs.prepareSession(
                draftID,
                { server: serverKey, sessionId: id },
                { message, selection, cancel: () => cancellation.abort() },
              )
            : undefined

        await pending?.ready

        const sessionDirectory =
          preparation.directory ??
          (await resolveSessionDirectory({
            projectDirectory,
            worktree,
            branch,
            data,
            api,
            language,
            signal,
          }))

        if (!sessionDirectory) {
          await pending?.rollback()

          return
        }
        preparation.directory = sessionDirectory

        const rollback = async () => {
          if (!pending) return
          data.project.invalidate()
          await data.project.sync().catch(() => undefined)
          await pending.rollback(sessionDirectory)
        }

        // Creation cannot be cancelled atomically on the server. Retain acknowledged resources for
        // retry rather than deleting a checkout that may already have been used by another client.
        if (signal.aborted) {
          await rollback()
          return
        }

        if (!(await props.mcp.prepare(sessionDirectory, mcp))) {
          await rollback()

          if (pending) props.mcp.remember(sessionDirectory, mcp)

          return
        }

        if (signal.aborted) {
          await rollback()
          return
        }
        const available = await api.file.list({ location: { directory: sessionDirectory }, path: "." }).then(
          () => true,
          (error) => {
            showToast({
              title: language.t("prompt.toast.sessionCreateFailed.title"),
              description: errorMessage(language, error),
            })
            return false
          },
        )
        if (!available || signal.aborted) {
          await rollback()
          return
        }

        const created = preparation.id
          ? { id: preparation.id, request: Promise.resolve() }
          : data.session.create({
              id,
              agent: selection.agent,
              model: {
                id: selection.model.modelID,
                providerID: selection.model.providerID,
                variant: selection.variant,
              },
              location: { directory: sessionDirectory },
            })

        const creation = created.request.then(
          () => {
            preparation.id = created.id
            return { ok: true as const }
          },
          (error) => {
            showToast({
              title: language.t("prompt.toast.sessionCreateFailed.title"),
              description: errorMessage(language, error),
            })

            return { ok: false as const, error }
          },
        )

        if (pending && !(await creation).ok) {
          await rollback()

          return
        }
        if (signal.aborted) {
          await rollback()
          return
        }

        const afterCreation = async <T>(run: () => Promise<T>) => {
          const result = await creation

          if (!result.ok) throw result.error
          if (signal.aborted) throw new Error(language.t("prompt.toast.preparationCancelled.description"))
          return run()
        }

        const afterExecution = <T>(run: () => Promise<T>) =>
          afterCreation(async () => {
            const result = await run()
            admitted = created.id
            if (signal.aborted) await api.session.interrupt({ sessionID: created.id })
            return result
          })

        const sessionKey = SessionStateKey.from(
          scope,
          SessionRouteKey.fromRoute(base64Encode(sessionDirectory), created.id),
        )

        const promote = () => {
          let promoted = false
          return startTransition(() => {
            if (!pending && !stillCurrent()) return
            promoted = true
            if (!pending) tabs.updateDraft(draftID, { worktree: undefined, branch: undefined })
            // Preserve explicit edits, not incidental changes in catalog/configured fallbacks.
            const edited = JSON.stringify([local.agent.selected(), prompt.model.current()]) !== draftSelection
            local.session.promote(sessionDirectory, created.id, {
              agent: edited ? local.agent.current()?.name : selection.agent,
              model: edited ? model.key() : selection.model,
              variant: edited ? model.variant.selected() : (selection.variant ?? null),
              choices: model.remembered(),
            })

            if (!pending) tabs.promoteDraft(draftID, { server: serverKey, sessionId: created.id })
            const target = prompt.capture(
              { dir: base64Encode(sessionDirectory), id: created.id },
              { server: serverKey, scope },
            )
            const following = !pending && JSON.stringify(state.current()) !== JSON.stringify(submission.prompt)
            if (options?.deferPromotion || following) {
              target.set(state.current(), state.cursor())
              state.context.items().forEach((item) => target.context.add(item))
            }
            submission.retarget(target, {
              preserveDraft: !!pending || following,
              preserveContext: options?.deferPromotion,
            })
          }).then(() => promoted)
        }

        return {
          cleanupReady: options?.deferPromotion ? afterCreation(async () => undefined) : promote(),
          complete: options?.deferPromotion
            ? async () => {
                if (!stillCurrent()) return false
                return promote()
              }
            : pending
              ? () => pending.complete(submission.target())
              : undefined,
          session: {
            id: created.id,
            directory: sessionDirectory,
            handoff: createSessionMessageHandoff(sessionKey, created.id, serverSDK.event),
            api: {
              command: (input) => afterExecution(() => api.session.command(input)),
              shell: (input) => afterExecution(() => api.session.shell(input)),
              switchAgent: (input) => afterCreation(() => api.session.switchAgent(input)),
              switchModel: (input) => afterCreation(() => api.session.switchModel(input)),
              revert: { commit: (input) => afterCreation(() => api.session.revert.commit(input)) },
            },
            data: {
              location: data.location,
              session: {
                setStatus: data.session.setStatus,
                prompt: async (input) => {
                  const result = await data.session.prompt({
                    ...input,
                    gate: Promise.all([input.gate, afterCreation(async () => undefined)]),
                  })
                  admitted = created.id
                  if (signal.aborted) await api.session.interrupt({ sessionID: created.id })
                  return result
                },
              },
            },
            current: () => data.session.get(created.id),
            admitted: (messageID) =>
              data.session.input.has(created.id, messageID) || !!data.session.message.get(created.id, messageID),
          },
        }
      } finally {
        setWorking(false)
      }
    }
  }

  const adapter: NewSessionComposerAdapter = {
    kind: "new-session",
    state,
    ready: prompt.ready,
    controls,
    working,
    submitted: props.submitted,
    capture,
    start: (...args) => capture()(...args),
    interrupt: () => interrupt(),
  }

  return {
    adapter,
    project: createComposerProjectControls({ draftId: props.draftID, worktree: props.worktree }),
    model,
    ready: prompt.ready,
  }
}

async function resolveSessionDirectory(input: {
  projectDirectory: string
  worktree: string
  branch?: string
  data: ReturnType<typeof useData>
  api: ReturnType<typeof useServerSDK>["api"]
  language: ReturnType<typeof useLanguage>
  signal?: AbortSignal
}) {
  if (input.worktree === "main") return input.projectDirectory

  if (input.worktree !== "create") return input.worktree

  return createWorktree({
    api: input.api,
    data: input.data,
    directory: input.projectDirectory,
    project: input.data.location.info({ directory: input.projectDirectory })?.project,
    branch: input.branch,
    signal: input.signal,
  }).catch((error) => {
    showToast({
      title: input.language.t("prompt.toast.worktreeCreateFailed.title"),
      description: errorMessage(input.language, error),
    })
  })
}

function errorMessage(language: ReturnType<typeof useLanguage>, cause: unknown) {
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
