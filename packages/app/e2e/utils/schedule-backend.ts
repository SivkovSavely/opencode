import { spawn } from "node:child_process"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { Schema } from "effect"
import { OpenCode } from "@opencode/client/promise"
import type { Page } from "@playwright/test"
import { openSession } from "./workspace"

export async function scheduleBackend(options: { now?: number } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "f035-native-ui-"))
  const token = crypto.randomUUID()
  const bun = process.env.BUN_BINARY ?? "bun"

  for (const name of ["home", "config", "data", "state", "cache", "tmp", "emptyconfig"])
    await mkdir(path.join(directory, name))

  const env = {
    PATH: process.platform === "win32" ? path.dirname(bun) : "/usr/bin:/bin",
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

  const cwd = fileURLToPath(new URL("../../../", import.meta.url))

  const argv = [
    "--no-env-file",
    fileURLToPath(new URL("../../../server/test/fixture/schedule-ui.ts", import.meta.url)),
    directory,
    token,
    ...(options.now === undefined ? [] : [String(options.now)]),
  ]

  const child = spawn(bun, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  const start = new Date().toISOString()
  let stdout = ""
  let stderr = ""
  const ready = Promise.withResolvers<{ token: string; pid: number; url: string }>()

  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", resolve)
  })

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString()
  })
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString()
    const line = stdout.split("\n").find((line) => line.startsWith("F035_UI_READY "))

    if (!line) return

    try {
      const value = Schema.decodeUnknownSync(
        Schema.Struct({ token: Schema.String, pid: Schema.Number, url: Schema.String }),
      )(JSON.parse(line.slice(14)))

      if (value.token !== token || value.pid !== child.pid) throw new Error("Owned child identity mismatch")
      ready.resolve(value)
    } catch (error) {
      ready.reject(error)
    }
  })
  let timer: ReturnType<typeof setTimeout> | undefined

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    let deadline: ReturnType<typeof setTimeout> | undefined

    const exit = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error(`Private server did not exit after SIGKILL: ${stderr}`)), 5_000)
      }),
    ]).finally(() => {
      if (deadline) clearTimeout(deadline)
    })

    console.log(
      JSON.stringify({
        token,
        pid: child.pid,
        argv: [bun, ...argv],
        cwd,
        env,
        start,
        end: new Date().toISOString(),
        exit,
        signal: child.signalCode,
        stdout,
        stderr,
      }),
    )
  }

  const value = await Promise.race([
    ready.promise,
    exited.then((exit) => {
      throw new Error(`Private server exited ${exit}: ${stderr}`)
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Private server readiness deadline: ${stderr}`)), 10_000)
    }),
  ])
    .finally(() => {
      if (timer) clearTimeout(timer)
    })
    .catch(async (error) => {
      try {
        await stop()
      } finally {
        await rm(directory, { recursive: true })
      }

      throw error
    })

  let held:
    | {
        arrived: ReturnType<typeof Promise.withResolvers<void>>
        release: ReturnType<typeof Promise.withResolvers<void>>
        endpoint?: "preview" | "history"
        response?: Response
      }
    | undefined

  const observers: { abort: AbortController; done: Promise<void> }[] = []

  let eventHold:
    | {
        sessionID: string
        arrived: ReturnType<typeof Promise.withResolvers<void>>
        release: ReturnType<typeof Promise.withResolvers<void>>
        forwarded: ReturnType<typeof Promise.withResolvers<void>>
      }
    | undefined

  let reload:
    | {
        arrived: ReturnType<typeof Promise.withResolvers<void>>
        release: ReturnType<typeof Promise.withResolvers<void>>
        armed: boolean
      }
    | undefined

  return {
    url: value.url,
    directory,
    env,
    bun,
    holdScheduleChanged(sessionID: string) {
      const barrier = {
        sessionID,
        arrived: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
        forwarded: Promise.withResolvers<void>(),
      }

      eventHold = barrier

      return {
        arrived: barrier.arrived.promise,
        forwarded: barrier.forwarded.promise,
        release: () => {
          eventHold = undefined
          barrier.release.resolve()
        },
      }
    },
    api: OpenCode.make({
      baseUrl: value.url,
      headers: { authorization: `Basic ${btoa("opencode:schedule-fixture")}` },
    }),
    holdMutation() {
      const barrier = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
      held = barrier

      return { arrived: barrier.arrived.promise, release: () => barrier.release.resolve() }
    },
    holdReload() {
      const barrier = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), armed: false }
      reload = barrier

      return {
        arrived: barrier.arrived.promise,
        release: () => {
          reload = undefined
          barrier.release.resolve()
        },
      }
    },
    holdResponse(endpoint: "preview" | "history", response?: Response) {
      const barrier = {
        arrived: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
        endpoint,
        response,
      }

      held = barrier

      return { arrived: barrier.arrived.promise, release: () => barrier.release.resolve() }
    },
    async open(page: Page) {
      const api = OpenCode.make({
        baseUrl: value.url,
        headers: { authorization: `Basic ${btoa("opencode:schedule-fixture")}` },
      })

      const target = await api.session.create({ location: { directory } })

      const workspace = await openSession(page, {
        name: "Native schedules",
        directory,
        project: { id: target.projectID },
        sessions: [{ ...target, directory }],
        scheduleFetch: async (request) => {
          if (reload && request.method === "PATCH") reload.armed = true

          const response = await fetch(`${value.url}${new URL(request.url).pathname}${new URL(request.url).search}`, {
            method: request.method,
            headers: {
              authorization: `Basic ${btoa("opencode:schedule-fixture")}`,
              "content-type": "application/json",
            },
            body: request.method === "GET" ? undefined : await request.text(),
          })

          const barrier = held?.endpoint
            ? new URL(request.url).pathname.endsWith(`/${held.endpoint}`)
              ? held
              : undefined
            : request.method !== "GET" && !new URL(request.url).pathname.endsWith("/preview")
              ? held
              : undefined

          const reloading =
            request.method === "GET" && new URL(request.url).pathname.endsWith("/recurring") && reload?.armed
              ? reload
              : undefined

          if (reloading) {
            reloading.arrived.resolve()
            await reloading.release.promise
          }

          if (barrier) {
            held = undefined
            barrier.arrived.resolve()
            await barrier.release.promise
          }

          return barrier?.response ?? response
        },
      })

      const abort = new AbortController()
      const connected = Promise.withResolvers<void>()

      const done = (async () => {
        try {
          for await (const event of api.event.subscribe({ signal: abort.signal })) {
            connected.resolve()

            const barrier =
              event.type === "schedule.changed" && event.data.sessionID === eventHold?.sessionID ? eventHold : undefined

            if (barrier) {
              barrier.arrived.resolve()
              await barrier.release.promise
            }

            await workspace.push([event])
            barrier?.forwarded.resolve()
          }
        } catch (error) {
          if (!abort.signal.aborted) throw error
        }
      })()

      observers.push({ abort, done })
      let deadline: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        connected.promise,
        done.then(() => {
          throw new Error("Native event stream ended before readiness")
        }),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("Native event readiness deadline")), 10_000)
        }),
      ]).finally(() => {
        if (deadline) clearTimeout(deadline)
      })

      return target
    },
    async tui(
      sessionID: string,
      action:
        | "pause"
        | "create"
        | "watch"
        | "advanced"
        | "seed"
        | "editor-switch"
        | "resource-error"
        | "weekday-invalid"
        | "clock-input"
        | "selection-local"
        | "selection-remote",
      ready?: () => Promise<void>,
    ) {
      const argv = [
        "--no-env-file",
        fileURLToPath(new URL("../../../tui/test/fixture/schedule-ui.tsx", import.meta.url)),
        value.url,
        sessionID,
        action,
        token,
      ]

      const cwd = fileURLToPath(new URL("../../../tui/", import.meta.url))
      const start = new Date().toISOString()
      const process = spawn(bun, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
      let output = ""
      let errors = ""
      const watching = Promise.withResolvers<void>()
      process.stdout.on("data", (chunk) => {
        output += chunk.toString()

        if (output.includes(`F035_TUI_WATCHING ${token}`)) watching.resolve()
      })
      process.stderr.on("data", (chunk) => {
        errors += chunk.toString()
      })

      const exited = new Promise<number | null>((resolve, reject) => {
        process.once("error", reject)
        process.once("exit", resolve)
      })

      const outcome = await (
        ready
          ? Promise.race([
              watching.promise,
              exited.then(() => {
                throw new Error("TUI exited before watch readiness")
              }),
            ]).then(ready)
          : Promise.resolve()
      ).then(
        () => undefined,
        (error) => error,
      )

      const exit = await exited
      console.log(
        JSON.stringify({
          token,
          pid: process.pid,
          argv: [bun, ...argv],
          cwd,
          env,
          start,
          end: new Date().toISOString(),
          exit,
          signal: process.signalCode,
          stdout: output,
          stderr: errors,
        }),
      )

      if (outcome) throw outcome

      if (exit !== 0 || !output.includes(`F035_TUI_DONE ${token}`))
        throw new Error(`TUI action failed ${exit}: ${output}\n${errors}`)
    },
    async [Symbol.asyncDispose]() {
      eventHold?.release.resolve()

      for (const observer of observers) observer.abort.abort()
      const settled = await Promise.allSettled(observers.map((observer) => observer.done))
      await stop()
      await rm(directory, { recursive: true })
      const failed = settled.find((result) => result.status === "rejected")

      if (failed?.status === "rejected") throw failed.reason
    },
  }
}
