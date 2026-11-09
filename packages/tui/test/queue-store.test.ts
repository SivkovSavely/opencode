import { expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { Database } from "@opencode/core/database/database"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionQueue } from "@opencode/schema/session-queue"
import { SessionID } from "@opencode/schema/session-id"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { testEffect } from "../../core/test/lib/effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { createQueueController } from "../src/queue/controller"
import { createQueueDialog } from "../src/queue/dialog"
import { createComputed, createRoot } from "solid-js"

const it = testEffect(Layer.empty)

it.live(
  "TUI controller uses real disposable F006 CAS and durable tombstones without execution",
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    yield* Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = {
        sessionID: SessionID.make("ses_tui_queue_store"),
        projectID: Project.ID.global,
        directory: directory.path,
      }
      yield* database.db
        .insert(ProjectTable)
        .values({ id: scope.projectID, worktree: AbsolutePath.make(directory.path), sandboxes: [] })
      yield* database.db.insert(SessionTable).values({
        id: scope.sessionID,
        project_id: scope.projectID,
        directory: scope.directory,
        slug: "tui-fixture",
        version: "fixture",
      })
      const store = SessionQueueStore.make(database.db)
      const context = yield* Effect.context()
      const run = Effect.runPromiseWith(context)
      const reordered = Promise.withResolvers<void>()
      const queue = createQueueController({
        list: () => run(store.snapshot(scope)),
        submit: (_, input) => run(store.submit(scope, input)),
        update: (_, input) =>
          run(store.update(scope, input).pipe(Effect.andThen(store.snapshot(scope)))).finally(() => {
            if (input.mutation.action === "reorder") reordered.resolve()
          }),
        flush: () => Promise.reject(new Error("No dispatcher in this admission-only fixture")),
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => queue.dispose()))
      const entry = Schema.decodeUnknownSync(SessionQueue.Submit)({
        id: "tui-receipt",
        payload: {
          kind: "prompt",
          text: "admit only",
          agent: "build",
          model: { providerID: "fake", id: "fake", variant: "" },
        },
      })
      expect(yield* Effect.promise(() => queue.submit(scope.sessionID, entry))).toBe(true)
      expect(queue.pending(scope.sessionID)).toHaveLength(1)
      expect(yield* Effect.promise(() => queue.update(scope.sessionID, { action: "delete", id: entry.id }))).toBe(true)
      expect(queue.pending(scope.sessionID)).toHaveLength(0)
      // An identical retry is acknowledged, but the durable tombstone prevents resurrection.
      expect(yield* Effect.promise(() => queue.submit(scope.sessionID, entry))).toBe(true)
      expect(queue.pending(scope.sessionID)).toHaveLength(0)
      expect(yield* Effect.promise(() => queue.submit(scope.sessionID, { ...entry, front: true }))).toBe(false)
      expect(queue.data.errors[scope.sessionID]).toBeTruthy()
      expect(queue.pending(scope.sessionID)).toHaveLength(0)
      yield* Effect.forEach(["f", "a", "b"], (id) => store.submit(scope, { ...entry, id }))
      yield* store.claim(scope, { id: "f", owner: "fixture", intent: "claim", delivery: "queue" })
      yield* store.abandon(scope, { owner: "fixture", intent: "claim" })
      const before = yield* store.snapshot(scope)
      yield* Effect.promise(() => queue.refresh(scope.sessionID))
      const root = createRoot((dispose) => ({ dispose, dialog: createQueueDialog(queue, scope.sessionID) }))
      yield* Effect.addFinalizer(() => Effect.sync(root.dispose))
      root.dialog.key({ name: "down" })
      expect(root.dialog.current()?.id).toBe("a")
      root.dialog.key({ name: "down", shift: true })
      yield* Effect.promise(() => reordered.promise)
      yield* Effect.promise(() => queue.refresh(scope.sessionID))
      expect(root.dialog.rows().map((row) => [row.id, row.position])).toEqual([
        ["f", before.items[0].position],
        ["b", before.items[1].position],
        ["a", before.items[2].position],
      ])
      expect(root.dialog.current()?.id).toBe("a")
      expect(queue.data.errors[scope.sessionID]).toBeUndefined()
      // Admission after the claim reuses position zero, tying the immutable row.
      expect(yield* Effect.promise(() => queue.update(scope.sessionID, { action: "delete", id: "a" }))).toBe(true)
      expect(yield* Effect.promise(() => queue.update(scope.sessionID, { action: "delete", id: "b" }))).toBe(true)
      yield* store.submit(scope, { ...entry, id: "z" })
      yield* store.submit(scope, { ...entry, id: "c" })
      const tied = yield* store.snapshot(scope)
      expect(tied.items.map((row) => [row.id, row.position])).toEqual([
        ["f", 0],
        ["z", 0],
        ["c", 1],
      ])
      yield* Effect.promise(() => queue.refresh(scope.sessionID))
      const settled = Promise.withResolvers<void>()
      const collision = createRoot((dispose) => {
        let started = false
        createComputed(() => {
          if (queue.data.busy[scope.sessionID]) started = true
          if (started && !queue.data.busy[scope.sessionID]) settled.resolve()
        })
        return { dispose, dialog: createQueueDialog(queue, scope.sessionID) }
      })
      yield* Effect.addFinalizer(() => Effect.sync(collision.dispose))
      collision.dialog.key({ name: "down" })
      expect(collision.dialog.current()?.id).toBe("z")
      collision.dialog.key({ name: "down", shift: true })
      yield* Effect.promise(() => settled.promise)
      expect(yield* store.snapshot(scope)).toEqual(tied)
      expect(collision.dialog.rows().map((row) => row.id)).toEqual(["f", "z", "c"])
      expect(collision.dialog.current()?.id).toBe("z")
      expect(queue.data.errors[scope.sessionID]).toContain("immutable")
    }).pipe(
      Effect.provide(Database.layer({ path: `${directory.path}/queue.db` })),
      Effect.provideService(Global.Service, Global.make({ data: directory.path })),
    )
  }),
)

for (const [immutable, first, second, accepted] of [
  ["B", "z", "a", true],
  ["\uE000", "\u{10000}", "\uE001", true],
  ["m", "z", "a", false],
] as const) {
  it.live(
    `SQLite binary order survives TUI reorder ${JSON.stringify([immutable, first, second])}`,
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      yield* Effect.gen(function* () {
        const database = yield* Database.Service
        const scope = {
          sessionID: SessionID.make("ses_binary_order"),
          projectID: Project.ID.global,
          directory: directory.path,
        }
        yield* database.db.insert(ProjectTable).values({
          id: scope.projectID,
          worktree: AbsolutePath.make(directory.path),
          sandboxes: [],
        })
        yield* database.db.insert(SessionTable).values({
          id: scope.sessionID,
          project_id: scope.projectID,
          directory: scope.directory,
          slug: "binary",
          version: "fixture",
        })
        const store = SessionQueueStore.make(database.db)
        const input = Schema.decodeUnknownSync(SessionQueue.Submit)({
          id: immutable,
          payload: { kind: "compact", agent: "build", model: { providerID: "fake", id: "fake" } },
        })
        yield* store.submit(scope, input)
        yield* store.claim(scope, { id: immutable, owner: "fixture", intent: "claim", delivery: "queue" })
        yield* store.abandon(scope, { owner: "fixture", intent: "claim" })
        yield* store.submit(scope, { ...input, id: first })
        yield* store.submit(scope, { ...input, id: second })
        const before = yield* store.snapshot(scope)
        expect(before.items.map((row) => [row.id, row.position])).toEqual([
          [immutable, 0],
          [first, 0],
          [second, 1],
        ])
        const run = Effect.runPromiseWith(yield* Effect.context())
        const queue = createQueueController({
          list: () => run(store.snapshot(scope)),
          submit: (_, input) => run(store.submit(scope, input)),
          update: (_, input) => run(store.update(scope, input).pipe(Effect.andThen(store.snapshot(scope)))),
          flush: () => Promise.reject(new Error("admission only")),
        })
        yield* Effect.addFinalizer(() => Effect.sync(queue.dispose))
        yield* Effect.promise(() => queue.refresh(scope.sessionID))
        const settled = Promise.withResolvers<void>()
        const root = createRoot((dispose) => {
          let started = false
          createComputed(() => {
            if (queue.data.busy[scope.sessionID]) started = true
            if (started && !queue.data.busy[scope.sessionID]) settled.resolve()
          })
          return { dispose, dialog: createQueueDialog(queue, scope.sessionID) }
        })
        yield* Effect.addFinalizer(() => Effect.sync(root.dispose))
        expect(root.dialog.rows().map((row) => row.id)).toEqual(before.items.map((row) => row.id))
        root.dialog.key({ name: "down" })
        expect(root.dialog.current()?.id).toBe(first)
        root.dialog.key({ name: "down", shift: true })
        yield* Effect.promise(() => settled.promise)
        const after = yield* store.snapshot(scope)
        expect(after.items.map((row) => row.id)).toEqual(
          accepted ? [immutable, second, first] : [immutable, first, second],
        )
        expect(root.dialog.rows().map((row) => row.id)).toEqual(after.items.map((row) => row.id))
        expect(root.dialog.current()?.id).toBe(first)
        expect(after.revision).toBe(before.revision + Number(accepted))
        if (!accepted) {
          expect(after).toEqual(before)
          expect(queue.data.errors[scope.sessionID]).toContain("immutable")
        }
        if (accepted) expect(queue.data.errors[scope.sessionID]).toBeUndefined()
      }).pipe(
        Effect.provide(Database.layer({ path: `${directory.path}/queue.db` })),
        Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      )
    }),
  )
}
