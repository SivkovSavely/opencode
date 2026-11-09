import { Schema } from "effect"
import { createStore } from "solid-js/store"
import { SessionQueue } from "@opencode/schema/session-queue"
import { errorMessage } from "../util/error"
import { Buffer } from "node:buffer"

export type QueueAPI = {
  list(sessionID: string): Promise<unknown>
  submit(sessionID: string, input: SessionQueue.Submit): Promise<unknown>
  update(sessionID: string, input: SessionQueue.Update): Promise<unknown>
  flush(sessionID: string, revision: number): Promise<unknown>
}

export function createQueueController(api: QueueAPI) {
  const [data, setData] = createStore<{
    snapshots: Record<string, SessionQueue.Snapshot | undefined>
    busy: Record<string, boolean | undefined>
    loading: Record<string, boolean | undefined>
    errors: Record<string, string | undefined>
  }>({ snapshots: {}, busy: {}, loading: {}, errors: {} })
  const requests = new Map<string, Promise<SessionQueue.Snapshot>>()
  const dirty = new Set<string>()
  const owned = new Map<string, Set<string>>()
  let disposed = false
  let generation = 0

  function accept(sessionID: string, value: unknown, origin = generation) {
    if (disposed || origin !== generation) throw new Error("Queue owner changed or disposed")
    const snapshot = Schema.decodeUnknownSync(SessionQueue.Snapshot)(value)
    if (snapshot.sessionID !== sessionID || snapshot.items.some((item) => item.sessionID !== sessionID))
      throw new Error("Queue response belongs to another session")
    const previous = data.snapshots[sessionID]
    if (previous && previous.revision > snapshot.revision) return previous
    const messages = owned.get(sessionID) ?? new Set<string>()
    snapshot.items.forEach((item) => {
      if (item.messageID) messages.add(item.messageID)
    })
    owned.set(sessionID, messages)
    setData("snapshots", sessionID, snapshot)
    return snapshot
  }

  function refresh(sessionID: string): Promise<SessionQueue.Snapshot> {
    if (disposed) return Promise.reject(new Error("Queue owner disposed"))
    const origin = generation
    const existing = requests.get(sessionID)
    if (existing) return existing
    setData("loading", sessionID, true)
    const request = (async () => {
      let snapshot: SessionQueue.Snapshot
      do {
        dirty.delete(sessionID)
        snapshot = accept(sessionID, await api.list(sessionID), origin)
      } while (dirty.has(sessionID) && !disposed)
      return snapshot
    })()
      .catch((error) => {
        if (!disposed && origin === generation) setData("errors", sessionID, errorMessage(error))
        throw error
      })
      .finally(() => {
        if (requests.get(sessionID) === request) requests.delete(sessionID)
        if (!disposed && origin === generation) setData("loading", sessionID, false)
      })
    requests.set(sessionID, request)
    return request
  }

  async function mutate(sessionID: string, run: () => Promise<unknown>, admissionID?: string) {
    if (disposed || data.busy[sessionID]) return false
    const origin = generation
    setData("busy", sessionID, true)
    setData("errors", sessionID, undefined)
    try {
      const response = await run()
      if (admissionID !== undefined) {
        if (disposed || origin !== generation) throw new Error("Queue owner changed or disposed")
        const entry = Schema.decodeUnknownSync(SessionQueue.Entry)(response)
        if (entry.sessionID !== sessionID || entry.id !== admissionID)
          throw new Error("Queue receipt belongs to another session or admission")
        // A receipt acknowledges admission, not active membership or a snapshot revision.
        dirty.add(sessionID)
        await refresh(sessionID).catch(() => undefined)
        if (disposed || origin !== generation) throw new Error("Queue owner changed or disposed")
        return true
      }
      accept(sessionID, response, origin)
      return true
    } catch (error) {
      if (!disposed && origin === generation) {
        await refresh(sessionID).catch(() => undefined)
        if (!disposed && origin === generation) setData("errors", sessionID, errorMessage(error))
      }
      return false
    } finally {
      if (!disposed && origin === generation) setData("busy", sessionID, false)
    }
  }

  const result = {
    data,
    refresh,
    origin: () => generation,
    owns(sessionID: string, messageID: string) {
      data.snapshots[sessionID]
      return owned.get(sessionID)?.has(messageID) ?? false
    },
    changed(sessionID: string, revision: number) {
      if (disposed || (!(sessionID in data.snapshots) && !requests.has(sessionID))) return
      if (revision <= (data.snapshots[sessionID]?.revision ?? -1)) return
      dirty.add(sessionID)
      void refresh(sessionID).catch(() => undefined)
    },
    reconnect() {
      for (const sessionID of new Set([...Object.keys(data.snapshots), ...requests.keys()])) {
        dirty.add(sessionID)
        void refresh(sessionID).catch(() => undefined)
      }
    },
    reset() {
      if (disposed) return
      const sessions = new Set([...Object.keys(data.snapshots), ...requests.keys()])
      generation++
      dirty.clear()
      requests.clear()
      owned.clear()
      setData({ snapshots: {}, busy: {}, loading: {}, errors: {} })
      sessions.forEach((sessionID) => {
        void refresh(sessionID).catch(() => undefined)
      })
    },
    dispose() {
      disposed = true
      dirty.clear()
    },
    pending(sessionID: string, delivery?: SessionQueue.Delivery) {
      return queueRows(data.snapshots[sessionID]).filter(
        (item) => item.state === "pending" && (!delivery || item.delivery === delivery),
      )
    },
    steering(sessionID: string, messageID: string) {
      return result.pending(sessionID, "steer").some((item) => item.messageID === messageID)
    },
    submit(sessionID: string, input: SessionQueue.Submit) {
      return mutate(sessionID, () => api.submit(sessionID, input), input.id)
    },
    update(sessionID: string, mutation: SessionQueue.Mutation, delivery?: SessionQueue.Delivery) {
      const revision = data.snapshots[sessionID]?.revision
      return mutate(sessionID, async () => {
        const origin = generation
        const snapshot = await (requests.get(sessionID) ?? refresh(sessionID))
        if (disposed || origin !== generation) throw new Error("Queue owner changed or disposed")
        if (mutation.action === "reorder" && snapshot.revision !== revision)
          throw new Error("Queue changed before reorder; review the current order and try again")
        if (
          (mutation.action === "delete" || mutation.action === "convert") &&
          !snapshot.items.some(
            (item) => item.id === mutation.id && item.state === "pending" && (!delivery || item.delivery === delivery),
          )
        )
          throw new Error("Queue entry is no longer pending")
        return api.update(sessionID, { revision: snapshot.revision, mutation })
      })
    },
    flush(sessionID: string) {
      return mutate(sessionID, async () => {
        const origin = generation
        const snapshot = await refresh(sessionID)
        if (disposed || origin !== generation) throw new Error("Queue owner changed or disposed")
        return api.flush(sessionID, snapshot.revision)
      })
    },
    async remove(sessionID: string, ids: readonly string[], delivery?: SessionQueue.Delivery) {
      const origin = generation
      // Reviewed-set semantics: IDs are frozen before consent; arrivals are never cleared.
      for (const id of ids) {
        if (disposed || origin !== generation) return false
        if (!(await result.update(sessionID, { action: "delete", id }, delivery))) return false
      }
      return true
    },
  }
  return result
}

export type QueueController = ReturnType<typeof createQueueController>

export function queueRows(snapshot?: SessionQueue.Snapshot) {
  return (snapshot?.items ?? [])
    .filter(
      (item) =>
        ["pending", "claimed", "uncertain"].includes(item.state) ||
        item.effect === "uncertain" ||
        item.effect === "unconfirmed",
    )
    .toSorted(
      (a, b) =>
        Number(b.delivery === "steer") - Number(a.delivery === "steer") ||
        a.position - b.position ||
        Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)),
    )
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
              payload.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ""),
              ...(payload.agents?.map((item) => `@${item.name}`) ?? []),
              ...(payload.subtasks?.map((item) => item.description) ?? []),
            ].join(" ")
  const files =
    "files" in payload
      ? payload.files
          ?.map((file) => `[${file.name ?? (file.uri.startsWith("data:") ? file.uri.slice(5).split(";")[0] : "file")}]`)
          .join(" ")
      : ""
  return [text, files].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().slice(0, 160)
}
