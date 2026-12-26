function excerpt(text, index, length, radius) {
  return text.slice(Math.max(0, index - radius), index + length + radius)
    .replace(/^\p{Cs}|\p{Cs}$/gu, "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()
}

export default {
  id: "shellgrep",
  setup(ctx) {
    let generation = 0
    let active = true
    const title = "Search running shell output"
    const dialog = ctx.ui.dialog
    const alert = message => dialog.alert({ title, message })
    const session = () => {
      const route = ctx.ui.router.current()
      if (route.type === "session") return route.sessionID
    }

    async function run() {
      if (!active) return
      const request = ++generation
      const sessionID = session()
      const location = { ...ctx.location }
      if (!sessionID || !location.directory) return alert("Open a session with a location first.")
      const current = () => active && generation === request && session() === sessionID &&
        ctx.location?.directory === location.directory && ctx.location.workspaceID === location.workspaceID
      const shell = ctx.client.shell
      const list = async () => (await shell.list({ location })).data.filter(row => row.metadata?.sessionID === sessionID)
      let partial = false

      async function read(id) {
        let text = ""
        let cursor = 0
        for (let i = 0; i < 4 && current(); i++) {
          const page = await shell.output({ id, location, cursor, limit: 16384 }).catch(() => undefined)
          if (!page || page.data.cursor < cursor || page.data.output.length > 16384) break
          const data = page.data
          if (data.truncated) partial = true
          text += data.output
          if (data.cursor === data.size) return text
          if (data.cursor === cursor) break
          cursor = data.cursor
        }
        partial = true
        return text
      }

      try {
        const query = await dialog.prompt({ title, description: "Literal text in this session. Up to 10 running shells, first 64 KiB each." })
        if (!current() || !query?.trim()) return
        if (query.length > 256) return alert("Search text too long (maximum 256).")
        const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu")
        const rows = await list()
        partial = rows.length > 10
        const hits = new Map()
        const options = []
        scan: for (const { id } of rows.slice(0, 10)) {
          if (!current()) return
          const text = await read(id)
          if (!current()) return
          for (const match of text.matchAll(literal)) {
            const value = String(options.length + 1)
            hits.set(value, { id, index: match.index, match: match[0] })
            options.push({ value, title: excerpt(text, match.index, query.length, 40), description: id })
            if (options.length === 50) {
              partial = true
              break scan
            }
          }
        }
        if (!current()) return
        const notice = partial ? "Partial scan (limit or incomplete read). " : ""
        if (!options.length) return alert(`${notice}No matches in scanned output.`)
        const hit = hits.get(await dialog.select({ title: `${notice}View match`, options }))
        if (!current() || !hit) return
        const available = (await list()).some(row => row.id === hit.id)
        if (!current()) return
        partial = false
        const text = available ? await read(hit.id) : ""
        if (!current()) return
        if (!text.startsWith(hit.match, hit.index)) return alert("Shell output unavailable or changed.")
        return alert((partial ? "Partial context. " : "") + excerpt(text, hit.index, hit.match.length, 240))
      } catch {
        if (current()) return alert("Shell output unavailable.")
      }
    }
    ctx.keymap.layer(() => ({ commands: [{
      id: "shellgrep.search", title, group: "Session", palette: true, slash: { name: "shellgrep" }, run,
    }] }))
    return () => { active = false }
  },
}
