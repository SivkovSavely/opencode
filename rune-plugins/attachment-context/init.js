const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
    const sessions = ctx.GetService("Sessions");
    const server = ctx.GetService("Server");
    const layout = ctx.GetService("Layout");
    let current;
    let busy = false;

    function invalidate() {
        current = null;
        panel.Refresh();
    }

    const panel = ctx.AddPanel({
        id: "main",
        title: "Attachment Context",
        icon: "status",
        launcher: true,
        onFocus: invalidate,
        onClose() { current = null; },
        render(view, props) {
            const session = props.active && props.sessionId && sessions.Routed();
            if (!session || session.id !== props.sessionId || !session.serverId || !session.directory || session.directory !== props.directory) {
                current = null;
                return ui.text("Select a session to manage sent attachments.");
            }
            const { id, serverId, directory } = session;
            const options = { server: serverId, directory };
            const scope = JSON.stringify([serverId, directory, id]);
            if (current?.scope !== scope) current = { scope };
            const state = current;

            function valid() {
                if (current !== state) return false;
                const routed = sessions.Routed();
                if (routed?.id === id && routed.serverId === serverId && routed.directory === directory &&
                    layout.PanelState("main", id) === "visible") return true;
                invalidate();
                return false;
            }

            async function rpc(method, input) {
                if (!valid()) throw new Error("Inactive");
                const res = await server.RpcAsync("experimental.attachmentContext", method, { sessionID: id, ...input }, options);
                if (!valid() || !res.ok || !res.json?.output) throw new Error("Unavailable");
                return res.json.output;
            }

            async function discover() {
                const path = `/api/session/${server.EncodeUri(id)}/message?type=user&limit=20&order=desc`;
                const res = await server.RequestAsync("GET", path, null, options);
                if (!res.ok || !Array.isArray(res.json?.data)) throw new Error("Unavailable");
                return res.json.data.filter((m) => m.type === "user" && m.id && m.files?.length).map((m) => ({
                    messageID: m.id,
                    names: m.files.map((file) => file.name?.split(/[\\/]/).pop() || "Attachment"),
                }));
            }

            async function load() {
                const items = [];
                for (const { messageID, names } of await discover()) {
                    const { attachments } = await rpc("list", { messageID });
                    if (!Array.isArray(attachments) || attachments.length !== names.length) throw new Error("Changed");
                    attachments.forEach(({ ordinal, identity, excluded }, index) => {
                        if (ordinal !== index || typeof identity !== "string" || !identity || typeof excluded !== "boolean") throw new Error("Invalid attachment");
                        items.push({ messageID, ordinal, identity, excluded, name: names[index] });
                    });
                }
                return items;
            }

            async function toggle(item) {
                const { messageID, ordinal, identity } = item;
                const { attachments } = await rpc("list", { messageID });
                const latest = attachments[ordinal];
                if (latest?.ordinal !== ordinal || latest.identity !== identity || latest.excluded !== item.excluded) throw new Error("Changed");
                const excluded = !item.excluded;
                const saved = await rpc("set", { messageID, ordinal, identity, excluded });
                if (saved.ordinal !== ordinal || saved.identity !== identity || saved.excluded !== excluded) throw new Error("Unconfirmed");
                return state.items.map((row) => row === item ? { ...row, excluded } : row);
            }

            async function run(item) {
                if (busy || !valid()) return;
                busy = true;
                panel.Refresh();
                try {
                    const items = item ? await toggle(item) : await load();
                    if (valid()) current = { scope, items };
                } catch {
                    if (valid()) current = { scope, error: item ? "Change not confirmed. Refresh to check the current state." : "Attachments unavailable. Refresh to try again." };
                } finally {
                    busy = false;
                    panel.Refresh();
                }
            }

            const rows = [
                ui.text("Changes affect future model context, not chat history."),
                ui.button({ key: "refresh", text: busy ? "Working..." : "Refresh latest 20 sent messages", disabled: busy, onPress: () => run() }),
            ];
            if (state.error) rows.push(ui.text(state.error));
            if (state.items?.length === 0) rows.push(ui.text("No attachments in these messages."));
            for (const item of state.items ?? []) {
                rows.push(ui.text(`${item.messageID} | #${item.ordinal + 1} ${item.name}`));
                rows.push(ui.button({
                    key: `${item.messageID}-${item.ordinal}`,
                    text: item.excluded ? "Restore to context" : "Exclude from context",
                    disabled: busy,
                    onPress: () => run(item),
                }));
            }
            return ui.col({ scrollY: true, pad: 12, gap: 8 }, rows);
        },
    });
    sessions.RoutedChanged.Connect(invalidate);
});
