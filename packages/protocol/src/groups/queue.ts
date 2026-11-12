import { SessionQueue } from "@opencode/schema/session-queue"
import { Session } from "@opencode/schema/session"
import { RuntimeDrainingError } from "@opencode/schema/session-retirement"
import { Project } from "@opencode/schema/project"
import { Workspace } from "@opencode/schema/workspace"
import { optional, AbsolutePath } from "@opencode/schema/schema"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { ConflictError, ForbiddenError, InvalidRequestError, SessionNotFoundError } from "../errors.js"

export const Scope = Schema.Struct({
  sessionID: Session.ID,
  projectID: Project.ID,
  directory: AbsolutePath,
  workspaceID: Workspace.ID.pipe(optional),
}).annotate({ identifier: "SessionQueue.Scope" })

const error = [ConflictError, ForbiddenError, InvalidRequestError, SessionNotFoundError, RuntimeDrainingError] as const
const annotations = (method: string) =>
  OpenApi.annotations({
    identifier: `experimental.queue.${method}`,
    summary: `Queue ${method}`,
    description:
      "Experimental: may change without compatibility guarantees. Queue events invalidate this authoritative snapshot; they never authorize execution.",
  })
export const QueueEndpoints = [
  HttpApiEndpoint.get("queue.snapshot", "/api/experimental/queue", {
    query: Scope,
    success: Schema.Struct({ data: SessionQueue.Snapshot }),
    error,
  }).annotateMerge(annotations("snapshot")),
  HttpApiEndpoint.post("queue.submit", "/api/experimental/queue", {
    payload: Schema.Struct({ scope: Scope, input: SessionQueue.Submit, wake: Schema.Boolean.pipe(optional) }),
    success: Schema.Struct({ data: SessionQueue.Entry }),
    error,
  }).annotateMerge(annotations("submit")),
  HttpApiEndpoint.patch("queue.update", "/api/experimental/queue", {
    payload: Schema.Struct({ scope: Scope, input: SessionQueue.Update }),
    success: Schema.Struct({ data: SessionQueue.Snapshot }),
    error,
  }).annotateMerge(annotations("update")),
  ...(["resume", "flush"] as const).map((action) =>
    HttpApiEndpoint.post(`queue.${action}`, `/api/experimental/queue/${action}`, {
      payload: Schema.Struct({ scope: Scope, revision: SessionQueue.Update.fields.revision }),
      success: Schema.Struct({ data: SessionQueue.Snapshot }),
      error,
    }).annotateMerge(annotations(action)),
  ),
] as const
