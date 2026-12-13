export * as FileDiff from "./file-diff.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"

export const Info = Schema.Struct({
  file: Schema.String,
  patch: Schema.String,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  status: Schema.Literals(["added", "deleted", "modified"]),
  /** Marks the entry a folder listing adds for itself when it stopped before showing or checking every entry. */
  more: Schema.Literal(true).pipe(optional),
  experimental: Schema.Struct({
    /** A guard omitted the patch; the file is not unchanged. */
    patchSkipped: Schema.NonEmptyArray(Schema.Literals(["size", "churn", "budget"])).pipe(optional),
    /** Line counts are unknown or lower bounds, not exact totals. */
    countsUnknown: Schema.Literal(true).pipe(optional),
    /** Unnamed budget omission with empty file and patch, not a path to restore. */
    aggregate: Schema.Literal(true).pipe(optional),
  }).pipe(optional),
}).annotate({ identifier: "FileDiff.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

/** V1 snapshot and persisted session diff shape. */
export const LegacyInfo = Schema.Struct({
  file: Schema.String.pipe(optional),
  patch: Schema.String.pipe(optional),
  additions: Schema.Finite,
  deletions: Schema.Finite,
  status: Schema.Literals(["added", "deleted", "modified"]).pipe(optional),
}).annotate({ identifier: "FileDiff.LegacyInfo" })
export interface LegacyInfo extends Schema.Schema.Type<typeof LegacyInfo> {}
