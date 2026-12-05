import { createSimpleContext } from "@opencode-ai/ui/context"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { useParams } from "@solidjs/router"
import { batch, createEffect, createMemo, on, onCleanup, startTransition } from "solid-js"
import { createStore } from "solid-js/store"
import { useModels } from "@/context/models"
import { useSettings } from "@/context/settings"
import { useProviders } from "@/hooks/use-providers"
import { resolveDefaultModel } from "@/hooks/provider-catalog"
import { Persist, persisted } from "@/utils/persist"
import { hasCustomAgent, resolveAgent, resolveChildAgent, resolveChildModel } from "./local-agent"
import { cycleModelVariant, getConfiguredAgentVariant, resolveModelVariant } from "./model-variant"
import { markModelSelectionEdit, pendingModelSelectionEdit } from "./model-selection-edit"
import { useSDK } from "./sdk"
import { useSync } from "./sync"
import { useServerSDK } from "./server-sdk"
import { ScopedKey, type ServerScope } from "@/utils/server-scope"

export type ModelKey = { providerID: string; modelID: string; variant?: string }

type State = {
  agent?: string
  model?: ModelKey
  variant?: string | null
  pendingEdit?: string | { revision: string; messageIDs: string[] }
}

type Saved = {
  session: Record<string, State | undefined>
}

const WORKSPACE_KEY = "__workspace__"
const handoff = new Map<string, State>()

const handoffKey = (scope: ServerScope, dir: string, id: string) => ScopedKey.from(scope, dir, id)

const migrate = (value: unknown) => {
  if (!value || typeof value !== "object") return { session: {} }

  const item = value as {
    session?: Record<string, State | undefined>
    pick?: Record<string, State | undefined>
  }

  if (item.session && typeof item.session === "object") return { session: item.session }
  if (!item.pick || typeof item.pick !== "object") return { session: {} }

  return {
    session: Object.fromEntries(Object.entries(item.pick).filter(([key]) => key !== WORKSPACE_KEY)),
  }
}

const clone = (value: State | undefined) => {
  if (!value) return
  return {
    ...value,
    model: value.model ? { ...value.model } : undefined,
  } satisfies State
}

export const { use: useLocal, provider: LocalProvider } = createSimpleContext({
  name: "Local",
  init: () => {
    const params = useParams()
    const sdk = useSDK()
    const sync = useSync()
    const serverSDK = useServerSDK()
    const providers = useProviders(() => sdk().directory)
    const models = useModels()
    const settings = useSettings()

    const id = createMemo(() => params.id || undefined)
    const list = createMemo(() => sync().data.agent.filter((item) => item.mode !== "subagent" && !item.hidden))
    const agentsVisible = createMemo(() => settings.visibility.customAgents() || hasCustomAgent(list()))
    const connected = createMemo(() => new Set(providers.connected().map((item) => item.id)))
    const childSession = createMemo(() => {
      const session = id()
      if (!session) return
      const info = sync().session.get(session)
      if (info?.parentID) return info
    })

    const workspace = sdk()
    const [saved, setSaved, , savedReady] = persisted(
      {
        ...Persist.serverWorkspace(workspace.scope, workspace.directory, "model-selection", ["model-selection.v1"]),
        migrate,
      },
      createStore<Saved>({
        session: {},
      }),
    )

    const markEdit = (session: string, revision?: string) =>
      markModelSelectionEdit(
        workspace,
        session,
        () => setSaved("session", session, "pendingEdit", undefined),
        revision,
        (messageID, submitted) => {
          const edit = saved.session[session]?.pendingEdit
          if (!edit) return
          const messageIDs = typeof edit === "string" ? [] : edit.messageIDs
          if (messageIDs.includes(messageID) === submitted) return
          setSaved("session", session, "pendingEdit", {
            revision: typeof edit === "string" ? edit : edit.revision,
            messageIDs: submitted ? [...messageIDs, messageID] : messageIDs.filter((id) => id !== messageID),
          })
        },
      )

    createEffect(
      on(savedReady, (ready) => {
        if (!ready) return
        for (const [session, state] of Object.entries(saved.session)) {
          const edit = state?.pendingEdit
          if (edit) markEdit(session, typeof edit === "string" ? edit : edit.revision)
        }
      }),
    )

    let reconcilingEdit: Promise<void> | undefined
    createEffect(
      on([savedReady, id], ([ready, session]) => {
        if (!ready || !session) return
        const edit = saved.session[session]?.pendingEdit
        if (!edit || typeof edit === "string" || !edit.messageIDs.length) return
        const acknowledge = pendingModelSelectionEdit(workspace, session)
        const timeline = sync().session
        const controller = new AbortController()
        onCleanup(() => {
          controller.abort()
          reconcilingEdit = undefined
        })
        reconcilingEdit = Promise.allSettled(
          edit.messageIDs.map(async (messageID) => {
            const protocol = await workspace.protocol
            const input = { sessionID: session, messageID }
            const options = { signal: controller.signal }
            const legacy = protocol === "v1" ? (await workspace.client.session.message(input, options)).data : undefined
            const admitted =
              protocol === "v1"
                ? legacy?.info.role === "user" && legacy.info.id === messageID && legacy.info.sessionID === session
                : await workspace.api.session.message(input, options).then((message) => {
                    return message.type === "user" && message.id === messageID
                  })
            if (!admitted || controller.signal.aborted) return
            if (legacy) timeline.confirmLegacyUser(legacy)
            acknowledge?.()
          }),
        ).then(() => {
          if (!controller.signal.aborted) reconcilingEdit = undefined
        })
      }),
    )

    createEffect(() => {
      const session = id()
      if (!session) return
      const edit = saved.session[session]?.pendingEdit
      if (!edit || typeof edit === "string") return
      if (
        sync().data.session_message?.[session]?.some(
          (item) => item.type === "user" && edit.messageIDs.includes(item.id),
        )
      )
        pendingModelSelectionEdit(workspace, session)?.()
    })

    const [store, setStore] = createStore<{
      current?: string
      draft?: State
      promoting?: State
      last?: {
        type: "agent" | "model" | "variant"
        agent?: string
        model?: ModelKey | null
        variant?: string | null
      }
    }>({
      current: list()[0]?.name,
      draft: undefined,
      last: undefined,
    })

    const validModel = (model: ModelKey) => {
      const provider = providers.all().get(model.providerID)
      return !!provider?.models[model.modelID] && connected().has(model.providerID)
    }

    const firstModel = (...items: Array<() => ModelKey | undefined>) => {
      for (const item of items) {
        const model = item()
        if (!model) continue
        if (validModel(model)) return model
      }
    }

    const pickAgent = (name: string | undefined) => {
      return resolveAgent(list(), name)
    }

    createEffect(() => {
      const items = list()
      if (items.length === 0) {
        if (store.current !== undefined) setStore("current", undefined)
        return
      }
      if (items.some((item) => item.name === store.current)) return
      setStore("current", items[0]?.name)
    })

    const scope = createMemo<State | undefined>(() => {
      const session = id()
      if (!session) return store.draft ?? store.promoting
      return saved.session[session] ?? handoff.get(handoffKey(serverSDK().scope, sdk().directory, session))
    })

    createEffect(() => {
      const session = id()
      if (!session) return

      const key = handoffKey(serverSDK().scope, sdk().directory, session)
      const next = handoff.get(key)
      if (!next) return
      if (saved.session[session] !== undefined) {
        handoff.delete(key)
        setStore("promoting", undefined)
        return
      }

      setSaved("session", session, clone(next))
      handoff.delete(key)
      setStore("promoting", undefined)
    })

    const configuredModel = () => {
      const model = resolveDefaultModel(providers.defaultModel(), sync().data.config.model)
      if (!model) return
      if (validModel(model)) return model
    }

    const recentModel = () => {
      for (const item of models.recent.list()) {
        if (validModel(item)) return item
      }
    }

    const defaultModel = () => {
      const defaults = providers.default()
      for (const provider of providers.connected()) {
        const configured = defaults[provider.id]
        if (configured) {
          const model = { providerID: provider.id, modelID: configured }
          if (validModel(model)) return model
        }

        const first = Object.values(provider.models)[0]
        if (!first) continue
        const model = { providerID: provider.id, modelID: first.id }
        if (validModel(model)) return model
      }
    }

    const fallback = createMemo<ModelKey | undefined>(() => configuredModel() ?? recentModel() ?? defaultModel())

    const agent = {
      list,
      visible: agentsVisible,
      current() {
        const child = childSession()
        if (child) return resolveChildAgent(sync().data.agent, scope()?.agent ?? child.agent)
        return pickAgent(agentsVisible() ? (scope()?.agent ?? store.current) : "build")
      },
      set(name: string | undefined) {
        const item = pickAgent(name)
        if (!item) {
          setStore("current", undefined)
          return
        }

        batch(() => {
          setStore("current", item.name)
          setStore("last", {
            type: "agent",
            agent: item.name,
            model: item.model,
            variant: item.variant ?? null,
          })
          const prev = scope()
          const next = {
            agent: item.name,
            model: item.model ?? prev?.model,
            variant: item.variant ?? prev?.variant,
          } satisfies State
          const session = id()
          if (session) {
            setSaved("session", session, next)
            return
          }
          setStore("draft", next)
        })
      },
      move(direction: 1 | -1) {
        const items = list()
        if (items.length === 0) {
          setStore("current", undefined)
          return
        }

        let next = items.findIndex((item) => item.name === agent.current()?.name) + direction
        if (next < 0) next = items.length - 1
        if (next >= items.length) next = 0
        const item = items[next]
        if (!item) return
        agent.set(item.name)
      },
    }

    const current = () => {
      const child = childSession()
      const item = child
        ? firstModel(
            () => scope()?.model,
            () => resolveChildModel(child.model),
          )
        : firstModel(
            () => scope()?.model,
            () => agent.current()?.model,
            fallback,
          )
      if (!item) return
      return models.find(item)
    }

    const configured = () => {
      const item = agent.current()
      const model = current()
      if (!item || !model) return
      return getConfiguredAgentVariant({
        agent: { model: item.model, variant: item.variant },
        model: { providerID: model.provider.id, modelID: model.id, variants: model.variants },
      })
    }

    const selected = () => {
      const state = scope()
      if (state?.variant !== undefined) return state.variant
      const model = childSession()?.model
      if (!model) return
      if (!model.variant || model.variant === "default") return null
      return model.variant
    }

    const snapshot = () => {
      const model = current()
      return {
        agent: agent.current()?.name,
        model: model ? { providerID: model.provider.id, modelID: model.id } : undefined,
        variant: selected(),
      } satisfies State
    }

    const write = (next: Partial<State>, restore?: boolean) => {
      const state = {
        ...(scope() ?? { agent: agent.current()?.name }),
        ...next,
      } satisfies State

      const session = id()
      if (session) {
        if (!restore) state.pendingEdit = markEdit(session)
        setSaved("session", session, state)
        return
      }
      setStore("draft", state)
    }

    const recent = createMemo(() => models.recent.list().map(models.find).filter(Boolean))

    const model = {
      ready: models.ready,
      current,
      recent,
      list: models.list,
      cycle(direction: 1 | -1) {
        const items = recent()
        const item = current()
        if (!item) return

        const index = items.findIndex((entry) => entry?.provider.id === item.provider.id && entry?.id === item.id)
        if (index === -1) return

        let next = index + direction
        if (next < 0) next = items.length - 1
        if (next >= items.length) next = 0

        const entry = items[next]
        if (!entry) return
        model.set({ providerID: entry.provider.id, modelID: entry.id })
      },
      set(item: ModelKey | undefined, options?: { recent?: boolean; restore?: boolean }) {
        if (options?.restore && scope()?.pendingEdit) return
        startTransition(() =>
          batch(() => {
            setStore("last", {
              type: "model",
              agent: agent.current()?.name,
              model: item ?? null,
              variant: selected(),
            })
            write({ model: item }, options?.restore)
            if (!item) return
            models.setVisibility(item, true)
            if (!options?.recent) return
            models.recent.push(item)
          }),
        )
      },
      visible(item: ModelKey) {
        return models.visible(item)
      },
      setVisibility(item: ModelKey, visible: boolean) {
        models.setVisibility(item, visible)
      },
      variant: {
        configured,
        selected,
        current() {
          const selected = this.selected()
          if (selected === null) return
          const resolved = resolveModelVariant({
            variants: this.list(),
            selected,
            configured: this.configured(),
          })
          if (resolved) return resolved
          const model = current()
          if (!model) return
          const saved = models.variant.get({ providerID: model.provider.id, modelID: model.id })
          if (saved && this.list().includes(saved)) return saved
        },
        list() {
          const item = current()
          if (!item?.variants) return []
          return Object.keys(item.variants)
        },
        set(value: string | undefined, options?: { restore?: boolean }) {
          if (options?.restore && scope()?.pendingEdit) return
          startTransition(() =>
            batch(() => {
              const model = current()
              setStore("last", {
                type: "variant",
                agent: agent.current()?.name,
                model: model ? { providerID: model.provider.id, modelID: model.id } : null,
                variant: value ?? null,
              })
              write({ variant: value ?? null }, options?.restore)
              if (model) {
                models.variant.set({ providerID: model.provider.id, modelID: model.id }, value ?? undefined)
              }
            }),
          )
        },
        cycle() {
          const items = this.list()
          if (items.length === 0) return
          this.set(
            cycleModelVariant({
              variants: items,
              selected: this.selected(),
              configured: this.configured(),
            }),
          )
        },
      },
    }

    const result = {
      slug: createMemo(() => base64Encode(sdk().directory)),
      model,
      agent,
      session: {
        ready: savedReady,
        reconcilingEdit: () => reconcilingEdit,
        reset() {
          setStore({ draft: undefined, promoting: undefined })
        },
        promote(dir: string, session: string, state?: State, background = false) {
          const next = clone(state ?? snapshot())
          if (!next) return
          const key = handoffKey(workspace.scope, dir, session)
          handoff.set(key, next)
          if (background) return

          if (dir === sdk().directory) {
            setSaved("session", session, next)
          }

          setStore("promoting", next)
          setStore("draft", undefined)
        },
        restore(msg: { sessionID: string; agent: string; model: ModelKey }) {
          const restore = () => {
            const session = id()
            if (!session || msg.sessionID !== session) return
            if (saved.session[session] !== undefined) return
            if (handoff.has(handoffKey(workspace.scope, workspace.directory, session))) return

            const selected = current()
            setSaved("session", session, {
              agent: msg.agent,
              model: selected ? { providerID: selected.provider.id, modelID: selected.id } : undefined,
              variant: model.variant.current() ?? null,
            })
          }
          if (savedReady.promise && !savedReady()) return void savedReady.promise.then(restore)
          restore()
        },
      },
    }
    return result
  },
})

export type ModelSelection = ReturnType<typeof useLocal>["model"]
