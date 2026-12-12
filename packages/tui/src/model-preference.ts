import { readJson, writeJsonAtomic } from "./util/persistence"
import { isRecord } from "./util/record"
import { safeWatch } from "./util/watch"
import { Flock } from "@opencode/util/flock"
import path from "node:path"

export type ModelPreferenceModel = {
  providerID: string
  modelID: string
}

export type ModelPreference = {
  recent: ModelPreferenceModel[]
  favorite: ModelPreferenceModel[]
  variant: Record<string, string | undefined>
}

export type ModelPreferenceDocument = Record<string, unknown> & ModelPreference

export type SessionChoice = ModelPreferenceModel & { agent: string; variant?: string }

export function preferenceServer(endpoint?: string) {
  if (!endpoint) return "local"
  const url = new URL(endpoint)
  return url.origin + url.pathname.replace(/\/+$/, "")
}

function choice(value: unknown): SessionChoice | undefined {
  if (!isRecord(value) || typeof value.agent !== "string" || !value.agent) return
  const model = models([value])[0]
  if (!model) return
  const variant = value.variant
  if (variant !== undefined && (typeof variant !== "string" || !variant)) return
  return { ...model, agent: value.agent, variant }
}

function models(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): ModelPreferenceModel[] => {
    if (!isRecord(item)) return []
    if (typeof item.providerID !== "string" || item.providerID.length === 0) return []
    if (typeof item.modelID !== "string" || item.modelID.length === 0) return []
    return [{ providerID: item.providerID, modelID: item.modelID }]
  })
}

function variants(value: unknown) {
  if (!isRecord(value)) return {}
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      if (key.length === 0 || typeof item !== "string" || item.length === 0) return []
      // Preserve explicit "default" so it can override an agent's configured variant.
      return [[key, item]] as const
    }),
  )
}

export function normalizeModelVariant(value: string | undefined) {
  return value === "default" ? undefined : value
}

export function modelPreferenceKey(model: ModelPreferenceModel) {
  return `${model.providerID}/${model.modelID}`
}

export function recentModels(model: ModelPreferenceModel, recent: ModelPreferenceModel[]) {
  const seen = new Set<string>()
  return [model, ...recent]
    .filter((item) => {
      const key = modelPreferenceKey(item)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, 10)
    .map((item) => ({ providerID: item.providerID, modelID: item.modelID }))
}

export function favoriteModels(model: ModelPreferenceModel, favorite: ModelPreferenceModel[], enabled: boolean) {
  const current = favorite.filter((item) => modelPreferenceKey(item) !== modelPreferenceKey(model))
  return enabled ? [model, ...current] : current
}

export function cycleModelVariant(current: string | undefined, variants: string[]) {
  const named = variants.filter((variant) => variant !== "default")
  if (named.length === 0) return undefined
  const value = normalizeModelVariant(current)
  if (value === undefined) return named[0]
  const index = named.indexOf(value)
  if (index === -1 || index === named.length - 1) return undefined
  return named[index + 1]
}

export function decodeModelPreference(value: unknown): ModelPreferenceDocument {
  const root = isRecord(value) ? value : {}
  return {
    ...root,
    recent: models(root.recent),
    favorite: models(root.favorite),
    variant: variants(root.variant),
  }
}

function preference(value: ModelPreferenceDocument): ModelPreference {
  return {
    recent: value.recent,
    favorite: value.favorite,
    variant: value.variant,
  }
}

function patch(value: Partial<ModelPreference>) {
  return {
    ...(value.recent === undefined ? {} : { recent: models(value.recent) }),
    ...(value.favorite === undefined ? {} : { favorite: models(value.favorite) }),
    ...(value.variant === undefined ? {} : { variant: variants(value.variant) }),
  }
}

export function createModelPreferenceRepository(filePath: string) {
  let pending = Promise.resolve()
  let revision = 0
  let watcher: ReturnType<typeof safeWatch>
  let reload: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<(value: ModelPreference) => void>()
  const dirty = new Map<string, { base: unknown; value: SessionChoice; conflict?: boolean }>()
  let observed: Record<string, unknown> | undefined
  async function read() {
    const root = await readJson<unknown>(filePath).catch((error) => {
      if (error.code === "ENOENT") return {}
      throw error
    })
    if (!isRecord(root) || (root.sessionChoices !== undefined && !isRecord(root.sessionChoices)))
      throw new Error("Invalid model.json")
    return { ...decodeModelPreference(root), sessionChoices: root.sessionChoices }
  }

  function update(change: (current: Awaited<ReturnType<typeof read>>) => Promise<void>) {
    const result = pending.then(() =>
      Flock.withLock(filePath, async () => change(await read()), { dir: path.join(path.dirname(filePath), "locks") }),
    )
    pending = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  function edit(change: (current: ModelPreference) => Partial<ModelPreference>) {
    return update((current) => writeJsonAtomic(filePath, { ...current, ...patch(change(preference(current))) }))
  }

  function save(key: string) {
    const entry = dirty.get(key)
    return update(async (current) => {
      if (!entry || dirty.get(key) !== entry) return
      const disk = current.sessionChoices ?? {}
      if (!observed) observe(disk)
      if (JSON.stringify(disk[key]) !== JSON.stringify(entry.base)) {
        entry.conflict = true
        observe(disk)
        throw new Error("Session model preference conflict. Select again to replace the other window's choice.")
      }
      const value = { ...entry.value, revision: crypto.randomUUID() }
      const next = { ...disk, [key]: value }
      await writeJsonAtomic(filePath, { ...current, sessionChoices: next })
      const latest = dirty.get(key)
      if (latest === entry) dirty.delete(key)
      else if (latest) latest.base = value
      observe(next)
    })
  }

  function observe(snapshot: Record<string, unknown>) {
    // Only the first hydration may bind an early edit. Watcher reloads never rebase a retry.
    if (!observed) for (const [key, entry] of dirty) entry.base = snapshot[key]
    observed = snapshot
  }

  function load() {
    const result = pending.then(read).then((value) => {
      observe(value.sessionChoices ?? {})
      return preference(value)
    })
    pending = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  async function refresh() {
    const current = ++revision
    const value = await load().catch(() => decodeModelPreference(undefined))
    if (current !== revision) return
    listeners.forEach((listener) => listener(value))
  }

  return {
    load,
    session(key: string) {
      return dirty.get(key)?.value ?? choice(observed?.[key])
    },
    saveSession(key: string, value: SessionChoice) {
      const previous = dirty.get(key)
      const base = previous && !previous.conflict ? previous.base : observed?.[key]
      const { providerID, modelID, agent, variant } = value
      dirty.set(key, { base, value: { providerID, modelID, agent, variant } })
      return save(key)
    },
    async flush() {
      await pending
      const results = await Promise.allSettled([...dirty.keys()].map(save))
      for (const result of results) if (result.status === "rejected") throw result.reason
    },
    addRecent(model: ModelPreferenceModel) {
      return edit((current) => ({ recent: recentModels(model, current.recent) }))
    },
    setFavorite(model: ModelPreferenceModel, enabled: boolean) {
      return edit((current) => ({ favorite: favoriteModels(model, current.favorite, enabled) }))
    },
    subscribe(listener: (value: ModelPreference) => void) {
      listeners.add(listener)
      void refresh()
      if (!watcher) {
        watcher = safeWatch(path.dirname(filePath), (_event, filename) => {
          const changed = filename?.toString()
          const name = path.basename(filePath)
          if (changed !== undefined && changed !== name && !changed.startsWith(name + ".")) return
          clearTimeout(reload)
          reload = setTimeout(() => void refresh(), 50)
        })
        watcher?.on("error", () => {
          watcher = undefined
        })
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        clearTimeout(reload)
        watcher?.close()
        watcher = undefined
      }
    },
    async resolveVariant(model: ModelPreferenceModel) {
      return normalizeModelVariant((await load()).variant[modelPreferenceKey(model)])
    },
    saveVariant(model: ModelPreferenceModel, value: string | undefined) {
      const key = modelPreferenceKey(model)
      const next = normalizeModelVariant(value) ?? "default"
      return edit((current) => ({ variant: { ...current.variant, [key]: next } }))
    },
  }
}
