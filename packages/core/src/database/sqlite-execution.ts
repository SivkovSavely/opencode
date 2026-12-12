import { createHmac, randomBytes } from "node:crypto"
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { Effect, Exit, References, type Fiber } from "effect"
import type { Connection } from "effect/sql/SqlConnection"

const enabled = process.platform !== "win32" && process.env.OPENCODE_SQLITE_EXECUTION_DIAGNOSTICS === "1"
export const captureSqlite = enabled ? make() : undefined

function make() {
  const words = new Set(
    `SELECT INSERT UPDATE DELETE REPLACE INTO FROM AS WHERE JOIN LEFT RIGHT INNER OUTER CROSS ON USING GROUP BY HAVING
    ORDER ASC DESC LIMIT OFFSET DISTINCT UNION ALL INTERSECT EXCEPT EXISTS NOT IN IS NULL LIKE GLOB MATCH BETWEEN AND OR
    CASE WHEN THEN ELSE END WITH RECURSIVE OVER PARTITION WINDOW RETURNING VALUES SET CONFLICT DO NOTHING
    BEGIN DEFERRED IMMEDIATE EXCLUSIVE COMMIT ROLLBACK TO SAVEPOINT RELEASE TRANSACTION EXPLAIN QUERY PLAN
    PRAGMA CREATE ALTER DROP TABLE INDEX IF DEFAULT PRIMARY KEY REFERENCES CHECK COUNT SUM MIN MAX`.split(/\s+/),
  )

  function shape(sql: string) {
    // Emit only fixed vocabulary and punctuation. Even double quotes can delimit strings.
    const tokens =
      /\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[xX]?'(?:[^']|'')*(?:'|$)|"(?:[^"]|"")*(?:"|$)|`(?:[^`]|``)*(?:`|$)|\[[^\]]*(?:\]|$)|[$:@][\w$\u0080-\uffff:]*(?:\([^)]*(?:\)|$))?|\?\d*|[\w$\u0080-\uffff]+|./g
    let result = ""
    for (const [token] of sql.slice(0, 4096).matchAll(tokens)) {
      if (/^\s|^--|^\/\*/.test(token)) continue
      const word = token.toUpperCase()
      const item = words.has(word) || /^[(),.;=*+/%<>!|&~-]$/.test(word) ? word : "?"
      if (result.length + item.length > 379) return result + " ..."
      result += result ? " " + item : item
    }
    return result
  }

  function origin(fiber: Fiber.Fiber<unknown, unknown>) {
    const locations: string[] = []
    let frame = fiber.getRef(References.CurrentStackFrame)
    for (let i = 0; frame && i < 12 && locations.length < 4; i++, frame = frame.parent) {
      for (const line of frame.stack()?.split("\n") ?? []) {
        const match = line.match(
          /\/(packages\/(?:core|server|cli)\/[\w./-]{1,160}\.[cm]?[jt]sx?|dist\/node\/node.js|out\/main\/(?:sidecar|chunks\/[\w-]{1,100})\.js|\$bunfs\/root\/[\w./-]{1,160}):([0-9]{1,9}:[0-9]{1,9})\)?$/,
        )
        if (match) locations.push(`${match[1]}:${match[2]}`)
        if (locations.length === 4) break
      }
    }
    return locations
  }

  let key: Buffer | undefined
  let dir: string | undefined
  let bytes = 0
  let sequence = 0
  let failed = false

  function write(marker: string, uptimeMs: number, fields: object) {
    const line =
      JSON.stringify({
        marker,
        schemaVersion: 1,
        pid: process.pid,
        wallClock: new Date().toISOString(),
        uptimeMs,
        ...fields,
      }) + "\n"
    if (!dir) {
      const data = process.env.XDG_DATA_HOME
      const log = join(data && isAbsolute(data) ? data : join(homedir(), ".local", "share"), "opencode", "log")
      mkdirSync(log, { recursive: true })
      dir = mkdtempSync(join(log, `sqlite-execution-${process.pid}-`))
    }
    const file = join(dir, "queries.jsonl")
    const size = Buffer.byteLength(line)
    if (bytes + size > 4 * 1024 * 1024) {
      renameSync(file, join(dir, "queries.previous.jsonl"))
      bytes = 0
    }
    if (bytes === 0) writeFileSync(file, line, { flag: "wx", mode: 0o600 })
    else appendFileSync(file, line, { mode: 0o600 })
    bytes += size
  }

  return (connection: Connection, databaseID?: number) => {
    // Bun's unprepared method delegates through this.execute. Keep its original receiver.
    const native = { ...connection }
    const trace = <A, E>(sql: string, mode: "rows" | "values", effect: Effect.Effect<A, E>) =>
      Effect.withFiber((fiber) => {
        if (failed) return effect
        const queryID = ++sequence
        try {
          const statementID = createHmac("sha256", (key ??= randomBytes(32)))
            .update(sql)
            .digest("hex")
            .slice(0, 32)
          write("sqlite_query_start", performance.now(), {
            queryID,
            statementID,
            databaseID,
            fiberID: fiber.id,
            mode,
            shape: shape(sql),
            origin: origin(fiber),
          })
        } catch {
          failed = true
          return effect
        }
        const start = performance.now()
        return Effect.onExit(effect, (exit) => {
          const end = performance.now()
          try {
            write("sqlite_query_end", end, {
              queryID,
              durationMs: end - start,
              status: Exit.isSuccess(exit) ? "success" : "failure",
            })
          } catch {
            failed = true
          }
          return Effect.void
        })
      })
    Object.assign(connection, {
      execute: (sql, params, transform) => trace(sql, "rows", native.execute(sql, params, transform)),
      executeRaw: (sql, params) => trace(sql, "rows", native.executeRaw(sql, params)),
      executeValues: (sql, params) => trace(sql, "values", native.executeValues(sql, params)),
      executeValuesUnprepared: (sql, params) => trace(sql, "values", native.executeValuesUnprepared(sql, params)),
      executeUnprepared: (sql, params, transform) =>
        trace(sql, "rows", native.executeUnprepared(sql, params, transform)),
    } satisfies Partial<Connection>)
  }
}
