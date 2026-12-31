const choices = ["done", "continue", "blocked", "paused", "wait"] as const
type Verdict = { verdict: (typeof choices)[number]; reason: string; next_step?: string }

export function parseVerdict(text: string, context: { users: boolean; shells: boolean }): Verdict | { invalid: string } {
  if (text.length > 8192) return { invalid: "Verdict exceeds 8192 characters." }
  const body = text.trim()
  if (!body) return { invalid: "No JSON verdict returned." }
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(body)
  let value: unknown
  try {
    value = JSON.parse(fence?.[1] ?? body)
  } catch {
    return { invalid: "Expected one JSON verdict." }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { invalid: "Expected a JSON object." }
  if (Object.keys(value).some((key) => !["verdict", "reason", "next_step"].includes(key)))
    return { invalid: "Unexpected verdict fields." }
  const verdict = "verdict" in value && choices.find((choice) => choice === value.verdict)
  if (!verdict) return { invalid: "Missing or unsupported verdict." }
  if (!("reason" in value) || typeof value.reason !== "string" || !value.reason.trim())
    return { invalid: "Missing verdict reason." }
  if (verdict === "paused" && !context.users) return { invalid: "No user messages support a pause." }
  if (verdict === "wait" && !context.shells) return { invalid: "No shell is running to wait for." }
  const reason = value.reason.trim()
  if (!("next_step" in value)) return { verdict, reason }
  if (typeof value.next_step !== "string" || !value.next_step.trim())
    return { invalid: "Expected a nonempty next_step string." }
  return { verdict, reason, next_step: value.next_step.trim() }
}
