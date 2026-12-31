export default {
  id: "quota-retry",
  async setup(ctx) {
    await ctx.session.hook("retry", (event) => {
      if (!event.decision.retry || event.error.status !== 429 || !event.error.response) return
      try {
        const error = JSON.parse(event.error.response.body)?.error
        if (error?.type !== "usage_limit_reached") return
        const value = error.resets_in_seconds
        const body = typeof value === "string" && value.trim() ? Number(value) : value
        const seconds = Math.max(...[body, event.quotaResetSeconds].filter(Number.isFinite))
        if (seconds < 0) return
        const delay = Math.min(2_147_483_647, Math.ceil((seconds + 1) * 1000))
        if (delay > event.decision.delay) event.decision = { retry: true, delay }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      }
    })
  },
}
