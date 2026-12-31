function eligible(row) {
  return row?.id && !row.parentID && row.time.archived == null && !row.revert
}

async function available(client, sessionID) {
  try {
    const row = await client.session.get({ sessionID })
    return row?.id === sessionID && eligible(row)
  } catch {
    return false
  }
}

function visible(item) {
  return [item, item.metadata].every(value => !value?.hidden && !value?.synthetic && !value?.pending && value?.status !== "pending")
}

function clean(text) {
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()
}

async function scan(client, query, current) {
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu")
  const options = []
  const sessions = new Map()
  const seen = new Set()
  let partial = false

  async function* pages(load, count, limit) {
    let cursor
    for (let i = 0; i < count && current(); i++) {
      const page = await load(cursor ? { limit, cursor } : { limit, order: "desc" }).catch(() => undefined)
      if (!current()) return
      if (!page) break
      if (page.data.length > limit) partial = true
      yield* page.data.slice(0, limit)
      cursor = page.cursor.next
      if (!cursor) return
    }
    partial = true
  }

  const roots = pages(input => client.session.list({ ...input, parentID: null, archived: false }), 2, 10)
  for await (const row of roots) {
    if (!current()) return
    if (!eligible(row) || seen.has(row.id)) continue
    seen.add(row.id)
    const messages = pages(input => client.message.list({ ...input, sessionID: row.id }), 3, 50)
    for await (const message of messages) {
      if (!current()) return
      if (!visible(message)) continue
      const parts = message.type === "user" ? [message]
        : message.type === "assistant" && message.time.completed != null
          ? message.content.filter(part => part.type === "text" && visible(part)) : []
      for (const part of parts) {
        if (part.text.length > 65536) partial = true
        const text = part.text.slice(0, 65536)
        const index = text.search(literal)
        if (index < 0) continue
        const start = Math.max(0, index - 32)
        const value = String(options.length + 1)
        sessions.set(value, row.id)
        options.push({
          value,
          title: clean(text.slice(start, start + 120)) || "[whitespace]",
          description: `${message.type}: ${clean((row.title || row.id).slice(0, 64))}`,
        })
        if (options.length === 50) return { options, sessions, partial: true }
        break
      }
    }
  }
  return { options, sessions, partial }
}

export default {
  id: "transcript-search",
  setup(ctx) {
    let generation = 0
    let active = true
    const title = "Search recent transcripts"
    const dialog = ctx.ui.dialog
    async function run() {
      if (!active) return
      const request = ++generation
      const current = () => active && generation === request
      const alert = message => dialog.alert({ title, message })
      try {
        const input = await dialog.prompt({ title, description: "Literal text on this server. Up to 20 recent roots, 150 messages each." })
        if (!current() || !input?.trim()) return
        const result = await scan(ctx.client, input, current)
        if (!current()) return
        const allowed = new Set()
        for (const id of new Set(result.sessions.values())) {
          if (await available(ctx.client, id)) allowed.add(id)
          if (!current()) return
        }
        const options = result.options.filter(item => allowed.has(result.sessions.get(item.value)))
        const notice = result.partial || options.length !== result.options.length ? "Partial scan (limit or unavailable sessions/messages). " : ""
        if (!options.length) return alert(`${notice}No matches in scanned text.`)
        const choice = await dialog.select({ title: `${notice}Open containing session`, options })
        const sessionID = result.sessions.get(choice)
        if (!current() || !allowed.has(sessionID)) return
        const open = await available(ctx.client, sessionID)
        if (!current()) return
        if (!open) return alert("Session unavailable.")
        ctx.ui.router.navigate({ type: "session", sessionID })
      } catch {
        if (current()) return alert("Could not complete transcript search.")
      }
    }
    ctx.keymap.layer(() => ({ commands: [{
      id: "transcript-search.search", title, group: "Session", palette: true,
      slash: { name: "transcript-search" }, run,
    }] }))
    return () => { active = false }
  },
}
