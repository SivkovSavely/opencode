import { estimateImage, imageWarning } from "./estimate.js"

export default {
  id: "image-tokens",
  setup(ctx) {
    const title = "Estimate image tokens"
    const alert = (message) => ctx.ui.dialog.alert({ title, message })
    async function run() {
      const input = await ctx.ui.dialog.prompt({ title, description: "Width x height in pixels, e.g. 1920x1080" })
      if (input == null) return
      const match = /^(\d+)\s*[xX\u00d7]\s*(\d+)$/.exec(input.trim())
      if (!match || !match.slice(1).map(Number).every((n) => Number.isSafeInteger(n) && n > 0)) {
        return alert("Invalid dimensions. Enter positive whole pixels, e.g. 1920x1080.")
      }
      const model = ctx.ui.model.current()?.modelID
      if (!model) return alert("No model selected.")
      const size = estimateImage(model, Number(match[1]), Number(match[2]))
      if (size.rejected) return alert(`Image exceeds the limits for ${model}.`)
      if (size.tokens === undefined) return alert(`No estimate available for ${model}.`)
      const warning = imageWarning(size.tokens)
      return alert([
        `${model}: ${size.tokens} tokens estimated (${size.patches} patches)`,
        `${size.width}x${size.height} px with default resize limits; encoded size unknown.`,
        size.approximate && "Approximate result.",
        size.assumption && `Assumes ${size.assumption} rules.`,
        warning && `Warning: ${warning}`,
        "Thresholds: yellow at 1,024 tokens, red at 8,192 tokens.",
      ].filter(Boolean).join("\n"))
    }
    ctx.keymap.layer(() => ({
      commands: [{ id: "image-tokens.estimate", title, group: "Session", palette: true, slash: { name: "image-tokens" }, run }],
    }))
  },
}
