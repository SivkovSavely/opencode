export * as SessionRetirement from "./session-retirement.js"

import { Schema } from "effect"
import { Session } from "./session.js"
import { HistoricalFence } from "./historical-fence.js"
import { optional } from "./schema.js"

export class RootRetirementError extends Schema.TaggedError<RootRetirementError>()(
  "RootRetirementError",
  {
    reason: Schema.Literals(["not_found", "not_root", "unavailable"]),
    rootID: Session.ID,
  },
  { httpApiStatus: 409 },
) {}

export class RuntimeDrainingError extends Schema.TaggedError<RuntimeDrainingError>()(
  "RuntimeDrainingError",
  {
    reason: Schema.Literal("retired"),
    rootID: HistoricalFence.Attestation.fields.rootSessionID,
  },
  { httpApiStatus: 409 },
) {
  override get message() {
    return `Session root ${this.rootID} is permanently retired`
  }
}

export const Result = Schema.Struct({
  rootSessionID: Session.ID,
  sessionIDs: HistoricalFence.Pruned.fields.sessionIDs,
  commandStatus: Schema.Literals(["draining", "drained", "unknown"]),
  membershipCoverage: optional(Schema.Literals(["attested-partial", "observed-partial"])),
  historicalCleanup: optional(Schema.Literal("unknown")),
  evidenceHash: optional(Schema.String),
}).annotate({ identifier: "SessionRetirement.Result" })
export interface Result extends Schema.Schema.Type<typeof Result> {}
