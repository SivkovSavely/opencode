import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { SessionInboxInfo, SessionInboxUser, SessionQueueSnapshot } from "@opencode/client/promise"
import { SessionMessage } from "@opencode/schema/session-message"
import { createMemoryComposerState } from "@/composer/state"
import { createQueueProjection } from "../queue-state"
import { createSessionQueue } from "./queue"

const sessionID = "ses_queue"

const scope = { sessionID, projectID: "proj_queue", directory: "/fixture" }

const prompt = (text: string, id: string = SessionMessage.ID.create()): SessionInboxUser => ({
  id,
  sessionID,
  time: { created: 1 },
  type: "user",
  delivery: "queue",
  payload: { text },
})

function fixture(initial: SessionInboxInfo[], snapshot?: () => Promise<SessionQueueSnapshot>) {
  return createRoot((dispose) => {
    const [items, setItems] = createSignal(initial)
    const [error, setError] = createSignal<unknown>()
    const draft = createMemoryComposerState()
    const notices: string[] = []
    const writes: string[] = []
    const receiptIDs = new Set<string>()
    const steer = Promise.withResolvers<void>()
    const [accepted, setAccepted] = createSignal<ReturnType<ReturnType<typeof createQueueProjection>["current"]>>()

    const projection =
      snapshot &&
      createQueueProjection({
        scope,
        api: { snapshot },
        changed: (value) => {
          value.items.forEach((item) => item.messageID && receiptIDs.add(item.messageID))
          setAccepted(value)
          setError(undefined)
        },
        failed: (error) => setError(() => error),
      })

    const queue = createSessionQueue({
      sessionID,
      durable: {
        state: {
          busy: false,
          get snapshot() {
            return accepted()
          },
          get error() {
            return error()
          },
        },
        owns: (target, id) => target === sessionID && receiptIDs.has(id),
        authoritative: () => projection?.authoritative(),
        refresh: () => projection?.refresh(),
      },
      session: {
        pending: {
          list: items,
          sync: async () => {},
          invalidate: () => {},
        },
        get: () => undefined,
        prompt: async ({ id, text, delivery, resume }) => {
          writes.push(`admit:${delivery}:${resume}:${text}`)
          const item = { ...prompt(text, id ?? undefined), delivery: delivery ?? "steer" }
          setItems((items) => [...items, item])

          return item
        },
      },
      inbox: {
        list: async () => items(),
        update: async ({ inboxID, delivery }) => {
          writes.push(`update:${delivery}:${inboxID}`)
          await steer.promise
          setItems((items) => items.map((item) => (item.id === inboxID ? { ...item, delivery } : item)))
        },
        cancel: async ({ inboxID }) => {
          writes.push(`cancel:${inboxID}`)
          setItems((items) => items.filter((item) => item.id !== inboxID))
        },
      },
      draft: draft.capture(),
      working: () => true,
      background: () => undefined,
      restoreFocus: () => {},
      directory: () => scope.directory,
      attachmentName: () => "attachment",
      notify: (key) => notices.push(key),
    })

    return { dispose, draft, items, notices, projection, queue, steer, writes }
  })
}

const settled = () => new Promise<void>((resolve) => setImmediate(resolve))

test("native controls work with no queue snapshot and serialize writes without duplicate prompts", async () => {
  const [steer, remove, undo, edit, last] = ["steer", "remove", "undo", "edit", "last"].map((text) => prompt(text))
  const strict = prompt("strict", "msg_queue_" + "a".repeat(64))
  const f = fixture([steer, remove, undo, edit, last, { ...strict, delivery: "steer" }])

  try {
    expect(f.queue.rows().map((row) => row.id)).toEqual([steer.id, remove.id, undo.id, edit.id, last.id])
    f.queue.steer(strict.id)
    f.queue.steer(steer.id)
    f.queue.remove(remove.id)
    await settled()
    expect(f.writes).toEqual([`update:steer:${steer.id}`])
    f.steer.resolve()
    await settled()
    expect(f.writes).toEqual([`update:steer:${steer.id}`, `cancel:${remove.id}`])

    f.queue.undo(undo.id)
    await settled()
    expect(f.draft.current()).toEqual([{ type: "text", content: "undo", start: 0, end: 4 }])
    expect(f.writes.at(-1)).toBe(`cancel:${undo.id}`)

    expect(f.queue.edit(edit.id)).toBe(true)
    f.draft.set([{ type: "text", content: "edited", start: 0, end: 6 }], 6)
    f.queue.confirmEdit("queue")
    await settled()
    expect(f.writes.slice(3)).toEqual([
      "admit:queue:false:edited",
      "admit:queue:false:last",
      `cancel:${last.id}`,
      `cancel:${edit.id}`,
    ])
    const rows = f.queue.rows()
    expect(rows.map((row) => row.text)).toEqual(["edited", "last"])

    f.queue.reorder([rows[1].id, rows[1].id])
    await settled()
    expect(f.writes).toHaveLength(7)
    f.queue.reorder([rows[1].id, rows[0].id])
    await settled()
    expect(f.writes.slice(7)).toEqual([
      "admit:queue:false:last",
      "admit:queue:false:edited",
      `cancel:${rows[0].id}`,
      `cancel:${rows[1].id}`,
    ])
    expect(f.queue.rows().map((row) => row.text)).toEqual(["last", "edited"])
    expect(f.items().filter((item) => item.delivery === "queue")).toHaveLength(2)
  } finally {
    f.dispose()
  }
})

test("a failed snapshot never authorizes an unclassified or receipt-owned Inbox mutation", async () => {
  const native = prompt("native")
  const associated = prompt("receipt-owned despite its ID shape")
  const strict = prompt("receipt-shaped and owned", "msg_queue_" + "b".repeat(64))
  const unknown = prompt("custom ID", "msg_custom")

  const snapshot = {
    sessionID,
    revision: 1,
    paused: false,
    blocked: false,
    items: [
      ...[associated, strict].map((item) => ({
        id: `receipt-${item.id}`,
        sessionID,
        messageID: item.id,
        delivery: "queue" as const,
        state: "pending" as const,
        position: 0,
        created: 0,
        payload: { kind: "prompt" as const, agent: "build", model: { providerID: "fake", id: "fake" }, text: "strict" },
      })),
    ],
  } satisfies SessionQueueSnapshot

  let reads = 0

  const f = fixture([native, associated, unknown, strict], async () => {
    if (++reads === 1) return snapshot
    throw new Error("Unavailable")
  })

  try {
    await f.projection?.refresh()
    expect(f.queue.rows().map((row) => row.id)).toEqual([native.id, unknown.id])
    f.queue.remove(unknown.id)
    await settled()
    expect(f.writes).toEqual([])
    expect(f.notices).toEqual(["common.requestFailed"])
    expect(f.queue.rows().map((row) => row.id)).toEqual([native.id])
    f.queue.remove(native.id)
    await settled()
    expect(f.writes).toEqual([`cancel:${native.id}`])
    expect(reads).toBe(2)
  } finally {
    f.projection?.dispose()
    f.dispose()
  }
})

test("a caller-supplied receipt-shaped Inbox ID needs a fresh same-session snapshot before native use", async () => {
  const native = prompt("generated ID")
  const custom = prompt("caller-supplied ID", SessionMessage.ID.make("msg_queue_" + "c".repeat(64)))
  const strict = prompt("receipt-owned ID", SessionMessage.ID.make("msg_queue_" + "d".repeat(64)))

  const snapshot = {
    sessionID,
    revision: 1,
    paused: false,
    blocked: false,
    items: [
      {
        id: "receipt",
        sessionID,
        messageID: strict.id,
        delivery: "queue",
        state: "pending",
        position: 0,
        created: 0,
        payload: { kind: "prompt", agent: "build", model: { providerID: "fake", id: "fake" }, text: "strict" },
      },
    ],
  } satisfies SessionQueueSnapshot

  let read = async (): Promise<SessionQueueSnapshot> => snapshot
  const f = fixture([native, custom, strict], () => read())
  const rows = () => f.queue.rows().map((row) => row.id)
  const projection = f.projection!

  try {
    expect(rows()).toEqual([native.id])
    f.queue.remove(custom.id)
    expect(f.writes).toEqual([])

    await projection.refresh()
    expect(rows()).toEqual([native.id, custom.id])

    read = async () => ({ ...snapshot, revision: 0, items: [] })
    f.queue.remove(custom.id)
    await settled()
    expect(f.writes).toEqual([])
    expect(rows()).toEqual([native.id])

    read = async () => ({ ...snapshot, items: [] })
    await projection.refresh()
    expect(rows()).toEqual([native.id, custom.id])

    const updated = Promise.withResolvers<SessionQueueSnapshot>()
    read = () => updated.promise
    projection.observe(2)
    expect(rows()).toEqual([native.id])
    updated.resolve({ ...snapshot, revision: 2, items: [] })
    await settled()
    expect(rows()).toEqual([native.id, custom.id])

    read = async () => ({ ...snapshot, sessionID: "ses_other", revision: 3, items: [] })
    f.queue.remove(custom.id)
    await settled()
    expect(f.writes).toEqual([])
    expect(rows()).toEqual([native.id])

    read = async () => ({ ...snapshot, revision: 2, items: [] })
    await projection.refresh()
    f.queue.remove(strict.id)
    f.queue.remove(custom.id)
    await settled()
    expect(f.writes).toEqual([`cancel:${custom.id}`])
    expect(rows()).toEqual([native.id])
  } finally {
    projection.dispose()
    f.dispose()
  }
})

test("an open custom-ID queue edit survives a stale ownership read without submitting", async () => {
  const custom = prompt("original", "msg_custom_edit")
  const snapshot = { sessionID, revision: 1, paused: false, blocked: false, items: [] } satisfies SessionQueueSnapshot
  const stale = Promise.withResolvers<SessionQueueSnapshot>()
  let response = Promise.resolve<SessionQueueSnapshot>(snapshot)
  const f = fixture([custom], () => response)
  const projection = f.projection!
  const originalDraft = [{ type: "text" as const, content: "unsent draft", start: 0, end: 12 }]
  const edited = [{ type: "text" as const, content: "edited", start: 0, end: 6 }]

  try {
    await projection.refresh()
    f.draft.set(originalDraft, 12)
    expect(f.queue.edit(custom.id)).toBe(true)
    f.draft.set(edited, 6)

    response = stale.promise
    projection.observe(2)
    expect(f.queue.rows()).toEqual([])
    expect(f.queue.editing()).toBe(custom.id)
    expect(f.draft.current()).toEqual(edited)
    f.queue.confirmEdit("steer")
    expect(f.queue.busy()).toBe(false)
    expect(f.notices).toEqual(["common.requestFailed"])

    stale.resolve(snapshot)
    await settled()
    expect(f.writes).toEqual([])
    expect(f.queue.editing()).toBe(custom.id)
    expect(f.draft.current()).toEqual(edited)

    response = Promise.resolve({ ...snapshot, revision: 2 })
    await projection.refresh()
    expect(f.queue.editing()).toBe(custom.id)
    f.queue.confirmEdit("queue")
    await settled()
    expect(f.writes).toEqual(["admit:queue:false:edited", `cancel:${custom.id}`])
    expect(f.queue.rows().map((row) => row.text)).toEqual(["edited"])
    expect(f.draft.current()).toEqual(originalDraft)
    expect(f.queue.editing()).toBeUndefined()
  } finally {
    projection.dispose()
    f.dispose()
  }
})
