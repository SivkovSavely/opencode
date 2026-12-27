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
        title: "Retry Now",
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
            const options = { server: serverId, directory };
            const scope = JSON.stringify([serverId, directory, id]);
            if (current?.scope !== scope) current = { scope, text: "Refresh to check for a retry delay." };
            const state = current;

            function valid(expected) {
                if (current !== expected) return false;
                const route = sessions.Routed();
                if (route?.id === id && route.serverId === serverId && route.directory === directory &&
                    layout.PanelState("main", id) === "visible") return true;
                invalidate();
                return false;
            }

            async function latest() {
                const path = `/api/session/${server.EncodeUri(id)}/message?limit=1&order=desc`;
                const res = await server.RequestAsync("GET", path, null, options);
                if (!res.ok || !Array.isArray(res.json?.data)) throw new Error("Messages unavailable");
                const message = res.json.data[0];
                if (message?.type !== "assistant" || !message.id || !message.retry) return;
                const { attempt, at } = message.retry;
                if (!Number.isSafeInteger(attempt) || attempt < 1 || !Number.isSafeInteger(at) || at < 0) return;
                return { id: message.id, attempt, at };
            }

            async function run(release) {
                if (state.busy || (release && !state.retry) || !valid(state)) return;
                const pending = { scope, busy: true, text: "Checking retry..." };
                current = pending;
                panel.Refresh();
                function finish(text, retry) {
                    if (!valid(pending)) return;
                    current = { scope, text, retry };
                    panel.Refresh();
                }
                try {
                    const retry = await latest();
                    if (!valid(pending)) return;
                    if (!retry) return finish("No retry delay reported.");
                    if (!release) return finish(`Retry attempt ${retry.attempt}`, retry);
                    if (!same(state.retry, retry)) return finish("Retry changed. Refresh to check again.");
                    const input = { sessionID: id, attempt: retry.attempt, at: retry.at };
                    const res = await server.RpcAsync("retry-now", "release", input, options);
                    if (!valid(pending)) return;
                    const accepted = res.ok ? res.json?.output?.accepted : undefined;
                    if (typeof accepted !== "boolean") return finish("Release unconfirmed. Refresh to check again.");
                    if (!same(retry, await latest())) return finish("Retry changed. Refresh to check again.");
                    finish(accepted ? "Retry delay released." : "Retry delay no longer active.");
                } catch {
                    finish("Retry status unavailable. Refresh to check again.");
                }
            }

            return ui.col({ pad: 16, gap: 12 }, [
                ui.text(state.text),
                ui.button({ key: "refresh", text: "Refresh", disabled: !!state.busy, onPress: () => run(false) }),
                ui.button({ key: "release", text: "Retry now", disabled: !state.retry, onPress: () => run(true) }),
            ]);
        },
    });
    sessions.RoutedChanged.Connect(invalidate);
    ctx.GetService("Tabs").Changed.Connect(invalidate);
});

function same(a, b) {
    return a.id === b?.id && a.attempt === b.attempt && a.at === b.at;
}
