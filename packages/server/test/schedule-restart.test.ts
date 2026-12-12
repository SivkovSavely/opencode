import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { OpenCode } from "@opencode/client"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"

// Two cold native serving graphs, live readiness/exit deadlines, and owned-process joins exceed the 5s default.
it.live(
  "owned native serving restart automatically retains the original deferred slot and delivers exactly one associated user",
  () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped("f035-serving-restart-")).path
      const token = crypto.randomUUID()
      const env = {
        PATH: "/usr/bin:/bin",
        HOME: `${directory}/home`,
        USERPROFILE: `${directory}/home`,
        XDG_CONFIG_HOME: `${directory}/config`,
        XDG_DATA_HOME: `${directory}/data`,
        XDG_STATE_HOME: `${directory}/state`,
        XDG_CACHE_HOME: `${directory}/cache`,
        TMPDIR: `${directory}/tmp`,
        TMP: `${directory}/tmp`,
        TEMP: `${directory}/tmp`,
        OPENCODE_CONFIG_DIR: `${directory}/emptyconfig`,
        OPENCODE_CONFIG_CONTENT: "{}",
        BUN_OPTIONS: "--no-env-file",
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_SHARE: "true",
        DO_NOT_TRACK: "1",
        LANG: "C.UTF-8",
        TZ: "UTC",
      }
      for (const key of ["home", "config", "data", "state", "cache", "tmp", "emptyconfig"])
        yield* Effect.promise(() => import("node:fs/promises").then((fs) => fs.mkdir(`${directory}/${key}`)))
      const start = (mode: "first" | "replacement") =>
        Effect.acquireRelease(
          Effect.tryPromise(async () => {
            const argv = [
              process.execPath,
              "--no-env-file",
              `${import.meta.dir}/fixture/schedule-restart.ts`,
              directory,
              token,
              mode,
            ]
            const started = new Date().toISOString()
            const child = Bun.spawn(argv, { cwd: `${import.meta.dir}/..`, env, stdout: "pipe", stderr: "pipe" })
            const stderr = new Response(child.stderr).text()
            let stdout = ""
            let verified = false
            let stopped: Promise<void> | undefined
            const stop = () =>
              (stopped ??= (async () => {
                if (verified && child.exitCode === null) child.kill("SIGKILL")
                const exit = await child.exited
                console.log(
                  JSON.stringify({
                    token,
                    mode,
                    pid: child.pid,
                    argv,
                    cwd: `${import.meta.dir}/..`,
                    env,
                    start: started,
                    end: new Date().toISOString(),
                    exit,
                    signal: child.signalCode,
                    stdout,
                    stderr: await stderr,
                  }),
                )
              })())
            const reader = child.stdout.getReader()
            const reading = (async () => {
              const decoder = new TextDecoder()
              while (true) {
                const chunk = await reader.read()
                if (chunk.done) throw new Error(`Serving child closed stdout: ${stdout}`)
                stdout += decoder.decode(chunk.value, { stream: true })
                const line = stdout.split("\n").find((line) => line.startsWith("F035_SERVE_READY "))
                if (!line) continue
                const value = Schema.decodeUnknownSync(
                  Schema.Struct({
                    token: Schema.String,
                    pid: Schema.Number,
                    mode: Schema.String,
                    scheduler: Schema.Literal("native-run"),
                    now: Schema.Number,
                    url: Schema.String,
                    cursor: Schema.String,
                    startupCursor: Schema.optional(Schema.String),
                  }),
                )(JSON.parse(line.slice(17)))
                if (value.token !== token || value.pid !== child.pid || value.mode !== mode)
                  throw new Error("Serving child identity mismatch")
                verified = true
                return { ...value, stop }
              }
            })()
            let timer: ReturnType<typeof setTimeout> | undefined
            return Promise.race([
              reading,
              child.exited.then(async (exit) => {
                throw new Error(`Serving child exit ${exit}: ${await stderr}`)
              }),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("Serving readiness deadline")), 10_000)
              }),
            ])
              .finally(() => {
                if (timer) clearTimeout(timer)
              })
              .catch(async (error) => {
                await stop()
                throw error
              })
          }),
          (child) => Effect.promise(child.stop),
        )
      const first = yield* start("first")
      expect(first.scheduler).toBe("native-run")
      const client = (url: string) =>
        OpenCode.make({ baseUrl: url, headers: { authorization: `Basic ${btoa("opencode:restart-fixture")}` } })
      const apiA = client(first.url)
      const sessions = yield* Effect.promise(() => apiA.session.list({}))
      const session = sessions.data[0]
      const rows = yield* Effect.promise(() => apiA.experimental.automation.recurring.list({ sessionID: session.id }))
      expect(rows).toHaveLength(1)
      expect(first.cursor).toBe(rows[0].id)
      expect(rows[0]).toMatchObject({
        sessionState: "idle",
        deferUntilIdle: true,
        missed: "all",
        limit: 1,
        runCount: 0,
        deliveredCount: 0,
      })
      const binding = { sessionID: session.id, projectID: session.projectID, directory }
      const pending = yield* Effect.promise(() =>
        apiA.experimental.automation.recurring.history({ ...binding, scheduleID: rows[0].id }),
      )
      expect(pending.items).toHaveLength(1)
      expect(pending.items[0]).toMatchObject({ status: "deferred", scheduledAt: 0 })
      yield* Effect.promise(first.stop)
      const replacement = yield* start("replacement")
      expect(replacement.scheduler).toBe("native-run")
      expect(replacement.pid).not.toBe(first.pid)
      expect(replacement.now).toBe(60_000)
      expect(replacement.startupCursor).toBe(first.cursor)
      const apiB = client(replacement.url)
      const restored = yield* Effect.promise(() =>
        apiB.experimental.automation.recurring.get({ scheduleID: rows[0].id }),
      )
      expect(restored).toMatchObject({
        status: "done",
        deliveredCount: 1,
        runCount: 1,
        sessionState: "idle",
        deferUntilIdle: true,
        missed: "all",
        limit: 1,
      })
      const history = yield* Effect.promise(() =>
        apiB.experimental.automation.recurring.history({ ...binding, scheduleID: rows[0].id }),
      )
      expect(history.items).toHaveLength(1)
      expect(history.items[0]).toMatchObject({
        id: pending.items[0].id,
        queueID: pending.items[0].id,
        scheduledAt: 0,
        status: "delivered",
        text: "deferred served input",
      })
      const messages = yield* Effect.promise(() => apiB.message.list({ sessionID: session.id }))
      const users = messages.data.filter((message) => message.type === "user" && message.text === "deferred served input")
      expect(users).toHaveLength(1)
      expect(history.items[0].messageID).toBe(users[0].id)

      yield* Effect.promise(() => apiB.experimental.automation.recurring.delete({ scheduleID: rows[0].id }))
      const remaining = yield* Effect.promise(() => apiB.experimental.automation.recurring.list({ sessionID: session.id }))
      expect(remaining).toEqual([])
      const retained = yield* Effect.promise(() =>
        apiB.experimental.automation.recurring.history({ ...binding, scheduleID: rows[0].id }),
      )
      expect(retained).toEqual(history)
    }).pipe(Effect.scoped),
  { timeout: 30_000 },
)
