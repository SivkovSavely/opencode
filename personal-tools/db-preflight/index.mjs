import { lstatSync, realpathSync } from "node:fs"
import { isAbsolute } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"

const shape = {
  session_v2: { id: "TEXT", project_id: "TEXT", doorbell: "INTEGER" },
  session_inbox: {
    id: "TEXT", session_id: "TEXT", type: "TEXT", payload: "TEXT", delivery: "TEXT",
    wake_on_restart: "INTEGER", enqueued_seq: "INTEGER", time_created: "INTEGER",
  },
}

function inspect(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
  if (tables.has("session") && !tables.has("session_v2")) return "v1-like: session without session_v2"
  for (const [table, expected] of Object.entries(shape)) {
    if (!tables.has(table)) return `missing ${table}`
    const columns = db.prepare(`PRAGMA table_info(${table})`).all()
    if (columns.some(column => column.pk > 1)) return `unexpected composite primary key on ${table}`
    for (const [name, type] of Object.entries(expected)) {
      const column = columns.find(c => c.name === name)
      if (column?.type !== type || (name === "id" ? column.pk !== 1 : !column.notnull)) {
        return `missing or unexpected ${table}.${name}`
      }
    }
  }
  const keys = db.prepare("PRAGMA foreign_key_list(session_inbox)").all()
  const [key] = keys
  if (keys.length !== 1 || key.from !== "session_id" || key.table !== "session_v2" || key.to !== "id" || key.on_delete !== "CASCADE") {
    return "unexpected session_inbox.session_id reference"
  }
}

function run(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== file) throw new Error("invalid snapshot")
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) {
      console.error(`refused: ${suffix} sidecar`)
      return 2
    }
  }
  // Immutable prevents SQLite from creating sidecars even for a WAL-mode header.
  const db = new DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, { readOnly: true })
  try {
    const mismatch = inspect(db)
    console.log(mismatch ?? "selected v2 session/inbox structure matched; not a safety certification")
    return mismatch ? 1 : 0
  } finally {
    db.close()
  }
}

try {
  if (process.argv.length !== 3 || !isAbsolute(process.argv[2])) throw new Error("invalid arguments")
  process.exitCode = run(process.argv[2])
} catch {
  console.error("refused: expected one readable, canonical absolute offline SQLite snapshot path")
  process.exitCode = 2
}
