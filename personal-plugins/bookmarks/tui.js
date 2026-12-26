export default {
  id: "bookmarks",
  setup(ctx) {
    const namespace = ctx.options?.namespace
    const store = typeof namespace === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(namespace)
      ? ctx.storage.store(`roots.${namespace}.v1`, { initial: { ids: [] }, perServer: true })
      : undefined
    const alert = (message) => ctx.ui.dialog.alert({ title: "Bookmarks", message })
    let active = true

    async function root(sessionID) {
      const row = await ctx.client.session.get({ sessionID }).catch(() => undefined)
      if (row?.id === sessionID && !row.parentID) return row
    }

    async function mark(add) {
      const route = ctx.ui.router.current()
      if (route.type !== "session") return alert("Open a root session first.")
      const id = route.sessionID
      const row = await root(id)
      if (!active) return
      if (!row) return alert("Only available root sessions can be bookmarked.")
      const [, update] = store
      await update((draft) => {
        if (!add) draft.ids = draft.ids.filter((value) => value !== id)
        else if (!draft.ids.includes(id)) draft.ids.push(id)
      }).catch(() => alert("Could not save bookmarks."))
    }

    async function list() {
      const [state] = store
      const rows = await Promise.all(state.ids.map(root))
      if (!active) return
      const options = rows.filter((row) => row && row.time.archived === undefined && state.ids.includes(row.id))
        .map((row) => ({ title: row.title ?? "Untitled session", description: row.id, value: row.id }))
      if (!options.length) return alert("No bookmarks available.")
      const sessionID = await ctx.ui.dialog.select({
        title: "Bookmarks",
        placeholder: "Search by title or session ID",
        options,
        search(query, items) {
          const text = query.trim().toLowerCase()
          return items.filter((item) => `${item.title} ${item.value}`.toLowerCase().includes(text))
        },
      })
      if (!active || !sessionID || !options.some((item) => item.value === sessionID)) return
      const row = await root(sessionID)
      if (!active) return
      if (!row || row.time.archived !== undefined || !state.ids.includes(sessionID)) {
        return alert("Bookmark no longer available.")
      }
      ctx.ui.router.navigate({ type: "session", sessionID })
    }

    const command = (name, title, run) => ({
      id: `bookmarks.${name}`,
      title,
      group: "Session",
      palette: true,
      slash: { name },
      run: store ? run : () => alert("Set options.namespace to a unique server name (lowercase letters, digits, _ or -)."),
    })
    ctx.keymap.layer(() => ({
      commands: [
        command("bookmark", "Bookmark session", () => mark(true)),
        command("unbookmark", "Remove session bookmark", () => mark(false)),
        command("bookmarks", "Open bookmarked session", list),
      ],
    }))
    return () => { active = false }
  },
}
