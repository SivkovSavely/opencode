import { expect, test } from "bun:test"
import { EventSource } from "../src/database/event-source.js"
import { EventMapping } from "../src/database/event-mapping.js"
import { Manifest } from "../src/database/event-source-v1.js"
import { payloads } from "./fixture/event-source.js"

test("historical finishes recognize native outcomes without inventing unknown provider outcomes", () => {
  for (const finish of [
    "stop",
    "length",
    "tool-calls",
    "content-filter",
    "error",
    "unknown",
    "opaque-provider-finish",
  ]) {
    const plan = EventMapping.prepare([
      event("session.created.1", 0),
      event("session.next.step.started.1", 1),
      event("session.next.step.ended.2", 2, { ...payloads["session.next.step.ended.2"], finish }),
    ])
    const message = plan.events.find((item) => item.type === "session.experimental.history.message.imported.1")?.data
      .message
    expect(message).toMatchObject({ rawFinish: finish, ...(finish === "opaque-provider-finish" ? {} : { finish }) })
    if (finish === "opaque-provider-finish") expect(message).not.toHaveProperty("finish")
  }
  const failed = EventMapping.prepare([
    event("session.created.1", 0),
    event("session.next.step.started.1", 1),
    event("session.next.step.failed.2", 2),
  ])
  expect(
    failed.events.find((item) => item.type === "session.experimental.history.message.imported.1")?.data.message,
  ).toMatchObject({ finish: "error" })
  const info = {
    id: "msg_legacy",
    sessionID: "ses_test",
    role: "assistant",
    time: { created: 100, completed: 110 },
    parentID: "msg_parent",
    modelID: "model",
    providerID: "offline",
    mode: "offline",
    agent: "offline",
    path: { cwd: "/synthetic", root: "/synthetic" },
    cost: 0,
    tokens: payloads["session.next.step.ended.2"].tokens,
    finish: "length",
  }
  const legacy = EventMapping.prepare(
    [event("session.created.1", 0), event("message.updated.1", 1, { sessionID: "ses_test", info })],
    { applicationTime: 1000 },
  )
  expect(
    legacy.events.find((item) => item.type === "session.experimental.history.message.imported.1")?.data.message,
  ).toMatchObject({ finish: "length", rawFinish: "length" })
  const summary = { ...info, parentID: "msg_test", summary: true, finish: "stop" }
  expect(() => {
    EventMapping.prepare(
      [
        event("session.created.1", 0),
        event("message.updated.1", 1),
        event("message.updated.1", 2, { sessionID: "ses_test", info: summary }),
      ],
      { applicationTime: 1000 },
    )
  }).toThrow(/compaction summary/)
})

test("legacy ordered edits/removals become settled native messages with exact part correspondence", () => {
  const plan = EventMapping.prepare(
    [
      event("session.created.1", 0),
      event("message.updated.1", 1),
      event("message.part.updated.1", 2),
      event("message.part.updated.1", 3, {
        ...payloads["message.part.updated.1"],
        part: { ...payloads["message.part.updated.1"].part, text: "edited" },
        time: 110,
      }),
    ],
    { applicationTime: 1000 },
  )
  const message = plan.events.find((item) => item.type === "session.experimental.history.message.imported.1")
  expect(message?.data.message).toMatchObject({ id: "msg_test", type: "user", text: "edited", time: { created: 100 } })
  expect(plan.correspondence[2]?.messageIDs.msg_test).toBe("msg_test")
  expect(plan.correspondence[2]?.contentOrdinals).toEqual({ prt_test: 0 })
  expect(plan.source[1]?.data).toEqual(payloads["message.updated.1"])
})

test("historical deletion never creates a native Session and records application rather than invented deletion time", () => {
  const plan = EventMapping.prepare(
    [
      event("session.created.1", 0),
      event("message.updated.1", 1),
      event("message.part.updated.1", 2),
      event("message.part.removed.1", 3),
      event("message.removed.1", 4),
      event("session.deleted.1", 5),
    ],
    { applicationTime: 1000 },
  )
  expect(plan.events).toHaveLength(1)
  expect(plan.events[0]).toMatchObject({
    type: "session.experimental.history.state.applied.1",
    created: 1000,
    data: { sessionID: "ses_test", deleted: true },
  })
  expect(plan.correspondence.every((item) => item.nativeIDs.length > 0)).toBe(true)
  expect(plan.correspondence.at(-1)?.times[0]?.origin).toContain("import application")
})

test("legacy non-content parts become explicit historical observations without shifting text ordinals", () => {
  const plan = EventMapping.prepare(
    [
      event("session.created.1", 0),
      event("message.updated.1", 1),
      event("message.part.updated.1", 2, {
        sessionID: "ses_test",
        time: 90,
        part: {
          id: "prt_step",
          sessionID: "ses_test",
          messageID: "msg_test",
          type: "step-start",
          snapshot: "snap_original",
        },
      }),
      event("message.part.updated.1", 3),
    ],
    { applicationTime: 1000 },
  )
  const messages = plan.events
    .filter((item) => item.type === "session.experimental.history.message.imported.1")
    .map((item) => item.data.message)
  expect(messages).toContainEqual(
    expect.objectContaining({
      type: "synthetic",
      text: expect.stringContaining("Step started"),
      time: { created: 90 },
    }),
  )
  expect(plan.correspondence[3]?.contentOrdinals).toEqual({ prt_test: 0 })
})

test("the next source assistant start authoritatively completes its preceding assistant without invented usage", () => {
  const plan = EventMapping.prepare([
    event("session.created.1", 0),
    event("session.next.step.started.1", 1),
    event("session.next.step.started.1", 2, {
      ...payloads["session.next.step.started.1"],
      assistantMessageID: "msg_next",
      timestamp: 110,
    }),
    event("session.next.step.failed.2", 3, {
      ...payloads["session.next.step.failed.2"],
      assistantMessageID: "msg_next",
      timestamp: 120,
    }),
  ])
  const first = plan.events.find((item) => item.type === "session.experimental.history.message.imported.1")
  expect(first?.data.message).toMatchObject({ time: { created: 100, completed: 110 } })
  expect(first?.data.message).not.toHaveProperty("cost")
  expect(plan.correspondence[1]?.times[0]?.origin).toContain("evt_mapping_2")
})

test("settled historical messages retain source insertion order rather than their last edit or terminal order", () => {
  const plan = EventMapping.prepare(
    [
      event("session.created.1", 0),
      event("message.updated.1", 1),
      event("message.part.updated.1", 2),
      event("session.next.step.started.1", 3),
      event("session.next.prompted.1", 4, { ...payloads["session.next.prompted.1"], messageID: "msg_steered" }),
      event("session.next.step.failed.2", 5),
    ],
    { applicationTime: 1000 },
  )
  expect(
    plan.events
      .filter((item) => item.type === "session.experimental.history.message.imported.1")
      .map((item) => item.data.message),
  ).toMatchObject([{ id: "msg_test" }, { id: "msg_assistant" }])
  expect(
    plan.events.findIndex(
      (item) =>
        item.type === "session.experimental.history.message.imported.1" &&
        item.data.message &&
        typeof item.data.message === "object" &&
        "id" in item.data.message &&
        item.data.message.id === "msg_assistant",
    ),
  ).toBeLessThan(plan.events.findIndex((item) => item.type === "session.inbox.enqueued.1"))
})

test("mapping refuses a legacy compaction tail rather than replaying the entire prefix", () => {
  const user = payloads["message.updated.1"]
  const history = [
    event("session.created.1", 0),
    event("message.updated.1", 1),
    event("message.part.updated.1", 2),
    event("message.updated.1", 3, { ...user, info: { ...user.info, id: "msg_tail" } }),
    event("message.updated.1", 4, { ...user, info: { ...user.info, id: "msg_marker" } }),
    event("message.part.updated.1", 5, {
      sessionID: "ses_test",
      time: 110,
      part: {
        id: "prt_marker",
        sessionID: "ses_test",
        messageID: "msg_marker",
        type: "compaction",
        auto: true,
        tail_start_id: "msg_tail",
      },
    }),
  ]
  expect(() => EventMapping.prepare(history, { applicationTime: 1000 })).toThrow(/compaction tail/)
})

test("mapping refuses newer diff omission markers rather than presenting incomplete statistics as complete", () => {
  const user = payloads["message.updated.1"]
  const omitted = { reason: "aggregate-budget", files: 2, statisticsIncomplete: true }
  const summary = { diffs: [{ additions: 1, deletions: 0, omitted }] }
  expect(() =>
    EventMapping.prepare(
      [event("session.created.1", 0), event("message.updated.1", 1, { ...user, info: { ...user.info, summary } })],
      { applicationTime: 1000 },
    ),
  ).toThrow(/omitted/)
})

test("pinned compaction creation is the completion observation, and committed revert keeps its source boundary", () => {
  const plan = EventMapping.prepare([
    event("session.created.1", 0),
    event("session.next.synthetic.1", 1),
    event("session.next.compaction.started.1", 2, {
      ...payloads["session.next.compaction.started.1"],
      messageID: "msg_compact",
      timestamp: 101,
    }),
    event("session.next.compaction.ended.1", 3, {
      ...payloads["session.next.compaction.ended.1"],
      messageID: "msg_compact",
      timestamp: 120,
    }),
    event("session.next.revert.committed.1", 4, { ...payloads["session.next.revert.committed.1"], timestamp: 130 }),
  ])
  expect(
    plan.events.find((item) => item.type === "session.experimental.history.message.imported.1")?.data.message,
  ).toMatchObject({ time: { created: 120 } })
  expect(plan.events.find((item) => item.data.keep)?.data).toMatchObject({ keep: "msg_test" })
  expect(plan.events.at(-1)?.type).toBe("session.experimental.history.state.applied.1")
})

test("historical staged revert retains exact content, snapshot, diff and file facts", () => {
  const revert = {
    messageID: "msg_test",
    partID: "text",
    snapshot: "snapshot_original",
    diff: "original diff",
    files: [{ path: "owned.txt", status: "modified", additions: 1, deletions: 0, patch: "+owned" }],
  }
  const plan = EventMapping.prepare([
    event("session.created.1", 0),
    event("session.next.step.started.1", 1, {
      ...payloads["session.next.step.started.1"],
      assistantMessageID: "msg_test",
    }),
    event("session.next.text.started.1", 2, {
      ...payloads["session.next.text.started.1"],
      assistantMessageID: "msg_test",
    }),
    event("session.next.text.ended.1", 3, { ...payloads["session.next.text.ended.1"], assistantMessageID: "msg_test" }),
    event("session.next.step.failed.2", 4, {
      ...payloads["session.next.step.failed.2"],
      assistantMessageID: "msg_test",
    }),
    event("session.next.revert.staged.1", 5, { sessionID: "ses_test", timestamp: 110, revert }),
  ])
  expect(plan.events.find((item) => item.data.revert)?.data.revert).toEqual({
    ...revert,
    experimental: { boundary: "after" },
  })
})

test("bookmark-only source updates do not invent a rename, updated time or historical mutation time", () => {
  const source = [
    event("session.created.1", 0),
    event("session.updated.1", 1, {
      ...payloads["session.updated.1"],
      updatedFields: ["bookmarked"],
      info: {
        ...payloads["session.updated.1"].info,
        title: "not applied",
        bookmarked: true,
        time: { created: 1, updated: 999 },
      },
    }),
  ]
  expect(() => EventMapping.prepare(source)).toThrow("applicationTime")
  const plan = EventMapping.prepare(source, { applicationTime: 1000 })
  expect(plan.events.some((item) => item.type === "session.renamed.1")).toBe(false)
  expect(plan.events.at(-1)?.data.state).toMatchObject({
    title: payloads["session.created.1"].info.title,
    bookmarked: true,
    time: { created: 1, updated: 1 },
  })
})

test("historical compaction insertion follows completion rather than its earlier start", () => {
  const plan = EventMapping.prepare([
    event("session.created.1", 0),
    event("session.next.compaction.started.1", 1, {
      ...payloads["session.next.compaction.started.1"],
      messageID: "msg_compact",
    }),
    event("session.next.synthetic.1", 2),
    event("session.next.compaction.ended.1", 3, {
      ...payloads["session.next.compaction.ended.1"],
      messageID: "msg_compact",
    }),
  ])
  expect(plan.events.findIndex((item) => item.type === "session.inbox.delivered.1")).toBeLessThan(
    plan.events.findIndex((item) => item.type === "session.experimental.history.message.imported.1"),
  )
})

test("admission and promoted source timestamps must describe the same admitted input", () => {
  expect(() =>
    EventMapping.prepare([
      event("session.created.1", 0),
      event("session.next.prompt.admitted.1", 1),
      event("session.next.prompted.1", 2, {
        ...payloads["session.next.prompted.1"],
        delivery: "steer",
        timestamp: 101,
      }),
    ]),
  ).toThrow("admission")
})

test("context, settled shell and retry observations are meaningful native history without runtime inventions", () => {
  const plan = EventMapping.prepare([
    event("session.created.1", 0),
    event("session.next.context.updated.1", 1, {
      ...payloads["session.next.context.updated.1"],
      messageID: "msg_context",
    }),
    event("session.next.shell.started.1", 2, { ...payloads["session.next.shell.started.1"], timestamp: 110 }),
    event("session.next.shell.ended.1", 3, { ...payloads["session.next.shell.ended.1"], timestamp: 120 }),
    event("session.next.retried.1", 4, { ...payloads["session.next.retried.1"], timestamp: 130 }),
  ])
  const messages = plan.events
    .filter((item) => item.type === "session.experimental.history.message.imported.1")
    .map((item) => item.data.message)
  expect(messages[0]).toMatchObject({ id: "msg_context", type: "synthetic", text: "context" })
  expect(messages[1]).toMatchObject({
    id: "msg_test",
    type: "shell",
    status: "historical",
    output: { output: "output" },
    time: { created: 110, completed: 120 },
  })
  expect(messages[1]).not.toHaveProperty("exit")
  expect(messages[2]).toMatchObject({ type: "synthetic", metadata: { historicalRetry: { attempt: 1 } } })
  expect(messages[2]).not.toHaveProperty("retry")
})

const event = (
  type: keyof typeof payloads,
  seq: number,
  data: unknown = type === "session.created.1"
    ? {
        ...payloads[type],
        info: { ...payloads[type].info, time: { created: 1, updated: 1 } },
      }
    : payloads[type],
) =>
  EventSource.validate({
    id: `evt_mapping_${seq}`,
    aggregate_id: "ses_test",
    seq,
    type,
    data: JSON.stringify(data),
  })

test("self-contained prompt media and selection are retained without resolving external resources", () => {
  const prompt = {
    text: "image",
    files: [{ uri: "data:image/png;base64,YQ==", mime: "image/png", name: "owned.png" }],
    agent: "build",
    model: { id: "model", providerID: "provider" },
    selection: { inheritActive: true },
  }
  const plan = EventMapping.prepare([
    event("session.created.1", 0),
    event("session.next.prompted.1", 1, {
      ...payloads["session.next.prompted.1"],
      prompt,
    }),
  ])
  expect(plan.events[1]?.data.item).toMatchObject({
    payload: { files: [{ data: "YQ==", source: { type: "inline" } }], metadata: { historicalPrompt: prompt } },
  })
  expect(() =>
    EventMapping.prepare([
      event("session.created.1", 0),
      event("session.next.prompted.1", 1, {
        ...payloads["session.next.prompted.1"],
        prompt: { text: "external", files: [{ uri: "file:///never-open", mime: "image/png" }] },
      }),
    ]),
  ).toThrow("external")
})

test("historical local moves and noninitial state preserve source facts without runtime resolution", () => {
  const plan = EventMapping.prepare([
    event("session.created.1", 0, {
      ...payloads["session.created.1"],
      info: { ...payloads["session.created.1"].info, cost: 3, time: { created: 1, updated: 100 } },
    }),
    event("session.next.moved.1", 1),
  ])
  expect(plan.events.find((item) => item.type === "session.moved.1")?.data).toMatchObject({ projectID: "global" })
  expect(plan.events.at(-1)?.data.state).toMatchObject({ cost: 3 })
})

test("ordered snapshot/selection folds retain native versions, source message correspondence and timestamps", () => {
  const plan = EventMapping.prepare(
    [
      event("session.created.1", 0),
      event("session.updated.1", 1, {
        ...payloads["session.updated.1"],
        info: { ...payloads["session.updated.1"].info, title: "Renamed" },
      }),
      event("session.next.agent.switched.1", 2, {
        ...payloads["session.next.agent.switched.1"],
        messageID: "msg_agent",
      }),
      event("session.next.model.switched.1", 3, {
        ...payloads["session.next.model.switched.1"],
        messageID: "msg_model",
      }),
    ],
    { applicationTime: 1000 },
  )
  expect(plan.events.map((item) => item.type)).toEqual([
    "session.created.1",
    "session.experimental.history.state.applied.1",
    "session.agent.selected.1",
    "session.model.selected.1",
    "session.experimental.history.state.applied.1",
  ])
  expect(plan.correspondence[2]?.messageIDs.msg_agent).toBe("msg_mapping_2_native_0")
  expect(plan.correspondence[1]?.times).toEqual([
    expect.objectContaining({
      created: 1000,
      origin: "explicit import application time; ordered source snapshot, not historical mutation time",
    }),
    expect.objectContaining({
      created: 1000,
      origin: "explicit import application time; not historical mutation time",
    }),
  ])
})

test("mapping explicitly accounts for all 35 pinned types without blanket native renaming", () => {
  expect(Object.keys(EventMapping.Support).sort()).toEqual([...Manifest.keys()].sort())
  expect(EventMapping.Support["session.next.tool.progress.1"]).toContain("durable")
  expect(EventMapping.Support["session.next.step.started.1"]).toContain("dispatch")
})

test("initial zero usage is represented by native defaults, not refused as missing history", () => {
  const initial = event("session.created.1", 0, {
    ...payloads["session.created.1"],
    info: {
      ...payloads["session.created.1"].info,
      time: { created: 1, updated: 1 },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  })
  const plan = EventMapping.prepare([initial])
  expect(plan.events.map((item) => item.type)).toEqual([
    "session.created.1",
    "session.experimental.history.state.applied.1",
  ])
  expect(plan.source[0]?.data).toEqual(initial.data)
  expect(
    EventMapping.prepare([
      event("session.created.1", 0, {
        ...payloads["session.created.1"],
        info: {
          ...payloads["session.created.1"].info,
          time: { created: 1, updated: 1 },
          tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      }),
    ]).events.at(-1)?.data.state,
  ).toMatchObject({ tokens: { input: 1 } })
})

test("mapping uses native schemas, original source identities, named times and completed inbox delivery", () => {
  const source = [
    event("session.created.1", 0),
    event("session.next.prompted.1", 1),
    EventSource.validate({
      id: "evt_mapping_2",
      aggregate_id: "ses_test",
      seq: 2,
      type: "session.next.synthetic.1",
      data: JSON.stringify({ ...payloads["session.next.synthetic.1"], messageID: "msg_second" }),
    }),
  ]
  const plan = EventMapping.prepare(source)
  expect(plan.events.map((item) => item.type)).toEqual([
    "session.created.1",
    "session.inbox.enqueued.1",
    "session.inbox.delivered.1",
    "session.inbox.enqueued.1",
    "session.inbox.delivered.1",
    "session.experimental.history.state.applied.1",
  ])
  expect(plan.events.map((item) => item.seq)).toEqual([0, 1, 2, 3, 4, 5])
  expect(plan.events[0]?.created).toBe(1)
  expect(plan.correspondence[0]?.timeOrigin).toBe("info.time.created")
  expect(plan.source.map((item) => item.id)).toEqual(source.map((item) => item.id))
  expect(plan.correspondence[1]?.nativeIDs).toHaveLength(2)
  expect(plan.events[1]?.data.inboxID).toBe("msg_test")
})

test("mapping refuses genuinely unsettled history and deletion without explicit application time", () => {
  for (const type of [
    "session.next.step.started.1",
    "session.next.tool.progress.1",
    "session.next.compaction.ended.1",
    "session.deleted.1",
  ] as const) {
    expect(() => EventMapping.prepare([event("session.created.1", 0), event(type, 1)])).toThrow("evt_mapping_1")
  }
})
