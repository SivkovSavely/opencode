const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
    const app = ctx.GetService("App");
    const sessions = ctx.GetService("Sessions");
    const server = ctx.GetService("Server");
    const tabs = ctx.GetService("Tabs");
    const file = "bookmarks.json";
    let current;
    let busy = false;

    async function read() {
        const text = await app.ReadDataFileAsync(file);
        if (text == null) {
            const files = await app.ListDataDirAsync();
            if (files && !files.some((entry) => entry.name === file)) return [];
            throw new Error("Unreadable bookmarks");
        }
        const marks = JSON.parse(text);
        if (!Array.isArray(marks) || !marks.every((m) => [m?.serverId, m?.id, m?.directory]
            .every((v) => typeof v === "string" && v.length))) throw new Error("Invalid bookmarks");
        return marks;
    }

    async function root({ serverId, id, directory }) {
        const path = `/api/session/${server.EncodeUri(id)}`;
        const res = await server.RequestAsync("GET", path, null, { server: serverId, directory });
        const info = res.ok && res.json?.data;
        if (info?.id !== id || !info.time) throw new Error("Session unavailable");
        return info.parentID == null && info.time.archived == null ? info : null;
    }

    const panel = ctx.AddPanel({
        id: "main",
        title: "Bookmarks",
        icon: "status",
        launcher: true,
        onClose() { current = null; },
        render(view, props) {
            const session = props.active && props.sessionId && sessions.Routed();
            if (!session || session.id !== props.sessionId || !session.serverId || !session.directory || session.directory !== props.directory) {
                current = null;
                return ui.text("Select a session to browse this server's bookmarks.");
            }
            const { serverId, id, directory } = session;
            const scope = JSON.stringify([serverId, id, directory]);
            if (current?.scope !== scope) current = { scope };
            const state = current;
            const matches = (m) => m.serverId === serverId && m.id === id;

            function valid() {
                const routed = sessions.Routed();
                return current === state && routed && matches(routed) && routed.directory === directory;
            }

            async function revalidate(mark) {
                const info = await root(mark).catch(() => null);
                if (info || !valid()) return info;
                state.items = state.items.filter((item) => item.id !== mark.id);
                if (matches(mark)) {
                    state.eligible = false;
                    state.marked = false;
                }
                state.error = "Session unavailable. Refresh bookmarks.";
                return null;
            }

            async function run(action, target) {
                if (busy || !valid()) return;
                busy = true;
                state.error = null;
                panel.Refresh();
                try {
                    if (action === "open") {
                        if (!await revalidate(target) || !valid()) return;
                        if (!tabs.Open({ server: serverId, sessionId: target.id })) state.error = "Could not open session.";
                        return;
                    }
                    let marks = await read();
                    if (!valid()) return;
                    if (action !== "refresh") {
                        const mark = { serverId, id, directory };
                        if (!await revalidate(mark) || !valid()) return;
                        if (sessions.Routed().parentId != null) {
                            current = { scope, error: "Only unarchived root sessions can be bookmarked." };
                            return;
                        }
                        marks = marks.filter((m) => !matches(m));
                        if (action === "mark") marks.push(mark);
                        const result = await app.WriteDataFileAsync(file, JSON.stringify(marks));
                        if (!result?.ok) throw new Error("Write failed");
                        if (!valid()) return;
                    }
                    const items = [];
                    let unavailable = false;
                    for (const mark of marks) {
                        if (mark.serverId !== serverId) continue;
                        if (!valid()) return;
                        try {
                            const info = await root(mark);
                            if (info) items.push({ ...mark, title: info.title || mark.id });
                        } catch {
                            unavailable = true;
                        }
                    }
                    const marked = items.some(matches);
                    let eligible = marked;
                    if (!marks.some(matches) && session.parentId == null && valid()) {
                        try {
                            eligible = !!(await root({ serverId, id, directory }));
                        } catch {
                            unavailable = true;
                        }
                    }
                    if (valid()) current = { scope, items, marked, eligible, unavailable };
                } catch {
                    state.error = action === "open" ? "Could not open session." : "Could not read or save bookmarks. Try refreshing.";
                } finally {
                    busy = false;
                    panel.Refresh();
                }
            }

            const rows = [ui.button({ key: "refresh", text: busy ? "Working..." : "Refresh bookmarks", disabled: busy, onPress: () => run("refresh") })];
            if (state.error) rows.push(ui.text(state.error));
            if (state.items) {
                if (state.eligible && session.parentId == null) rows.push(ui.button({
                    key: "mark", text: state.marked ? "Remove bookmark" : "Bookmark this session", disabled: busy,
                    onPress: () => run(state.marked ? "unmark" : "mark"),
                }));
                if (state.unavailable) rows.push(ui.text("Some sessions could not be loaded."));
                if (!state.items.length) rows.push(ui.text("No visible bookmarks on this server."));
                for (const item of state.items) rows.push(ui.button({
                    key: `open-${item.id}`, text: `${item.title} (${item.directory})`, disabled: busy,
                    onPress: () => run("open", item),
                }));
            }
            return ui.col({ scrollY: true, pad: 12, gap: 8 }, rows);
        },
    });
    sessions.RoutedChanged.Connect(() => {
        current = null;
        panel.Refresh();
    });
});
