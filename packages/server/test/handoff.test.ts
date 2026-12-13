import { expect } from "bun:test"
import { Session } from "@opencode/schema/session"
import { OpenCode } from "@opencode/client"
import { Database } from "@opencode/core/database/database"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionHandoff } from "@opencode/core/session/handoff"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Context, Effect, Schema } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const fixture = Effect.gen(function* () {
  const directory = (yield* tmpdirScoped()).path
  const { handler, context } = yield* ServerFetch.makeWithContext({
    app: { version: "fixture" },
    database: { path: ":memory:" },
    config: { directory, project: false },
    models: { fetch: false },
    fs: { filewatcher: false },
    password: "synthetic",
  })
  const request = (path: string, body?: unknown, auth = true, headers = {}) =>
    Effect.promise(() =>
      handler(
        new Request(`http://opencode.local/api/${path}`, {
          method: body ? "POST" : "GET",
          headers: {
            "content-type": "application/json",
            ...(auth ? { authorization: `Basic ${btoa("opencode:synthetic")}` } : {}),
            ...headers,
          },
          body: JSON.stringify(body),
        }),
      ),
    )
  const created = yield* request("session", { location: { directory } })
  const session = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
    yield* Effect.promise(() => created.json()),
  ).data
  return { request, session, context, handler, directory }
})

it.live("handoff requires authentication and exact placement before reads or mutations", () =>
  Effect.gen(function* () {
    const { request, session, directory } = yield* fixture
    const scope = new URLSearchParams({ sessionID: session.id, projectID: session.projectID, directory })
    const requestID = "../opaque?%#"
    const identity = {
      queueID: "queue",
      userMessageID: "message",
      ownerLineage: "lineage",
      ownerInstance: "instance",
      fence: 1,
    }
    const enroll = { requestID, ...identity, historyDigest: "history" }
    const control = {
      requestID,
      expected: { ...identity, revision: 0, contextDigest: "context" },
      target: { providerID: "provider", modelID: "model", variant: "variant" },
    }
    const path = (method: string) => `experimental/handoff/${method}?${scope}`
    const recover = { requestID, expected: control.expected, recoveryRevision: "revision", descendantDigest: "digest" }
    for (const [url, body] of [
      [path("inspect")],
      [path("inspect") + "&queueID=q&userMessageID=m"],
      [path("receipt") + `&${new URLSearchParams({ requestID })}`],
      [path("enroll"), enroll],
      [path("control"), control],
      [path("recover"), recover],
    ] as const) {
      expect((yield* request(url, body, false)).status).toBe(401)
      expect(
        (yield* request(url.replace(encodeURIComponent(directory), encodeURIComponent(directory + "/foreign")), body))
          .status,
      ).toBe(403)
      expect((yield* request(url + "&workspaceID=wrk_foreign", body)).status).toBe(403)
      expect((yield* request(url.replace(session.projectID, "global"), body)).status).toBe(403)
      expect((yield* request(url + "&location[directory]=/other", body)).status).toBe(400)
      expect((yield* request(url + "&directory=/other", body)).status).toBe(400)
      expect((yield* request(url, body, true, { "x-opencode-directory": "/other" })).status).toBe(403)
    }
    expect((yield* request(path("inspect") + "&queueID=q")).status).toBe(400)
    expect((yield* request(path("inspect") + "&userMessageID=m")).status).toBe(400)
    for (const invalid of [
      { recoveryRevision: 1 },
      { descendantDigest: "" },
      { expected: { ...control.expected, directory } },
      { mode: "exact-inputs/1" },
      { mode: ["same-action/1", "notice-and-continue/1"] },
      { mode: "same-action/1", legacyResourceApproval: {} },
      { authorizeCancellation: true },
    ]) {
      expect((yield* request(path("recover"), { ...recover, ...invalid })).status).toBe(400)
    }
    expect((yield* request(path("enroll"), { ...enroll, extra: true })).status).toBe(400)
    expect((yield* request(path("control"), { ...control, target: { ...control.target, extra: true } })).status).toBe(
      400,
    )
    expect((yield* request(path("control"), { ...control, expected: { ...control.expected, fence: -1 } })).status).toBe(
      400,
    )
    expect((yield* request(path("enroll"), enroll)).status).toBe(409)
    expect((yield* request(path("control"), control)).status).toBe(409)
    expect((yield* request(path("receipt") + `&${new URLSearchParams({ requestID })}`)).status).toBe(404)
    expect((yield* request(path("inspect") + "&queueID=q&userMessageID=m")).status).toBe(404)
    const inspected = yield* request(path("inspect"))
    expect(inspected.status).toBe(200)
    expect(yield* Effect.promise(() => inspected.json())).toMatchObject({
      data: { sessionID: session.id, enrolled: false, candidate: null },
    })
  }),
)

it.live("authenticated client enrolls delivered work, follows control receipts and reads the prior action", () =>
  Effect.gen(function* () {
    const { handler, context, session, directory } = yield* fixture
    const api = OpenCode.make({
      baseUrl: "http://opencode.local",
      fetch: Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init)
          request.headers.set("authorization", `Basic ${btoa("opencode:synthetic")}`)
          return handler(request)
        },
        { preconnect: fetch.preconnect },
      ),
    }).experimental.handoff
    const database = Context.get(context, Database.Service)
    const db = database.db
    const sessionID = session.id
    const scope = { sessionID, projectID: session.projectID, directory }
    const store = yield* SessionExecutionStore.make(db)
    const permit = yield* store.begin(sessionID)
    if (!permit) return yield* Effect.die("Missing owner")
    const queue = SessionQueueStore.make(db)
    const agent = Agent.ID.make("build")
    const model = Model.Ref.make({ providerID: Provider.ID.make("fixture"), id: Model.ID.make("first") })
    const selection = { agent, model }
    const text = "fixture"
    const userMessageID = SessionMessage.ID.create()
    const afterAssistantMessageID = SessionMessage.ID.create()
    const fence = { id: "item", owner: "runner", intent: "test" }
    yield* queue.submit(scope, { id: fence.id, payload: { kind: "prompt", text, ...selection } })
    yield* queue.claim(scope, { ...fence, delivery: "queue", revision: (yield* queue.snapshot(scope)).revision })
    yield* queue.deliver(scope, {
      ...fence,
      messageID: userMessageID,
      prepared: { kind: "prompt", selection, item: { type: "user", delivery: "queue", payload: { text, selection } } },
    })
    yield* db.insert(SessionMessageTable).values([
      {
        session_id: sessionID,
        id: userMessageID,
        type: "user",
        seq: 1,
        data: { text, selection, time: { created: 1 } },
      },
      {
        session_id: sessionID,
        id: afterAssistantMessageID,
        type: "assistant",
        seq: 2,
        data: { agent, model, content: [], time: { created: 2, completed: 3 }, finish: "tool-calls" },
      },
    ])
    yield* db
      .insert(SessionPartTable)
      .values({
        session_id: sessionID,
        message_id: afterAssistantMessageID,
        type: "tool",
        ordinal: 0,
        call_id: "call",
        data: {
          type: "tool",
          id: "call",
          name: "read",
          executed: false,
          time: { created: 2, ran: 2, completed: 3 },
          state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
        },
      })
    const { candidate } = yield* Effect.promise(() => api.inspect(scope))
    if (!candidate) return yield* Effect.die("Expected a delivered prompt candidate")
    const enroll = { ...scope, ...candidate, requestID: "enroll" }
    const enrolled = yield* Effect.promise(() => api.enroll(enroll))
    expect(enrolled).toMatchObject({ state: "enrolled", queueID: fence.id, userMessageID })
    expect(yield* Effect.promise(() => api.receipt({ ...scope, requestID: enroll.requestID }))).toEqual(enrolled)
    const { eligibility, recoveryRevision, descendantDigest } = yield* Effect.promise(() => api.inspect(scope))
    expect(eligibility).toBe("blocked")
    if (!recoveryRevision || !descendantDigest) return yield* Effect.die("Missing recovery evidence")
    const recovery = { ...scope, requestID: "recover", expected: enrolled.identity, recoveryRevision, descendantDigest }
    yield* Effect.promise(async () => {
      await expect(api.recover(recovery)).rejects.toMatchObject({ _tag: "ConflictError" })
    })
    const target = { providerID: "fixture", modelID: "second", variant: "high" }
    const receipt = { ...scope, requestID: "../opaque?%#" }
    const control = { ...receipt, expected: enrolled.identity, target }
    const pending = yield* Effect.promise(() => api.control(control))
    expect(pending.state).toBe("pending")
    expect(yield* Effect.promise(() => api.receipt(receipt))).toEqual(pending)
    yield* SessionHandoff.applyNext(sessionID, {
      permit,
      userMessageID,
      afterAssistantMessageID,
      continuing: true,
      blocked: false,
    }).pipe(Effect.provideService(Database.Service, database))
    const applied = yield* Effect.promise(() => api.receipt(receipt))
    if (applied.kind !== "model_control") return yield* Effect.die("Expected a model control receipt")
    expect(applied).toMatchObject({
      state: "applied",
      dispatch: "none",
      boundary: { afterAssistantMessageID, selection: target },
    })
    expect(yield* Effect.promise(() => api.control(control))).toEqual(applied)
    yield* db
      .insert(SessionMessageTable)
      .values({
        session_id: sessionID,
        id: SessionMessage.ID.create(),
        type: "user",
        seq: 3,
        data: { text: "later", selection, time: { created: 4 } },
      })
    expect((yield* Effect.promise(() => api.inspect(scope))).enrolled).toBe(false)
    expect(yield* Effect.promise(() => api.inspect({ ...scope, queueID: fence.id, userMessageID }))).toMatchObject({
      viewKind: "historical",
      isCurrent: false,
      state: "terminal",
      effectiveSelection: target,
    })
  }),
)
