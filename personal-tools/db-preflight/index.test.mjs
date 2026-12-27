import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"

function fixture(t, sql) {
  const dir = mkdtempSync(resolve("fixture-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = `${dir}/copy #1.db`
  const db = new DatabaseSync(file)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
  return { dir, file }
}

function check(status, pattern, ...args) {
  const result = spawnSync(process.execPath, ["index.mjs", ...args], { encoding: "utf8" })
  assert.equal(result.status, status)
  assert.match(result.stdout + result.stderr, pattern)
}

const legacy = `CREATE TABLE session(id TEXT PRIMARY KEY);
  CREATE TABLE migration(id TEXT, time_completed INTEGER);
  INSERT INTO migration VALUES ('20260127222353_familiar_lady_ursula', 1);`
const current = `CREATE TABLE session_v2(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, doorbell INTEGER NOT NULL);
  CREATE TABLE session_inbox(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session_v2(id) ON DELETE CASCADE,
    type TEXT NOT NULL, payload TEXT NOT NULL, delivery TEXT NOT NULL, wake_on_restart INTEGER NOT NULL,
    enqueued_seq INTEGER NOT NULL, time_created INTEGER NOT NULL);`

test("shared migration ID does not promote legacy session", (t) => {
  check(1, /v1-like/, fixture(t, legacy).file)
})

test("retained legacy tables and WAL header: limited evidence without writes", (t) => {
  const { dir, file } = fixture(t, "PRAGMA journal_mode=WAL;" + legacy + current)
  const before = readFileSync(file)
  check(0, /selected v2.*not a safety certification/, file)
  assert.deepEqual(readFileSync(file), before)
  assert.deepEqual(readdirSync(dir), ["copy #1.db"])
})

for (const [field, replacement] of [["doorbell", "other"], ["enqueued_seq", "other"], ["REFERENCES session_v2", "REFERENCES session"]]) {
  test(`reject drift in ${field}`, (t) => {
    check(1, /session_v2|session_inbox/, fixture(t, current.replace(field, replacement)).file)
  })
}

for (const [table, second] of [["session_v2", "project_id"], ["session_inbox", "session_id"]]) {
  test(`reject composite primary key on ${table}`, (t) => {
    const sql = current.replace(`${table}(id TEXT PRIMARY KEY`, `${table}(id TEXT`)
    const end = sql.indexOf(");", sql.indexOf(`CREATE TABLE ${table}(`))
    const composite = sql.slice(0, end) + `, PRIMARY KEY(id, ${second})` + sql.slice(end)
    check(1, new RegExp(table), fixture(t, composite).file)
  })
}

test("refuse a hard-link alias without the original name's WAL", (t) => {
  const { dir, file } = fixture(t, current)
  const alias = `${dir}/alias.db`
  linkSync(file, alias)
  writeFileSync(file + "-wal", "synthetic")
  check(2, /refused/, alias)
})

test("no defaults, creation, or linked paths", (t) => {
  const { dir, file } = fixture(t, current)
  check(2, /offline/)
  check(2, /offline/, file, file)
  check(2, /refused/, dir + "/missing")
  assert.deepEqual(readdirSync(dir), ["copy #1.db"])
  symlinkSync(file, dir + "/link")
  symlinkSync(dir, dir + "/parent")
  check(2, /refused/, dir + "/link")
  check(2, /refused/, dir + "/parent/copy #1.db")
})

for (const suffix of ["-wal", "-shm", "-journal"]) {
  test(`refuse ${suffix}`, (t) => {
    const { file } = fixture(t, current)
    writeFileSync(file + suffix, "synthetic")
    check(2, /sidecar/, file)
    assert.equal(readFileSync(file + suffix, "utf8"), "synthetic")
  })
}
