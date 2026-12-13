import { createMemo } from "solid-js"
import { createSimpleContext } from "@opencode/ui/context"
import { popularProviders, useProviders } from "@/providers/catalog/providers"
import { type createGlobalModels, modelKey } from "@/runtime/server/models"
import { useGlobal } from "@/runtime/server/runtime"
import type { Speed } from "./presets"

type ModelKey = { providerID: string; modelID: string }

type Visibility = "show" | "hide"

const RECENT_LIMIT = 5

// luxon's diffNow().as("months") used an average month; keep the same window.
const sixMonths = 6 * 30.436875 * 24 * 60 * 60 * 1000

type Surface = "manage" | "picker"

const surfaceKey = (surface: Surface) => (surface === "picker" ? "selector" : "manage")

const groupKey = (surface: Surface, id: string) =>
  surface === "picker" && id === "favorite" ? "favorites" : `provider:${id}`

export const isFreeModel = (model: { provider: { id: string }; cost?: { input: number } }) =>
  model.provider.id === "opencode" && (!model.cost || model.cost.input === 0)

// The newest release of each family per provider. A free model shares its family and release date with its paid twin,
// so the two are grouped apart. A tie keeps the first model listed.
export function latestModels<T extends { id: string; provider: { id: string }; family?: string; release_date: string }>(
  models: T[],
) {
  return [...Map.groupBy(models, (x) => x.provider.id).values()].flatMap((provider) =>
    [...Map.groupBy(provider, (x) => `${x.family}:${isFreeModel(x)}`).values()].map((group) => {
      const first = group.reduce((best, x) => (x.release_date > best.release_date ? x : best))

      return { modelID: first.id, providerID: first.provider.id }
    }),
  )
}

export function uniqueModels(models: ModelKey[]) {
  const seen = new Set<string>()

  return models.filter((model) => {
    const key = modelKey(model)

    if (seen.has(key)) return false
    seen.add(key)

    return true
  })
}

export function createModelsController(
  models: ReturnType<typeof createGlobalModels>,
  connected: ReturnType<typeof useProviders>["connected"],
  name: (id: string) => string,
) {
  const store = models.store

  const available = createMemo(() =>
    connected().flatMap((p) =>
      Object.values(p.models).map((m) => ({
        ...m,
        provider: p,
      })),
    ),
  )

  // Release dates as epoch ms; an unparseable date is NaN and never counts as recent.
  const release = createMemo(
    () =>
      new Map(
        available().map(
          (model) =>
            [modelKey({ providerID: model.provider.id, modelID: model.id }), Date.parse(model.release_date)] as const,
        ),
      ),
  )

  const latest = createMemo(() =>
    latestModels(
      available().filter((x) => {
        const released = release().get(modelKey({ providerID: x.provider.id, modelID: x.id })) ?? NaN

        return Math.abs(Date.now() - released) < sixMonths
      }),
    ),
  )

  const latestSet = createMemo(() => new Set(latest().map((x) => modelKey(x))))

  // OpenCode's free models (Big Pickle) stay on offer long after release, so they are listed regardless of age or a
  // newer free model in the same family.
  const freeSet = createMemo(
    () =>
      new Set(
        available()
          .filter(isFreeModel)
          .map((x) => modelKey({ providerID: x.provider.id, modelID: x.id })),
      ),
  )

  const visibility = createMemo(() => {
    const map = new Map<string, Visibility>()

    for (const item of store.user) map.set(modelKey(item), item.visibility)

    return map
  })

  const list = createMemo(() =>
    available().map((m) => ({
      ...m,
      name: m.name.replace("(latest)", "").trim(),
      latest: m.name.includes("(latest)"),
    })),
  )

  // Indexes built once per catalog change, so looking a model or its speeds up costs the same whatever the catalog's size.
  const byKey = createMemo(
    () => new Map(list().map((m) => [modelKey({ providerID: m.provider.id, modelID: m.id }), m])),
  )

  const speedsByBase = createMemo(() => {
    const index = new Map<string, ReturnType<typeof list>>()

    for (const m of list()) {
      if (!m.speed) continue
      const key = modelKey({ providerID: m.provider.id, modelID: m.speed.base })

      index.set(key, [...(index.get(key) ?? []), m])
    }

    return index
  })

  const find = (key: ModelKey) => byKey().get(modelKey(key))

  // A model that is another model served faster or slower ("gpt-5.5-fast") is offered as a speed of that model
  // instead of as an entry of its own. This is the model whose entry stands for it.
  const standard = (key: ModelKey): ModelKey => {
    const base = find(key)?.speed?.base
    const model = base ? { providerID: key.providerID, modelID: base } : undefined

    return model && find(model) ? model : { providerID: key.providerID, modelID: key.modelID }
  }

  const isSpeed = (key: ModelKey) => modelKey(standard(key)) !== modelKey(key)

  // The model's other speeds, slowest first.
  const speeds = (key: ModelKey) => {
    const base = standard(key)

    return speedsByBase().get(modelKey(base)) ?? []
  }

  // A model is listed unless it is the speed of another model the catalog has.
  const listed = createMemo(() =>
    list().filter(
      (item) => !item.speed || !byKey().has(modelKey({ providerID: item.provider.id, modelID: item.speed.base })),
    ),
  )

  // Saved entries may name a model at any of its speeds; the lists show each model once.
  const recent = createMemo(() => uniqueModels(models.recent().map(standard)))
  const favorite = createMemo(() => uniqueModels(models.favorite().map(standard)))

  const speed = {
    /** The speed the model runs at; none is its standard speed. */
    of: (key: ModelKey) => (isSpeed(key) ? find(key)?.speed?.id : undefined),
    /** Each speed with its price as a multiple of the standard speed's, when both have one. */
    list: (key: ModelKey): Speed[] => {
      const base = find(standard(key))?.cost?.input

      return speeds(key).flatMap((item) => {
        if (!item.speed) return []
        const factor = base && item.cost?.input ? item.cost.input / base : undefined

        return [{ id: item.speed.id, faster: item.speed.faster, factor, promotion: item.promotion }]
      })
    },
    /** The speed a favorite was saved at: one saved on "gpt-5.5-fast" is GPT-5.5 at fast. */
    favorite: (key: ModelKey) => {
      const saved = store.favorite.find((item) => modelKey(standard(item)) === modelKey(key))

      return saved && speed.of(saved)
    },
    /** The entry that stands for `key` and the speed `key` runs at, for an ID saved for one of its speeds. */
    resolve: (key: ModelKey) => ({ ...standard(key), speed: speed.of(key) }),
    /** The model that is `key` at a speed; none is its standard speed. */
    model: (key: ModelKey, value: string | undefined): ModelKey | undefined => {
      if (value === undefined) return standard(key)
      const item = speeds(key).find((item) => item.speed?.id === value)

      return item && { providerID: item.provider.id, modelID: item.id }
    },
    /** The model to run when `key` is picked: itself, at the speed last used with it. */
    remembered: (key: ModelKey): ModelKey => {
      const value = store.speed?.[variantKey(key)]

      return (value && !isSpeed(key) && speed.model(key, value)) || key
    },
    remember: (key: ModelKey, value: string | undefined) => {
      const name = variantKey(standard(key))

      models.edit((set) => set("speed", { [name]: value }))
    },
  }

  const visible = (model: ModelKey) => {
    const key = modelKey(model)
    const state = visibility().get(key)

    if (state === "hide") return false

    if (state === "show") return true

    if (latestSet().has(key) || freeSet().has(key)) return true

    // Models without a parseable release date stay visible.
    return !Number.isFinite(release().get(key) ?? NaN)
  }

  const setVisibility = (model: ModelKey | ModelKey[], state: boolean) => {
    const items = Array.isArray(model) ? model : [model]
    models.edit((set) => {
      const visibility = state ? "show" : "hide"
      const seen = new Map(store.user.map((item, index) => [modelKey(item), index]))

      for (const item of items) {
        const key = modelKey(item)
        const index = seen.get(key)

        if (index !== undefined) {
          set("user", index, "visibility", visibility)
          continue
        }

        seen.set(key, store.user.length)
        set("user", store.user.length, { ...item, visibility })
      }
    })
  }

  const push = (model: ModelKey) => {
    models.edit((set) => set("recent", uniqueModels([model, ...store.recent]).slice(0, RECENT_LIMIT)))
  }

  // Newest favorite first, as in the TUI.
  const toggleFavorite = (model: ModelKey) => {
    models.edit((setStore) => {
      const key = modelKey(standard(model))
      // An entry saved for the model at another speed is the same favorite.
      const rest = store.favorite.filter((item) => modelKey(standard(item)) !== key)

      setStore(
        "favorite",
        rest.length === store.favorite.length
          ? [{ providerID: model.providerID, modelID: model.modelID }, ...rest]
          : rest,
      )
    })
  }

  const variantKey = (model: ModelKey) => `${model.providerID}/${model.modelID}`

  // A model's speeds share its variant. Preferences saved before then may name one of its speeds instead.
  const getVariant = (model: ModelKey, options?: { siblingFallback: boolean }) => {
    const base = standard(model)
    const saved = store.variant?.[variantKey(base)] ?? store.variant?.[variantKey(model)]

    if (saved !== undefined || options?.siblingFallback === false) return saved

    return speeds(base)
      .map((item) => store.variant?.[variantKey({ providerID: item.provider.id, modelID: item.id })])
      .find((value) => value !== undefined)
  }

  const setVariant = (model: ModelKey, value: string | undefined) => {
    const key = variantKey(standard(model))

    models.edit((set) => set("variant", key, value ?? "default"))
  }

  return {
    ready: models.ready,
    order(ids: string[]) {
      const remaining = new Set(ids)
      const saved = store.providerOrder.filter((id) => remaining.delete(id))

      const rank = (id: string) => {
        const index = popularProviders.indexOf(id)

        return index < 0 ? popularProviders.length : index
      }

      return [
        ...saved,
        ...[...remaining].sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b)) || (a < b ? -1 : 1)),
      ]
    },
    reorder(input: string[] | (() => string[] | undefined)) {
      models.edit((set) => {
        // Relative moves must read the present order after refreshing delayed tab writes.
        const ids = Array.isArray(input) ? input : input()

        if (!ids) return
        const present = new Set(ids)
        const order = [...present]
        const slots = new Set([...store.providerOrder, ...order])
        let index = 0
        set(
          "providerOrder",
          [...slots].map((id) => (present.has(id) ? order[index++] : id)),
        )
      })
    },
    collapsed(surface: Surface, id: string) {
      return store.collapsedProviders[surfaceKey(surface)].includes(groupKey(surface, id))
    },
    collapse(surface: Surface, ids: string[], value: boolean) {
      const key = surfaceKey(surface)
      models.edit((set) => {
        const groups = new Set(store.collapsedProviders[key])

        for (const id of ids) {
          const group = groupKey(surface, id)

          if (value) groups.add(group)
          else groups.delete(group)
        }

        set("collapsedProviders", key, [...groups])
      })
    },
    list,
    /** The models offered as entries: every model but the ones that are another model's speed. */
    listed,
    find,
    standard,
    speed,
    visible,
    setVisibility,
    recent: {
      list: recent,
      push,
    },
    favorite: {
      list: favorite,
      toggle: toggleFavorite,
    },
    variant: {
      get: getVariant,
      set: setVariant,
    },
  }
}

export const { use: useModels, provider: ModelsProvider } = createSimpleContext({
  name: "Models",
  gate: false,
  init: (props: { directory?: string } = {}) => {
    const providers = useProviders(() => props.directory)

    return createModelsController(useGlobal().models, providers.connected, (id) => providers.all().get(id)?.name ?? id)
  },
})
