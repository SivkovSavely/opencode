import { expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { AssistantMessage, StreamEvent, Usage, type LLMRequest } from "@opencode/ai/effect"
import { TestAI } from "@opencode/ai/testing"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { attachmentIdentity } from "@opencode/core/session/attachment-context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionContext } from "@opencode/core/session/context"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { languageModel } from "../../ai/test/lib/model"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const client = (requests: LLMRequest[], summary?: (request: LLMRequest) => void) => TestAI.layer({
  stream(request) {
    requests.push(request)
    if (requests.length === 2) summary?.(request)
    return Stream.make(
      StreamEvent.textStart({ id: "answer" }),
      StreamEvent.textDelta({ id: "answer", text: "## Objective\nCheckpoint answer" }),
      StreamEvent.textEnd({ id: "answer" }),
      StreamEvent.finish({
        reason: "stop",
        // The first measured prompt sets the cycle start: 79,900 + 60 crosses 79,950, not 80,000.
        usage: summary && requests.length === 1
          ? { inputTokens: 79_900, nonCachedInputTokens: 79_900, outputTokens: 60 }
          : undefined,
      }),
    )
  },
  generate(request) {
    requests.push(request)
    return Effect.succeed({
      message: new AssistantMessage({ role: "assistant", content: [{ type: "text", text: "answer" }] }),
      usage: new Usage({ inputTokens: 1, outputTokens: 1, nonCachedInputTokens: 1, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 }),
      finish: { reason: "stop" as const },
    })
  },
})
const model = languageModel({
  id: "replay",
  provider: "test",
  api: ChatCompletions.with({ baseURL: "https://example.invalid", metadataKey: "openai" }),
})
const models = Layer.mock(SessionRunnerModel.Service)({
  select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
  resolve: () => Effect.succeed(SessionRunnerModel.resolved(model, {
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    cost: [],
    limit: { context: 100_000, output: 1000 },
  })),
})
const suite = (ai: ReturnType<typeof client>) => testEffect(AppNodeBuilder.build(
  LayerNode.group([Session.node, SessionStore.node, LocationServiceMap.node, Bus.node]), [
    Global.node.replace(tempGlobalLayer), offlineModels, Watcher.node.replace(Watcher.configured({ enabled: false })),
    aiClient.replace(ai), SessionRunnerModel.node.replace(models),
  ],
))

const setup = Effect.gen(function* () {
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const store = yield* SessionStore.Service
    const bus = yield* Bus.Service
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    const session = yield* sessions.create({ location: { directory }, title: "Replay" })
    const sessionID = session.id
    const location = locations.get(session.location)
    yield* Plugin.awaitActivation.pipe(Effect.provide(location))
    const rpc = yield* Rpc.Service.pipe(Effect.provide(location))
    const messageID = SessionMessage.ID.create()
    const file = {
      source: { type: "uri" as const, uri: "file:///private-folder/secret.txt" },
      mime: "text/plain",
      data: Buffer.from("classified-payload").toString("base64"),
      description: "confidential-label",
    }
    const payload = {
      text: "Review these notes",
      files: [file, { source: { type: "inline" as const }, mime: "text/plain", name: "public.txt", data: "cHVibGlj" }],
    }
    const older = yield* sessions.prompt({ sessionID, text: "Earlier exchange", resume: false })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: older.id })
    yield* bus.publish(SessionEvent.InboxEnqueued, { sessionID, inboxID: messageID, item: { type: "user", payload, delivery: "steer" } })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: messageID })
    const original = yield* store.message(messageID)
    expect(original?.message).toMatchObject(payload)
    const set = (excluded: boolean) => rpc.call("experimental.attachmentContext", "set", {
      sessionID, messageID, ordinal: 0, identity: attachmentIdentity(messageID, 0, file), excluded,
    })
    const context = yield* SessionContext.Service.pipe(Effect.provide(location))
    const primary = Effect.gen(function* () {
      const loaded = yield* context.load(yield* context.select(sessionID))
      const transcript = SessionModelRequest.baseTranscript({ ...loaded, agent: loaded.agent.info })
      const prepared = yield* context.request.primary({
        session: loaded.session,
        agent: loaded.agent.id,
        model: loaded.model,
        tools: loaded.tools,
        system: transcript.system,
        messages: transcript.messages,
        webSocket: "session",
      })
      return prepared.request
    })
    const check = (request: LLMRequest, excluded: boolean, retained = false) => {
      const body = JSON.stringify(request.messages)
      expect(body).toContain("Review these notes")
      expect(body).toContain("public.txt")
      if (retained) expect(body).toContain("<recent-context>")
      for (const marker of ["private-folder", "secret.txt"]) {
        expect(body.includes(marker)).toBe(!excluded)
      }
      for (const marker of ["classified-payload", "confidential-label"]) {
        expect(body.includes(marker)).toBe(!excluded && !retained)
      }
      if (excluded) expect(body).not.toContain(file.data)
    }
    yield* set(true)
    return { sessions, sessionID, store, messageID, original, location, set, primary, check }
})

const requests: LLMRequest[] = []
suite(client(requests)).live("RPC exclusion and restore govern primary, manual compaction and one-shot replay without rewriting history", () =>
  Effect.gen(function* () {
    requests.length = 0
    const { sessions, sessionID, store, messageID, original, set, primary, check } = yield* setup
    check(yield* primary, true)
    yield* sessions.generate({ sessionID, prompt: "Transient question" })
    expect(requests).toHaveLength(1)
    check(requests[0], true)
    yield* set(false)
    check(yield* primary, false)
    yield* set(true)
    requests.length = 0
    yield* sessions.compact({ sessionID })
    yield* sessions.resume(sessionID)
    expect(JSON.stringify(requests[0]?.messages)).toContain("Summarize only")
    check(requests[0], true)
    check(yield* primary, true, true)
    expect((yield* store.message(messageID))?.message).toEqual(original?.message)
    yield* set(false)
    check(yield* primary, false, true)
  }),
)

const manual: LLMRequest[] = []
suite(client(manual)).live("manual compaction names restored and retained blobs but not excluded files", () =>
  Effect.gen(function* () {
    manual.length = 0
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const store = yield* SessionStore.Service
    const bus = yield* Bus.Service
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.promise(() => Bun.write(`${directory}/opencode.json`, JSON.stringify({ experimental: { media_blob: true } })))
    const session = yield* sessions.create({ location: { directory }, title: "Blob replay" })
    const sessionID = session.id
    const location = locations.get(session.location)
    yield* Plugin.awaitActivation.pipe(Effect.provide(location))
    const rpc = yield* Rpc.Service.pipe(Effect.provide(location))
    const context = yield* SessionContext.Service.pipe(Effect.provide(location))
    const names = ["excluded.bin", "restored.bin", "retained.bin"]
    const prompt = yield* sessions.prompt({
      sessionID,
      text: "Inspect the binary samples",
      files: names.map((name, index) => ({
        name,
        uri: `data:application/octet-stream;base64,${Buffer.from([0, 255, index, 0, 254]).toString("base64")}`,
      })),
      resume: false,
    })
    const messageID = prompt.id
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: messageID })
    const original = yield* store.message(messageID)
    if (original?.message.type !== "user" || !original.message.files) throw new Error("Missing delivered files")
    const files = original.message.files
    const paths = yield* context.attachmentPaths([original.message])
    expect(paths?.size).toBe(3)
    const set = (ordinal: number, excluded: boolean) =>
      rpc.call("experimental.attachmentContext", "set", {
        sessionID,
        messageID,
        ordinal,
        identity: attachmentIdentity(messageID, ordinal, files[ordinal]),
        excluded,
      })
    yield* set(0, true)
    yield* set(1, true)
    yield* set(1, false)
    yield* sessions.compact({ sessionID })
    yield* sessions.resume(sessionID)
    const body = JSON.stringify(manual[0]?.messages)
    expect(body).toContain("Summarize only")
    expect(body).toContain("Inspect the binary samples")
    for (const [ordinal, file] of files.entries()) {
      const path = paths?.get(file)
      if (!path) throw new Error(`Missing saved path for ${names[ordinal]}`)
      const escaped = JSON.stringify(path).slice(1, -1)
      if (ordinal === 0) {
        expect(body).not.toContain(escaped)
        expect(body).not.toContain(names[ordinal])
        expect(body).not.toContain(file.data)
        continue
      }
      expect(body).toContain(names[ordinal])
      expect(body).toContain(escaped)
    }
    expect(yield* store.message(messageID)).toEqual(original)
  }),
)

const background: LLMRequest[] = []
let capture: (request: LLMRequest) => void
suite(client(background, (request) => capture(request))).live("post-response background summary respects RPC attachment exclusion", () =>
  Effect.gen(function* () {
    background.length = 0
    const summary = Promise.withResolvers<LLMRequest>()
    capture = summary.resolve
    const fixture = yield* setup
    const compaction = yield* SessionCompaction.Service.pipe(Effect.provide(fixture.location))
    yield* compaction.transform((editor) => editor.configure({ auto: true, background: true, buffer: 20_000 }))
    const sessionID = fixture.sessionID
    yield* fixture.sessions.prompt({ sessionID, text: "Finish the review", resume: false })
    yield* fixture.sessions.resume(sessionID)
    const request = yield* Effect.promise(() => summary.promise)
    fixture.check(background[0], true)
    expect(JSON.stringify(background[0].messages)).not.toContain("Summarize only")
    const body = JSON.stringify(request.messages)
    expect(body).toContain("Summarize only")
    expect(body).toContain("Finish the review")
    expect(body).not.toContain("Checkpoint answer")
    fixture.check(request, true)
    expect((yield* fixture.store.message(fixture.messageID))?.message).toEqual(fixture.original?.message)
  }),
)
