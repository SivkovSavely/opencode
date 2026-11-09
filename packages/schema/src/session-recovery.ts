export * as SessionRecovery from "./session-recovery.js"

import { Schema } from "effect"
import { Session } from "./session.js"
import { Project } from "./project.js"
import { Workspace } from "./workspace.js"
import { AbsolutePath, optional } from "./schema.js"

export const Scope = Schema.Struct({
  sessionID: Session.ID,
  projectID: Project.ID,
  directory: AbsolutePath,
  workspaceID: Workspace.ID.pipe(optional),
}).annotate({ identifier: "SessionRecovery.Scope" })
export interface Scope extends Schema.Schema.Type<typeof Scope> {}
export const Warning =
  "Previous effects may have executed or may still run. Inspect external state before repeating actions; continuation does not guarantee exactly-once effects."
export const Continue = Schema.Struct({
  scope: Scope,
  executionID: Schema.String,
  lineage: Schema.String,
  fence: Schema.Int,
  state: Schema.String,
  acknowledgeUncertainEffects: Schema.Literal(true),
  reason: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(2000))),
}).annotate({ identifier: "SessionRecovery.Continue" })
export interface Continue extends Schema.Schema.Type<typeof Continue> {}
export const Status = Schema.Struct({
  state: Schema.String,
  executionID: Schema.NullOr(Schema.String),
  lineage: Schema.NullOr(Schema.String),
  fence: Schema.Int,
  desiredActive: Schema.Boolean,
  liveness: Schema.Literals(["live", "dead", "unknown"]),
  crashAttempts: Schema.Int,
  preparationAttempts: Schema.Int,
  retryAt: Schema.NullOr(Schema.Number),
  preparationRetryAt: Schema.NullOr(Schema.Number),
  warning: Schema.String,
  reconciliation: Schema.Array(
    Schema.Struct({ id: Schema.String, classification: Schema.String, reason: Schema.String }),
  ),
}).annotate({ identifier: "SessionRecovery.Status" })
export interface Status extends Schema.Schema.Type<typeof Status> {}
