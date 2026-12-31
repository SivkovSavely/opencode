import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"

const schema = `CREATE TABLE project(id TEXT PRIMARY KEY);
  INSERT INTO project VALUES ('private-project');
  CREATE TABLE session(id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT);
  CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT);
  CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);`

function fixture(t, sql) {
  const dir = mkdtempSync(resolve("inventory-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = `${dir}/copy #1.db`
  const db = new DatabaseSync(file)
  try {
    db.exec(schema + sql)
  } finally {
    db.close()
  }
  return file
}

function check(status, ...args) {
  const result = spawnSync(process.execPath, ["inventory.mjs", ...args], { cwd: import.meta.dirname, encoding: "utf8" })
  assert.equal(result.status, status, result.stderr)
  assert.doesNotMatch(result.stderr, /private/)
  if (status === 2) return assert.equal(result.stdout, "")
  return JSON.parse(result.stdout)
}

test("clean snapshot emits only aggregate counts", t => {
  const file = fixture(t, `INSERT INTO session VALUES ('private-session', 'private-project', NULL);
    INSERT INTO message VALUES ('private-message', 'private-session');
    INSERT INTO part VALUES ('private-part', 'private-message', 'private-session', 'private-data');`)
  assert.deepEqual(check(0, file), {
    sessions: 1, messages: 1, parts: 1, orphanMessages: 0, orphanParts: 0, mismatchedParts: 0,
    orphanSessions: 0, missingParents: 0, crossProjectParents: 0, cyclicSessions: 0,
  })
})

test("counts both orphan types and conflicting owners independently", t => {
  const file = fixture(t, `INSERT INTO session VALUES ('a', 'private-project', NULL), ('b', 'private-project', 'a');
    INSERT INTO message VALUES ('m', 'a'), ('n', 'missing');
    INSERT INTO part VALUES ('p', 'm', 'a', NULL), ('q', 'm', 'b', NULL), ('r', 'absent', 'b', NULL);`)
  assert.deepEqual(check(1, file), {
    sessions: 2, messages: 2, parts: 3, orphanMessages: 1, orphanParts: 1, mismatchedParts: 1,
    orphanSessions: 0, missingParents: 0, crossProjectParents: 0, cyclicSessions: 0,
  })
})

test("compares nullable owners even when the message is orphaned", t => {
  const file = fixture(t, `INSERT INTO message VALUES ('m', NULL);
    INSERT INTO part VALUES ('p', 'm', NULL, NULL), ('q', 'm', 'a', NULL);`)
  assert.deepEqual(check(1, file), {
    sessions: 0, messages: 1, parts: 2, orphanMessages: 1, orphanParts: 0, mismatchedParts: 1,
    orphanSessions: 0, missingParents: 0, crossProjectParents: 0, cyclicSessions: 0,
  })
})

test("missing and cross-project parents are advisory", t => {
  const file = fixture(t, `INSERT INTO project VALUES ('other');
    INSERT INTO session VALUES ('root', 'private-project', NULL), ('child', 'other', 'root'),
      ('a', 'other', 'private-missing'), ('b', 'other', 'private-missing');`)
  assert.deepEqual(check(0, file), {
    sessions: 4, messages: 0, parts: 0, orphanMessages: 0, orphanParts: 0, mismatchedParts: 0,
    orphanSessions: 0, missingParents: 2, crossProjectParents: 1, cyclicSessions: 0,
  })
})

test("cycles count each member once including self-links but not incoming tails", t => {
  const file = fixture(t, `INSERT INTO session VALUES
    ('tail', 'private-project', 'a'), ('a', 'private-project', 'b'),
    ('b', 'private-project', 'c'), ('c', 'private-project', 'a'),
    ('other', 'private-project', 'b'), ('private-self', 'private-project', 'private-self');`)
  assert.equal(check(0, file).cyclicSessions, 4)
})

test("cycles exclude a long chain leading into a pair", t => {
  const file = fixture(t, `WITH RECURSIVE chain(n) AS (
    VALUES (1) UNION ALL SELECT n + 1 FROM chain WHERE n < 20000
  ) INSERT INTO session SELECT n, 'private-project', CASE WHEN n = 20000 THEN 19999 ELSE n + 1 END FROM chain;`)
  assert.equal(check(0, file).cyclicSessions, 2)
})

test("missing projects fail independently of parent findings", t => {
  const file = fixture(t, `INSERT INTO session VALUES ('root', 'private-project', NULL),
    ('a', 'absent', 'root'), ('b', 'absent', 'missing'), ('c', 'absent', NULL);`)
  assert.deepEqual(check(1, file), {
    sessions: 4, messages: 0, parts: 0, orphanMessages: 0, orphanParts: 0, mismatchedParts: 0,
    orphanSessions: 3, missingParents: 1, crossProjectParents: 1, cyclicSessions: 0,
  })
})

for (const sql of [
  "DROP TABLE project",
  "DROP TABLE project; CREATE TABLE project(id INTEGER PRIMARY KEY)",
  "DROP TABLE project; CREATE TABLE project(id TEXT)",
  "INSERT INTO project VALUES (NULL)",
  "ALTER TABLE session DROP COLUMN project_id",
  "ALTER TABLE session DROP COLUMN parent_id",
  "ALTER TABLE session DROP COLUMN project_id; ALTER TABLE session ADD project_id INTEGER",
  "ALTER TABLE session DROP COLUMN parent_id; ALTER TABLE session ADD parent_id INTEGER",
  "DROP TABLE part",
  "ALTER TABLE session RENAME TO original; CREATE VIEW session AS SELECT * FROM original",
  "ALTER TABLE message DROP COLUMN session_id",
  "ALTER TABLE part DROP COLUMN message_id",
  "ALTER TABLE part DROP COLUMN session_id",
  "DROP TABLE message; CREATE TABLE message(id TEXT, session_id TEXT, PRIMARY KEY(id, session_id))",
  "DROP TABLE part; CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT)",
  "INSERT INTO session VALUES (NULL, 'private-project', NULL)",
]) {
  test(`refuses ${sql}`, t => check(2, fixture(t, sql)))
}

test("requires one absolute path to a standalone snapshot", t => {
  const file = fixture(t, "")
  check(2)
  check(2, file, file)
  check(2, file.slice(import.meta.dirname.length + 1))
  writeFileSync(file + "-wal", "")
  check(2, file)
})
