export default {
  id: "model-catalog",
  setup(ctx) {
    const namespace = ctx.options?.namespace
    const store = typeof namespace === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(namespace)
      ? ctx.storage.store(`catalog.${namespace}.v1`, { initial: { order: [], browse: [], organize: [] }, perServer: true })
      : undefined
    let active = true
    const alert = (message) => active && ctx.ui.dialog.alert({ title: "Model catalog", message })

    async function open(view, title) {
      if (!store) return alert("Set options.namespace to a unique server name (lowercase letters, digits, _ or -).")
      const [state, update] = store
      const location = ctx.data.location
      const ref = location.default()
      await Promise.all([location.provider.sync(ref), location.model.sync(ref)])
      let current
      while (active) {
        const providers = location.provider.list(ref)
        const models = location.model.list(ref)
        if (!providers || !models) return alert("Catalog unavailable. Try again later.")
        const names = new Map(providers.map((p) => [p.id, p.name]))
        const order = [...new Set([...state.order, ...names.keys()])]
        const ids = order.filter((id) => names.has(id))
        if (!ids.length) return alert("No providers available.")
        const collapsed = new Set(state[view])
        const groups = Map.groupBy(models, (model) => model.providerID)
        const options = ids.flatMap((id) => {
          const name = names.get(id)
          const rows = groups.get(id) ?? []
          return [
            { title: `${collapsed.has(id) ? "+" : "-"} ${name} (${rows.length})`, description: id, value: { id } },
            ...rows.map((model) => ({
              title: `  ${model.name}`,
              description: `${id}/${model.id}`,
              value: { id, model: model.id },
            })),
          ]
        })
        const row = await ctx.ui.dialog.select({
          title,
          placeholder: "Search providers and models. Enter for provider actions or model details.",
          options,
          current: options.find((item) => item.value.id === current)?.value,
          search(query, items) {
            const text = query.trim().toLowerCase()
            if (!text) return items.filter(({ value }) => value.model === undefined || !collapsed.has(value.id))
            return items.filter((item) =>
              `${names.get(item.value.id)} ${item.title} ${item.description}`.toLowerCase().includes(text),
            )
          },
        })
        if (!active || !row) return
        if (row.model !== undefined) return alert(`${row.id}/${row.model}`)
        current = row.id
        const index = ids.indexOf(current)
        const actions = [{ title: collapsed.has(current) ? "Expand" : "Collapse", value: "toggle" }]
        if (view === "organize") {
          if (index > 0) actions.push({ title: "Move up", value: "up" })
          if (index < ids.length - 1) actions.push({ title: "Move down", value: "down" })
        }
        const action = await ctx.ui.dialog.select({ title: current, options: actions })
        if (!active || !action) return
        const available = new Set(location.provider.list(ref)?.map((p) => p.id))
        if (available.size !== ids.length || ids.some((id) => !available.has(id))) {
          return alert("Providers changed. Reopen the catalog.")
        }
        await update((draft) => {
          if (action === "toggle") {
            draft[view] = collapsed.has(current) ? draft[view].filter((id) => id !== current) : [...draft[view], current]
            return
          }
          // Swap the two visible providers in the full order, leaving unavailable slots intact.
          const neighbor = ids[index + (action === "up" ? -1 : 1)]
          draft.order = order.map((id) => id === current ? neighbor : id === neighbor ? current : id)
        })
      }
    }

    const command = (name, title, view) => ({
      id: `model-catalog.${view}`,
      title,
      group: "Model",
      palette: true,
      slash: { name },
      run: () => open(view, title).catch(() => alert("Could not load or save the model catalog.")),
    })
    ctx.keymap.layer(() => ({
      commands: [
        command("model-catalog", "Browse model catalog", "browse"),
        command("model-organize", "Organize model providers", "organize"),
      ],
    }))
    return () => { active = false }
  },
}
