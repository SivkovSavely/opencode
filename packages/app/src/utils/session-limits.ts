import type { OpencodeClient } from "@opencode-ai/sdk/v2/client"
import { SessionLimitsV1 } from "@opencode-ai/schema/v1/session-limits"
import { Schema } from "effect"

export type Rule = SessionLimitsV1.Rule
export const metrics = SessionLimitsV1.Rule.fields.field.literals
export const operators = SessionLimitsV1.Rule.fields.op.literals
const check = Schema.is(SessionLimitsV1.Rule)
// Enumerate store keys so adding optional fields also invalidates the result.
export const valid = (rule: Rule) => check({ ...rule })
const decode = Schema.decodeUnknownSync(SessionLimitsV1.Info)

export function range(op: Rule["op"]) {
  return op === "inside" || op === "outside" || op === "between" || op === "beyond"
}

export function sessionLimits(client: OpencodeClient, sessionID: string, directory: string) {
  const transport = client["client"]
  const options = {
    url: `/session/${encodeURIComponent(sessionID)}/limits`,
    query: { directory },
    throwOnError: true as const,
    headers: { "Content-Type": "application/json" },
  }
  return async (rules?: readonly Rule[]) => {
    if (!rules) return decode((await transport.get(options)).data).rules
    const body = { rules: rules.map(({ triggered, current, updated, unavailable, ...rule }) => rule) }
    return decode((await transport.put({ ...options, body })).data).rules
  }
}
