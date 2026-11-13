import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { and, eq, sql } from "drizzle-orm"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionDiff } from "@opencode/core/session/diff"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionInbox.node,
      Session.node,
      LocationServiceMap.node,
    ]),
    [Global.node.replace(tempGlobalLayer), SessionExecution.node.replace(SessionExecution.noopLayer), offlineModels],
  ),
)

const summarize = (file: { file: string; status: string; additions: number; deletions: number }) => [
  file.file,
  file.status,
  file.additions,
  file.deletions,
]
const storageIt = testEffect(tempGlobalLayer)

/** Times each phase of a test, so one that runs out of time can say which step it was in and how long the others took. */
const phases = () => {
  const finished: string[] = []
  const started = performance.now()
  const current: { name?: string; at: number } = { at: started }
  const timed = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      Object.assign(current, { name, at: performance.now() })
      return effect.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            finished.push(`${name} ${Math.round(performance.now() - current.at)}ms`)
            current.name = undefined
          }),
        ),
      )
    })
  const report = () =>
    `timed out ${current.name ? `in "${current.name}" after ${Math.round(performance.now() - current.at)}ms` : "between phases"}` +
    ` (${Math.round(performance.now() - started)}ms in); finished: ${finished.join(", ")}`
  return { timed, report }
}

describe("Session.diff", () => {
  storageIt.live(
    "read-only native diffs preserve complete User rows across concurrency, interruption and file database reopen",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "private-diff-project")
        yield* Effect.promise(async () => {
          await fs.mkdir(directory)
          await Bun.write(path.join(directory, "first.txt"), "first\n")
          await Bun.write(path.join(directory, "second.txt"), "second\n")
          await $`git init -q`.cwd(directory).quiet()
          await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
        })
        const global = yield* Global.Service
        const reopened = () =>
          AppNodeBuilder.build(
            LayerNode.group([
              Database.node,
              Bus.node,
              SessionInbox.node,
              SessionProjector.node,
              Session.node,
              LocationServiceMap.node,
            ]),
            [
              Global.node.replace(Layer.succeed(Global.Service, global)),
              Database.node.replace(Database.configured({ path: path.join(tmp.path, "diff.sqlite") })),
              SessionExecution.node.replace(SessionExecution.noopLayer),
              offlineModels,
            ],
          )
        const retained = yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const bus = yield* Bus.Service
          const db = (yield* Database.Service).db
          const locations = yield* LocationServiceMap.Service
          const created = yield* sessions.create({
            title: "Private durable diff",
            location: { directory: AbsolutePath.make(directory) },
          })
          return yield* Effect.gen(function* () {
            const plugins = yield* Plugin.Service
            yield* plugins.awaitActivation
            const snapshot = yield* Snapshot.Service
            const firstStart = yield* snapshot.capture()
            if (!firstStart) return yield* Effect.die("Missing first private snapshot")
            const inbox = yield* SessionInbox.Service
            const user = Effect.fn(function* (text: string) {
              const id = SessionMessage.ID.create()
              yield* inbox.admit({
                id,
                sessionID: created.id,
                item: {
                  type: "user",
                  delivery: "steer",
                  payload: {
                    text,
                    files: [
                      {
                        data: "cHJpdmF0ZQ==",
                        mime: "text/plain",
                        source: { type: "inline" },
                        name: "private.txt",
                        description: "Retained inline fixture",
                      },
                    ],
                    agents: [],
                    skills: [],
                    metadata: { title: "User title", body: "User body", nested: { retained: true } },
                  },
                },
              })
              yield* SessionInbox.promote(db, bus, created.id, "steer")
              const row = yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, id)).get()
              if (!row) return yield* Effect.die("Missing native projected User")
              yield* db
                .update(SessionMessageTable)
                .set({
                  data: {
                    ...row.data,
                    experimental: {
                      textParts: [{ id: "text-fixture", text, timeCreated: 1 }],
                      filePartIDs: ["file-fixture"],
                      fileParts: [{ id: "file-fixture", name: "private.txt", timeCreated: 1 }],
                    },
                  },
                })
                .where(eq(SessionMessageTable.id, id))
              return id
            })
            const step = Effect.fn(function* (start: Snapshot.ID, name: string) {
              const id = SessionMessage.ID.create()
              yield* bus.publish(SessionEvent.Step.Started, {
                sessionID: created.id,
                assistantMessageID: id,
                agent: Agent.defaultID,
                model: { id: Model.ID.make("private"), providerID: Provider.ID.make("private") },
                snapshot: start,
                started: 0,
              })
              yield* Effect.promise(() => Bun.write(path.join(directory, name), `${name} changed\n`))
              const end = yield* snapshot.capture()
              if (!end) return yield* Effect.die("Missing private end snapshot")
              yield* bus.publish(SessionEvent.Step.Ended, {
                sessionID: created.id,
                assistantMessageID: id,
                finish: "stop",
                snapshot: end,
                cost: Money.USD.zero,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              })
              yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: created.id })
              return end
            })
            const first = yield* user("First complete User body")
            const firstEnd = yield* step(firstStart, "first.txt")
            const second = yield* user("Second independent User body")
            yield* step(firstEnd, "second.txt")
            const session = yield* sessions.get(created.id)
            const diff = (from: SessionMessage.ID) =>
              SessionDiff.turn(db, locations, { session, active: false, from, context: 0 })
            const expectedFirst = yield* diff(first)
            const expectedSecond = yield* diff(second)
            expect(expectedFirst.map(summarize)).toEqual([["first.txt", "modified", 1, 1]])
            expect(expectedSecond.map(summarize)).toEqual([["second.txt", "modified", 1, 1]])
            const users = () =>
              db
                .select()
                .from(SessionMessageTable)
                .where(and(eq(SessionMessageTable.session_id, created.id), eq(SessionMessageTable.type, "user")))
                .orderBy(SessionMessageTable.seq)
            const beforeRows = yield* users()
            const beforeSeq = yield* Bus.latestSequence(db, created.id)
            const beforeChanges = yield* db.get<{ count: number }>(sql`select total_changes() as count`)
            expect(beforeChanges).toMatchObject({ count: expect.any(Number) })
            const reads = yield* Effect.all([diff(first), diff(first), diff(second), diff(first), diff(second)], {
              concurrency: "unbounded",
            })
            expect(reads).toEqual([expectedFirst, expectedFirst, expectedSecond, expectedFirst, expectedSecond])
            expect(yield* users()).toEqual(beforeRows)
            expect(yield* Bus.latestSequence(db, created.id)).toBe(beforeSeq)
            expect(yield* db.get<{ count: number }>(sql`select total_changes() as count`)).toEqual(beforeChanges)
            let gate = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
            const heldLocations = {
              ...locations,
              get: (location: Parameters<typeof locations.get>[0]) =>
                Layer.effect(
                  Snapshot.Service,
                  Effect.gen(function* () {
                    const original = yield* Snapshot.Service
                    return {
                      ...original,
                      diff: (input: Snapshot.DiffInput) => {
                        const current = gate
                        return input.from === firstStart
                          ? Deferred.succeed(current.entered, undefined).pipe(
                              Effect.andThen(Deferred.await(current.release)),
                              Effect.andThen(original.diff(input)),
                            )
                          : original.diff(input)
                      },
                    }
                  }),
                ).pipe(Layer.provideMerge(locations.get(location))),
            }
            const held = () => SessionDiff.turn(db, heldLocations, { session, active: false, from: first, context: 0 })
            return yield* Effect.gen(function* () {
              const reading = yield* held().pipe(Effect.forkChild)
              yield* Deferred.await(gate.entered)
              expect(yield* diff(second)).toEqual(expectedSecond)
              const current = (yield* users())[0]
              if (!current) return yield* Effect.die("Missing current User during held read")
              yield* db
                .update(SessionMessageTable)
                .set({
                  data: {
                    ...current.data,
                    text: "Concurrent updated body",
                    metadata: { title: "Concurrent title", nested: { retained: true }, latest: "kept" },
                  },
                })
                .where(eq(SessionMessageTable.id, first))
              const updated = yield* users()
              yield* Deferred.succeed(gate.release, undefined)
              expect(yield* Fiber.join(reading)).toEqual(expectedFirst)
              expect(yield* users()).toEqual(updated)
              gate = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
              const interrupted = yield* held().pipe(Effect.forkChild)
              yield* Deferred.await(gate.entered)
              yield* Fiber.interrupt(interrupted)
              expect(Exit.isFailure(yield* Fiber.await(interrupted))).toBe(true)
              expect(yield* Deferred.isDone(gate.release)).toBe(false)
              expect(yield* db.get<{ value: number }>(sql`select 7 as value`)).toEqual({ value: 7 })
              expect(yield* diff(first)).toEqual(expectedFirst)
              expect(yield* users()).toEqual(updated)
              return { sessionID: created.id, first, second, users: updated, expectedFirst, expectedSecond }
            }).pipe(Effect.ensuring(Effect.suspend(() => Deferred.succeed(gate.release, undefined))))
          }).pipe(Effect.provide(locations.get(created.location)))
        }).pipe(Effect.provide(reopened()), Effect.scoped)
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const db = (yield* Database.Service).db
          expect(yield* sessions.diff({ sessionID: retained.sessionID, from: retained.first, context: 0 })).toEqual(
            retained.expectedFirst,
          )
          expect(yield* sessions.diff({ sessionID: retained.sessionID, context: 0 })).toEqual(retained.expectedSecond)
          expect(
            yield* db
              .select()
              .from(SessionMessageTable)
              .where(and(eq(SessionMessageTable.session_id, retained.sessionID), eq(SessionMessageTable.type, "user")))
              .orderBy(SessionMessageTable.seq),
          ).toEqual(retained.users)
        }).pipe(Effect.provide(reopened()), Effect.scoped)
      }),
  )
  it.live(
    "diffs the busy period containing a user message and ranges across later turns",
    () => {
      const { timed, report } = phases()
      return Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "project")
        const write = (name: string, content: string) => () => Bun.write(path.join(directory, name), content)
        yield* timed(
          "git setup",
          Effect.promise(async () => {
            await fs.mkdir(directory)
            await write("first.txt", "first\n")()
            await write("second.txt", "second\n")()
            await write("manual.txt", "manual\n")()
            await $`git init -q`.cwd(directory).quiet()
            await $`git -c core.fsmonitor=false add .`.cwd(directory).quiet()
          }),
        )
        const sessions = yield* Session.Service
        const database = yield* Database.Service
        const bus = yield* Bus.Service
        const locations = yield* LocationServiceMap.Service
        const created = yield* timed(
          "session create",
          sessions.create({ location: { directory: AbsolutePath.make(directory) } }),
        )
        const diff = (input?: { from?: SessionMessage.ID; to?: SessionMessage.ID }) =>
          timed(
            "diff",
            sessions
              .diff({ sessionID: created.id, context: 0, ...input })
              .pipe(Effect.map((files) => files.map(summarize))),
          )
        expect(yield* diff()).toEqual([])

        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* timed("plugin startup", plugins.awaitActivation)
          const snapshot = yield* Snapshot.Service
          const usage = {
            cost: Money.USD.zero,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          }
          const prompt = Effect.fn(function* (text: string) {
            const admitted = yield* timed(
              `prompt "${text}"`,
              sessions.prompt({ sessionID: created.id, text, resume: false }),
            )
            yield* timed("promote", SessionInbox.promote(database.db, bus, created.id, "steer"))
            return admitted.id
          })
          const step = Effect.fn(function* (edit: () => Promise<unknown>, end: "recorded" | "unrecorded" | "running") {
            const before = yield* timed("snapshot before", snapshot.capture())
            if (!before) throw new Error("Start snapshot missing")
            const assistantMessageID = SessionMessage.ID.create()
            yield* bus.publish(SessionEvent.Step.Started, {
              sessionID: created.id,
              assistantMessageID,
              agent: Agent.defaultID,
              model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test-provider") },
              snapshot: before,
              started: 0,
            })
            yield* timed("edit", Effect.promise(edit))
            if (end === "running") return assistantMessageID
            const after = end === "recorded" ? yield* timed("snapshot after", snapshot.capture()) : undefined
            yield* bus.publish(SessionEvent.Step.Ended, {
              sessionID: created.id,
              assistantMessageID,
              finish: "stop",
              ...usage,
              snapshot: after,
              files:
                after && before
                  ? yield* timed("snapshot files", snapshot.files({ from: before, to: after }))
                  : undefined,
            })
            return assistantMessageID
          })

          const idle = (outcome: "succeeded" | "failed") =>
            outcome === "succeeded"
              ? bus.publish(SessionEvent.Execution.Succeeded, { sessionID: created.id })
              : bus.publish(SessionEvent.Execution.Failed, {
                  sessionID: created.id,
                  error: { type: "unknown", message: "failed" },
                })

          // Before any idle marker exists, a prompt's turn ends at the next prompt.
          const first = yield* prompt("Edit the first file")
          const firstStep = yield* step(write("first.txt", "first edited\n"), "recorded")
          // Edits made while idle are not a turn's work, but a range spanning them still sees them.
          yield* Effect.promise(write("manual.txt", "manual edited\n"))
          const second = yield* prompt("Edit the second file")
          yield* step(write("second.txt", "second edited\n"), "recorded")
          expect(yield* diff()).toEqual([["second.txt", "modified", 1, 1]])
          expect(yield* diff({ from: first })).toEqual([["first.txt", "modified", 1, 1]])

          // Once markers exist, a turn spans a whole busy period, steers included; earlier history merges into the first one.
          yield* idle("succeeded")
          const third = yield* prompt("Add a third file")
          yield* step(write("third.txt", "third\n"), "recorded")
          const steer = yield* prompt("Also add a fourth file")
          yield* step(write("fourth.txt", "fourth\n"), "recorded")
          yield* idle("failed")
          const busy = [
            ["fourth.txt", "added", 1, 0],
            ["third.txt", "added", 1, 0],
          ]
          expect(yield* diff()).toEqual(busy)
          expect(yield* diff({ from: steer })).toEqual(busy)
          expect(yield* diff({ from: second })).toEqual([
            ["first.txt", "modified", 1, 1],
            ["manual.txt", "modified", 1, 1],
            ["second.txt", "modified", 1, 1],
          ])
          expect(yield* diff({ from: first, to: third })).toEqual([
            ["first.txt", "modified", 1, 1],
            ["fourth.txt", "added", 1, 0],
            ["manual.txt", "modified", 1, 1],
            ["second.txt", "modified", 1, 1],
            ["third.txt", "added", 1, 0],
          ])
          const full = yield* sessions.diff({ sessionID: created.id, from: first })
          expect(full[0]?.patch).toContain("-first\n+first edited\n")
          expect(yield* diff({ from: steer, to: second }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.TurnRangeError",
            field: "to",
          })
          expect(yield* diff({ from: firstStep }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.TurnRangeError",
            field: "from",
          })
          expect(yield* diff({ from: first, to: firstStep }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.TurnRangeError",
            field: "to",
          })
          expect(yield* diff({ from: SessionMessage.ID.create() }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.MessageNotFoundError",
          })

          // A completed step without an end snapshot falls back to the last recorded end.
          yield* prompt("Edit both files again")
          yield* step(write("first.txt", "first edited twice\n"), "recorded")
          yield* step(write("second.txt", "second edited twice\n"), "unrecorded")
          yield* idle("succeeded")
          expect(yield* diff()).toEqual([["first.txt", "modified", 1, 1]])

          // Only a step still running in the active session compares against the working copy.
          yield* prompt("Delete the manual file")
          yield* step(() => fs.rm(path.join(directory, "manual.txt")), "running")
          expect(yield* diff()).toEqual([])
          const session = yield* sessions.get(created.id)
          const live = yield* SessionDiff.turn(database.db, locations, { session, active: true, context: 0 })
          expect(live.map(summarize)).toEqual([["manual.txt", "deleted", 0, 1]])

          // Reverting removes later history, markers included; a fork keeps the copied turns.
          yield* sessions.revert.stage({ sessionID: created.id, messageID: steer, files: false })
          yield* sessions.revert.commit(created.id)
          expect(yield* diff()).toEqual([["third.txt", "added", 1, 0]])
          expect(yield* diff({ from: steer }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.MessageNotFoundError",
          })
          const forked = yield* sessions.fork({ sessionID: created.id })
          expect((yield* sessions.diff({ sessionID: forked.id, context: 0 })).map(summarize)).toEqual([
            ["third.txt", "added", 1, 0],
          ])
          // Messages are scoped to their own Session.
          expect(yield* sessions.diff({ sessionID: forked.id, from: first }).pipe(Effect.flip)).toMatchObject({
            _tag: "Session.MessageNotFoundError",
          })
        }).pipe(Effect.provide(LocationServiceMap.Service.get(created.location)))
      }).pipe(
        // Below the test's timeout, so the report is printed instead of Bun's bare "timed out".
        Effect.timeoutOrElse({ duration: "25 seconds", orElse: () => Effect.die(new Error(report())) }),
      )
    },
    // Real Location/plugin startup and Git snapshots can exceed five seconds under CI load.
    { timeout: 30_000 },
  )
})
