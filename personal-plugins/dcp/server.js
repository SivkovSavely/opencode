import { readSnapshot } from "./reader.js"
import { Definition } from "./rpc.js"

export default {
  id: "dcp",
  async setup(ctx) {
    const { directory, workspaceID } = ctx.location
    async function matches(sessionID) {
      const row = await ctx.session.get({ sessionID })
      return row?.id === sessionID && row.location.directory === directory && row.location.workspaceID === workspaceID
    }

    const registration = await ctx.rpc.register(Definition, {
      async get({ sessionID }) {
        const unavailable = { sessionID, state: "unavailable" }
        try {
          if (!(await matches(sessionID))) return unavailable
          const snapshot = await readSnapshot(sessionID)
          return (await matches(sessionID)) ? snapshot : unavailable
        } catch {
          return unavailable
        }
      },
    })
    return () => registration.dispose()
  },
}
