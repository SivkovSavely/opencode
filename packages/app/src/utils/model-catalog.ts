import { popularProviders } from "@/hooks/provider-catalog"

export type ModelKey = { providerID: string; modelID: string }
type Provider = { id: string; name: string }
type Model = { id: string; name: string; provider: Provider }

export const catalogModelKey = (model: Model): ModelKey => ({ providerID: model.provider.id, modelID: model.id })
export const catalogModelID = (key: ModelKey) => JSON.stringify([key.providerID, key.modelID])

export function orderProviders(providers: readonly Provider[], saved: readonly string[] = []) {
  const present = new Map(providers.map((provider) => [provider.id, provider]))
  const order = [...new Set(saved)].filter((id) => present.delete(id))
  const rank = (id: string) => {
    const index = popularProviders.indexOf(id)
    return index < 0 ? popularProviders.length : index
  }
  const remaining = [...present.values()].sort(
    (a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1),
  )
  return [...order, ...remaining.map((provider) => provider.id)]
}

export function reorderProviders(saved: readonly string[], present: readonly string[], from: string, to: string) {
  const order = [...present]
  const source = order.indexOf(from)
  const target = order.indexOf(to)
  if (source < 0 || target < 0 || source === target) return
  order.splice(source, 1)
  order.splice(target, 0, from)

  // Reorder only occupied slots. Absent IDs keep their slots for reconnection.
  const occupied = new Set(present)
  let index = 0
  return [...new Set([...saved, ...present])].map((id) => (occupied.has(id) ? order[index++] : id))
}

export function toggleGroup(collapsed: readonly string[], clicked: string, siblings = [clicked]) {
  const next = new Set(collapsed)
  const collapse = !next.has(clicked)
  for (const id of siblings) {
    if (collapse) next.add(id)
    else next.delete(id)
  }
  return [...next]
}

export function toggleFavorite(favorites: readonly ModelKey[], key: ModelKey) {
  const rest = favorites.filter((item) => item.providerID !== key.providerID || item.modelID !== key.modelID)
  return rest.length === favorites.length ? [key, ...rest] : rest
}

export function groupModels<T extends Model>(
  models: readonly T[],
  order: readonly string[],
  favorites: readonly ModelKey[] = [],
) {
  const groups: { id: string; provider?: Provider; items: T[] }[] = []
  const remaining = new Map(models.map((model) => [catalogModelID(catalogModelKey(model)), model]))
  const starred = favorites.flatMap((key) => {
    const id = catalogModelID(key)
    const model = remaining.get(id)
    if (!model) return []
    remaining.delete(id)
    return [model]
  })
  if (starred.length) groups.push({ id: "favorites", items: starred })

  const byProvider = new Map<string, T[]>()
  for (const model of remaining.values()) {
    const items = byProvider.get(model.provider.id)
    if (items) items.push(model)
    else byProvider.set(model.provider.id, [model])
  }
  for (const providerID of orderProviders(
    [...byProvider.values()].map((items) => items[0].provider),
    order,
  )) {
    const items = byProvider.get(providerID)!
    items.sort((a, b) => a.name.localeCompare(b.name))
    groups.push({ id: `provider:${providerID}`, provider: items[0].provider, items })
  }
  return groups
}
