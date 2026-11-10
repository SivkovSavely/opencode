export * as McpActivation from "./mcp-activation.js"

import { Effect } from "effect"
import type { SessionMetadata } from "@opencode/schema/session-metadata"
import type { Bus } from "../bus.js"
import { SessionEvent } from "./event.js"
import type { SessionSchema } from "./schema.js"

export const key = "opencode.mcp.activated.v1"
export const identityKey = "opencode.mcp.identities.v1"
export const legacyKey = "opencode.mcp.activated"
const reserved = new Set([key, identityKey, legacyKey])

export function names(metadata: SessionMetadata | undefined) {
  const value = metadata?.[key]
  return Array.isArray(value)
    ? [...new Set(value.filter((name): name is string => typeof name === "string" && name.length > 0))]
    : []
}

export function strip(metadata: SessionMetadata | null | undefined) {
  if (!metadata) return undefined
  return Object.fromEntries(Object.entries(metadata).filter(([name]) => !reserved.has(name)))
}

export function retain(metadata: SessionMetadata, current: SessionMetadata | null | undefined) {
  return {
    ...strip(metadata),
    ...Object.fromEntries(Object.entries(current ?? {}).filter(([name]) => name === key || name === identityKey)),
  }
}

export function identities(metadata: SessionMetadata | undefined) {
  const value = metadata?.[identityKey]
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  )
}

/** Internal admission path. Only the native activation tool calls this after permission and connection. */
export const commit = (bus: Bus.Interface, input: { sessionID: SessionSchema.ID; server: string; identity: string }) =>
  bus
    .publish(SessionEvent.McpActivated, input, {
      // The native transaction rolls back if cancellation arrived while queued or projecting.
      commit: () => Effect.interruptible(Effect.void),
    })
    .pipe(Effect.asVoid)
