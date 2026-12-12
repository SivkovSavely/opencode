import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { createWriteStream } from "node:fs"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { TranscriptSearch } from "@opencode/schema/transcript-search"
import { OpenCode } from "@opencode/client/promise"
import type { Page } from "@playwright/test"
import { NO_PROVIDER, project, seed, sessionHref } from "./app"
import { mockOpenCodeServer } from "./mock-server"

export const transcriptHit = (input: Partial<TranscriptSearch.Hit> = {}): TranscriptSearch.Hit => ({
  documentID: "document",
  messageID: "msg_search",
  partID: "msg_search:text:0",
  sessionID: "ses_search",
  projectID: "project",
  projectPath: "C:/closed",
  directory: "C:/closed",
  title: "Closed historical session",
  role: "user",
  category: "text",
  archived: false,
  timeCreated: 1700000000000,
  excerpt: "😀 needle\n<script>plain text</script>",
  excerptOffset: 0,
  offset: 3,
  matchLength: 6,
  truncated: false,
  ...input,
})

export const transcriptPage = (hits: TranscriptSearch.Hit[], nextCursor?: string): TranscriptSearch.Response => ({
  hits,
  nextCursor,
  status: { ready: true, generation: "fixture", backfillCursor: "part:" },
  scanned: hits.length,
  complete: !nextCursor,
  contentLimit: 65536,
  scanLimit: 500,
  scanLimited: false,
  truncatedDocuments: 0,
})

type NativeFixtureOptions = {
  modelName?: string
  prepare?: { sessionID: string; title: string; text: string; running?: boolean }
}

export async function startTranscriptServer(options: NativeFixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "opencode-f002-browser-"))
  await Promise.all(["home", "config", "cache", "data", "state", "tmp"].map((name) => mkdir(`${root}/${name}`)))
  const log = createWriteStream(`${root}/server.log`)

  function launch(port: number, options: NativeFixtureOptions) {
    const child = spawn(
      "bun",
      [
        fileURLToPath(new URL("../../../server/test/fixture/transcript-server.ts", import.meta.url)),
        JSON.stringify({ ...options, port }),
      ],
      {
        cwd: `${root}/home`,
        env: {
          PATH: process.env.PATH,
          HOME: `${root}/home`,
          USERPROFILE: `${root}/home`,
          APPDATA: `${root}/config`,
          LOCALAPPDATA: `${root}/cache`,
          XDG_CONFIG_HOME: `${root}/config`,
          XDG_CACHE_HOME: `${root}/cache`,
          XDG_DATA_HOME: `${root}/data`,
          XDG_STATE_HOME: `${root}/state`,
          XDG_RUNTIME_DIR: `${root}/tmp`,
          TMPDIR: `${root}/tmp`,
          TMP: `${root}/tmp`,
          TEMP: `${root}/tmp`,
          OPENCODE_TEST_HOME: `${root}/home`,
          OPENCODE_CONFIG_CONTENT: "{}",
          OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          OPENCODE_DISABLE_MODELS_FETCH: "1",
          OPENCODE_DISABLE_CLAUDE_CODE: "1",
          OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
          CI: "1",
          OPENCODE_DISABLE_TELEMETRY: "1",
          TURBO_TELEMETRY_DISABLED: "1",
          DO_NOT_TRACK: "1",
          OTEL_SDK_DISABLED: "true",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )

    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    log.write(`F020_OWNED_CHILD pid=${child.pid} port=${port}\n`)
    const ready = Promise.withResolvers<string>()
    let output = ""
    child.stdout.on("data", (chunk) => {
      output += String(chunk)
      const match = /F002_READY (http:\/\/127\.0\.0\.1:\d+)/.exec(output)

      if (match) ready.resolve(match[1]!)
    })
    child.once("error", ready.reject)
    child.once("exit", (code) => ready.reject(new Error(`Fixture exited ${code}; ${root}/server.log`)))

    return { child, ready: ready.promise }
  }

  const state = { current: launch(0, options) }

  const stop = async () => {
    const child = state.current.child

    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
    const ended = once(child, "exit")
    child.kill("SIGTERM")
    await ended
  }

  const close = async () => {
    await stop()
    const finished = once(log, "finish")
    log.end()
    await finished
    await Promise.all(
      ["home", "config", "cache", "data", "state", "tmp"].map((name) =>
        rm(`${root}/${name}`, { recursive: true, force: true }),
      ),
    )
  }

  try {
    const origin = await state.current.ready

    return {
      origin,
      directory: `${root}/home`,
      log: `${root}/server.log`,
      pid: () => state.current.child.pid,
      stop,
      async restart(next: NativeFixtureOptions = options) {
        await stop()
        state.current = launch(Number(new URL(origin).port), next)
        const restarted = await state.current.ready

        if (restarted !== origin) throw new Error(`Fixture origin changed: ${origin} -> ${restarted}`)
      },
      [Symbol.asyncDispose]: close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

export async function openNativeSession(
  page: Page,
  backend: Awaited<ReturnType<typeof startTranscriptServer>>,
  other?: { backend: Awaited<ReturnType<typeof startTranscriptServer>>; sessionID: string },
) {
  const api = OpenCode.make({
    baseUrl: backend.origin,
    headers: { authorization: `Basic ${btoa("opencode:synthetic-f002")}` },
  })

  const session = await api.session.create({
    title: "F020 native session",
    agent: "build",
    model: { providerID: "f020", id: "native" },
    location: { directory: backend.directory },
  })

  await api.session.prompt({ sessionID: session.id, text: "F020 original native prompt" })
  await api.experimental.session.wait({ sessionID: session.id })
  await mockOpenCodeServer(page, {
    directory: "C:/OpenCode/F020-empty",
    project: project({ id: "proj_f020_empty", directory: "C:/OpenCode/F020-empty" }),
    provider: NO_PROVIDER,
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await seed(page, {
    tabs: [
      { session: session.id, server: backend.origin },
      ...(other ? [{ session: other.sessionID, server: other.backend.origin }] : []),
    ],
    storage: {
      "opencode.global.dat:server": {
        list: [backend, ...(other ? [other.backend] : [])].map((server) => ({
          type: "http",
          displayName: "F020 native",
          http: { url: server.origin, password: "synthetic-f002" },
        })),
      },
    },
  })
  await page.goto(sessionHref(session.id, backend.origin))

  return { api, session, editor: page.locator('[data-component="composer-editor"]') }
}
