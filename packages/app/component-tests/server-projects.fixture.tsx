import { createComponent, createRoot } from "solid-js"
import { ServersProvider, ServerConnection, useServers } from "../src/runtime/server/registry"
import { LanguageProvider } from "../src/runtime/i18n/language"
import { flushPersisted } from "../src/runtime/persistence/persist"
import { PlatformProvider } from "../src/runtime/platform/platform"

export function exerciseProjectOwner(initialized: boolean) {
  const key = ServerConnection.Key.make(`https://owner-${initialized}.example`)
  const app = createRoot((dispose) => {
    const context: { servers?: ReturnType<typeof useServers> } = {}
    createComponent(PlatformProvider, {
      value: { platform: "web", openExternal() {}, restart: async () => undefined, notify: async () => undefined },
      get children() {
        return createComponent(LanguageProvider, {
          locale: "en",
          get children() {
            return createComponent(ServersProvider, {
              servers: [],
              get children() {
                context.servers = useServers()
                return undefined
              },
            })
          },
        })
      },
    })
    if (!context.servers) throw new Error("Server provider did not initialize")
    return { servers: context.servers, dispose }
  })
  try {
    const first = createRoot((dispose) => {
      try {
        const projects = app.servers.projects.forServer(key)
        if (initialized) projects.migrated(1)
        return projects
      } finally {
        dispose()
      }
    })
    const result = createRoot((dispose) => {
      try {
        const projects = app.servers.projects.forServer(key)
        projects.markMigrated(1)
        flushPersisted()
        const acknowledged = projects.migrated(1)
        projects.markMigrated(2)
        return { same: first === projects, acknowledged }
      } finally {
        dispose()
      }
    })
    flushPersisted()
    return { ...result, later: app.servers.projects.forServer(key).migrated(2) }
  } finally {
    app.dispose()
  }
}
