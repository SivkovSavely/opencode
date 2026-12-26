import { createMemo, createRoot } from "solid-js"

export default {
  id: "queue",
  setup(ctx) {
    let generation = 0
    const title = "Pending inbox"
    const alert = (message) => ctx.ui.dialog.alert({ title, message })
    // The router reuses its store. Each visit needs its own identity, even A -> B -> A.
    const { visit, dispose } = createRoot((dispose) => {
      const visit = createMemo(() => {
        const route = ctx.ui.router.current()
        if (route.type === "session") return { sessionID: route.sessionID }
      })
      return { visit, dispose }
    })

    async function run(manage) {
      const request = ++generation
      const origin = visit()
      const sessionID = origin?.sessionID
      if (!sessionID) return alert("Open a session first.")
      const current = () => request === generation && visit() === origin
      const inbox = ctx.client.session.inbox
      async function list() {
        const rows = await inbox.list({ sessionID })
        if (rows.some((row) => row.sessionID !== sessionID)) throw Error("Session mismatch")
        if (!manage) return rows
        if (new Set(rows.map((row) => row.id)).size !== rows.length) throw Error("Duplicate ID")
        return rows.filter((row) => row.type === "user")
      }
      let notice = ""
      try {
        const rows = await list()
        if (!current()) return
        const show = (items) => ctx.ui.dialog.select({
          title: notice + (manage ? "Pending user prompts" : title),
          options: items.map((row) => ({ value: row.id, title: `[${row.delivery}] ${preview(row)}` })),
        })
        if (!manage) return rows.length ? await show(rows) : alert("No pending items.")
        if (!rows.length) return alert("No pending user prompts.")
        const inboxID = await show(rows)
        if (!current() || !inboxID) return
        const row = rows.find((item) => item.id === inboxID)
        if (!row) return
        const snapshot = JSON.stringify(row)
        const delivery = row.delivery === "queue" ? "steer" : "queue"
        const action = await ctx.ui.dialog.select({
          title: `[${row.delivery}] ${preview(row)}`,
          options: [
            { value: delivery, title: delivery === "steer" ? "Steer (may wake session)" : "Queue" },
            { value: "cancel", title: "Cancel pending prompt" },
          ],
        })
        if (!current() || (action !== delivery && action !== "cancel")) return
        if (action === "cancel") {
          const confirmed = await ctx.ui.dialog.confirm({ title: "Cancel pending prompt?", message: preview(row) })
          if (!current() || confirmed !== true) return
        }
        const fresh = await list()
        if (!current()) return
        if (JSON.stringify(fresh.find((item) => item.id === inboxID)) !== snapshot) {
          return alert("Prompt changed or no longer pending. Reopen /queues.")
        }
        try {
          if (action === "cancel") await inbox.cancel({ sessionID, inboxID })
          else await inbox.update({ sessionID, inboxID, delivery })
        } catch {
          notice = "Outcome unknown. "
        }
        if (!current()) return
        const updated = await list()
        if (!current()) return
        if (!updated.length) return alert(notice + "No pending user prompts.")
        await show(updated)
      } catch {
        if (current()) return alert(notice + "Could not load pending items.")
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
          run: () => run(false),
        },
        {
          id: "queue.manage",
          title: "Manage pending user prompts",
          group: "Session",
          palette: true,
          slash: { name: "queues" },
          run: () => run(true),
        },
      ],
    }))
    return () => {
      generation++
      dispose()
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
