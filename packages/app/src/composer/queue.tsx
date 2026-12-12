import { createComponent } from "solid-js"
import { Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import type { QueueCommand } from "@opencode/schema/queue-command"
import { SessionMessage } from "@opencode/schema/session-message"
import { checksum } from "@opencode/util/encode"
import { useDialog } from "@opencode/ui/context/dialog"
import { useServerSDK } from "@/runtime/server/client"
import { useData } from "@/runtime/server/current"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import { DialogQueue } from "@/session/dialog-queue"
import { pendingQueue, queuePreview, queueSnapshot } from "@/session/queue-state"
import type { ComposerAdapter, ComposerSelection, ComposerSession } from "./adapter"
import { queueWirePayload } from "./queue-payload"
import { useLocation } from "@solidjs/router"
import { sessionHref } from "@/shell/routes/session"
import { ServerConnection } from "@/runtime/server/registry"

export function createComposerQueue(adapter: ComposerAdapter) {
  const server = useServerSDK()
  const data = useData()
  const language = useLanguage()
  const dialog = useDialog()
  const location = useLocation()

  const actions = (session: ComposerSession) => [
    {
      label: language.t("queue.title"),
      onClick: () => {
        if (
          location.pathname !== sessionHref(ServerConnection.key(server.server), session.id) ||
          data.session.get(session.id)?.location.directory !== session.directory
        ) {
          showToast({ title: language.t("queue.originChanged") })

          return
        }

        dialog.show(() => createComponent(DialogQueue, { sessionID: session.id }))
      },
    },
  ]

  const scope = (session: ComposerSession) => {
    const info = data.session.get(session.id)

    if (!info || info.location.directory !== session.directory) throw new Error(language.t("queue.required"))

    return { sessionID: session.id, projectID: info.projectID, directory: session.directory }
  }

  return {
    async admit(
      session: ComposerSession,
      payload: SessionQueue.Payload,
      front: boolean,
      selection?: ComposerSelection["inline"],
    ) {
      const target = scope(session)
      const key = JSON.stringify([server.scope, target, payload, front, ...(selection ? [selection] : [])])
      const fingerprint = `${key.length}:${checksum(key)}`
      const previous = adapter.state.queueRetry.current()
      const receipt = previous?.fingerprint === fingerprint ? previous.id : SessionMessage.ID.create()
      const id = `web-queue-${receipt}`
      adapter.state.queueRetry.set({ id: receipt, fingerprint })
      // A lost response must still be retryable after reload, before the server can admit it.
      await adapter.state.flush()

      const entry = Schema.decodeUnknownSync(SessionQueue.Entry)(
        await server.api.experimental.queue.submit({
          scope: target,
          input: { id, payload: queueWirePayload(payload), front, delivery: "queue", ...(selection && { selection }) },
        }),
      )

      if (entry.sessionID !== session.id || entry.id !== id) throw new Error(language.t("queue.failure"))

      if (adapter.state.queueRetry.current()?.id === receipt) adapter.state.queueRetry.set(undefined)
    },
    success: (session: ComposerSession) =>
      showToast({ title: language.t("queue.queued"), actions: actions(session), duration: 10000 }),
    async manage(intent: Exclude<QueueCommand.Result, { type: "enqueue" }>, session?: ComposerSession) {
      if (intent.type === "error") {
        showToast({ title: language.t("queue.invalid", { reason: intent.message }) })

        return false
      }

      if (!session) {
        showToast({ title: language.t("queue.required") })

        return false
      }

      const target = scope(session)

      if (intent.type === "manage") {
        dialog.show(() => createComponent(DialogQueue, { sessionID: session.id }))

        return true
      }

      let snapshot = queueSnapshot(await server.api.experimental.queue.snapshot(target), target)

      if (intent.type === "list") {
        const items = pendingQueue(snapshot, "queue")

        const description = [
          ...items.slice(0, 3).map((item, index) => `${index + 1}. ${queuePreview(item.payload)}`),
          ...(items.length > 3 ? [language.t("queue.overflow")] : !items.length ? [language.t("queue.empty")] : []),
        ].join("\n")

        showToast({
          title: language.plural("queue.count", items.length, { count: items.length }),
          description,
          actions: actions(session),
          duration: 10000,
        })

        return true
      }

      if (intent.type === "clear" && intent.indices.length) {
        const items = pendingQueue(snapshot, "queue")

        if (intent.indices.some((index) => index > items.length))
          throw new Error(language.t("queue.invalid", { reason: "indices" }))
        const ids = intent.indices.map((index) => items[index - 1].id)

        for (const id of ids)
          snapshot = queueSnapshot(
            await server.api.experimental.queue.update({
              scope: target,
              input: { revision: snapshot.revision, mutation: { action: "delete", id } },
            }),
            target,
            snapshot.revision,
          )

        return true
      }

      const response =
        intent.type === "start" || intent.type === "flush"
          ? await server.api.experimental.queue[intent.type === "start" ? "resume" : "flush"]({
              scope: target,
              revision: snapshot.revision,
            })
          : await server.api.experimental.queue.update({
              scope: target,
              input: {
                revision: snapshot.revision,
                mutation: intent.type === "stop" ? { action: "pause", paused: true } : { action: "clear" },
              },
            })

      queueSnapshot(response, target, snapshot.revision)

      return true
    },
  }
}
