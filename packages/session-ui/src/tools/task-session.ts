type TaskSession = {
  id: string
  parentID?: string
  title?: string
  agent?: string
  time?: { archived?: number; created?: number }
}

// Exact tool identity is authoritative even when malformed; never turn it into a title guess.
export function taskSession(input: {
  // SAFETY: tool records are open payloads; exact-key presence and values are validated here before navigation.
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- raw tool metadata boundary
  metadata: Record<string, unknown>
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- raw tool input boundary
  args: Record<string, unknown>
  parentID?: string
  sessions?: readonly TaskSession[]
  titleFallback?: boolean
}) {
  if (!input.parentID) return

  const metadataKey =
    "sessionId" in input.metadata ? "sessionId" : "sessionID" in input.metadata ? "sessionID" : undefined

  const exact = metadataKey ? input.metadata[metadataKey] : input.args.task_id

  if (metadataKey || "task_id" in input.args) {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- validates the raw tool identity once at its owning boundary
    if (typeof exact !== "string" || !/^ses_[a-zA-Z0-9_]+$/.test(exact) || exact === input.parentID) return
    const known = input.sessions?.find((session) => session.id === exact)

    if (known && (known.parentID !== input.parentID || known.time?.archived !== undefined)) return

    return exact
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- opt-in legacy title is raw tool input, not a typed Session title
  if (!input.titleFallback || typeof input.args.description !== "string" || !input.args.description) return

  return input.sessions
    ?.filter(
      (session) =>
        session.id !== input.parentID &&
        session.parentID === input.parentID &&
        session.time?.archived === undefined &&
        session.title === input.args.description &&
        (!input.args.agent || session.agent === input.args.agent),
    )
    .sort((a, b) => (b.time?.created ?? 0) - (a.time?.created ?? 0))[0]?.id
}
