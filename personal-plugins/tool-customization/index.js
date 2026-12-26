export default {
  id: 'tool-customization',
  async setup(ctx) {
    const agents = ctx.options.agents
    if (!record(agents) || !Object.keys(agents).length) return

    await ctx.session.hook('context', event => {
      const rule = agents[event.agent]
      if (!record(rule)) return
      const allow = ids(rule.allow)
      const hide = ids(rule.hide)
      const descriptions = record(rule.descriptions) ? rule.descriptions : {}
      for (const [id, tool] of Object.entries(event.tools)) {
        if (hide?.has(id) || (allow && !allow.has(id))) {
          delete event.tools[id]
          continue
        }
        if (typeof descriptions[id] === 'string') tool.description = descriptions[id]
      }
    })
  },
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function ids(value) {
  if (Array.isArray(value) && value.every(id => typeof id === 'string' && id.trim())) return new Set(value)
}
