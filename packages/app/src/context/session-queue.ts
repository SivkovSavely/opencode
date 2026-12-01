import { createMemo, createEffect, onCleanup, type Accessor } from "solid-js"
import { createQuery, useQueryClient } from "@tanstack/solid-query"
import { Schema } from "effect"
import { SessionQueueV1 } from "@opencode-ai/schema/v1/session-queue"
import { useSDK } from "./sdk"
import { useServerSDK } from "./server-sdk"
import { useServerSync } from "./server-sync"
import { useLanguage } from "./language"
import { queueCount, pendingSteers } from "@/utils/session-queue"

export function useSessionQueue(sessionID: Accessor<string | undefined>) {
  const sdk = useSDK()
  const server = useServerSDK()
  const sync = useServerSync()
  const cache = useQueryClient()
  const language = useLanguage()
  const key = () => ["session-queue", sdk().scope, sdk().directory, sessionID()] as const
  const query = createQuery(() => {
    const source = sdk()
    const id = sessionID()
    return {
      queryKey: key(),
      enabled: !!id,
      retry: false,
      throwOnError: false,
      refetchOnMount: "always",
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
      queryFn: async () => {
        const snapshot = Schema.decodeUnknownSync(SessionQueueV1.Snapshot)(
          (await source.client.session.queueList({ sessionID: id!, directory: source.directory })).data,
        )
        const current = cache.getQueryData<SessionQueueV1.Snapshot>([
          "session-queue",
          source.scope,
          source.directory,
          id,
        ])
        return current && current.revision > snapshot.revision ? current : snapshot
      },
    }
  })
  // Queue availability must not suspend the transcript or its composer.
  const snapshot = () => (query.isFetched ? query.data : undefined)
  createEffect(() => {
    const id = sessionID()
    const directory = sdk().directory
    const queryKey = key()
    onCleanup(
      server().event.listen((event) => {
        const type: string = event.details.type
        if (type === "server.connected" || type === "global.disposed") {
          void cache.invalidateQueries({ queryKey })
          return
        }
        if (event.name !== directory || type !== "session.queue.changed") return
        const properties = event.details.properties
        if (!("sessionID" in properties) || properties.sessionID !== id) return
        const revision = "revision" in properties && typeof properties.revision === "number" ? properties.revision : 0
        if ((cache.getQueryData<SessionQueueV1.Snapshot>(queryKey)?.revision ?? -1) >= revision) return
        void cache.invalidateQueries({ queryKey }).then(() => {
          // An event can race the initial request, which TanStack joins instead of restarting.
          const current = cache.getQueryData<SessionQueueV1.Snapshot>(queryKey)
          if (current && current.revision < revision) void cache.invalidateQueries({ queryKey })
        })
      }),
    )
  })
  const update = async (mutation: SessionQueueV1.Mutation) => {
    const queryKey = key()
    const source = sdk()
    const current = snapshot()
    if (!current) throw new Error(language.t("common.requestFailed"))
    const timeline = sync().session
    const sessionID = current.sessionID
    const previous =
      mutation.action === "convert" || mutation.action === "delete"
        ? current.items.find((item) => item.id === mutation.id && item.delivery === "steer")?.messageID
        : undefined
    try {
      const result = await source.client.session.queueUpdate({
        sessionID: current.sessionID,
        directory: source.directory,
        revision: current.revision,
        mutation: mutation.action === "reorder" ? { ...mutation, ids: [...mutation.ids] } : mutation,
      })
      const next = Schema.decodeUnknownSync(SessionQueueV1.Snapshot)(result.data)
      cache.setQueryData<SessionQueueV1.Snapshot>(queryKey, (current) =>
        current && current.revision > next.revision ? current : next,
      )
      if (mutation.action !== "convert" && mutation.action !== "delete") return
      const entry = () =>
        cache.getQueryData<SessionQueueV1.Snapshot>(queryKey)?.items.find((item) => item.id === mutation.id)
      if (previous && entry()?.messageID !== previous) {
        timeline.apply({ type: "message.removed", properties: { sessionID, messageID: previous } })
      }
      if (mutation.action !== "convert" || mutation.delivery !== "steer") return
      const messageID = next.items.find((item) => item.id === mutation.id && item.delivery === "steer")?.messageID
      const admitted = () =>
        timeline.data.session_message[sessionID]?.some((item) => item.id === messageID && item.type === "user")
      if (messageID && admitted()) return
      // The queue payload predates materialization. Use the persisted user, not the saved selector or payload.
      if (!messageID || (await source.protocol) === "v2") {
        await timeline.sync(sessionID, { force: true }).catch(() => {})
        return
      }
      const message = (
        await source.client.session
          .message({ sessionID, messageID, directory: source.directory })
          .catch(() => undefined)
      )?.data
      // A newer conversion or SSE admission may have won while the read was in flight.
      if (
        entry()?.messageID !== messageID ||
        admitted() ||
        message?.info.role !== "user" ||
        message.info.id !== messageID ||
        message.info.sessionID !== sessionID
      )
        return
      timeline.confirmLegacyUser(message)
    } finally {
      // Also reconcile a CAS conflict. Never retry a state-changing operation automatically.
      void cache.invalidateQueries({ queryKey })
    }
  }
  return {
    query,
    snapshot,
    update,
    count: createMemo(() => queueCount(snapshot())),
    pending: createMemo(() => pendingSteers(snapshot())),
  }
}
