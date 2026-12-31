import { isAbsolute } from "node:path"
import { withSnapshot } from "./snapshot.mjs"

const shape = {
  project: ["id"],
  session: ["id", "project_id", "parent_id"],
  message: ["id", "session_id"],
  part: ["id", "message_id", "session_id"],
}

function inspect(db) {
  const tables = db.prepare("PRAGMA main.table_list").all()
  for (const [table, names] of Object.entries(shape)) {
    if (!tables.some(row => row.name === table && row.type === "table")) return 2
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
    if (!names.every(name => columns.some(column => column.name === name && column.type === "TEXT"))) return 2
    const key = columns.filter(column => column.pk)
    if (key.length !== 1 || key[0].name !== "id") return 2
    // SQLite rowid tables can allow NULL even in a TEXT PRIMARY KEY.
    if (db.prepare(`SELECT 1 FROM ${table} WHERE id IS NULL LIMIT 1`).get()) return 2
  }

  const counts = db.prepare(`SELECT
    (SELECT count(*) FROM session) AS sessions,
    (SELECT count(*) FROM message) AS messages,
    (SELECT count(*) FROM part) AS parts,
    (SELECT count(*) FROM session s WHERE NOT EXISTS
      (SELECT 1 FROM project p WHERE p.id = s.project_id)) AS orphanSessions,
    (SELECT count(*) FROM session s WHERE s.parent_id IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM session parent WHERE parent.id = s.parent_id)) AS missingParents,
    (SELECT count(*) FROM session s JOIN session parent ON parent.id = s.parent_id
      WHERE s.project_id IS NOT parent.project_id) AS crossProjectParents,
    (SELECT count(*) FROM message m WHERE NOT EXISTS
      (SELECT 1 FROM session s WHERE s.id = m.session_id)) AS orphanMessages,
    (SELECT count(*) FROM part p WHERE NOT EXISTS
      (SELECT 1 FROM message m WHERE m.id = p.message_id)) AS orphanParts,
    (SELECT count(*) FROM part p JOIN message m ON m.id = p.message_id
      WHERE p.session_id IS NOT m.session_id) AS mismatchedParts`).get()
  const remaining = new Map()
  for (const row of db.prepare("SELECT id, parent_id FROM session WHERE parent_id IS NOT NULL").iterate()) {
    remaining.set(row.id, row.parent_id)
  }
  counts.cyclicSessions = 0
  for (const start of remaining.keys()) {
    const path = new Map()
    let id = start
    while (remaining.has(id)) {
      path.set(id, path.size)
      const parent = remaining.get(id)
      remaining.delete(id)
      id = parent
    }
    // Only a repeat within this walk closes a cycle; skip the prefix before it.
    if (path.has(id)) counts.cyclicSessions += path.size - path.get(id)
  }
  console.log(JSON.stringify(counts))
  return counts.orphanSessions || counts.orphanMessages || counts.orphanParts || counts.mismatchedParts ? 1 : 0
}

try {
  if (process.argv.length !== 3 || !isAbsolute(process.argv[2])) throw new Error("invalid arguments")
  process.exitCode = withSnapshot(process.argv[2], inspect)
} catch {
  console.error("refused: expected one readable, canonical absolute offline SQLite snapshot path")
  process.exitCode = 2
}
