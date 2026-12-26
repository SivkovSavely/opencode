export function project(sessionID, input) {
  const invalid = { sessionID, state: "invalid" }
  if (!record(input) || !record(input.prune)) return invalid
  const messages = input.prune.messages
  if (messages !== undefined && !record(messages)) return invalid
  const raw = record(messages?.blocksById) ? messages.blocksById : undefined
  const active = idSet(messages?.activeBlockIds)
  const links = new Map()
  function linked(list, id) {
    if (!links.has(list)) links.set(list, idSet(list))
    return links.get(list)?.has(id)
  }

  const entries = Object.entries(raw ?? {})
  const blocks = entries.flatMap(([key, value]) => {
    const blockId = positive(Number(key))
    if (!blockId || String(blockId) !== key || !record(value)) return []
    const on = bool(value.active) ?? active?.has(blockId)
    const pruned = bool(value.summaryPruned)
    const parent = positive(value.deactivatedByBlockId)
    const parents = ids(value.parentBlockIds)
    const containers = (parent ? [parent] : parents ?? []).map((id) => raw[id]).filter(record)
    function status() {
      if (on) return pruned ? "pruned" : "active"
      if (value.deactivatedByUser === true) return "user-decompressed"
      if (containers.some((b) => linked(b.includedBlockIds, blockId))) return "nested"
      if (containers.some((b) => linked(b.consumedBlockIds, blockId))) return "superseded"
      if (pruned) return "pruned"
      return on === false ? "inactive" : "unknown"
    }
    return compact({
      blockId,
      status: status(),
      active: on,
      summaryPruned: pruned,
      topic: text(value.topic),
      batchTopic: text(value.batchTopic),
      summary: text(value.summary),
      mode: text(value.mode),
      runId: positive(value.runId),
      startId: text(value.startId),
      endId: text(value.endId),
      createdAt: count(value.createdAt),
      deactivatedAt: count(value.deactivatedAt),
      deactivatedByBlockId: parent,
      includedBlockIds: ids(value.includedBlockIds),
      consumedBlockIds: ids(value.consumedBlockIds),
      parentBlockIds: parents,
      directMessageCount: distinct(value.directMessageIds),
      directToolCount: distinct(value.directToolIds),
      effectiveMessageCount: distinct(value.effectiveMessageIds),
      effectiveToolCount: distinct(value.effectiveToolIds),
      compressedTokens: count(value.compressedTokens),
      summaryTokens: count(value.summaryTokens),
      durationMs: count(value.durationMs),
    })
  }).sort((a, b) => a.blockId - b.blockId)

  const complete = raw !== undefined && entries.length === blocks.length &&
    (messages.activeBlockIds === undefined || active !== undefined) &&
    (!active || active.size === blocks.filter((b) => b.active).length) &&
    blocks.every((b) => b.active !== undefined && (!active || active.has(b.blockId) === b.active) &&
      (!b.active || b.summaryPruned || b.summaryTokens !== undefined))
  const history = input.operations?.history
  return compact({
    sessionID,
    state: "available",
    lastUpdated: typeof input.lastUpdated === "string" && Number.isFinite(Date.parse(input.lastUpdated))
      ? input.lastUpdated : undefined,
    blocks,
    stats: compact({
      activeSummaryTokens: complete
        ? count(blocks.reduce((sum, b) => sum + (b.active && !b.summaryPruned ? b.summaryTokens : 0), 0))
        : undefined,
      historicalRemovedTokens: count(input.stats?.totalPruneTokens),
      prunedToolCount: record(input.prune.tools) ? Object.keys(input.prune.tools).length : undefined,
      prunedMessageCount: record(messages?.byMessageId) ? Object.keys(messages.byMessageId).length : undefined,
    }),
    operations: Array.isArray(history) ? history.slice(-100).flatMap(operation) : undefined,
  })
}

function operation(value) {
  if (!record(value) || !positive(value.id) || typeof value.type !== "string") return []
  const savings = value.savings
  return compact({
    id: value.id,
    type: value.type,
    timestamp: count(value.timestamp),
    topic: text(value.topic),
    blockIds: ids(value.blockIds),
    consumedBlockIds: ids(value.consumedBlockIds),
    newlyCoveredMessages: count(value.newlyCoveredMessages),
    existingBlocks: count(value.existingBlocks),
    savings: record(savings) ? compact({
      before: count(savings.before),
      after: count(savings.after),
      saved: Number.isSafeInteger(savings.saved) ? savings.saved : undefined,
      reductionPercent: Number.isFinite(savings.reductionPercent) ? savings.reductionPercent : undefined,
    }) : undefined,
  })
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined))
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function bool(value) {
  return typeof value === "boolean" ? value : undefined
}

function text(value) {
  return typeof value === "string" ? value : undefined
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function idSet(value) {
  if (Array.isArray(value) && value.every(positive)) return new Set(value)
}

function ids(value) {
  const set = idSet(value)
  if (set) return [...set]
}

function distinct(value) {
  if (Array.isArray(value) && value.every((id) => typeof id === "string")) return new Set(value).size
}
