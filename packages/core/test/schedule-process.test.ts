import { expect } from "bun:test"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { Clock, Context, Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { Schedule } from "@opencode/core/schedule"
import { ScheduleTable, ScheduleOccurrenceTable } from "@opencode/core/schedule/sql"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { SessionQueueEntryTable } from "@opencode/core/session/queue.sql"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionQueueProcess } from "@opencode/core/session/queue-process"
import { Bus } from "@opencode/core/bus"
import { Project } from "@opencode/schema/project"
import { Global } from "@opencode/util/global"
import { fixedClock, graph, seed, sessionID } from "./fixture/schedule-process"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)
const identity = await Effect.runPromise(SessionQueueProcess.capture)

it.live("two live native Schedule instances fence an expired owner while its original preparation is held", () =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped("f035-two-schedulers-")
    const filename = `${root.path}/schedule.db`
    const preparing = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const hold = Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Deferred.await(release)))
    const first = yield* Layer.build(graph(filename, Effect.void, hold).pipe(Layer.fresh)).pipe(
      Effect.provideService(Global.Service, Global.make({ data: root.path })),
      Effect.provideService(Clock.Clock, fixedClock(0)),
    )
    const second = yield* Layer.build(graph(filename).pipe(Layer.fresh)).pipe(
      Effect.provideService(Global.Service, Global.make({ data: root.path })),
      Effect.provideService(Clock.Clock, fixedClock(0)),
    )
    yield* seed(root.path).pipe(Effect.provideContext(first))
    const owner = Context.get(first, Schedule.Service)
    const successor = Context.get(second, Schedule.Service)
    const db = Context.get(second, Database.Service).db
    const schedule = yield* owner
      .create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        missed: "all",
        action: { type: "prompt", prompt: "one original slot" },
      })
      .pipe(Effect.provideService(Clock.Clock, fixedClock(0)))
    const old = yield* owner.tick.pipe(
      Effect.provideService(Clock.Clock, fixedClock(0)),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* Deferred.await(preparing)
    yield* successor.tick.pipe(Effect.provideService(Clock.Clock, fixedClock(0)))
    expect(yield* db.select().from(SessionQueueEntryTable).all().pipe(Effect.orDie)).toHaveLength(0)
    yield* successor.tick.pipe(Effect.provideService(Clock.Clock, fixedClock(60_000)))
    expect(yield* db.select().from(SessionQueueEntryTable).all().pipe(Effect.orDie)).toHaveLength(1)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(old)
    const occurrences = yield* db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)
    expect(occurrences).toHaveLength(1)
    expect(occurrences[0].id).toBe(Schedule.OccurrenceID.create(schedule.id, 0))
    expect(yield* successor.get(schedule.id)).toMatchObject({ runCount: 1, deliveredCount: 0 })
  }).pipe(Effect.scoped),
)

const start = (root: string, mode: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const token = crypto.randomUUID()
      for (const dir of ["home", "config", "data", "cache", "state", "tmp", "emptyconfig"])
        mkdirSync(path.join(root, dir), { recursive: true })
      const env = {
        PATH: process.platform === "win32" ? path.dirname(process.execPath) : "/usr/bin:/bin",
        HOME: `${root}/home`,
        USERPROFILE: `${root}/home`,
        XDG_CONFIG_HOME: `${root}/config`,
        XDG_DATA_HOME: `${root}/data`,
        XDG_CACHE_HOME: `${root}/cache`,
        XDG_STATE_HOME: `${root}/state`,
        TMPDIR: `${root}/tmp`,
        TMP: `${root}/tmp`,
        TEMP: `${root}/tmp`,
        BUN_OPTIONS: "--no-env-file",
        OPENCODE_CONFIG_DIR: `${root}/emptyconfig`,
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_SHARE: "true",
        DO_NOT_TRACK: "1",
        OTEL_SDK_DISABLED: "true",
        CI: "true",
        LANG: "C.UTF-8",
        TZ: "UTC",
      }
      const argv = [
        process.execPath,
        "--no-env-file",
        path.join(import.meta.dir, "fixture/schedule-process.ts"),
        `${root}/schedule.db`,
        token,
        mode,
      ]
      const child = Bun.spawn(argv, {
        cwd: path.resolve(import.meta.dir, ".."),
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const stderr = new Response(child.stderr).text()
      const reader = child.stdout.getReader()
      let output = ""
      let verified = false
      let stopped: Promise<number> | undefined
      const stop = () =>
        (stopped ??= (async () => {
          if (verified && child.exitCode === null) child.kill("SIGKILL")
          const exit = await child.exited
          const diagnostic = await stderr
          console.log(
            JSON.stringify({
              token,
              pid: child.pid,
              argv,
              cwd: path.resolve(import.meta.dir, ".."),
              env,
              exit,
              signal: child.signalCode,
              stdout: output,
              stderr: diagnostic,
              end: new Date().toISOString(),
            }),
          )
          return exit
        })())
      console.log(
        JSON.stringify({
          token,
          pid: child.pid,
          argv,
          cwd: path.resolve(import.meta.dir, ".."),
          env,
          start: new Date().toISOString(),
        }),
      )
      const read = async () => {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error(`Readiness closed: ${output}; ${await stderr}`)
          output += new TextDecoder().decode(chunk.value)
          const line = output.split("\n").find((line) => line.startsWith("F035_READY "))
          if (!line) continue
          const ready = Schema.decodeUnknownSync(
            Schema.fromJsonString(
              Schema.Struct({
                token: Schema.String,
                pid: Schema.Int,
                boundary: Schema.String,
                identity: Schema.optionalKey(SessionQueueProcess.Identity),
              }),
            ),
          )(line.slice("F035_READY ".length))
          if (ready.token !== token || ready.pid !== child.pid) throw new Error("Readiness ownership mismatch")
          verified = true
          console.log(JSON.stringify({ readiness: ready, stdout: output }))
          return ready
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const ready = await Promise.race([
          read(),
          child.exited.then(async (exit) => {
            throw new Error(`Child exited ${exit} before readiness: ${await stderr}`)
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Readiness deadline")), 10_000)
          }),
        ])
        return { child, ready, stop }
      } catch (error) {
        await stop()
        throw error
      } finally {
        if (timer) clearTimeout(timer)
      }
    }),
    (owned) => Effect.promise(owned.stop).pipe(Effect.asVoid),
  )

for (const mode of ["admitted", "rollback", "committed", "claimed"] as const)
  (mode === "claimed" && !identity ? it.live.skip : it.live)(
    `owned OS crash at ${mode} retains native admission and accounting boundaries`,
    () =>
      Effect.gen(function* () {
        const root = yield* tmpdirScoped(`f035-${mode}-`)
        const owned = yield* start(root.path, mode)
        expect(owned.ready.boundary).toBe(
          {
            admitted: "committed-before-wake",
            rollback: "inside-user-counter-transaction",
            committed: "committed-user-counter",
            claimed: "claimed",
          }[mode],
        )
        const database = yield* Layer.build(Database.layer({ path: `${root.path}/schedule.db` })).pipe(
          Effect.map((context) => Context.get(context, Database.Service)),
          Effect.provideService(Global.Service, Global.make({ data: root.path })),
        )
        const before = yield* database.db.select().from(ScheduleTable).get().pipe(Effect.orDie)
        expect(before?.run_count).toBe(1)
        expect(before?.delivered_count).toBe(mode === "committed" ? 1 : 0)
        const exit = yield* Effect.promise(owned.stop)
        expect(Number.isInteger(exit)).toBe(true)
        if (process.platform !== "win32") expect(owned.child.signalCode).toBe("SIGKILL")
        if (mode === "claimed")
          expect(yield* SessionQueueProcess.liveness(JSON.stringify(owned.ready.identity))).toBe("dead")
        const wakes: string[] = []
        yield* Effect.gen(function* () {
          const { db } = yield* Database.Service
          const schedules = yield* Schedule.Service
          const rows = yield* db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)
          expect(rows).toHaveLength(1)
          const original = rows[0]
          yield* schedules.tick
          if (mode === "admitted") {
            const sessions = yield* Session.Service
            const bus = yield* Bus.Service
            const queue = SessionQueueStore.make(db)
            const scope = { sessionID, projectID: Project.ID.global, directory: root.path }
            const fence = { owner: "replacement-native-delivery", intent: "same-id" }
            const item = yield* queue.claim(scope, { ...fence, id: original.queue_id ?? undefined, delivery: "queue" })
            expect(item?.id).toBe(original.id)
            if (!item || item.payload.kind !== "prompt") return yield* Effect.die("Missing captured native payload")
            expect(item.payload.text).toBe("immutable owned input")
            expect(String(item.payload.agent)).toBe("build")
            expect(String(item.payload.model?.id)).toBe("captured")
            const messageID = SessionMessage.ID.make(`msg_${item.id}`)
            yield* sessions.prompt({ sessionID, id: messageID, text: item.payload.text, resume: false })
            yield* SessionInbox.promote(db, bus, sessionID, "steer")
            yield* queue.deliver(scope, { ...fence, id: item.id, messageID })
          }
          yield* schedules.tick
          const occurrences = yield* db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)
          const users = yield* db
            .select()
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.type, "user"))
            .all()
            .pipe(Effect.orDie)
          const schedule = yield* db.select().from(ScheduleTable).get().pipe(Effect.orDie)
          expect(occurrences).toHaveLength(1)
          expect(occurrences[0].id).toBe(original.id)
          expect(occurrences[0].status).toBe(mode === "admitted" || mode === "committed" ? "delivered" : "uncertain")
          expect(users).toHaveLength(mode === "admitted" || mode === "committed" ? 1 : 0)
          expect(schedule?.delivered_count).toBe(users.length)
          expect(schedule?.run_count).toBe(1)
          if (mode === "claimed" || mode === "rollback") expect(wakes).toEqual([])
          expect(yield* db.select().from(SessionQueueEntryTable).all().pipe(Effect.orDie)).toHaveLength(1)
        }).pipe(
          Effect.provide(
            graph(
              `${root.path}/schedule.db`,
              Effect.sync(() => {
                wakes.push("original-session")
              }),
            ),
          ),
          Effect.provideService(Global.Service, Global.make({ data: root.path })),
          // Lease takeover is simulated clock advancement, not a wall-clock performance assertion.
          Effect.provideService(Clock.Clock, fixedClock(60_000)),
        )
      }).pipe(Effect.scoped),
  )
