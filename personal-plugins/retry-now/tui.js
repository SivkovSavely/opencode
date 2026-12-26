import { Definition } from "./rpc.js"

export default {
  id: Definition.id,
  setup(ctx) {
    let active = true
    let generation = 0
    const notify = message => ctx.ui.toast.show({ message })

    function latest(sessionID) {
      const message = ctx.data.session.message.list(sessionID).at(-1)
      if (message?.type !== "assistant") return
      const retry = message.retry
      if (!Number.isSafeInteger(retry?.attempt) || retry.attempt < 1) return
      if (!Number.isSafeInteger(retry.at) || retry.at < 0) return
      return { id: message.id, attempt: retry.attempt, at: retry.at }
    }

    async function run() {
      if (!active) return
      const request = ++generation
      const route = ctx.ui.router.current()
      if (route.type !== "session" || !route.sessionID) return notify("Open a session first.")
      const sessionID = route.sessionID
      const location = { ...ctx.location }
      if (!location.directory) return notify("Session location unavailable.")
      const retry = latest(sessionID)
      if (!retry) return notify("No active retry delay.")

      async function release() {
        const input = { sessionID, attempt: retry.attempt, at: retry.at }
        return ctx.client.rpc(Definition).release(input, { location })
      }
      const result = await release().catch(() => undefined)
      if (!active || request !== generation) return
      const now = ctx.ui.router.current()
      if (now.type !== "session" || now.sessionID !== sessionID) return
      if (ctx.location?.directory !== location.directory || ctx.location.workspaceID !== location.workspaceID) return
      const current = latest(sessionID)
      if (!current || current.id !== retry.id || current.attempt !== retry.attempt || current.at !== retry.at) return
      if (result?.accepted === true) return notify("Retry delay released.")
      if (result?.accepted === false) return notify("Retry delay is no longer active.")
      notify("Retry now unavailable.")
    }

    ctx.keymap.layer(() => ({
      commands: [{ id: "retry-now.release", title: "Retry now", group: "Session", palette: true,
        slash: { name: "retry-now" }, run }],
    }))
    return () => { active = false }
  },
}
