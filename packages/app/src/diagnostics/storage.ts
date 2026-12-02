import type { DiagnosticRecord } from "./schema"

export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_RECORDS = 20_000
export const DEFAULT_MAX_AGE_MS = 72 * 60 * 60 * 1000
export const DEFAULT_MAX_RECORD_BYTES = 4096

export type DiagnosticsLimits = {
  maxBytes: number
  maxRecords: number
  maxAgeMs: number
  maxRecordBytes: number
}

export type RunSummary = {
  runId: string
  build: string
  startedAt?: number
  lastHeartbeatAt?: number
  lastState: DiagnosticRecord["state"]
  lastRecordAt: number
  /** Number of sampled records flagged as a suspected foreground stall. */
  suspectedCount: number
}

export type DiagnosticsHistory = {
  /** UTF-8 payload bytes still persisted, including any expiration backlog. */
  bytes: number
  /** Number of rows still persisted, including any expiration backlog. */
  count: number
  /** Derived from at most 128 unexpired records with the latest wall times. */
  runs: RunSummary[]
}

export type DiagnosticsStorage = {
  readonly generation: string | undefined
  /**
   * Appends up to 256 rows captured under this handle's current generation. If Clear advanced it,
   * drops the whole batch and adopts the new generation; the caller must discard any other buffered captures.
   * Returns the number not retained, or rejects on persistence failure.
   */
  append(records: DiagnosticRecord[], now?: number): Promise<number>
  history(now?: number): Promise<DiagnosticsHistory>
  /** Export only, in insertion order, capped by both the byte and record limits. */
  read(now?: number): Promise<DiagnosticRecord[]>
  clear(): Promise<void>
  close(): void
}

const DATABASE = "opencode-diagnostics"
const VERSION = 2
const RECORDS = "records"
const META = "meta"
const TOTALS = "totals"
const GENERATION = "generation"
const WALL_TIME = "wallTime"
const OPEN_TIMEOUT_MS = 2_000
const APPEND_LIMIT = 256
const SWEEP_LIMIT = 256
const HISTORY_LIMIT = 128
const encoder = new TextEncoder()

type Payload = { json: string; bytes: number; wallTime: number }
type Row = Payload & { id: number }
type Totals = { bytes: number; count: number }
const EMPTY: Totals = { bytes: 0, count: 0 }

/** Limit overrides may reduce, but not raise, the default hard caps. */
export async function openDiagnostics(
  factory: IDBFactory,
  limits?: Partial<DiagnosticsLimits>,
): Promise<DiagnosticsStorage> {
  const maxBytes = cap(limits?.maxBytes, DEFAULT_MAX_BYTES)
  const maxRecords = cap(limits?.maxRecords, DEFAULT_MAX_RECORDS)
  const maxAgeMs = cap(limits?.maxAgeMs, DEFAULT_MAX_AGE_MS)
  const maxRecordBytes = Math.min(maxBytes, cap(limits?.maxRecordBytes, DEFAULT_MAX_RECORD_BYTES))
  const db = await openDatabase(factory)
  let generation = await transact<string | undefined>(db, "readonly", ({ meta, receive }, finish) => {
    receive(meta.get(GENERATION), finish)
  }).catch((error: unknown) => {
    db.close()
    throw error
  })

  // Both stores are in every write transaction's scope, so tabs never read stale totals.
  const maintain = <T>(
    cutoff: number,
    candidates: Payload[], // Newest first, so bounded eviction can also drop the oldest incoming rows.
    done: (stores: Stores, totals: Totals, accepted: number, finish: (value: T) => void) => void,
    fence?: { expected: typeof generation; stale: (actual: typeof generation) => T },
  ) =>
    transact<T>(db, "readwrite", (stores, finish) => {
      const { records, meta, receive } = stores
      const batch: Payload[] = []
      let batchBytes = 0
      let stale = false
      // Requests complete in order. Check Clear in the same transaction, before touching rows or accounting.
      if (fence) {
        receive(meta.get(GENERATION), (actual) => {
          if (actual === fence.expected) return
          stale = true
          finish(fence.stale(actual))
        })
      }
      receive(meta.get(TOTALS), (stored: Totals | undefined) => {
        if (stale) return
        for (const row of candidates) {
          if (batch.length === maxRecords || batchBytes + row.bytes > maxBytes) break
          batch.push(row)
          batchBytes += row.bytes
        }
        const totals = validTotals(stored) ? { ...stored } : { ...EMPTY }

        const admit = () => {
          // If a capped pass can't make enough space, shrink the batch, not the budget.
          let accepted = batch.length
          while (accepted > 0 && (totals.bytes + batchBytes > maxBytes || totals.count + accepted > maxRecords)) {
            batchBytes -= batch[--accepted].bytes
          }
          for (let i = accepted - 1; i >= 0; i--) records.add(batch[i])
          totals.count += accepted
          totals.bytes += batchBytes
          if (totals.count !== stored?.count || totals.bytes !== stored?.bytes) meta.put(totals, TOTALS)
          done(stores, totals, accepted, finish)
        }

        const evict = () => {
          if (totals.bytes + batchBytes <= maxBytes && totals.count + batch.length <= maxRecords) return admit()
          receive(records.getAll(null, SWEEP_LIMIT), (oldest: Row[]) => {
            let last: number | undefined
            for (const row of oldest) {
              if (totals.bytes + batchBytes <= maxBytes && totals.count + batch.length <= maxRecords) break
              totals.bytes -= row.bytes
              totals.count--
              last = row.id
            }
            if (last !== undefined) records.delete(IDBKeyRange.upperBound(last))
            admit()
          })
        }

        if (!validTotals(stored)) {
          // Missing or malformed accounting cannot be trusted. Reset the rolling log atomically, without a scan.
          records.clear()
          return admit()
        }
        if (!totals.count) return admit()

        const wallTime = records.index(WALL_TIME)
        receive(wallTime.getAll(IDBKeyRange.upperBound(cutoff), SWEEP_LIMIT), (expired: Row[]) => {
          const prune = () => {
            for (const row of expired) {
              records.delete(row.id)
              totals.bytes -= row.bytes
              totals.count--
            }
            evict()
          }
          if (expired.length !== SWEEP_LIMIT || expired.length === totals.count) return prune()
          // After a long idle period, clear an entirely expired log in one native operation.
          receive(wallTime.getKey(IDBKeyRange.lowerBound(cutoff, true)), (live) => {
            if (live !== undefined) return prune()
            records.clear()
            Object.assign(totals, EMPTY)
            admit()
          })
        })
      })
    })

  return {
    get generation() {
      return generation
    },
    async append(records, now = Date.now()) {
      const cutoff = now - maxAgeMs
      const candidates: Payload[] = []
      const count = records.length
      const start = Math.max(0, count - APPEND_LIMIT)
      for (let i = count - 1; i >= start; i--) {
        const row = records[i]
        if (!Number.isFinite(row.wallTime) || row.wallTime <= cutoff) continue
        const json = JSON.stringify(row)
        if (json.length > maxRecordBytes) continue
        const size = encoder.encode(json).byteLength
        if (size > maxRecordBytes) continue
        candidates.push({ json, bytes: size, wallTime: row.wallTime })
      }
      const result = await maintain<number | { generation: typeof generation }>(
        cutoff,
        candidates,
        (_, __, accepted, finish) => finish(count - accepted),
        { expected: generation, stale: (generation) => ({ generation }) },
      )
      if (typeof result === "number") return result
      generation = result.generation
      return count
    },
    history(now = Date.now()) {
      const cutoff = now - maxAgeMs
      return maintain<DiagnosticsHistory>(cutoff, [], ({ records, receive }, totals, _, finish) => {
        const runs = new Map<string, RunSummary>()
        let sampled = 0
        receive(records.index(WALL_TIME).openCursor(IDBKeyRange.lowerBound(cutoff, true), "prev"), (cursor) => {
          if (!cursor) return finish({ ...totals, runs: [...runs.values()] })
          const record = JSON.parse((cursor.value as Row).json) as DiagnosticRecord
          const run: RunSummary = runs.get(record.runId) ?? {
            runId: record.runId,
            build: record.build,
            lastState: record.state,
            lastRecordAt: record.wallTime,
            suspectedCount: 0,
          }
          if (record.documentStartedAt !== undefined || record.kind === "start") {
            run.startedAt = record.documentStartedAt ?? record.wallTime
          }
          if (
            record.heartbeatAt !== undefined &&
            (run.lastHeartbeatAt === undefined || record.heartbeatAt > run.lastHeartbeatAt)
          ) {
            run.lastHeartbeatAt = record.heartbeatAt
          }
          if (record.reason === "suspected-foreground-stall") run.suspectedCount++
          runs.set(run.runId, run)
          if (++sampled === HISTORY_LIMIT) return finish({ ...totals, runs: [...runs.values()] })
          cursor.continue()
        })
      })
    },
    read(now = Date.now()) {
      const cutoff = now - maxAgeMs
      return transact<DiagnosticRecord[]>(db, "readonly", ({ records, receive }, finish) => {
        receive(records.getAll(null, DEFAULT_MAX_RECORDS), (rows: Row[]) => {
          const result: DiagnosticRecord[] = []
          let bytes = 0
          for (let i = rows.length - 1; i >= 0 && result.length < maxRecords; i--) {
            const row = rows[i]
            if (row.wallTime <= cutoff || row.bytes > maxRecordBytes) continue
            if (bytes + row.bytes > maxBytes) break
            bytes += row.bytes
            result.push(JSON.parse(row.json) as DiagnosticRecord)
          }
          finish(result.reverse())
        })
      })
    },
    async clear() {
      const next = crypto.getRandomValues(new Uint32Array(4)).join("-")
      await transact<void>(db, "readwrite", ({ records, meta }, finish) => {
        records.clear()
        meta.put(EMPTY, TOTALS)
        meta.put(next, GENERATION)
        finish()
      })
      generation = next
    },
    close() {
      db.close()
    },
  }
}

function cap(value: number | undefined, maximum: number) {
  if (value === undefined || !Number.isFinite(value)) return maximum
  return Math.max(0, Math.min(Math.floor(value), maximum))
}

function validTotals(totals: Totals | undefined): totals is Totals {
  return (
    !!totals &&
    Number.isInteger(totals.count) &&
    Number.isInteger(totals.bytes) &&
    totals.count >= 0 &&
    totals.count <= DEFAULT_MAX_RECORDS &&
    totals.bytes >= totals.count &&
    totals.bytes <= Math.min(DEFAULT_MAX_BYTES, totals.count * DEFAULT_MAX_RECORD_BYTES)
  )
}

function openDatabase(factory: IDBFactory) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(DATABASE, VERSION)
    let abandoned = false
    const fail = (error: unknown) => {
      abandoned = true
      clearTimeout(timeout)
      reject(error)
    }
    const timeout = setTimeout(
      () => fail(new DOMException("Diagnostics database open timed out", "TimeoutError")),
      OPEN_TIMEOUT_MS,
    )

    request.onblocked = () => fail(new DOMException("Diagnostics database open was blocked", "InvalidStateError"))
    request.onerror = () => fail(request.error)
    request.onupgradeneeded = (event) => {
      if (abandoned) {
        request.transaction?.abort()
        return
      }
      // Version 1 recorders can't participate in the generation fence. Preserve their committed rows.
      if (event.oldVersion === 1) {
        request.transaction!.objectStore(META).delete("clearedThrough")
        return
      }
      const db = request.result
      db.createObjectStore(RECORDS, { keyPath: "id", autoIncrement: true }).createIndex(WALL_TIME, WALL_TIME)
      db.createObjectStore(META).put(EMPTY, TOTALS)
    }
    request.onsuccess = () => {
      clearTimeout(timeout)
      const db = request.result
      if (abandoned) return db.close()
      db.onversionchange = () => db.close()
      resolve(db)
    }
  })
}

type Stores = {
  records: IDBObjectStore
  meta: IDBObjectStore
  receive<R>(request: IDBRequest<R>, onSuccess: (value: R) => void): void
}

function transact<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (stores: Stores, finish: (value: T) => void) => void,
) {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction([RECORDS, META], mode)
    let value: T
    let failure: unknown
    tx.oncomplete = () => resolve(value)
    // Let IDB roll back failed requests/commits, preserving errors such as QuotaExceededError.
    tx.onabort = () => reject(failure ?? tx.error ?? new DOMException("Diagnostics transaction aborted", "AbortError"))

    // Queue follow-up requests inside IDB events rather than depending on promise microtask timing.
    const active = (action: () => void) => {
      try {
        action()
      } catch (error) {
        failure = error
        tx.abort()
      }
    }
    const receive: Stores["receive"] = (request, onSuccess) => {
      request.onsuccess = () => active(() => onSuccess(request.result))
    }
    active(() =>
      run({ records: tx.objectStore(RECORDS), meta: tx.objectStore(META), receive }, (result) => {
        value = result
      }),
    )
  })
}
