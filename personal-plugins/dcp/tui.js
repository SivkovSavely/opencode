import { Definition } from "./rpc.js"

export default {
  id: "dcp",
  setup(ctx) {
    let active = true
    const title = "Saved DCP snapshot"
    const alert = (message) => ctx.ui.dialog.alert({ title, message })

    async function run() {
      if (!active) return
      const route = ctx.ui.router.current()
      if (route.type !== "session" || !route.sessionID) return alert("Open a session first.")
      const sessionID = route.sessionID
      const location = { ...ctx.location }
      if (!location.directory) return alert("Session location unavailable.")
      function current() {
        if (!active) return false
        const now = ctx.ui.router.current()
        return now.type === "session" && now.sessionID === sessionID &&
          ctx.location?.directory === location.directory && ctx.location.workspaceID === location.workspaceID
      }

      async function read() {
        return ctx.client.rpc(Definition).get({ sessionID }, { location })
      }
      const snapshot = await read().catch(() => undefined)
      if (!current()) return
      if (snapshot?.sessionID !== sessionID) return alert("Saved snapshot unavailable.")
      if (snapshot.state === "missing") return alert("Saved snapshot missing.")
      if (snapshot.state === "invalid") return alert("Saved snapshot invalid.")
      if (snapshot.state !== "available") return alert("Saved snapshot unavailable.")

      const rows = [
        { title: "Summary and stats", detail: () => summary(snapshot) },
        ...snapshot.blocks.map((block) => ({
          title: clean(`Block #${block.blockId} (${block.status}) ${block.topic ?? block.batchTopic ?? ""}`),
          detail: () => fields(block, [
            "blockId", "status", "topic", "batchTopic", "summary", "mode", "runId", "startId", "endId",
            "active", "summaryPruned", "compressedTokens", "summaryTokens", "durationMs", "createdAt",
            "deactivatedAt", "deactivatedByBlockId", "includedBlockIds", "consumedBlockIds", "parentBlockIds",
            "directMessageCount", "directToolCount", "effectiveMessageCount", "effectiveToolCount",
          ]),
        })),
        ...(snapshot.operations ?? []).map((op) => ({
          title: clean(`Operation #${op.id} ${op.type} ${op.topic ?? ""}`),
          detail: () => [
            fields(op, ["id", "type", "topic", "timestamp", "blockIds", "consumedBlockIds", "newlyCoveredMessages", "existingBlocks"]),
            fields(op.savings, ["before", "after", "saved", "reductionPercent"]),
          ].filter(Boolean).join("\n"),
        })),
      ]
      const options = rows.map((row, value) => ({ title: row.title, value }))
      while (current()) {
        const index = await ctx.ui.dialog.select({ title, options })
        if (!current() || !Number.isInteger(index) || !rows[index]) return
        const pages = rows[index].detail().match(/.{1,200}/gsu)
        for (const [page, message] of pages.entries()) {
          const next = await ctx.ui.dialog.confirm({
            title: `Saved DCP ${page + 1}/${pages.length}: ${clean(rows[index].title, 30)}`,
            message,
            label: { confirm: page + 1 < pages.length ? "Next" : "Back to list", cancel: "Close" },
          })
          if (next !== true || !current()) return
        }
      }
    }

    ctx.keymap.layer(() => ({
      commands: [{ id: "dcp.snapshot", title: "Inspect saved DCP snapshot", group: "Session", palette: true,
        slash: { name: "dcp" }, run }],
    }))
    return () => { active = false }
  },
}

function clean(value, limit = 120) {
  const text = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim()
  return text.length > limit ? `${text.slice(0, limit)}...` : text
}

function fields(record, keys) {
  return keys.filter((key) => record?.[key] !== undefined).map((key) => {
    const label = key[0].toUpperCase() + key.slice(1).replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)
    return `${label}: ${clean(record[key], Infinity)}${key === "reductionPercent" ? "%" : ""}`
  }).join("\n")
}

function summary(snapshot) {
  const stats = snapshot.stats
  return [
    `Last updated: ${snapshot.lastUpdated ?? "unknown"}`,
    `Active summary tokens: ${stats.activeSummaryTokens ?? "unknown"}`,
    `Historical removed tokens (gross): ${stats.historicalRemovedTokens ?? "unknown"}`,
    `Pruned tools: ${stats.prunedToolCount ?? "unknown"}`,
    `Pruned messages: ${stats.prunedMessageCount ?? "unknown"}`,
    `Blocks: ${snapshot.blocks.length}`,
    `Operations: ${snapshot.operations?.length ?? "unknown"} (last 100 slots)`,
  ].map((line) => clean(line, Infinity)).join("\n")
}
