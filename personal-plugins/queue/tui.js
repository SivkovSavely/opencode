export default {
  id: "queue",
  setup(ctx) {
    let generation = 0
    const title = "Pending inbox"
    const alert = (message) => ctx.ui.dialog.alert({ title, message })
    const session = () => {
      const route = ctx.ui.router.current()
      if (route.type === "session") return route.sessionID
    }

    async function run() {
      const request = ++generation
      const sessionID = session()
      if (!sessionID) return alert("Open a session first.")
      const current = () => request === generation && session() === sessionID
      try {
        const rows = await ctx.client.session.inbox.list({ sessionID })
        if (!current()) return
        if (rows.some((row) => row.sessionID !== sessionID)) return alert("Could not load pending items.")
        if (!rows.length) return alert("No pending items.")
        await ctx.ui.dialog.select({
          title,
          options: rows.map((row) => ({ value: row.id, title: `[${row.delivery}] ${preview(row)}` })),
        })
      } catch {
        if (current()) return alert("Could not load pending items.")
      }
    }

    ctx.keymap.layer(() => ({
      commands: [
        {
          id: "queue.list",
          title: "List pending inbox items",
          group: "Session",
          palette: true,
          slash: { name: "queue" },
          run,
        },
      ],
    }))
    return () => {
      generation++
    }
  },
}

function preview(row) {
  if (row.type !== "user" && row.type !== "synthetic") return row.type
  const text = row.payload.text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim()
  if (!text) return row.type
  const chars = Array.from(text.slice(0, 201))
  return chars.length > 100 ? chars.slice(0, 97).join("") + "..." : text
}
