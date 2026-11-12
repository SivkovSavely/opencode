export * as HistoricalFence from "./historical-fence.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

const Text = Schema.String.check(Schema.isPattern(/\S/))
// Historical identities are nonempty signed strings, not newly generated Session IDs.
const Identity = Text.pipe(Schema.brand("SessionID"))
export const Binding = Schema.Struct({
  databaseID: Text,
  projectID: Text,
  directory: Text,
  workspaceID: Schema.NullOr(Text),
}).annotate({ identifier: "HistoricalFence.Binding" })
export interface Binding extends Schema.Schema.Type<typeof Binding> {}

export const Attestation = Schema.Struct({
  version: Schema.Literal(1),
  ...Binding.fields,
  rootSessionID: Identity,
  members: Schema.Array(
    Schema.Struct({
      sessionID: Identity,
      parentSessionID: Schema.NullOr(Identity),
      role: Schema.Literals(["root", "descendant"]),
    }),
  ),
  membershipCoverage: Schema.Literal("attested-partial"),
  artifact: Schema.Struct({ reference: Text, sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)) }),
  issuer: Text,
  issuedAt: Schema.Number,
  nonce: Text,
}).annotate({ identifier: "HistoricalFence.Attestation" })
export interface Attestation extends Schema.Schema.Type<typeof Attestation> {}

const Permanent = {
  admissionFence: Schema.Literal("permanent"),
  historicalCleanup: Schema.Literal("unknown"),
  commandStatus: Schema.Literal("unknown"),
  evidenceHash: Schema.String,
  recordedAt: Schema.Number,
}
export const Enrollment = Schema.Struct({
  rootSessionID: Identity,
  members: Attestation.fields.members,
  observed: Schema.Json,
  membershipCoverage: Schema.Literal("attested-partial"),
  ...Permanent,
}).annotate({ identifier: "HistoricalFence.Enrollment" })
export interface Enrollment extends Schema.Schema.Type<typeof Enrollment> {}

export const Pruned = Schema.Struct({
  sessionID: Identity,
  rootSessionID: Identity,
  sessionIDs: Schema.Array(Identity),
  observed: Schema.Json,
  membershipCoverage: Schema.Literal("observed-partial"),
  attested: Schema.Struct({ members: Attestation.fields.members, evidenceHash: Schema.String }).pipe(optional),
  ...Permanent,
}).annotate({ identifier: "HistoricalFence.Pruned" })
export interface Pruned extends Schema.Schema.Type<typeof Pruned> {}

export class Rejected extends Schema.TaggedError<Rejected>()(
  "HistoricalFenceRejected",
  { reason: Schema.String },
  { httpApiStatus: 409 },
) {}
