import { expect, test } from "bun:test"
import { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { Schema } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { OpenCode } from "@opencode/client"
import { Database } from "bun:sqlite"

test("disposable serve restart exits 75; supervisor replaces the same profile with a fresh instance", async () => {
  await using profile = await tmpdir("f010-supervisor-")
  await using first = await launch(profile.path, true)
  const before = await status(first.url)
  expect(before).toMatchObject({ phase: "running", available: true, restartSupported: true })
  const accepted = await request(first.url, "/restart")
  expect(accepted.status).toBe(200)
  expect(await accepted.json()).toMatchObject({ data: { action: "restart" } })
  expect(await first.process.exited).toBe(75)
  expect(await first.stderr).not.toContain("server boot failed")
  // This fixture is the supervisor: only exit 75 launches the configured binary/profile again.
  await using replacement = await launch(profile.path, true)
  const after = await status(replacement.url)
  expect(after.lineage).toBe(before.lineage)
  expect(after.instance).not.toBe(before.instance)
  const shutdown = await request(replacement.url, "/shutdown")
  expect(shutdown.status).toBe(200)
  await shutdown.arrayBuffer()
  expect(await replacement.process.exited).toBe(0)
  await using foreignProfile = await tmpdir("f010-foreign-")
  await using foreign = await launch(foreignProfile.path, false)
  expect((await status(foreign.url)).lineage).not.toBe(before.lineage)
  const unsupported = await request(foreign.url, "/restart")
  expect(unsupported.status).toBe(400)
  await unsupported.arrayBuffer()
  expect(await status(foreign.url)).toMatchObject({ phase: "running", restartSupported: false })
  const stop = await request(foreign.url, "/shutdown")
  await stop.arrayBuffer()
  expect(await foreign.process.exited).toBe(0)
}, 30_000)

// Windows terminates a process directly for these signals rather than delivering POSIX handlers.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  const signalTest = process.platform === "win32" ? test.skip : test
  signalTest(
    `disposable serve ${signal} performs lifecycle drain before listener teardown`,
    async () => {
      await using profile = await tmpdir("f010-signal-")
      await using server = await launch(profile.path, false)
      expect((await status(server.url)).phase).toBe("running")
      server.process.kill(signal)
      expect(await server.process.exited).toBe(signal === "SIGTERM" ? 143 : 130)
      const stderr = await server.stderr
      expect(stderr).not.toContain("shutdown deadline exceeded")
      // Logs are private to this fixture profile, never the installed service.
      const logs = await fs.readdir(path.join(profile.path, "data", "opencode", "log"))
      const text = (
        await Promise.all(logs.map((file) => Bun.file(path.join(profile.path, "data", "opencode", "log", file)).text()))
      ).join("\n")
      expect(text).toContain("runtime safe drain requested")
      expect(text).not.toContain("shutdown deadline exceeded")
      await expect(fetch(`${server.url}/api/info`)).rejects.toThrow()
    },
    30_000,
  )
}

test("stdio keeps its JSON handshake and drains on stdin close without advertising restart", async () => {
  await using profile = await tmpdir("f010-stdio-")
  await using server = await launch(profile.path, true, "{}", "--stdio")
  expect(await status(server.url)).toMatchObject({ phase: "running", available: true, restartSupported: false })
  const restart = await request(server.url, "/restart")
  expect(restart.status).toBe(400)
  await restart.arrayBuffer()
  await server.process.stdin.end()
  expect(await server.process.exited).toBe(0)
  await expect(fetch(`${server.url}/api/info`)).rejects.toThrow()
}, 30_000)

for (const operation of ["signal", "restart", "restart-SIGTERM", "restart-SIGINT", "shutdown-restart"] as const) {
  const signal =
    operation === "signal"
      ? "SIGTERM"
      : operation === "restart-SIGTERM"
        ? "SIGTERM"
        : operation === "restart-SIGINT"
          ? "SIGINT"
          : undefined
  const restart = operation.startsWith("restart")
  const heldTest = signal && process.platform === "win32" ? test.skip : test
  heldTest(
    `${operation} keeps the real serve listener and held synthetic provider alive until its safe step finishes`,
    async () => {
      await using profile = await tmpdir("f010-held-provider-")
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const resumed = Promise.withResolvers<void>()
      let probes = 0
      const provider = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch() {
          probes++
          if (probes === 2) resumed.resolve()
          entered.resolve()
          await release.promise
          return new Response(
            [
              `data: ${JSON.stringify({ id: "synthetic-step", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: { content: "Finished current safe work" }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ id: "synthetic-step", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
              "data: [DONE]\n\n",
            ].join(""),
            { headers: { "content-type": "text/event-stream" } },
          )
        },
      })
      try {
        const config = JSON.stringify({
          model: "fixture/fixture",
          providers: {
            fixture: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { baseURL: provider.url.origin, apiKey: "synthetic-f010" },
              models: { fixture: {} },
            },
          },
        })
        await using server = await launch(profile.path, operation !== "signal", config)
        const api = OpenCode.make({
          baseUrl: server.url,
          headers: { authorization: `Basic ${btoa("opencode:synthetic-f010")}` },
        })
        const session = await api.session.create({
          location: { directory: profile.path },
          title: "Synthetic drain fixture",
        })
        await api.session.prompt({ sessionID: session.id, text: "Synthetic safe-boundary fixture" })
        await entered.promise
        if (restart || operation === "shutdown-restart") {
          const accepted = await request(server.url, restart ? "/restart" : "/shutdown")
          expect(accepted.status).toBe(200)
          expect(await accepted.json()).toMatchObject({
            data: { action: restart ? "restart" : "shutdown", phase: "draining", active: 1 },
          })
          const repeated = await request(server.url, "/restart")
          expect(await repeated.json()).toMatchObject({
            data: { action: restart ? "restart" : "shutdown", phase: "draining", active: 1 },
          })
        }
        if (signal) server.process.kill(signal)
        const deadline = Date.now() + 10_000
        while ((await status(server.url)).phase === "running") {
          if (Date.now() > deadline) throw new Error("Signal did not request runtime drain")
        }
        expect(await status(server.url)).toMatchObject({
          phase: "draining",
          action: restart ? "restart" : "shutdown",
          active: 1,
        })
        expect(server.process.exitCode).toBeNull()
        expect(probes).toBe(1)
        const health = await fetch(`${server.url}/api/info`, {
          headers: { authorization: `Basic ${btoa("opencode:synthetic-f010")}` },
        })
        expect(health.status).toBe(200)
        await health.arrayBuffer()
        release.resolve()
        expect(await server.process.exited).toBe(restart ? 75 : signal === "SIGTERM" ? 143 : 0)
        expect(probes).toBe(1)
        {
          using db = new Database(path.join(profile.path, "runtime.db"), { readonly: true })
          expect(
            db.query("SELECT state, desired_active FROM session_execution WHERE session_id = ?").get(session.id),
          ).toEqual({ state: "parked", desired_active: 1 })
        }
        expect(await server.stderr).not.toContain("shutdown deadline exceeded")
        if (restart) {
          await using replacement = await launch(profile.path, true, config)
          await resumed.promise
          const stop = await request(replacement.url, "/shutdown")
          expect(stop.status).toBe(200)
          await stop.arrayBuffer()
          expect(await replacement.process.exited).toBe(0)
          expect(probes).toBe(2)
        }
      } finally {
        release.resolve()
        await provider.stop(true)
      }
    },
    30_000,
  )
}

async function launch(root: string, restart: boolean, config = "{}", mode?: "--stdio") {
  await fs.mkdir(path.join(root, "tmp"), { recursive: true })
  const child = Bun.spawn(
    [
      process.execPath,
      path.join(import.meta.dir, "../src/index.ts"),
      "serve",
      ...(mode ? [mode] : []),
      "--hostname",
      "127.0.0.1",
      "--port",
      "0",
    ],
    {
      cwd: path.join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH,
        HOME: root,
        USERPROFILE: root,
        APPDATA: path.join(root, "appdata"),
        LOCALAPPDATA: path.join(root, "localappdata"),
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_STATE_HOME: path.join(root, "state"),
        TMPDIR: path.join(root, "tmp"),
        TMP: path.join(root, "tmp"),
        TEMP: path.join(root, "tmp"),
        OPENCODE_TEST_HOME: root,
        OPENCODE_CONFIG_CONTENT: config,
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DB: path.join(root, "runtime.db"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_FILEWATCHER: "1",
        OPENCODE_TELEMETRY_DISABLED: "1",
        DO_NOT_TRACK: "1",
        CI: "1",
        OPENCODE_SERVER_PASSWORD: "synthetic-f010",
        OPENCODE_RUNTIME_RESTART: restart ? "1" : "0",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const stderr = new Response(child.stderr).text()
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let output = ""
  const cleanup = async () => {
    if (child.exitCode === null) child.kill("SIGKILL")
    await child.exited
    await reader.cancel()
    await stderr
  }
  try {
    while (true) {
      const next = await reader.read()
      output += decoder.decode(next.value, { stream: true })
      const url =
        mode === "--stdio"
          ? /^\{"url":"(http:\/\/127\.0\.0\.1:\d+)"\}\r?\n/.exec(output)?.[1]
          : /server listening on (http:\/\/127\.0\.0\.1:\d+)\b/.exec(output)?.[1]
      if (url) return { process: child, url, stderr, [Symbol.asyncDispose]: cleanup }
      if (next.done) throw new Error(`Fixture serve failed: ${output}\n${await stderr}`)
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

function request(url: string, suffix: string) {
  return fetch(`${url}/api/experimental/runtime${suffix}`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa("opencode:synthetic-f010")}` },
  })
}

async function status(url: string) {
  const response = await fetch(`${url}/api/experimental/runtime`, {
    headers: { authorization: `Basic ${btoa("opencode:synthetic-f010")}` },
  })
  expect(response.status).toBe(200)
  return Schema.decodeUnknownSync(Schema.Struct({ data: RuntimeLifecycle.Status }))(await response.json()).data
}
