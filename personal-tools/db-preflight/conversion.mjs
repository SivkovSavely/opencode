import { isAbsolute } from "node:path"
import { withSnapshot } from "./snapshot.mjs"

const supported = new Set(["text", "reasoning", "tool", "step-start", "step-finish", "snapshot", "patch"])

function parse(data) {
  if (typeof data !== "string") return undefined
  try {
    return JSON.parse(data)
  } catch {
    return undefined
  }
}

function inspect(db) {
  const tables = db.prepare("PRAGMA main.table_list").all()
  for (const table of ["message", "part"]) {
    if (!tables.some(row => row.name === table && row.type === "table")) return 2
    const columns = db.prepare(`PRAGMA main.table_info(${table})`).all()
    const names = ["id", "session_id", "data"]
    if (table === "part") names.push("message_id")
    if (!names.every(name => columns.some(col => col.name === name && col.type === "TEXT"))) return 2
    const keys = columns.filter(col => col.pk)
    if (keys.length !== 1 || keys[0].name !== "id") return 2
    if (db.prepare(`SELECT 1 FROM ${table} WHERE id IS NULL LIMIT 1`).get()) return 2
  }

  const counts = {
    malformedMessages: 0,
    malformedParts: 0,
    unknownRoles: 0,
    ignoredUserText: 0,
    userFilePlaceholders: 0,
    subtaskCandidates: 0,
    omittedSubtaskUsers: 0,
    pairedAssistantTaskMessages: 0,
    compactionCandidates: 0,
    missingCompactionSummaries: 0,
    failedCompactionSummaries: 0,
    incompleteCompactionSummaries: 0,
    unsupportedAssistantParts: 0,
  }
  const owners = new Map()
  const summaries = new Map()
  for (const row of db.prepare("SELECT id, session_id, time_created, data FROM message").iterate()) {
    const message = parse(row.data)
    if (message === undefined) counts.malformedMessages++
    else if (message?.role !== "user" && message?.role !== "assistant") counts.unknownRoles++
    else owners.set(row.id, { session: row.session_id, role: message.role, parent: message.parentID })
    if (message?.role !== "assistant" || message.summary !== true || typeof message.parentID !== "string") continue
    if (!summaries.has(row.session_id)) summaries.set(row.session_id, new Map())
    const session = summaries.get(row.session_id)
    const first = session.get(message.parentID)
    if (first && (row.time_created - first.created || row.id.localeCompare(first.id)) >= 0) continue
    session.set(message.parentID, {
      id: row.id, created: row.time_created, failed: !!message.error, incomplete: message.time?.completed === undefined,
    })
  }
  for (const row of db.prepare("SELECT message_id, session_id, data FROM part").iterate()) {
    const part = parse(row.data)
    if (part === undefined) {
      counts.malformedParts++
      continue
    }
    const owner = owners.get(row.message_id)
    if (!owner || owner.session !== row.session_id) continue
    if (owner.role === "assistant") {
      if (part?.type === "tool" && part.tool === "task") owner.task = true
      if (!supported.has(part?.type)) counts.unsupportedAssistantParts++
      continue
    }
    if (part?.type === "text" && part.ignored === true) counts.ignoredUserText++
    if (part?.type === "file" && typeof part.url === "string" && !part.url.startsWith("data:")) counts.userFilePlaceholders++
    if (part?.type === "file" || part?.type === "agent" || (part?.type === "text" && !part.ignored)) owner.visible = true
    if (part?.type === "subtask") {
      counts.subtaskCandidates++
      owner.subtask = true
    }
    if (part?.type !== "compaction") continue
    counts.compactionCandidates++
    if (owner.compaction) continue
    owner.compaction = true
    const summary = summaries.get(owner.session)?.get(row.message_id)
    if (!summary) counts.missingCompactionSummaries++
    else if (summary.failed) counts.failedCompactionSummaries++
    else if (summary.incomplete) counts.incompleteCompactionSummaries++
  }
  for (const owner of owners.values()) {
    if (owner.subtask && !owner.visible && !owner.compaction) counts.omittedSubtaskUsers++
    if (!owner.task || typeof owner.parent !== "string") continue
    const parent = owners.get(owner.parent)
    if (parent?.subtask && parent.session === owner.session) counts.pairedAssistantTaskMessages++
  }
  console.log(JSON.stringify(counts))
  return counts.malformedMessages || counts.malformedParts || counts.unknownRoles || counts.unsupportedAssistantParts ? 1 : 0
}

try {
  if (process.argv.length !== 3 || !isAbsolute(process.argv[2])) throw new Error("invalid arguments")
  process.exitCode = withSnapshot(process.argv[2], inspect)
} catch {
  console.error("refused: expected one readable, canonical absolute offline SQLite snapshot path")
  process.exitCode = 2
}
