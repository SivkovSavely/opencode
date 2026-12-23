const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
    const sessions = ctx.GetService("Sessions");
    ctx.AddPanel({
        id: "main",
        title: "DCP Context",
        description: "DCP availability and session token usage",
        icon: "status",
        launcher: true,
        render(view, props) {
            const session = props.sessionId ? sessions.Get(props.sessionId) : null;
            if (!session) return ui.text("Session unavailable");

            const usage = session.usage;
            return ui.col({ pad: 16, gap: 12 }, [
                ui.text("DCP data unavailable"),
                ui.text("Rune does not report DCP blocks or savings."),
                usage
                    ? ui.col({ gap: 6 }, [
                          ui.text("Last reported step (tokens)"),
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
