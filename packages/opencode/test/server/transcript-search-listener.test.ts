import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createConnection } from "node:net"
import path from "node:path"
import { withTimeout } from "../../src/util/timeout"
import { tmpdir } from "../fixture/fixture"

const transcript = "/global/transcript/search"
const probeTimeout = 5_000
const cancellationTimeout = 2_000
const shutdownTimeout = 10_000
// Set to a compiled opencode executable to run the same isolated listener matrix against it.
const binary = process.env.OPENCODE_TRANSCRIPT_TEST_BINARY
// This also permits killing an orphaned worker on test failure via the Serve process group.
const testPosix = test.skipIf(process.platform === "win32")

for (const route of ["search", "facets"] as const) {
  for (const action of ["disconnect", "shutdown"] as const) {
    testPosix(
      `transcript ${route} releases its active SQLite reader on ${action} (${binary ? "compiled" : "source"})`,
      async () => {
        await using tmp = await tmpdir()
        const filename = path.join(tmp.path, "transcripts.sqlite")
        await using server = await serve(tmp.path, filename)
        const metrics: Record<string, number> = {}
        const events = new AbortController()
        let slow: ReturnType<typeof rawRequest> | undefined
        try {
          const request = (route: string, init?: RequestInit) =>
            fetch(new URL(route, server.url), {
              signal: AbortSignal.timeout(probeTimeout),
              headers: { "content-type": "application/json", "x-opencode-directory": tmp.path },
              ...init,
            })
          const json = async (label: string, route: string, init?: RequestInit) => {
            const started = performance.now()
            try {
              const response = await request(route, init)
              const text = await response.text()
              if (!response.ok) throw new Error(`${response.status}: ${text}`)
              return JSON.parse(text)
            } catch (cause) {
              throw new Error(`${label} (${route}) failed`, { cause })
            } finally {
              metrics[label] = Math.round(performance.now() - started)
            }
          }
          const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) })
          const create = (label: string, title: string) => json(label, "/session", post({ title }))
          const seed = await create("seedSession", "Transcript fixture")
          using db = new Database(filename, { readwrite: true })
          seedTranscript(db, seed.id)
          const backfillStarted = performance.now()
          let state = await json("backfillPost", `${transcript}/backfill`, { method: "POST" })
          const status = await poll("Transcript backfill did not become ready", shutdownTimeout, async () => {
            state = await json("backfillStatus", `${transcript}/status`)
            return state.ready === true ? state : undefined
          }).catch((cause) => {
            throw new Error(`Last observed backfill status: ${JSON.stringify(state)}`, { cause })
          })
          metrics.backfillReady = Math.round(performance.now() - backfillStarted)
          await poll("Transcript backfill child did not finish", probeTimeout, () =>
            server
              .diagnostics()
              .split(/\r?\n/)
              .some((line) => line.includes("kind=index") && line.includes("outcome=complete"))
              ? true
              : undefined,
          )

          const jobPath = route === "search" ? transcript : `${transcript}/facets`
          const job = route === "search" ? post({ query: "listener needle", categories: ["tool-output"] }) : undefined
          const expected =
            route === "search"
              ? {
                  hits: [
                    expect.objectContaining({
                      sessionID: seed.id,
                      category: "tool-output",
                      excerpt: "listener needle",
                    }),
                  ],
                }
              : { tools: ["fixture-tool"] }
          installQueryGate(db)
          // A successful facet request would populate the cache and bypass the gated SQL.
          if (route === "search") expect(await json("baseline", jobPath, job)).toMatchObject(expected)
          const sse = await withTimeout(
            request("/global/event", { signal: events.signal }),
            probeTimeout,
            "SSE response headers did not arrive",
          )
          expect(sse.status).toBe(200)
          expect(sse.headers.get("content-type")).toContain("text/event-stream")
          const nextEvent = eventReader(sse.body!)
          await withTimeout(nextEvent("server.connected"), probeTimeout, "SSE connection did not announce readiness")

          db.run("UPDATE listener_probe SET steps = 1000000000")
          const checkpoint = db.query<{ busy: number; log: number; checkpointed: number }, []>(
            "PRAGMA wal_checkpoint(PASSIVE)",
          )
          const baselineStarted = performance.now()
          await poll("WAL did not reach a clean baseline before the slow request", probeTimeout, () => {
            const result = checkpoint.get()!
            return result.busy === 0 && result.log > 0 && result.checkpointed === result.log ? result : undefined
          })
          metrics.baselineClean = Math.round(performance.now() - baselineStarted)

          const started = performance.now()
          let settled: string | undefined
          slow = rawRequest(server.url, jobPath, tmp.path, job?.body)
          await withTimeout(slow.sent, probeTimeout, "Slow transcript request was not sent")
          const pending = slow.response.then((result) => {
            settled = "error" in result ? String(result.error) : JSON.stringify(result)
            return { result, at: performance.now() }
          })
          // Only a reader that started before the probe write can pin these new WAL frames.
          // Keep probing until SQLite, not a sleep or client promise, proves native work is active.
          let pinnedSince: number | undefined
          const held = await poll("SQLite reader never pinned the WAL", probeTimeout, () => {
            if (settled !== undefined) throw new Error(`Slow ${route} settled before pinning the WAL: ${settled}`)
            db.run("UPDATE listener_probe SET marker = marker + 1")
            const result = checkpoint.get()!
            if (result.busy !== 0 || result.log <= result.checkpointed) {
              pinnedSince = undefined
              return undefined
            }
            pinnedSince ??= performance.now()
            return performance.now() - pinnedSince >= 100 ? result : undefined
          })
          metrics.readerStarted = Math.round(performance.now() - started)
          metrics.pinnedWalFrames = held.log - held.checkpointed

          if (action === "disconnect") {
            expect(await json("healthUnderLoad", "/global/health")).toMatchObject({ healthy: true })
            expect(await json("statusUnderLoad", `${transcript}/status`)).toEqual(status)
            const writeStarted = performance.now()
            const written = await create("writeUnderLoad", "Written during transcript query")
            await withTimeout(
              nextEvent("session.created", written.id),
              probeTimeout,
              "SSE did not deliver the concurrent session write",
            )
            metrics.writeToEventObserved = Math.round(performance.now() - writeStarted)
            expect(await json("readUnderLoad", `/session/${written.id}`)).toMatchObject({
              title: "Written during transcript query",
            })
          }

          const stillHeld = await poll(
            "SQLite reader stopped pinning the WAL before cancellation",
            probeTimeout,
            () => {
              if (settled !== undefined) throw new Error(`Slow ${route} settled before cancellation: ${settled}`)
              db.run("UPDATE listener_probe SET marker = marker + 1")
              const result = checkpoint.get()!
              return result.busy === 0 && result.log > result.checkpointed ? result : undefined
            },
          )
          metrics.pinnedWalFramesBeforeCancellation = stillHeld.log - stillHeld.checkpointed

          const cancelled = performance.now()
          if (action === "disconnect") slow.reset()
          if (action === "shutdown") expect(server.process.kill("SIGTERM")).toBe(true)
          const truncate = db.query<{ busy: number; log: number; checkpointed: number }, []>(
            "PRAGMA wal_checkpoint(TRUNCATE)",
          )
          await poll("SQLite still pins the WAL after cancellation", cancellationTimeout, () =>
            truncate.get()?.busy === 0 ? true : undefined,
          )
          const released = performance.now()
          metrics.readerReleased = Math.round(released - cancelled)
          // A leaked reader would also release its snapshot at the worker's 4.5s execution deadline.
          expect(released - started).toBeLessThan(4_000)
          const response = await withTimeout(pending, probeTimeout, "Transcript response socket did not close")
          metrics.responseClosed = Math.round(response.at - cancelled)
          if (action === "shutdown" && "status" in response.result) {
            expect(response.result.status).toBe(503)
          } else {
            expect(response.result).toHaveProperty("error")
          }
          const kind = route === "search" ? "search" : "facets"
          await poll(`Transcript ${kind} child was not cancelled after ${action}`, probeTimeout, () =>
            server
              .diagnostics()
              .split(/\r?\n/)
              .some((line) => line.includes(`kind=${kind}`) && line.includes("outcome=cancelled"))
              ? true
              : undefined,
          )
          if (action === "shutdown") {
            expect(await withTimeout(server.exited, shutdownTimeout, "Serve did not exit after SIGTERM")).toEqual({
              code: 0,
              signal: null,
            })
            metrics.serveExited = Math.round(performance.now() - cancelled)
          }
          if (action === "disconnect") {
            db.run("UPDATE listener_probe SET steps = 0")
            expect(await json("retry", jobPath, job)).toMatchObject(expected)
          }
        } catch (cause) {
          throw new Error(`${route}/${action} failed; metrics=${JSON.stringify(metrics)}\n${server.diagnostics()}`, {
            cause,
          })
        } finally {
          slow?.reset()
          events.abort()
          console.info(
            `[transcript listener] ${binary ? "compiled" : "source"} ${route}/${action} (ms except pinnedWalFrames):`,
            metrics,
          )
        }
      },
      60_000,
    )
  }
}

function rawRequest(base: string, route: string, directory: string, body?: string) {
  const url = new URL(route, base)
  const payload = body ?? ""
  const socket = createConnection({ host: url.hostname, port: Number(url.port) })
  const sent = Promise.withResolvers<void>()
  let response = ""
  let settled = false
  const result = Promise.withResolvers<{ status: number; text: string } | { error: Error }>()
  const finish = (value: { status: number; text: string } | { error: Error }) => {
    if (settled) return
    settled = true
    result.resolve(value)
  }
  const readResponse = () => {
    const status = response.match(/^HTTP\/1\.[01] (\d{3})/)?.[1]
    if (status) return finish({ status: Number(status), text: response })
    finish({ error: new Error("Socket closed before an HTTP response") })
  }
  socket.once("connect", () => {
    socket.write(
      [
        `${body === undefined || body === null ? "GET" : "POST"} ${url.pathname}${url.search} HTTP/1.1`,
        `Host: ${url.host}`,
        "Connection: close",
        "Content-Type: application/json",
        `x-opencode-directory: ${directory}`,
        ...(body === undefined || body === null ? [] : [`Content-Length: ${Buffer.byteLength(payload)}`]),
      ].join("\r\n") +
        "\r\n\r\n" +
        payload,
      () => sent.resolve(),
    )
  })
  socket.on("data", (chunk) => {
    response += chunk.toString("utf8")
  })
  socket.once("error", (error) => {
    sent.reject(error)
    finish({ error })
  })
  socket.once("end", readResponse)
  socket.once("close", readResponse)
  return {
    sent: sent.promise,
    response: result.promise,
    reset() {
      if (!socket.destroyed) socket.resetAndDestroy()
    },
  }
}

function seedTranscript(db: Database, sessionID: string) {
  db.run("PRAGMA busy_timeout = 100")
  db.run("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, 1, 1, ?)", [
    "msg_listener",
    sessionID,
    JSON.stringify({ role: "assistant", agent: "fixture-agent", providerID: "fixture", modelID: "fixture-model" }),
  ])
  db.run("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, 1, 1, ?)", [
    "prt_listener",
    "msg_listener",
    sessionID,
    JSON.stringify({ type: "tool", tool: "fixture-tool", state: { status: "completed", output: "listener needle" } }),
  ])
}

function installQueryGate(db: Database) {
  // Both the FTS candidate join and historical tool facets read part.data. The CASE must
  // finish its native aggregate to return that data; it leaves the indexed content unchanged.
  db.run(`
    BEGIN;
    CREATE TABLE listener_probe (steps INTEGER NOT NULL, marker INTEGER NOT NULL);
    INSERT INTO listener_probe VALUES (0, 0);
    ALTER TABLE part RENAME TO listener_part;
    CREATE VIEW part AS
      SELECT rowid, id, message_id, session_id, time_created, time_updated,
        CASE WHEN (
          WITH RECURSIVE ticks(n) AS (
            VALUES (0) UNION ALL SELECT n + 1 FROM ticks WHERE n < (SELECT steps FROM listener_probe)
          ) SELECT count(*) FROM ticks
        ) > 0 THEN data ELSE '{}' END AS data
      FROM listener_part;
    COMMIT;
  `)
}

async function poll<T>(
  message: string,
  timeout: number,
  probe: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const result = await probe()
    if (result !== undefined) return result
    await Bun.sleep(20)
  }
  throw new Error(`${message} (${timeout} ms)`)
}

function eventReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  return async (type: string, sessionID?: string) => {
    while (true) {
      const end = buffer.indexOf("\n")
      if (end === -1) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error(`SSE closed waiting for ${type}`)
        buffer += decoder.decode(chunk.value, { stream: true })
        continue
      }
      const line = buffer.slice(0, end).trimEnd()
      buffer = buffer.slice(end + 1)
      if (!line.startsWith("data:")) continue
      const { payload } = JSON.parse(line.slice(5))
      if (payload.type === type && (!sessionID || payload.properties?.info?.id === sessionID)) return
    }
  }
}

async function serve(directory: string, filename: string) {
  const entrypoint = binary ? [] : ["run", path.resolve(import.meta.dir, "../../src/index.ts")]
  const executable = binary ? path.resolve(binary) : process.execPath
  const child = spawn(
    executable,
    [...entrypoint, "serve", "--hostname", "127.0.0.1", "--port", "0", "--log-level", "DEBUG", "--print-logs"],
    {
      cwd: directory,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        XDG_DATA_HOME: path.join(directory, "data"),
        XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_CACHE_HOME: path.join(directory, "cache"),
        XDG_STATE_HOME: path.join(directory, "state"),
        OPENCODE_TEST_HOME: directory,
        OPENCODE_TEST_MANAGED_CONFIG_DIR: path.join(directory, "managed"),
        OPENCODE_DB: filename,
        OPENCODE_PURE: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ lsp: false, formatter: false }),
        npm_config_offline: "true",
      },
    },
  )
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => (stdout = (stdout + String(chunk)).slice(-8_000)))
  child.stderr.on("data", (chunk) => (stderr = (stderr + String(chunk)).slice(-8_000)))
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({ code, signal }))
    child.once("error", reject)
  })
  const diagnostics = () => `Serve stdout:\n${stdout}\nServe stderr:\n${stderr}`
  const killGroup = () => {
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error
    }
  }
  // The watchdog runs outside the server process, even if its native SQL blocks every JS timer there.
  const watchdog = setTimeout(killGroup, 50_000)
  const dispose = async () => {
    clearTimeout(watchdog)
    killGroup()
    await withTimeout(exited, probeTimeout, "Watchdog could not reap the isolated Serve process")
  }
  try {
    const url = await Promise.race([
      exited.then((result) => {
        throw new Error(`Serve exited during startup: ${JSON.stringify(result)}`)
      }),
      poll(
        "Serve did not announce a listening address",
        15_000,
        () => stdout.match(/opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1],
      ),
    ])
    return { url, process: child, exited, diagnostics, [Symbol.asyncDispose]: dispose }
  } catch (cause) {
    await dispose()
    throw new Error(diagnostics(), { cause })
  }
}
