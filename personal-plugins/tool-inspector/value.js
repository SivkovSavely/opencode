export function expandBoth(options) {
  return options?.expandBoth === true
}

export function disclosure(part, side) {
  if (side === "both") {
    const request = disclosure(part, "request")
    const result = disclosure(part, "response")
    return (pretty) => `Request\n${request(pretty)}\n\nResponse\n${result(pretty)}`
  }
  let partial
  return (pretty) => {
    const state = part.state
    if (side === "request") {
      if (state.status === "streaming") partial = state.input
      if (state.status === "running") partial = undefined
      if (state.status === "error" && partial !== undefined && !Object.keys(state.input).length)
        return renderValue({ state: { input: partial } }, side, pretty)
    }
    return renderValue(part, side, pretty)
  }
}

export function renderValue(part, side, pretty) {
  const state = part.state
  const value = side === "request" ? state.input : response(state)
  const raw = typeof value === "string" ? value : JSON.stringify(value)
  if (!pretty || raw.length > 128 * 1024 || !/^\s*[[{]/.test(raw)) return raw

  // Validate only. Re-encoding the parsed object would lose duplicate keys and number spelling.
  try {
    JSON.parse(raw)
  } catch {
    return raw
  }

  let output = ""
  let depth = 0
  let previous = ""
  for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    const close = token === "}" || token === "]"
    const opened = previous === "{" || previous === "["
    if (close) depth--
    if (close !== opened || previous === ",") output += "\n" + "  ".repeat(depth)
    output += token === ":" ? ": " : token
    if (token === "{" || token === "[") depth++
    if (depth > 64 || output.length > 512 * 1024) return raw
    previous = token
  }
  return output
}

function response(state) {
  if (state.status === "streaming" || state.status === "running") return "Response pending"
  const content = state.content
  if (!content?.length) return state.error ?? ""
  if (content.length === 1 && content[0].type === "text") return content[0].text
  return content.map((item) => item.type === "file" ? { type: "file", name: item.name, mime: item.mime } : item)
}
