import { Definition } from "./rpc.js"

export default {
  id: Definition.id,
  setup(ctx) {
    let active = true
    let generation = 0
    const notify = message => ctx.ui.toast.show({ message })

    async function run() {
      if (!active) return
      const request = ++generation
      const route = ctx.ui.router.current()
      if (route.type !== "session" || !route.sessionID) return notify("Open a session first.")
      const sessionID = route.sessionID
      const location = { ...ctx.location }
      if (!location.directory) return notify("Session location unavailable.")

      function current() {
        if (!active || request !== generation) return false
        const now = ctx.ui.router.current()
        return now.type === "session" && now.sessionID === sessionID &&
          ctx.location?.directory === location.directory && ctx.location.workspaceID === location.workspaceID
      }

      const users = () => ctx.data.session.message.list(sessionID).filter(m => m.type === "user")
      const messages = users()
      const rows = []
      try {
        const rpc = ctx.client.rpc(Definition)
        for (const [index, message] of messages.entries()) {
          if (!message.files?.length) continue
          const messageID = message.id
          const result = await rpc.list({ sessionID, messageID }, { location })
          if (!current()) return
          for (const { ordinal, identity, excluded } of result.attachments) {
            if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= message.files.length ||
              typeof identity !== "string" || !identity || typeof excluded !== "boolean") continue
            const title = `${excluded ? "Restore" : "Exclude"} attachment ${ordinal + 1} of user message ${index + 1}`
            rows.push({ title, messageID, ordinal, identity, excluded: !excluded })
          }
        }
        if (!rows.length) return notify("No attachments in loaded user messages.")
        const options = rows.map(({ title }, value) => ({ title, value }))
        const choice = await ctx.ui.dialog.select({ title: "Attachment context", options })
        if (!current() || !Number.isInteger(choice) || !rows[choice]) return
        const { messageID, ordinal, identity, excluded } = rows[choice]
        if (!users().some(m => m.id === messageID && m.files?.length > ordinal)) return
        const result = await rpc.set({ sessionID, messageID, ordinal, identity, excluded }, { location })
        if (!current()) return
        if (result?.ordinal !== ordinal || result.identity !== identity || result.excluded !== excluded) {
          return notify("Attachment update not confirmed.")
        }
        notify(excluded ? "Attachment excluded from future context." : "Attachment restored to future context.")
      } catch {
        if (current()) notify("Attachment context unavailable. Reopen to refresh.")
      }
    }

    ctx.keymap.layer(() => ({
      commands: [{ id: "attachment-context.toggle", title: "Attachment context", group: "Session", palette: true,
        slash: { name: "attachment-context" }, run }],
    }))
    return () => { active = false }
  },
}
