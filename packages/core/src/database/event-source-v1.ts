export * as EventSourceV1 from "./event-source-v1.js"

// Core-private encoded V1 contracts at 2931c950db2ac2c499ab10bf509239d1c6c69963.
// These are not native event definitions. Validate encoded JSON without applying defaults or losing source fields.
import { Schema } from "effect"

const string = Schema.String
const finite = Schema.Finite
const integer = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const optional = Schema.optionalKey
const record = Schema.Record(string, Schema.Unknown)
const strings = Schema.Record(string, string)
const session = string.check(Schema.isStartingWith("ses"))
const message = string.check(Schema.isStartingWith("msg"))
const nextMessage = string.check(Schema.isStartingWith("msg_"))
const part = string.check(Schema.isStartingWith("prt"))
const workspace = string.check(Schema.isStartingWith("wrk"))
const model = Schema.Struct({ id: string, providerID: string, variant: optional(string) })
const tokens = Schema.Struct({
  input: finite,
  output: finite,
  reasoning: finite,
  cache: Schema.Struct({ read: finite, write: finite }),
})
const oldTokens = Schema.Struct({ ...tokens.fields, total: optional(finite) })
const providerMetadata = Schema.Record(string, record)
const provider = Schema.Struct({ executed: Schema.Boolean, metadata: optional(providerMetadata) })
const content = Schema.Array(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("text"), text: string }),
    Schema.Struct({ type: Schema.Literal("file"), uri: string, mime: string, name: optional(string) }),
  ]),
)
const unknownError = Schema.Struct({ type: Schema.Literal("unknown"), message: string })
const retryError = Schema.Struct({
  message: string,
  statusCode: optional(finite),
  isRetryable: Schema.Boolean,
  responseHeaders: optional(strings),
  responseBody: optional(string),
  metadata: optional(strings),
})
const source = Schema.Struct({ start: finite, end: finite, text: string })
const file = Schema.Struct({
  uri: string,
  mime: string,
  name: optional(string),
  description: optional(string),
  source: optional(source),
})
const prompt = Schema.Struct({
  text: string,
  files: optional(Schema.Array(file)),
  agents: optional(Schema.Array(Schema.Struct({ name: string, source: optional(source) }))),
  agent: optional(string),
  model: optional(model),
  requestedModel: optional(model),
  selection: optional(
    Schema.Struct({
      inheritActive: optional(Schema.Boolean),
      model: optional(Schema.Struct({ providerID: string, modelID: string })),
      variant: optional(string),
    }),
  ),
})
const diff = Schema.Struct({
  // Later V1 marks partial patches and incomplete counts. Dropping that marker changes their meaning.
  omitted: optional(Schema.Never),
  file: optional(string),
  patch: optional(string),
  additions: finite,
  deletions: finite,
  status: optional(Schema.Literals(["added", "deleted", "modified"])),
})
const error = <const Name extends string, const Fields extends Schema.Struct.Fields>(name: Name, fields: Fields) =>
  Schema.Struct({ name: Schema.Literal(name), data: Schema.Struct(fields) })
const apiError = error("APIError", { ...retryError.fields, statusCode: optional(integer) })
const legacyError = Schema.Union([
  error("ProviderAuthError", { providerID: string, message: string }),
  error("UnknownError", { message: string, ref: optional(string) }),
  error("MessageOutputLengthError", {}),
  error("MessageAbortedError", { message: string }),
  error("StructuredOutputError", { message: string, retries: integer }),
  error("ContextOverflowError", { message: string, responseBody: optional(string) }),
  error("ContentFilterError", { message: string }),
  apiError,
])
const partBase = { id: part, sessionID: session, messageID: message }
const sourceText = Schema.Struct({ value: string, start: finite, end: finite })
const position = Schema.Struct({ line: integer, character: integer })
const fileSource = Schema.Union([
  Schema.Struct({ type: Schema.Literal("file"), text: sourceText, path: string }),
  Schema.Struct({
    type: Schema.Literal("symbol"),
    text: sourceText,
    path: string,
    range: Schema.Struct({ start: position, end: position }),
    name: string,
    kind: integer,
  }),
  Schema.Struct({ type: Schema.Literal("resource"), text: sourceText, clientName: string, uri: string }),
])
const oldFile = Schema.Struct({
  ...partBase,
  type: Schema.Literal("file"),
  mime: string,
  filename: optional(string),
  url: string,
  source: optional(fileSource),
})
const toolState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending"), input: record, raw: string }),
  Schema.Struct({
    status: Schema.Literal("running"),
    input: record,
    title: optional(string),
    metadata: optional(record),
    time: Schema.Struct({ start: integer }),
  }),
  Schema.Struct({
    status: Schema.Literal("completed"),
    input: record,
    output: string,
    title: string,
    metadata: record,
    time: Schema.Struct({ start: integer, end: integer, compacted: optional(integer) }),
    attachments: optional(Schema.Array(oldFile)),
  }),
  Schema.Struct({
    status: Schema.Literal("error"),
    input: record,
    error: string,
    metadata: optional(record),
    time: Schema.Struct({ start: integer, end: integer }),
  }),
])
export const Part = Schema.Union([
  Schema.Struct({
    ...partBase,
    type: Schema.Literal("text"),
    text: string,
    synthetic: optional(Schema.Boolean),
    ignored: optional(Schema.Boolean),
    time: optional(Schema.Struct({ start: integer, end: optional(integer) })),
    metadata: optional(record),
  }),
  Schema.Struct({
    ...partBase,
    type: Schema.Literal("reasoning"),
    text: string,
    metadata: optional(record),
    time: Schema.Struct({ start: integer, end: optional(integer) }),
  }),
  oldFile,
  Schema.Struct({
    ...partBase,
    type: Schema.Literal("agent"),
    name: string,
    source: optional(Schema.Struct({ value: string, start: integer, end: integer })),
  }),
  Schema.Struct({
    ...partBase,
    type: Schema.Literal("compaction"),
    auto: Schema.Boolean,
    overflow: optional(Schema.Boolean),
    tail_start_id: optional(message),
  }),
  Schema.Struct({
    ...partBase,
    type: Schema.Literal("subtask"),
    prompt: string,
    description: string,
    agent: string,
    model: optional(Schema.Struct({ providerID: string, modelID: string })),
    command: optional(string),
  }),
  Schema.Struct({
    ...partBase,
    type: Schema.Literal("retry"),
    attempt: integer,
    error: apiError,
    time: Schema.Struct({ created: integer }),
  }),
  Schema.Struct({ ...partBase, type: Schema.Literal("step-start"), snapshot: optional(string) }),
  Schema.Struct({
    ...partBase,
    type: Schema.Literal("step-finish"),
    reason: string,
    snapshot: optional(string),
    cost: finite,
    tokens: oldTokens,
  }),
  Schema.Struct({
    ...partBase,
    type: Schema.Literal("tool"),
    callID: string,
    tool: string,
    state: toolState,
    metadata: optional(record),
  }),
  Schema.Struct({ ...partBase, type: Schema.Literal("snapshot"), snapshot: string }),
  Schema.Struct({ ...partBase, type: Schema.Literal("patch"), hash: string, files: Schema.Array(string) }),
])
const messageBase = { id: message, sessionID: session }
export const Message = Schema.Union([
  Schema.Struct({
    ...messageBase,
    role: Schema.Literal("user"),
    origin: optional(Schema.Struct({ type: Schema.Literal("scheduled"), scheduleID: string, occurrenceID: string })),
    time: Schema.Struct({ created: finite.check(Schema.isGreaterThanOrEqualTo(0)) }),
    format: optional(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("text") }),
        Schema.Struct({ type: Schema.Literal("json_schema"), schema: record, retryCount: optional(integer) }),
      ]),
    ),
    summary: optional(Schema.Struct({ title: optional(string), body: optional(string), diffs: Schema.Array(diff) })),
    agent: string,
    model: Schema.Struct({ providerID: string, modelID: string, variant: optional(string) }),
    system: optional(string),
    tools: optional(Schema.Record(string, Schema.Boolean)),
  }),
  Schema.Struct({
    ...messageBase,
    role: Schema.Literal("assistant"),
    time: Schema.Struct({ created: integer, completed: optional(integer) }),
    error: optional(legacyError),
    parentID: message,
    modelID: string,
    providerID: string,
    mode: string,
    agent: string,
    path: Schema.Struct({ cwd: string, root: string }),
    summary: optional(Schema.Boolean),
    cost: finite,
    tokens: oldTokens,
    structured: optional(Schema.Unknown),
    variant: optional(string),
    finish: optional(string),
  }),
])
export const Session = Schema.Struct({
  id: session,
  slug: string,
  projectID: string,
  bookmarked: optional(Schema.Boolean),
  workspaceID: optional(workspace),
  directory: string,
  path: optional(string),
  parentID: optional(session),
  summary: optional(
    Schema.Struct({ additions: finite, deletions: finite, files: finite, diffs: optional(Schema.Array(diff)) }),
  ),
  cost: optional(finite),
  tokens: optional(tokens),
  share: optional(Schema.Struct({ url: string })),
  title: string,
  agent: optional(string),
  model: optional(model),
  version: string,
  metadata: optional(record),
  time: Schema.Struct({
    created: integer,
    updated: integer,
    compacting: optional(integer),
    archived: optional(finite),
  }),
  permission: optional(
    Schema.Array(
      Schema.Struct({ permission: string, pattern: string, action: Schema.Literals(["allow", "deny", "ask"]) }),
    ),
  ),
  revert: optional(
    Schema.Struct({ messageID: message, partID: optional(part), snapshot: optional(string), diff: optional(string) }),
  ),
})

// Encoded projected messages at the same pin, not the current native message union.
const observedMillis = finite.check(Schema.isBetween({ minimum: -8640000000000000, maximum: 8640000000000000 }))
const observedTime = Schema.Struct({ created: observedMillis, completed: optional(observedMillis) })
const projectedBase = { id: nextMessage, metadata: optional(record), time: Schema.Struct({ created: observedMillis }) }
const projectedToolState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending"), input: string }),
  Schema.Struct({ status: Schema.Literal("running"), input: record, structured: record, content }),
  Schema.Struct({
    status: Schema.Literal("completed"),
    input: record,
    structured: record,
    content,
    attachments: optional(Schema.Array(file)),
    outputPaths: optional(Schema.Array(string)),
    result: optional(Schema.Unknown),
  }),
  Schema.Struct({
    status: Schema.Literal("error"),
    input: record,
    structured: record,
    content,
    error: unknownError,
    result: optional(Schema.Unknown),
  }),
])
export const ProjectedMessage = Schema.Union([
  Schema.Struct({ ...projectedBase, type: Schema.Literal("agent-switched"), agent: string }),
  Schema.Struct({ ...projectedBase, type: Schema.Literal("model-switched"), model }),
  Schema.Struct({ ...projectedBase, type: Schema.Literal("user"), ...prompt.fields }),
  Schema.Struct({ ...projectedBase, type: Schema.Literal("synthetic"), sessionID: session, text: string }),
  Schema.Struct({ ...projectedBase, type: Schema.Literal("system"), text: string }),
  Schema.Struct({
    ...projectedBase,
    type: Schema.Literal("shell"),
    callID: string,
    command: string,
    output: string,
    time: observedTime,
  }),
  Schema.Struct({
    ...projectedBase,
    type: Schema.Literal("assistant"),
    agent: string,
    model,
    time: observedTime,
    content: Schema.Array(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("text"), id: string, text: string }),
        Schema.Struct({
          type: Schema.Literal("reasoning"),
          id: string,
          text: string,
          providerMetadata: optional(providerMetadata),
          time: optional(observedTime),
        }),
        Schema.Struct({
          type: Schema.Literal("tool"),
          id: string,
          name: string,
          provider: optional(
            Schema.Struct({
              executed: Schema.Boolean,
              metadata: optional(providerMetadata),
              resultMetadata: optional(providerMetadata),
            }),
          ),
          state: projectedToolState,
          time: Schema.Struct({ ...observedTime.fields, ran: optional(finite), pruned: optional(finite) }),
        }),
      ]),
    ),
    snapshot: optional(
      Schema.Struct({ start: optional(string), end: optional(string), files: optional(Schema.Array(string)) }),
    ),
    finish: optional(string),
    cost: optional(finite),
    tokens: optional(tokens),
    error: optional(unknownError),
  }),
  Schema.Struct({
    ...projectedBase,
    type: Schema.Literal("compaction"),
    reason: Schema.Literals(["auto", "manual"]),
    summary: string,
    recent: string,
  }),
])
export const Input = Schema.Struct({
  id: nextMessage,
  session_id: session,
  prompt,
  delivery: Schema.Literals(["queue", "steer"]),
  admitted_seq: integer,
  promoted_seq: Schema.NullOr(integer),
  time_created: finite,
})
const base = {
  sessionID: session,
  timestamp: finite.check(Schema.isBetween({ minimum: -8640000000000000, maximum: 8640000000000000 })),
}
const messageBaseNext = { ...base, messageID: nextMessage }
const assistant = { ...base, assistantMessageID: nextMessage }
const tool = { ...assistant, callID: string }
const promptFields = { ...messageBaseNext, prompt, delivery: Schema.Literals(["steer", "queue"]) }
const revert = Schema.Struct({
  messageID: nextMessage,
  partID: optional(string),
  snapshot: optional(string),
  diff: optional(string),
  files: optional(
    Schema.Array(
      Schema.Struct({
        path: string,
        status: Schema.Literals(["added", "modified", "deleted"]),
        additions: integer,
        deletions: integer,
        patch: string,
      }),
    ),
  ),
})
export const SnapshotSession = Schema.Struct({
  ...Session.fields,
  // The shared physical Session row also stores next-message revert boundaries and file diffs.
  revert: optional(Schema.Struct({ ...revert.fields, messageID: message })),
})

export const Payloads = {
  "session.created.1": Schema.Struct({ sessionID: session, info: Session }),
  "session.updated.1": Schema.Struct({
    sessionID: session,
    info: Session,
    updatedFields: optional(Schema.Array(Schema.Literal("bookmarked"))),
  }),
  "session.deleted.1": Schema.Struct({ sessionID: session, info: Session }),
  "message.updated.1": Schema.Struct({ sessionID: session, info: Message }),
  "message.removed.1": Schema.Struct({ sessionID: session, messageID: message }),
  "message.part.updated.1": Schema.Struct({ sessionID: session, part: Part, time: finite }),
  "message.part.removed.1": Schema.Struct({ sessionID: session, messageID: message, partID: part }),
  "session.next.agent.switched.1": Schema.Struct({ ...messageBaseNext, agent: string }),
  "session.next.model.switched.1": Schema.Struct({ ...messageBaseNext, model }),
  "session.next.moved.1": Schema.Struct({
    ...base,
    location: Schema.Struct({ directory: string, workspaceID: optional(workspace) }),
    subdirectory: optional(string),
  }),
  "session.next.prompted.1": Schema.Struct(promptFields),
  "session.next.prompt.admitted.1": Schema.Struct(promptFields),
  "session.next.context.updated.1": Schema.Struct({ ...messageBaseNext, text: string }),
  "session.next.synthetic.1": Schema.Struct({ ...messageBaseNext, text: string }),
  "session.next.shell.started.1": Schema.Struct({ ...messageBaseNext, callID: string, command: string }),
  "session.next.shell.ended.1": Schema.Struct({ ...base, callID: string, output: string }),
  "session.next.step.started.1": Schema.Struct({ ...assistant, agent: string, model, snapshot: optional(string) }),
  "session.next.step.ended.2": Schema.Struct({
    ...assistant,
    finish: string,
    cost: finite,
    tokens,
    snapshot: optional(string),
    files: optional(Schema.Array(string)),
  }),
  "session.next.step.failed.2": Schema.Struct({ ...assistant, error: unknownError }),
  "session.next.text.started.1": Schema.Struct({ ...assistant, textID: string }),
  "session.next.text.ended.1": Schema.Struct({ ...assistant, textID: string, text: string }),
  "session.next.tool.input.started.1": Schema.Struct({ ...tool, name: string }),
  "session.next.tool.input.ended.1": Schema.Struct({ ...tool, text: string }),
  "session.next.tool.called.1": Schema.Struct({ ...tool, tool: string, input: record, provider }),
  "session.next.tool.progress.1": Schema.Struct({ ...tool, structured: record, content }),
  "session.next.tool.success.1": Schema.Struct({
    ...tool,
    structured: record,
    content,
    outputPaths: optional(Schema.Array(string)),
    result: optional(Schema.Unknown),
    provider,
  }),
  "session.next.tool.failed.1": Schema.Struct({
    ...tool,
    error: unknownError,
    result: optional(Schema.Unknown),
    provider,
  }),
  "session.next.reasoning.started.1": Schema.Struct({
    ...assistant,
    reasoningID: string,
    providerMetadata: optional(providerMetadata),
  }),
  "session.next.reasoning.ended.1": Schema.Struct({
    ...assistant,
    reasoningID: string,
    text: string,
    providerMetadata: optional(providerMetadata),
  }),
  "session.next.retried.1": Schema.Struct({ ...base, attempt: finite, error: retryError }),
  "session.next.compaction.started.1": Schema.Struct({
    ...messageBaseNext,
    reason: Schema.Literals(["auto", "manual"]),
  }),
  "session.next.compaction.ended.1": Schema.Struct({
    ...messageBaseNext,
    reason: Schema.Literals(["auto", "manual"]),
    text: string,
    recent: string,
  }),
  "session.next.revert.staged.1": Schema.Struct({ ...base, revert }),
  "session.next.revert.cleared.1": Schema.Struct(base),
  "session.next.revert.committed.1": Schema.Struct({ ...messageBaseNext }),
} as const

export type Type = keyof typeof Payloads
export const Manifest = new Map(
  Object.entries(Payloads).map(([type, schema]) => [type, Schema.decodeUnknownSync(schema)]),
)
