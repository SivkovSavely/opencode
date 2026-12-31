const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

function eligible(info) {
    return typeof info?.id === "string" && info.id && info.time && info.time.archived == null
        && info.parentID == null && info.revert == null && typeof info.location?.directory === "string"
        && info.location.directory.length > 0;
}

function excerpt(messages, query) {
    for (const message of messages.slice(0, 30)) {
        const parts = message.type === "user" ? [{ type: "text", text: message.text }]
            : message.type === "assistant" ? message.content.slice(0, 64) : [];
        for (const part of parts) {
            if (part.type !== "text" || typeof part.text !== "string") continue;
            const text = part.text.slice(0, 16384).replace(/[\uD800-\uDBFF]$/, "");
            const index = text.toLowerCase().indexOf(query);
            if (index < 0) continue;
            // Lowercasing can expand a character. Keep excerpt boundaries on original code points.
            const chars = Array.from(text);
            let start = 0;
            for (let offset = 0; offset < index; start++) offset += chars[start].toLowerCase().length;
            return `${message.type}: ${chars.slice(Math.max(0, start - 32), start + 160).join("").replace(/\s+/g, " ")}`;
        }
    }
}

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
        if (res.status === 404) return null;
        if (!res.ok) throw new Error("Unavailable");
        if (res.json?.data == null) throw new Error("Missing data");
        return res.json.data;
    }

    async function revalidate(state, item) {
        const info = await read(state, `/api/session/${server.EncodeUri(item.id)}`, item.directory);
        return eligible(info) && info.id === item.id && info.location.directory === item.directory;
    }

    async function search() {
        const key = servers.Current();
        if (!key || current?.busy) return;
        const text = editor.Text();
        const state = { key, text, items: [], busy: true };
        current = state;
        panel.Refresh();
        try {
            if (!text.trim() || text.length > 256 || Array.from(text).length > 128) {
                state.error = "Enter 1 to 128 characters, not just whitespace.";
                return;
            }
            const query = text.toLowerCase();
            const list = await read(state, "/api/session?parentID=null&archived=false&order=desc&limit=20");
            if (!Array.isArray(list)) throw new Error("Invalid list");
            const matches = [];
            for (const info of list.slice(0, 20)) {
                if (!valid(state)) return;
                if (!eligible(info)) continue;
                const directory = info.location.directory;
                try {
                    const path = `/api/session/${server.EncodeUri(info.id)}/message?limit=30&order=desc`;
                    const messages = await read(state, path, directory);
                    if (!valid(state)) return;
                    if (!Array.isArray(messages)) throw new Error("Invalid messages");
                    const hit = excerpt(messages, query);
                    if (hit) matches.push({ id: info.id, title: info.title || info.id, directory, hit });
                } catch {
                    state.failed = true;
                }
            }
            for (const item of matches) {
                if (!valid(state)) return;
                try {
                    const verified = await revalidate(state, item);
                    if (!valid(state)) return;
                    if (verified) state.items.push(item);
                } catch {
                    state.failed = true;
                }
            }
        } catch {
            state.error = "Could not load recent sessions.";
        } finally {
            state.busy = false;
            if (valid(state)) panel.Refresh();
        }
    }

    async function open(state, item) {
        if (!valid(state) || state.busy) return;
        state.busy = true;
        state.error = null;
        panel.Refresh();
        try {
            const verified = await revalidate(state, item);
            if (!valid(state)) return;
            if (!verified) {
                state.items = state.items.filter((row) => row !== item);
                state.error = "Session no longer available. Search again.";
                return;
            }
            if (!tabs.Open({ server: state.key, sessionId: item.id })) state.error = "Could not open session.";
        } catch {
            state.error = "Could not verify or open session. Try again.";
        } finally {
            state.busy = false;
            if (valid(state)) panel.Refresh();
        }
    }

    const panel = ctx.AddPanel({
        id: "main",
        title: "Transcript Search",
        icon: "status",
        launcher: true,
        onClose() { current = null; },
        render(view, props) {
            if (!props.active || (current && !valid(current))) current = null;
            if (!servers.Current()) return ui.text("Select a server to search.");
            const state = current;
            const rows = [
                ui.field({ key: "query", editor, placeholder: "Literal text", onSubmit: search }),
                ui.button({ key: "search", text: state?.busy ? "Working..." : "Search", disabled: !!state?.busy, onPress: search }),
                ui.text("Partial search: up to 20 recent unarchived root sessions on this server, 30 messages each. Reverted sessions skipped. Long messages may be truncated."),
            ];
            if (state && !state.busy) {
                if (state.error) rows.push(ui.text(state.error));
                if (state.failed) rows.push(ui.text("Some transcripts could not be read."));
                if (!state.error && !state.items.length) rows.push(ui.text("No matches in the text searched."));
                for (const item of state.items) {
                    rows.push(ui.button({ key: `open-${item.id}`, text: `${item.title} (${item.directory})`, onPress: () => open(state, item) }));
                    rows.push(ui.text(item.hit));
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
