const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

function count(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : "unknown";
}

function summary(snapshot, id) {
    if (snapshot?.sessionID !== id) return ["Unavailable"];
    if (snapshot.state === "missing") return ["No saved snapshot"];
    if (snapshot.state === "invalid") return ["Invalid snapshot"];
    const stats = snapshot.stats;
    if (snapshot.state !== "available" || !stats || typeof stats !== "object" || Array.isArray(stats)) {
        return ["Unavailable"];
    }
    return [
        `Active summary tokens: ${count(stats.activeSummaryTokens)}`,
        `Historical removed tokens (gross): ${count(stats.historicalRemovedTokens)}`,
        `Pruned tools: ${count(stats.prunedToolCount)}`,
        `Pruned messages: ${count(stats.prunedMessageCount)}`,
    ];
}

module.exports = plugin.defineWindow((ctx) => {
    const sessions = ctx.GetService("Sessions");
    const server = ctx.GetService("Server");
    let current;
    const panel = ctx.AddPanel({
        id: "main",
        title: "DCP Context",
        description: "Saved DCP stats and session token usage",
        icon: "status",
        launcher: true,
        onClose() {
            current = null;
        },
        render(view, props) {
            const session = props.sessionId ? sessions.Get(props.sessionId) : null;
            if (!session || session.id !== props.sessionId) {
                current = null;
                return ui.text("Session unavailable");
            }
            const { id, serverId, directory, usage } = session;
            const scoped = props.active && serverId && directory && directory === props.directory;
            if (!scoped) current = null;
            else if (current?.id !== id || current.serverId !== serverId || current.directory !== directory || (current.hadUsage && !usage)) {
                current = { id, serverId, directory, rows: ["Not loaded"] };
            }
            if (current) current.hadUsage = Boolean(usage);
            const state = current;

            async function refresh() {
                if (!state || state !== current || state.loading) return;
                state.loading = true;
                state.rows = ["Loading..."];
                panel.Refresh();
                try {
                    const response = await server.RpcAsync("dcp", "get", { sessionID: id }, { server: serverId, directory });
                    if (state !== current) return;
                    state.rows = summary(response.ok ? response.json?.output : null, id);
                } catch {
                    state.rows = ["Unavailable"];
                }
                state.loading = false;
                if (state === current) panel.Refresh();
            }

            return ui.col({ pad: 16, gap: 12 }, [
                ui.text("Saved DCP stats"),
                ...(state?.rows ?? ["Unavailable"]).map((row) => ui.text(row)),
                ui.button({ key: "dcp-refresh", text: "Refresh", disabled: !state || state.loading, onPress: refresh }),
                usage
                    ? ui.col({ gap: 6 }, [
                          ui.text("Live session: last reported step (tokens)"),
                          ui.text(`Input: ${usage.input}`),
                          ui.text(`Output: ${usage.output}`),
                          ui.text(`Reasoning: ${usage.reasoning}`),
                          ui.text(`Cache read: ${usage.cacheRead}`),
                          ui.text(`Cache write: ${usage.cacheWrite}`),
                      ])
                    : ui.text("No token usage reported"),
            ]);
        },
    });
});
