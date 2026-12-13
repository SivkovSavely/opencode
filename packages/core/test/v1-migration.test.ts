import { describe, expect, test } from "bun:test"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { Database } from "@opencode/core/database/database"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { TranscriptSearch } from "@opencode/core/session/transcript-search"
import { SessionBlob } from "@opencode/core/session/blob"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionQueueMigration } from "@opencode/core/session/queue-migration"
import { Project } from "@opencode/core/project"
import { Agent } from "@opencode/schema/agent"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Cause, Effect, Exit, Fiber, Layer, Logger, Schedule, Schema, Scope } from "effect"
import { eq, sql } from "drizzle-orm"
import type { SqlClient } from "effect/sql/SqlClient"
import { tmpdir } from "./fixture/tmpdir"
import { initRepo } from "./fixture/git"
import { encodedEventPayloads } from "./fixture/encoded-events"
import fs from "fs/promises"
import path from "path"
import { promptSearchItems, searchMessages, parseMessageSearch } from "../../app/src/session/timeline/message-search"

const makeDb = EffectDrizzleSqlite.makeWithDefaults()
const run = <A, E>(effect: Effect.Effect<A, E, SqlClient | Scope.Scope | Global.Service>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* Effect.promise(() => tmpdir())
        yield* Effect.addFinalizer(() => Effect.promise(() => directory[Symbol.asyncDispose]()))
        return yield* effect.pipe(
          Effect.provideService(Global.Service, Global.make({ data: directory.path })),
          Effect.provide(SqliteClient.layer({ filename: ":memory:", disableWAL: true })),
        )
      }),
    ),
  )

const session = (
  overrides: Partial<V1Migration.TransformInput["session"]> = {},
): V1Migration.TransformInput["session"] => ({
  id: SessionSchema.ID.make("ses_test"),
  project_id: Project.ID.global,
  workspace_id: null,
  parent_id: null,
  bookmarked: false,
  fork_session_id: null,
  fork_boundary: null,
  slug: "test",
  directory: "/tmp/test",
  path: null,
  title: "Test",
  version: "1",
  share_url: null,
  summary_additions: null,
  summary_deletions: null,
  summary_files: null,
  summary_diffs: null,
  metadata: null,
  cost: 99,
  tokens_input: 99,
  tokens_output: 99,
  tokens_reasoning: 99,
  tokens_cache_read: 99,
  tokens_cache_write: 99,
  revert: null,
  permission: null,
  agent: null,
  model: null,
  time_created: 1,
  time_updated: 2,
  time_busy: null,
  time_idle: null,
  time_viewed: null,
  idle_outcome: null,
  time_compacting: 3,
  time_archived: null,
  time_suspended: null,
  resume_attempts: 0,
  ...overrides,
})

const user = (id: string, overrides: Record<string, unknown> = {}, time = 10): V1Migration.SourceMessage => ({
  id,
  session_id: "ses_test",
  time_created: time,
  time_updated: time + 1,
  data: JSON.stringify({
    role: "user",
    time: { created: time },
    agent: "build",
    model: { providerID: "provider", modelID: "model" },
    ...overrides,
  }),
})

const assistant = (
  id: string,
  parentID: string,
  overrides: Record<string, unknown> = {},
  time = 20,
): V1Migration.SourceMessage => ({
  id,
  session_id: "ses_test",
  time_created: time,
  time_updated: time + 1,
  data: JSON.stringify({
    role: "assistant",
    time: { created: time, completed: time + 5 },
    parentID,
    modelID: "model",
    providerID: "provider",
    mode: "build",
    agent: "build",
    path: { cwd: "/tmp/test", root: "/tmp/test" },
    cost: 1,
    tokens: { total: 10, input: 2, output: 3, reasoning: 4, cache: { read: 5, write: 6 } },
    ...overrides,
  }),
})

const part = (id: string, messageID: string, data: Record<string, unknown> | string): V1Migration.SourcePart => ({
  id,
  message_id: messageID,
  session_id: "ses_test",
  time_created: 1,
  time_updated: 2,
  data: typeof data === "string" ? data : JSON.stringify(data),
})

const transform = (messages: V1Migration.SourceMessage[], parts: V1Migration.SourcePart[], info = session()) => {
  const result = V1Migration.transformSession({ session: info, messages, parts })
  result.messages.forEach((row) =>
    Schema.decodeUnknownSync(SessionMessage.Info)({ id: row.id, type: row.type, ...row.data }),
  )
  return result
}

describe("V1Migration.transformSession", () => {
  test("F003 searches migrated ordinary prompts without synthetic/ignored text or identity/date drift", () => {
    const mixed = user("msg_000000000004aaaaaaaaaaaaaa", {}, 1_700_000_000_000)
    const attachment = user("msg_000000000005aaaaaaaaaaaaaa", {}, 1_700_000_000_001)
    const empty = user("msg_000000000006aaaaaaaaaaaaaa", {}, 1_700_000_000_002)
    const result = transform(
      [empty, attachment, mixed],
      [
        part("prt_1", mixed.id, { type: "text", text: " first\n\tpart " }),
        part("prt_2", mixed.id, { type: "text", text: "invisible ignored", ignored: true }),
        part("prt_3", mixed.id, { type: "text", text: "invisible synthetic", synthetic: true }),
        part("prt_4", mixed.id, { type: "text", text: "second\u00a0part" }),
        part("prt_5", attachment.id, {
          type: "file",
          mime: "text/plain",
          filename: "notes.txt",
          url: "data:text/plain;base64,aGk=",
        }),
        part("prt_6", empty.id, { type: "text", text: "", ignored: true }),
      ],
    )
    const messages = result.messages.map((row) =>
      Schema.encodeSync(SessionMessage.Info)(
        Schema.decodeUnknownSync(SessionMessage.Info)({ id: row.id, type: row.type, ...row.data }),
      ),
    )
    const items = promptSearchItems(messages.filter((message) => message.type === "user"))
    expect(
      items.map((item) => ({ id: item.id, text: item.text, created: item.created, attachment: item.attachment })),
    ).toEqual([
      { id: mixed.id, text: "first part second part", created: 1_700_000_000_000, attachment: false },
      { id: attachment.id, text: "", created: 1_700_000_000_001, attachment: true },
      { id: empty.id, text: "", created: 1_700_000_000_002, attachment: false },
    ])
    expect(searchMessages(items, parseMessageSearch("invisible"))).toEqual([])
    expect(searchMessages(items, parseMessageSearch("second part")).map((item) => item.id)).toEqual([mixed.id])
    expect(searchMessages(items, parseMessageSearch("")).map((item) => item.id)).toEqual([
      mixed.id,
      attachment.id,
      empty.id,
    ])
    expect(messages.find((message) => message.type === "synthetic")?.id).not.toBe(mixed.id)
  })

  test("reloads retained V1 raw details through the native message schema without changing identity or values", () => {
    const parent = user("msg_000000000007aaaaaaaaaaaaaa")
    const message = assistant("msg_000000000008aaaaaaaaaaaaaa", parent.id)
    const raw = {
      input: null,
      providerExecuted: true,
      hasResult: true,
      result: false,
      outputPaths: ["/not/read"],
      attachments: [{ type: "file", mime: "text/plain", filename: "out.txt", url: "file:///not/read" }],
    }
    const result = transform(
      [parent, message],
      [
        part("prt_raw", message.id, {
          type: "tool",
          callID: "call_original",
          tool: "read",
          metadata: { provider: true },
          state: {
            status: "completed",
            input: { filePath: "/original" },
            output: "  exact\n\toutput  ",
            title: "Alias",
            metadata: { __opencode_raw_tool_details: raw },
            time: { start: 31, end: 32 },
          },
        }),
      ],
    )
    const row = result.messages[1]
    const reloaded = Schema.decodeUnknownSync(SessionMessage.Info)(
      JSON.parse(JSON.stringify({ id: row.id, type: row.type, ...row.data })),
    )
    expect(reloaded).toMatchObject({
      content: [
        {
          type: "tool",
          id: "call_original",
          name: "read",
          native: { provider: true },
          state: {
            status: "completed",
            input: { filePath: "/original" },
            content: [{ type: "text", text: "  exact\n\toutput  " }],
            metadata: { __opencode_raw_tool_details: raw },
          },
        },
      ],
    })
  })

  test("maps ordinary user text, agents, ignored fields, order, and timestamps", () => {
    const message = user("msg_000000000001aaaaaaaaaaaaaa", {
      system: "discard",
      tools: { read: false },
      summary: { title: "discard", diffs: [] },
    })
    const result = transform(
      [message],
      [
        part("prt_4", message.id, { type: "agent", name: "review" }),
        part("prt_2", message.id, { type: "text", text: "ignored", ignored: true }),
        part("prt_3", message.id, { type: "agent", name: "build", source: { value: "@build", start: 2, end: 8 } }),
        part("prt_1", message.id, { type: "text", text: "first" }),
        part("prt_5", message.id, { type: "text", text: "second" }),
      ],
    )
    expect(result.messages).toEqual([
      {
        id: message.id,
        session_id: "ses_test",
        type: "user",
        seq: 0,
        time_created: 10,
        time_updated: 11,
        data: {
          text: "firstsecond",
          experimental: {
            textParts: [
              { id: "prt_1", text: "first", timeCreated: 1 },
              { id: "prt_5", text: "second", timeCreated: 1 },
            ],
            filePartIDs: [],
            fileParts: [],
          },
          agents: [{ name: "build", mention: { text: "@build", start: 2, end: 8 } }, { name: "review" }],
          time: { created: 10 },
        },
      },
    ])
    expect(result.watermark).toBe(0)
  })

  test("maps embedded files and deterministic placeholders without external IO", () => {
    const message = user("msg_000000000002aaaaaaaaaaaaaa")
    const result = transform(
      [message],
      [
        part("prt_1", message.id, { type: "text", text: "prompt" }),
        part("prt_2", message.id, {
          type: "file",
          mime: "text/plain",
          filename: "inline.txt",
          url: "data:text/plain,hello%20world",
        }),
        part("prt_3", message.id, {
          type: "file",
          mime: "text/plain",
          url: "data:text/plain;base64,aGk=",
          source: {
            type: "resource",
            clientName: "mcp",
            uri: "resource://item",
            text: { value: "item", start: 1, end: 5 },
          },
        }),
        part("prt_4", message.id, {
          type: "file",
          mime: "text/plain",
          filename: "named.txt",
          url: "file:///tmp/named.txt",
        }),
        part("prt_5", message.id, { type: "file", mime: "application/octet-stream", url: "https://example.test/raw" }),
      ],
    )
    expect(result.messages[0].data).toEqual({
      text: "prompt",
      experimental: {
        textParts: [{ id: "prt_1", text: "prompt", timeCreated: 1 }],
        filePartIDs: ["prt_2", "prt_3"],
        fileParts: [
          { id: "prt_2", name: "inline.txt", timeCreated: 1 },
          { id: "prt_3", timeCreated: 1 },
          {
            id: "prt_4",
            name: "named.txt",
            timeCreated: 1,
            unavailable: "[Attachment unavailable after migration: named.txt (text/plain)]",
          },
          {
            id: "prt_5",
            timeCreated: 1,
            unavailable:
              "[Attachment unavailable after migration: https://example.test/raw (application/octet-stream)]",
          },
        ],
      },
      files: [
        { data: "aGVsbG8gd29ybGQ=", mime: "text/plain", source: { type: "inline" }, name: "inline.txt" },
        {
          data: "aGk=",
          mime: "text/plain",
          source: { type: "uri", uri: "resource://item" },
          mention: { text: "item", start: 1, end: 5 },
        },
      ],
      time: { created: 10 },
    })
  })

  test("maps attachment-only source variants and uses resource URIs as unavailable labels", () => {
    const message = user("msg_000000000049aaaaaaaaaaaaaa")
    const result = transform(
      [message],
      [
        part("prt_1", message.id, {
          type: "file",
          mime: "text/plain",
          url: "data:text/plain,file",
          source: { type: "file", path: "/tmp/a", text: { value: "a", start: 0, end: 1 } },
        }),
        part("prt_2", message.id, {
          type: "file",
          mime: "text/plain",
          url: "data:text/plain,symbol",
          source: {
            type: "symbol",
            path: "/tmp/a",
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            name: "a",
            kind: 1,
            text: { value: "symbol", start: 2, end: 8 },
          },
        }),
        part("prt_3", message.id, {
          type: "file",
          mime: "application/json",
          url: "https://example.test/resource",
          source: {
            type: "resource",
            clientName: "mcp",
            uri: "resource://fallback",
            text: { value: "resource", start: 0, end: 8 },
          },
        }),
      ],
    )
    expect(result.messages[0].data).toEqual({
      text: "",
      experimental: {
        textParts: [],
        filePartIDs: ["prt_1", "prt_2"],
        fileParts: [
          { id: "prt_1", timeCreated: 1 },
          { id: "prt_2", timeCreated: 1 },
          {
            id: "prt_3",
            unavailable: "[Attachment unavailable after migration: resource://fallback (application/json)]",
            timeCreated: 1,
          },
        ],
      },
      files: [
        {
          data: "ZmlsZQ==",
          mime: "text/plain",
          source: { type: "inline" },
          mention: { text: "a", start: 0, end: 1 },
        },
        {
          data: "c3ltYm9s",
          mime: "text/plain",
          source: { type: "inline" },
          mention: { text: "symbol", start: 2, end: 8 },
        },
      ],
      time: { created: 10 },
    })
  })

  test("splits mixed synthetic content deterministically and preserves adjacency", () => {
    const all = user("msg_000000000003aaaaaaaaaaaaaa", {}, 1)
    const mixed = user("msg_000000000004aaaaaaaaaaaaaa", {}, 2)
    const later = user("msg_000000000005aaaaaaaaaaaaaa", {}, 3)
    const parts = [
      part("prt_1", all.id, { type: "text", text: "context", synthetic: true }),
      part("prt_2", mixed.id, { type: "text", text: "hello" }),
      part("prt_3", mixed.id, { type: "text", text: "hidden", synthetic: true }),
      part("prt_4", mixed.id, { type: "text", text: "ignored", synthetic: true, ignored: true }),
      part("prt_5", later.id, { type: "text", text: "later" }),
    ]
    const first = transform([later, mixed, all], parts)
    const second = transform([later, mixed, all], parts)
    expect(first.messages.map((row) => row.type)).toEqual(["synthetic", "user", "synthetic", "user"])
    expect(first.messages[0].id).toBe(all.id)
    expect(first.messages[2].id).not.toBe(mixed.id)
    expect(first.messages[2].id).toBe("msg_000000000004ST20Jh98kGJtjL")
    expect(first.messages[2].id.slice(0, 16)).toBe(mixed.id.slice(0, 16))
    expect(first.messages[2].id).toMatch(/^msg_[0-9A-Za-z]{26}$/)
    expect(first.messages[2].id).toBe(second.messages[2].id)
    expect(first.messages[2].data).toEqual({ text: "hidden", time: { created: 2 } })
    const collision = user(first.messages[2].id, {}, 4)
    const collided = transform(
      [all, mixed, later, collision],
      [...parts, part("prt_6", collision.id, { type: "text", text: "collision" })],
    )
    expect(collided.messages[2].id).not.toBe(first.messages[2].id)
    expect(collided.messages[2].id.slice(0, 16)).toBe(mixed.id.slice(0, 16))
  })

  test("preserves assistant content, model, usage, finish, snapshots, and marker filtering", () => {
    const parent = user("msg_000000000006aaaaaaaaaaaaaa")
    const message = assistant("msg_000000000007aaaaaaaaaaaaaa", parent.id, {
      variant: "fast",
      finish: "stop",
      cost: 2.5,
    })
    const result = transform(
      [parent, message],
      [
        part("prt_1", message.id, { type: "text", text: "", metadata: { separator: true } }),
        part("prt_2", message.id, {
          type: "reasoning",
          text: "think",
          metadata: { provider: 1 },
          time: { start: 21, end: 22 },
        }),
        part("prt_3", message.id, { type: "step-start", snapshot: "snap_start" }),
        part("prt_4", message.id, { type: "snapshot", snapshot: "snap_ignored" }),
        part("prt_5", message.id, { type: "patch", hash: "snap_patch", files: ["a.ts", "b.ts"] }),
        part("prt_6", message.id, { type: "patch", hash: "snap_patch_2", files: ["b.ts", "c.ts"] }),
        part("prt_7", message.id, {
          type: "step-finish",
          reason: "stop",
          snapshot: "snap_end",
          cost: 99,
          tokens: { input: 99, output: 99, reasoning: 99, cache: { read: 99, write: 99 } },
        }),
        part("prt_8", message.id, {
          type: "retry",
          attempt: 1,
          error: { name: "APIError", data: { message: "retry", isRetryable: true } },
          time: { created: 1 },
        }),
      ],
    )
    expect(result.messages[1].data).toEqual({
      agent: "build",
      experimental: { parentMessageID: parent.id },
      model: { id: "model", providerID: "provider", variant: "fast" },
      content: [
        {
          type: "text",
          text: "",
          native: { separator: true },
          experimental: { sourcePartID: "prt_1", timeCreated: 1, searchable: true },
        },
        { type: "reasoning", text: "think", native: { provider: 1 }, time: { created: 21, completed: 22 } },
      ],
      snapshot: { start: "snap_start", end: "snap_end", files: ["a.ts", "b.ts", "c.ts"] },
      finish: "stop",
      cost: 2.5,
      tokens: { input: 2, output: 3, reasoning: 4, cache: { read: 5, write: 6 } },
      time: { created: 20, completed: 25 },
    })
    expect(result.messages[1]).toMatchObject({ time_created: 20, time_updated: 21 })
  })

  test("normalizes every tool state", () => {
    const parent = user("msg_000000000008aaaaaaaaaaaaaa")
    const message = assistant("msg_000000000009aaaaaaaaaaaaaa", parent.id)
    const tool = (id: string, callID: string, state: Record<string, unknown>, metadata?: Record<string, unknown>) =>
      part(id, message.id, { type: "tool", callID, tool: "read", state, ...(metadata ? { metadata } : {}) })
    const result = transform(
      [parent, message],
      [
        tool("prt_1", "pending", { status: "pending", input: { a: 1 }, raw: "{}" }),
        tool("prt_2", "running", {
          status: "running",
          input: { b: 2 },
          metadata: { phase: "read" },
          time: { start: 30 },
        }),
        tool(
          "prt_3",
          "completed",
          {
            status: "completed",
            input: { c: 3 },
            output: "done",
            title: "Read",
            metadata: { result: true },
            time: { start: 31, end: 32 },
            attachments: [
              {
                id: "prt_attachment",
                sessionID: "ses_test",
                messageID: message.id,
                type: "file",
                mime: "text/plain",
                filename: "out.txt",
                url: "file:///out.txt",
              },
            ],
          },
          { provider: true },
        ),
        tool("prt_4", "compacted", {
          status: "completed",
          input: {},
          output: "secret",
          title: "Read",
          metadata: {},
          time: { start: 33, end: 34, compacted: 35 },
          attachments: [],
        }),
        tool("prt_5", "failed", {
          status: "error",
          input: { e: 5 },
          error: "boom",
          metadata: { output: "partial" },
          time: { start: 36, end: 37 },
        }),
        tool("prt_6", "failed-object-output", {
          status: "error",
          input: { f: 6 },
          error: "object output",
          metadata: { output: { nested: true } },
          time: { start: 38, end: 39 },
        }),
      ],
    )
    const content = result.messages[1].data.content
    if (!Array.isArray(content)) throw new Error("Expected assistant content")
    expect(content[0]).toMatchObject({
      id: "pending",
      state: {
        status: "error",
        error: { type: "tool.interrupted", message: "Tool execution was interrupted before V2 migration" },
      },
      time: { created: 1 },
    })
    expect(content[1]).toMatchObject({
      id: "running",
      state: { status: "error", metadata: { phase: "read" } },
      time: { created: 30 },
    })
    expect(content[2]).toMatchObject({
      id: "completed",
      native: { provider: true },
      state: {
        status: "completed",
        content: [
          { type: "text", text: "done" },
          { type: "file", uri: "file:///out.txt", mime: "text/plain", name: "out.txt" },
        ],
        metadata: { result: true },
      },
      time: { created: 31, completed: 32 },
    })
    expect(content[3]).toMatchObject({
      id: "compacted",
      state: { content: [{ type: "text", text: "[Old tool result content cleared]" }] },
    })
    expect(content[4]).toMatchObject({
      id: "failed",
      state: {
        status: "error",
        error: { type: "tool.execution", message: "boom" },
        content: [{ type: "text", text: "partial" }],
        metadata: { output: "partial" },
      },
      time: { created: 36, completed: 37 },
    })
    expect(content[5]).toEqual({
      experimental: { sourcePartID: "prt_6" },
      type: "tool",
      id: "failed-object-output",
      name: "read",
      state: {
        status: "error",
        input: { f: 6 },
        error: { type: "tool.execution", message: "object output" },
        metadata: { output: { nested: true } },
      },
      time: { created: 38, completed: 39 },
    })
  })

  test("appends a legacy tool notice naming only the renamed or removed tools that were called", () => {
    const parent = user("msg_000000000060aaaaaaaaaaaaaa")
    const message = assistant("msg_000000000061aaaaaaaaaaaaaa", parent.id)
    const call = (id: string, tool: string) =>
      part(id, message.id, {
        type: "tool",
        callID: id,
        tool,
        state: { status: "completed", input: {}, output: "ok", title: tool, metadata: {}, time: { start: 1, end: 2 } },
      })
    const result = transform(
      [parent, message],
      [
        call("prt_1", "bash"),
        call("prt_2", "read"),
        call("prt_3", "glob"),
        call("prt_4", "todowrite"),
        call("prt_5", "task"),
        call("prt_6", "apply_patch"),
      ],
    )
    expect(result.messages.map((row) => [row.type, row.seq])).toEqual([
      ["user", 0],
      ["assistant", 1],
      ["system", 2],
    ])
    expect(result.messages[2]).toMatchObject({
      session_id: "ses_test",
      time_created: 20,
      time_updated: 21,
      data: {
        text: [
          "The available tools have changed.",
          "The following tools were renamed and must be called by their new names: `bash` is now `shell`; `task` is now `subagent`; `apply_patch` is now `patch`.",
          "The `subagent` tool takes `agent` instead of `subagent_type` and `sessionID` instead of `task_id`.",
          "The `read` tool now takes `path` instead of `filePath`.",
          "The `todowrite` tool is no longer available by default. Only call it if it is in your tool list.",
        ].join("\n\n"),
        time: { created: 20 },
      },
    })
    expect(result.messages[2]?.id).toMatch(/^msg_/)
    expect(result.watermark).toBe(2)
  })

  test("omits the legacy tool notice when no legacy tools were called or they precede a compaction", () => {
    const parent = user("msg_000000000062aaaaaaaaaaaaaa")
    const message = assistant("msg_000000000063aaaaaaaaaaaaaa", parent.id)
    const call = (id: string, messageID: string, tool: string) =>
      part(id, messageID, {
        type: "tool",
        callID: id,
        tool,
        state: { status: "completed", input: {}, output: "ok", title: tool, metadata: {}, time: { start: 1, end: 2 } },
      })
    expect(transform([parent, message], [call("prt_1", message.id, "glob")]).messages.map((row) => row.type)).toEqual([
      "user",
      "assistant",
    ])

    const compact = user("msg_000000000064aaaaaaaaaaaaaa", {}, 30)
    const summary = assistant("msg_000000000065aaaaaaaaaaaaaa", compact.id, { summary: true, finish: "stop" }, 31)
    const later = user("msg_000000000066aaaaaaaaaaaaaa", {}, 40)
    const answer = assistant("msg_000000000067aaaaaaaaaaaaaa", later.id, {}, 41)
    const result = transform(
      [parent, message, compact, summary, later, answer],
      [
        call("prt_1", message.id, "bash"),
        part("prt_2", compact.id, { type: "compaction", auto: true }),
        part("prt_3", summary.id, { type: "text", text: "summary" }),
        part("prt_4", later.id, { type: "text", text: "again" }),
        call("prt_5", answer.id, "skill"),
        call("prt_6", answer.id, "bash"),
        call("prt_7", answer.id, "edit"),
        call("prt_8", answer.id, "write"),
      ],
    )
    expect(result.messages.map((row) => row.type)).toEqual([
      "user",
      "assistant",
      "compaction",
      "user",
      "assistant",
      "system",
    ])
    expect(result.messages[5]?.data).toMatchObject({
      text: [
        "The available tools have changed.",
        "The `bash` tool is now `shell` and must be called by that name.",
        "The following tools now take `path` instead of `filePath`: `edit`, `write`.",
        "The `skill` tool now takes `id` instead of `name`.",
      ].join("\n\n"),
    })
  })

  test("normalizes assistant errors and finish reasons", () => {
    const parent = user("msg_000000000010aaaaaaaaaaaaaa")
    const cases = [
      ["ProviderAuthError", { providerID: "provider", message: "auth" }, "provider.auth", "auth"],
      ["ContentFilterError", { message: "filtered" }, "provider.content-filter", "filtered"],
      ["ContextOverflowError", { message: "overflow" }, "provider.invalid-request", "overflow"],
      ["StructuredOutputError", { message: "shape", retries: 2 }, "provider.invalid-output", "shape"],
      ["MessageOutputLengthError", {}, "provider.invalid-output", "The model exceeded its output limit"],
      ["MessageAbortedError", { message: "stopped" }, "aborted", "stopped"],
      [
        "APIError",
        { message: "api", statusCode: 503, isRetryable: true, responseBody: "discard" },
        "provider.error",
        "api",
      ],
      ["UnknownError", { message: "unknown", ref: "discard" }, "unknown", "unknown"],
    ] as const
    const messages = cases.map(([name, data], index) =>
      assistant(
        `msg_00000000001${index}aaaaaaaaaaaaaa`,
        parent.id,
        { error: { name, data }, finish: index === 0 ? "new-provider-value" : undefined },
        20 + index,
      ),
    )
    const result = transform([parent, ...messages], [])
    cases.forEach((entry, index) => {
      expect(result.messages[index + 1].data.error).toMatchObject({ type: entry[2], message: entry[3] })
      const error = result.messages[index + 1].data.error
      if (!error || typeof error !== "object") throw new Error("Expected assistant error")
      expect(Object.keys(error).sort()).toEqual(["message", "type"])
    })
    expect(result.messages[1].data.finish).toBe("unknown")
  })

  test("preserves every supported finish reason and omits an absent finish", () => {
    const parent = user("msg_000000000050aaaaaaaaaaaaaa")
    const finishes = ["stop", "length", "tool-calls", "content-filter", "error", "unknown", undefined] as const
    const result = transform(
      [
        parent,
        ...finishes.map((finish, index) =>
          assistant(`msg_00000000005${index + 1}aaaaaaaaaaaaaa`, parent.id, finish ? { finish } : {}, 20 + index),
        ),
      ],
      [],
    )
    expect(result.messages.slice(1).map((row) => row.data.finish)).toEqual([...finishes])
  })

  test("filters subtasks, collapses compactions, and keeps contiguous sequences", () => {
    const subtask = user("msg_000000000020aaaaaaaaaaaaaa", {}, 1)
    const taskAssistant = assistant("msg_000000000021aaaaaaaaaaaaaa", subtask.id, {}, 2)
    const compact = user("msg_000000000022aaaaaaaaaaaaaa", {}, 3)
    const unrelated = assistant("msg_000000000023aaaaaaaaaaaaaa", subtask.id, {}, 4)
    const summary = assistant("msg_000000000024aaaaaaaaaaaaaa", compact.id, { summary: true, finish: "stop" }, 5)
    const result = transform(
      [summary, compact, unrelated, taskAssistant, subtask],
      [
        part("prt_1", subtask.id, { type: "subtask", prompt: "work", description: "work", agent: "build" }),
        part("prt_2", taskAssistant.id, {
          type: "tool",
          callID: "task",
          tool: "task",
          state: {
            status: "completed",
            input: {},
            output: "done",
            title: "Task",
            metadata: {},
            time: { start: 1, end: 2 },
          },
        }),
        part("prt_3", unrelated.id, { type: "text", text: "keep" }),
        part("prt_4", compact.id, { type: "compaction", auto: false }),
        part("prt_5", summary.id, { type: "text", text: "summary" }),
        part("prt_6", summary.id, { type: "text", text: "" }),
      ],
    )
    expect(result.messages.map((row) => [row.type, row.seq])).toEqual([
      ["compaction", 0],
      ["assistant", 1],
    ])
    expect(result.messages[0]).toMatchObject({
      id: compact.id,
      time_created: 3,
      time_updated: 6,
      data: { status: "completed", reason: "manual", summary: "summary" },
    })
  })

  test("F058 keeps session selection from a legacy user when the durable duplicate lacks it", () => {
    const source = user("msg_000000000001aaaaaaaaaaaaaa", {
      agent: "plan",
      model: { providerID: "provider", modelID: "model", variant: "fast" },
    })
    const data = { text: "durable", time: { created: 10 } }
    const result = V1Migration.transformSession({
      session: session(),
      messages: [source],
      parts: [part("prt_1", source.id, { type: "text", text: "legacy" })],
      durableMessages: [{ ...source, type: "user", seq: 0, data: JSON.stringify(data) }],
    })
    expect(result.messages.map((row) => row.data)).toEqual([data])
    expect(result.session).toMatchObject({
      agent: "plan",
      model: { providerID: "provider", id: "model", variant: "fast" },
    })
  })

  test("F058 preserves historical user formats and defaults only omitted retry counts", () => {
    const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }
    const read = (format?: unknown) => {
      const message = user("msg_000000000001aaaaaaaaaaaaaa", { format })
      const [row] = transform([message], [part("prt_1", message.id, { type: "text", text: "answer" })]).messages
      return Schema.decodeUnknownSync(SessionMessage.User)({ id: row.id, type: row.type, ...row.data })
    }
    expect(read()).not.toHaveProperty("format")
    expect(read({ type: "text" }).format).toEqual({ type: "text" })
    const json = { type: "json_schema", schema }
    expect(read(json).format).toEqual({ ...json, retryCount: 2 })
    expect(read({ ...json, retryCount: 0 }).format).toEqual({ ...json, retryCount: 0 })
  })

  test("F058 refuses unsupported or malformed output formats instead of dropping them", () => {
    for (const format of [{ type: "json_schema", schema: {}, retryCount: -1 }, { type: "json_schema" }, null]) {
      expect(() => transform([user("msg_000000000001aaaaaaaaaaaaaa", { format })], [])).toThrow(/format/)
    }
    const request = user("msg_000000000001aaaaaaaaaaaaaa", { format: { type: "text" } })
    const synthetic = part("prt_1", request.id, { type: "text", text: "continue", synthetic: true })
    expect(() => transform([request], [synthetic])).toThrow(/format/)
    for (const structured of [false, { discard: true }]) {
      const answer = assistant("msg_000000000002aaaaaaaaaaaaaa", "msg_000000000001aaaaaaaaaaaaaa", { structured })
      expect(() => transform([answer], [])).toThrow(/structured/)
    }
  })

  test("F058 refuses retained, missing, newer or malformed tails instead of flattening history", () => {
    const prior = user("msg_000000000025aaaaaaaaaaaaaa", {}, 1)
    const compact = user("msg_000000000027aaaaaaaaaaaaaa", {}, 3)
    const summary = assistant("msg_000000000028aaaaaaaaaaaaaa", compact.id, { summary: true, finish: "stop" }, 4)
    for (const tail_start_id of [prior.id, "msg_000000000026aaaaaaaaaaaaaa", summary.id, null]) {
      const messages = [summary, compact, prior]
      const parts = [
        part("prt_1", prior.id, { type: "text", text: "question" }),
        part("prt_2", compact.id, { type: "compaction", auto: true, tail_start_id }),
        part("prt_3", summary.id, { type: "text", text: "summary" }),
      ]
      const before = JSON.stringify({ messages, parts })
      expect(() => transform(messages, parts)).toThrow(/compaction/)
      expect(JSON.stringify({ messages, parts })).toBe(before)
    }
  })

  test("F058 accepts a completed no-tail summary with V1 step markers", () => {
    const compact = user("msg_000000000027aaaaaaaaaaaaaa")
    const summary = assistant("msg_000000000028aaaaaaaaaaaaaa", compact.id, { summary: true, finish: "stop" })
    const result = transform([compact, summary], [
      part("prt_1", compact.id, { type: "compaction", auto: true }),
      part("prt_2", summary.id, { type: "step-start", snapshot: "start" }),
      part("prt_3", summary.id, { type: "text", text: "kept summary" }),
      part("prt_4", summary.id, {
        type: "step-finish",
        reason: "stop",
        snapshot: "end",
        cost: 1,
        tokens: { input: 2, output: 3, reasoning: 4, cache: { read: 5, write: 6 } },
      }),
    ])
    expect(result.messages).toMatchObject([
      { id: compact.id, type: "compaction", data: { status: "completed", summary: "kept summary" } },
    ])
    expect(result.session).toMatchObject({ cost: 1, tokens_input: 2, tokens_output: 3 })
  })

  test("F058 does not cut on completion time alone or accept a damaged finished summary", () => {
    const compact = user("msg_000000000027aaaaaaaaaaaaaa")
    const summary = assistant("msg_000000000028aaaaaaaaaaaaaa", compact.id, { summary: true })
    const marker = part("prt_1", compact.id, { type: "compaction", auto: true })
    expect(transform([compact, summary], [marker]).messages).toEqual([])
    const finished = assistant(summary.id, compact.id, { summary: true, finish: "stop" })
    expect(() => transform([compact, finished], [marker, part("prt_2", summary.id, "{")])).toThrow(/summary/)
  })

  test("F058 accepts a finished self-tail without completion time and preserves existing session selections", () => {
    const tailUser = user("msg_000000000025aaaaaaaaaaaaaa", {}, 1)
    const tailAssistant = assistant("msg_000000000026aaaaaaaaaaaaaa", tailUser.id, {}, 2)
    const compact = user("msg_000000000027aaaaaaaaaaaaaa", {}, 3)
    const summary = assistant(
      "msg_000000000028aaaaaaaaaaaaaa",
      compact.id,
      { summary: true, finish: "stop", time: { created: 4 } },
      4,
    )
    const existing = session({
      agent: Agent.ID.make("existing"),
      model: { id: "existing-model", providerID: "existing-provider", variant: "existing" },
    })
    const result = transform(
      [summary, compact, tailAssistant, tailUser],
      [
        part("prt_1", tailUser.id, { type: "text", text: "question" }),
        part("prt_2", tailAssistant.id, { type: "text", text: "answer" }),
        part("prt_3", compact.id, { type: "compaction", auto: true, tail_start_id: compact.id }),
        part("prt_4", summary.id, { type: "text", text: "summary" }),
      ],
      existing,
    )
    expect(result.messages[2].data).toMatchObject({
      reason: "auto",
      summary: "summary",
    })
    expect(result.messages[2].data).not.toHaveProperty("metadata.recent")
    expect(result.session.agent).toBe(Agent.ID.make("existing"))
    expect(result.session.model).toEqual(existing.model)
  })

  test("skips malformed rows, reports exact identifiers, and still backfills session aggregates", () => {
    const good = user(
      "msg_000000000030aaaaaaaaaaaaaa",
      { agent: "review", model: { providerID: "p2", modelID: "m2" } },
      2,
    )
    const badJson = { ...user("msg_000000000031aaaaaaaaaaaaaa"), data: "{" }
    const badSchema = { ...user("msg_000000000032aaaaaaaaaaaaaa"), data: JSON.stringify({ role: "user" }) }
    const internal = assistant(
      "msg_000000000033aaaaaaaaaaaaaa",
      good.id,
      { cost: 7, tokens: { input: 8, output: 9, reasoning: 10, cache: { read: 11, write: 12 } } },
      3,
    )
    const source = [good, badJson, badSchema, internal]
    const result = transform(source, [
      part("prt_1", good.id, { type: "text", text: "before" }),
      part("prt_2", good.id, "{"),
      part("prt_3", good.id, { type: "future", value: true }),
      part("prt_4", "msg_missing", { type: "text", text: "orphan" }),
      part("prt_5", good.id, { type: "text", text: "after" }),
    ])
    expect(result.messages[0].data.text).toBe("beforeafter")
    expect(result.messages.map((row) => row.seq)).toEqual([0, 1])
    expect(result.warnings).toEqual([
      { reason: "invalid-message", sessionID: "ses_test", messageID: badJson.id },
      { reason: "invalid-message", sessionID: "ses_test", messageID: badSchema.id },
      { reason: "invalid-part", sessionID: "ses_test", messageID: good.id, partID: "prt_2", observedType: undefined },
      { reason: "invalid-part", sessionID: "ses_test", messageID: good.id, partID: "prt_3", observedType: "future" },
      {
        reason: "orphan-part",
        sessionID: "ses_test",
        messageID: "msg_missing",
        partID: "prt_4",
        observedType: "text",
      },
    ])
    expect(result.session).toEqual({
      agent: Agent.ID.make("review"),
      model: { id: "m2", providerID: "p2", variant: "default" },
      cost: 7,
      tokens_input: 8,
      tokens_output: 9,
      tokens_reasoning: 10,
      tokens_cache_read: 11,
      tokens_cache_write: 12,
      revert: null,
      time_compacting: null,
    })
    expect(source[0]).toBe(good)
  })

  test("retains empty ordinary messages and omits failed compactions", () => {
    const empty = user("msg_000000000034aaaaaaaaaaaaaa", {}, 1)
    const assistantMessage = assistant("msg_000000000035aaaaaaaaaaaaaa", empty.id, {}, 2)
    const compact = user("msg_000000000036aaaaaaaaaaaaaa", {}, 3)
    const failed = assistant(
      "msg_000000000037aaaaaaaaaaaaaa",
      compact.id,
      { summary: true, error: { name: "UnknownError", data: { message: "failed" } } },
      4,
    )
    const result = transform(
      [empty, assistantMessage, compact, failed],
      [
        part("prt_1", empty.id, { type: "text", text: "ignored", ignored: true }),
        part("prt_2", assistantMessage.id, { type: "snapshot", snapshot: "standalone" }),
        part("prt_3", compact.id, { type: "compaction", auto: true }),
        part("prt_4", failed.id, { type: "text", text: "not committed" }),
      ],
    )
    expect(result.messages.map((row) => row.type)).toEqual(["user", "assistant"])
    expect(result.messages[0].data).toEqual({
      text: "",
      time: { created: 1 },
      experimental: { textParts: [], filePartIDs: [], fileParts: [] },
    })
    expect(result.messages[1].data).toMatchObject({ content: [], snapshot: { start: "standalone" } })
    expect(result.watermark).toBe(1)
  })

  test("orders equal-time rows by ID and retains SQL creation and historical completion timestamps", () => {
    const first = user("msg_000000000041aaaaaaaaaaaaaa", { time: { created: 999 } }, 10)
    const second = assistant("msg_000000000042aaaaaaaaaaaaaa", first.id, { time: { created: 998, completed: 997 } }, 10)
    const result = transform(
      [second, first],
      [
        part("prt_1", first.id, { type: "text", text: "first" }),
        part("prt_2", second.id, { type: "text", text: "second" }),
      ],
    )
    expect(result.messages.map((row) => row.id)).toEqual([first.id, second.id])
    expect(result.messages.map((row) => [row.time_created, row.time_updated, row.data.time])).toEqual([
      [10, 11, { created: 10 }],
      [10, 11, { created: 10, completed: 997 }],
    ])
  })

  test("omits incomplete compactions and subtask assistants while retaining their aggregate usage", () => {
    const mixed = user("msg_000000000043aaaaaaaaaaaaaa", {}, 1)
    const task = assistant(
      "msg_000000000044aaaaaaaaaaaaaa",
      mixed.id,
      { cost: 4, tokens: { input: 5, output: 6, reasoning: 7, cache: { read: 8, write: 9 } } },
      2,
    )
    const compact = user("msg_000000000045aaaaaaaaaaaaaa", {}, 3)
    const unfinished = assistant(
      "msg_000000000046aaaaaaaaaaaaaa",
      compact.id,
      { summary: true, time: { created: 4 } },
      4,
    )
    const result = transform(
      [unfinished, compact, task, mixed],
      [
        part("prt_1", mixed.id, { type: "text", text: "keep" }),
        part("prt_2", mixed.id, { type: "subtask", prompt: "work", description: "work", agent: "build" }),
        part("prt_3", task.id, {
          type: "tool",
          callID: "task",
          tool: "task",
          state: { status: "pending", input: {}, raw: "{}" },
        }),
        part("prt_4", compact.id, { type: "compaction", auto: true }),
        part("prt_5", unfinished.id, { type: "text", text: "unfinished" }),
      ],
    )
    expect(result.messages.map((row) => [row.id, row.type])).toEqual([[mixed.id, "user"]])
    expect(result.watermark).toBe(0)
    expect(result.session).toMatchObject({
      cost: 5,
      tokens_input: 7,
      tokens_output: 9,
      tokens_reasoning: 11,
      tokens_cache_read: 13,
      tokens_cache_write: 15,
    })
  })
})

describe("V1Migration database workflow", () => {
  const createLegacyTables = Effect.fnUntraced(function* (db: Effect.Success<typeof makeDb>) {
    yield* db.run(sql`
      CREATE TABLE session (
        id text PRIMARY KEY,
        project_id text NOT NULL,
        workspace_id text,
        parent_id text,
        slug text NOT NULL,
        directory text NOT NULL,
        path text,
        title text NOT NULL,
        version text NOT NULL,
        share_url text,
        summary_additions integer,
        summary_deletions integer,
        summary_files integer,
        summary_diffs text,
        metadata text,
        cost real DEFAULT 0 NOT NULL,
        tokens_input integer DEFAULT 0 NOT NULL,
        tokens_output integer DEFAULT 0 NOT NULL,
        tokens_reasoning integer DEFAULT 0 NOT NULL,
        tokens_cache_read integer DEFAULT 0 NOT NULL,
        tokens_cache_write integer DEFAULT 0 NOT NULL,
        revert text,
        permission text,
        agent text,
        model text,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        time_compacting integer,
        time_archived integer
      )
    `)
    yield* db.run(sql`
      CREATE TABLE message (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL
      )
    `)
    yield* db.run(sql`
      CREATE TABLE part (
        id text PRIMARY KEY,
        message_id text NOT NULL,
        session_id text NOT NULL,
        time_created integer NOT NULL,
        time_updated integer NOT NULL,
        data text NOT NULL
      )
    `)
  })

  const database = <A, E>(
    effect: Effect.Effect<A, E, Database.Service | Global.Service | Scope.Scope | Project.Service | FSUtil.Service>,
  ) =>
    run(
      Effect.gen(function* () {
        const db = yield* makeDb
        yield* DatabaseMigration.apply(db)
        yield* createLegacyTables(db)
        return yield* effect.pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([Project.node, Database.node, FSUtil.node]), [
              Database.node.replace(Layer.succeed(Database.Service, { db })),
            ]),
          ),
        )
      }),
    )

  test("F006 copied legacy fixture verifies placeholder identities before native transformation and retains forensic rows/source bytes", async () => {
    await using directory = await tmpdir("f006-v1-copy-")
    const project = path.join(directory.path, "project")
    await fs.mkdir(project)
    await initRepo(project)
    const source = JSON.stringify({
      version: 1,
      projectID: "global",
      sessions: {
        ses_test: {
          stopped: false,
          items: [
            {
              kind: "prompt",
              body: "Retained backlog",
              info: { agent: "build", model: { providerID: "provider", modelID: "model" } },
              parts: [{ type: "text", text: "Retained backlog" }],
            },
          ],
          hidden: ["msg_placeholder", "msg_zero", "msg_mixed_text", "msg_mixed_file", "msg_real", "msg_missing"],
        },
      },
    })
    const filename = SessionQueueMigration.storagePath(directory.path, "global")
    await Bun.write(filename, source)
    await database(
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db.run(
          sql`INSERT INTO session (id,project_id,slug,directory,title,version,time_created,time_updated) VALUES('ses_test','global','fixture',${project},'Fixture','1',1,2)`,
        )
        for (const message of [
          user("msg_placeholder"),
          user("msg_zero"),
          user("msg_mixed_text"),
          user("msg_mixed_file"),
          user("msg_real"),
        ]) {
          yield* db.run(
            sql`INSERT INTO message VALUES(${message.id},${message.session_id},${message.time_created},${message.time_updated},${message.data})`,
          )
        }
        for (const input of [
          part("prt_hidden", "msg_placeholder", { type: "text", text: "", synthetic: true, ignored: true }),
          part("prt_mixed_text_sentinel", "msg_mixed_text", { type: "text", text: "", synthetic: true, ignored: true }),
          part("prt_mixed_text", "msg_mixed_text", { type: "text", text: "Preserved mixed text" }),
          part("prt_mixed_file_sentinel", "msg_mixed_file", { type: "text", text: "", synthetic: true, ignored: true }),
          part("prt_mixed_file", "msg_mixed_file", {
            type: "file",
            url: "data:text/plain;base64,SGVsbG8=",
            mime: "text/plain",
            filename: "kept.txt",
          }),
          part("prt_real", "msg_real", { type: "text", text: "[Queued message] ordinary user text" }),
        ]) {
          yield* db.run(
            sql`INSERT INTO part VALUES(${input.id},${input.message_id},${input.session_id},${input.time_created},${input.time_updated},${input.data})`,
          )
        }
        const originalMessages = yield* db.all(sql`SELECT * FROM message ORDER BY id`)
        const originalParts = yield* db.all(sql`SELECT * FROM part ORDER BY id`)
        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        expect(
          yield* db.get(sql`SELECT project_id <> 'global' AS adopted FROM session_v2 WHERE id='ses_test'`),
        ).toEqual({
          adopted: 1,
        })
        expect(yield* db.get(sql`SELECT status FROM session_queue_legacy_import WHERE session_id='ses_test'`)).toEqual({
          status: "partial",
        })
        expect(yield* db.all(sql`SELECT id FROM session_message WHERE type='user' ORDER BY id`)).toEqual([
          { id: "msg_mixed_file" },
          { id: "msg_mixed_text" },
          { id: "msg_real" },
        ])
        expect(yield* db.all(sql`SELECT * FROM message ORDER BY id`)).toEqual(originalMessages)
        expect(yield* db.all(sql`SELECT * FROM part ORDER BY id`)).toEqual(originalParts)
        expect(
          yield* db.get(sql`SELECT json_extract(data,'$.text') AS text FROM session_message WHERE id='msg_mixed_text'`),
        ).toEqual({ text: "Preserved mixed text" })
        expect(
          yield* db.get(
            sql`SELECT json_extract(data,'$.files[0].name') AS name FROM session_message WHERE id='msg_mixed_file'`,
          ),
        ).toEqual({ name: "kept.txt" })
        expect(yield* db.get(sql`SELECT blocked FROM session_queue_control WHERE session_id='ses_test'`)).toEqual({
          blocked: 1,
        })
        expect(
          yield* db.all(sql`SELECT state, json_extract(payload,'$.text') AS text FROM session_queue_entry`),
        ).toEqual([{ state: "pending", text: "Retained backlog" }])
      }).pipe(Effect.provideService(Global.Service, Global.make({ data: directory.path }))),
    )
    expect(await Bun.file(filename).text()).toBe(source)
  })

  test("reports required and completed status and completes an empty database idempotently", async () => {
    await database(
      Effect.gen(function* () {
        expect(yield* V1Migration.status()).toEqual({ status: "required" })
        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        expect(yield* V1Migration.status()).toEqual({ status: "completed" })
        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
      }),
    )
  })

  test.each([true, false])(
    "preserves legacy bookmark flags with optional source column %s and keeps V2 choices on rerun",
    async (column) => {
      await database(
        Effect.gen(function* () {
          const database = yield* Database.Service
          if (column) yield* database.db.run(sql`ALTER TABLE session ADD COLUMN bookmarked INTEGER NOT NULL DEFAULT 0`)
          yield* database.db
            .run(sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, time_archived) VALUES
        ('ses_saved', 'global', 'saved', '/closed/old-project', 'Saved', '1', 1, 2, NULL),
        ('ses_archived', 'global', 'archived', '/closed/old-project', 'Archived', '1', 1, 2, 3),
        ('ses_plain', 'global', 'plain', '/closed/old-project', 'Plain', '1', 1, 2, NULL)`)
          if (column) yield* database.db.run(sql`UPDATE session SET bookmarked = 1 WHERE id != 'ses_plain'`)
          expect(yield* V1Migration.run()).toEqual({ status: "completed" })
          expect(
            yield* database.db.all(sql`SELECT id, bookmarked, time_updated, time_archived FROM session_v2 ORDER BY id`),
          ).toEqual([
            { id: "ses_archived", bookmarked: column ? 1 : 0, time_updated: 2, time_archived: 3 },
            { id: "ses_plain", bookmarked: 0, time_updated: 2, time_archived: null },
            { id: "ses_saved", bookmarked: column ? 1 : 0, time_updated: 2, time_archived: null },
          ])
          yield* database.db.run(sql`UPDATE session_v2 SET bookmarked = ${column ? 0 : 1} WHERE id = 'ses_saved'`)
          expect(yield* V1Migration.run()).toEqual({ status: "completed" })
          expect(yield* database.db.get(sql`SELECT bookmarked FROM session_v2 WHERE id = 'ses_saved'`)).toEqual({
            bookmarked: column ? 0 : 1,
          })
        }),
      )
    },
  )

  test("yields while clearing stale events in batches", async () => {
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(sql`INSERT INTO event_sequence (aggregate_id, seq) VALUES ('stale', 2500)`)
        yield* db.run(sql`
          WITH RECURSIVE rows(value) AS (
            VALUES(1)
            UNION ALL
            SELECT value + 1 FROM rows WHERE value < 2500
          )
          INSERT INTO event (id, aggregate_id, seq, created, type, data)
          SELECT printf('event_%04d', value), 'stale', value, 1, 'session.renamed.1', '{}'
          FROM rows
        `)
        let yielded = false
        const heartbeat = yield* Effect.yieldNow.pipe(
          Effect.andThen(Effect.sync(() => (yielded = true))),
          Effect.forkChild({ startImmediately: true }),
        )

        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        expect(yielded).toBe(true)
        yield* Fiber.join(heartbeat)
        expect(yield* db.get<{ value: number }>(sql`SELECT COUNT(*) AS value FROM event`)).toEqual({ value: 0 })
      }),
    )
  })

  test("retains durable target events and their watermark while clearing old events", async () => {
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
          VALUES ('global', '/fixture', 1, 1, '[]')`)
        yield* db.run(sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
          VALUES ('ses_target', 'global', 'old', '', 'Old', '1', 1, 1)`)
        yield* db.run(sql`INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated, metadata)
          VALUES ('ses_target', 'global', 'target', '', 'Target', '2', 1, 2,
            '{"keep":true,"opencode.mcp.activated.v1":["docs"],"opencode.mcp.identities.v1":{"docs":"target-proof"}}')`)
        yield* db.run(
          sql`INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES ('ses_target', 13, 'target-owner')`,
        )
        const grant = '{"sessionID":"ses_target","server":"docs","identity":"target-proof"}'
        yield* db.run(sql`INSERT INTO event (id, aggregate_id, seq, created, type, data) VALUES
          ('event_old', 'ses_target', 4, 1, 'message.updated.1', '{}'),
          ('event_activation', 'ses_target', 11, 2, 'session.experimental.mcp.activated.1', ${grant})`)
        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        expect(yield* db.all(sql`SELECT id, seq, data FROM event`)).toEqual([
          { id: "event_activation", seq: 11, data: grant },
        ])
        expect(yield* db.get(sql`SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = 'ses_target'`)).toEqual({
          seq: 13,
          owner_id: "target-owner",
        })
        expect(yield* db.get(sql`SELECT metadata FROM session_v2 WHERE id = 'ses_target'`)).toEqual({
          metadata:
            '{"keep":true,"opencode.mcp.activated.v1":["docs"],"opencode.mcp.identities.v1":{"docs":"target-proof"}}',
        })
      }),
    )
  })

  test.each(encodedEventPayloads())("refuses $name target events before clearing history", async (payload) => {
    await database(
      Effect.gen(function* () {
        const database = yield* Database.Service
        yield* database.db.run(sql`INSERT INTO event_sequence (aggregate_id, seq) VALUES ('preserved', 0)`)
        yield* database.db.run(sql`
          INSERT INTO event (id, aggregate_id, seq, created, type, data)
          VALUES ('evt_preserved', 'preserved', 0, 1, 'test.encoded.1', ${payload.value})
        `)
        const exit = yield* V1Migration.run().pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("non-TEXT durable event payloads")
        expect(yield* database.db.get(sql`SELECT id, typeof(data) AS storage FROM event`)).toEqual({
          id: "evt_preserved",
          storage: "blob",
        })
        expect(yield* database.db.all(sql`SELECT id FROM project`)).toEqual([])
        expect(yield* database.db.get(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`)).toBeUndefined()
      }),
    )
  })

  test.each(
    encodedEventPayloads().flatMap((payload) => [
      { ...payload, shape: "recognized", recognized: true },
      { ...payload, shape: "incompatible", recognized: false },
    ]),
  )("refuses $name events from $shape sources before changing migration state or target history", async (payload) => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode-next.db")
    const sqlite = await import("bun:sqlite")
    const source = new sqlite.Database(filename)
    source.run(`
      CREATE TABLE project (
        id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text, icon_url_override text,
        icon_color text, time_created integer NOT NULL, time_updated integer NOT NULL, time_initialized integer,
        sandboxes text NOT NULL, commands text
      );
      CREATE TABLE session (
        id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, fork_session_id text,
        fork_boundary text, slug text NOT NULL, directory text NOT NULL, path text, title text, version text NOT NULL,
        share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text,
        metadata text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL,
        tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL,
        tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL, revert text,
        permission text, agent text, model text, time_created integer NOT NULL, time_updated integer NOT NULL,
        time_compacting integer, time_archived integer, time_suspended integer
      );
      CREATE TABLE session_message (
        id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
        time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL
      );
      CREATE TABLE event (id text PRIMARY KEY, aggregate_id text NOT NULL, seq integer NOT NULL, type text NOT NULL, data text NOT NULL);
      INSERT INTO project VALUES ('next-project', '/tmp/next', 'git', 'Source project', NULL, NULL, NULL, 1, 2, NULL, '[]', NULL);
      INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
      VALUES ('ses_next', 'next-project', 'next', '/tmp/next', 'Imported', '2', 1, 2);
      INSERT INTO session_message VALUES ('msg_next', 'ses_next', 'user', 0, 1, 2, '{"text":"retained","time":{"created":1}}');
      INSERT INTO event VALUES ('evt_text', 'ses_next', 0, 'test.encoded.1', '{"text":"legacy"}');
    `)
    source
      .query("INSERT INTO event VALUES (?, ?, ?, ?, ?)")
      .run("evt_encoded", "ses_next", 1, "test.encoded.1", payload.value)
    if (!payload.recognized) source.run("DROP TABLE session_message")
    source.close()
    const before = await Bun.file(filename).bytes()
    await database(
      Effect.gen(function* () {
        const database = yield* Database.Service
        yield* database.db.run(sql`INSERT INTO event_sequence (aggregate_id, seq) VALUES ('preserved', 0)`)
        yield* database.db.run(sql`
          INSERT INTO event (id, aggregate_id, seq, created, type, data)
          VALUES ('evt_preserved', 'preserved', 0, 1, 'test.encoded.1', '{"text":"keep"}')
        `)
        yield* Effect.forEach([1, 2], () =>
          Effect.gen(function* () {
            const exit = yield* V1Migration.run({ nextDatabasePath: filename }).pipe(Effect.exit)
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("non-TEXT durable event payloads")
            expect(yield* database.db.all(sql`SELECT id, data FROM event`)).toEqual([
              { id: "evt_preserved", data: '{"text":"keep"}' },
            ])
            expect(yield* database.db.all(sql`SELECT aggregate_id, seq FROM event_sequence`)).toEqual([
              { aggregate_id: "preserved", seq: 0 },
            ])
            expect(yield* database.db.all(sql`SELECT id FROM project`)).toEqual([])
            expect(yield* database.db.all(sql`SELECT id FROM session_v2`)).toEqual([])
            expect(yield* database.db.get(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`)).toBeUndefined()
          }),
        )
      }),
    )
    expect(Buffer.from(await Bun.file(filename).bytes()).equals(before)).toBe(true)
    const reopened = new sqlite.Database(filename, { readonly: true })
    try {
      expect(reopened.query("SELECT id, typeof(data) AS storage FROM event ORDER BY seq").all()).toEqual([
        { id: "evt_text", storage: "text" },
        { id: "evt_encoded", storage: "blob" },
      ])
      expect(
        reopened.query<{ data: Uint8Array }, []>("SELECT data FROM event WHERE id = 'evt_encoded'").get()?.data,
      ).toEqual(payload.value)
    } finally {
      reopened.close()
    }
  })

  test("imports previous V2 sessions and messages containing apostrophes", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode-next.db")
    const sqlite = await import("bun:sqlite")
    const source = new sqlite.Database(filename)
    source.run(`
      CREATE TABLE project (
        id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text, icon_url_override text,
        icon_color text, time_created integer NOT NULL, time_updated integer NOT NULL, time_initialized integer,
        sandboxes text NOT NULL, commands text
      );
      CREATE TABLE session (
        id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, fork_session_id text,
        fork_boundary text, slug text NOT NULL, directory text NOT NULL, path text, title text, version text NOT NULL,
        share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text,
        metadata text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL,
        tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL,
        tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL, revert text,
        permission text, agent text, model text, time_created integer NOT NULL, time_updated integer NOT NULL,
        time_compacting integer, time_archived integer, time_suspended integer
      );
      CREATE TABLE session_message (
        id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
        time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL
      );
      CREATE TABLE event (id text PRIMARY KEY, aggregate_id text NOT NULL, seq integer NOT NULL, type text NOT NULL, data text NOT NULL);
      INSERT INTO project VALUES (
        'next-project', 'C:/Users/sewer', 'git', 'Source project', NULL, NULL, NULL, 1, 2, NULL, '[]', NULL
      );
      INSERT INTO session (
        id, project_id, slug, directory, title, version, agent, model, time_created, time_updated
      ) VALUES
        ('ses_next', 'next-project', 'next', 'C:/Users/sewer', 'Imported', '2', 'build',
          '{"id":"model","providerID":"provider"}', 10, 20),
        ('ses_existing', 'next-project', 'source-existing', '/tmp/next', 'Source existing', '2', NULL, NULL, 11, 21),
        ('ses_orphan', 'missing-project', 'orphan', '/tmp/orphan', 'Orphan', '2', NULL, NULL, 12, 22);
      INSERT INTO session_message VALUES
        ('msg_next', 'ses_next', 'user', 4, 12, 13, '{"text":"from next''s history","time":{"created":12}}'),
        ('msg_source_existing', 'ses_existing', 'user', 2, 12, 13, '{"text":"source","time":{"created":12}}'),
        ('msg_orphan', 'ses_orphan', 'user', 0, 12, 13, '{"text":"orphan","time":{"created":12}}');
      INSERT INTO event VALUES ('evt_text', 'ses_next', 0, 'test.encoded.1', '{"text":"legacy"}');
    `)
    source.run("ALTER TABLE session ADD COLUMN bookmarked INTEGER NOT NULL DEFAULT 0")
    source.run("UPDATE session SET bookmarked = 1, time_archived = 4 WHERE id = 'ses_next'")
    source.query("UPDATE session SET metadata = ? WHERE id = 'ses_next'").run(
      JSON.stringify({
        keep: true,
        "opencode.mcp.activated.v1": ["unverified"],
        "opencode.mcp.activated": ["legacy"],
        "opencode.mcp.identities.v1": { unverified: "forged" },
      }),
    )
    source.run("UPDATE session SET bookmarked = 1 WHERE id = 'ses_existing'")
    source.run(`CREATE TABLE runtime_execution (id text PRIMARY KEY, session_id text NOT NULL, state text NOT NULL,
      desired_active integer, fence integer, recovery_attempts integer, recovery_preparation_attempts integer,
      retry_at integer, parent_session_id text, parent_message_id text, parent_call_id text, parent_mode text,
      parent_notification_state text, owner_host text, owner_machine_id text, owner_boot_id text,
      owner_pid_namespace text, owner_pid integer, owner_start_time text, extra_evidence blob)`)
    for (const [index, state] of [
      "completed",
      "cancelled",
      "parked",
      "active",
      "retry_wait",
      "recovery_needed",
      "waiting_child",
      "unknown-state",
    ].entries())
      source
        .query(
          "INSERT INTO runtime_execution (id, session_id, state, desired_active, fence, recovery_attempts, recovery_preparation_attempts, retry_at, parent_session_id, parent_message_id, parent_call_id, parent_mode, parent_notification_state, extra_evidence) VALUES (?, ?, ?, 1, 9, 3, 2, 123456, ?, 'msg_original', 'call_original', ?, 'pending', X'00FF27')",
        )
        .run(
          `execution_${index}`,
          index === 0 ? "ses_next" : `ses_runtime_${index}`,
          state,
          index > 5 ? "ses_next" : null,
          index === 6 ? "foreground" : "background",
        )
    source.run(`INSERT INTO runtime_execution (id, session_id, state, desired_active, owner_host, owner_machine_id, owner_boot_id, owner_pid_namespace, owner_pid, owner_start_time)
      VALUES ('execution_known', 'ses_known', 'active', 1, 'host', 'machine', 'boot', 'namespace', 123, '456');
      INSERT INTO runtime_execution (id, session_id, state, desired_active, parent_mode, parent_notification_state)
      VALUES ('execution_background', 'ses_background', 'waiting_child', 1, 'background', 'delivering');
      CREATE TABLE runtime_retirement (session_id text PRIMARY KEY, root_session_id text, time_created integer);
      INSERT INTO runtime_retirement VALUES ('ses_retired', 'ses_root', 123);
      CREATE TABLE runtime_retirement_member (root_session_id text, session_id text);
      INSERT INTO runtime_retirement_member VALUES ('ses_root', 'ses_retired');`)
    source.run("ALTER TABLE runtime_execution ADD COLUMN nul_evidence text")
    source.run("ALTER TABLE runtime_execution ADD COLUMN huge_evidence integer")
    source
      .query("UPDATE runtime_execution SET nul_evidence = ?, huge_evidence = 9007199254740993 WHERE id = 'execution_3'")
      .run("a\u0000b")
    source.close()
    const before = await Bun.file(filename).bytes()

    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(sql`
          INSERT INTO project (id, worktree, name, time_created, time_updated, sandboxes)
          VALUES ('next-project', '/tmp/current', 'Current project', 1, 2, '[]')
        `)
        yield* db.run(sql`
          INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
          VALUES ('ses_existing', 'next-project', 'current-existing', '/tmp/current', 'Current existing', '2', 1, 2)
        `)
        yield* db.run(sql`
          INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
          VALUES ('msg_current_existing', 'ses_existing', 'user', 0, 1, 2, '{"text":"current","time":{"created":1}}')
        `)

        expect(yield* V1Migration.status()).toEqual({
          status: "required",
        })
        expect(yield* V1Migration.run({ nextDatabasePath: filename })).toEqual({ status: "completed" })
        const runtime = yield* db.all<{ classification: string; raw_sql: string }>(
          sql`SELECT classification, raw_sql FROM session_execution_import ORDER BY classification`,
        )
        expect(runtime).toHaveLength(12)
        expect(runtime.map((row) => row.classification)).toEqual([
          "active-known",
          "active-unknown",
          "background-pending",
          "cancelled",
          "completed",
          "foreground-pending",
          "malformed-or-unknown",
          "parked",
          "recovery_needed",
          "retired",
          "retired",
          "retry_wait",
        ])
        expect(
          JSON.parse(runtime.find((row) => row.classification === "active-unknown")?.raw_sql ?? "{}"),
        ).toMatchObject({
          fence: "9",
          recovery_attempts: "3",
          recovery_preparation_attempts: "2",
          retry_at: "123456",
          extra_evidence: "X'00FF27'",
          parent_call_id: "CAST(X'63616C6C5F6F726967696E616C' AS TEXT)",
          nul_evidence: "CAST(X'610062' AS TEXT)",
          huge_evidence: "9007199254740993",
        })
        expect(yield* db.get(sql`SELECT bookmarked, time_archived FROM session_v2 WHERE id = 'ses_next'`)).toEqual({
          bookmarked: 1,
          time_archived: 4,
        })
        expect(yield* db.get(sql`SELECT bookmarked FROM session_v2 WHERE id = 'ses_existing'`)).toEqual({
          bookmarked: 0,
        })
        expect(yield* db.get(sql`SELECT bookmarked FROM session_v2 WHERE id = 'ses_orphan'`)).toEqual({ bookmarked: 0 })
        yield* db.run(sql`UPDATE session_v2 SET bookmarked = 0 WHERE id = 'ses_next'`)
        expect(yield* V1Migration.run({ nextDatabasePath: filename })).toEqual({ status: "completed" })
        expect(yield* db.all(sql`SELECT id FROM session_execution_import`)).toHaveLength(12)
        expect(yield* db.get(sql`SELECT bookmarked FROM session_v2 WHERE id = 'ses_next'`)).toEqual({ bookmarked: 0 })
        expect(yield* V1Migration.status()).toEqual({
          status: "completed",
        })
        expect(yield* db.get(sql`SELECT title, agent, model, metadata FROM session_v2 WHERE id = 'ses_next'`)).toEqual({
          title: "Imported",
          agent: "build",
          model: '{"id":"model","providerID":"provider"}',
          metadata: '{"keep":true}',
        })
        expect(
          yield* db
            .select({ directory: SessionTable.directory })
            .from(SessionTable)
            .where(eq(SessionTable.id, SessionSchema.ID.make("ses_next")))
            .get(),
        ).toEqual({ directory: process.platform === "win32" ? "C:\\Users\\sewer" : "C:/Users/sewer" })
        expect(yield* db.all(sql`SELECT id, seq, data FROM session_message WHERE session_id = 'ses_next'`)).toEqual([
          {
            id: "msg_next",
            seq: 4,
            data: '{"text":"from next\'s history","time":{"created":12}}',
          },
        ])
        expect(yield* db.get(sql`SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = 'ses_next'`)).toEqual({
          seq: 4,
          owner_id: null,
        })
        expect(yield* db.get(sql`SELECT title FROM session_v2 WHERE id = 'ses_existing'`)).toEqual({
          title: "Current existing",
        })
        expect(yield* db.all(sql`SELECT id FROM session_message WHERE session_id = 'ses_existing'`)).toEqual([
          { id: "msg_current_existing" },
        ])
        expect(yield* db.get(sql`SELECT project_id FROM session_v2 WHERE id = 'ses_orphan'`)).toEqual({
          project_id: "global",
        })
        expect(yield* db.get(sql`SELECT name, worktree FROM project WHERE id = 'next-project'`)).toEqual({
          name: "Current project",
          worktree: "/tmp/current",
        })
        yield* db.run(sql`UPDATE project SET worktree = 'C:/Users/sewer' WHERE id = 'next-project'`)
        expect(
          yield* db
            .select({ worktree: ProjectTable.worktree })
            .from(ProjectTable)
            .where(eq(ProjectTable.id, Project.ID.make("next-project")))
            .get(),
        ).toEqual({
          worktree: AbsolutePath.make(process.platform === "win32" ? "C:\\Users\\sewer" : "C:/Users/sewer"),
        })
        expect(yield* db.get(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`)).toEqual({
          value: '{"phase":"completed"}',
        })
        expect(yield* db.all(sql`SELECT id FROM event`)).toEqual([])
      }),
    )
    expect(Buffer.from(await Bun.file(filename).bytes()).equals(before)).toBe(true)
  })

  test("imports previous V2 databases missing newer nullable columns", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "opencode-next.db")
    const sqlite = await import("bun:sqlite")
    const source = new sqlite.Database(filename)
    source.run(`
      CREATE TABLE project (
        id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text,
        time_created integer NOT NULL, time_updated integer NOT NULL, time_initialized integer,
        sandboxes text NOT NULL
      );
      CREATE TABLE session (
        id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, fork_session_id text,
        slug text NOT NULL, directory text NOT NULL, path text, title text, version text NOT NULL,
        share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text,
        metadata text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL,
        tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL,
        tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL, revert text,
        permission text, agent text, model text, time_created integer NOT NULL, time_updated integer NOT NULL,
        time_compacting integer, time_archived integer
      );
      CREATE TABLE session_message (
        id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
        time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL
      );
      INSERT INTO project VALUES (
        'next-project', '/tmp/next', 'git', 'Source project', 'https://example.com/icon.png', 1, 2, NULL, '[]'
      );
      INSERT INTO session (
        id, project_id, slug, directory, title, version, time_created, time_updated
      ) VALUES ('ses_next', 'next-project', 'next', '/tmp/next', 'Imported', '2', 10, 20);
    `)
    source.close()

    await database(
      Effect.gen(function* () {
        const database = yield* Database.Service
        expect(yield* V1Migration.run({ nextDatabasePath: filename })).toEqual({ status: "completed" })
        expect(
          yield* database.db.get(sql`SELECT fork_boundary, time_suspended FROM session_v2 WHERE id = 'ses_next'`),
        ).toEqual({ fork_boundary: null, time_suspended: null })
        expect(yield* database.db.get(sql`SELECT bookmarked FROM session_v2 WHERE id = 'ses_next'`)).toEqual({
          bookmarked: 0,
        })
        expect(
          yield* database.db.get(
            sql`SELECT icon_url, icon_url_override, icon_color, commands FROM project WHERE id = 'next-project'`,
          ),
        ).toEqual({
          icon_url: "https://example.com/icon.png",
          icon_url_override: "https://example.com/icon.png",
          icon_color: null,
          commands: null,
        })
      }),
    )
  })

  test("derives required status from the durable cursor", async () => {
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(
          sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/tmp/test', 1, 2, '[]')`,
        )
        yield* Effect.forEach(["ses_c", "ses_a", "ses_b"], (id) =>
          db.run(
            sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (${id}, 'global', ${id}, '/tmp/test', 'Test', '1', 1, 2)`,
          ),
        )
        yield* db.run(
          sql`INSERT INTO kv (key, value, time_created, time_updated) VALUES ('migration.v1-v2', '{"phase":"sessions","cursor":"ses_b"}', 1, 1)`,
        )
        expect(yield* V1Migration.status()).toEqual({ status: "required" })
      }),
    )
  })

  test.each([
    { worktree: "/repo", directory: ".", expected: "/repo" },
    { worktree: "/repo", directory: "src", expected: "/repo" },
    { worktree: "C:/repo", directory: ".", expected: "C:/repo" },
    { worktree: "//server/share/repo", directory: ".", expected: "//server/share/repo" },
    { worktree: "/repo", directory: "C:/other", expected: "C:/other" },
    { worktree: "/repo", directory: "//server/share/other", expected: "//server/share/other" },
    { worktree: "/repo", directory: "", expected: "" },
    { worktree: "relative", directory: ".", expected: "" },
  ])("migrates $directory in $worktree", async (input) => {
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(sql`
          INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
          VALUES ('saved-project', ${input.worktree}, 1, 2, '[]')
        `)
        yield* db.run(sql`
          INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
          VALUES ('ses_test', 'saved-project', 'test', ${input.directory}, 'Test', '1', 1, 2)
        `)

        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        expect(yield* db.get(sql`SELECT directory FROM session_v2 WHERE id = 'ses_test'`)).toEqual({
          directory: input.expected,
        })
        expect(yield* db.get(sql`SELECT directory FROM session WHERE id = 'ses_test'`)).toEqual({
          directory: input.directory,
        })
      }),
    )
  })

  test.each(["/tmp/orphan", "."])("reassigns V1 sessions with missing projects and directory %s", async (directory) => {
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const global = yield* Global.Service
        yield* db.run(
          sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_orphan', 'missing-project', 'orphan', ${directory}, 'Orphan', '1', 1, 2)`,
        )

        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        expect(yield* db.get(sql`SELECT project_id FROM session_v2 WHERE id = 'ses_orphan'`)).toEqual({
          project_id: "global",
        })
        expect(yield* db.get(sql`SELECT worktree FROM project WHERE id = 'global'`)).toEqual({
          worktree: path.parse(global.data).root,
        })
        expect(yield* db.get(sql`SELECT directory FROM session_v2 WHERE id = 'ses_orphan'`)).toEqual({
          directory: directory === "." ? path.parse(global.data).root.replaceAll("\\", "/") : directory,
        })
        expect(yield* db.get(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`)).toEqual({
          value: '{"phase":"completed"}',
        })
      }),
    )
  })

  test("attributes V1 global sessions to the V2 project of their directory", async () => {
    await using tmp = await tmpdir()
    const plain = path.join(tmp.path, "plain")
    const nested = path.join(plain, "nested")
    const repo = path.join(tmp.path, "repo")
    const missing = path.join(tmp.path, "missing")
    await fs.mkdir(nested, { recursive: true })
    await fs.mkdir(path.join(repo, "pkg", "a"), { recursive: true })
    await initRepo(repo)
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const projects = yield* Project.Service
        yield* db.run(
          sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/', 1, 2, '[]')`,
        )
        yield* Effect.forEach(
          [
            { id: "ses_plain", project: "global", directory: plain },
            { id: "ses_nested", project: "global", directory: nested },
            { id: "ses_repo", project: "global", directory: path.join(repo, "pkg", "a") },
            { id: "ses_missing", project: "global", directory: missing },
            { id: "ses_orphan", project: "missing-project", directory: plain },
            { id: "ses_imported", project: "global", directory: plain },
          ],
          (input) =>
            db.run(sql`
              INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
              VALUES (${input.id}, ${input.project}, ${input.id}, ${input.directory}, 'Test', '1', 1, 2)
            `),
        )
        yield* db.run(sql`
          INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated)
          VALUES ('ses_imported', 'global', 'ses_imported', ${plain}, 'Kept', '1', 1, 2)
        `)

        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        // New owners take their recency from the V1 session instead of the import time.
        expect(
          yield* db.all(sql`SELECT time_active FROM project WHERE id NOT IN ('global', 'missing-project')`),
        ).toEqual([{ time_active: 2 }, { time_active: 2 }, { time_active: 2 }])
        // Resolve after the import, since runtime resolution persists the projects it finds.
        const owners = {
          plain: yield* projects.resolve(AbsolutePath.make(plain)),
          nested: yield* projects.resolve(AbsolutePath.make(nested)),
          repo: yield* projects.resolve(AbsolutePath.make(repo)),
        }
        expect(owners.repo.vcs?.type).toBe("git")
        expect(yield* db.all(sql`SELECT id, project_id, path, title FROM session_v2 ORDER BY id`)).toEqual([
          { id: "ses_imported", project_id: "global", path: null, title: "Kept" },
          { id: "ses_missing", project_id: "global", path: null, title: "Test" },
          { id: "ses_nested", project_id: owners.nested.id, path: "", title: "Test" },
          { id: "ses_orphan", project_id: owners.plain.id, path: "", title: "Test" },
          { id: "ses_plain", project_id: owners.plain.id, path: "", title: "Test" },
          { id: "ses_repo", project_id: owners.repo.id, path: "pkg/a", title: "Test" },
        ])
      }),
    )
  })

  for (const tail of ["none", "self", "earlier"]) {
    test(`F058 migrates mixed history atomically with ${tail} tail`, async () => {
      await database(
        Effect.gen(function* () {
          const { db } = yield* Database.Service
          yield* db.run(
            sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/tmp/test', 1, 2, '[]')`,
          )
          yield* db.run(
            sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_test', 'global', 'test', '/tmp/test', 'Test', '1', 1, 2)`,
          )
          const format = { type: "json_schema", schema: { type: "boolean" } }
          const request = user("msg_000000000025aaaaaaaaaaaaaa", { format }, 1)
          const stale = assistant("msg_000000000026aaaaaaaaaaaaaa", request.id, { structured: false }, 2)
          const compact = user("msg_000000000027aaaaaaaaaaaaaa", {}, 3)
          const summary = assistant("msg_000000000028aaaaaaaaaaaaaa", compact.id, { summary: true, finish: "stop" }, 4)
          const tail_start_id = tail === "none" ? undefined : tail === "self" ? compact.id : request.id
          const messages = [request, stale, compact, summary]
          const parts = [
            part("prt_1", request.id, { type: "text", text: "question" }),
            part("prt_2", compact.id, { type: "compaction", auto: true, tail_start_id }),
            part("prt_3", summary.id, { type: "text", text: "summary" }),
          ]
          for (const row of messages)
            yield* db.run(sql`INSERT INTO message (id, session_id, time_created, time_updated, data)
              VALUES (${row.id}, 'ses_test', ${row.time_created}, ${row.time_updated}, ${row.data})`)
          for (const row of parts)
            yield* db.run(sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
              VALUES (${row.id}, ${row.message_id}, 'ses_test', 1, 2, ${row.data})`)
          const durable = '{"agent":"build","model":{"id":"model","providerID":"provider","variant":"default"},"content":[],"time":{"created":2}}'
          yield* db.run(sql`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
            VALUES (${stale.id}, 'ses_test', 'assistant', 0, 2, 3, ${durable})`)
          const exit = yield* V1Migration.run().pipe(Effect.exit)
          expect(yield* db.all(sql`SELECT * FROM message ORDER BY id`)).toEqual(messages)
          expect(yield* db.all(sql`SELECT * FROM part ORDER BY id`)).toEqual(parts)
          if (tail === "earlier") {
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("compaction tail")
            expect(yield* db.all(sql`SELECT id FROM session_v2`)).toEqual([])
            expect(yield* db.all(sql`SELECT seq FROM event_sequence WHERE aggregate_id = 'ses_test'`)).toEqual([])
            expect(yield* db.all(sql`SELECT id, seq, data FROM session_message`)).toEqual([
              { id: stale.id, seq: 0, data: durable },
            ])
            return
          }
          if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
          expect(exit.value).toEqual({ status: "completed" })
          const rows = yield* db.all<{ id: string; type: string; seq: number; data: string }>(
            sql`SELECT id, type, seq, data FROM session_message ORDER BY seq`,
          )
          expect(rows.map((row) => ({ ...row, data: JSON.parse(row.data) }))).toMatchObject([
            { id: request.id, type: "user", seq: 0, data: { text: "question", format: { ...format, retryCount: 2 } } },
            { id: stale.id, type: "assistant", seq: 1, data: JSON.parse(durable) },
            { id: compact.id, type: "compaction", seq: 2, data: { status: "completed", summary: "summary" } },
          ])
          expect(yield* db.get(sql`SELECT seq FROM event_sequence WHERE aggregate_id = 'ses_test'`)).toEqual({ seq: 2 })
        }),
      )
    })
  }

  test("prefers retained durable history, withholds unverified MCP grants and checkpoints completion", async () => {
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(
          sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/tmp/test', 1, 2, '[]')`,
        )
        yield* db.run(sql`INSERT INTO session (
          id, project_id, slug, directory, title, version, cost, tokens_input, tokens_output, tokens_reasoning,
          tokens_cache_read, tokens_cache_write, revert, agent, model, metadata, time_created, time_updated,
          time_compacting, time_archived
        ) VALUES (
          'ses_test', 'global', 'test', '/tmp/test', 'Test', '1', 99, 99, 99, 99, 99, 99, '{}', 'preserved',
          '{"id":"selected","providerID":"selected-provider","variant":"selected-variant"}', '{"keep":true,"opencode.mcp.activated.v1":["docs"],"opencode.mcp.activated":["legacy"],"opencode.mcp.identities.v1":{"docs":"unverified"}}',
          1, 2, 3, 4
        )`)
        const source = user("msg_000000000040aaaaaaaaaaaaaa")
        const sourcePart = part("prt_1", source.id, { type: "text", text: "don't stop" })
        yield* db.run(
          sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (${source.id}, 'ses_test', 10, 11, ${source.data})`,
        )
        yield* db.run(
          sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('prt_1', ${source.id}, 'ses_test', 1, 2, ${sourcePart.data})`,
        )
        yield* db.run(
          sql`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (${source.id}, 'ses_test', 'user', 0, 1, 1, ${JSON.stringify({ text: "durable's history", time: { created: 1 } })})`,
        )
        yield* db.run(sql`INSERT INTO event_sequence (aggregate_id, seq) VALUES ('ses_test', 9)`)
        yield* db.run(
          sql`INSERT INTO event (id, aggregate_id, seq, created, type, data) VALUES ('event_stale', 'ses_test', 9, 1, 'session.renamed.1', '{}')`,
        )
        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        expect(yield* db.all(sql`SELECT id, type, seq, time_created, time_updated, data FROM session_message`)).toEqual(
          [
            {
              id: source.id,
              type: "user",
              seq: 0,
              time_created: 1,
              time_updated: 1,
              data: '{"text":"durable\'s history","time":{"created":1}}',
            },
          ],
        )
        expect(yield* db.all(sql`SELECT id, data FROM message`)).toEqual([{ id: source.id, data: source.data }])
        expect(yield* db.all(sql`SELECT id, data FROM part`)).toEqual([{ id: "prt_1", data: sourcePart.data }])
        expect(yield* db.get(sql`SELECT seq FROM event_sequence WHERE aggregate_id = 'ses_test'`)).toEqual({ seq: 0 })
        expect(yield* db.all(sql`SELECT id FROM event`)).toEqual([])
        expect(
          yield* db.get(
            sql`SELECT agent, model, metadata, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, revert, time_created, time_updated, time_compacting, time_archived FROM session_v2 WHERE id = 'ses_test'`,
          ),
        ).toEqual({
          agent: "preserved",
          model: '{"id":"selected","providerID":"selected-provider","variant":"selected-variant"}',
          metadata: '{"keep":true}',
          cost: 0,
          tokens_input: 0,
          tokens_output: 0,
          tokens_reasoning: 0,
          tokens_cache_read: 0,
          tokens_cache_write: 0,
          revert: null,
          time_created: 1,
          time_updated: 2,
          time_compacting: null,
          time_archived: 4,
        })
        expect(yield* db.get(sql`SELECT cost, revert, time_compacting FROM session WHERE id = 'ses_test'`)).toEqual({
          cost: 99,
          revert: "{}",
          time_compacting: 3,
        })
        expect(yield* db.get(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`)).toEqual({
          value: '{"phase":"completed"}',
        })
      }),
    )
  })

  test("resequences retained normalized history around earlier legacy rows and can repeat the import", async () => {
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(
          sql`INSERT INTO project(id,worktree,sandboxes,time_created,time_updated) VALUES('global','/tmp/test','[]',1,2)`,
        )
        yield* db.run(sql`INSERT INTO session(id,project_id,slug,directory,title,version,time_created,time_updated)
          VALUES('ses_test','global','test','/tmp/test','Mixed','1',1,2)`)
        const source = user("msg_000000000001aaaaaaaaaaaaaa", {}, 1)
        const sourcePart = part("prt_early", source.id, { type: "text", text: "earlier legacy sentinel" })
        yield* db.run(sql`INSERT INTO message(id,session_id,time_created,time_updated,data)
          VALUES(${source.id},'ses_test',1,2,${source.data})`)
        yield* db.run(sql`INSERT INTO part(id,message_id,session_id,time_created,time_updated,data)
          VALUES('prt_early',${source.id},'ses_test',1,2,${sourcePart.data})`)
        yield* Effect.forEach([0, 1], (seq) =>
          db.run(sql`INSERT INTO session_message(id,session_id,type,seq,time_created,time_updated,data)
          VALUES(${"msg_retained_" + seq},'ses_test','assistant',${seq},${seq + 10},${seq + 10},
          ${JSON.stringify({ agent: "build", model: { id: "old", providerID: "historical" }, content: [], time: { created: seq + 10 } })})`),
        )
        yield* Effect.forEach([0, 1], (seq) =>
          db.run(sql`INSERT INTO session_part(message_id,session_id,ordinal,type,time_created,time_updated,data)
          VALUES(${"msg_retained_" + seq},'ses_test',0,'text',${seq + 10},${seq + 10},${JSON.stringify({ text: `retained normalized sentinel ${seq}` })})`),
        )
        const bytes = Buffer.from("retained attachment bytes")
        const hash = SessionBlob.hashBytes(bytes)
        yield* db.run(
          sql`INSERT INTO blob(hash,mime,bytes,data,time_created) VALUES(${hash},'text/plain',${bytes.length},${bytes},1)`,
        )
        const media = JSON.stringify({
          text: "retained media sentinel",
          files: [{ uri: `media:${hash}`, name: "retained.txt", mime: "text/plain", source: { type: "inline" } }],
          time: { created: 12 },
        })
        yield* db.run(sql`INSERT INTO session_message(id,session_id,type,seq,time_created,time_updated,data)
          VALUES('msg_retained_media','ses_test','user',2,12,12,${media})`)
        yield* db.run(
          sql`INSERT INTO blob_ref(session_id,message_id,hash,seq) VALUES('ses_test','msg_retained_media',${hash},2)`,
        )
        const search = yield* TranscriptSearch.make
        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        const expected = [
          { id: source.id, seq: 0 },
          { id: "msg_retained_0", seq: 1 },
          { id: "msg_retained_1", seq: 2 },
          { id: "msg_retained_media", seq: 3 },
        ]
        expect(yield* db.all(sql`SELECT id,seq FROM session_message ORDER BY seq`)).toEqual(expected)
        expect(yield* db.all(sql`SELECT message_id,data FROM session_part ORDER BY message_id`)).toEqual([
          { message_id: "msg_retained_0", data: '{"text":"retained normalized sentinel 0"}' },
          { message_id: "msg_retained_1", data: '{"text":"retained normalized sentinel 1"}' },
        ])
        while (!(yield* search.status()).ready) yield* search.advance()
        expect((yield* search.search({ query: "sentinel", sort: "oldest" })).hits.map((hit) => hit.messageID)).toEqual(
          expected.map((row) => row.id),
        )
        // Re-enter the durable migration phase as after an interrupted checkpoint, without deleting history.
        yield* db.run(sql`UPDATE kv SET value='{"phase":"sessions"}' WHERE key='migration.v1-v2'`)
        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        expect(yield* db.all(sql`SELECT id,seq FROM session_message ORDER BY seq`)).toEqual(expected)
        const reopened = yield* TranscriptSearch.make
        expect((yield* reopened.search({ query: "retained normalized" })).hits).toHaveLength(2)
        expect((yield* reopened.search({ query: "retained.txt" })).hits.map((hit) => hit.messageID)).toEqual([
          "msg_retained_media",
        ])
        expect((yield* reopened.search({ query: "retained attachment bytes" })).hits).toEqual([])
        expect(yield* db.get(sql`SELECT seq FROM blob_ref WHERE message_id='msg_retained_media'`)).toEqual({ seq: 3 })
        expect(yield* SessionBlob.read(db, hash)).toEqual({ mime: "text/plain", data: bytes })
        expect(yield* db.get(sql`SELECT count(*) AS count FROM session_part`)).toEqual({ count: 2 })
        expect(yield* db.get(sql`SELECT data FROM part WHERE id='prt_early'`)).toEqual({ data: sourcePart.data })
      }),
    )
  })

  test("rolls back one session atomically and resumes with authoritative normalized history intact", async () => {
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(
          sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/tmp/test', 1, 2, '[]')`,
        )
        yield* Effect.forEach(["ses_a", "ses_b", "ses_c"], (id) =>
          db.run(
            sql`INSERT INTO session (id, project_id, slug, directory, title, version, cost, time_created, time_updated) VALUES (${id}, 'global', ${id}, '/tmp/test', 'Test', '1', 99, 1, 2)`,
          ),
        )
        yield* db.run(
          sql`CREATE TRIGGER fail_b BEFORE UPDATE ON session_v2 WHEN NEW.id = 'ses_b' BEGIN SELECT RAISE(ABORT, 'stop'); END`,
        )
        yield* db.run(
          sql`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_stale_b', 'ses_b', 'assistant', 0, 7, 8, '{"agent":"build","model":{"id":"old","providerID":"historical","variant":"default"},"content":[],"time":{"created":7}}')`,
        )
        const search = yield* TranscriptSearch.make
        yield* db.run(
          sql`INSERT INTO session_part(message_id,session_id,ordinal,type,time_created,time_updated,data) VALUES('msg_stale_b','ses_b',0,'text',7,8,'{"text":"durable normalized sentinel"}')`,
        )
        yield* db.run(sql`INSERT INTO event_sequence (aggregate_id, seq, owner_id) VALUES ('ses_b', 7, 'owner')`)
        yield* db.run(
          sql`INSERT INTO event (id, aggregate_id, seq, created, type, data) VALUES ('event_stale_b', 'ses_b', 7, 1, 'session.renamed.1', '{}')`,
        )
        yield* Layer.launch(V1Migration.layer).pipe(Effect.forkScoped)
        const failed = yield* V1Migration.status().pipe(
          Effect.filterOrFail((status) => status.status === "error"),
          Effect.retry(Schedule.spaced("10 millis")),
        )
        expect(failed.status).toBe("error")
        if (failed.status === "error") expect(failed.error).toContain("stop")
        expect(yield* db.get(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`)).toEqual({
          value: '{"phase":"sessions","cursor":"ses_c"}',
        })
        expect(yield* db.get(sql`SELECT cost FROM session_v2 WHERE id = 'ses_c'`)).toEqual({ cost: 0 })
        expect(yield* db.get(sql`SELECT cost FROM session_v2 WHERE id = 'ses_b'`)).toBeUndefined()
        expect(yield* db.get(sql`SELECT cost FROM session WHERE id = 'ses_b'`)).toEqual({ cost: 99 })
        expect(
          yield* db.all(
            sql`SELECT id, seq, time_created, time_updated, data FROM session_message WHERE session_id = 'ses_b'`,
          ),
        ).toEqual([
          {
            id: "msg_stale_b",
            seq: 0,
            time_created: 7,
            time_updated: 8,
            data: '{"agent":"build","model":{"id":"old","providerID":"historical","variant":"default"},"content":[],"time":{"created":7}}',
          },
        ])
        expect(yield* db.get(sql`SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = 'ses_b'`)).toEqual({
          seq: 7,
          owner_id: "owner",
        })
        expect(yield* db.all(sql`SELECT id FROM event WHERE aggregate_id = 'ses_b'`)).toEqual([])
        expect(yield* db.get(sql`SELECT value FROM kv WHERE key = 'migration.v1-v2'`)).toEqual({
          value: '{"phase":"sessions","cursor":"ses_c"}',
        })
        yield* db.run(
          sql`INSERT INTO event (id, aggregate_id, seq, created, type, data) VALUES ('event_after_clear', 'ses_c', 0, 2, 'session.renamed.1', '{}')`,
        )
        yield* db.run(sql`DROP TRIGGER fail_b`)
        yield* Layer.launch(V1Migration.layer).pipe(Effect.forkScoped)
        yield* V1Migration.status().pipe(
          Effect.filterOrFail((status) => status.status === "completed"),
          Effect.retry(Schedule.spaced("10 millis")),
        )
        expect(yield* db.get(sql`SELECT cost FROM session_v2 WHERE id = 'ses_b'`)).toEqual({ cost: 0 })
        expect(yield* db.all(sql`SELECT id FROM session_message WHERE session_id = 'ses_b'`)).toEqual([
          { id: "msg_stale_b" },
        ])
        expect(yield* db.get(sql`SELECT data FROM session_part WHERE message_id = 'msg_stale_b'`)).toEqual({
          data: '{"text":"durable normalized sentinel"}',
        })
        expect((yield* search.search({ query: "durable normalized" })).hits.map((hit) => hit.messageID)).toEqual([
          "msg_stale_b",
        ])
        expect(yield* db.get(sql`SELECT seq, owner_id FROM event_sequence WHERE aggregate_id = 'ses_b'`)).toEqual({
          seq: 0,
          owner_id: null,
        })
        expect(yield* db.all(sql`SELECT id FROM event`)).toEqual([{ id: "event_after_clear" }])
      }),
    )
  })

  test("processes root, child, archived, empty, malformed-only, subtask-only, and incomplete-compaction sessions", async () => {
    const output = new Array<ReturnType<typeof Logger.formatStructured.log>>()
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(
          sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/tmp/test', 1, 2, '[]')`,
        )
        yield* db.run(
          sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_root', 'global', 'root', '/tmp/test', 'Root', '1', 1, 2)`,
        )
        yield* db.run(
          sql`INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_child', 'global', 'ses_root', 'child', '/tmp/test', 'Child', '1', 1, 2)`,
        )
        yield* db.run(
          sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, time_archived) VALUES ('ses_archived', 'global', 'archived', '/tmp/test', 'Archived', '1', 1, 2, 3)`,
        )
        yield* Effect.forEach(["ses_empty", "ses_malformed", "ses_subtask", "ses_compaction"], (id) =>
          db.run(
            sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (${id}, 'global', ${id}, '/tmp/test', ${id}, '1', 1, 2)`,
          ),
        )
        yield* db.run(
          sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('msg_bad', 'ses_malformed', 1, 2, '{')`,
        )
        const subtask = user("msg_000000000047aaaaaaaaaaaaaa")
        yield* db.run(
          sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (${subtask.id}, 'ses_subtask', 10, 11, ${subtask.data})`,
        )
        yield* db.run(
          sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('prt_subtask', ${subtask.id}, 'ses_subtask', 1, 2, '{"type":"subtask","prompt":"work","description":"work","agent":"build"}')`,
        )
        const compact = user("msg_000000000048aaaaaaaaaaaaaa")
        yield* db.run(
          sql`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (${compact.id}, 'ses_compaction', 10, 11, ${compact.data})`,
        )
        yield* db.run(
          sql`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('prt_compaction', ${compact.id}, 'ses_compaction', 1, 2, '{"type":"compaction","auto":true}')`,
        )

        expect(yield* V1Migration.run()).toEqual({ status: "completed" })
        expect(yield* db.all(sql`SELECT aggregate_id, seq FROM event_sequence ORDER BY aggregate_id`)).toEqual([
          { aggregate_id: "ses_archived", seq: -1 },
          { aggregate_id: "ses_child", seq: -1 },
          { aggregate_id: "ses_compaction", seq: -1 },
          { aggregate_id: "ses_empty", seq: -1 },
          { aggregate_id: "ses_malformed", seq: -1 },
          { aggregate_id: "ses_root", seq: -1 },
          { aggregate_id: "ses_subtask", seq: -1 },
        ])
        expect(yield* db.all(sql`SELECT id FROM session_message`)).toEqual([])
        expect(yield* V1Migration.status()).toEqual({ status: "completed" })
        expect(output.map((entry) => entry.message)).toContainEqual([
          "Skipped V1 migration row",
          {
            reason: "invalid-message",
            sessionID: "ses_malformed",
            messageID: "msg_bad",
          },
        ])
      }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.map(Logger.formatStructured, (entry) => {
              output.push(entry)
            }),
          ]),
        ),
      ),
    )
  })

  test("serializes concurrent callers and migrates each session once", async () => {
    await database(
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        yield* db.run(
          sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/tmp/test', 1, 2, '[]')`,
        )
        yield* db.run(
          sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES ('ses_test', 'global', 'test', '/tmp/test', 'Test', '1', 1, 2)`,
        )
        yield* db.run(sql`CREATE TABLE audit (count integer NOT NULL)`)
        yield* db.run(sql`INSERT INTO audit VALUES (0)`)
        yield* db.run(
          sql`CREATE TRIGGER audit_session AFTER UPDATE ON session_v2 BEGIN UPDATE audit SET count = count + 1; END`,
        )
        expect(yield* Effect.all([V1Migration.run(), V1Migration.run()], { concurrency: "unbounded" })).toEqual([
          { status: "completed" },
          { status: "completed" },
        ])
        expect(yield* db.get(sql`SELECT count FROM audit`)).toEqual({ count: 1 })
      }),
    )
  })
})
