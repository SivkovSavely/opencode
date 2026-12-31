const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
    const server = ctx.GetService("Server");
    const servers = ctx.GetService("Servers");
    let state = { kind: "closed" };

    function connected() {
        const key = servers.Current();
        if (!key || !server.IsLive()) return null;
        return servers.List().some(row => row.key === key && row.state === "ready") ? key : null;
    }

    function step(event, key, info) {
        if (event === "close") return { kind: "closed" };
        if (!key) return { kind: "offline", key };
        if (event === "refresh") return { kind: "loading", key };
        if (event === "finish") return info ? { kind: "ready", key, info } : { kind: "error", key };
        return { kind: "idle", key };
    }

    function sync() {
        if (state.kind === "closed") return;
        const key = connected();
        if (state.key === key) return;
        state = step("reset", key);
        panel.Refresh();
    }

    const panel = ctx.AddPanel({
        id: "main",
        title: "Server Version",
        icon: "status",
        launcher: true,
        onFocus: sync,
        onClose() {
            state = step("close");
        },
        render(view, props) {
            const key = props.active ? connected() : null;
            if (state.key !== key) state = step("reset", key);
            if (!key) return ui.text("No connected server.");
            const shown = state;
            async function refresh() {
                sync();
                if (state !== shown || shown.kind === "loading") return;
                const pending = step("refresh", key);
                state = pending;
                panel.Refresh();
                let info;
                try {
                    const response = await server.RequestAsync("GET", "/api/info", null, { server: key });
                    const body = response.json;
                    if (response.ok && typeof body?.version === "string" && /^[A-Za-z0-9._+-]{1,96}$/.test(body.version) &&
                        Number.isSafeInteger(body.pid) && body.pid >= 0) {
                        info = { version: body.version, pid: body.pid };
                        sync();
                        if (state !== pending) return;
                        if (info.pid > 0) {
                            const rpc = await server.RpcAsync("experimental.buildInfo", "get", {}, { server: key });
                            const output = rpc.ok ? rpc.json?.output : null;
                            if (output?.pid === info.pid && typeof output.revision === "string" && /^[0-9a-f]{40}$/.test(output.revision)) {
                                info.revision = output.revision;
                            }
                        }
                    }
                } catch {
                    // Never expose transport errors or server response text.
                }
                sync();
                if (state !== pending) return;
                state = step("finish", key, info);
                panel.Refresh();
            }

            const rows = shown.kind === "ready"
                ? [`Version: ${shown.info.version}`, `PID: ${shown.info.pid || "unavailable"}`, `Revision: ${shown.info.revision ?? "unavailable"}`]
                : [shown.kind === "loading" ? "Loading server information..." : shown.kind === "error"
                    ? "Could not load server information. Refresh to retry." : "Refresh to inspect the connected server."];
            return ui.col({ scrollY: true, pad: 16, gap: 12 }, [
                ...rows.map(text => ui.text(text)),
                ui.button({ key: "refresh", text: "Refresh", disabled: shown.kind === "loading", onPress: refresh }),
            ]);
        },
    });
    servers.Changed.Connect(sync);
    ctx.GetService("Tabs").Changed.Connect(sync);
    ctx.GetService("Sessions").RoutedChanged.Connect(sync);
});
