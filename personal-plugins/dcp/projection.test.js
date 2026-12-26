import assert from "node:assert/strict"
import { test } from "node:test"
import { project } from "./projection.js"

const sessionID = "ses_fixture"

test("invalid envelopes differ from available snapshots with missing or empty data", () => {
  for (const input of [null, {}, { prune: [] }, { prune: { messages: null } }]) {
    assert.deepEqual(project(sessionID, input), { sessionID, state: "invalid" })
  }
  const empty = { sessionID, state: "available", blocks: [], stats: {} }
  assert.deepEqual(project(sessionID, { prune: {}, lastUpdated: "bad" }), empty)
  assert.deepEqual(project(sessionID, { prune: { messages: { blocksById: {} } }, operations: { history: [] } }), {
    ...empty, stats: { activeSummaryTokens: 0 }, operations: [],
  })
})

test("shared parents: user overrides inclusion, inclusion overrides consumption, explicit parent wins", () => {
  const blocksById = {
    2: { parentBlockIds: [9, 10], deactivatedByUser: true },
    3: { parentBlockIds: [9, 10] },
    4: { parentBlockIds: [10], deactivatedByBlockId: 9 },
    5: { active: false },
    6: {},
    9: { consumedBlockIds: [2, 3, 4], active: true, summaryPruned: true },
    10: { includedBlockIds: [2, 3, 4], active: true },
  }
  const result = project(sessionID, { prune: { messages: { blocksById } } })
  assert.deepEqual(result.blocks.map((b) => b.status), [
    "user-decompressed", "nested", "superseded", "inactive", "unknown", "pruned", "active",
  ])
})

test("only saved display fields and unique counts survive; pruned summaries do not contribute", () => {
  const lastUpdated = "2026-01-01T00:00:00Z"
  const blocksById = {
    1: { summary: "literal", summaryTokens: 7, directToolIds: ["a", "a"], directMessageIds: [1], extra: true },
    2: { summaryPruned: true },
    3: { summaryTokens: 12 },
  }
  const input = { lastUpdated, stats: { totalPruneTokens: 20 }, prune: {
    tools: {}, messages: { blocksById, activeBlockIds: [1, 2, 1], byMessageId: { a: {} } },
  } }
  const before = structuredClone(input)
  const result = project(sessionID, input)
  assert.deepEqual(input, before)
  assert.equal(result.lastUpdated, lastUpdated)
  assert.deepEqual(result.stats, { activeSummaryTokens: 7, historicalRemovedTokens: 20, prunedToolCount: 0, prunedMessageCount: 1 })
  assert.deepEqual(result.blocks[0], { blockId: 1, active: true, status: "active", summary: "literal", summaryTokens: 7, directToolCount: 1 })
})

test("explicit activity survives disagreement but incomplete or unsafe totals stay absent", () => {
  const block = { active: true, summaryTokens: 1 }
  for (const messages of [
    { blocksById: { 1: block }, activeBlockIds: [] },
    { blocksById: { 1: block }, activeBlockIds: [2] },
    { blocksById: { 1: block }, activeBlockIds: [0] },
    { blocksById: { 1: block, "02": {} } },
    { blocksById: { 1: block, 2: {} } },
    { blocksById: { 1: block, 2: { active: true } } },
    { blocksById: { 1: block, 2: { active: true, summaryTokens: Number.MAX_SAFE_INTEGER } } },
  ]) {
    const result = project(sessionID, { prune: { messages } })
    assert.equal(result.blocks[0].active, true)
    assert.deepEqual(result.stats, {})
  }
})

test("history takes 100 slots before filtering and preserves signed savings", () => {
  const savings = { before: 0, after: 2, saved: -2, reductionPercent: -0.5 }
  const history = [{ id: 1, type: "old" }, { id: 2, type: "compress", savings, blockIds: [3, 3] },
    ...Array(98).fill(null), { id: 3, type: "restore", timestamp: -1 }]
  assert.deepEqual(project(sessionID, { prune: {}, operations: { history } }).operations, [
    { id: 2, type: "compress", savings, blockIds: [3] }, { id: 3, type: "restore" },
  ])
})
