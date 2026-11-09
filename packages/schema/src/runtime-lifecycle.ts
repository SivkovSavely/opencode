export * as RuntimeLifecycle from "./runtime-lifecycle.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

export const Action = Schema.Literals(["restart", "shutdown"])
export type Action = typeof Action.Type

export const Status = Schema.Struct({
  phase: Schema.Literals(["running", "draining", "quiescent", "stopping", "unavailable"]),
  action: optional(Action),
  available: Schema.Boolean,
  restartSupported: Schema.Boolean,
  lineage: Schema.String,
  instance: Schema.String,
  /** Process-local Session ownership, including unresolved settlement failures. */
  active: Schema.Number,
  /** Desired-active parked/retry records in this database lineage; may overlap active. */
  parked: Schema.Number,
  settlementFailures: Schema.Number,
}).annotate({ identifier: "RuntimeLifecycle.Status" })
export interface Status extends Schema.Schema.Type<typeof Status> {}
