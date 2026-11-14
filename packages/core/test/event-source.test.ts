import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { EventSource } from "../src/database/event-source.js"
import { envelope } from "./fixture/event-data.js"
import { tmpdir } from "./fixture/tmpdir.js"
import { Manifest } from "../src/database/event-source-v1.js"
import { payloads, sourceDDL, membershipSQL } from "./fixture/event-source.js"
import { stat, readFile } from "node:fs/promises"
import { setImmediate } from "node:timers/promises"

const row = {
  id: "evt_test",
  aggregate_id: "ses_test",
  seq: 0,
  type: "session.next.synthetic.1",
  data: JSON.stringify({ sessionID: "ses_test", timestamp: 100, messageID: "msg_test", text: "hello" }),
}

test("scans complete source read models without treating raw extensions as typed facts", async () => {
  await using dir = await tmpdir()
  const path = `${dir.path}/read-models.sqlite`
  const db = new Database(path)
  try {
    db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',0,NULL)")
    db.query("INSERT INTO event VALUES (?, ?, ?, ?, ?)").run(row.id, row.aggregate_id, row.seq, row.type, row.data)
    const snapshot = await EventSource.scan({ path, maxBytes: 65536 })
    expect(snapshot.readModels.sessions[0]?.payload.title).toBe("Fixture")
    expect(snapshot.readModels.sessions[0]?.raw.directory).toBe("/synthetic")
    expect(snapshot.readModels.inputs).toEqual([])
    db.exec("UPDATE session SET model='not JSON'")
    await expect(EventSource.scan({ path, maxBytes: 65536 })).rejects.toThrow()
  } finally {
    db.close()
  }
})

test("full source witnesses reject ancestry cycles and inputs without their admission fact", async () => {
  await using dir = await tmpdir()
  const path = `${dir.path}/invalid-witness.sqlite`
  using db = new Database(path)
  db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',0,NULL)")
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(row.id, row.aggregate_id, 0, row.type, row.data)
  db.exec("UPDATE session SET parent_id=id")
  await expect(EventSource.scan({ path, maxBytes: 65536 })).rejects.toThrow("ancestry cycle")
  db.exec("UPDATE session SET parent_id=NULL")
  db.query("INSERT INTO session_input VALUES (?,?,?,?,?,?,?)").run(
    "msg_test",
    "ses_test",
    '{"text":"hello"}',
    "queue",
    0,
    null,
    100,
  )
  await expect(EventSource.scan({ path, maxBytes: 65536 })).rejects.toThrow("admission witness")
})

test("validates pinned payload schema, retains irreducible fields and does not add a created timestamp", () => {
  expect<unknown>(EventSource.validate(row)).toEqual({
    ...row,
    data: JSON.parse(row.data),
    payload: JSON.parse(row.data),
  })
})

test("unknown extension fields cannot supply validated relationship or causal authority", async () => {
  await using dir = await tmpdir()
  const path = `${dir.path}/extensions.sqlite`
  const db = new Database(path)
  try {
    db.exec(sourceDDL + membershipSQL)
    const data = {
      ...JSON.parse(row.data),
      info: null,
      assistantMessageID: "msg_not_a_real_assistant",
      part: { id: "prt_unowned", sessionID: "ses_other", messageID: "msg_orphan" },
      partID: "prt_unowned",
      revert: { messageID: "msg_orphan" },
      callID: "invented-call",
    }
    expect(EventSource.validate({ ...row, data: JSON.stringify(data) }).data).toEqual(data)
    db.query("INSERT INTO event VALUES (?, ?, ?, ?, ?)").run(
      row.id,
      row.aggregate_id,
      row.seq,
      row.type,
      JSON.stringify(data),
    )
    db.exec("INSERT INTO event_sequence VALUES ('ses_test', 0, NULL)")
    const snapshot = await EventSource.scan({ path, maxBytes: 65536 })
    expect(snapshot.events[0]?.data).toEqual(data)
    expect(snapshot.events).toHaveLength(1)
  } finally {
    db.close()
  }
})

test("refuses incomplete known payloads, native names, wrong versions and aggregate mismatch", () => {
  for (const changed of [
    { data: JSON.stringify({ sessionID: "ses_test" }) },
    { type: "session.synthetic.1" },
    { type: "session.next.step.ended.1" },
    { aggregate_id: "ses_other" },
    { seq: 0.5 },
    { id: "not-event" },
  ])
    expect(() => EventSource.validate({ ...row, ...changed })).toThrow()
})

test("covers exactly all 35 pinned source definitions with complete positive and missing-field negative payloads", () => {
  expect([...Manifest.keys()].sort()).toEqual(Object.keys(payloads).sort())
  expect(Manifest.size).toBe(35)
  for (const [type, data] of Object.entries(payloads)) {
    const source = { ...row, type, data: JSON.stringify(data) }
    expect<unknown>(EventSource.validate(source).data).toEqual(data)
    expect(() => EventSource.validate({ ...source, data: '{"sessionID":"ses_test"}' })).toThrow()
    expect(() => EventSource.validate({ ...source, data: JSON.stringify({ ...data, sessionID: 5 }) })).toThrow()
  }
})

test("retains original nested extension fields, defaults absent and scheduled origin without native authority", () => {
  const data = {
    ...payloads["message.updated.1"],
    future: { retained: null },
    info: { ...payloads["message.updated.1"].info, extension: { retained: [null] } },
  }
  expect<unknown>(EventSource.validate({ ...row, type: "message.updated.1", data: JSON.stringify(data) }).data).toEqual(
    data,
  )
  expect(() =>
    EventSource.validate({
      ...row,
      type: "session.created.1",
      data: JSON.stringify({
        ...payloads["session.created.1"],
        info: { ...payloads["session.created.1"].info, title: 3 },
      }),
    }),
  ).toThrow()
  expect(() =>
    EventSource.validate({
      ...row,
      type: "session.next.tool.progress.1",
      data: JSON.stringify({ ...payloads["session.next.tool.progress.1"], content: [{ type: "file", uri: 7 }] }),
    }),
  ).toThrow()
})

test("validates all twelve legacy part variants and all four legacy tool states without dropping their detail", () => {
  const base = { id: "prt_test", sessionID: "ses_test", messageID: "msg_test" }
  const variants = [
    { type: "text", text: "text", time: { start: 1, end: 2 }, metadata: { nested: null } },
    { type: "reasoning", text: "reason", time: { start: 1 }, metadata: {} },
    {
      type: "file",
      mime: "text/plain",
      url: "data:text/plain;base64,",
      source: {
        type: "symbol",
        text: { value: "source", start: 0.5, end: 3.5 },
        path: "file",
        name: "name",
        kind: 1,
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
      },
    },
    { type: "agent", name: "offline", source: { value: "source", start: 0, end: 1 } },
    { type: "compaction", auto: false, overflow: true, tail_start_id: "msg_test" },
    {
      type: "subtask",
      prompt: "prompt",
      description: "description",
      agent: "offline",
      model: { providerID: "offline", modelID: "model" },
      command: "never executed",
    },
    {
      type: "retry",
      attempt: 1,
      error: { name: "APIError", data: { message: "retry", isRetryable: true } },
      time: { created: 1 },
    },
    { type: "step-start", snapshot: "snapshot" },
    {
      type: "step-finish",
      reason: "stop",
      cost: 1,
      tokens: { total: 5, input: 1, output: 1, reasoning: 1, cache: { read: 1, write: 1 } },
    },
    { type: "snapshot", snapshot: "snapshot" },
    { type: "patch", hash: "hash", files: ["file"] },
    ...[
      { status: "pending", input: { original: null }, raw: "{}" },
      { status: "running", input: { original: null }, time: { start: 1 }, metadata: { partial: "retained" } },
      {
        status: "completed",
        input: { original: null },
        output: "output",
        title: "title",
        metadata: {},
        time: { start: 1, end: 2, compacted: 3 },
        attachments: [
          { ...base, id: "prt_attachment", type: "file", mime: "text/plain", url: "data:text/plain;base64," },
        ],
      },
      {
        status: "error",
        input: { original: null },
        error: "failure",
        time: { start: 1, end: 2 },
        metadata: { partial: "retained" },
      },
    ].map((state) => ({ type: "tool", callID: "call", tool: "offline", state })),
  ]
  expect(new Set(variants.map((part) => part.type)).size).toBe(12)
  for (const variant of variants) {
    const data = { sessionID: "ses_test", part: { ...base, ...variant }, time: 2 }
    expect<unknown>(
      EventSource.validate({ ...row, type: "message.part.updated.1", data: JSON.stringify(data) }).data,
    ).toEqual(data)
    expect(() =>
      EventSource.validate({
        ...row,
        type: "message.part.updated.1",
        data: JSON.stringify({ ...data, part: { ...data.part, messageID: 5 } }),
      }),
    ).toThrow()
  }
})

test("validates all eight legacy assistant error payloads and preserves encoded format defaults as absent", () => {
  const errors = [
    { name: "ProviderAuthError", data: { providerID: "offline", message: "auth" } },
    { name: "UnknownError", data: { message: "unknown", ref: "retained" } },
    { name: "MessageOutputLengthError", data: {} },
    { name: "MessageAbortedError", data: { message: "aborted" } },
    { name: "StructuredOutputError", data: { message: "invalid", retries: 2 } },
    { name: "ContextOverflowError", data: { message: "overflow", responseBody: "retained" } },
    { name: "ContentFilterError", data: { message: "filtered" } },
    {
      name: "APIError",
      data: {
        message: "failed",
        isRetryable: true,
        statusCode: 500,
        responseHeaders: { synthetic: "retained" },
        responseBody: "retained",
        metadata: { extra: "retained" },
      },
    },
  ]
  for (const error of errors) {
    const data = {
      sessionID: "ses_test",
      info: {
        id: "msg_assistant",
        sessionID: "ses_test",
        role: "assistant",
        time: { created: 1, completed: 2 },
        error,
        parentID: "msg_test",
        modelID: "model",
        providerID: "offline",
        mode: "mode",
        agent: "offline",
        path: { cwd: "/synthetic", root: "/synthetic" },
        cost: 0,
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        structured: null,
      },
    }
    expect<unknown>(
      EventSource.validate({ ...row, type: "message.updated.1", data: JSON.stringify(data) }).data,
    ).toEqual(data)
    expect(() =>
      EventSource.validate({
        ...row,
        type: "message.updated.1",
        data: JSON.stringify({ ...data, info: { ...data.info, error: { name: error.name, data: null } } }),
      }),
    ).toThrow()
  }
  const data = {
    ...payloads["message.updated.1"],
    info: { ...payloads["message.updated.1"].info, format: { type: "json_schema", schema: { type: "object" } } },
  }
  expect<unknown>(EventSource.validate({ ...row, type: "message.updated.1", data: JSON.stringify(data) }).data).toEqual(
    data,
  )
})

test("reads explicitly supplied mixed source in a read-only transaction without changing bytes", async () => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',1,NULL)")
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(row.id, row.aggregate_id, 0, row.type, row.data)
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(
    "evt_second",
    row.aggregate_id,
    1,
    row.type,
    envelope(Buffer.from(row.data)),
  )
  const before = await Bun.file(path).arrayBuffer()
  const result = await EventSource.scan({ path, maxBytes: 100000, pageSize: 1 })
  expect(result).toMatchObject({
    events: [
      { id: "evt_test", seq: 0 },
      { id: "evt_second", seq: 1 },
    ],
  })
  expect(await Bun.file(path).arrayBuffer()).toEqual(before)
})

test.each([
  ["interior gap", "UPDATE event SET seq=2 WHERE seq=1; UPDATE event_sequence SET seq=2"],
  ["reserved prefix", "UPDATE event SET seq=seq+1; UPDATE event_sequence SET seq=2"],
  ["watermark", "UPDATE event_sequence SET seq=10"],
  ["owner", "UPDATE event_sequence SET owner_id=''"],
  ["missing owner", "DELETE FROM event_sequence"],
  ["divergent ID", "UPDATE event SET id='evt_test' WHERE seq=1"],
  ["unknown type", "UPDATE event SET type='unknown.1' WHERE seq=1"],
  ["source membership", "DELETE FROM session"],
  ["source project", "DELETE FROM project"],
  ["orphan part", "INSERT INTO part(id,session_id,message_id) VALUES ('prt_missing','ses_test','msg_missing')"],
  ["foreign message", "INSERT INTO message(id,session_id) VALUES ('msg_test','ses_other')"],
])("refuses %s before returning a source plan and closes without writes", async (_name, mutation) => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',1,NULL)")
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(row.id, row.aggregate_id, 0, row.type, row.data)
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run("evt_second", row.aggregate_id, 1, row.type, row.data)
  db.exec(mutation)
  const before = await readFile(path)
  const mode = (await stat(path)).mode
  await expect(EventSource.scan({ path, maxBytes: 100000, pageSize: 1 })).rejects.toThrow()
  expect(await readFile(path)).toEqual(before)
  expect((await stat(path)).mode).toBe(mode)
  // A fresh exclusive transaction is also a real SQLite closure check, not a mocked close counter.
  db.exec("BEGIN EXCLUSIVE; ROLLBACK")
})

test("interrupts a paged snapshot, releases the read lock and respects row bounds", async () => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',-1,NULL)")
  for (let index = 0; index < 50; index++) db.query("INSERT INTO project(id) VALUES (?)").run(`project_${index}`)
  await EventSource.scan({ path, maxBytes: 100000, pageSize: 1 })
  const signal = new AbortController()
  const scan = EventSource.scan({ path, maxBytes: 100000, pageSize: 1, signal: signal.signal })
  await setImmediate()
  await setImmediate()
  signal.abort(new Error("owned interruption"))
  // Bun's rejects matcher can strand this already-running setImmediate chain. Join it before asserting.
  const failure = await scan.then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(Error)
  expect(failure instanceof Error && failure.message).toBe("owned interruption")
  db.exec("BEGIN EXCLUSIVE; ROLLBACK")
  db.exec("INSERT INTO project(id) VALUES ('other')")
  await expect(EventSource.scan({ path, maxBytes: 100000, maxRows: 1 })).rejects.toThrow("row limit")
})

test("deduplicates exact logical retries across TEXT and OCEZ but refuses payload divergence", async () => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',0,NULL)")
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(row.id, row.aggregate_id, 0, row.type, row.data)
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(
    row.id,
    row.aggregate_id,
    0,
    row.type,
    envelope(Buffer.from(row.data)),
  )
  const result = await EventSource.scan({ path, maxBytes: 100000 })
  expect(result.events).toHaveLength(1)
  expect(result.scannedRows).toBe(2)
  db.query("UPDATE event SET data=? WHERE rowid=2").run(
    JSON.stringify({ ...payloads["session.next.synthetic.1"], text: "different" }),
  )
  await expect(EventSource.scan({ path, maxBytes: 100000 })).rejects.toThrow("duplicate divergence")
})

test("holds one coherent snapshot across a concurrent WAL commit", async () => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;" +
      sourceDDL +
      membershipSQL +
      "INSERT INTO event_sequence VALUES ('ses_test',0,NULL)",
  )
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(row.id, row.aggregate_id, 0, row.type, row.data)
  for (let index = 0; index < 50; index++) db.query("INSERT INTO project(id) VALUES (?)").run(`project_${index}`)
  // Warm module loading, then the scan yields between single-row pages of this same transaction.
  await EventSource.scan({ path, maxBytes: 100000, pageSize: 1 })
  const pending = EventSource.scan({ path, maxBytes: 100000, pageSize: 1 })
  await setImmediate()
  await setImmediate()
  db.exec("BEGIN IMMEDIATE; UPDATE event_sequence SET seq=1")
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run("evt_concurrent", row.aggregate_id, 1, row.type, row.data)
  db.exec("COMMIT")
  const snapshot = await pending
  expect(snapshot.events.map((event) => event.id)).toEqual(["evt_test"])
  expect(snapshot.owners[0].seq).toBe(0)
  expect((await EventSource.scan({ path, maxBytes: 100000 })).events).toHaveLength(2)
  const before = await Promise.all(
    [path, path + "-wal"].map(async (file) => ({ data: await readFile(file), mode: (await stat(file)).mode })),
  )
  await EventSource.scan({ path, maxBytes: 100000, pageSize: 1 })
  const after = await Promise.all(
    [path, path + "-wal"].map(async (file) => ({ data: await readFile(file), mode: (await stat(file)).mode })),
  )
  expect(after).toEqual(before)
})

test("refuses aggregate payload allocation beyond the explicit snapshot byte budget", async () => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',0,NULL)")
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(row.id, row.aggregate_id, 0, row.type, row.data)
  await expect(EventSource.scan({ path, maxBytes: 100000, maxTotalBytes: 8 })).rejects.toThrow("snapshot byte limit")
})

test.each([
  "session.next.tool.success.1",
  "session.next.shell.ended.1",
  "session.next.text.ended.1",
  "session.next.reasoning.ended.1",
] as const)("refuses %s without its causal start", async (type) => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  db.exec(
    sourceDDL +
      membershipSQL +
      "INSERT INTO event_sequence VALUES ('ses_test',0,NULL); INSERT INTO message(id,session_id) VALUES ('msg_assistant','ses_test')",
  )
  db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(
    row.id,
    row.aggregate_id,
    0,
    type,
    JSON.stringify(payloads[type]),
  )
  await expect(EventSource.scan({ path, maxBytes: 100000 })).rejects.toThrow("causal")
})

test("does not skip negative physical rowids and fatally decodes SQLite TEXT bytes", async () => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',0,NULL)")
  db.query("INSERT INTO event(rowid,id,aggregate_id,seq,type,data) VALUES (-1,?,?,?,?,?)").run(
    row.id,
    row.aggregate_id,
    0,
    row.type,
    row.data,
  )
  expect((await EventSource.scan({ path, maxBytes: 100000 })).events).toHaveLength(1)
  db.exec("UPDATE event SET data=CAST(X'7B2278223A22FF227D' AS TEXT)")
  await expect(EventSource.scan({ path, maxBytes: 100000 })).rejects.toThrow()
})

test("validates an ordered source tool failure with its original input, durable partial progress and source IDs intact", async () => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  const types = [
    "session.next.step.started.1",
    "session.next.tool.input.started.1",
    "session.next.tool.input.ended.1",
    "session.next.tool.called.1",
    "session.next.tool.progress.1",
    "session.next.tool.failed.1",
    "session.next.step.failed.2",
  ] as const
  db.exec(sourceDDL + membershipSQL)
  db.query("INSERT INTO event_sequence VALUES ('ses_test',?,NULL)").run(types.length - 1)
  types.forEach((type, seq) =>
    db
      .query("INSERT INTO event VALUES (?,?,?,?,?)")
      .run(
        `evt_${seq}`,
        "ses_test",
        seq,
        type,
        seq % 2 ? envelope(Buffer.from(JSON.stringify(payloads[type]))) : JSON.stringify(payloads[type]),
      ),
  )
  const result = await EventSource.scan({ path, maxBytes: 100000, pageSize: 1 })
  expect(result.events.map((event) => event.type)).toEqual([...types])
  expect(result.events[4].data).toEqual(payloads["session.next.tool.progress.1"])
  expect(result.events[3].data).toEqual(payloads["session.next.tool.called.1"])
  db.query("UPDATE event SET data=? WHERE seq=3").run(
    JSON.stringify({ ...payloads["session.next.tool.called.1"], callID: "call_other" }),
  )
  await expect(EventSource.scan({ path, maxBytes: 100000 })).rejects.toThrow("causal")
})

test.each(["legacy revert message", "legacy revert part", "compaction tail", "tool attachment"])(
  "refuses a broken nested %s relationship",
  async (kind) => {
    await using dir = await tmpdir()
    const path = dir.path + "/source.sqlite"
    using db = new Database(path)
    db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',1,NULL)")
    db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(
      "evt_message",
      "ses_test",
      0,
      "message.updated.1",
      JSON.stringify(payloads["message.updated.1"]),
    )
    const session = payloads["session.updated.1"]
    const part = payloads["message.part.updated.1"]
    const data = kind.startsWith("legacy")
      ? {
          ...session,
          info: {
            ...session.info,
            revert: {
              messageID: kind === "legacy revert message" ? "msg_missing" : "msg_test",
              ...(kind === "legacy revert part" ? { partID: "prt_missing" } : {}),
            },
          },
        }
      : {
          ...part,
          part: {
            ...part.part,
            ...(kind === "compaction tail"
              ? { type: "compaction", auto: false, tail_start_id: "msg_missing" }
              : {
                  type: "tool",
                  callID: "call",
                  tool: "offline",
                  state: {
                    status: "completed",
                    input: {},
                    output: "output",
                    title: "title",
                    metadata: {},
                    time: { start: 1, end: 2 },
                    attachments: [
                      {
                        id: "prt_attachment",
                        sessionID: "ses_test",
                        messageID: "msg_missing",
                        type: "file",
                        mime: "text/plain",
                        url: "data:text/plain;base64,",
                      },
                    ],
                  },
                }),
          },
        }
    db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(
      "evt_nested",
      "ses_test",
      1,
      kind.startsWith("legacy") ? "session.updated.1" : "message.part.updated.1",
      JSON.stringify(data),
    )
    await expect(EventSource.scan({ path, maxBytes: 100000 })).rejects.toThrow("relationship")
  },
)

test("validates legacy and message-scoped next-content revert boundaries without dropping their source IDs", async () => {
  await using dir = await tmpdir()
  const path = dir.path + "/source.sqlite"
  using db = new Database(path)
  db.exec(sourceDDL + membershipSQL + "INSERT INTO event_sequence VALUES ('ses_test',6,NULL)")
  const legacy = {
    ...payloads["session.updated.1"],
    info: { ...payloads["session.updated.1"].info, revert: { messageID: "msg_test", partID: "prt_test" } },
  }
  const next = { ...payloads["session.next.revert.staged.1"], revert: { messageID: "msg_assistant", partID: "text" } }
  const items = [
    ["message.updated.1", payloads["message.updated.1"]],
    ["message.part.updated.1", payloads["message.part.updated.1"]],
    ["session.updated.1", legacy],
    ["session.next.step.started.1", payloads["session.next.step.started.1"]],
    ["session.next.text.started.1", payloads["session.next.text.started.1"]],
    ["session.next.text.ended.1", payloads["session.next.text.ended.1"]],
    ["session.next.revert.staged.1", next],
  ] as const
  items.forEach(([type, data], seq) =>
    db.query("INSERT INTO event VALUES (?,?,?,?,?)").run(`evt_${seq}`, "ses_test", seq, type, JSON.stringify(data)),
  )
  const result = await EventSource.scan({ path, maxBytes: 100000, pageSize: 1 })
  expect<unknown>(result.events[2].data).toEqual(legacy)
  expect<unknown>(result.events[6].data).toEqual(next)
  db.query("UPDATE event SET data=? WHERE seq=6").run(
    JSON.stringify({ ...next, revert: { ...next.revert, partID: "missing" } }),
  )
  await expect(EventSource.scan({ path, maxBytes: 100000 })).rejects.toThrow("revert part relationship")
})
