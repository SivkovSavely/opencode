import { SessionRecovery } from "@opencode/schema/session-recovery"
import { RuntimeDrainingError } from "@opencode/schema/session-retirement"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { ConflictError, ForbiddenError, InvalidRequestError, SessionNotFoundError } from "../errors.js"

const error = [ConflictError, ForbiddenError, InvalidRequestError, SessionNotFoundError, RuntimeDrainingError] as const
const annotations = (method: string) =>
  OpenApi.annotations({
    identifier: `experimental.recovery.${method}`,
    summary: `Recovery ${method}`,
    description:
      "Experimental: may change without compatibility guarantees. Explicit warned continuation is distinct from queue resume and never displaces a positively live owner.",
  })
export const RecoveryEndpoints = [
  HttpApiEndpoint.get("recovery.status", "/api/experimental/recovery", {
    query: SessionRecovery.Scope,
    success: Schema.Struct({ data: SessionRecovery.Status }),
    error,
  }).annotateMerge(annotations("status")),
  HttpApiEndpoint.post("recovery.continue", "/api/experimental/recovery/continue", {
    payload: SessionRecovery.Continue,
    success: Schema.Struct({ data: SessionRecovery.Status }),
    error,
  }).annotateMerge(annotations("continue")),
] as const
