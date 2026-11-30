import type { Plugin } from "@opencode-ai/plugin"
import { setTimeout } from "node:timers/promises"

const plugin: Plugin = async () => ({
  "experimental.chat.system.transform": async () => {
    const gate = process.env.HANDOFF_DISPATCH_GATE
    if (!gate) return
    await Bun.write(`${gate}.entered`, "before provider dispatch")
    while (await Bun.file(gate).exists()) await setTimeout(10)
  },
})

export default plugin
