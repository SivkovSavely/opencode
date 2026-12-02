import { expect, test, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import {
  heartbeatMs,
  stallMs,
  summaryMs,
  type DiagnosticRecord,
  type WorkerInput,
  type WorkerOutput,
} from "../../../src/diagnostics/schema"
import type {} from "./runtime.fixture"

const origin = "https://diagnostics-runtime.test"
const assets = new Map<string, string | Uint8Array>()
let entry: string

test.use({ serviceWorkers: "block" })

test.beforeAll(async () => {
  // Let Vite resolve the production new Worker(new URL(..., import.meta.url)) entry.
  const result = await build({
    configFile: false,
    logLevel: "warn",
    build: {
      write: false,
      rollupOptions: { input: fileURLToPath(new URL("./runtime.fixture.ts", import.meta.url)) },
    },
  })
  for (const output of Array.isArray(result) ? result : [result]) {
    if (!("output" in output)) throw new Error("Expected a Vite build, not a watcher")
    for (const asset of output.output) {
      const path = `/${asset.fileName}`
      if (asset.type === "chunk" && asset.isEntry) entry = path
      assets.set(path, asset.type === "chunk" ? asset.code : asset.source)
    }
  }
  if (!entry) throw new Error("Missing diagnostics fixture entry")
})

test.beforeEach(async ({ context }) => {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === "/") {
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><button type="button">Export diagnostics</button><script type="module" src="${entry}"></script>`,
      })
    }
    const asset = assets.get(url.pathname)
    if (asset === undefined) return route.abort()
    return route.fulfill({ contentType: "text/javascript", body: Buffer.from(asset) })
  })
})

const acquire = (page: Page) => page.evaluate(() => diagnosticsRuntime.acquire())
const records = (page: Page) => page.evaluate(() => diagnosticsRuntime.readRecords())
const starts = async (page: Page) => (await records(page)).filter((row) => row.kind === "start")
const status = (page: Page) => page.evaluate(() => diagnosticsRuntime.diagnostics.status())

async function download(page: Page) {
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export diagnostics", exact: true }).click(),
  ])
  expect(file.suggestedFilename()).toBe("opencode-diagnostics.json")
  return JSON.parse(await readFile(await file.path(), "utf8")) as {
    schemaVersion: number
    metricDefinitions: Record<string, unknown>
    records: DiagnosticRecord[]
  }
}

test("retains worker records across a reload and tab closure", async ({ context, page }) => {
  await page.goto(origin)
  await acquire(page)
  await expect.poll(() => status(page)).toBe("healthy")
  const [first] = await starts(page)
  expect(first).toMatchObject({ schemaVersion: 1, runId: expect.any(String), build: expect.any(String) })

  await page.evaluate(() => diagnosticsRuntime.metrics.add("events.received", 17))
  let summary: DiagnosticRecord | undefined
  await expect
    .poll(
      async () => {
        summary = (await records(page)).find((row) => row.kind === "summary" && row.metrics?.["events.received"] === 17)
        return summary
      },
      { timeout: summaryMs + 4 * heartbeatMs },
    )
    .toMatchObject({
      runId: first.runId,
      metrics: { "events.received": 17, "browser.sampleMs": expect.any(Number) },
    })

  await page.reload()
  await acquire(page)
  await expect.poll(() => status(page)).toBe("healthy")
  const afterReload = await starts(page)
  expect(afterReload).toHaveLength(2)
  expect(afterReload[0]).toEqual(first)
  expect(afterReload[1]!.runId).not.toBe(first.runId)

  // Closing a tab preserves committed history; it need not flush an end marker.
  await page.close()
  const reopened = await context.newPage()
  await reopened.goto(origin)
  expect((await reopened.evaluate(() => diagnosticsRuntime.readDiagnosticsHistory())).runs).toEqual(
    expect.arrayContaining([expect.objectContaining({ runId: first.runId, lastHeartbeatAt: expect.any(Number) })]),
  )
  const exported = await download(reopened)
  expect(exported.records.filter((row) => row.kind === "start")).toEqual(afterReload)
  expect(exported.records).toContainEqual(summary)
  expect(reopened.workers()).toHaveLength(0)
})

test("stops collection, preserves existing export, and restores the setting on reload", async ({ page }) => {
  await page.goto(origin)
  await acquire(page)
  await expect.poll(() => status(page)).toBe("healthy")
  const workers = page.workers()
  expect(workers).toHaveLength(1)
  await Promise.all([
    workers[0]!.waitForEvent("close"),
    page.evaluate(() => diagnosticsRuntime.diagnostics.setEnabled(false)),
  ])
  expect(await status(page)).toBe("disabled")
  // App quota recovery is allowed to evict the entire `opencode.` namespace.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("opencode.")) localStorage.removeItem(key)
    }
  })
  const retained = await records(page)
  expect(retained.filter((row) => row.kind === "start")).toHaveLength(1)

  await page.reload()
  await acquire(page)
  expect(await status(page)).toBe("disabled")
  expect(await page.evaluate(() => diagnosticsRuntime.metrics.enabled)).toBe(false)
  expect(page.workers()).toHaveLength(0)
  expect(await download(page)).toMatchObject({
    schemaVersion: 1,
    metricDefinitions: { "events.received": { kind: "counter", unit: "count" } },
    records: retained,
  })

  await Promise.all([page.waitForEvent("worker"), page.evaluate(() => diagnosticsRuntime.diagnostics.setEnabled(true))])
  await expect.poll(() => status(page)).toBe("healthy")
  const restarted = await starts(page)
  expect(restarted).toHaveLength(2)
  expect(restarted[0]!.runId).not.toBe(restarted[1]!.runId)
})

test("reports when switching off only applies to this document", async ({ page }) => {
  await page.goto(origin)
  await acquire(page)
  await expect.poll(() => status(page)).toBe("healthy")
  expect(
    await page.evaluate(() => {
      const { diagnostics } = diagnosticsRuntime
      const write = Storage.prototype.setItem
      Storage.prototype.setItem = () => {
        throw new DOMException("Storage full", "QuotaExceededError")
      }
      try {
        diagnostics.setEnabled(false)
        return { status: diagnostics.status(), saved: diagnostics.preferenceSaved() }
      } finally {
        Storage.prototype.setItem = write
      }
    }),
  ).toEqual({ status: "disabled", saved: false })
})

test("does not undo a saved opt-out when an older storage event arrives", async ({ context, page }) => {
  await page.goto(origin)
  const other = await context.newPage()
  await other.goto(origin)
  const delayed = await page.evaluateHandle(() => {
    const pending: StorageEvent[] = []
    const hold = (event: StorageEvent) => {
      pending.push(event)
      event.stopImmediatePropagation()
    }
    window.addEventListener("storage", hold)
    return {
      pending,
      release() {
        window.removeEventListener("storage", hold)
        for (const event of pending) {
          window.dispatchEvent(
            new StorageEvent("storage", { key: event.key, newValue: event.newValue, storageArea: event.storageArea }),
          )
        }
      },
    }
  })
  await acquire(page)
  await expect.poll(() => status(page)).toBe("healthy")
  await other.evaluate(() => {
    diagnosticsRuntime.diagnostics.setEnabled(false)
    diagnosticsRuntime.diagnostics.setEnabled(true)
  })
  await expect.poll(() => delayed.evaluate(({ pending }) => pending.length)).toBe(2)
  await page.evaluate(() => diagnosticsRuntime.diagnostics.setEnabled(false))
  await delayed.evaluate((events) => events.release())
  expect(await status(page)).toBe("disabled")
  expect(page.workers()).toHaveLength(0)
})

test("shares one worker across acquisitions and disposes it only with the last owner", async ({ page }) => {
  await page.goto(origin)
  const [worker, first] = await Promise.all([page.waitForEvent("worker"), acquire(page)])
  await expect.poll(() => status(page)).toBe("healthy")
  const second = await acquire(page)

  await page.evaluate((owner) => {
    diagnosticsRuntime.dispose(owner)
    diagnosticsRuntime.dispose(owner)
  }, first)
  expect(page.workers()).toEqual([worker])
  expect(await page.evaluate(() => diagnosticsRuntime.metrics.enabled)).toBe(true)
  expect(await starts(page)).toHaveLength(1)

  await Promise.all([worker.waitForEvent("close"), page.evaluate((owner) => diagnosticsRuntime.dispose(owner), second)])
  expect(page.workers()).toHaveLength(0)
  expect(await page.evaluate(() => diagnosticsRuntime.metrics.enabled)).toBe(false)
})

test("persists a foreground gap before the blocked main thread can recover", async ({ page }) => {
  test.setTimeout(stallMs + 15 * heartbeatMs)
  await page.goto(origin)
  await acquire(page)
  await expect.poll(() => status(page)).toBe("healthy")
  const [start] = await starts(page)
  expect(start?.state).toBe("visible")
  const [reader] = await Promise.all([
    page.waitForEvent("worker"),
    page.evaluate((url) => diagnosticsRuntime.startReader(url), entry),
  ])
  await expect.poll(() => reader.evaluate(() => typeof self.diagnosticsRuntime?.readRecords)).toBe("function")

  // A real non-yielding task; the second worker reads IndexedDB without the page event loop.
  const blocking = page.evaluate(
    (duration) => {
      const startedAt = Date.now()
      const deadline = performance.now() + duration
      while (performance.now() < deadline) {
        // Intentionally keep the main thread busy.
      }
      return { startedAt, endedAt: Date.now() }
    },
    stallMs + 5 * heartbeatMs,
  )
  let observedAt = 0
  let gap: DiagnosticRecord | undefined
  const persisted = expect
    .poll(
      async () => {
        const observed = await reader.evaluate(async () => ({
          records: await self.diagnosticsRuntime.readRecords(),
          at: Date.now(),
        }))
        gap = observed.records.find((row) => row.kind === "gap" && row.runId === start.runId)
        observedAt = observed.at
        return gap
      },
      { timeout: stallMs + 4 * heartbeatMs },
    )
    .toMatchObject({
      state: "visible",
      reason: "suspected-foreground-stall",
      gapMs: expect.any(Number),
    })
  const [blocked] = await Promise.all([blocking, persisted])
  expect(gap!.gapMs).toBeGreaterThanOrEqual(stallMs)
  expect(gap!.wallTime).toBeGreaterThanOrEqual(blocked.startedAt)
  expect(observedAt).toBeLessThan(blocked.endedAt)
  await expect
    .poll(async () => (await records(page)).some((row) => row.kind === "recovery" && row.runId === start.runId))
    .toBe(true)
})

test("keeps at most one message in flight while an ACK is held", async ({ page }) => {
  const now = new Date()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(new Date(now.getTime() + heartbeatMs))
  await page.goto(origin)
  const traffic = await page.evaluateHandle(() => {
    const posted: WorkerInput[] = []
    const held: MessageEvent<WorkerOutput>[] = []
    let release: VoidFunction | undefined
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        const hold = (event: MessageEvent<WorkerOutput>) => {
          if (event.data.kind !== "ack") return
          held.push(event)
          event.stopImmediatePropagation()
        }
        this.addEventListener("message", hold)
        release = () => {
          this.removeEventListener("message", hold)
          for (const event of held.splice(0)) this.dispatchEvent(new MessageEvent("message", { data: event.data }))
        }
      }
      postMessage(message: WorkerInput, options?: StructuredSerializeOptions | Transferable[]) {
        posted.push(message)
        if (Array.isArray(options)) return super.postMessage(message, options)
        return super.postMessage(message, options)
      }
    }
    return { posted, held, release: () => release!() }
  })
  await acquire(page)
  await expect.poll(() => traffic.evaluate(({ held }) => held.length)).toBe(1)
  await expect.poll(() => status(page)).toBe("healthy")

  // Exercise several heartbeat ticks as well as many coalescible lifecycle transitions.
  await page.clock.runFor(4 * heartbeatMs)
  await page.evaluate(() => {
    for (let index = 0; index < 100; index++) document.dispatchEvent(new Event("visibilitychange"))
    document.dispatchEvent(new Event("freeze"))
  })
  expect(await traffic.evaluate(({ posted }) => posted.map((message) => message.kind))).toEqual(["start"])

  await traffic.evaluate((traffic) => traffic.release())
  expect(await traffic.evaluate(({ posted }) => posted.slice(1))).toEqual([
    { kind: "pulse", pulse: expect.objectContaining({ state: "frozen", transition: true, dropped: 100 }) },
  ])
  await expect
    .poll(async () => (await records(page)).filter((row) => row.kind === "lifecycle"))
    .toEqual([expect.objectContaining({ state: "frozen", dropped: 100 })])
})
