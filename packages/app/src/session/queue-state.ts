import { batch, createSignal } from "solid-js"
import { Match, Schema } from "effect"
import type { SessionQueueSnapshot } from "@opencode/client/promise"
import { SessionQueue } from "@opencode/schema/session-queue"
import type { ServerApi } from "@/runtime/server/api"

export type QueueScope = Parameters<ServerApi["experimental"]["queue"]["snapshot"]>[0]

export function inboxOwnership(messageID: string, receiptOwned: boolean) {
  if (receiptOwned) return "strict"
  // Generated native IDs use Identifier.ascending. A msg_queue_<sha256> ID, like any other
  // custom ID, could have been supplied to Inbox by a caller; only a receipt proves ownership.

  if (/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(messageID)) return "native"

  return "unknown"
}

export function pendingQueue(snapshot: SessionQueue.Snapshot, delivery: SessionQueue.Delivery) {
  return snapshot.items
    .filter((item) => item.state === "pending" && item.delivery === delivery)
    .sort((a, b) => a.position - b.position)
}

export function queuePreview(payload: SessionQueue.Payload) {
  const text = Match.value(payload).pipe(
    Match.discriminatorsExhaustive("kind")({
      compact: () => "/compact",
      shell: (item) => `!${item.command}`,
      command: (item) => `/${item.command} ${item.arguments}`,
      prompt: (item) =>
        [
          item.text,
          ...(item.agents?.map((agent) => `@${agent.name}`) ?? []),
          ...(item.subtasks?.map((task) => task.prompt) ?? []),
        ]
          .filter(Boolean)
          .join(" "),
    }),
  )

  const files =
    "files" in payload
      ? payload.files
          ?.map((file) => file.name ?? (file.uri.startsWith("data:") ? file.uri.slice(5).split(";")[0] : "file"))
          .join(" ")
      : ""

  const preview = [text, files].filter(Boolean).join(" ").replace(/\s+/g, " ").trim()

  return preview.length > 80 ? `${preview.slice(0, 77)}...` : preview
}

export function queueSnapshot(
  value: Partial<SessionQueueSnapshot> | SessionQueue.Snapshot,
  scope: QueueScope,
  minimumRevision = 0,
) {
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
  failed: (cause: unknown) => void
}) {
  let disposed = false
  let observed = -1
  let current: SessionQueue.Snapshot | undefined
  let pending: Promise<SessionQueue.Snapshot | undefined> | undefined
  let dirty = false
  const [authoritative, setAuthoritative] = createSignal<SessionQueue.Snapshot>()
  const minimumRevision = () => Math.max(observed, current?.revision ?? -1)

  const accept = (snapshot: SessionQueue.Snapshot) => {
    if (disposed || snapshot.revision < minimumRevision()) return
    current = snapshot
    batch(() => {
      input.changed(snapshot)
      setAuthoritative(snapshot)
    })
  }

  const refresh = (): Promise<SessionQueue.Snapshot | undefined> => {
    dirty = true

    if (pending) return pending
    pending = (async () => {
      while (dirty && !disposed) {
        dirty = false
        const snapshot = queueSnapshot(await input.api.snapshot(input.scope), input.scope)
        // Never answer an ownership check with an older response or with the retained display snapshot.

        if (snapshot.revision < minimumRevision()) {
          setAuthoritative(undefined)

          if (dirty) continue
          throw new Error("Queue snapshot has not reached the known revision; refresh again")
        }

        accept(snapshot)
      }

      return disposed ? undefined : authoritative()
    })()
      .catch((error) => {
        if (!disposed) {
          setAuthoritative(undefined)
          input.failed(error)
        }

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
    accept: (value: SessionQueueSnapshot | SessionQueue.Snapshot, minimumRevision?: number) =>
      accept(queueSnapshot(value, input.scope, minimumRevision)),
    observe(revision: number) {
      if (revision <= observed || revision <= (current?.revision ?? -1)) return
      observed = revision
      setAuthoritative(undefined)
      void refresh().catch(() => undefined)
    },
    current: () => current,
    authoritative,
    dispose: () => {
      disposed = true
      setAuthoritative(undefined)
    },
  }
}
