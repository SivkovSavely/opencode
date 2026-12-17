import { expect, test } from "bun:test"
import { Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import { createQueueController, queuePreview, queueRows } from "../src/queue/controller"
import { createQueueDialog } from "../src/queue/dialog"
import { createRoot } from "solid-js"
import { queuePayload } from "../src/queue/payload"
import { QueueCommand } from "@opencode/schema/queue-command"

const snapshot = (sessionID = "ses_test", revision = 0) => ({
  sessionID,
  revision,
  paused: false,
  blocked: false,
  items: [],
})

const receipt = (sessionID = "ses_test", id = "entry", state = "pending") => ({
  sessionID,
  id,
  state,
  position: 0,
  created: 0,
  delivery: "queue",
  payload: { kind: "compact", agent: "build", model: { providerID: "fake", id: "fake", variant: "" } },
})

test.each(["pending", "delivered", "deleted"])(
  "valid %s Entry receipt acknowledges even when snapshot refresh fails",
  async (state) => {
    let fail = true
    const queue = createQueueController({
      list: async () => {
        if (fail) throw new Error("Snapshot temporarily unavailable")
        return snapshot()
      },
      submit: async () => receipt("ses_test", "entry", state),
      update: async () => snapshot(),
      flush: async () => snapshot(),
    })
    try {
      expect(await queue.submit("ses_test", compact)).toBe(true)
      expect(queue.data.errors.ses_test).toContain("Snapshot temporarily unavailable")
      expect(queue.data.snapshots.ses_test).toBeUndefined()
      expect(queue.pending("ses_test")).toEqual([])
      fail = false
      await queue.refresh("ses_test")
      expect(queue.pending("ses_test")).toEqual([])
    } finally {
      queue.dispose()
    }
  },
)

test.each([receipt("ses_other"), receipt("ses_test", "other"), {}])(
  "invalid Entry receipt cannot acknowledge input %j",
  async (value) => {
    const queue = createQueueController({
      list: async () => snapshot(),
      submit: async () => value,
      update: async () => snapshot(),
      flush: async () => snapshot(),
    })
    try {
      expect(await queue.submit("ses_test", compact)).toBe(false)
      expect(queue.data.errors.ses_test).toBeTruthy()
      expect(queue.pending("ses_test")).toEqual([])
    } finally {
      queue.dispose()
    }
  },
)

test("a valid Entry receipt arriving after disposal cannot acknowledge the old prompt owner", async () => {
  const gate = Promise.withResolvers<unknown>()
  let reads = 0
  const queue = createQueueController({
    list: async () => {
      reads++
      return snapshot()
    },
    submit: () => gate.promise,
    update: async () => snapshot(),
    flush: async () => snapshot(),
  })
  const admission = queue.submit("ses_test", compact)
  queue.dispose()
  gate.resolve(receipt())
  expect(await admission).toBe(false)
  expect(reads).toBe(0)
  expect(queue.data.snapshots.ses_test).toBeUndefined()
})

test("wrong-session acknowledgement fails and recovery does not erase the failure", async () => {
  const queue = createQueueController({
    list: async () => snapshot(),
    submit: async () => receipt("ses_other"),
    update: async () => snapshot(),
    flush: async () => snapshot(),
  })
  expect(
    await queue.submit(
      "ses_test",
      Schema.decodeUnknownSync(SessionQueue.Submit)({
        id: "entry",
        payload: { kind: "compact", agent: "build", model: { providerID: "fake", id: "fake", variant: "" } },
      }),
    ),
  ).toBe(false)
  expect(queue.data.errors.ses_test).toContain("session")
  expect(queue.data.snapshots.ses_other).toBeUndefined()
  queue.dispose()
})

test("an invalidation during a coalesced read makes a subsequent pass", async () => {
  const gate = Promise.withResolvers<unknown>()
  let reads = 0
  const queue = createQueueController({
    list: () => (++reads === 1 ? gate.promise : Promise.resolve(snapshot("ses_test", 2))),
    submit: async () => receipt(),
    update: async () => snapshot(),
    flush: async () => snapshot(),
  })
  const first = queue.refresh("ses_test")
  expect(queue.refresh("ses_test")).toBe(first)
  queue.changed("ses_test", 2)
  gate.resolve(snapshot("ses_test", 1))
  await first
  expect(reads).toBe(2)
  expect(queue.data.snapshots.ses_test?.revision).toBe(2)
  queue.dispose()
})

test("reorder intent never borrows a newer revision to undo remote movement", async () => {
  const item = (id: string, position: number) => ({
    id,
    position,
    sessionID: "ses_test",
    delivery: "queue",
    state: "pending",
    created: 0,
    payload: { kind: "compact", agent: "build", model: { providerID: "fake", id: "fake" } },
  })
  const remote = { ...snapshot(), revision: 1, items: [item("a", 0), item("b", 1), item("c", 2)] }
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const writes: unknown[] = []
  let reads = 0
  const queue = createQueueController({
    list: async () => {
      if (++reads === 2) {
        entered.resolve()
        await release.promise
      }
      return structuredClone(remote)
    },
    submit: async () => receipt(),
    flush: async () => snapshot(),
    update: async (_, input) => {
      writes.push(input)
      return remote
    },
  })
  const root = createRoot((dispose) => ({ dispose, dialog: createQueueDialog(queue, "ses_test") }))
  try {
    await queue.refresh("ses_test")
    const dialog = root.dialog
    expect(dialog.current()?.id).toBe("a")
    const mutation = queue.update("ses_test", { action: "reorder", delivery: "queue", ids: ["b", "a", "c"] })
    await entered.promise
    remote.revision = 2
    remote.items = [item("c", 0), item("a", 1), item("b", 2)]
    release.resolve()
    expect(await mutation).toBe(false)
    expect(writes).toEqual([])
    expect(queue.data.snapshots.ses_test?.items.map((row) => row.id)).toEqual(["c", "a", "b"])
    expect(dialog.current()?.id).toBe("a")
    expect(queue.data.errors.ses_test).toContain("changed")
  } finally {
    release.resolve()
    queue.dispose()
    root.dispose()
  }
})

const compact = Schema.decodeUnknownSync(SessionQueue.Submit)({
  id: "entry",
  payload: { kind: "compact", agent: "build", model: { providerID: "fake", id: "fake", variant: "" } },
})

test("mutations serialize per Session, not globally, and do not project optimistic membership", async () => {
  const gate = Promise.withResolvers<unknown>()
  let writes = 0
  const queue = createQueueController({
    list: async (id) => snapshot(id),
    submit: async (id) => {
      writes++
      return id === "ses_test" ? gate.promise : receipt(id)
    },
    update: async () => snapshot(),
    flush: async () => snapshot(),
  })
  const first = queue.submit("ses_test", compact)
  expect(await queue.submit("ses_test", compact)).toBe(false)
  expect(await queue.submit("ses_other", compact)).toBe(true)
  expect(queue.pending("ses_test")).toEqual([])
  gate.resolve(receipt())
  expect(await first).toBe(true)
  expect(writes).toBe(2)
  queue.dispose()
})

test("admission invalidates an older inflight read and disposed owners reject success", async () => {
  const gate = Promise.withResolvers<unknown>()
  const entered = Promise.withResolvers<void>()
  let reads = 0
  const queue = createQueueController({
    list: () => (++reads === 1 ? gate.promise : Promise.resolve(snapshot("ses_test", 5))),
    submit: async () => {
      entered.resolve()
      return receipt()
    },
    update: async () => snapshot(),
    flush: async () => snapshot(),
  })
  const read = queue.refresh("ses_test")
  const admission = queue.submit("ses_test", compact)
  await entered.promise
  gate.resolve(snapshot("ses_test", 1))
  await read
  expect(await admission).toBe(true)
  expect(queue.data.snapshots.ses_test?.revision).toBe(5)
  queue.dispose()
  expect(await queue.submit("ses_test", compact)).toBe(false)
})

test("changing origins drops old revisions and late ACKs cannot overwrite the new owner", async () => {
  const gate = Promise.withResolvers<unknown>()
  let revision = 5
  const queue = createQueueController({
    list: async () => snapshot("ses_test", revision),
    submit: () => gate.promise,
    update: async () => snapshot(),
    flush: async () => snapshot(),
  })
  await queue.refresh("ses_test")
  const request = queue.submit("ses_test", compact)
  revision = 0
  queue.reset()
  await queue.refresh("ses_test")
  gate.resolve(receipt())
  expect(await request).toBe(false)
  expect(queue.data.snapshots.ses_test?.revision).toBe(0)
  expect(queue.data.busy.ses_test).toBeUndefined()
  queue.dispose()
})

test("reconnect reads cached Sessions and failed writes retain the original diagnostic without replay", async () => {
  let reads = 0
  let writes = 0
  const queue = createQueueController({
    list: async () => {
      reads++
      return snapshot()
    },
    submit: async () => {
      writes++
      throw new Error("original conflict")
    },
    update: async () => snapshot(),
    flush: async () => snapshot(),
  })
  await queue.refresh("ses_test")
  queue.reconnect()
  await queue.refresh("ses_test")
  expect(reads).toBe(2)
  expect(await queue.submit("ses_test", compact)).toBe(false)
  expect(queue.data.errors.ses_test).toBe("original conflict")
  expect(writes).toBe(1)
  queue.dispose()
})

test("dialog keeps stable ID, clamps navigation, and cannot cross an immutable neighbor", async () => {
  const entry = (id: string, position: number, state = "pending", delivery = "queue") => ({
    id,
    position,
    state,
    delivery,
    sessionID: "ses_test",
    created: 0,
    payload: compact.payload,
  })
  let items = [entry("one", 0), entry("two", 1), entry("claim", 2, "claimed"), entry("steer", 0, "pending", "steer")]
  const mutations: SessionQueue.Mutation[] = []
  const queue = createQueueController({
    list: async () => ({ ...snapshot(), items }),
    submit: async () => receipt(),
    update: async (_, input) => {
      mutations.push(input.mutation)
      return { ...snapshot(), items }
    },
    flush: async () => snapshot(),
  })
  await queue.refresh("ses_test")
  const root = createRoot((dispose) => ({ dispose, dialog: createQueueDialog(queue, "ses_test") }))
  const dialog = root.dialog
  dialog.select("two")
  dialog.key({ name: "down", shift: true })
  expect(mutations).toHaveLength(0)
  items = [entry("new", -1), ...items]
  await queue.refresh("ses_test")
  expect(dialog.current()?.id).toBe("two")
  dialog.key({ name: "delete" })
  dialog.key({ name: "p" })
  expect(dialog.confirmation()).toBeUndefined()
  expect(mutations).toHaveLength(0)
  dialog.key({ name: "up", shift: true })
  await queue.refresh("ses_test")
  // update awaits its owning snapshot before the request.
  await Promise.resolve()
  expect(mutations[0]).toEqual({ action: "reorder", delivery: "queue", ids: ["new", "two", "one"] })
  root.dispose()
  queue.dispose()
})

test("reviewed-set sequential clear stops on later failure and never reinterprets indices", async () => {
  let items = ["one", "two", "arrival"].map((id, position) => ({
    id,
    position,
    sessionID: "ses_test",
    created: 0,
    state: "pending",
    delivery: "queue",
    payload: compact.payload,
  }))
  const deleted: string[] = []
  const queue = createQueueController({
    list: async () => ({ ...snapshot(), items }),
    submit: async () => receipt(),
    update: async (_, input) => {
      if (input.mutation.action !== "delete") throw new Error("unexpected")
      const id = input.mutation.id
      if (id === "two") throw new Error("later conflict; earlier deletion committed")
      deleted.push(id)
      items = items.filter((item) => item.id !== id)
      return { ...snapshot(), items }
    },
    flush: async () => snapshot(),
  })
  expect(await queue.remove("ses_test", ["one", "two"], "queue")).toBe(false)
  expect(deleted).toEqual(["one"])
  expect(queue.pending("ses_test").map((item) => item.id)).toEqual(["two", "arrival"])
  expect(queue.data.errors.ses_test).toContain("later conflict")
  queue.dispose()
})

test.each(["/queue body", "/queue /custom @file", "/queue /compact", "/queue !echo fake"])(
  "typed payload captures saved Default without authoring command intent: %s",
  (text) => {
    const intent = QueueCommand.parse(text)
    if (intent?.type !== "enqueue") throw new Error("fixture grammar")
    const payload = queuePayload({
      intent,
      original: text,
      draft: { text, pasted: [] },
      agent: "build",
      model: { id: "fake", providerID: "fake", variant: "default" },
      context: "<system-reminder>selection</system-reminder>\n",
      widthMethod: "unicode",
    })
    expect(payload.kind).toBe(intent.kind)
    expect(String(payload.model.variant)).toBe("default")
    if (payload.kind === "prompt") expect(payload.text).toContain("selection")
    if (payload.kind === "command") {
      expect(payload.arguments).toBe("@file")
      expect(payload).not.toHaveProperty("selection")
    }
  },
)

test("mention stripping rebases typed parts without mutating the captured draft", () => {
  const text = "/queue front body @build"
  const intent = QueueCommand.parse(text)
  if (intent?.type !== "enqueue") throw new Error("fixture grammar")
  const draft = { text, pasted: [], agents: [{ name: "build", mention: { start: 18, end: 24, text: "@build" } }] }
  const payload = queuePayload({
    intent,
    original: text,
    draft,
    agent: "build",
    model: { id: "fake", providerID: "fake", variant: "" },
    widthMethod: "unicode",
  })
  if (payload.kind !== "prompt") throw new Error("fixture payload")
  expect(payload.agents?.[0].mention?.start).toBe(5)
  expect(draft.agents[0].mention.start).toBe(18)
})

test.each(["claimed", "uncertain"])("immutable %s rows cannot convert, reorder, delete or clear", async (state) => {
  let writes = 0
  const value = {
    ...snapshot(),
    items: [
      {
        id: "immutable",
        sessionID: "ses_test",
        state,
        delivery: "queue",
        position: 0,
        created: 0,
        payload: compact.payload,
      },
    ],
  }
  const queue = createQueueController({
    list: async () => value,
    submit: async () => receipt(),
    update: async () => {
      writes++
      return value
    },
    flush: async () => value,
  })
  await queue.refresh("ses_test")
  const root = createRoot((dispose) => ({ dispose, model: createQueueDialog(queue, "ses_test") }))
  for (const key of ["s", "delete", "backspace", "c"]) root.model.key({ name: key })
  root.model.key({ name: "up", shift: true })
  expect(root.model.confirmation()).toBeUndefined()
  expect(writes).toBe(0)
  root.dispose()
  queue.dispose()
})

test.each([
  { paused: false, blocked: false, expected: true },
  { paused: true, blocked: false, expected: false },
  { paused: false, blocked: true, expected: false },
])("P controls queue state independently of item selection: %j", async (flags) => {
  const writes: SessionQueue.Mutation[] = []
  const value = { ...snapshot(), paused: flags.paused, blocked: flags.blocked }
  const queue = createQueueController({
    list: async () => value,
    submit: async () => receipt(),
    update: async (_, input) => {
      writes.push(input.mutation)
      return value
    },
    flush: async () => value,
  })
  await queue.refresh("ses_test")
  const root = createRoot((dispose) => ({ dispose, model: createQueueDialog(queue, "ses_test") }))
  root.model.key({ name: "p" })
  await queue.refresh("ses_test")
  await Promise.resolve()
  expect(writes).toEqual([{ action: "pause", paused: flags.expected }])
  root.dispose()
  queue.dispose()
})

test("pending steering membership expires while strict ownership and uncertain effects remain visible", async () => {
  let value = {
    ...snapshot(),
    items: [
      {
        id: "entry",
        messageID: "msg_owned",
        sessionID: "ses_test",
        state: "pending",
        delivery: "steer",
        position: 0,
        created: 0,
        payload: compact.payload,
      },
    ],
  }
  const queue = createQueueController({
    list: async () => value,
    submit: async () => receipt(),
    update: async () => value,
    flush: async () => value,
  })
  await queue.refresh("ses_test")
  expect(queue.steering("ses_test", "msg_owned")).toBe(true)
  expect(queue.steering("ses_test", "msg_old_unrelated")).toBe(false)
  value = { ...snapshot("ses_test", 1), items: [] }
  await queue.refresh("ses_test")
  expect(queue.steering("ses_test", "msg_owned")).toBe(false)
  expect(queue.owns("ses_test", "msg_owned")).toBe(true)
  const uncertain = Schema.decodeUnknownSync(SessionQueue.Snapshot)({
    ...snapshot(),
    items: [
      {
        id: "effect",
        sessionID: "ses_test",
        state: "delivered",
        effect: "uncertain",
        delivery: "queue",
        position: 0,
        created: 0,
        payload: compact.payload,
      },
    ],
  })
  expect(queueRows(uncertain).map((item) => item.id)).toEqual(["effect"])
  queue.dispose()
})

test("bounded previews show descriptors and references, not attachment bytes or synthetic text", () => {
  const payload = Schema.decodeUnknownSync(SessionQueue.Payload)({
    ...compact.payload,
    kind: "prompt",
    text: "<system-reminder>hidden context</system-reminder>\n authored\n body",
    files: [{ uri: "data:text/plain;base64,U0VDUkVUX0JZVEVT" }],
    agents: [{ name: "explore" }],
    subtasks: [{ agent: "build", prompt: "unused", description: "inspect repository" }],
  })
  expect(queuePreview(payload)).toBe("authored body @explore inspect repository [text/plain]")
  expect(queuePreview({ ...compact.payload, kind: "shell", command: "x".repeat(1000) }).length).toBe(160)
})

test("equal notifications do not refetch and a failing coalesced read releases its owner", async () => {
  let reads = 0
  let fail = false
  const queue = createQueueController({
    list: async () => {
      reads++
      if (fail) throw new Error("read unavailable")
      return snapshot()
    },
    submit: async () => receipt(),
    update: async () => snapshot(),
    flush: async () => snapshot(),
  })
  await queue.refresh("ses_test")
  queue.changed("ses_test", 0)
  expect(reads).toBe(1)
  fail = true
  await expect(queue.refresh("ses_test")).rejects.toThrow("read unavailable")
  expect(queue.data.loading.ses_test).toBe(false)
  expect(queue.data.errors.ses_test).toContain("read unavailable")
  fail = false
  await queue.refresh("ses_test")
  expect(queue.data.snapshots.ses_test?.revision).toBe(0)
  expect(reads).toBe(3)
  queue.dispose()
})

test.each(["ctrl", "meta", "super", "option", "hyper"])("modified Y with %s cancels consent", async (modifier) => {
  let writes = 0
  const value = {
    ...snapshot(),
    items: [
      {
        id: "entry",
        sessionID: "ses_test",
        state: "pending",
        delivery: "queue",
        position: 0,
        created: 0,
        payload: compact.payload,
      },
    ],
  }
  const queue = createQueueController({
    list: async () => value,
    submit: async () => value,
    update: async () => {
      writes++
      return value
    },
    flush: async () => value,
  })
  await queue.refresh("ses_test")
  const root = createRoot((dispose) => ({ dispose, model: createQueueDialog(queue, "ses_test") }))
  root.model.key({ name: "delete" })
  expect(root.model.key({ name: "y", [modifier]: true })).toBe(true)
  expect(root.model.confirmation()).toBeUndefined()
  expect(writes).toBe(0)
  root.dispose()
  queue.dispose()
})

test("a busy queue consumes confirmation without forcing mutation or replay", async () => {
  let writes = 0
  const gate = Promise.withResolvers<unknown>()
  const value = {
    ...snapshot(),
    items: [
      {
        id: "entry",
        sessionID: "ses_test",
        state: "pending",
        delivery: "queue",
        position: 0,
        created: 0,
        payload: compact.payload,
      },
    ],
  }
  const queue = createQueueController({
    list: async () => value,
    submit: () => gate.promise,
    update: async () => {
      writes++
      return value
    },
    flush: async () => value,
  })
  await queue.refresh("ses_test")
  const root = createRoot((dispose) => ({ dispose, model: createQueueDialog(queue, "ses_test") }))
  root.model.key({ name: "delete" })
  const admission = queue.submit("ses_test", compact)
  expect(root.model.key({ name: "y" })).toBe(true)
  expect(root.model.confirmation()).toBeUndefined()
  gate.resolve(receipt())
  await admission
  expect(writes).toBe(0)
  root.dispose()
  queue.dispose()
})

test.each(["queue", "steer"] as const)(
  "S converts the selected pending %s ID, without reordering",
  async (delivery) => {
    const writes: SessionQueue.Mutation[] = []
    const value = {
      ...snapshot(),
      items: [
        {
          id: "stable",
          sessionID: "ses_test",
          state: "pending",
          delivery,
          position: 0,
          created: 0,
          payload: compact.payload,
        },
      ],
    }
    const queue = createQueueController({
      list: async () => value,
      submit: async () => receipt(),
      update: async (_, input) => {
        writes.push(input.mutation)
        return value
      },
      flush: async () => value,
    })
    await queue.refresh("ses_test")
    const root = createRoot((dispose) => ({ dispose, model: createQueueDialog(queue, "ses_test") }))
    root.model.key({ name: "up" })
    root.model.key({ name: "down" })
    root.model.key({ name: "s" })
    await queue.refresh("ses_test")
    await Promise.resolve()
    expect(writes).toEqual([{ action: "convert", id: "stable", delivery: delivery === "queue" ? "steer" : "queue" }])
    expect(root.model.current()?.id).toBe("stable")
    root.dispose()
    queue.dispose()
  },
)

test("steering-only state does not arm clear and an origin switch invalidates old consent", async () => {
  let writes = 0
  let delivery = "steer"
  const value = () => ({
    ...snapshot(),
    items: [
      {
        id: "stable",
        sessionID: "ses_test",
        state: "pending",
        delivery,
        position: 0,
        created: 0,
        payload: compact.payload,
      },
    ],
  })
  const queue = createQueueController({
    list: async () => value(),
    submit: async () => receipt(),
    update: async () => {
      writes++
      return value()
    },
    flush: async () => value(),
  })
  await queue.refresh("ses_test")
  const root = createRoot((dispose) => ({ dispose, model: createQueueDialog(queue, "ses_test") }))
  root.model.key({ name: "c" })
  expect(root.model.confirmation()).toBeUndefined()
  root.model.key({ name: "delete" })
  delivery = "queue"
  queue.reset()
  await queue.refresh("ses_test")
  root.model.key({ name: "y" })
  expect(writes).toBe(0)
  expect(root.model.confirmation()).toBeUndefined()
  root.dispose()
  queue.dispose()
})

test("malformed mutation ACK fails even after successful reconciliation", async () => {
  let reads = 0
  const queue = createQueueController({
    list: async () => {
      reads++
      return snapshot()
    },
    submit: async () => ({}),
    update: async () => snapshot(),
    flush: async () => snapshot(),
  })
  expect(await queue.submit("ses_test", compact)).toBe(false)
  expect(reads).toBe(1)
  expect(queue.data.errors.ses_test).toContain('["id"]')
  expect(queue.pending("ses_test")).toHaveLength(0)
  queue.dispose()
})
