import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { disclosure, expandBoth } from "./value.js"

export default Plugin.define({
  id: "tool-inspector",
  setup(ctx) {
    const dialog = ctx.ui.dialog
    const session = () => {
      const route = ctx.ui.router.current()
      if (route.type === "session") return route.sessionID
    }

    async function inspect() {
      const id = session()
      if (!id) return
      const calls = ctx.data.session.message.list(id).flatMap((message) =>
        message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [],
      )
      if (!calls.length) return dialog.alert({ title: "Tool inspector", message: "No tool calls loaded." })

      const index = await dialog.select({
        title: "Inspect loaded tool call",
        options: calls.map((part, value) => ({ title: `#${value + 1} ${part.name}`, value })).reverse(),
      })
      if (index === undefined || session() !== id) return
      const part = calls[index]
      const title = `#${index + 1} ${part.name}`
      const side = expandBoth(ctx.options)
        ? "both"
        : await dialog.select<"request" | "response" | "both">({
            title,
            options: [
              { title: "Reveal request", value: "request" },
              { title: "Reveal response", value: "response" },
              { title: "Reveal both", value: "both" },
            ],
          })
      if (!side || session() !== id) return

      dialog.show(() => {
        const [pretty, setPretty] = createSignal(false)
        const show = disclosure(part, side)
        ctx.keymap.layer(() => ({
          mode: "modal",
          commands: [
            {
              title: "Toggle JSON layout",
              bind: "p",
              run: () => {
                setPretty((value) => !value)
              },
            },
          ],
        }))
        return (
          <box paddingX={2} gap={1}>
            <text>{`${title} / ${side} / ${pretty() ? "pretty" : "raw"}`}</text>
            <scrollbox focused height={Math.max(3, Math.floor(ctx.renderer.height * 0.6))}>
              <text wrapMode="char">{show(pretty())}</text>
            </scrollbox>
            <text>p toggle raw/pretty   esc close</text>
          </box>
        )
      })
      dialog.set({ size: "xlarge" })
    }

    ctx.keymap.layer(() => ({
      commands: [
        {
          id: "tool-inspector.inspect",
          title: "Inspect loaded tool call",
          group: "Session",
          palette: true,
          enabled: () => !!session(),
          run: inspect,
        },
      ],
    }))
  },
})
