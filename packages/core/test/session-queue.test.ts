import { describe, expect } from "bun:test"
import { Effect, Exit } from "effect"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionQueue } from "@opencode/schema/session-queue"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionQueueSelection } from "@opencode/core/session/queue-selection"
import { SessionQueueProcess } from "@opencode/core/session/queue-process"
import { SessionQueueDecisionTable, SessionQueueEntryTable } from "@opencode/core/session/queue.sql"
import { testEffect } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { Schedule } from "@opencode/schema/schedule"
import { ScheduleOccurrenceTable } from "@opencode/core/schedule/sql"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node])))
const scope = {
  sessionID: SessionSchema.ID.make("ses_queue_test"),
  projectID: Project.ID.global,
  directory: "/queue-test",
}
const payload: SessionQueue.Payload = {
  kind: "prompt",
  text: "future input",
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ providerID: Provider.ID.make("fixture"), id: Model.ID.make("fixture") }),
}
const setup = Effect.gen(function* () {
  const database = yield* Database.Service
  yield* database.db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/queue-test"), sandboxes: [] })
  yield* database.db.insert(SessionTable).values({
    id: scope.sessionID,
    project_id: scope.projectID,
    directory: scope.directory,
    slug: "queue-test",
    version: "fixture",
  })
  return SessionQueueStore.make(database.db)
})

describe("strict experimental queue storage", () => {
  for (const action of ["requeue", "delete"] as const)
    it.effect(`concurrent conversions require refetch and ${action} reveals only surviving steers`, () =>
      Effect.gen(function* () {
        const queue = yield* setup
        const { db } = yield* Database.Service
        const ids = ["low", "high"]
        for (const id of ids)
          yield* queue.submit(scope, { id, payload, selection: { variant: Model.VariantID.make(id) } })
        const revision = (yield* queue.snapshot(scope)).revision
        const claim = (id: string, revision: number) =>
          queue.claim(scope, { id, owner: "fixture", intent: id, delivery: "queue", revision })
        const claims = yield* Effect.all(
          ids.map((id) => claim(id, revision)),
          { concurrency: "unbounded" },
        )
        const winners = claims.filter((entry) => entry !== undefined)
        expect(winners).toHaveLength(1)
        const first = winners[0]
        const other = first.id === "low" ? "high" : "low"
        const stage = Effect.fnUntraced(function* (entry: SessionQueue.Entry, seq: number) {
          const messageID = SessionMessage.ID.create()
          const selection = { agent: entry.payload.agent, model: entry.payload.model }
          const item = { type: "user", delivery: "steer", payload: { text: payload.text, selection } } as const
          yield* SessionInbox.projectAdmitted(db, {
            id: messageID,
            sessionID: scope.sessionID,
            item,
            enqueuedSeq: seq,
            timeCreated: seq,
          })
          yield* queue.stage(scope, {
            id: entry.id,
            owner: "fixture",
            intent: entry.id,
            messageID,
            prepared: { kind: "prompt", selection, item },
          })
          return messageID
        })
        const older = yield* stage(first, 1)
        expect(yield* claim(other, revision).pipe(Effect.flip)).toMatchObject({ code: "conflict" })
        const second = yield* claim(other, (yield* queue.snapshot(scope)).revision)
        if (!second) return yield* Effect.die("Refetched conversion did not acquire the queue")
        const newer = yield* stage(second, 2)
        expect((yield* queue.read(scope, other)).prepared?.selection.model.variant).toBe(Model.VariantID.make(other))
        const withdraw = Effect.fnUntraced(function* (id: string, messageID: SessionMessage.ID) {
          const revision = (yield* queue.snapshot(scope)).revision
          yield* queue.update(scope, {
            revision,
            mutation: action === "delete" ? { action, id } : { action: "convert", id, delivery: "queue" },
          })
          yield* SessionInbox.projectCancelled(db, { sessionID: scope.sessionID, id: messageID })
          expect(yield* claim(id, revision).pipe(Effect.flip)).toMatchObject({ code: "conflict" })
        })
        yield* withdraw(other, newer)
        expect(yield* SessionInbox.find(db, newer)).toBeUndefined()
        const survivor = yield* queue.claim(scope, { owner: "fixture", intent: "consume", delivery: "steer" })
        expect(survivor).toMatchObject({ id: first.id, messageID: older, payload: { model: { variant: first.id } } })
        if (!survivor) return yield* Effect.die("Missing surviving steer")
        expect(
          yield* queue
            .update(scope, {
              revision: (yield* queue.snapshot(scope)).revision,
              mutation: { action: "delete", id: survivor.id },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ code: "conflict" })
        yield* queue.deliver(scope, { id: survivor.id, owner: "fixture", intent: "consume", messageID: older })
        expect(yield* queue.claim(scope, { owner: "fixture", intent: "next", delivery: "steer" })).toBeUndefined()
        const remaining = (yield* queue.snapshot(scope)).items
        expect(remaining.map((row) => [row.delivery, row.payload.model.variant])).toEqual(
          action === "delete" ? [] : [["queue", Model.VariantID.make(other)]],
        )
      }),
    )

  it.effect("native conversion, requeue and deletion expose only the newest eligible selection", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const sessionID = scope.sessionID
      const ids = [SessionMessage.ID.create(), SessionMessage.ID.create()]
      const sequences = [1, 2] as const
      const latest = SessionInbox.latestSelection(db, sessionID, new Set(sequences))
      for (const [index, id] of ids.entries()) {
        const model = { ...payload.model, variant: Model.VariantID.make(index === 0 ? "low" : "high") }
        yield* SessionInbox.projectAdmitted(db, {
          id,
          sessionID,
          enqueuedSeq: sequences[index],
          timeCreated: index,
          item: {
            type: "user",
            delivery: "queue",
            payload: { text: payload.text, selection: { agent: payload.agent, model } },
          },
        })
      }
      expect(yield* latest).toBeUndefined()
      yield* Effect.all(
        ids.map((id) => SessionInbox.projectDeliveryChanged(db, { sessionID, id, delivery: "steer" })),
        { concurrency: "unbounded" },
      )
      expect((yield* latest)?.model.variant).toBe(Model.VariantID.make("high"))
      const older = yield* SessionInbox.latestSelection(db, sessionID, new Set([sequences[0]]))
      expect(older?.model.variant).toBe(Model.VariantID.make("low"))
      yield* SessionInbox.projectDeliveryChanged(db, { sessionID, id: ids[1], delivery: "queue" })
      expect((yield* latest)?.model.variant).toBe(Model.VariantID.make("low"))
      yield* SessionInbox.projectDeliveryChanged(db, { sessionID, id: ids[1], delivery: "steer" })
      expect((yield* latest)?.model.variant).toBe(Model.VariantID.make("high"))
      yield* SessionInbox.projectCancelled(db, { sessionID, id: ids[1] })
      expect((yield* latest)?.model.variant).toBe(Model.VariantID.make("low"))
      yield* SessionInbox.projectCancelled(db, { sessionID, id: ids[0] })
      expect(yield* latest).toBeUndefined()
    }),
  )

  it.effect("strict selection freezes prompt model and Default through conversion", () =>
    Effect.gen(function* () {
      const queue = yield* setup
      const high = Model.VariantID.make("high")
      const model = { ...payload.model, id: Model.ID.make("explicit") }
      const first = yield* queue.submit(scope, {
        id: "explicit",
        payload: { ...payload, model: { ...payload.model, variant: high } },
        selection: { model: { ...model, variant: high }, variant: null },
      })
      expect(first.payload.model).toEqual(model)
      const fence = { id: first.id, owner: "fixture", intent: "convert" }
      yield* queue.claim(scope, { ...fence, revision: 1, delivery: "queue" })
      yield* queue.stage(scope, {
        ...fence,
        messageID: SessionMessage.ID.create(),
        prepared: {
          kind: "prompt",
          selection: { agent: payload.agent, model: first.payload.model },
          item: { type: "user", delivery: "steer", payload: { text: payload.text } },
        },
      })
      expect((yield* queue.snapshot(scope)).items[0]?.payload.model).toEqual(model)
      expect((yield* queue.read(scope, first.id)).selection?.variant).toBeNull()
    }),
  )

  it.effect("strict selection gives command and agent defaults priority only for the matching model", () =>
    Effect.sync(() => {
      const low = Model.VariantID.make("low")
      const high = Model.VariantID.make("high")
      const agent = { ...payload.model, variant: high }
      const command = { ...payload.model, variant: low }
      const saved = { ...payload.model, id: Model.ID.make("saved") }
      expect(SessionQueueSelection.resolve(saved, {}, command, agent)).toEqual(command)
      expect(SessionQueueSelection.resolve(saved, {}, payload.model, agent)).toEqual(agent)
      expect(SessionQueueSelection.resolve(saved, { variant: null }, command, agent)).toEqual(payload.model)
      expect(SessionQueueSelection.resolve(saved, { model: saved }, command, agent)).toEqual(saved)
      expect(SessionQueueSelection.resolve(saved, { variant: high }, command, agent)).toEqual(agent)
    }),
  )

  it.effect("strict selection survives a changed retry without replacing the saved parent", () =>
    Effect.gen(function* () {
      const queue = yield* setup
      const selection = { model: { ...payload.model, id: Model.ID.make("child") }, variant: null }
      const command = { ...payload, kind: "command" as const, command: "task", arguments: "inspect" }
      const first = yield* queue.submit(scope, { id: "task", payload: command, selection })
      expect(first.payload.model).toEqual(payload.model)
      expect(yield* queue.read(scope, first.id)).toMatchObject({ selection })
      const retry = yield* queue.submit(scope, {
        id: first.id,
        payload: { ...command, arguments: "different" },
        selection: { variant: Model.VariantID.make("missing") },
      })
      expect(retry).toEqual(first)
      expect(yield* queue.submit(scope, { id: first.id, payload }).pipe(Effect.flip)).toMatchObject({
        code: "conflict",
      })
      expect((yield* queue.snapshot(scope)).revision).toBe(1)
    }),
  )

  it.effect("strict selection is refused before managed admission", () =>
    Effect.gen(function* () {
      const queue = yield* setup
      const result = yield* queue
        .submit(scope, { id: "managed", payload, selection: { variant: null } })
        .pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)), Effect.result)
      expect(result).toMatchObject({ _tag: "Failure", failure: { code: "forbidden" } })
      expect((yield* queue.snapshot(scope)).items).toEqual([])
    }),
  )

  it.effect("queue receipt and occurrence association commit or roll back together before invalidation", () =>
    Effect.gen(function* () {
      yield* setup
      const database = yield* Database.Service
      const notifications: number[] = []
      const queue = SessionQueueStore.make(database.db, (_sessionID, revision) =>
        Effect.sync(() => {
          notifications.push(revision)
        }),
      )
      const scheduleID = Schedule.ID.make("sch_atomic_queue")
      const occurrenceID = Schedule.OccurrenceID.create(scheduleID, 0)
      const associate = (receipt: SessionQueue.Entry) =>
        database.db
          .insert(ScheduleOccurrenceTable)
          .values({
            id: occurrenceID,
            schedule_id: scheduleID,
            session_id: scope.sessionID,
            scheduled_at: 0,
            revision: 1,
            status: "accepted",
            queue_id: receipt.id,
            text: "future input",
            directory: AbsolutePath.make(scope.directory),
            project_id: scope.projectID,
            time_created: 0,
            time_updated: 0,
          })
          .run()
          .pipe(Effect.orDie)
      const failed = yield* queue
        .submit(scope, { id: occurrenceID, payload }, (receipt, existing) => {
          expect(existing).toBe(false)
          return associate(receipt).pipe(Effect.andThen(Effect.fail("refused after insertion")))
        })
        .pipe(Effect.result)
      expect(failed).toMatchObject({ _tag: "Failure", failure: "refused after insertion" })
      expect((yield* queue.snapshot(scope)).items).toEqual([])
      expect(yield* database.db.select().from(ScheduleOccurrenceTable)).toEqual([])
      expect(notifications).toEqual([])
      const accepted = yield* queue.submit(scope, { id: occurrenceID, payload }, (receipt, existing) => {
        expect(existing).toBe(false)
        return associate(receipt)
      })
      expect(accepted.id).toBe(occurrenceID)
      expect((yield* database.db.select().from(ScheduleOccurrenceTable))[0]?.queue_id).toBe(occurrenceID)
      expect(notifications).toEqual([1])
      const retry = yield* queue.submit(scope, { id: occurrenceID, payload }, (receipt, existing) =>
        Effect.sync(() => {
          expect(existing).toBe(true)
          expect(receipt).toEqual(accepted)
        }),
      )
      expect(retry).toEqual(accepted)
      expect(notifications).toEqual([1])
    }),
  )

  it.effect(
    "a bound admission can reject an identical pre-existing queue receipt without changing ordinary retries",
    () =>
      Effect.gen(function* () {
        const queue = yield* setup
        const admitted = yield* queue.submit(scope, { id: "pre-existing", payload })
        const rejected = yield* queue
          .submit(scope, { id: "pre-existing", payload }, (_receipt, existing) =>
            existing ? Effect.fail("unassociated receipt") : Effect.void,
          )
          .pipe(Effect.result)
        expect(rejected).toMatchObject({ _tag: "Failure", failure: "unassociated receipt" })
        expect(yield* queue.submit(scope, { id: "pre-existing", payload })).toEqual(admitted)
      }),
  )

  it.effect(
    "managed durable queue refuses unsafe input before inserting any receipt",
    Effect.gen(function* () {
      const queue = yield* setup
      for (const unsafe of [
        { ...payload, files: [{ uri: "file:///never-read" }] },
        {
          ...payload,
          subtasks: [{ agent: Agent.ID.make("build"), prompt: "child", description: "unsupported child" }],
        },
        { ...payload, parts: [{ type: "subtask", prompt: "child" }] },
      ]) {
        const result = yield* queue
          .submit(scope, { id: "denied", payload: unsafe })
          .pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined)), Effect.result)
        expect(result).toMatchObject({ _tag: "Failure" })
      }
      expect((yield* queue.snapshot(scope)).items).toEqual([])
    }),
  )
  for (const positions of [undefined, [-7, -7, -1], [5, 5, 19]])
    it.effect(
      `post-claim admission ties cannot reorder across an immutable row: ${positions ?? "native"}`,
      Effect.gen(function* () {
        const queue = yield* setup
        yield* queue.submit(scope, { id: "m", payload })
        yield* queue.claim(scope, { id: "m", owner: "fixture", intent: "claim", delivery: "queue" })
        yield* queue.abandon(scope, { owner: "fixture", intent: "claim" })
        yield* queue.submit(scope, { id: "z", payload })
        yield* queue.submit(scope, { id: "a", payload })
        if (positions) {
          const database = yield* Database.Service
          yield* Effect.forEach(["m", "z", "a"], (id, index) =>
            database.db
              .update(SessionQueueEntryTable)
              .set({ position: positions[index] })
              .where(eq(SessionQueueEntryTable.id, id)),
          )
        }
        const before = yield* queue.snapshot(scope)
        expect(before.items.map((row) => [row.id, row.state, row.position])).toEqual([
          ["m", "uncertain", positions?.[0] ?? 0],
          ["z", "pending", positions?.[1] ?? 0],
          ["a", "pending", positions?.[2] ?? 1],
        ])
        const result = yield* queue
          .update(scope, {
            revision: before.revision,
            mutation: { action: "reorder", delivery: "queue", ids: ["a", "z"] },
          })
          .pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        expect(yield* queue.snapshot(scope)).toEqual(before)
        yield* queue.update(scope, {
          revision: before.revision,
          mutation: { action: "reorder", delivery: "queue", ids: ["z", "a"] },
        })
        expect(yield* queue.snapshot(scope)).toEqual(before)
      }),
    )

  it.effect(
    "fresh pending slots reorder normally but existing equal slots reject an unrepresentable order",
    Effect.gen(function* () {
      const queue = yield* setup
      yield* queue.submit(scope, { id: "z", payload })
      yield* queue.submit(scope, { id: "a", payload })
      const before = yield* queue.snapshot(scope)
      yield* queue.update(scope, {
        revision: before.revision,
        mutation: { action: "reorder", delivery: "queue", ids: ["a", "z"] },
      })
      expect((yield* queue.snapshot(scope)).items.map((row) => [row.id, row.position])).toEqual([
        ["a", 0],
        ["z", 1],
      ])
      const database = yield* Database.Service
      yield* database.db.update(SessionQueueEntryTable).set({ position: 0 })
      const tied = yield* queue.snapshot(scope)
      const result = yield* queue
        .update(scope, {
          revision: tied.revision,
          mutation: { action: "reorder", delivery: "queue", ids: ["z", "a"] },
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* queue.snapshot(scope)).toEqual(tied)
    }),
  )

  for (const positions of [
    [0, 1, 2, 3, 4, 5],
    [-9, -5, -1, 4, 11, 30],
    [7, 19, 32, 41, 60, 99],
  ])
    it.effect(
      `reorder preserves pending slots around immutable barriers: ${positions}`,
      Effect.gen(function* () {
        const queue = yield* setup
        const database = yield* Database.Service
        const ids = ["f", "a", "b", "g", "c", "d"]
        yield* Effect.forEach(ids, (id) => queue.submit(scope, { id, payload }))
        yield* Effect.forEach(ids, (id, index) =>
          database.db
            .update(SessionQueueEntryTable)
            .set({
              position: positions[index],
              ...(id === "f" ? { state: "uncertain" as const } : id === "g" ? { state: "claimed" as const } : {}),
            })
            .where(eq(SessionQueueEntryTable.id, id)),
        )
        const before = yield* queue.snapshot(scope)
        yield* queue.update(scope, {
          revision: before.revision,
          mutation: { action: "reorder", delivery: "queue", ids: ["b", "a", "d", "c"] },
        })
        const after = yield* queue.snapshot(scope)
        expect(after.items.map((item) => [item.id, item.position])).toEqual([
          ["f", positions[0]],
          ["b", positions[1]],
          ["a", positions[2]],
          ["g", positions[3]],
          ["d", positions[4]],
          ["c", positions[5]],
        ])
        expect(after.items.filter((item) => item.state !== "pending")).toEqual(
          before.items.filter((item) => item.state !== "pending"),
        )
        expect(after.revision).toBe(before.revision + 1)
        yield* queue.update(scope, {
          revision: after.revision,
          mutation: { action: "reorder", delivery: "queue", ids: ["b", "a", "d", "c"] },
        })
        expect((yield* queue.snapshot(scope)).revision).toBe(after.revision)
      }),
    )

  it.effect(
    "all operation envelopes, attachment-only input and canonical optional fields round-trip",
    Effect.gen(function* () {
      const queue = yield* setup
      const prompt = {
        ...payload,
        text: "",
        files: [{ uri: "data:text/plain;base64,Zml4dHVyZQ==", name: "fixture.txt" }],
        system: "stored system",
        format: {
          type: "json_schema" as const,
          schema: { type: "object", properties: { result: { type: "string" } } },
        },
        tools: { read: true, shell: false },
        subtasks: [{ agent: Agent.ID.make("explore"), prompt: "inspect", description: "fixture" }],
      }
      yield* queue.submit(scope, { id: "prompt", payload: prompt })
      yield* queue.submit(scope, {
        id: "prompt",
        front: false,
        delivery: "queue",
        payload: { ...prompt, system: "stored system", tools: { shell: false, read: true } },
      })
      yield* queue.submit(scope, {
        id: "command",
        payload: {
          kind: "command",
          agent: payload.agent,
          model: payload.model,
          command: "fixture",
          arguments: "  meaningful whitespace  ",
          files: prompt.files,
        },
      })
      yield* queue.submit(scope, {
        id: "shell",
        payload: { kind: "shell", agent: payload.agent, model: payload.model, command: "printf fixture" },
      })
      yield* queue.submit(scope, {
        id: "compact",
        payload: { kind: "compact", agent: payload.agent, model: payload.model },
      })
      const snapshot = yield* queue.snapshot(scope)
      expect(snapshot.revision).toBe(4)
      expect(snapshot.items.map((item) => item.payload.kind)).toEqual(["prompt", "command", "shell", "compact"])
      expect(snapshot.items.find((item) => item.id === "prompt")?.payload).toEqual(prompt)
      expect(snapshot.items.find((item) => item.id === "command")?.payload).toMatchObject({
        arguments: "  meaningful whitespace  ",
        files: prompt.files,
      })
      expect(
        yield* queue
          .submit(scope, {
            id: "prompt",
            payload: { ...prompt, model: { ...prompt.model, variant: Model.VariantID.make("default") } },
          })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "conflict" })
    }),
  )

  it.effect(
    "global admission IDs reject another Session and only one same-revision mutation wins",
    Effect.gen(function* () {
      const queue = yield* setup
      yield* queue.submit(scope, { id: "shared-id", payload })
      const database = yield* Database.Service
      const other = { ...scope, sessionID: SessionSchema.ID.make("ses_other_queue") }
      yield* database.db.insert(SessionTable).values({
        id: other.sessionID,
        project_id: other.projectID,
        directory: other.directory,
        slug: "other",
        version: "fixture",
      })
      expect(yield* queue.submit(other, { id: "shared-id", payload }).pipe(Effect.flip)).toMatchObject({
        code: "conflict",
      })
      const mutations = yield* Effect.all(
        [
          queue.update(scope, { revision: 1, mutation: { action: "pause", paused: true } }).pipe(Effect.exit),
          queue.update(scope, { revision: 1, mutation: { action: "delete", id: "shared-id" } }).pipe(Effect.exit),
        ],
        { concurrency: "unbounded" },
      )
      expect(mutations.filter(Exit.isSuccess)).toHaveLength(1)
      expect(mutations.filter(Exit.isFailure)).toHaveLength(1)
      expect((yield* queue.snapshot(scope)).revision).toBe(2)
    }),
  )

  it.effect(
    "exact concurrent retries and terminal tombstones retain immutable admission identity",
    Effect.gen(function* () {
      const queue = yield* setup
      const request = { id: "retry", payload }
      const admissions = yield* Effect.all(
        Array.from({ length: 12 }, () => queue.submit(scope, request)),
        {
          concurrency: "unbounded",
        },
      )
      expect(admissions.every((item) => item.id === "retry")).toBe(true)
      yield* queue.submit(scope, { id: "retry", payload: { ...payload, system: undefined }, front: false })
      expect((yield* queue.snapshot(scope)).revision).toBe(1)
      yield* queue.update(scope, { revision: 1, mutation: { action: "delete", id: "retry" } })
      expect((yield* queue.submit(scope, { ...request, front: false })).state).toBe("deleted")
      expect((yield* queue.snapshot(scope)).revision).toBe(2)
      expect(yield* queue.submit(scope, { ...request, front: true }).pipe(Effect.flip)).toMatchObject({
        code: "conflict",
      })
      expect(
        yield* queue.submit(scope, { ...request, payload: { ...payload, text: "different" } }).pipe(Effect.flip),
      ).toMatchObject({ code: "conflict" })
    }),
  )

  it.effect(
    "group ordering, complete reorder, revision CAS and no-op stability",
    Effect.gen(function* () {
      const queue = yield* setup
      yield* queue.submit(scope, { id: "a", payload })
      yield* queue.submit(scope, { id: "b", payload })
      yield* queue.submit(scope, { id: "front", payload, front: true })
      yield* queue.submit(scope, { id: "steer", payload, delivery: "steer" })
      expect(
        (yield* queue.snapshot(scope)).items.filter((item) => item.delivery === "queue").map((item) => item.id),
      ).toEqual(["front", "a", "b"])
      expect(
        yield* queue
          .update(scope, { revision: 4, mutation: { action: "reorder", delivery: "queue", ids: ["a", "a", "b"] } })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "bad-request" })
      yield* queue.update(scope, {
        revision: 4,
        mutation: { action: "reorder", delivery: "queue", ids: ["b", "front", "a"] },
      })
      const current = yield* queue.snapshot(scope)
      expect(current.revision).toBe(5)
      yield* queue.update(scope, {
        revision: 5,
        mutation: { action: "reorder", delivery: "queue", ids: ["b", "front", "a"] },
      })
      expect((yield* queue.snapshot(scope)).revision).toBe(5)
      expect(
        yield* queue.update(scope, { revision: 4, mutation: { action: "pause", paused: false } }).pipe(Effect.flip),
      ).toMatchObject({ code: "conflict" })
    }),
  )

  it.effect(
    "claim fences, uncertainty, clear and explicit recorded reconciliation",
    Effect.gen(function* () {
      const queue = yield* setup
      yield* queue.submit(scope, { id: "claimed", payload })
      yield* queue.submit(scope, { id: "pending", payload })
      yield* queue.submit(scope, { id: "steer", payload, delivery: "steer" })
      const claim = yield* queue.claim(scope, { owner: "owner", intent: "intent", delivery: "queue" })
      expect(claim?.id).toBe("claimed")
      expect(yield* queue.claim(scope, { owner: "other", intent: "other", delivery: "queue" })).toBeUndefined()
      expect(
        yield* queue.deliver(scope, { id: "claimed", owner: "other", intent: "intent" }).pipe(Effect.flip),
      ).toMatchObject({ code: "conflict" })
      expect(
        yield* queue.update(scope, { revision: 4, mutation: { action: "delete", id: "claimed" } }).pipe(Effect.flip),
      ).toMatchObject({ code: "conflict" })
      yield* queue.abandon(scope, { owner: "owner", intent: "intent" })
      const abandoned = yield* queue.snapshot(scope)
      expect(abandoned.blocked).toBe(true)
      expect(abandoned.items.find((item) => item.id === "claimed")?.state).toBe("uncertain")
      yield* queue.update(scope, { revision: abandoned.revision, mutation: { action: "clear" } })
      const cleared = yield* queue.snapshot(scope)
      expect(cleared.items.map((item) => item.id)).toEqual(["claimed", "steer"])
      yield* queue.update(scope, {
        revision: cleared.revision,
        mutation: {
          action: "reconcile",
          id: "claimed",
          decision: "discard",
          reason: "Operator checked synthetic effect log; do not replay",
          acknowledgePossibleDuplicateEffects: true,
        },
      })
      const database = yield* Database.Service
      const decisions = yield* database.db.select().from(SessionQueueDecisionTable)
      expect(decisions).toHaveLength(1)
      expect(decisions[0]).toMatchObject({ decision: "discard", previous_state: "uncertain", previous_owner: "owner" })
      expect((yield* queue.submit(scope, { id: "claimed", payload })).state).toBe("deleted")
    }),
  )

  it.effect(
    "pause and unblock differ; finite claim ID filter skips a new front item",
    Effect.gen(function* () {
      const queue = yield* setup
      yield* queue.submit(scope, { id: "old", payload })
      yield* queue.block(scope)
      yield* queue.update(scope, { revision: 2, mutation: { action: "pause", paused: true } })
      yield* queue.update(scope, { revision: 3, mutation: { action: "unblock" } })
      expect((yield* queue.snapshot(scope)).paused).toBe(true)
      yield* queue.submit(scope, { id: "new-front", payload, front: true })
      expect(yield* queue.claim(scope, { owner: "owner", intent: "intent", delivery: "queue" })).toBeUndefined()
      const claimed = yield* queue.claim(scope, {
        owner: "owner",
        intent: "intent",
        delivery: "queue",
        flush: new Set(["old"]),
      })
      expect(claimed?.id).toBe("old")
      yield* queue.deliver(scope, { id: "old", owner: "owner", intent: "intent" })
      expect((yield* queue.submit(scope, { id: "old", payload })).state).toBe("delivered")
      expect((yield* queue.snapshot(scope)).items.map((item) => item.id)).toEqual(["new-front"])
      expect((yield* queue.snapshot(scope)).paused).toBe(true)
    }),
  )

  it.effect(
    "scope, archive, global ID collision, validation and rollback",
    Effect.gen(function* () {
      const queue = yield* setup
      expect(yield* queue.snapshot({ ...scope, directory: "/foreign" }).pipe(Effect.flip)).toMatchObject({
        code: "forbidden",
      })
      expect(
        yield* queue.submit(scope, { id: "blank", payload: { ...payload, text: "  " } }).pipe(Effect.flip),
      ).toMatchObject({
        code: "bad-request",
      })
      expect(
        yield* queue
          .submit(scope, { id: "blob", payload: { ...payload, files: [{ uri: "blob:ephemeral" }] } })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "bad-request" })
      const database = yield* Database.Service
      yield* database.db
        .transaction(() =>
          queue.submit(scope, { id: "rollback", payload }).pipe(Effect.andThen(Effect.fail("rollback"))),
        )
        .pipe(Effect.ignore)
      expect((yield* queue.snapshot(scope)).revision).toBe(0)
      expect(yield* database.db.select().from(SessionQueueEntryTable)).toEqual([])
      yield* database.db.update(SessionTable).set({ time_archived: 1 }).where(eq(SessionTable.id, scope.sessionID))
      expect(yield* queue.snapshot(scope).pipe(Effect.flip)).toMatchObject({ code: "conflict" })
    }),
  )

  it.live(
    "a real SQLite file preserves controls, receipts and reservations after close and reopen",
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const model = { ...payload.model, id: Model.ID.make("retained-model") }
      const selection = { model, variant: null }
      const layer = () =>
        AppNodeBuilder.build(
          LayerNode.group([Database.configured({ path: path.join(directory.path, "queue.sqlite") })]),
        )
      const before = yield* setup.pipe(
        Effect.flatMap((queue) =>
          Effect.gen(function* () {
            yield* queue.submit(scope, { id: "retained", payload, selection })
            yield* queue.submit(scope, { id: "deleted", payload })
            yield* queue.update(scope, { revision: 2, mutation: { action: "delete", id: "deleted" } })
            yield* queue.claim(scope, {
              owner: "unverifiable-legacy-owner",
              intent: "retained-intent",
              delivery: "queue",
            })
            yield* queue.update(scope, { revision: 4, mutation: { action: "pause", paused: true } })
            yield* queue.block(scope)
            return yield* queue.snapshot(scope)
          }),
        ),
        Effect.provide(layer()),
        Effect.scoped,
      )
      yield* Effect.gen(function* () {
        const database = yield* Database.Service
        const queue = SessionQueueStore.make(database.db)
        expect(yield* queue.snapshot(scope)).toEqual(before)
        const retained = yield* queue.read(scope, "retained")
        expect(retained.selection).toEqual(selection)
        expect(retained.payload.model).toEqual(model)
        expect((yield* queue.submit(scope, { id: "deleted", payload })).state).toBe("deleted")
        expect((yield* queue.snapshot(scope)).revision).toBe(before.revision)
        expect(
          yield* queue.claim(scope, {
            owner: "foreign",
            intent: "foreign",
            delivery: "queue",
            flush: new Set(["retained"]),
          }),
        ).toBeUndefined()
      }).pipe(Effect.provide(layer()), Effect.scoped)
    }),
  )

  it.live(
    "live owners stay reserved; comparable missing owners quarantine exactly once",
    Effect.gen(function* () {
      const queue = yield* setup
      const owner = yield* SessionQueueProcess.capture
      if (!owner) {
        // Unavailable host identity is fail-closed, including on non-Linux test hosts.
        expect(yield* SessionQueueProcess.liveness(null)).toBe("unknown")
        return
      }
      yield* queue.submit(scope, { id: "owner", payload })
      yield* queue.claim(scope, { owner: JSON.stringify(owner), intent: "live-intent", delivery: "queue" })
      expect((yield* queue.snapshot(scope)).revision).toBe(2)
      expect(
        yield* queue
          .update(scope, {
            revision: 2,
            mutation: {
              action: "reconcile",
              id: "owner",
              decision: "retry",
              reason: "must not steal live owner",
              acknowledgePossibleDuplicateEffects: true,
            },
          })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "conflict" })
      const database = yield* Database.Service
      yield* database.db
        .update(SessionQueueEntryTable)
        .set({ owner: JSON.stringify({ ...owner, pid: 2147483647 }) })
        .where(eq(SessionQueueEntryTable.id, "owner"))
      const quarantined = yield* queue.snapshot(scope)
      expect(quarantined.revision).toBe(3)
      expect(quarantined.blocked).toBe(true)
      expect(quarantined.items[0]?.state).toBe("uncertain")
      expect(yield* queue.snapshot(scope)).toEqual(quarantined)
    }),
  )
})
