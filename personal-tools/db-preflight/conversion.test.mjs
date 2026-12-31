import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"

function run(t, sql, status) {
  const dir = mkdtempSync(join(tmpdir(), "conversion-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, "private.db")
  const db = new DatabaseSync(file)
  try {
    db.exec(`CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER DEFAULT 0);
      CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
      INSERT INTO message(id,session_id,data) VALUES ('private-user','s','{"role":"user"}'),('a','s','{"role":"assistant"}');
      ${sql}`)
  } finally {
    db.close()
  }
  const before = readFileSync(file)
  const result = spawnSync(process.execPath, ["--no-warnings", "conversion.mjs", file], { encoding: "utf8", cwd: import.meta.dirname })
  assert.doesNotMatch(result.stderr + result.stdout, /private/)
  assert.equal(result.status, status, result.stderr)
  assert.deepEqual(readFileSync(file), before)
  assert.deepEqual(readdirSync(dir), ["private.db"])
  return result.stdout
}

test("counts owned user markers per part without flagging assistant metadata", t => {
  const out = run(t, `INSERT INTO part VALUES
    ('1','private-user','s','{"type":"text","ignored":true}'),
    ('2','private-user','s','{"type":"text","ignored":1}'),
    ('3','private-user','s','{"type":"subtask"}'),
    ('4','private-user','s','{"type":"subtask"}'),
    ('5','private-user','s','{"type":"compaction"}'),
    ('6','private-user','other','{"type":"compaction"}');
    INSERT INTO part SELECT value,'a','s',json_object('type',value) FROM
      json_each('["text","reasoning","tool","step-start","step-finish","snapshot","patch"]');`, 0)
  assert.deepEqual(JSON.parse(out), {
    malformedMessages: 0, malformedParts: 0, unknownRoles: 0, ignoredUserText: 1,
    userFilePlaceholders: 0, subtaskCandidates: 2, compactionCandidates: 1, unsupportedAssistantParts: 0,
    omittedSubtaskUsers: 0, pairedAssistantTaskMessages: 0,
    missingCompactionSummaries: 1, failedCompactionSummaries: 0, incompleteCompactionSummaries: 0,
  })
})

test("counts distinct omissions and task replies even for retained parents, within session", t => {
  const out = run(t, `INSERT INTO message(id,session_id,data) VALUES
    ('mixed','s','{"role":"user"}'),
    ('b','s','{"role":"assistant","parentID":"private-user"}'),
    ('c','s','{"role":"assistant","parentID":"mixed"}'),
    ('d','other','{"role":"assistant","parentID":"mixed"}'),
    ('e','s','{"role":"assistant","parentID":"mixed"}');
    INSERT INTO part VALUES
    ('1','b','s','{"type":"tool","tool":"task"}'),
    ('2','b','s','{"type":"tool","tool":"task"}'),
    ('3','c','s','{"type":"tool","tool":"task"}'),
    ('4','d','other','{"type":"tool","tool":"task"}'),
    ('5','e','other','{"type":"tool","tool":"task"}'),
    ('6','e','s','{"type":"tool","tool":"read"}'),
    ('7','mixed','s','{"type":"text","synthetic":true}'),
    ('8','mixed','s','{"type":"subtask"}'),
    ('9','private-user','s','{"type":"subtask"}'),
    ('10','private-user','s','{"type":"subtask"}'),
    ('11','private-user','s','{"type":"text","ignored":true}'),
    ('12','private-user','other','{"type":"file"}');`, 0)
  const counts = JSON.parse(out)
  assert.equal(counts.subtaskCandidates, 3)
  assert.equal(counts.omittedSubtaskUsers, 1)
  assert.equal(counts.pairedAssistantTaskMessages, 2)
})

test("counts the first same-session summary per compaction user by creation time then locale ID", t => {
  const out = run(t, `INSERT INTO message VALUES
    ('u','s','{"role":"user"}',0),('v','s','{"role":"user"}',0),('w','s','{"role":"user"}',0),
    ('b','s','{"role":"assistant","parentID":"private-user","summary":true,"time":{"completed":1}}',3),
    ('z','s','{"role":"assistant","parentID":"private-user","summary":true,"error":"private"}',2),
    ('Z','s','{"role":"assistant","parentID":"u","summary":true,"time":{"completed":1}}',1),
    ('c','s','{"role":"assistant","parentID":"u","summary":true,"time":{}}',1),
    ('d','other','{"role":"assistant","parentID":"v","summary":true,"time":{"completed":1}}',1),
    ('e','s','{"role":"assistant","parentID":"v","summary":1}',1),
    ('f','s','{"role":"assistant","parentID":"w","summary":true,"time":{"completed":0}}',1);
    INSERT INTO part SELECT key,value,'s','{"type":"compaction"}' FROM
      json_each('["private-user","private-user","u","v","w"]');`, 0)
  const counts = JSON.parse(out)
  assert.equal(counts.compactionCandidates, 5)
  assert.equal(counts.missingCompactionSummaries, 1)
  assert.equal(counts.failedCompactionSummaries, 1)
  assert.equal(counts.incompleteCompactionSummaries, 1)
})

test("counts only owned user files without a literal data: prefix as advisory placeholders", t => {
  const out = run(t, `INSERT INTO part VALUES
    ('1','private-user','s','{"type":"file","url":"file:///private","filename":"private.txt"}'),
    ('2','private-user','s','{"type":"file","url":"DATA:,private"}'),
    ('3','private-user','s','{"type":"file","url":""}'),
    ('4','private-user','s','{"type":"file","url":"data:,private"}'),
    ('5','private-user','s','{"type":"file","url":"data:private"}'),
    ('6','private-user','s','{"type":"file"}'),
    ('7','private-user','s','{"type":"file","url":42}'),
    ('8','private-user','other','{"type":"file","url":"private"}'),
    ('9','missing','s','{"type":"file","url":"private"}');`, 0)
  assert.equal(JSON.parse(out).userFilePlaceholders, 3)
})

test("separates malformed rows including orphans from unknown roles and unsupported parts", t => {
  const out = run(t, `INSERT INTO message(id,session_id,data) VALUES ('b','s','private'),('c','s','null'),('d','s','{"role":"private"}');
    INSERT INTO part VALUES ('1','a','s','private'),('2','missing','s','{'),
      ('3','a','s','{"type":"file","url":"private"}'),('4','d','s','{"type":"subtask"}');`, 1)
  assert.deepEqual(JSON.parse(out), {
    malformedMessages: 1, malformedParts: 2, unknownRoles: 2, ignoredUserText: 0,
    userFilePlaceholders: 0, subtaskCandidates: 0, compactionCandidates: 0, unsupportedAssistantParts: 1,
    omittedSubtaskUsers: 0, pairedAssistantTaskMessages: 0,
    missingCompactionSummaries: 0, failedCompactionSummaries: 0, incompleteCompactionSummaries: 0,
  })
})

test("refuses missing data column without a partial report", t => {
  assert.equal(run(t, "ALTER TABLE part DROP COLUMN data", 2), "")
})
