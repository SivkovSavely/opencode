export function toolSessionIDs(input: {
  input?: Record<string, unknown>
  metadata?: Record<string, unknown>
  output?: string
}) {
  const keys = new Set(["sessionID", "sessionId", "sourceID", "destinationID"])
  const ids: unknown[] = [
    input.input?.sessionID,
    input.input?.sessionId,
    input.input?.sourceID,
    input.input?.destinationID,
    input.metadata?.sessionID,
    input.metadata?.sessionId,
    input.metadata?.sourceID,
    input.metadata?.destinationID,
  ]
  if (input.output) {
    try {
      const output: unknown = JSON.parse(input.output)
      const visit = (value: unknown) => {
        if (Array.isArray(value)) return value.forEach(visit)
        if (!value || typeof value !== "object") return
        for (const [key, nested] of Object.entries(value)) {
          if (keys.has(key)) ids.push(nested)
          if (nested && typeof nested === "object") visit(nested)
        }
      }
      visit(output)
    } catch {}
  }
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && /^ses[\w-]*$/.test(id)))]
}

export function sessionControlID(input: {
  input?: Record<string, unknown>
  metadata?: Record<string, unknown>
  output?: string
}) {
  if (input.input?.action !== "create") return
  const id = input.metadata?.sessionID ?? input.metadata?.sessionId
  if (typeof id === "string" && /^ses[\w-]*$/.test(id)) return id
  return toolSessionIDs({ output: input.output })[0]
}

export function taskModelDetails(input: {
  parentModel?: string
  parentVariant?: string
  model?: string
  variant?: string
  defaultVariant: string
}) {
  if (!input.model) return []
  const variant = input.variant === "default" ? undefined : input.variant
  const parentVariant = input.parentVariant === "default" ? undefined : input.parentVariant
  if (input.parentModel === input.model && parentVariant === variant) return []
  return [input.model, variant || input.defaultVariant].filter((value): value is string => !!value)
}
