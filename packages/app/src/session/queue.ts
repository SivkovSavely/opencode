import { createEffect, onCleanup, type Accessor } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Predicate } from "effect"
import type { SessionQueue } from "@opencode/schema/session-queue"
import { useData } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { createQueueProjection, type QueueScope } from "./queue-state"
import { importQueueFollowups } from "./queue-import"
import { Persist } from "@/runtime/persistence/storage"
import { usePlatform } from "@/runtime/platform/platform"
import { ServerScope } from "@/runtime/server/scope"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"

const imports = new Map<string, Promise<void>>()

export function createDurableQueue(id: string | Accessor<string | undefined>) {
  const server = useServerSDK()
  const data = useData()
  const platform = usePlatform()
  const language = useLanguage()

  const [state, setState] = createStore<{
    snapshot?: SessionQueue.Snapshot
    error?: unknown
    mutationError?: unknown
    busy: boolean
  }>({ busy: false })

  let projection: ReturnType<typeof createQueueProjection> | undefined
  let scope: QueueScope | undefined
  const owned = new Set<string>()
  createEffect(() => {
    const sessionID = Predicate.isString(id) ? id : id()
    scope = undefined
    projection = undefined
    owned.clear()
    setState({ snapshot: undefined, error: undefined, mutationError: undefined, busy: false })

    if (!sessionID) return
    const session = data.session.get(sessionID)

    if (!session) return
    scope = { sessionID, projectID: session.projectID, directory: session.location.directory }

    const current = createQueueProjection({
      api: server.api.experimental.queue,
      scope,
      changed: (snapshot) => {
        snapshot.items.forEach((item) => {
          if (item.messageID) owned.add(item.messageID)
        })
        setState("snapshot", reconcile(snapshot, { key: "id" }))
        setState("error", undefined)
      },
      failed: (error) => setState("error", () => error),
    })

    projection = current
    const target = scope
    const legacy = Persist.serverWorkspace(server.scope, target.directory, "followup")

    const migrate = () => {
      const key = `${server.scope}\n${target.directory}\n${sessionID}`

      const run = async () => {
        const sources = [
          ...(platform.draftStore ? [{ source: platform.draftStore, key: `${legacy.storage}:${legacy.key}` }] : []),
          ...[legacy.storage, ...(legacy.workspaceStorageAliases ?? [])].map((name) => ({
            source: platform.storage?.(name) ?? {
              getItem: (key: string) => localStorage.getItem(`${name}:${key}`),
              setItem: (key: string, value: string) => localStorage.setItem(`${name}:${key}`, value),
              removeItem: (key: string) => localStorage.removeItem(`${name}:${key}`),
            },
            key: legacy.key,
          })),
          ...(server.scope === ServerScope.local
            ? [{ source: platform.storage?.("default.dat") ?? localStorage, key: "followup.v1" }]
            : []),
        ]

        for (const source of sources) {
          await importQueueFollowups({ api: server.api, scope: target, ...source })
        }
        // A failed projection read is not a failed import (including on servers without this endpoint).

        await current.refresh().catch(() => undefined)
      }

      const pending = imports.get(key) ?? run().finally(() => imports.delete(key))
      imports.set(key, pending)
      void pending.catch(() =>
        showToast({
          title: language.t("queue.importFailed"),
          duration: Infinity,
          actions: [{ label: language.t("queue.retry"), onClick: migrate }],
        }),
      )
    }

    migrate()

    const unsubscribe = server.event.location(scope.directory).on("session.queue.changed", (event) => {
      if (event.data.sessionID === sessionID) current.observe(event.data.revision)
    })

    createEffect(() => {
      server.connection.status()
      server.connection.attempt()
      void current.refresh().catch(() => undefined)
    })
    onCleanup(() => {
      unsubscribe()
      current.dispose()

      if (projection === current) projection = undefined
    })
  })

  return {
    state,
    owns: (sessionID: string, messageID: string) => state.snapshot?.sessionID === sessionID && owned.has(messageID),
    authoritative: () => projection?.authoritative(),
    refresh: () => projection?.refresh(),
    async mutate(mutation: SessionQueue.Mutation | "resume" | "flush", revision = state.snapshot?.revision) {
      if (state.busy || !scope || revision === undefined || !projection) return false
      const owner = projection
      const target = scope
      setState({ busy: true, error: undefined, mutationError: undefined })

      try {
        const response =
          mutation === "resume" || mutation === "flush"
            ? await server.api.experimental.queue[mutation]({ scope: target, revision })
            : await server.api.experimental.queue.update({ scope: target, input: { revision, mutation } })

        owner.accept(response, revision)

        return true
      } catch (error) {
        if (projection === owner) setState("mutationError", () => error)

        return false
      } finally {
        if (projection === owner) setState("busy", false)
        void owner.refresh().catch(() => undefined)
      }
    },
  }
}
