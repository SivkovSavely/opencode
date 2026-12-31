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
        title: "Tool Inspector",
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
            if (current?.scope !== scope) current = { scope, phase: "idle" };
            const state = current;

            function valid(expected) {
                if (current !== expected) return false;
                const routed = sessions.Routed();
                if (routed?.id === id && routed.serverId === serverId && routed.directory === directory &&
                    layout.PanelState("main", id) === "visible") return true;
                invalidate();
                return false;
            }

            async function load() {
                if (!valid(state) || state.phase === "loading") return;
                const pending = { scope, phase: "loading" };
                current = pending;
                panel.Refresh();
                try {
                    const path = `/api/session/${server.EncodeUri(id)}/message?limit=20&order=desc`;
                    const res = await server.RequestAsync("GET", path, null, { server: serverId, directory });
                    if (!valid(pending)) return;
                    const messages = res.ok && res.json?.data;
                    if (!Array.isArray(messages)) throw new Error("Unavailable");
                    const calls = [];
                    for (const message of messages) {
                        if (message.type !== "assistant") continue;
                        for (const part of message.content) {
                            if (part.type === "tool") calls.push(part);
                        }
                    }
                    current = { scope, phase: "ready", calls };
                } catch {
                    if (!valid(pending)) return;
                    current = { scope, phase: "failed" };
                }
                panel.Refresh();
            }

            function disclose(selected, request, response) {
                if (!valid(state)) return;
                current = { ...state, selected, request, response };
                panel.Refresh();
            }

            const rows = [
                ui.button({ key: "load", text: "Load latest 20 messages", disabled: state.phase === "loading", onPress: load }),
                ui.button({ key: "clear", text: "Clear snapshot", disabled: state.phase === "idle", onPress: invalidate }),
                ui.text("Revealed data can remain visible after rearranging panels. Clear the snapshot before switching panels."),
            ];
            if (state.phase === "failed") rows.push(ui.text("Messages unavailable"));
            if (state.phase === "ready" && !state.calls.length) rows.push(ui.text("No tool calls in this snapshot"));
            for (const [index, call] of (state.calls || []).entries()) {
                const open = state.selected === index;
                const { status, input, content, error } = call.state;
                rows.push(ui.button({
                    key: `call-${index}`,
                    text: `${open ? "Hide both" : "Reveal both"}: ${index + 1}. ${call.name} (${status})`,
                    onPress: () => disclose(open ? null : index, !open, !open),
                }));
                if (!open) continue;
                rows.push(ui.button({
                    key: `request-${index}`,
                    text: `${state.request ? "Collapse" : "Expand"} request${status === "streaming" ? " (partial)" : ""}`,
                    onPress: () => disclose(index, !state.request, state.response),
                }));
                if (state.request) rows.push(ui.text(JSON.stringify(input, null, 2) ?? "Unavailable"));
                rows.push(ui.button({
                    key: `response-${index}`,
                    text: `${state.response ? "Collapse" : "Expand"} response`,
                    onPress: () => disclose(index, state.request, !state.response),
                }));
                if (state.response) {
                    rows.push(ui.text(content === undefined && error === undefined ? "Unavailable" : JSON.stringify({ content, error }, null, 2)));
                }
            }
            return ui.col({ scrollY: true, scrollX: true, pad: 12, gap: 8 }, rows);
        },
    });
    sessions.RoutedChanged.Connect(invalidate);
    ctx.GetService("Tabs").Changed.Connect(invalidate);
});
