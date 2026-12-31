import { expect } from "bun:test"
import { Effect } from "effect"
import { KV } from "@opencode/core/kv"
import { attachmentExclusions, setAttachmentExclusion } from "@opencode/core/session/attachment-exclusions"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(KV.node))
const a = "a".repeat(64)
const b = "b".repeat(64)

it.effect("stores independent digest rows and restores only a matching ordinal", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    expect((yield* attachmentExclusions("s", "m")).size).toBe(0)
    yield* Effect.all([setAttachmentExclusion("s", "m", 0, a, true), setAttachmentExclusion("s", "m", 1, b, true)], {
      concurrency: "unbounded",
    })
    yield* setAttachmentExclusion("s", "m", 0, a, true)
    expect((yield* KV.scanAll(kv, "attachment-context:")).map((row) => row.value)).toEqual([a, b])
    yield* setAttachmentExclusion("s", "m", 0, b, true)
    yield* setAttachmentExclusion("s", "m", 0, a, false)
    expect(yield* attachmentExclusions("s", "m")).toEqual(new Map([[0, b], [1, b]]))
    yield* setAttachmentExclusion("s", "m", 0, b, false)
    expect(yield* attachmentExclusions("s", "m")).toEqual(new Map([[1, b]]))
  }),
)

it.effect("separates session and message boundaries and never stores raw payloads", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    yield* setAttachmentExclusion("s:m", "x", 0, a, true)
    yield* setAttachmentExclusion("s:m", "x", 1, "private payload", true)
    yield* setAttachmentExclusion("s:m", "x", -1, b, true)
    expect(yield* KV.scanAll(kv, "attachment-context:")).toEqual([{ key: "attachment-context:s%3Am:x:0", value: a }])
    expect((yield* attachmentExclusions("s", "m:x")).size).toBe(0)
    expect((yield* attachmentExclusions("other", "x")).size).toBe(0)
    expect((yield* attachmentExclusions("s:m", "other")).size).toBe(0)
  }),
)
