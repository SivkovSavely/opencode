import { Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import type { ServerApi } from "@/runtime/server/api"

export type QueueScope = Parameters<ServerApi["experimental"]["queue"]["snapshot"]>[0]

export function pendingQueue(snapshot: SessionQueue.Snapshot, delivery: SessionQueue.Delivery) {
  return snapshot.items
    .filter((item) => item.state === "pending" && item.delivery === delivery)
    .sort((a, b) => a.position - b.position)
}

export function queuePreview(payload: SessionQueue.Payload) {
  const text =
    payload.kind === "compact"
      ? "/compact"
      : payload.kind === "shell"
        ? `!${payload.command}`
        : payload.kind === "command"
          ? `/${payload.command} ${payload.arguments}`
          : [
              payload.text,
              ...(payload.agents?.map((agent) => `@${agent.name}`) ?? []),
              ...(payload.subtasks?.map((task) => task.prompt) ?? []),
            ]
              .filter(Boolean)
              .join(" ")
  const files =
    "files" in payload
      ? payload.files
          ?.map((file) => file.name ?? (file.uri.startsWith("data:") ? file.uri.slice(5).split(";")[0] : "file"))
          .join(" ")
      : ""
  const preview = [text, files].filter(Boolean).join(" ").replace(/\s+/g, " ").trim()
  return preview.length > 80 ? `${preview.slice(0, 77)}...` : preview
}

export function queueSnapshot(value: unknown, scope: QueueScope, minimumRevision = 0) {
  const snapshot = Schema.decodeUnknownSync(SessionQueue.Snapshot)(value)
  if (snapshot.sessionID !== scope.sessionID || snapshot.items.some((item) => item.sessionID !== scope.sessionID))
    throw new Error("Queue response does not belong to this session")
  if (snapshot.revision < minimumRevision) throw new Error("Queue response predates the mutation revision")
  return snapshot
}

/** Serial reads coalesce invalidations, including an event arriving during the first read. */
export function createQueueProjection(input: {
  api: Pick<ServerApi["experimental"]["queue"], "snapshot">
  scope: QueueScope
  changed: (snapshot: SessionQueue.Snapshot) => void
  failed: (error: unknown) => void
}) {
  let disposed = false
  let observed = -1
  let current: SessionQueue.Snapshot | undefined
  let pending: Promise<SessionQueue.Snapshot | undefined> | undefined
  let dirty = false
  const accept = (snapshot: SessionQueue.Snapshot) => {
    if (disposed || snapshot.revision < Math.max(observed, current?.revision ?? -1)) return
    current = snapshot
    input.changed(snapshot)
  }
  const refresh = (): Promise<SessionQueue.Snapshot | undefined> => {
    dirty = true
    if (pending) return pending
    pending = (async () => {
      while (dirty && !disposed) {
        dirty = false
        const snapshot = queueSnapshot(await input.api.snapshot(input.scope), input.scope)
        accept(snapshot)
        // A newer event observed during this request needs another read, not a stale overwrite.
        if (snapshot.revision < observed && !dirty)
          throw new Error("Queue snapshot has not reached the observed revision; refresh again")
      }
      return current
    })()
      .catch((error) => {
        if (!disposed) input.failed(error)
        throw error
      })
      .finally(() => {
        pending = undefined
        if (dirty && !disposed) void refresh().catch(() => undefined)
      })
    return pending
  }
  return {
    refresh,
    accept: (value: unknown, minimumRevision?: number) => accept(queueSnapshot(value, input.scope, minimumRevision)),
    observe(revision: number) {
      if (revision <= observed || revision <= (current?.revision ?? -1)) return
      observed = revision
      void refresh().catch(() => undefined)
    },
    current: () => current,
    dispose: () => {
      disposed = true
    },
  }
}
