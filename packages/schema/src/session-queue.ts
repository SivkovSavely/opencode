export * as SessionQueue from "./session-queue.js"

import { Schema } from "effect"
import { Agent } from "./agent.js"
import { Model } from "./model.js"
import { PromptInput } from "./prompt-input.js"
import { NonNegativeInt, optional } from "./schema.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"
import { Event } from "./event.js"

const Identity = Schema.String.check(Schema.isMinLength(1))
const common = { agent: Agent.ID, model: Model.Ref }

export const Format = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text") }),
  Schema.Struct({
    type: Schema.Literal("json_schema"),
    schema: Schema.Record(Schema.String, Schema.Json),
    retryCount: NonNegativeInt.pipe(optional),
  }),
]).annotate({ identifier: "SessionQueue.Format" })
export type Format = typeof Format.Type

export const Selection = Schema.Struct({
  ...common,
  system: Schema.String.pipe(optional),
  format: Format.pipe(optional),
  tools: Schema.Record(Schema.String, Schema.Boolean).pipe(optional),
}).annotate({ identifier: "SessionQueue.Selection" })
export interface Selection extends Schema.Schema.Type<typeof Selection> {}

export const Subtask = Schema.Struct({
  agent: Agent.ID,
  prompt: Schema.String,
  description: Schema.String,
  model: Model.Ref.pipe(optional),
  files: PromptInput.Prompt.fields.files,
  agents: PromptInput.Prompt.fields.agents,
  skills: PromptInput.Prompt.fields.skills,
}).annotate({ identifier: "SessionQueue.Subtask" })
export interface Subtask extends Schema.Schema.Type<typeof Subtask> {}

export const Payload = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("prompt"),
    ...common,
    ...PromptInput.Prompt.fields,
    subtasks: Schema.Array(Subtask).pipe(optional),
    system: Schema.String.pipe(optional),
    format: Format.pipe(optional),
    tools: Schema.Record(Schema.String, Schema.Boolean).pipe(optional),
  }),
  Schema.Struct({
    kind: Schema.Literal("command"),
    ...common,
    command: Schema.String,
    arguments: Schema.String,
    files: Schema.Array(PromptInput.FileAttachment).pipe(optional),
    agents: PromptInput.Prompt.fields.agents,
    skills: PromptInput.Prompt.fields.skills,
    /** Authored overrides take precedence over command/agent defaults; absence retains native defaults. */
    selection: Schema.Struct({
      model: Model.Ref.pipe(optional),
      variant: Model.VariantID.pipe(optional),
    }).pipe(optional),
  }),
  Schema.Struct({ kind: Schema.Literal("shell"), ...common, command: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("compact"), ...common }),
]).annotate({ identifier: "SessionQueue.Payload" })
export type Payload = typeof Payload.Type

export const Delivery = Schema.Literals(["queue", "steer"]).annotate({ identifier: "SessionQueue.Delivery" })
export type Delivery = typeof Delivery.Type
export const State = Schema.Literals(["pending", "claimed", "uncertain", "delivered", "deleted"]).annotate({
  identifier: "SessionQueue.State",
})
export type State = typeof State.Type

export const Submit = Schema.Struct({
  id: Identity,
  selection: PromptInput.Selection.pipe(optional),
  payload: Payload,
  delivery: Delivery.pipe(optional),
  front: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "SessionQueue.Submit" })
export interface Submit extends Schema.Schema.Type<typeof Submit> {}

export const Entry = Schema.Struct({
  id: Identity,
  sessionID: SessionID,
  payload: Payload,
  delivery: Delivery,
  state: State,
  position: Schema.Int,
  created: NonNegativeInt,
  messageID: SessionMessage.ID.pipe(optional),
  effect: Schema.Literals(["unconfirmed", "completed", "uncertain"]).pipe(optional),
}).annotate({ identifier: "SessionQueue.Entry" })
export interface Entry extends Schema.Schema.Type<typeof Entry> {}

export const Snapshot = Schema.Struct({
  sessionID: SessionID,
  revision: NonNegativeInt,
  paused: Schema.Boolean,
  blocked: Schema.Boolean,
  items: Schema.Array(Entry),
  legacyImport: Schema.Struct({
    status: Schema.Literals(["completed", "partial", "invalid"]),
    diagnostics: Schema.Array(Schema.String),
  }).pipe(optional),
}).annotate({ identifier: "SessionQueue.Snapshot" })
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}

export const Mutation = Schema.Union([
  Schema.Struct({ action: Schema.Literal("pause"), paused: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("unblock") }),
  Schema.Struct({ action: Schema.Literal("clear") }),
  Schema.Struct({ action: Schema.Literal("delete"), id: Identity }),
  Schema.Struct({ action: Schema.Literal("convert"), id: Identity, delivery: Delivery }),
  Schema.Struct({ action: Schema.Literal("reorder"), delivery: Delivery, ids: Schema.Array(Identity) }),
  Schema.Struct({
    action: Schema.Literal("reconcile"),
    id: Identity,
    decision: Schema.Literals(["retry", "discard"]),
    reason: Identity,
    acknowledgePossibleDuplicateEffects: Schema.Literal(true),
  }),
]).annotate({ identifier: "SessionQueue.Mutation" })
export type Mutation = typeof Mutation.Type

export const Update = Schema.Struct({ revision: NonNegativeInt, mutation: Mutation }).annotate({
  identifier: "SessionQueue.Update",
})
export interface Update extends Schema.Schema.Type<typeof Update> {}

/** Advisory invalidation only. Always refetch; this is not execution authorization. */
export const Changed = Event.ephemeral({
  type: "session.queue.changed",
  schema: { sessionID: SessionID, revision: NonNegativeInt },
})
export const Definitions = Event.inventory(Changed)
