const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
    const server = ctx.GetService("Server");
    const servers = ctx.GetService("Servers");
    const tabs = ctx.GetService("Tabs");
    const editor = ctx.CreateEditor();
    let current;

    function valid(state) {
        return current === state && servers.Current() === state.key && editor.Text() === state.text;
    }

    async function read(state, path, directory) {
        const res = await server.RequestAsync("GET", path, null, { server: state.key, directory, timeout: 10 });
        if (res.ok) return res.json;
    }

    function resolver(state, cache, remaining) {
        return async function resolve(id, directory) {
            const path = [];
            const seen = new Set();
            while (valid(state) && typeof id === "string" && id && path.length < 32 && !seen.has(id)) {
                seen.add(id);
                if (!cache.has(id)) {
                    if (!remaining) return;
                    remaining--;
                    const data = await read(state, `/api/session/${server.EncodeUri(id)}`, directory);
                    cache.set(id, data?.data);
                }
                const row = cache.get(id);
                if (row?.id !== id || !row.time || row.time.archived != null) return;
                path.push(row);
                if (row.parentID == null) return path;
                id = row.parentID;
            }
        };
    }

    function matches(path, item) {
        return path?.length === item.ids.length && path.every((row, i) => row.id === item.ids[i])
            && path[0].location?.directory === item.directory;
    }

    async function search() {
        const key = servers.Current();
        if (!key || current?.busy) return;
        const state = { key, text: editor.Text(), items: [], busy: true };
        current = state;
        panel.Refresh();
        try {
            const query = state.text.trim().toLowerCase();
            const rows = new Map();
            let cursor;
            for (let i = 0; i < 4; i++) {
                const suffix = cursor ? `&cursor=${server.EncodeUri(cursor)}` : "";
                const page = await read(state, `/api/session?archived=false&order=desc&limit=50${suffix}`).catch(() => null);
                if (!valid(state)) return;
                if (!Array.isArray(page?.data)) {
                    if (!i) state.error = "Could not load recent sessions.";
                    else state.partial = true;
                    break;
                }
                for (const row of page.data.slice(0, 50)) {
                    if (typeof row?.id === "string" && row.id) rows.set(row.id, row);
                }
                cursor = page.cursor?.next;
                if (!cursor) break;
            }
            const resolve = resolver(state, rows, 64);
            const candidates = [];
            for (const child of [...rows.values()]) {
                if (child.parentID == null || child.time?.archived != null) continue;
                const title = child.title || "Untitled session";
                if (!title.toLowerCase().includes(query) && !child.id.toLowerCase().includes(query)) continue;
                const directory = child.location?.directory;
                const path = await resolve(child.id, directory).catch(() => null);
                if (!valid(state)) return;
                if (!path) {
                    state.partial = true;
                    continue;
                }
                candidates.push({ id: child.id, directory, ids: path.map(row => row.id) });
            }
            const verify = resolver(state, new Map(), 64);
            for (const item of candidates) {
                const path = await verify(item.id, item.directory).catch(() => null);
                if (!valid(state)) return;
                if (!matches(path, item)) {
                    state.partial = true;
                    continue;
                }
                const title = path[0].title || "Untitled session";
                if (!title.toLowerCase().includes(query) && !item.id.toLowerCase().includes(query)) continue;
                const ancestors = path.slice(1).reverse().map(row => row.title || row.id).join(" > ");
                state.items.push({ ...item, title, ancestors });
            }
        } catch {
            state.error = "Could not finish searching recent sessions.";
        } finally {
            state.busy = false;
            if (valid(state)) panel.Refresh();
        }
    }

    async function open(state, item) {
        if (!valid(state) || state.busy || !state.items.includes(item)) return;
        state.busy = true;
        state.error = null;
        panel.Refresh();
        try {
            const path = await resolver(state, new Map(), 32)(item.id, item.directory).catch(() => null);
            if (!valid(state)) return;
            if (!matches(path, item)) {
                state.items = [];
                state.error = "Subagent path changed or is unavailable. Search again.";
                return;
            }
            if (!tabs.Open({ server: state.key, sessionId: item.id })) state.error = "Could not open subagent.";
        } catch {
            state.error = "Could not open subagent.";
        } finally {
            state.busy = false;
            if (valid(state)) panel.Refresh();
        }
    }

    const panel = ctx.AddPanel({
        id: "main",
        title: "Subagent Search",
        icon: "status",
        launcher: true,
        onClose() { current = null; },
        render(view, props) {
            if (!props.active || (current && !valid(current))) current = null;
            if (!servers.Current()) return ui.text("Select a server to search.");
            const state = current;
            const rows = [
                ui.field({ key: "query", editor, placeholder: "Title or session ID", onSubmit: search }),
                ui.button({ key: "search", text: state?.busy ? "Working..." : "Search", disabled: !!state?.busy, onPress: search }),
                ui.text("Partial search: up to 200 recent unarchived sessions on this server. Only subagents with verified ancestry are shown."),
            ];
            if (state && !state.busy) {
                if (state.error) rows.push(ui.text(state.error));
                if (state.partial) rows.push(ui.text("Some sessions could not be loaded or verified."));
                if (!state.error && !state.items.length) rows.push(ui.text("No verified subagents matched."));
                for (const item of state.items) {
                    rows.push(ui.button({ key: `open-${item.id}`, text: `${item.title} (${item.id})`, onPress: () => open(state, item) }));
                    rows.push(ui.text(item.ancestors));
                }
            }
            return ui.col({ scrollY: true, pad: 12, gap: 8 }, rows);
        },
    });
    editor.Changed.Connect(() => {
        current = null;
        panel.Refresh();
    });
    function refresh() {
        if (current && !valid(current)) current = null;
        panel.Refresh();
    }
    servers.Changed.Connect(refresh);
    ctx.GetService("Sessions").RoutedChanged.Connect(refresh);
});
