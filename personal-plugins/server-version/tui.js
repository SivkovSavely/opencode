const buildInfo = {
  id: "experimental.buildInfo",
  methods: {
    get: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { revision: { type: "string" }, pid: { type: "number" } },
        required: ["revision", "pid"],
      },
    },
  },
  events: {},
}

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
        if (request !== generation) return
        const revision = await loadRevision(ctx, info.pid) ?? "unavailable"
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

async function loadRevision(ctx, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try {
    const build = await ctx.client.rpc?.(buildInfo).get({}, { location: ctx.location })
    if (build?.pid !== pid) return
    if (typeof build.revision === "string" && /^[0-9a-f]{40}$/.test(build.revision)) return build.revision
  } catch {
    // Build info is optional and may not be registered on this server.
  }
}
