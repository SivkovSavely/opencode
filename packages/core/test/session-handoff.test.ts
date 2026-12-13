import { expect, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import { eq, sql } from "drizzle-orm"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { SessionChild } from "@opencode/core/session/child"
import { SessionStore } from "@opencode/core/session/store"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable, SessionMessageTable, SessionPartTable, SessionInboxTable } from "@opencode/core/session/sql"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionQueueControlTable, SessionQueueMessageTable } from "@opencode/core/session/queue.sql"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import {
  SessionChildTable,
  SessionExecutionTable,
  SessionExecutionToolTable,
} from "@opencode/core/session/execution/sql"
import { ExecutionRecovery } from "@opencode/core/session/execution/recovery"
import { SessionHandoff } from "@opencode/core/session/handoff"
import { CooperativePauseTable } from "@opencode/core/session/cooperative-pause.sql"
import { HandoffMember, HandoffRequest } from "@opencode/core/session/handoff.sql"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionStore.node])))
const sessionID = SessionSchema.ID.make("ses_handoff")
const scope = { sessionID, projectID: Project.ID.global, directory: "/handoff" }
const agent = Agent.ID.make("build")
const model = Model.Ref.make({ providerID: Provider.ID.make("fixture"), id: Model.ID.make("first") })
const target = { providerID: "fixture", modelID: "second", variant: "high" }
const setup = Effect.fnUntraced(function* (executed = false) {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: scope.projectID, worktree: AbsolutePath.make(scope.directory), sandboxes: [] })
  yield* db.insert(SessionTable).values({
    id: sessionID,
    project_id: scope.projectID,
    directory: scope.directory,
    slug: "fixture",
    version: "fixture",
  })
  const store = yield* SessionExecutionStore.make(db)
  const permit = yield* store.begin(sessionID)
  if (!permit) return yield* Effect.die("Missing owner")
  const queue = SessionQueueStore.make(db)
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
    { session_id: sessionID, id: userMessageID, type: "user", seq: 1, data: { text, selection, time: { created: 1 } } },
    {
      session_id: sessionID,
      id: afterAssistantMessageID,
      type: "assistant",
      seq: 2,
      data: { agent, model, content: [], time: { created: 2, completed: 3 }, finish: "tool-calls" },
    },
  ])
  yield* db.insert(SessionPartTable).values({
    session_id: sessionID,
    message_id: afterAssistantMessageID,
    type: "tool",
    ordinal: 0,
    call_id: "call",
    data: {
      type: "tool",
      id: "call",
      name: "subagent",
      executed,
      time: { created: 2, ran: 2, completed: 3 },
      state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
    },
  })
  return { db, next: { permit, userMessageID, afterAssistantMessageID, continuing: true, blocked: false } }
})

it.live("provider-only work cannot enroll even with a delivered queue prompt and a live owner", () =>
  Effect.gen(function* () {
    yield* setup(true)
    expect((yield* SessionHandoff.inspect(sessionID)).candidate).toBeNull()
    expect(yield* SessionHandoff.held(sessionID)).toBe(false)
  }),
)

const enroll = Effect.gen(function* () {
  const { db, next } = yield* setup()
  const { candidate } = yield* SessionHandoff.inspect(sessionID)
  if (!candidate) return yield* Effect.die("Missing candidate")
  const input = { requestID: "enroll", ...candidate }
  const enrolled = yield* SessionHandoff.enroll(sessionID, input)
  expect(yield* SessionHandoff.enroll(sessionID, input)).toEqual(enrolled)
  expect(yield* SessionHandoff.held(sessionID)).toBe(true)
  return { db, next, control: { requestID: "change", expected: enrolled.identity, target } }
})

const familyFor = Effect.fnUntraced(function* <A extends Effect.Success<ReturnType<typeof setup>>>(root: A) {
  const store = yield* SessionStore.Service
  const bus = yield* Bus.Service
  const children = yield* SessionChild.make(root.db, store, bus)
  const child = Effect.fnUntraced(function* (id: string, mode: SessionChild.Input["mode"]) {
    const child_id = SessionSchema.ID.make(id)
    yield* root.db.insert(SessionTable).values({
      id: child_id,
      parent_id: sessionID,
      project_id: scope.projectID,
      directory: scope.directory,
      slug: id,
      version: "fixture",
    })
    return {
      prompt_id: SessionMessage.ID.create(),
      child_id,
      parent_id: sessionID,
      parent_message_id: root.next.afterAssistantMessageID,
      parent_call_id: "call",
      directory: scope.directory,
      agent,
      model,
      description: "test",
      source: "tool",
      input: {},
      mode,
    } satisfies SessionChild.Input
  })
  return { ...root, children, child }
})
const family = enroll.pipe(Effect.flatMap(familyFor))

const pauseFixture = Effect.gen(function* () {
  const f = yield* enroll
  const expectedRecoveryRevision = (yield* SessionHandoff.inspect(sessionID)).recoveryRevision
  if (!expectedRecoveryRevision) return yield* Effect.die("missing revision")
  const key = { expectedDirectory: scope.directory, expected: f.control.expected }
  const input = { ...key, requestID: "pause", expectedRecoveryRevision }
  const resume = { ...key, requestID: "resume", pauseRequestID: input.requestID, expectedPauseRevision: 1 }
  const ack = SessionHandoff.acknowledgePause(sessionID, f.next.permit, f.next.afterAssistantMessageID)
  return { ...f, input, resume, ack }
})

it.live("cooperative pause accepts once, acknowledges a quiet boundary and resumes once", () =>
  Effect.gen(function* () {
    const { input, resume, control, ack, next, db } = yield* pauseFixture
    expect(
      (yield* SessionHandoff.pause(sessionID, { ...input, requestID: "old", expectedRecoveryRevision: "stale" })).state,
    ).toBe("refused")
    expect(yield* SessionHandoff.pause(sessionID, input)).toMatchObject({
      state: "accepted",
      boundaryAssistantMessageID: null,
      pauseRevision: 1,
    })
    expect(yield* SessionHandoff.pauseActive(sessionID)).toBe(true)
    expect((yield* SessionHandoff.pause(sessionID, { ...input, requestID: "second" })).state).toBe("refused")
    expect((yield* SessionHandoff.resumePause(sessionID, { ...resume, requestID: "early" })).state).toBe("refused")
    expect((yield* Effect.flip(SessionHandoff.control(sessionID, control))).code).toBe("pause_active")
    expect(yield* SessionHandoff.acknowledgePause(sessionID, next.permit, "wrong")).toBe(false)
    expect(yield* ack).toBe(true)
    expect(yield* SessionHandoff.pause(sessionID, input)).toMatchObject({
      state: "paused",
      boundaryAssistantMessageID: next.afterAssistantMessageID,
    })
    expect(
      (yield* SessionHandoff.resumePause(sessionID, { ...resume, requestID: "stale", expectedPauseRevision: 2 })).state,
    ).toBe("refused")
    const result = yield* SessionHandoff.resumePause(sessionID, resume)
    expect(result).toMatchObject({ state: "resumed", resumeFence: 1 })
    expect(yield* SessionHandoff.resumePause(sessionID, resume)).toEqual(result)
    expect((yield* SessionHandoff.resumePause(sessionID, { ...resume, requestID: "again" })).state).toBe("refused")
    expect(yield* SessionHandoff.pauseActive(sessionID)).toBe(false)
    expect(yield* SessionExecutionStore.valid(db, next.permit)).toBe(true)
  }),
)

it.live("cooperative pause abort retains ACK and revokes only the matching generation", () =>
  Effect.gen(function* () {
    const { input, resume, ack, next, db } = yield* pauseFixture
    yield* SessionHandoff.pause(sessionID, input)
    expect(yield* ack).toBe(true)
    yield* SessionHandoff.abortPause(sessionID, { ...next.permit, fence: 0 })
    expect(yield* SessionHandoff.pauseActive(sessionID)).toBe(true)
    yield* SessionHandoff.abortPause(sessionID, next.permit)
    expect(yield* SessionHandoff.pauseActive(sessionID)).toBe(false)
    expect(yield* SessionHandoff.receipt(sessionID, "pause")).toMatchObject({ state: "paused" })
    expect(yield* db.select().from(SessionExecutionTable).get()).toMatchObject({
      fence: 2,
      state: "cancelled",
      desired_active: false,
    })
    expect((yield* SessionHandoff.resumePause(sessionID, resume)).state).toBe("recovery_required")
  }),
)

const crashed = Effect.gen(function* () {
  const root = yield* setup()
  const proc = Bun.spawn(["/bin/cat"], { stdin: "pipe" })
  const stop = Effect.promise(async () => {
    proc.stdin.end()
    await proc.exited
  })
  return yield* Effect.gen(function* () {
    const stat = yield* Effect.promise(() => Bun.file(`/proc/${proc.pid}/stat`).text())
    const proof = JSON.parse(root.next.permit.process!)
    proof.identity.pid = proc.pid
    proof.identity.start = stat.split(" ")[21]
    const process = JSON.stringify(proof)
    yield* root.db.update(SessionExecutionTable).set({ process })
    const { candidate } = yield* SessionHandoff.inspect(sessionID)
    if (!candidate) return yield* Effect.die("missing candidate")
    yield* SessionHandoff.enroll(sessionID, { ...candidate, requestID: "original" })
    expect((yield* SessionHandoff.inspect(sessionID)).eligibility).toBe("blocked")
    return { ...root, process }
  }).pipe(Effect.ensuring(stop))
})
const request = Effect.gen(function* () {
  const view = yield* SessionHandoff.inspect(sessionID)
  if (!view.identity || !view.recoveryRevision || !view.descendantDigest) return yield* Effect.die("missing proof")
  return {
    requestID: "transfer",
    expected: view.identity,
    recoveryRevision: view.recoveryRevision,
    descendantDigest: view.descendantDigest,
  }
})
for (const mode of ["same-action/1", "notice-and-continue/1"] as const) {
  it.live(`reconciliation ${mode} requires exact opt-in and binds interruption to one generation`, () =>
    Effect.gen(function* () {
      const { db, next } = yield* crashed
      const before = process.env.OPENCODE_AGENT_RECONCILIATION
      yield* Effect.gen(function* () {
        const name = mode === "same-action/1" ? "shell" : "write"
        const call = {
          type: "tool",
          name,
          id: "call",
          time: { created: 2, ran: 2 },
          state: {
            status: "running",
            input: name === "shell" ? { command: "fixture" } : { path: "fixture.txt", content: "fixture" },
            metadata: { output: "partial" },
          },
        } as const
        yield* db.update(SessionPartTable).set({ data: call })
        const input = { ...(yield* request), mode }
        process.env.OPENCODE_AGENT_RECONCILIATION = "true"
        expect((yield* Effect.flip(SessionHandoff.recover(sessionID, input))).code).toBe("unsupported")
        process.env.OPENCODE_AGENT_RECONCILIATION = "1"
        expect((yield* Effect.flip(SessionHandoff.recover(sessionID, yield* request))).code).toBe("recovery_blocked")
        if (name !== "shell")
          expect(
            (yield* Effect.flip(SessionHandoff.recover(sessionID, { ...input, mode: "same-action/1" }))).code,
          ).toBe("recovery_blocked")
        yield* db
          .update(SessionPartTable)
          .set({ data: { ...call, state: { ...call.state, metadata: { pid: process.pid } } } })
        expect((yield* Effect.flip(SessionHandoff.recover(sessionID, { ...(yield* request), mode }))).code).toBe(
          "recovery_blocked",
        )
        yield* db.update(SessionPartTable).set({ data: call })
        const store = yield* SessionExecutionStore.make(db)
        const raw = JSON.stringify(call.state.input)
        yield* store.retain(next.permit, next.afterAssistantMessageID, "attempt", "call", {
          metadata: call.state.metadata,
          raw,
        })
        const stale = yield* request
        for (const change of [
          { metadata: { live: true } },
          { metadata: { background: true } },
          { metadata: { pid: process.pid } },
          { raw_input: '{"command":"other"}' },
          { execution_id: "other" },
          { fence: 2 },
          { call_id: "other" },
        ]) {
          yield* db.update(SessionExecutionToolTable).set(change)
          expect((yield* Effect.flip(SessionHandoff.recover(sessionID, { ...(yield* request), mode }))).code).toBe(
            "recovery_blocked",
          )
          yield* db.update(SessionExecutionToolTable).set({
            metadata: call.state.metadata,
            raw_input: raw,
            execution_id: next.permit.id,
            fence: 1,
            call_id: "call",
          })
        }
        yield* db.update(SessionExecutionToolTable).set({ attempt_id: "next" })
        expect((yield* Effect.flip(SessionHandoff.recover(sessionID, { ...stale, mode }))).code).toBe("stale_context")
        const accepted = { ...(yield* request), mode }
        const result = yield* SessionHandoff.recover(sessionID, accepted)
        expect(yield* SessionHandoff.reconciliation(sessionID)).toEqual({ mode, executionID: next.permit.id, fence: 2 })
        expect(yield* db.select().from(SessionPartTable).get()).toMatchObject({
          data: {
            state: {
              status: "error",
              metadata: { output: "partial", recoveryRequestID: accepted.requestID, recoveryFence: 2 },
            },
          },
        })
        delete process.env.OPENCODE_AGENT_RECONCILIATION
        expect(yield* SessionHandoff.recover(sessionID, accepted)).toEqual(result)
        yield* db.update(SessionExecutionTable).set({ fence: 3 })
        expect(yield* SessionHandoff.reconciliation(sessionID)).toBeUndefined()
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (before === undefined) delete process.env.OPENCODE_AGENT_RECONCILIATION
            else process.env.OPENCODE_AGENT_RECONCILIATION = before
          }),
        ),
      )
    }),
  )
}
it.live("legacy wait approval checks the exact interrupted call before transfer and never re-observes retries", () =>
  Effect.gen(function* () {
    const { db, next } = yield* crashed
    const unit = "fixture.scope"
    const command = `while systemctl --user is-active --quiet ${unit}; do sleep 2; done\nsystemctl --user show ${unit} --property=Id,LoadState,ActiveState,SubState,ControlGroup`
    const call = {
      type: "tool",
      name: "shell",
      id: "call",
      time: { created: 2, ran: 2 },
      state: { status: "running", input: { command }, metadata: { output: "partial" } },
    } as const
    yield* db.update(SessionPartTable).set({ data: call })
    const key = yield* request
    const observed = {
      sessionID,
      assistantMessageID: next.afterAssistantMessageID,
      partID: `${next.afterAssistantMessageID}:call`,
      callID: "call",
      tool: "shell",
      command,
    }
    const hash = "a".repeat(64)
    const resource = {
      sessionID,
      assistantMessageID: next.afterAssistantMessageID,
      callID: "call",
      tool: "shell",
      partID: `${next.afterAssistantMessageID}:call`,
      commandSHA256: createHash("sha256").update(command).digest("hex"),
      unit,
      invocationID: "fixture",
      host: "fixture",
      bootID: "fixture",
      unitStarted: true,
      unitClosed: true,
      historicalSourceUnproven: true,
      pidDeathUnproven: true,
      evidenceSHA256: [hash],
      profile: "systemd-user-scope-wait-status/1",
    } as const
    const approval = {
      path: "/fixture/approval",
      sha256: hash,
      content: {
        version: 1,
        expected: key.expected,
        expectedRecoveryRevision: key.recoveryRevision,
        expectedDescendantDigest: key.descendantDigest,
        resources: [resource],
      },
    } as const
    const input = { ...key, legacyResourceApproval: approval }
    const wait = yield* Effect.promise(() => import("@opencode/core/session/handoff-wait"))
    const verify = spyOn(wait, "verify").mockImplementation(async () => false)
    yield* Effect.gen(function* () {
      expect((yield* Effect.flip(SessionHandoff.recover(sessionID, input))).code).toBe("unresolved_resource")
      expect(verify).toHaveBeenCalledWith(input, [observed])
      verify.mockImplementation(async () => true)
      const transfer = yield* SessionHandoff.prepareRecovery(sessionID, input)
      yield* db
        .update(SessionPartTable)
        .set({ data: { ...call, state: { ...call.state, input: { command: command + " " } } } })
      expect((yield* Effect.flip(transfer)).code).toBe("stale_context")
      expect(yield* db.select().from(SessionExecutionTable).get()).toMatchObject({ fence: 1 })
      yield* db.update(SessionPartTable).set({ data: call })
      const fresh = yield* request
      const accepted = {
        ...fresh,
        legacyResourceApproval: {
          ...approval,
          content: { ...approval.content, expectedRecoveryRevision: fresh.recoveryRevision },
        },
      }
      const receipt = yield* SessionHandoff.recover(sessionID, accepted)
      expect(yield* db.select().from(SessionPartTable).get()).toMatchObject({
        data: {
          state: {
            status: "error",
            metadata: { output: "partial", historicalSourceUnproven: true, pidDeathUnproven: true, outcome: "unknown" },
          },
        },
      })
      expect(yield* SessionHandoff.recover(sessionID, accepted)).toEqual(receipt)
      expect(
        (yield* Effect.flip(
          SessionHandoff.recover(sessionID, {
            ...accepted,
            legacyResourceApproval: { ...accepted.legacyResourceApproval, sha256: "b".repeat(64) },
          }),
        )).code,
      ).toBe("request_id_conflict")
      expect(verify).toHaveBeenCalledTimes(3)
    }).pipe(Effect.ensuring(Effect.sync(() => verify.mockRestore())))
  }),
)

it.live("cooperative pause verifies pending and promoted in-action notifications", () =>
  Effect.gen(function* () {
    const f = yield* familyFor(yield* pauseFixture)
    const link = yield* f.children.register(yield* f.child("ses_notice", "background"))
    if (!link) return yield* Effect.die("missing child")
    const store = yield* SessionExecutionStore.make(f.db)
    yield* store.begin(link.child_id)
    yield* f.db
      .update(SessionExecutionTable)
      .set({ state: "completed", desired_active: false })
      .where(eq(SessionExecutionTable.session_id, link.child_id))
    yield* f.db.update(SessionChildTable).set({ notification_state: "delivered" })
    yield* f.db.update(HandoffMember).set({ classification: "in_action" })
    const payload = SubagentCompletion.linkedPayload(link, { status: "completed", output: "fixture" })
    const wrong = { ...payload, metadata: { ...payload.metadata, parentCallID: "other" } }
    const notice = { session_id: sessionID, id: link.notification_id, type: "synthetic" } as const
    yield* f.db.insert(SessionInboxTable).values({ ...notice, delivery: "steer", enqueued_seq: 3, payload: wrong })
    expect(
      (yield* SessionHandoff.pause(sessionID, {
        ...f.input,
        requestID: "bad",
        expectedRecoveryRevision: (yield* request).recoveryRevision,
      })).state,
    ).toBe("refused")
    yield* f.db.update(SessionInboxTable).set({ payload })
    expect(
      (yield* SessionHandoff.pause(sessionID, {
        ...f.input,
        expectedRecoveryRevision: (yield* request).recoveryRevision,
      })).state,
    ).toBe("accepted")
    expect(yield* f.ack).toBe(true)
    yield* f.db.delete(SessionInboxTable)
    yield* f.db.insert(SessionMessageTable).values({ ...notice, seq: 3, data: { ...wrong, time: { created: 4 } } })
    expect((yield* SessionHandoff.resumePause(sessionID, { ...f.resume, requestID: "mismatch" })).state).toBe("refused")
    yield* f.db
      .update(SessionMessageTable)
      .set({ data: { ...payload, time: { created: 4 } } })
      .where(eq(SessionMessageTable.id, notice.id))
    expect((yield* SessionHandoff.resumePause(sessionID, f.resume)).state).toBe("resumed")
  }),
)

it.live("cooperative pause refuses a dead pre-ACK owner only under the enrolled hold", () =>
  Effect.gen(function* () {
    const { db, next } = yield* crashed
    const input = yield* request
    yield* db.insert(CooperativePauseTable).values({
      session_id: sessionID,
      execution_id: next.permit.id,
      revision: 1,
      request_id: "pause",
      state: "accepted",
    })
    yield* db.insert(HandoffRequest).values({
      session_id: sessionID,
      request_id: "pause",
      submission: "fixture",
      receipt: {
        sessionID,
        directory: scope.directory,
        kind: "cooperative_pause",
        version: "cooperative-execution-pause/1",
        state: "accepted",
        expected: input.expected,
        expectedRecoveryRevision: input.recoveryRevision,
        requestID: "pause",
        pauseRevision: 1,
        boundaryAssistantMessageID: null,
        reason: null,
        createdAt: 1,
        updatedAt: 1,
      },
    })
    expect(yield* SessionHandoff.held(sessionID)).toBe(true)
    expect(yield* db.select().from(SessionExecutionTable).get()).toMatchObject({ fence: 1 })
    expect((yield* SessionHandoff.recover(sessionID, input)).members).toEqual([
      { sessionID, executionID: next.permit.id, fence: 2 },
    ])
    expect(yield* SessionHandoff.pauseActive(sessionID)).toBe(false)
    expect(yield* SessionHandoff.held(sessionID)).toBe(true)
    expect(yield* SessionHandoff.receipt(sessionID, "pause")).toMatchObject({
      state: "refused",
      reason: "not_quiet",
      boundaryAssistantMessageID: null,
    })
  }),
)

it.live("cooperative pause preserves an empty queue block and waits for child progress", () =>
  Effect.gen(function* () {
    const f = yield* familyFor(yield* pauseFixture)
    yield* f.db.update(SessionQueueControlTable).set({ blocked: true })
    const input = yield* request
    expect(
      (yield* SessionHandoff.pause(sessionID, { ...f.input, expectedRecoveryRevision: input.recoveryRevision })).state,
    ).toBe("accepted")
    const child = yield* f.child("ses_wait", "foreground")
    expect(yield* f.children.register(child)).toBeDefined()
    const store = yield* SessionExecutionStore.make(f.db)
    expect(yield* store.begin(child.child_id)).toBeDefined()
    expect(yield* f.ack).toBe(false)
    yield* f.db
      .update(SessionExecutionTable)
      .set({ state: "completed", desired_active: false })
      .where(eq(SessionExecutionTable.session_id, child.child_id))
    expect(yield* f.ack).toBe(true)
    expect((yield* SessionHandoff.resumePause(sessionID, f.resume)).state).toBe("resumed")
    expect(yield* f.db.select().from(SessionQueueControlTable).get()).toMatchObject({ blocked: true })
  }),
)

const tree = Effect.gen(function* () {
  const f = yield* familyFor(yield* crashed)
  const child = yield* f.child("ses_transfer", "foreground")
  yield* f.db.update(SessionPartTable).set({
    data: {
      type: "tool",
      name: "subagent",
      id: "call",
      time: { created: 2, ran: 2 },
      state: { status: "running", input: {}, metadata: {} },
    },
  })
  expect(yield* f.children.register(child)).toBeDefined()
  const store = yield* SessionExecutionStore.make(f.db)
  const claim = yield* store.begin(child.child_id)
  if (!claim) return yield* Effect.die("missing child")
  yield* f.db.insert(SessionMessageTable).values({
    session_id: child.child_id,
    id: child.prompt_id,
    type: "user",
    seq: 1,
    data: { text: "task", selection: { agent, model }, time: { created: 1 } },
  })
  expect((yield* SessionHandoff.inspect(sessionID)).eligibility).toBe("blocked")
  yield* f.db.update(SessionExecutionTable).set({ process: f.process })
  return { ...f, child, claim }
})
it.live("Task-only notice refuses before transfer even with a completed child", () =>
  Effect.gen(function* () {
    const { db, child } = yield* tree
    yield* db.insert(SessionMessageTable).values({
      session_id: child.child_id,
      id: SessionMessage.ID.create(),
      seq: 2,
      type: "assistant",
      data: { agent, model, content: [], time: { created: 2, completed: 3 }, finish: "stop" },
    })
    yield* db
      .update(SessionExecutionTable)
      .set({ state: "completed", desired_active: false })
      .where(eq(SessionExecutionTable.session_id, child.child_id))
    const before = process.env.OPENCODE_AGENT_RECONCILIATION
    const input = yield* request
    process.env.OPENCODE_AGENT_RECONCILIATION = "1"
    const denied = yield* SessionHandoff.recover(sessionID, { ...input, mode: "notice-and-continue/1" }).pipe(
      Effect.flip,
      Effect.ensuring(
        Effect.sync(() => {
          if (before === undefined) delete process.env.OPENCODE_AGENT_RECONCILIATION
          else process.env.OPENCODE_AGENT_RECONCILIATION = before
        }),
      ),
    )
    expect(denied.code).toBe("recovery_blocked")
    expect((yield* db.select().from(SessionExecutionTable)).map((c) => c.fence)).toEqual([1, 1])
    expect((yield* Effect.flip(SessionHandoff.receipt(sessionID, input.requestID))).code).toBe("not_found")
    expect(yield* db.select().from(SessionPartTable).get()).toMatchObject({ data: { state: { status: "running" } } })
  }),
)
it.live("tree recovery advances leaves first and keeps interrupted Task as error", () =>
  Effect.gen(function* () {
    const { db, child, claim, next } = yield* tree
    const input = yield* request
    const result = yield* SessionHandoff.recover(sessionID, input)
    expect(result.members).toEqual([
      { sessionID: child.child_id, executionID: claim.id, fence: 2 },
      { sessionID, executionID: next.permit.id, fence: 2 },
    ])
    expect(yield* db.select().from(SessionPartTable).get()).toMatchObject({ data: { state: { status: "error" } } })
    expect((yield* Effect.flip(SessionHandoff.recover(sessionID, { ...input, requestID: "loser" }))).code).toBe(
      "stale_context",
    )
  }),
)
it.live("unknown child, changed invocation or variant denies the entire tree", () =>
  Effect.gen(function* () {
    const { db, child, process } = yield* tree
    const input = yield* request
    yield* db
      .update(SessionExecutionTable)
      .set({ process: null })
      .where(eq(SessionExecutionTable.session_id, child.child_id))
    expect((yield* Effect.flip(SessionHandoff.recover(sessionID, input))).code).toBe("stale_context")
    expect((yield* Effect.flip(SessionHandoff.recover(sessionID, yield* request))).code).toBe("recovery_blocked")
    yield* db.update(SessionExecutionTable).set({ process })
    yield* db.update(SessionChildTable).set({ model: { ...model, variant: Model.VariantID.make("high") } })
    expect((yield* Effect.flip(SessionHandoff.recover(sessionID, yield* request))).code).toBe("recovery_blocked")
    expect((yield* db.select().from(SessionExecutionTable)).map((c) => c.fence)).toEqual([1, 1])
  }),
)
it.live("a failed root CAS rolls back the leaf and the receipt", () =>
  Effect.gen(function* () {
    const { db } = yield* tree
    yield* db.run(
      sql`create trigger block_root before update on session_execution when old.session_id='ses_handoff' begin select raise(ignore); end`,
    )
    expect((yield* Effect.flip(SessionHandoff.recover(sessionID, yield* request))).code).toBe("stale_fence")
    expect((yield* db.select().from(SessionExecutionTable)).map((c) => c.fence)).toEqual([1, 1])
    expect((yield* Effect.flip(SessionHandoff.receipt(sessionID, "transfer"))).code).toBe("not_found")
  }),
)
it.live("a terminal root stays terminal while its background child transfers", () =>
  Effect.gen(function* () {
    const f = yield* familyFor(yield* crashed)
    const child = yield* f.child("ses_background", "background")
    expect(yield* f.children.register(child)).toBeDefined()
    const store = yield* SessionExecutionStore.make(f.db)
    const claim = yield* store.begin(child.child_id)
    if (!claim) return yield* Effect.die("missing child")
    yield* f.db.insert(SessionMessageTable).values({
      session_id: child.child_id,
      id: child.prompt_id,
      type: "user",
      seq: 1,
      data: { text: "task", selection: { agent, model }, time: { created: 1 } },
    })
    yield* f.db.update(SessionExecutionTable).set({ process: f.process })
    yield* f.db
      .update(SessionExecutionTable)
      .set({ desired_active: false, state: "completed" })
      .where(eq(SessionExecutionTable.session_id, sessionID))
    yield* SessionHandoff.finish(sessionID, f.next.permit)
    expect(yield* SessionHandoff.held(sessionID)).toBe(true)
    expect((yield* SessionHandoff.recover(sessionID, yield* request)).members).toEqual([
      { sessionID: child.child_id, executionID: claim.id, fence: 2 },
    ])
    expect(yield* store.read(sessionID)).toMatchObject({ state: "completed", fence: 1 })
  }),
)
it.live("recovery preserves independent queue blocks, pause and owed input", () =>
  Effect.gen(function* () {
    const { db } = yield* crashed
    const queue = SessionQueueStore.make(db)
    for (const flags of [
      { paused: true, blocked: false },
      { paused: false, blocked: true },
    ]) {
      yield* db.update(SessionQueueControlTable).set(flags)
      expect((yield* Effect.flip(SessionHandoff.recover(sessionID, yield* request))).code).toBe("recovery_blocked")
      expect(yield* queue.snapshot(scope)).toMatchObject(flags)
    }
    yield* db.update(SessionQueueControlTable).set({ blocked: false })
    yield* queue.submit(scope, { id: "owed", payload: { kind: "prompt", text: "owed", agent, model } })
    expect((yield* Effect.flip(SessionHandoff.recover(sessionID, yield* request))).code).toBe("recovery_blocked")
    expect(yield* db.select().from(SessionExecutionTable).get()).toMatchObject({ fence: 1 })
  }),
)

it.live("a dead owner transfers once; lost replies return the original receipt", () =>
  Effect.gen(function* () {
    const { db, next } = yield* crashed
    const input = yield* request
    const result = yield* SessionHandoff.recover(sessionID, input)
    expect(result.members).toEqual([{ sessionID, executionID: next.permit.id, fence: 2 }])
    expect(yield* SessionHandoff.recover(sessionID, input)).toEqual(result)
    expect(yield* SessionHandoff.receipt(sessionID, input.requestID)).toEqual(result)
    expect(
      (yield* Effect.flip(SessionHandoff.recover(sessionID, { ...input, descendantDigest: "changed" }))).code,
    ).toBe("request_id_conflict")
    expect(yield* SessionExecutionStore.valid(db, next.permit)).toBe(false)
    expect((yield* SessionHandoff.inspect(sessionID)).identity).toEqual(input.expected)
    const [owner] = yield* db
      .update(SessionExecutionTable)
      .set({ desired_active: false, state: "completed" })
      .returning()
    yield* SessionHandoff.finish(sessionID, owner)
    expect(yield* SessionHandoff.held(sessionID)).toBe(false)
    const queue = SessionQueueStore.make(db)
    const selection = { agent, model }
    for (const text of ["successor", "later"]) {
      const fence = { id: text, owner: "runner", intent: text }
      yield* queue.submit(scope, { id: text, payload: { kind: "prompt", text, ...selection } })
      yield* queue.claim(scope, { ...fence, delivery: "queue", revision: (yield* queue.snapshot(scope)).revision })
      yield* queue.deliver(scope, {
        ...fence,
        messageID: SessionMessage.ID.create(),
        prepared: {
          kind: "prompt",
          selection,
          item: { type: "user", delivery: "queue", payload: { text, selection } },
        },
      })
      expect(yield* SessionHandoff.recover(sessionID, input)).toEqual(result)
      expect(
        yield* db.select().from(SessionQueueMessageTable).where(eq(SessionQueueMessageTable.entry_id, text)),
      ).toHaveLength(1)
    }
  }),
)

it.live(
  "a child arriving between inspection and enrollment changes the proof, and a fresh enrollment includes it",
  () =>
    Effect.gen(function* () {
      const f = yield* familyFor(yield* setup())
      const before = yield* SessionHandoff.inspect(sessionID)
      if (!before.candidate) return yield* Effect.die("Missing candidate")
      const child = yield* f.child("ses_prior", "foreground")
      expect(yield* f.children.register(child)).toBeDefined()
      expect(
        (yield* Effect.flip(SessionHandoff.enroll(sessionID, { ...before.candidate, requestID: "stale" }))).code,
      ).toBe("stale_context")
      const after = yield* SessionHandoff.inspect(sessionID)
      if (!after.candidate) return yield* Effect.die("Missing fresh candidate")
      yield* SessionHandoff.enroll(sessionID, { ...after.candidate, requestID: "fresh" })
      expect(yield* SessionHandoff.held(child.child_id)).toBe(true)
    }),
)

it.live("membership follows the exact child prompt to a nested background task", () =>
  Effect.gen(function* () {
    const f = yield* family
    const child = yield* f.child("ses_middle", "foreground")
    expect(yield* f.children.register(child)).toBeDefined()
    const owner = yield* SessionExecutionStore.make(f.db)
    expect(yield* owner.begin(child.child_id)).toBeDefined()
    const assistant = SessionMessage.ID.create()
    yield* f.db.insert(SessionMessageTable).values([
      {
        session_id: child.child_id,
        id: child.prompt_id,
        type: "user",
        seq: 1,
        data: { text: "task", time: { created: 1 } },
      },
      {
        session_id: child.child_id,
        id: assistant,
        type: "assistant",
        seq: 2,
        data: { agent, model, content: [], time: { created: 2 } },
      },
    ])
    yield* f.db.insert(SessionPartTable).values({
      session_id: child.child_id,
      message_id: assistant,
      type: "tool",
      ordinal: 0,
      call_id: "nested",
      data: {
        type: "tool",
        id: "nested",
        name: "subagent",
        time: { created: 2, ran: 2 },
        state: { status: "running", input: {}, metadata: {} },
      },
    })
    const id = SessionSchema.ID.make("ses_leaf")
    yield* f.db.insert(SessionTable).values({
      id,
      parent_id: child.child_id,
      project_id: scope.projectID,
      directory: scope.directory,
      slug: "leaf",
      version: "fixture",
    })
    const leaf = yield* f.children.register({
      ...child,
      prompt_id: SessionMessage.ID.create(),
      child_id: id,
      parent_id: child.child_id,
      parent_message_id: assistant,
      parent_call_id: "nested",
      mode: "background",
    })
    expect(leaf).toBeDefined()
    expect(yield* SessionHandoff.held(id)).toBe(true)
    expect((yield* SessionHandoff.inspect(sessionID)).descendants).toHaveLength(2)
  }),
)

const settle = Effect.fnUntraced(function* (f: Effect.Success<typeof family>) {
  const owner = yield* SessionExecutionStore.make(f.db)
  expect(yield* owner.settle(f.next.permit, "completed")).toBe(true)
  yield* SessionHandoff.finish(sessionID, f.next.permit)
})

it.live("terminal settlement expires pending control atomically and excludes a late child", () =>
  Effect.gen(function* () {
    const f = yield* family
    const child = yield* f.child("ses_late", "background")
    yield* SessionHandoff.control(sessionID, f.control)
    yield* Effect.flip(
      f.db.transaction(
        () =>
          Effect.gen(function* () {
            yield* settle(f)
            return yield* Effect.fail("rollback")
          }),
        { behavior: "immediate" },
      ),
    )
    expect((yield* SessionHandoff.receipt(sessionID, "change")).state).toBe("pending")
    expect(yield* SessionHandoff.held(sessionID)).toBe(true)
    yield* f.db.transaction(() => settle(f), { behavior: "immediate" })
    expect(yield* f.children.register(child)).toBeUndefined()
    expect(yield* SessionHandoff.control(sessionID, f.control)).toMatchObject({
      state: "expired",
      reason: "terminal_action",
      boundary: null,
    })
    expect(yield* SessionHandoff.held(sessionID)).toBe(false)
    expect(yield* SessionHandoff.held(child.child_id)).toBe(false)
  }),
)

it.live("a late competing child cannot replace an enrolled call", () =>
  Effect.gen(function* () {
    const f = yield* family
    const first = yield* f.child("ses_first", "foreground")
    const other = yield* f.child("ses_other", "background")
    expect(yield* f.children.register(first)).toBeDefined()
    expect(yield* f.children.register(other)).toBeUndefined()
    expect(yield* f.children.register(first)).toMatchObject({ current: true })
    expect(yield* SessionHandoff.held(other.child_id)).toBe(true)
    expect((yield* SessionHandoff.inspect(sessionID)).descendants.map((d) => d.childSessionID)).toEqual([
      first.child_id,
    ])
  }),
)

for (const edge of ["parent only", "contradictory link", "late link"] as const)
  it.live(`warned recovery cannot transfer an unverified descendant: ${edge}`, () =>
    Effect.gen(function* () {
      const f = yield* family
      const middle = yield* f.child("ses_unverified", "background")
      const leaf = yield* f.child("ses_leaf", "foreground")
      yield* f.db.update(SessionTable).set({ parent_id: middle.child_id }).where(eq(SessionTable.id, leaf.child_id))
      if (edge === "late link") yield* settle(f)
      if (edge !== "parent only") {
        yield* f.db.update(SessionTable).set({ parent_id: null }).where(eq(SessionTable.id, middle.child_id))
        yield* f.db
          .insert(SessionChildTable)
          .values({ ...middle, parent_execution_id: "different", notification_id: SessionMessage.ID.create() })
      }
      const store = yield* SessionExecutionStore.make(f.db)
      const claim = yield* store.begin(leaf.child_id)
      if (!claim) return yield* Effect.die("Missing leaf claim")
      yield* f.db
        .update(SessionExecutionTable)
        .set({ process: null })
        .where(eq(SessionExecutionTable.session_id, leaf.child_id))
      const recovery = yield* ExecutionRecovery.make(f.db, store)
      const result = yield* Effect.flip(
        recovery.authorize({
          scope: { ...scope, sessionID: leaf.child_id, directory: AbsolutePath.make(scope.directory) },
          executionID: claim.id,
          lineage: claim.lineage,
          fence: claim.fence,
          state: claim.state,
          acknowledgeUncertainEffects: true,
          reason: "synthetic recovery",
        }),
      )
      expect(result).toMatchObject({ code: "conflict", message: "Enrolled handoff blocks ordinary continuation" })
      expect((yield* store.read(leaf.child_id))?.fence).toBe(claim.fence)
      expect((yield* SessionHandoff.inspect(sessionID)).descendants).toEqual([])
    }),
  )

it.live("a rejected target expires before application without changing selection", () =>
  Effect.gen(function* () {
    const f = yield* enroll
    yield* SessionHandoff.control(sessionID, f.control)
    const before = yield* SessionHandoff.inspect(sessionID)
    const checked: SessionHandoff.Selection[] = []
    const result = yield* SessionHandoff.applyNext(sessionID, {
      ...f.next,
      validate: (selection) =>
        Effect.sync(() => {
          checked.push(selection)
          return false
        }),
    })
    expect(result).toBeUndefined()
    expect(checked).toEqual([target])
    expect(yield* SessionHandoff.control(sessionID, f.control)).toMatchObject({
      state: "expired",
      boundary: null,
      dispatch: "none",
    })
    expect(yield* SessionHandoff.inspect(sessionID)).toMatchObject({
      pendingRequestID: null,
      identity: before.identity,
      effectiveSelection: before.effectiveSelection,
      boundaries: [],
    })
  }),
)

for (const mode of ["foreground", "background"] as const)
  it.live(`hold covers a registered ${mode} prompt before child startup`, () =>
    Effect.gen(function* () {
      const f = yield* family
      const input = yield* f.child("ses_child", mode)
      expect(yield* f.children.register(input)).toBeDefined()
      expect(yield* SessionHandoff.held(input.child_id)).toBe(true)
      yield* f.db.transaction(() => settle(f), { behavior: "immediate" })
      expect(yield* SessionHandoff.held(sessionID)).toBe(true)
      expect(yield* SessionHandoff.held(input.child_id)).toBe(true)
      const view = yield* SessionHandoff.inspect(sessionID)
      expect(view.state).toBe("terminal")
      expect(view.descendants).toMatchObject([{ link: { mode, childUserMessageID: input.prompt_id } }])
      if (mode === "background") expect(view.taskNotifications).toMatchObject([{ classification: "later_input" }])
    }),
  )

it.live("application, assistant and send are separate facts; lost replies return the latest receipt", () =>
  Effect.gen(function* () {
    const { db, next, control } = yield* enroll
    expect(
      (yield* SessionHandoff.control(sessionID, {
        ...control,
        requestID: "noop",
        target: { ...target, modelID: "first", variant: "default" },
      })).state,
    ).toBe("no_effect")
    expect((yield* SessionHandoff.control(sessionID, control)).state).toBe("pending")
    expect(
      (yield* Effect.flip(SessionHandoff.control(sessionID, { ...control, target: { ...target, variant: "low" } })))
        .code,
    ).toBe("request_id_conflict")
    expect((yield* Effect.flip(SessionHandoff.control(sessionID, { ...control, requestID: "other" }))).code).toBe(
      "pending_conflict",
    )
    expect(yield* SessionHandoff.applyNext(sessionID, next)).toEqual({ requestID: "change", selection: target })
    expect(yield* SessionHandoff.control(sessionID, control)).toMatchObject({
      state: "applied",
      dispatch: "none",
      boundary: { firstOrdinaryAssistantMessageID: null },
    })
    const assistantMessageID = SessionMessage.ID.create()
    yield* db.insert(SessionMessageTable).values({
      session_id: sessionID,
      id: assistantMessageID,
      type: "assistant",
      seq: 3,
      data: {
        agent,
        model: { ...model, id: Model.ID.make("second"), variant: Model.VariantID.make("high") },
        content: [],
        time: { created: 4 },
      },
    })
    const send = {
      permit: next.permit,
      userMessageID: next.userMessageID,
      assistantMessageID,
      requestID: "change",
      selection: target,
    }
    for (const dispatch of ["prepared", "started_or_unknown", "completed"] as const) {
      yield* SessionHandoff.markDispatch(sessionID, { ...send, dispatch })
      expect(yield* SessionHandoff.receipt(sessionID, "change")).toMatchObject({
        dispatch,
        boundary: { firstOrdinaryAssistantMessageID: assistantMessageID },
      })
    }
    const view = yield* SessionHandoff.inspect(sessionID)
    expect(view.identity?.revision).toBe(1)
    expect(view.effectiveSelection).toEqual(target)
    expect(view.baselineSelection?.modelID).toBe("first")
  }),
)

it.live("rejecting C keeps B's selection and dispatch guard for the next step", () =>
  Effect.gen(function* () {
    const { db, next, control } = yield* enroll
    yield* SessionHandoff.control(sessionID, control)
    yield* SessionHandoff.applyNext(sessionID, next)
    const assistantMessageID = SessionMessage.ID.create()
    const second = { ...model, id: Model.ID.make("second"), variant: Model.VariantID.make("high") }
    yield* db.insert(SessionMessageTable).values({
      session_id: sessionID,
      id: assistantMessageID,
      type: "assistant",
      seq: 3,
      data: { agent, model: second, content: [], time: { created: 4, completed: 5 }, finish: "tool-calls" },
    })
    yield* db.insert(SessionPartTable).values({
      session_id: sessionID,
      message_id: assistantMessageID,
      ordinal: 0,
      type: "tool",
      call_id: "second-call",
      data: {
        type: "tool",
        id: "second-call",
        name: "read",
        time: { created: 4, ran: 4, completed: 5 },
        state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
      },
    })
    const expected = (yield* SessionHandoff.inspect(sessionID)).identity
    if (!expected) return yield* Effect.die("Missing applied identity")
    yield* SessionHandoff.control(sessionID, { requestID: "third", expected, target: { ...target, modelID: "third" } })
    const retained = yield* SessionHandoff.applyNext(sessionID, {
      ...next,
      afterAssistantMessageID: assistantMessageID,
      validate: () => Effect.succeed(false),
    })
    expect(retained).toEqual({ requestID: control.requestID, selection: target })
    expect(yield* SessionHandoff.receipt(sessionID, "third")).toMatchObject({ state: "expired", boundary: null })
    expect(yield* SessionHandoff.inspect(sessionID)).toMatchObject({ identity: expected, effectiveSelection: target })
    if (!retained) return yield* Effect.die("Missing dispatch guard")
    const wrong = yield* Effect.flip(
      SessionHandoff.markDispatch(sessionID, {
        ...next,
        ...retained,
        assistantMessageID,
        dispatch: "prepared",
        selection: { ...target, modelID: "first" },
      }),
    )
    expect(wrong.code).toBe("unsupported_dispatch")
  }),
)

it.live("a proven later execution can launch a child without inheriting the finished hold", () =>
  Effect.gen(function* () {
    const f = yield* family
    yield* settle(f)
    const owner = yield* SessionExecutionStore.make(f.db)
    const later = yield* owner.begin(sessionID)
    if (!later) return yield* Effect.die("Missing later execution")
    const assistant = SessionMessage.ID.create()
    yield* f.db.insert(SessionMessageTable).values([
      {
        session_id: sessionID,
        id: SessionMessage.ID.create(),
        type: "user",
        seq: 3,
        data: { text: "later", time: { created: 4 } },
      },
      {
        session_id: sessionID,
        id: assistant,
        type: "assistant",
        seq: 4,
        data: { agent, model, content: [], time: { created: 5 } },
      },
    ])
    yield* f.db.insert(SessionPartTable).values({
      session_id: sessionID,
      message_id: assistant,
      ordinal: 0,
      type: "tool",
      call_id: "call",
      data: {
        type: "tool",
        id: "call",
        name: "subagent",
        time: { created: 5, ran: 5 },
        state: { status: "running", input: {}, metadata: {} },
      },
    })
    const child = yield* f.child("ses_later", "foreground")
    expect(yield* f.children.register({ ...child, parent_message_id: assistant })).toMatchObject({
      parent_execution_id: later.id,
    })
    expect(yield* owner.begin(child.child_id)).toBeDefined()
    expect(yield* SessionHandoff.held(child.child_id)).toBe(false)
    yield* f.db
      .update(SessionChildTable)
      .set({ parent_execution_id: f.next.permit.id })
      .where(eq(SessionChildTable.prompt_id, child.prompt_id))
    expect(yield* SessionHandoff.held(child.child_id)).toBe(true)
  }),
)

it.live("cancellation between control and application expires the request without changing selection", () =>
  Effect.gen(function* () {
    const { db, next, control } = yield* enroll
    yield* SessionHandoff.control(sessionID, control)
    yield* db
      .update(SessionExecutionTable)
      .set({ desired_active: false })
      .where(eq(SessionExecutionTable.session_id, sessionID))
    expect(yield* SessionHandoff.applyNext(sessionID, next)).toBeUndefined()
    expect((yield* SessionHandoff.control(sessionID, control)).state).toBe("expired")
    expect((yield* SessionHandoff.inspect(sessionID)).identity).toEqual(control.expected)
  }),
)

it.live("a changed delivered prompt invalidates the inspected enrollment proof", () =>
  Effect.gen(function* () {
    const { db, next } = yield* setup()
    const { candidate } = yield* SessionHandoff.inspect(sessionID)
    if (!candidate) return yield* Effect.die("Missing candidate")
    yield* db
      .update(SessionMessageTable)
      .set({ data: { text: "changed", selection: { agent, model }, time: { created: 1 } } })
      .where(eq(SessionMessageTable.id, next.userMessageID))
    expect((yield* Effect.flip(SessionHandoff.enroll(sessionID, { ...candidate, requestID: "stale" }))).code).toBe(
      "stale_context",
    )
    expect(yield* SessionHandoff.held(sessionID)).toBe(false)
    expect((yield* Effect.flip(SessionHandoff.receipt(sessionID, "stale"))).code).toBe("not_found")
  }),
)

it.live("later input expires pending control and history requires the exact pair", () =>
  Effect.gen(function* () {
    const { db, next, control } = yield* enroll
    yield* SessionHandoff.control(sessionID, control)
    yield* db.insert(SessionMessageTable).values({
      session_id: sessionID,
      id: SessionMessage.ID.create(),
      seq: 3,
      type: "user",
      data: { text: "later", time: { created: 4 } },
    })
    expect(yield* SessionHandoff.applyNext(sessionID, next)).toBeUndefined()
    expect((yield* SessionHandoff.control(sessionID, control)).state).toBe("expired")
    expect((yield* SessionHandoff.inspect(sessionID)).enrolled).toBe(false)
    const selector = { queueID: "item", userMessageID: next.userMessageID }
    expect(yield* SessionHandoff.inspect(sessionID, selector)).toMatchObject({
      viewKind: "historical",
      identity: control.expected,
      pendingRequestID: null,
    })
    expect((yield* Effect.flip(SessionHandoff.inspect(sessionID, { ...selector, queueID: "other" }))).code).toBe(
      "not_found",
    )
  }),
)
