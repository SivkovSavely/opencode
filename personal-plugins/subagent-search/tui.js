export default {
  id: "subagent-search",
  setup(ctx) {
    let active = true
    let generation = 0
    const session = ctx.client.session
    const alert = (message) => ctx.ui.dialog.alert({ title: "Subagent search", message })

    async function run(input) {
      if (!active) return
      const query = input?.trim().toLowerCase()
      const accepts = child => !query || child.title?.toLowerCase().includes(query) || child.id.toLowerCase().includes(query)
      const request = ++generation
      const current = () => active && generation === request
      const rows = new Map()
      let partial = false
      let cursor
      for (let i = 0; i < 4; i++) {
        const page = await session.list({ archived: false, order: "desc", limit: 50, cursor }).catch(() => undefined)
        if (!current()) return
        if (!page) {
          partial = true
          break
        }
        for (const row of page.data) rows.set(row.id, row)
        cursor = page.cursor.next
        if (!cursor) break
      }
      if (cursor) partial = true

      const paths = new Map()
      const resolve = resolver(session, current, rows, 64)
      for (const child of [...rows.values()]) {
        if (!child.parentID || child.time.archived !== undefined || !accepts(child)) continue
        const path = await resolve(child.id)
        if (!current()) return
        if (!path) {
          partial = true
          continue
        }
        paths.set(child.id, path.map(row => row.id))
      }

      const options = []
      const verify = resolver(session, current, new Map(), 64)
      for (const [id, expected] of paths) {
        const path = await verify(id)
        if (!current()) return
        if (!matches(path, expected) || !accepts(path[0])) {
          paths.delete(id)
          partial = true
          continue
        }
        const child = path[0]
        const ancestors = path.slice(1).reverse().map(row => row.title || row.id)
        options.push({
          title: child.title || "Untitled session",
          description: `${ancestors.join(" > ")} | ${child.id}`,
          value: child.id,
        })
      }
      if (!options.length) return alert(partial ? "Partial search: no verified subagents." : query ? "No matching recent subagents." : "No recent subagents.")
      const sessionID = await ctx.ui.dialog.select({
        title: partial ? "Recent subagents (partial results)" : "Recent subagents",
        placeholder: "Search by title or session ID",
        options,
        search(query, items) {
          const text = query.trim().toLowerCase()
          return items.filter(item => `${item.title} ${item.value}`.toLowerCase().includes(text))
        },
      })
      const expected = paths.get(sessionID)
      if (!current() || !expected) return
      const fresh = await resolver(session, current, new Map(), 32)(sessionID)
      if (!current()) return
      if (!matches(fresh, expected)) {
        return alert("Subagent path changed or is no longer available.")
      }
      if (!accepts(fresh[0])) return alert("Subagent no longer matches the query.")
      ctx.ui.router.navigate({ type: "session", sessionID })
    }

    ctx.keymap.layer(() => ({
      commands: [{
        id: "subagent-search.open",
        title: "Search recent subagents",
        group: "Session",
        palette: true,
        slash: { name: "subagent-search", arguments: true },
        run,
      }],
    }))
    return () => { active = false }
  },
}

function matches(path, expected) {
  return path?.length === expected.length && path.every((row, i) => row.id === expected[i])
}

function resolver(session, current, cache, remaining) {
  return async function resolve(sessionID) {
    const path = []
    const seen = new Set()
    while (current() && sessionID && path.length < 32 && !seen.has(sessionID)) {
      seen.add(sessionID)
      if (!cache.has(sessionID)) {
        if (!remaining) return
        remaining--
        const row = await session.get({ sessionID }).catch(() => undefined)
        cache.set(sessionID, row)
      }
      const row = cache.get(sessionID)
      if (row?.id !== sessionID || row.time.archived !== undefined) return
      path.push(row)
      if (row.parentID == null) return path
      sessionID = row.parentID
    }
  }
}
