import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import { readSnapshot } from "./reader.js"

const sessionID = "ses_A-0_"
const valid = JSON.stringify({ prune: { tools: { secret: true } } })
const available = { sessionID, state: "available", blocks: [], stats: { prunedToolCount: 1 } }
const invalid = { sessionID, state: "invalid" }

async function fixture(t) {
  const root = await mkdtemp("/tmp/dcp-reader-")
  const env = process.env
  process.env = { ...env, HOME: root, XDG_DATA_HOME: path.join(root, "data") }
  t.after(() => {
    process.env = env
    return rm(root, { recursive: true, force: true })
  })
  const dir = path.join(process.env.XDG_DATA_HOME, "opencode/storage/plugin/dcp")
  await mkdir(dir, { recursive: true })
  return path.join(dir, `${sessionID}.json`)
}

test("rejects malformed IDs before resolving an unavailable home", async (t) => {
  await fixture(t)
  process.env.XDG_DATA_HOME = "relative"
  for (const id of [null, [sessionID], "ses_", "bad", "ses_a/../b", "ses_a.json", "ses_" + "x".repeat(125)]) {
    assert.deepEqual(await readSnapshot(id), { sessionID: id, state: "invalid" })
  }
  assert.deepEqual(await readSnapshot(sessionID), { sessionID, state: "unavailable" })
})

test("distinguishes missing, malformed and projected saved data", async (t) => {
  const file = await fixture(t)
  assert.deepEqual(await readSnapshot(sessionID), { sessionID, state: "missing" })
  for (const data of ["{", "{}"]) {
    await writeFile(file, data)
    assert.deepEqual(await readSnapshot(sessionID), invalid)
  }
  await writeFile(file, valid)
  assert.deepEqual(await readSnapshot(sessionID), available)
})

test("accepts Unicode including U+FFFD but rejects malformed UTF-8 inside a JSON string", async (t) => {
  const file = await fixture(t)
  await writeFile(file, valid.replace("secret", "\u96ea\ufffd"))
  assert.deepEqual(await readSnapshot(sessionID), available)
  const bytes = Buffer.from(valid)
  bytes[bytes.indexOf("secret")] = 0xff
  await writeFile(file, bytes)
  assert.deepEqual(await readSnapshot(sessionID), invalid)
})

test("accepts exactly 8 MiB but rejects one extra byte of valid JSON", async (t) => {
  const file = await fixture(t)
  await writeFile(file, valid.padEnd(8 * 1024 * 1024))
  assert.deepEqual(await readSnapshot(sessionID), available)
  await appendFile(file, " ")
  assert.deepEqual(await readSnapshot(sessionID), invalid)
})

test("rejects directories and symlinks at the file or an ancestor", async (t) => {
  const file = await fixture(t)
  await mkdir(file)
  assert.deepEqual(await readSnapshot(sessionID), invalid)
  await rm(file, { recursive: true })
  await writeFile(file + ".target", valid)
  await symlink(file + ".target", file)
  assert.deepEqual(await readSnapshot(sessionID), invalid)
  await rm(file)
  await writeFile(file, valid)
  const link = path.join(process.env.HOME, "alias")
  await symlink(process.env.XDG_DATA_HOME, link)
  process.env.XDG_DATA_HOME = link
  assert.deepEqual(await readSnapshot(sessionID), invalid)
})
