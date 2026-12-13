import { SessionHandoff } from "@opencode/schema/session-handoff"
import { RuntimeDrainingError } from "@opencode/schema/session-retirement"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { ConflictError, ForbiddenError, InvalidRequestError, SessionNotFoundError } from "../errors.js"

const error = [ConflictError, ForbiddenError, InvalidRequestError, SessionNotFoundError] as const
const annotations = (method: string, summary: string) =>
  OpenApi.annotations({
    identifier: `experimental.handoff.${method}`,
    summary,
    description:
      "Experimental: may change without compatibility guarantees. Requires authentication and exact session placement.",
  })

export const HandoffEndpoints = [
  HttpApiEndpoint.get("handoff.inspect", "/api/experimental/handoff/inspect", {
    query: SessionHandoff.Inspect,
    success: Schema.Struct({ data: SessionHandoff.Execution }),
    error,
  }).annotateMerge(
    annotations("inspect", "Inspect current handoff or supply both queueID and userMessageID for history"),
  ),
  HttpApiEndpoint.post("handoff.enroll", "/api/experimental/handoff/enroll", {
    query: SessionHandoff.Scope,
    payload: SessionHandoff.EnrollRequest,
    success: Schema.Struct({ data: SessionHandoff.EnrollmentReceipt }),
    error,
  }).annotateMerge(annotations("enroll", "Enroll a delivered root queue prompt")),
  HttpApiEndpoint.post("handoff.control", "/api/experimental/handoff/control", {
    query: SessionHandoff.Scope,
    payload: SessionHandoff.ControlRequest,
    success: Schema.Struct({ data: SessionHandoff.ControlReceipt }),
    error,
  }).annotateMerge(annotations("control", "Request a model change for the next continuing step")),
  HttpApiEndpoint.post("handoff.recover", "/api/experimental/handoff/recover", {
    query: SessionHandoff.Scope,
    payload: SessionHandoff.RecoveryRequest,
    success: Schema.Struct({ data: SessionHandoff.RecoveryReceipt }),
    error: [...error, RuntimeDrainingError],
  }).annotateMerge(annotations("recover", "Claim enrolled work leaves first; omit mode for strict recovery")),
  HttpApiEndpoint.post("handoff.pause", "/api/experimental/handoff/pause", {
    query: SessionHandoff.Scope,
    payload: SessionHandoff.PauseRequest,
    success: Schema.Struct({ data: SessionHandoff.CooperativePauseReceipt }),
    error: [...error, RuntimeDrainingError],
  }).annotateMerge(annotations("pause", "Request a cooperative pause; poll the receipt for paused, not just accepted")),
  HttpApiEndpoint.post("handoff.resume", "/api/experimental/handoff/resume", {
    query: SessionHandoff.Scope,
    payload: SessionHandoff.ResumeRequest,
    success: Schema.Struct({ data: SessionHandoff.CooperativeResumeReceipt }),
    error: [...error, RuntimeDrainingError],
  }).annotateMerge(annotations("resume", "Resume an acknowledged pause under the same execution owner")),
  HttpApiEndpoint.get("handoff.receipt", "/api/experimental/handoff/receipt", {
    query: SessionHandoff.ReceiptRequest,
    success: Schema.Struct({ data: SessionHandoff.Receipt }),
    error,
  }).annotateMerge(annotations("receipt", "Read the latest handoff request receipt")),
] as const
