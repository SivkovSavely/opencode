import { createEffect, createSignal } from "solid-js"
import { queueRows, queuePreview, type QueueController } from "./controller"

export function createQueueDialog(queue: QueueController, sessionID: string) {
  const [selected, setSelected] = createSignal<string>()
  const [confirmation, setConfirmation] = createSignal<{
    ids: string[]
    preview: string
    delivery?: "queue"
    origin: number
  }>()
  const rows = () => queueRows(queue.data.snapshots[sessionID])
  const current = () => rows().find((item) => item.id === selected()) ?? rows()[0]
  const busy = () => Boolean(queue.data.busy[sessionID] || queue.data.loading[sessionID])
  createEffect(() => {
    if (!rows().some((item) => item.id === selected())) setSelected(rows()[0]?.id)
  })
  return {
    rows,
    current,
    confirmation,
    busy,
    cancelConfirmation() {
      setConfirmation(undefined)
    },
    select(id: string) {
      if (confirmation()) {
        setConfirmation(undefined)
        return
      }
      setSelected(id)
    },
    key(event: {
      name: string
      shift?: boolean
      ctrl?: boolean
      meta?: boolean
      super?: boolean
      option?: boolean
      hyper?: boolean
    }) {
      const confirm = confirmation()
      if (confirm) {
        setConfirmation(undefined)
        if (
          confirm.origin === queue.origin() &&
          event.name.toLowerCase() === "y" &&
          !event.ctrl &&
          !event.meta &&
          !event.super &&
          !event.option &&
          !event.hyper &&
          !busy()
        )
          void queue.remove(sessionID, confirm.ids, confirm.delivery)
        return true
      }
      const name = event.name.toLowerCase()
      if (event.ctrl || event.meta || event.super || event.option || event.hyper) return false
      if (!["up", "down", "s", "p", "delete", "backspace", "c"].includes(name)) return false
      if (busy()) return true
      const item = current()
      if ((name === "up" || name === "down") && !event.shift) {
        const index = rows().findIndex((row) => row.id === item?.id)
        setSelected(rows()[Math.max(0, Math.min(rows().length - 1, index + (name === "up" ? -1 : 1)))]?.id)
        return true
      }
      if (name === "p") {
        const snapshot = queue.data.snapshots[sessionID]
        if (snapshot)
          void queue.update(sessionID, { action: "pause", paused: snapshot.blocked ? false : !snapshot.paused })
        return true
      }
      if (name === "c") {
        const ids = queue.pending(sessionID, "queue").map((row) => row.id)
        if (ids.length)
          setConfirmation({
            ids,
            delivery: "queue",
            preview: `Clear ${ids.length} reviewed queued entries (not steering)`,
            origin: queue.origin(),
          })
        return true
      }
      if (!item || item.state !== "pending") return true
      if (name === "delete" || name === "backspace")
        setConfirmation({ ids: [item.id], preview: queuePreview(item.payload), origin: queue.origin() })
      if (name === "s")
        void queue.update(sessionID, {
          action: "convert",
          id: item.id,
          delivery: item.delivery === "steer" ? "queue" : "steer",
        })
      if ((name === "up" || name === "down") && event.shift) {
        const group = rows().filter((row) => row.delivery === item.delivery)
        const other = group[group.findIndex((row) => row.id === item.id) + (name === "up" ? -1 : 1)]
        if (!other || other.state !== "pending") return true
        const ids = group.filter((row) => row.state === "pending").map((row) => row.id)
        void queue.update(sessionID, {
          action: "reorder",
          delivery: item.delivery,
          ids: ids.map((id) => (id === item.id ? other.id : id === other.id ? item.id : id)),
        })
      }
      return true
    },
  }
}
