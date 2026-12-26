export default {
  id: "server-version",
  setup(ctx) {
    let generation = 0

    async function run() {
      const request = ++generation
      const alert = (message) => {
        if (request === generation) return ctx.ui.dialog.alert({ title: "Server version", message })
      }
      try {
        const info = await ctx.client.server.info()
        const revision = info.revision?.trim() || "unavailable"
        return alert(`Version: ${info.version}\nPID: ${info.pid}\nRevision: ${revision}`)
      } catch {
        return alert("Could not load server information.")
      }
    }

    ctx.keymap.layer(() => ({
      commands: [
        {
          id: "server-version.show",
          title: "Show connected server version",
          group: "Server",
          palette: true,
          slash: { name: "server-version" },
          run,
        },
      ],
    }))
    return () => {
      generation++
    }
  },
}
