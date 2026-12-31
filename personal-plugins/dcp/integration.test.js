import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { Definition } from "./rpc.js"
import plugin from "./server.js"

const sessionID = "ses_synthetic"
const location = { directory: "/synthetic", workspaceID: "wrk_fixture" }

test("DCP get accepts only a session ID over JSON", () => {
  const contract = JSON.parse(JSON.stringify(Definition))
  assert.equal(contract.id, "dcp")
  const input = contract.methods.get.input
  assert.deepEqual(input.required, ["sessionID"])
  assert.deepEqual(Object.keys(input.properties), ["sessionID"])
  assert.equal(input.additionalProperties, false)
  const pattern = new RegExp(input.properties.sessionID.pattern)
  assert.match(sessionID, pattern)
  assert.doesNotMatch("ses_../other", pattern)
})

test("DCP get distinguishes missing and projected snapshots and refuses a post-read workspace change", {
  skip: process.platform !== "linux",
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dcp-integration-"))
  const previous = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME }
  const data = path.join(root, "data")
  try {
    process.env.HOME = root
    process.env.XDG_DATA_HOME = data
    const dir = path.join(data, "opencode/storage/plugin/dcp")
    await mkdir(dir, { recursive: true })
    const calls = []
    const locations = []
    let get
    const cleanup = await plugin.setup({
      location,
      session: {
        async get(input) {
          calls.push(input)
          return { id: sessionID, location: locations.shift() ?? location }
        },
      },
      rpc: {
        async register(contract, handlers) {
          assert.equal(contract, Definition)
          get = handlers.get
          return { dispose() {} }
        },
      },
    })
    try {
      assert.deepEqual(await get({ sessionID }), { sessionID, state: "missing" })
      const blocksById = { 1: { active: true, summary: "synthetic", summaryTokens: 7, private: "omit" } }
      const saved = { prune: { messages: { blocksById, activeBlockIds: [1] } }, stats: { totalPruneTokens: 23 } }
      await writeFile(path.join(dir, `${sessionID}.json`), JSON.stringify(saved))
      assert.deepEqual(await get({ sessionID }), {
        sessionID,
        state: "available",
        blocks: [{ blockId: 1, active: true, status: "active", summary: "synthetic", summaryTokens: 7 }],
        stats: { activeSummaryTokens: 7, historicalRemovedTokens: 23 },
      })
      calls.length = 0
      locations.push(location, { ...location, workspaceID: "wrk_changed" })
      assert.deepEqual(await get({ sessionID }), { sessionID, state: "unavailable" })
      assert.deepEqual(calls, [{ sessionID }, { sessionID }])
    } finally {
      await cleanup()
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
})
