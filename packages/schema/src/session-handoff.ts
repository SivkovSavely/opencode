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

const SHA256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
export const LegacyResourceApprovalEntry = Schema.Struct({
  profile: Schema.Literal("systemd-user-scope-wait-status/1"),
  sessionID: ID,
  assistantMessageID: ID,
  partID: ID,
  resourceRef: optional(Schema.String),
  callID: ID,
  tool: ID,
  commandSHA256: SHA256,
  unit: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.@:-]*\.scope$/)),
  invocationID: ID,
  host: ID,
  bootID: ID,
  unitStarted: Schema.Literal(true),
  unitClosed: Schema.Literal(true),
  historicalSourceUnproven: Schema.Literal(true),
  pidDeathUnproven: Schema.Literal(true),
  evidenceSHA256: Schema.Array(SHA256),
}).annotate({ identifier: "SessionHandoff.LegacyResourceApprovalEntry", parseOptions })
export interface LegacyResourceApprovalEntry extends Schema.Schema.Type<typeof LegacyResourceApprovalEntry> {}

export const LegacyResourceApprovalFile = Schema.Struct({
  version: Schema.Literal(1),
  expected: Identity,
  expectedRecoveryRevision: ID,
  expectedDescendantDigest: ID,
  resources: Schema.Array(LegacyResourceApprovalEntry),
}).annotate({ identifier: "SessionHandoff.LegacyResourceApprovalFile", parseOptions })
export interface LegacyResourceApprovalFile extends Schema.Schema.Type<typeof LegacyResourceApprovalFile> {}

export const LegacyResourceApprovalReference = Schema.Struct({
  path: Schema.String.check(Schema.isPattern(/^\//)),
  sha256: SHA256,
  content: LegacyResourceApprovalFile,
}).annotate({ identifier: "SessionHandoff.LegacyResourceApprovalReference", parseOptions })
export interface LegacyResourceApprovalReference extends Schema.Schema.Type<typeof LegacyResourceApprovalReference> {}

export const RecoveryRequest = Schema.Struct({
  requestID: ID,
  expected: Identity,
  recoveryRevision: ID,
  descendantDigest: ID,
  mode: optional(Schema.Literals(["same-action/1", "notice-and-continue/1"])),
  legacyResourceApproval: optional(LegacyResourceApprovalReference),
}).annotate({ identifier: "SessionHandoff.RecoveryRequest", parseOptions })
export interface RecoveryRequest extends Schema.Schema.Type<typeof RecoveryRequest> {}

const cooperative = { requestID: ID, expectedDirectory: ID, expected: Identity }
export const PauseRequest = Schema.Struct({
  ...cooperative,
  expectedRecoveryRevision: ID,
}).annotate({ identifier: "SessionHandoff.PauseRequest", parseOptions })
export interface PauseRequest extends Schema.Schema.Type<typeof PauseRequest> {}

export const ResumeRequest = Schema.Struct({
  ...cooperative,
  pauseRequestID: ID,
  expectedPauseRevision: NonNegativeInt,
}).annotate({ identifier: "SessionHandoff.ResumeRequest", parseOptions })
export interface ResumeRequest extends Schema.Schema.Type<typeof ResumeRequest> {}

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

const cooperativeReceipt = {
  ...receipt,
  version: Schema.Literal("cooperative-execution-pause/1"),
  expected: Identity,
  updatedAt: NonNegativeInt,
}
export const CooperativePauseReceipt = Schema.Struct({
  ...cooperativeReceipt,
  kind: Schema.Literal("cooperative_pause"),
  expectedRecoveryRevision: ID,
  pauseRevision: NonNegativeInt,
  state: Schema.Literals(["accepted", "draining", "paused", "terminal", "refused"]),
  boundaryAssistantMessageID: Schema.NullOr(ID),
  reason: Schema.NullOr(
    Schema.Literals(["stale_action", "pending_control", "conflicting_input", "not_quiet", "unresolved_resource"]),
  ),
}).annotate({ identifier: "SessionHandoff.CooperativePauseReceipt" })
export interface CooperativePauseReceipt extends Schema.Schema.Type<typeof CooperativePauseReceipt> {}

export const CooperativeResumeReceipt = Schema.Struct({
  ...cooperativeReceipt,
  kind: Schema.Literal("cooperative_resume"),
  pauseRequestID: ID,
  expectedPauseRevision: NonNegativeInt,
  state: Schema.Literals(["accepted", "resumed", "terminal", "refused", "recovery_required"]),
  resumeFence: Schema.NullOr(NonNegativeInt),
  reason: Schema.NullOr(
    Schema.Literals(["stale_action", "pending_control", "conflicting_input", "terminal_action", "owner_lost"]),
  ),
}).annotate({ identifier: "SessionHandoff.CooperativeResumeReceipt" })
export interface CooperativeResumeReceipt extends Schema.Schema.Type<typeof CooperativeResumeReceipt> {}

export const Receipt = Schema.Union([
  EnrollmentReceipt,
  ControlReceipt,
  RecoveryReceipt,
  CooperativePauseReceipt,
  CooperativeResumeReceipt,
]).annotate({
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
