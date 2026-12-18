import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Permission } from "@/permission"
import { SessionV1 } from "@opencode-ai/core/v1/session"

import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { SessionQueueV1 } from "@opencode-ai/schema/v1/session-queue"
import { SessionHandoffV1 } from "@opencode-ai/schema/v1/session-handoff"
import { SessionDcpV1 } from "@opencode-ai/schema/v1/session-dcp"
import { HandoffErrors } from "../handoff-errors"
import { SessionRevert } from "@/session/revert"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Snapshot } from "@/snapshot"
import { Schema, Struct } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
  WorkspaceRoutingQueryFields,
} from "../middleware/workspace-routing"
import {
  ApiNotFoundError,
  ConflictError,
  ForbiddenError,
  InvalidRequestError,
  PermissionNotFoundError,
  SessionBusyError,
  SessionNotFoundError,
} from "../errors"
import { described } from "./metadata"
import { QueryBoolean } from "./query"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

const root = "/session"
export const ExecutionQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  queueID: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  userMessageID: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
})
export const ListQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  scope: Schema.optional(Schema.Literals(["project"])),
  path: Schema.optional(Schema.String),
  roots: Schema.optional(QueryBoolean),
  start: Schema.optional(Schema.NumberFromString),
  search: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.NumberFromString),
})
export const DiffQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  ...Struct.omit(SessionSummary.DiffInput.fields, ["sessionID"]),
})
export const MessagesQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  limit: Schema.optional(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  before: Schema.optional(Schema.String),
})
export const StatusMap = Schema.Record(Schema.String, SessionStatus.Info)
export const UpdatePayload = Schema.Struct({
  title: Schema.optional(Schema.String),
  bookmarked: Schema.optional(Schema.Boolean),
  metadata: Schema.optional(Session.Metadata),
  permission: Schema.optional(PermissionV1.Ruleset),
  time: Schema.optional(
    Schema.Struct({
      archived: Schema.optional(Session.ArchivedTimestamp),
    }),
  ),
})
export const ForkPayload = Schema.Struct(Struct.omit(Session.ForkInput.fields, ["sessionID"]))
export const InitPayload = Schema.Struct({
  modelID: ModelV2.ID,
  providerID: ProviderV2.ID,
  messageID: MessageID,
})
export const SummarizePayload = Schema.Struct({
  providerID: ProviderV2.ID,
  modelID: ModelV2.ID,
  auto: Schema.optional(Schema.Boolean),
})
export const PromptPayload = Schema.Struct(Struct.omit(SessionPrompt.PromptInput.fields, ["sessionID"]))
const WorkerNudgePrompt = Schema.Struct(Struct.omit(PromptPayload.fields, ["messageID", "noReply", "idempotent"]))
export const WorkerStatus = Schema.Struct({
  active: Schema.NullOr(Schema.String),
  promptID: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  held: Schema.Boolean,
  stopping: Schema.Boolean,
  version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
})
export const WorkerAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("nudge"),
    head: Schema.NullOr(Schema.String),
    expiresAt: Schema.Number.check(Schema.isFinite().abort()),
    prompt: WorkerNudgePrompt,
  }),
  Schema.Struct({ action: Schema.Literal("steer"), active: Schema.String, text: Schema.String }),
  Schema.Struct({ action: Schema.Literal("stop"), version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)) }),
  Schema.Struct({ action: Schema.Literal("resume"), version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)) }),
])
export const WorkerResult = Schema.Struct({ status: Schema.String })
export const CommandPayload = Schema.Struct(Struct.omit(SessionPrompt.CommandInput.fields, ["sessionID"]))
export const ShellPayload = Schema.Struct(Struct.omit(SessionPrompt.ShellInput.fields, ["sessionID"]))
export const RevertPayload = Schema.Struct(Struct.omit(SessionRevert.RevertInput.fields, ["sessionID"]))
export const PermissionResponsePayload = Schema.Struct({
  response: PermissionV1.Reply,
})

export const SessionPaths = {
  list: root,
  status: `${root}/status`,
  get: `${root}/:sessionID`,
  dcp: `${root}/:sessionID/dcp`,
  children: `${root}/:sessionID/children`,
  todo: `${root}/:sessionID/todo`,
  diff: `${root}/:sessionID/diff`,
  messages: `${root}/:sessionID/message`,
  message: `${root}/:sessionID/message/:messageID`,
  create: root,
  remove: `${root}/:sessionID`,
  update: `${root}/:sessionID`,
  fork: `${root}/:sessionID/fork`,
  abort: `${root}/:sessionID/abort`,
  retire: `${root}/:sessionID/retire`,
  share: `${root}/:sessionID/share`,
  init: `${root}/:sessionID/init`,
  summarize: `${root}/:sessionID/summarize`,
  prompt: `${root}/:sessionID/message`,
  retry: `${root}/:sessionID/retry`,
  promptAsync: `${root}/:sessionID/prompt_async`,
  worker: `${root}/:sessionID/worker`,
  queue: `${root}/:sessionID/queue`,
  queueFlush: `${root}/:sessionID/queue/flush`,
  execution: `${root}/:sessionID/execution`,
  cooperativePause: `${root}/:sessionID/execution/pause`,
  cooperativeResume: `${root}/:sessionID/execution/resume`,
  enrollment: `${root}/:sessionID/enrollment`,
  modelControl: `${root}/:sessionID/model-control`,
  recovery: `${root}/:sessionID/recovery`,
  recoverySettlement: `${root}/:sessionID/recovery/:recoveryRequestID/settlement`,
  handoffReceipt: `${root}/:sessionID/handoff/:requestID`,
  command: `${root}/:sessionID/command`,
  shell: `${root}/:sessionID/shell`,
  revert: `${root}/:sessionID/revert`,
  unrevert: `${root}/:sessionID/unrevert`,
  permissions: `${root}/:sessionID/permissions/:permissionID`,
  deleteMessage: `${root}/:sessionID/message/:messageID`,
  deletePart: `${root}/:sessionID/message/:messageID/part/:partID`,
  updatePart: `${root}/:sessionID/message/:messageID/part/:partID`,
} as const

export const SessionApi = HttpApi.make("session")
  .add(
    HttpApiGroup.make("session")
      .add(
        HttpApiEndpoint.get("dcp", SessionPaths.dcp, {
          params: { sessionID: SessionID.check(Schema.isPattern(/^ses_[A-Za-z0-9_-]{1,124}$/)) },
          query: WorkspaceRoutingQuery,
          success: SessionDcpV1.Snapshot,
          error: [HttpApiError.BadRequest, ApiNotFoundError, ForbiddenError, InvalidRequestError],
        }).annotateMerge(OpenApi.annotations({ identifier: "session.dcp", summary: "Get saved DCP context state" })),
        HttpApiEndpoint.get("execution", SessionPaths.execution, {
          params: { sessionID: SessionID },
          query: ExecutionQuery,
          success: SessionHandoffV1.ExecutionView,
          error: HandoffErrors,
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.execution", summary: "Get queue action execution" }),
        ),
        HttpApiEndpoint.post("enrollQueueAction", SessionPaths.enrollment, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: SessionHandoffV1.EnrollRequest,
          success: SessionHandoffV1.EnrollmentReceipt,
          error: HandoffErrors,
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.enrollQueueAction", summary: "Enroll a queue action" }),
        ),
        HttpApiEndpoint.post("modelControl", SessionPaths.modelControl, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: SessionHandoffV1.ControlRequest,
          success: SessionHandoffV1.ControlReceipt,
          error: HandoffErrors,
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.modelControl", summary: "Control the queue action model" }),
        ),
        HttpApiEndpoint.post("recoverQueueAction", SessionPaths.recovery, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: SessionHandoffV1.RecoveryRequest,
          success: SessionHandoffV1.ControlReceipt,
          error: HandoffErrors,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.recoverQueueAction",
            summary: "Recover an enrolled queue action",
          }),
        ),
        HttpApiEndpoint.post("settleRecovery", SessionPaths.recoverySettlement, {
          params: { sessionID: SessionID, recoveryRequestID: Schema.String.check(Schema.isNonEmpty()) },
          query: WorkspaceRoutingQuery,
          payload: SessionHandoffV1.RecoverySettlementRequest,
          success: SessionHandoffV1.RecoverySettlementReceipt,
          error: HandoffErrors,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.settleRecovery",
            summary: "Settle an exact completed recovery queue",
          }),
        ),
        HttpApiEndpoint.get("handoffReceipt", SessionPaths.handoffReceipt, {
          params: { sessionID: SessionID, requestID: Schema.String.check(Schema.isNonEmpty()) },
          query: WorkspaceRoutingQuery,
          success: SessionHandoffV1.Receipt,
          error: HandoffErrors,
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.handoffReceipt", summary: "Get a durable handoff receipt" }),
        ),
        HttpApiEndpoint.post("cooperativePause", SessionPaths.cooperativePause, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: SessionHandoffV1.PauseRequest,
          success: SessionHandoffV1.CooperativePauseReceipt,
          error: HandoffErrors,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.cooperativePause",
            summary: "Cooperatively pause the original queue action",
          }),
        ),
        HttpApiEndpoint.post("cooperativeResume", SessionPaths.cooperativeResume, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: SessionHandoffV1.ResumeRequest,
          success: SessionHandoffV1.CooperativeResumeReceipt,
          error: HandoffErrors,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.cooperativeResume",
            summary: "Explicitly resume a cooperatively paused action",
          }),
        ),
        HttpApiEndpoint.get("list", SessionPaths.list, {
          query: ListQuery,
          success: described(Schema.Array(Session.Info), "List of sessions"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.list",
            summary: "List sessions",
            description: "Get a list of all OpenCode sessions, sorted by most recently updated.",
          }),
        ),
        HttpApiEndpoint.get("status", SessionPaths.status, {
          query: WorkspaceRoutingQuery,
          success: described(StatusMap, "Get session status"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.status",
            summary: "Get session status",
            description: "Retrieve the current status of all sessions, including active, idle, and completed states.",
          }),
        ),
        HttpApiEndpoint.get("get", SessionPaths.get, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Session.Info, "Get session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.get",
            summary: "Get session",
            description: "Retrieve detailed information about a specific OpenCode session.",
          }),
        ),
        HttpApiEndpoint.get("children", SessionPaths.children, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(Session.Info), "List of children"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.children",
            summary: "Get session children",
            description: "Retrieve all child sessions that were forked from the specified parent session.",
          }),
        ),
        HttpApiEndpoint.get("todo", SessionPaths.todo, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(Todo.Info), "Todo list"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.todo",
            summary: "Get session todos",
            description: "Retrieve the todo list associated with a specific session, showing tasks and action items.",
          }),
        ),
        HttpApiEndpoint.get("diff", SessionPaths.diff, {
          params: { sessionID: SessionID },
          query: DiffQuery,
          success: described(Schema.Array(Snapshot.FileDiff), "Successfully retrieved diff"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.diff",
            summary: "Get message diff",
            description: "Get the file changes (diff) that resulted from a specific user message in the session.",
          }),
        ),
        HttpApiEndpoint.get("messages", SessionPaths.messages, {
          params: { sessionID: SessionID },
          query: MessagesQuery,
          success: described(Schema.Array(SessionV1.WithParts), "List of messages"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.messages",
            summary: "Get session messages",
            description: "Retrieve all messages in a session, including user prompts and AI responses.",
          }),
        ),
        HttpApiEndpoint.get("message", SessionPaths.message, {
          params: { sessionID: SessionID, messageID: MessageID },
          query: WorkspaceRoutingQuery,
          success: described(SessionV1.WithParts, "Message"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.message",
            summary: "Get message",
            description: "Retrieve a specific message from a session by its message ID.",
          }),
        ),
        HttpApiEndpoint.post("create", SessionPaths.create, {
          query: WorkspaceRoutingQuery,
          payload: [HttpApiSchema.NoContent, Session.CreateInput],
          success: described(Session.Info, "Successfully created session"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.create",
            summary: "Create session",
            description: "Create a new OpenCode session for interacting with AI assistants and managing conversations.",
          }),
        ),
        HttpApiEndpoint.delete("remove", SessionPaths.remove, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Successfully deleted session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.delete",
            summary: "Delete session",
            description: "Delete a session and permanently remove all associated data, including messages and history.",
          }),
        ),
        HttpApiEndpoint.patch("update", SessionPaths.update, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: UpdatePayload,
          success: described(Session.Info, "Successfully updated session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.update",
            summary: "Update session",
            description: "Update properties of an existing session, such as title or other metadata.",
          }),
        ),
        HttpApiEndpoint.post("fork", SessionPaths.fork, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: [HttpApiSchema.NoContent, ForkPayload],
          success: described(Session.Info, "200"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.fork",
            summary: "Fork session",
            description: "Create a new session by forking an existing session at a specific message point.",
          }),
        ),
        HttpApiEndpoint.post("abort", SessionPaths.abort, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Aborted session"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.abort",
            summary: "Abort session",
            description: "Abort an active session and stop any ongoing AI processing or command execution.",
          }),
        ),
        HttpApiEndpoint.post("retire", SessionPaths.retire, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: Schema.Struct({
            rootSessionID: Schema.String,
            sessionIDs: Schema.Array(Schema.String),
            commandStatus: Schema.Literals(["draining", "drained", "unknown"]),
            membershipCoverage: Schema.optional(Schema.Literals(["attested-partial", "observed-partial"])),
            historicalCleanup: Schema.optional(Schema.Literal("unknown")),
            evidenceHash: Schema.optional(Schema.String),
          }),
          error: [SessionNotFoundError, ConflictError, HttpApiError.ServiceUnavailable],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.retire",
            summary: "Retire session root",
            description:
              "Permanently prevent new work for a session root and its descendants. External command status is unknown.",
          }),
        ),
        HttpApiEndpoint.post("retry", SessionPaths.retry, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: Schema.Struct({ attempt: Schema.Number, next: Schema.Number }),
          success: described(Schema.Struct({ accepted: Schema.Boolean }), "Manual retry result"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.retry",
            summary: "Retry session now",
            description:
              "Wake the currently scheduled retry for this session, if its attempt and deadline still match.",
          }),
        ),
        HttpApiEndpoint.post("init", SessionPaths.init, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: InitPayload,
          success: described(Schema.Boolean, "200"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.init",
            summary: "Initialize session",
            description:
              "Analyze the current application and create an AGENTS.md file with project-specific agent configurations.",
          }),
        ),
        HttpApiEndpoint.post("share", SessionPaths.share, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Session.Info, "Successfully shared session"),
          error: [HttpApiError.InternalServerError, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.share",
            summary: "Share session",
            description: "Create a shareable link for a session, allowing others to view the conversation.",
          }),
        ),
        HttpApiEndpoint.delete("unshare", SessionPaths.share, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Session.Info, "Successfully unshared session"),
          error: [HttpApiError.InternalServerError, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.unshare",
            summary: "Unshare session",
            description: "Remove the shareable link for a session, making it private again.",
          }),
        ),
        HttpApiEndpoint.post("summarize", SessionPaths.summarize, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: SummarizePayload,
          success: described(Schema.Boolean, "Summarized session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, ConflictError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.summarize",
            summary: "Summarize session",
            description: "Generate a concise summary of the session using AI compaction to preserve key information.",
          }),
        ),
        HttpApiEndpoint.post("prompt", SessionPaths.prompt, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: PromptPayload,
          success: described(SessionV1.WithParts, "Created message"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, ConflictError, InvalidRequestError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.prompt",
            summary: "Send message",
            description: "Create and send a new message to a session, streaming the AI response.",
          }),
        ),
        HttpApiEndpoint.post("promptAsync", SessionPaths.promptAsync, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: PromptPayload,
          success: described(HttpApiSchema.NoContent, "Prompt accepted"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, ConflictError, InvalidRequestError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.prompt_async",
            summary: "Send async message",
            description:
              "Create and send a new message to a session asynchronously, starting the session if needed and returning immediately.",
          }),
        ),
        HttpApiEndpoint.get("worker", SessionPaths.worker, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: WorkerStatus,
          error: [ApiNotFoundError, SessionNotFoundError, ForbiddenError, ConflictError, InvalidRequestError],
        }).annotateMerge(OpenApi.annotations({ identifier: "session.worker", summary: "Get worker control state" })),
        HttpApiEndpoint.post("workerControl", SessionPaths.worker, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: WorkerAction,
          success: WorkerResult,
          error: [
            HttpApiError.BadRequest,
            ApiNotFoundError,
            SessionNotFoundError,
            ForbiddenError,
            ConflictError,
            InvalidRequestError,
          ],
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.workerControl", summary: "Control an OpenCode worker root" }),
        ),
        HttpApiEndpoint.get("queueList", SessionPaths.queue, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: SessionQueueV1.Snapshot,
          error: [SessionNotFoundError, ForbiddenError, ConflictError, InvalidRequestError],
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.queueList", summary: "List pending session inputs" }),
        ),
        HttpApiEndpoint.post("queueSubmit", SessionPaths.queue, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: Schema.Struct(SessionQueueV1.Submit.fields),
          success: SessionQueueV1.Snapshot,
          error: [SessionNotFoundError, ForbiddenError, ConflictError, InvalidRequestError],
        }).annotateMerge(OpenApi.annotations({ identifier: "session.queueSubmit", summary: "Queue a session input" })),
        HttpApiEndpoint.patch("queueUpdate", SessionPaths.queue, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: Schema.Struct(SessionQueueV1.Update.fields),
          success: SessionQueueV1.Snapshot,
          error: [SessionNotFoundError, ForbiddenError, ConflictError, InvalidRequestError],
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.queueUpdate", summary: "Manage pending session inputs" }),
        ),
        HttpApiEndpoint.post("queueFlush", SessionPaths.queueFlush, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: SessionQueueV1.Snapshot,
          error: [SessionNotFoundError, ForbiddenError, ConflictError, InvalidRequestError],
        }).annotateMerge(
          OpenApi.annotations({ identifier: "session.queueFlush", summary: "Explicitly flush queued session inputs" }),
        ),
        HttpApiEndpoint.post("command", SessionPaths.command, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: CommandPayload,
          success: described(SessionV1.WithParts, "Created message"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, ConflictError, InvalidRequestError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.command",
            summary: "Send command",
            description: "Send a new command to a session for execution by the AI assistant.",
          }),
        ),
        HttpApiEndpoint.post("shell", SessionPaths.shell, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: ShellPayload,
          success: described(SessionV1.WithParts, "Created message"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionBusyError, ConflictError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.shell",
            summary: "Run shell command",
            description: "Execute a shell command within the session context and return the AI's response.",
          }),
        ),
        HttpApiEndpoint.post("revert", SessionPaths.revert, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: RevertPayload,
          success: described(Session.Info, "Updated session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionBusyError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.revert",
            summary: "Revert message",
            description:
              "Revert a specific message in a session, undoing its effects and restoring the previous state.",
          }),
        ),
        HttpApiEndpoint.post("unrevert", SessionPaths.unrevert, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Session.Info, "Updated session"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionBusyError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.unrevert",
            summary: "Restore reverted messages",
            description: "Restore all previously reverted messages in a session.",
          }),
        ),
        HttpApiEndpoint.post("permissionRespond", SessionPaths.permissions, {
          params: { sessionID: SessionID, permissionID: PermissionV1.ID },
          query: WorkspaceRoutingQuery,
          payload: PermissionResponsePayload,
          success: described(Schema.Boolean, "Permission processed successfully"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, PermissionNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "permission.respond",
            summary: "Respond to permission",
            description: "Approve or deny a permission request from the AI assistant.",
            deprecated: true,
          }),
        ),
        HttpApiEndpoint.delete("deleteMessage", SessionPaths.deleteMessage, {
          params: { sessionID: SessionID, messageID: MessageID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Successfully deleted message"),
          error: [HttpApiError.BadRequest, ApiNotFoundError, SessionBusyError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "session.deleteMessage",
            summary: "Delete message",
            description:
              "Permanently delete a specific message and all of its parts from a session without reverting file changes.",
          }),
        ),
        HttpApiEndpoint.delete("deletePart", SessionPaths.deletePart, {
          params: { sessionID: SessionID, messageID: MessageID, partID: PartID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Successfully deleted part"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "part.delete",
            description: "Delete a part from a message.",
          }),
        ),
        HttpApiEndpoint.patch("updatePart", SessionPaths.updatePart, {
          params: { sessionID: SessionID, messageID: MessageID, partID: PartID },
          query: WorkspaceRoutingQuery,
          payload: SessionV1.Part,
          success: described(SessionV1.Part, "Successfully updated part"),
          error: [HttpApiError.BadRequest, ApiNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "part.update",
            description: "Update a part in a message.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "session",
          description: "Experimental HttpApi session routes.",
        }),
      )
      .middleware(InstanceContextMiddleware)
      .middleware(WorkspaceRoutingMiddleware)
      .middleware(Authorization),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "opencode experimental HttpApi",
      version: "0.0.1",
      description: "Experimental HttpApi surface for selected instance routes.",
    }),
  )
