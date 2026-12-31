const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

function excerpt(text, index, length, radius) {
    return text.slice(Math.max(0, index - radius), index + length + radius)
        .replace(/^\p{Cs}|\p{Cs}$/gu, "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
}

module.exports = plugin.defineWindow((ctx) => {
    const sessions = ctx.GetService("Sessions");
    const server = ctx.GetService("Server");
    const layout = ctx.GetService("Layout");
    const editor = ctx.CreateEditor();
    let current;

    function invalidate() {
        current = null;
        panel.Refresh();
    }

    function valid(state) {
        const route = sessions.Routed();
        return state === current && route?.id === state.id && route.serverId === state.serverId
            && route.directory === state.directory && editor.Text() === state.query
            && layout.PanelState("main", state.id) === "visible";
    }

    async function get(state, path) {
        if (!valid(state)) return;
        const res = await server.RequestAsync("GET", path, null, {
            server: state.serverId, directory: state.directory, timeout: 10,
        });
        if (valid(state) && res.ok && res.json?.location?.directory === state.directory) return res.json.data;
    }

    async function read(state, id) {
        let text = "";
        let cursor = 0;
        let size = 0;
        for (let i = 0; i < 4; i++) {
            const path = `/api/shell/${server.EncodeUri(id)}/output?cursor=${cursor}&limit=16384`;
            const page = await get(state, path).catch(() => null);
            if (!valid(state)) return "";
            if (typeof page?.output !== "string" || page.output.length > 16384 || typeof page.truncated !== "boolean"
                || !Number.isSafeInteger(page.cursor) || !Number.isSafeInteger(page.size) || page.size < size
                || page.cursor < cursor || page.cursor > page.size || page.cursor - cursor > 16384
                || page.output.length > page.cursor - cursor || (!page.output && page.cursor > cursor)) break;
            if (page.truncated) state.partial = true;
            text += page.output;
            if (page.cursor === page.size) return text;
            if (page.cursor === cursor || !page.output) break;
            // The server advances in bytes, not JS string offsets.
            cursor = page.cursor;
            size = page.size;
        }
        state.partial = true;
        return text;
    }

    async function run(previous, hit) {
        if (!valid(previous) || previous.busy) return;
        const state = { ...previous, busy: true, notice: null, hits: hit ? previous.hits : [], partial: false };
        current = state;
        panel.Refresh();
        try {
            if (!state.query.trim() || state.query.length > 256) {
                state.notice = "Enter nonblank text up to 256 UTF-16 units.";
                return;
            }
            const rows = await get(state, "/api/shell");
            if (!valid(state)) return;
            if (!Array.isArray(rows)) throw new Error("Unavailable");
            const ids = new Set();
            for (const row of rows) {
                if (row?.metadata?.sessionID !== state.id || row.status !== "running") continue;
                if (typeof row.id !== "string" || !/^sh_[a-zA-Z0-9_-]{1,128}$/.test(row.id)) {
                    state.partial = true;
                    continue;
                }
                ids.add(row.id);
                if (!hit && ids.size > 10) {
                    ids.delete(row.id);
                    state.partial = true;
                    break;
                }
                if (hit && row.id === hit.id) break;
            }
            if (hit) {
                const text = ids.has(hit.id) ? await read(state, hit.id) : "";
                if (!valid(state)) return;
                state.notice = text.startsWith(hit.match, hit.index)
                    ? `${state.partial ? "Partial context" : "Context"} (${hit.id}): ${excerpt(text, hit.index, hit.match.length, 240)}`
                    : "Shell output unavailable or changed. Search again.";
                return;
            }
            const literal = new RegExp(state.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
            scan: for (const id of ids) {
                const text = await read(state, id);
                if (!valid(state)) return;
                for (const match of text.matchAll(literal)) {
                    state.hits.push({ id, index: match.index, match: match[0],
                        preview: excerpt(text, match.index, match[0].length, 40) });
                    if (state.hits.length === 50) {
                        state.partial = true;
                        break scan;
                    }
                }
            }
            state.scanPartial = state.partial;
            if (!state.hits.length) state.notice = "No matches in scanned output.";
        } catch {
            state.notice = "Shell output unavailable.";
        } finally {
            state.busy = false;
            if (valid(state)) panel.Refresh();
        }
    }

    const panel = ctx.AddPanel({
        id: "main",
        title: "Shellgrep",
        icon: "status",
        launcher: true,
        onClose() { current = null; },
        render(view, props) {
            const session = props.active && props.sessionId && sessions.Routed();
            if (!session || session.id !== props.sessionId || !session.serverId || !session.directory
                || session.directory !== props.directory) {
                current = null;
                return ui.text("Open a session with a location first.");
            }
            const { id, serverId, directory } = session;
            if (!current || !valid(current)) current = { id, serverId, directory, query: editor.Text(), hits: [] };
            const state = current;
            const search = () => run(state);
            const rows = [
                ui.field({ key: "query", editor, placeholder: "Literal text", onSubmit: search }),
                ui.button({ key: "search", text: state.busy ? "Reading..." : "Search", disabled: !!state.busy, onPress: search }),
                ui.text("This session only. Up to 10 running shells, first 64 KiB each, 50 matches. Case insensitive."),
            ];
            if (!state.busy) {
                if (state.scanPartial) rows.push(ui.text("Partial scan: limit reached or output incomplete."));
                if (state.notice) rows.push(ui.text(state.notice));
                state.hits.forEach((hit, i) => {
                    rows.push(ui.button({ key: `hit-${i}`, text: `View ${i + 1} (${hit.id})`, onPress: () => run(state, hit) }));
                    rows.push(ui.text(hit.preview));
                });
            }
            return ui.col({ scrollY: true, pad: 12, gap: 8 }, rows);
        },
    });
    editor.Changed.Connect(invalidate);
    sessions.RoutedChanged.Connect(invalidate);
    ctx.GetService("Tabs").Changed.Connect(() => {
        if (current && !valid(current)) invalidate();
    });
});
