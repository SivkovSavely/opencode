export * as SessionHandoff from "./session-handoff.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"
import { SessionRecovery } from "./session-recovery.js"

const ID = Schema.String.check(Schema.isNonEmpty())
const parseOptions = { onExcessProperty: "error" } as const

export const Scope = Schema.Struct(SessionRecovery.Scope.fields).annotate({
  identifier: "SessionHandoff.Scope",
  parseOptions,
})
export interface Scope extends Schema.Schema.Type<typeof Scope> {}

export const Inspect = Schema.Struct({
  ...Scope.fields,
  queueID: optional(ID),
  userMessageID: optional(ID),
}).annotate({ identifier: "SessionHandoff.Inspect", parseOptions })
export interface Inspect extends Schema.Schema.Type<typeof Inspect> {}

export const ReceiptRequest = Schema.Struct({ ...Scope.fields, requestID: ID }).annotate({
  identifier: "SessionHandoff.ReceiptRequest",
  parseOptions,
})
export interface ReceiptRequest extends Schema.Schema.Type<typeof ReceiptRequest> {}

const owner = {
  queueID: ID,
  userMessageID: ID,
  ownerLineage: ID,
  ownerInstance: ID,
  fence: NonNegativeInt,
}
export const EnrollRequest = Schema.Struct({ requestID: ID, ...owner, historyDigest: ID }).annotate({
  identifier: "SessionHandoff.EnrollRequest",
  parseOptions,
})
export interface EnrollRequest extends Schema.Schema.Type<typeof EnrollRequest> {}

export const Identity = Schema.Struct({ ...owner, revision: NonNegativeInt, contextDigest: ID }).annotate({
  identifier: "SessionHandoff.Identity",
  parseOptions,
})
export interface Identity extends Schema.Schema.Type<typeof Identity> {}

export const Selection = Schema.Struct({ providerID: ID, modelID: ID, variant: ID }).annotate({
  identifier: "SessionHandoff.Selection",
  parseOptions,
})
export interface Selection extends Schema.Schema.Type<typeof Selection> {}

export const ControlRequest = Schema.Struct({ requestID: ID, expected: Identity, target: Selection }).annotate({
  identifier: "SessionHandoff.ControlRequest",
  parseOptions,
})
export interface ControlRequest extends Schema.Schema.Type<typeof ControlRequest> {}

export const RecoveryRequest = Schema.Struct({
  requestID: ID,
  expected: Identity,
  recoveryRevision: ID,
  descendantDigest: ID,
  mode: optional(Schema.Literals(["same-action/1", "notice-and-continue/1"])),
}).annotate({ identifier: "SessionHandoff.RecoveryRequest", parseOptions })
export interface RecoveryRequest extends Schema.Schema.Type<typeof RecoveryRequest> {}

export const Boundary = Schema.Struct({
  sequence: NonNegativeInt,
  kind: Schema.Literal("model_control"),
  requestID: ID,
  priorSelection: Selection,
  selection: Selection,
  afterAssistantMessageID: ID,
  firstOrdinaryAssistantMessageID: Schema.NullOr(ID),
  appliedAt: NonNegativeInt,
}).annotate({ identifier: "SessionHandoff.Boundary" })
export interface Boundary extends Schema.Schema.Type<typeof Boundary> {}

const placement = { sessionID: Scope.fields.sessionID, directory: ID }
const receipt = { ...placement, requestID: ID, createdAt: NonNegativeInt }
export const EnrollmentReceipt = Schema.Struct({
  ...receipt,
  kind: Schema.Literal("enrollment"),
  state: Schema.Literal("enrolled"),
  queueID: ID,
  userMessageID: ID,
  identity: Identity,
}).annotate({ identifier: "SessionHandoff.EnrollmentReceipt" })
export interface EnrollmentReceipt extends Schema.Schema.Type<typeof EnrollmentReceipt> {}

export const ControlReceipt = Schema.Struct({
  ...receipt,
  ...ControlRequest.fields,
  kind: Schema.Literal("model_control"),
  state: Schema.Literals(["pending", "applied", "expired", "no_effect"]),
  reason: Schema.NullOr(Schema.String),
  boundary: Schema.NullOr(Boundary),
  dispatch: Schema.Literals(["none", "prepared", "started_or_unknown", "completed"]),
  updatedAt: NonNegativeInt,
  recoveryFence: Schema.Null,
  interruptedResources: Schema.Array(Schema.Json),
  children: Schema.Array(Schema.Json),
}).annotate({ identifier: "SessionHandoff.ControlReceipt" })
export interface ControlReceipt extends Schema.Schema.Type<typeof ControlReceipt> {}

export const RecoveryReceipt = Schema.Struct({
  ...receipt,
  kind: Schema.Literal("recovery"),
  state: Schema.Literal("applied"),
  members: Schema.Array(
    Schema.Struct({ sessionID: placement.sessionID, executionID: ID, fence: NonNegativeInt }),
  ).annotate({
    description: "Claimed executions in leaves-first order, not proof of completion.",
  }),
}).annotate({ identifier: "SessionHandoff.RecoveryReceipt" })
export interface RecoveryReceipt extends Schema.Schema.Type<typeof RecoveryReceipt> {}

export const Receipt = Schema.Union([EnrollmentReceipt, ControlReceipt, RecoveryReceipt]).annotate({
  identifier: "SessionHandoff.Receipt",
})
export type Receipt = typeof Receipt.Type

export const Execution = Schema.Struct({
  ...placement,
  enrolled: Schema.Boolean,
  identity: Schema.NullOr(Identity),
  state: Schema.Literals(["not_enrolled", "active", "held", "terminal"]),
  ownerLiveness: Schema.Literals(["live", "dead", "unknown"]),
  effectiveSelection: Schema.NullOr(Selection),
  baselineSelection: Schema.NullOr(Selection),
  pendingRequestID: Schema.NullOr(ID),
  boundaries: Schema.Array(Boundary),
  assistants: Schema.Array(Schema.Json),
  summaries: Schema.Array(Schema.Json),
  recoveryRevision: Schema.NullOr(ID),
  interruptedResources: Schema.Array(Schema.Json),
  eligibility: Schema.Literals(["not_enrolled", "terminal", "unsupported", "eligible", "blocked"]),
  descendants: Schema.Array(Schema.Json),
  descendantDigest: Schema.NullOr(ID),
  candidate: Schema.NullOr(Schema.Struct({ ...owner, historyDigest: ID })),
  taskNotifications: Schema.Array(Schema.Json),
  viewKind: Schema.Literals(["current", "historical"]),
  isCurrent: Schema.Boolean,
}).annotate({ identifier: "SessionHandoff.Execution" })
export interface Execution extends Schema.Schema.Type<typeof Execution> {}
