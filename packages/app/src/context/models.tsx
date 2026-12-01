import { batch, type Accessor, createMemo, createResource } from "solid-js"
import { createStore } from "solid-js/store"
import { DateTime } from "luxon"
import { filter, firstBy, flat, groupBy, mapValues, pipe, uniqueBy, values } from "remeda"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { useProviders } from "@/hooks/use-providers"
import { Persist, persisted } from "@/utils/persist"
import {
  catalogModelID,
  orderProviders,
  reorderProviders,
  toggleFavorite,
  toggleGroup,
  type ModelKey,
} from "@/utils/model-catalog"

export type { ModelKey } from "@/utils/model-catalog"

type Visibility = "show" | "hide"
type User = ModelKey & { visibility: Visibility; favorite?: boolean }
type Surface = "manage" | "selector"
type Store = {
  user: User[]
  recent: ModelKey[]
  variant?: Record<string, string | undefined>
  favorite: ModelKey[]
  providerOrder: string[]
  collapsedProviders: Record<Surface, string[]>
}

const RECENT_LIMIT = 5

function modelKey(model: ModelKey) {
  return `${model.providerID}:${model.modelID}`
}

const { use: useModelPreferences, provider: ModelPreferencesProvider } = createSimpleContext({
  name: "ModelPreferences",
  gate: false,
  init: () => {
    const [store, setStore, _, ready, refresh] = persisted(
      { ...Persist.global("model", ["model.v1"]), syncWeb: true },
      createStore<Store>({
        user: [],
        recent: [],
        variant: {},
        favorite: [],
        providerOrder: [],
        collapsedProviders: { manage: [], selector: [] },
      }),
    )
    const [recentModels] = createResource(
      async () => {
        const recent = store.recent
        await ready.promise
        return recent
      },
      (p) => p,
      { initialValue: [] },
    )
    return {
      store,
      ready,
      recentModels,
      mutate: (update: (set: typeof setStore) => void) =>
        batch(() => {
          refresh?.()
          update(setStore)
        }),
    }
  },
})

export { ModelPreferencesProvider }

export const { use: useModels, provider: ModelsProvider } = createSimpleContext({
  name: "Models",
  gate: false,
  init: (props: { directory?: Accessor<string | undefined> } = {}) => {
    const providers = useProviders(() => props.directory?.())
    const { store, mutate, ready, recentModels } = useModelPreferences()

    const available = createMemo(() =>
      providers.connected().flatMap((p) =>
        Object.values(p.models).map((m) => ({
          ...m,
          provider: p,
        })),
      ),
    )

    const release = createMemo(
      () =>
        new Map(
          available().map((model) => {
            const parsed = DateTime.fromISO(model.release_date)
            return [modelKey({ providerID: model.provider.id, modelID: model.id }), parsed] as const
          }),
        ),
    )

    const latest = createMemo(() =>
      pipe(
        available(),
        filter(
          (x) =>
            Math.abs(
              (release().get(modelKey({ providerID: x.provider.id, modelID: x.id })) ?? DateTime.invalid("invalid"))
                .diffNow()
                .as("months"),
            ) < 6,
        ),
        groupBy((x) => x.provider.id),
        mapValues((models) =>
          pipe(
            models,
            groupBy((x) => x.family),
            values(),
            (groups) =>
              groups.flatMap((g) => {
                const first = firstBy(g, [(x) => x.release_date, "desc"])
                return first ? [{ modelID: first.id, providerID: first.provider.id }] : []
              }),
          ),
        ),
        values(),
        flat(),
      ),
    )

    const latestSet = createMemo(() => new Set(latest().map((x) => modelKey(x))))

    const visibility = createMemo(() => {
      const map = new Map<string, Visibility>()
      for (const item of store.user) map.set(`${item.providerID}:${item.modelID}`, item.visibility)
      return map
    })

    const list = createMemo(() =>
      available().map((m) => ({
        ...m,
        name: m.name.replace("(latest)", "").trim(),
        latest: m.name.includes("(latest)"),
      })),
    )

    const find = (key: ModelKey) => list().find((m) => m.id === key.modelID && m.provider.id === key.providerID)

    function update(model: ModelKey, state: Visibility) {
      mutate((set) => {
        const index = store.user.findIndex((x) => x.modelID === model.modelID && x.providerID === model.providerID)
        if (index >= 0) {
          set("user", index, (current) => ({ ...current, visibility: state }))
          return
        }
        set("user", store.user.length, { ...model, visibility: state })
      })
    }

    const visible = (model: ModelKey) => {
      const key = modelKey(model)
      const state = visibility().get(key)
      if (state === "hide") return false
      if (state === "show") return true
      if (latestSet().has(key)) return true
      const date = release().get(key)
      if (!date?.isValid) return true
      return false
    }

    const setVisibility = (model: ModelKey, state: boolean) => {
      update(model, state ? "show" : "hide")
    }

    const push = (model: ModelKey) => {
      mutate((set) => {
        const uniq = uniqueBy([model, ...store.recent], modelKey)
        if (uniq.length > RECENT_LIMIT) uniq.pop()
        set("recent", uniq)
      })
    }

    const variantKey = (model: ModelKey) => `${model.providerID}/${model.modelID}`
    const getVariant = (model: ModelKey) => store.variant?.[variantKey(model)]

    const setVariant = (model: ModelKey, value: string | undefined) => {
      const key = variantKey(model)
      mutate((set) => {
        if (!store.variant) {
          set("variant", { [key]: value })
          return
        }
        set("variant", key, value)
      })
    }

    const order = createMemo(() =>
      orderProviders(
        available().map((model) => model.provider),
        store.providerOrder ?? [],
      ),
    )
    const favorites = () => store.favorite ?? []
    const favoriteIDs = createMemo(() => new Set(favorites().map(catalogModelID)))
    const collapsed = (surface: Surface) => store.collapsedProviders?.[surface] ?? []
    return {
      ready,
      list,
      find,
      visible,
      setVisibility,
      catalog: {
        order,
        move(from: string, destination: string | { offset: -1 | 1 }) {
          if (!ready()) return
          mutate((set) => {
            const ids = order()
            const index = ids.indexOf(from)
            if (index < 0) return
            const to = typeof destination === "string" ? destination : ids[index + destination.offset]
            if (to === undefined) return
            const next = reorderProviders(store.providerOrder ?? [], ids, from, to)
            if (next) set("providerOrder", next)
          })
        },
        favorite: {
          list: favorites,
          has: (key: ModelKey) => favoriteIDs().has(catalogModelID(key)),
          toggle(key: ModelKey) {
            if (ready()) mutate((set) => set("favorite", toggleFavorite(favorites(), key)))
          },
        },
        collapsed: (surface: Surface, id: string) => collapsed(surface).includes(id),
        toggle(surface: Surface, clicked: string, siblings?: string[]) {
          if (!ready()) return
          mutate((set) => {
            set("collapsedProviders", {
              ...store.collapsedProviders,
              [surface]: toggleGroup(collapsed(surface), clicked, siblings),
            })
          })
        },
      },
      recent: {
        list: () => recentModels()!,
        push,
      },
      variant: {
        get: getVariant,
        set: setVariant,
      },
    }
  },
})
