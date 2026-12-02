import { expect, test, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import type { DiagnosticRecord, WorkerInput, WorkerOutput } from "../../../src/diagnostics/schema"
import type { DiagnosticsStorage, openDiagnostics } from "../../../src/diagnostics/storage"

declare global {
  interface Window {
    openDiagnostics: typeof openDiagnostics
    diagnostics: DiagnosticsStorage
    diagnosticsHistory: typeof import("../../../src/diagnostics/history")
  }
}

const origin = "https://diagnostics.test"
const record = (runId: string, wallTime: number, patch?: Partial<DiagnosticRecord>): DiagnosticRecord => ({
  schemaVersion: 1,
  runId,
  build: "test",
  wallTime,
  monotonicTime: wallTime,
  kind: "summary",
  state: "visible",
  ...patch,
})
const bytes = (value: DiagnosticRecord) => Buffer.byteLength(JSON.stringify(value))

const assets = new Map<string, string | Uint8Array>()
const entries = new Map<string, string>()

test.use({ serviceWorkers: "block" })

test.beforeAll(async () => {
  // Build worker URLs the same way as production, without running a server.
  const result = await build({
    configFile: false,
    logLevel: "warn",
    build: {
      write: false,
      rollupOptions: {
        input: Object.fromEntries(
          ["storage", "history", "recorder.worker"].map((name) => [
            name,
            fileURLToPath(new URL(`../../../src/diagnostics/${name}.ts`, import.meta.url)),
          ]),
        ),
        preserveEntrySignatures: "strict",
      },
    },
  })
  for (const output of Array.isArray(result) ? result : [result]) {
    if (!("output" in output)) throw new Error("Expected a Vite build, not a watcher")
    for (const asset of output.output) {
      const path = `/${asset.fileName}`
      if (asset.type === "chunk" && asset.isEntry) entries.set(asset.name, path)
      assets.set(path, asset.type === "chunk" ? asset.code : asset.source)
    }
  }
})

test.beforeEach(async ({ context, page }) => {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === "/") {
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><button type="button">Export diagnostics</button><script type="module">
          import { openDiagnostics } from "${entries.get("storage")}"
          import { clearDiagnostics, downloadDiagnostics, readDiagnosticsHistory } from "${entries.get("history")}"
          window.openDiagnostics = openDiagnostics
          window.diagnosticsHistory = { clearDiagnostics, downloadDiagnostics, readDiagnosticsHistory }
          document.querySelector("button").addEventListener("click", () => downloadDiagnostics())
        </script>`,
      })
    }
    const asset = assets.get(url.pathname)
    if (asset === undefined) return route.abort()
    return route.fulfill({ contentType: "text/javascript", body: Buffer.from(asset) })
  })
  await page.goto(origin)
})

async function recorder(page: Page) {
  return page.evaluateHandle((path) => {
    const worker = new Worker(path, { type: "module" })
    const statuses: boolean[] = []
    worker.addEventListener("message", ({ data }: MessageEvent<WorkerOutput>) => {
      if (data.kind === "status") statuses.push(data.healthy)
    })
    const capture = (kind: WorkerInput["kind"], samples?: number) => {
      const pulse = {
        wallTime: Date.now(),
        monotonicTime: performance.now(),
        state: "visible" as const,
        metrics: samples === undefined ? undefined : { "events.received": samples },
      }
      return () => {
        const ack = new Promise<void>((resolve) => {
          const receive = ({ data }: MessageEvent<WorkerOutput>) => {
            if (data.kind !== "ack") return
            worker.removeEventListener("message", receive)
            resolve()
          }
          worker.addEventListener("message", receive)
        })
        worker.postMessage(
          kind === "start"
            ? { kind, pulse, runId: "recorder", build: "test", origin: performance.timeOrigin }
            : { kind, pulse },
        )
        return ack
      }
    }
    return {
      statuses,
      stop: () => worker.terminate(),
      capture,
      post: (kind: WorkerInput["kind"], samples?: number) => capture(kind, samples)(),
    }
  }, entries.get("recorder.worker")!)
}

const records = (page: Page) =>
  page.evaluate(async () => {
    const store = await window.openDiagnostics(indexedDB)
    try {
      return await store.read()
    } finally {
      store.close()
    }
  })

test("reads, exports, and clears history without page IndexedDB or a recorder", async ({ page }) => {
  const saved = record("saved", await page.evaluate(() => Date.now()))
  await page.evaluate(async (row) => {
    const storage = await window.openDiagnostics(indexedDB)
    await storage.append([row])
    storage.close()
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new Error("History must not access IndexedDB from the page")
      },
    })
  }, saved)

  expect(await page.evaluate(() => window.diagnosticsHistory.readDiagnosticsHistory())).toMatchObject({
    count: 1,
    bytes: bytes(saved),
    runs: [{ runId: "saved" }],
  })
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export diagnostics", exact: true }).click(),
  ])
  expect(file.suggestedFilename()).toBe("opencode-diagnostics.json")
  expect(JSON.parse(await readFile(await file.path(), "utf8"))).toMatchObject({
    schemaVersion: 1,
    exportedAt: expect.any(String),
    metricDefinitions: { "events.received": { kind: "counter", unit: "count" } },
    records: [saved],
  })
  await page.evaluate(() => window.diagnosticsHistory.clearDiagnostics())
  expect(await page.evaluate(() => window.diagnosticsHistory.readDiagnosticsHistory())).toEqual({
    count: 0,
    bytes: 0,
    runs: [],
  })
})

test("enforces byte and per-record limits using UTF-8 and evicts by insertion order", async ({ page }) => {
  const first = record("first", 90)
  const second = record("second", 10)
  const last = record("\u{1f680}last", 50)
  const oversized = record("\u{1f680}".repeat(40), 30)
  const maxBytes = bytes(second) + bytes(last)

  const result = await page.evaluate(
    async ({ first, second, last, oversized, maxBytes, maxRecordBytes }) => {
      const limits = { maxBytes, maxRecordBytes }
      const store = await window.openDiagnostics(indexedDB, limits)
      await store.append([first, second], 100)
      const dropped = await store.append([oversized, last], 100)
      store.close()
      const reopened = await window.openDiagnostics(indexedDB, limits)
      const history = await reopened.history(100)
      return { dropped, rows: await reopened.read(100), count: history.count, bytes: history.bytes }
    },
    { first, second, last, oversized, maxBytes, maxRecordBytes: bytes(last) },
  )

  expect(result).toEqual({ dropped: 1, rows: [second, last], count: 2, bytes: maxBytes })
})

test("reports batch rows that would be evicted by the count limit", async ({ page }) => {
  const records = [record("one", 3), record("two", 2), record("three", 1)]
  const result = await page.evaluate(async (records) => {
    const store = await window.openDiagnostics(indexedDB, { maxRecords: 2 })
    const append = store.append(records, 4)
    records.length = 0
    return { dropped: await append, rows: await store.read(4) }
  }, records)
  expect(result).toEqual({ dropped: 1, rows: records.slice(1) })
})

test("expires by timestamp and summarizes retained runs", async ({ page }) => {
  const start = record("run", 90, { kind: "start", heartbeatAt: 90 })
  const gap = record("run", 94, { kind: "gap", heartbeatAt: 93, reason: "suspected-foreground-stall" })
  const end = record("run", 95, { kind: "lifecycle", state: "ended" })
  const expired = record("late insert", 80)
  const result = await page.evaluate(
    async ({ start, gap, end, expired }) => {
      const store = await window.openDiagnostics(indexedDB, { maxAgeMs: 20 })
      await store.append([start, end, expired, gap], 90)
      const rows = await store.read(100)
      const history = await store.history(100)
      return { history, rows, afterSweep: await store.read(90) }
    },
    { start, gap, end, expired },
  )

  expect(result).toEqual({
    rows: [start, end, gap],
    afterSweep: [start, end, gap],
    history: {
      count: 3,
      bytes: bytes(start) + bytes(gap) + bytes(end),
      runs: [
        {
          runId: "run",
          build: "test",
          startedAt: 90,
          lastState: "ended",
          lastRecordAt: 95,
          lastHeartbeatAt: 93,
          suspectedCount: 1,
        },
      ],
    },
  })
})

test("bounds the expiration sweep and recent-run scan without exporting stale rows", async ({ page }) => {
  const stale = Array.from({ length: 300 }, (_, i) => record(`stale-${i}`, 100))
  const live = Array.from({ length: 130 }, (_, i) => record(`live-${i}`, 300 + i))
  const result = await page.evaluate(
    async ({ stale, live }) => {
      const store = await window.openDiagnostics(indexedDB, { maxAgeMs: 200 })
      await store.append(stale.slice(0, 256), 100)
      await store.append(stale.slice(256), 100)
      await store.append(live, 299)
      const first = await store.history(450)
      const rows = await store.read(450)
      return { first, rows, second: await store.history(450) }
    },
    { stale, live },
  )
  expect(result.first.count).toBe(174)
  expect(result.first.runs.map((run) => run.runId)).toEqual(
    live
      .slice(2)
      .reverse()
      .map((row) => row.runId),
  )
  expect(result.rows).toEqual(live)
  expect(result.second.count).toBe(live.length)
  expect(result.second.bytes).toBe(live.reduce((sum, row) => sum + bytes(row), 0))
})

test("serializes same-origin tab writes and clears accounting with the rows", async ({ context, page }) => {
  const other = await context.newPage()
  await other.goto(origin)
  const init = (tab: Page) =>
    tab.evaluate(async () => {
      window.diagnostics = await window.openDiagnostics(indexedDB)
    })
  const append = (tab: Page, row: DiagnosticRecord) => tab.evaluate((row) => window.diagnostics.append([row], 20), row)
  const left = record("left", 10)
  const right = record("right", 11)
  const next = record("next", 12)
  await Promise.all([init(page), init(other)])
  expect(await Promise.all([append(page, left), append(other, right)])).toEqual([0, 0])
  expect(await other.evaluate(() => window.diagnostics.history(20))).toMatchObject({
    count: 2,
    bytes: bytes(left) + bytes(right),
  })
  await page.clock.setFixedTime(new Date(11))
  await page.evaluate(() => window.diagnostics.clear())
  expect(await other.evaluate(() => window.diagnostics.history(20))).toEqual({ count: 0, bytes: 0, runs: [] })
  expect(await append(page, next)).toBe(0)
  expect(await page.evaluate(() => window.diagnostics.read(20))).toEqual([next])
  expect(await page.evaluate(() => window.diagnostics.history(20))).toMatchObject({ count: 1, bytes: bytes(next) })
})

test("drops an already-open tab's buffered generation before it can evict new rows", async ({ context, page }) => {
  const other = await context.newPage()
  await other.goto(origin)
  const before = record("before-clear", 1_001)
  const fresh = record("after-clear", 999)
  const pending = await other.evaluateHandle(async (before) => {
    const store = await window.openDiagnostics(indexedDB, { maxRecords: 1 })
    return { store, before }
  }, before)
  await page.clock.setFixedTime(new Date(1_000))
  await page.evaluate(() => window.diagnosticsHistory.clearDiagnostics())
  const saved = await page.evaluate(async (row) => {
    const store = await window.openDiagnostics(indexedDB)
    try {
      return await store.append([row], 1_000)
    } finally {
      store.close()
    }
  }, fresh)
  expect(saved).toBe(0)
  const result = await pending.evaluate(async ({ store, before }) => {
    const dropped = await store.append([before], 1_000)
    return { dropped, rows: await store.read(1_000), history: await store.history(1_000) }
  })
  expect(result).toMatchObject({
    dropped: 1,
    rows: [fresh],
    history: { count: 1, bytes: bytes(fresh), runs: [{ runId: "after-clear" }] },
  })
})

test("records after Clear and wall-clock rollback in a new tab", async ({ context, page }) => {
  const rolledBack = await page.evaluate(() => Date.now())
  await page.clock.setFixedTime(rolledBack + 60_000)
  const first = await recorder(page)
  await first.evaluate(({ post }) => post("start"))
  await expect.poll(() => first.evaluate(({ statuses }) => statuses)).toEqual([true])
  await page.evaluate(() => window.diagnosticsHistory.clearDiagnostics())
  await first.evaluate(({ stop }) => stop())
  expect(await records(page)).toEqual([])

  const other = await context.newPage()
  await other.clock.setFixedTime(rolledBack)
  await other.goto(origin)
  const next = await recorder(other)
  await next.evaluate(({ post }) => post("start"))
  await expect.poll(() => next.evaluate(({ statuses }) => statuses)).toEqual([true])
  await next.evaluate(({ post }) => post("pulse", 17))
  await expect
    .poll(async () => (await records(other)).filter((row) => row.kind === "summary"))
    .toMatchObject([{ wallTime: rolledBack, metrics: { "events.received": 17 } }])
})

test("does not revive a recorder's pre-Clear pending batch from another tab", async ({ context, page }) => {
  const other = await context.newPage()
  await other.goto(origin)
  // The pending sample's clock is ahead of the clearing tab's clock.
  await other.evaluate(() => {
    const now = Date.now
    Date.now = () => now() + 60_000
  })
  const [worker, client] = await Promise.all([other.waitForEvent("worker"), recorder(other)])
  const held = await worker.evaluateHandle(() => {
    // Let the real IDB write finish, but hold completion delivery to keep the writer busy.
    const add = IDBObjectStore.prototype.add
    const committed = Promise.withResolvers<VoidFunction>()
    IDBObjectStore.prototype.add = function (value, key) {
      IDBObjectStore.prototype.add = add
      const tx = this.transaction
      const complete = tx.oncomplete!
      tx.oncomplete = (event) => committed.resolve(() => complete.call(tx, event))
      return add.call(this, value, key)
    }
    return { committed: committed.promise }
  })
  await client.evaluate(({ post }) => post("start"))
  const release = await held.evaluateHandle(({ committed }) => committed)
  await client.evaluate(({ post }) => post("pulse", 11))
  // Capture before Clear, but deliver only after the worker adopts the new generation.
  const deliver = await client.evaluateHandle(({ capture }) => capture("pulse", 22))
  await page.evaluate(() => window.diagnosticsHistory.clearDiagnostics())
  expect(await records(page)).toEqual([])
  await release.evaluate((release) => release())

  await expect
    .poll(async () => ({
      persisted: (await records(page)).flatMap((row) => row.metrics?.["events.received"] ?? []),
      status: await client.evaluate(({ statuses }) => statuses.at(-1)),
    }))
    .toEqual({ persisted: [], status: false })
  await deliver.evaluate((post) => post())
  await client.evaluate(({ post }) => post("pulse", 33))
  await expect
    .poll(async () => (await records(page)).flatMap((row) => row.metrics?.["events.received"] ?? []))
    .toEqual([33])
})

test("rejects an aborted append and rolls back both eviction and accounting", async ({ page }) => {
  const kept = record("kept", 10)
  const lost = record("lost", 11)
  const result = await page.evaluate(
    async ({ kept, lost }) => {
      const store = await window.openDiagnostics(indexedDB, { maxRecords: 1 })
      await store.append([kept], 20)
      const add = IDBObjectStore.prototype.add
      IDBObjectStore.prototype.add = function (value, key) {
        const request = add.call(this, value, key)
        request.addEventListener("success", () => this.transaction.abort())
        return request
      }
      const aborted = await store.append([lost], 20).then(
        () => "committed",
        (error: DOMException) => error.name,
      )
      IDBObjectStore.prototype.add = add
      return { aborted, rows: await store.read(20), history: await store.history(20) }
    },
    { kept, lost },
  )
  expect(result).toMatchObject({ aborted: "AbortError", rows: [kept], history: { count: 1, bytes: bytes(kept) } })
})

test("surfaces the browser's quota error without claiming an append committed", async ({ context, page }) => {
  const kept = record("kept", 10)
  const cdp = await context.newCDPSession(page)
  // Leave room for IndexedDB's database and indexes as well as an initial row.
  await cdp.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 1_000_000 })
  await page.evaluate(async (row) => {
    window.diagnostics = await window.openDiagnostics(indexedDB)
    await window.diagnostics.append([row], 20)
  }, kept)
  const quota = record("quota", 11, { build: "x".repeat(3_800) })
  const result = await page.evaluate(async (row) => {
    let committed = 0
    let failure = "none"
    const batch = Array(256).fill(row)
    // Bound attempts below the app budget, so a failed write must be the browser's quota.
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        committed += batch.length - (await window.diagnostics.append(batch, 20))
      } catch (error) {
        failure = (error as DOMException).name
        break
      }
    }
    return {
      committed,
      failure,
      first: (await window.diagnostics.read(20))[0],
      ...(await window.diagnostics.history(20)),
    }
  }, quota)
  expect(result).toMatchObject({
    failure: "QuotaExceededError",
    first: kept,
    count: result.committed + 1,
    bytes: result.committed * bytes(quota) + bytes(kept),
  })
})

test("recovers missing accounting without keeping rows with untrusted totals", async ({ page }) => {
  const orphan = record("orphan", 10)
  const next = record("next", 11)
  const result = await page.evaluate(
    async ({ orphan, next }) => {
      const store = await window.openDiagnostics(indexedDB)
      await store.append([orphan], 20)
      const [db] = await indexedDB.databases()
      const raw = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(db.name!)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      await new Promise<void>((resolve, reject) => {
        const tx = raw.transaction("meta", "readwrite")
        tx.objectStore("meta").clear()
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      })
      raw.close()
      const dropped = await store.append([next], 20)
      return { dropped, rows: await store.read(20), history: await store.history(20) }
    },
    { orphan, next },
  )
  expect(result).toMatchObject({ dropped: 0, rows: [next], history: { count: 1, bytes: bytes(next) } })
})

test("gives up a stalled open behind a blocked deletion without leaking a connection", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const store = await window.openDiagnostics(indexedDB)
    store.close()
    const [db] = await indexedDB.databases()
    const name = db.name!
    const raw = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const deleting = indexedDB.deleteDatabase(name)
    await new Promise<void>((resolve) => {
      deleting.onblocked = () => resolve()
    })
    const stalled = await window.openDiagnostics(indexedDB).then(
      (opened) => {
        opened.close()
        return "opened"
      },
      (error: DOMException) => error.name,
    )
    raw.close()
    const cleanup = await new Promise<string>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name)
      request.onblocked = () => resolve("blocked")
      request.onsuccess = () => resolve("deleted")
      request.onerror = () => reject(request.error)
    })
    return { stalled, cleanup }
  })
  expect(result).toEqual({ stalled: "TimeoutError", cleanup: "deleted" })
})
