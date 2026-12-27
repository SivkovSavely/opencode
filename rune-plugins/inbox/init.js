const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
    const sessions = ctx.GetService("Sessions");
    const server = ctx.GetService("Server");
    const layout = ctx.GetService("Layout");
    let current;

    function invalidate() {
        if (!current) return;
        current = null;
        panel.Refresh();
    }

    const panel = ctx.AddPanel({
        id: "main",
        title: "Pending Inbox",
        icon: "status",
        launcher: true,
        onFocus: invalidate,
        onClose() {
            current = null;
        },
        render(view, props) {
            const session = props.active && props.sessionId && sessions.Routed();
            if (!session || session.id !== props.sessionId || !session.serverId || !session.directory || session.directory !== props.directory) {
                current = null;
                return ui.text("Session unavailable");
            }
            const { id, serverId, directory } = session;
            const scope = JSON.stringify([serverId, directory, id]);
            if (current?.scope !== scope) current = { scope, text: "Refresh to inspect pending items." };
            const state = current;

            function valid(expected) {
                if (current !== expected) return false;
                const route = sessions.Routed();
                if (route?.id === id && route.serverId === serverId && route.directory === directory &&
                    layout.PanelState("main", id) === "visible") return true;
                invalidate();
                return false;
            }

            async function refresh() {
                if (state.busy || !valid(state)) return;
                const pending = { scope, busy: true, text: "Checking inbox..." };
                current = pending;
                panel.Refresh();
                try {
                    const path = `/api/session/${server.EncodeUri(id)}/inbox`;
                    const res = await server.RequestAsync("GET", path, null, { server: serverId, directory });
                    if (!valid(pending)) return;
                    const data = res.json?.data;
                    if (!res.ok || !Array.isArray(data) || data.some(row => row?.sessionID !== id)) {
                        throw new Error("Invalid inbox");
                    }
                    const rows = data.map(preview);
                    current = { scope, rows, text: rows.length ? `${rows.length} pending, oldest first` : "No pending items." };
                } catch {
                    if (!valid(pending)) return;
                    current = { scope, text: "Inbox unavailable. Refresh to try again." };
                }
                panel.Refresh();
            }

            return ui.col({ scrollY: true, pad: 16, gap: 12 }, [
                ui.text(state.text),
                ui.button({ key: "refresh", text: "Refresh", disabled: !!state.busy, onPress: refresh }),
                ...(state.rows || []).map(text => ui.text(text)),
            ]);
        },
    });
    sessions.RoutedChanged.Connect(invalidate);
    ctx.GetService("Tabs").Changed.Connect(invalidate);
});

function preview(row) {
    const delivery = ["queue", "steer"].includes(row.delivery) ? row.delivery : "unknown";
    const type = ["user", "synthetic", "compaction", "move"].includes(row.type) ? row.type : "unknown";
    const label = `[${delivery}] ${type}`;
    if (type !== "user" && type !== "synthetic") return label;
    const raw = row.payload?.text;
    if (typeof raw !== "string") return label;
    const prefix = raw.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "");
    const text = prefix.replace(/[\s\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
    if (!text) return label;
    const chars = Array.from(text);
    return `${label}: ${chars.length > 100 || raw.length > 512 ? chars.slice(0, 97).join("") + "..." : text}`;
}
