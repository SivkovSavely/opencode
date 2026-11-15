import { Schedule } from "@opencode/schema/schedule"
import { Session } from "@opencode/schema/session"
import { DateTimeUtcFromMillis } from "@opencode/schema/schema"
import { Scope } from "./queue.js"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { ForbiddenError, InvalidRequestError, ScheduleNotFoundError, SessionNotFoundError } from "../errors.js"

const EXPERIMENTAL =
  "Experimental: may change without compatibility guarantees. Requires experimental.schedules in the Session's config."
const errors = [ScheduleNotFoundError, ForbiddenError] as const
const params = { scheduleID: Schedule.ID }
const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.schedule.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    // The routes share the `server.experimental` group with the persistent PTY prototype; tag them on their own.
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const CreatePayload = Schema.Struct({ sessionID: Session.ID, ...Schedule.Request.fields }).annotate({
  identifier: "Schedule.CreatePayload",
})
export type CreatePayload = typeof CreatePayload.Type

export const PreviewPayload = Schema.Struct({ sessionID: Session.ID, ...Schedule.PreviewInput.fields }).annotate({
  identifier: "Schedule.PreviewPayload",
})
export type PreviewPayload = typeof PreviewPayload.Type

// An audit survives its Session projection. The supplied binding is compared to retained evidence, never execution authority.
export const HistoryQuery = Schema.Struct({
  ...Scope.fields,
  before: Schema.toEncoded(Schedule.HistoryInput.fields.before),
  limit: Schedule.HistoryInput.fields.limit,
}).annotate({ identifier: "Schedule.HistoryQuery" })
export type HistoryQuery = typeof HistoryQuery.Type

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const ScheduleEndpoints = [
  HttpApiEndpoint.post("schedule.preview", "/api/experimental/schedule/preview", {
    payload: PreviewPayload,
    success: Schema.Struct({ data: Schema.Array(DateTimeUtcFromMillis) }),
    error: [InvalidRequestError, SessionNotFoundError, ForbiddenError],
  }).annotateMerge(
    annotations("preview", "Preview schedule", "Calculate upcoming slots with the server's dispatch timing engine."),
  ),
  HttpApiEndpoint.post("schedule.create", "/api/experimental/schedule", {
    payload: CreatePayload,
    success: Schema.Struct({ data: Schedule.Info }),
    error: [InvalidRequestError, SessionNotFoundError, ForbiddenError],
  }).annotateMerge(
    annotations(
      "create",
      "Create schedule",
      "Schedule a prompt that wakes the Session once after a delay, at a time, every interval, or on a cron.",
    ),
  ),
  HttpApiEndpoint.get("schedule.list", "/api/experimental/schedule", {
    query: { sessionID: Session.ID },
    success: Schema.Struct({ data: Schema.Array(Schedule.Info) }),
    error: [SessionNotFoundError, ForbiddenError],
  }).annotateMerge(annotations("list", "List schedules", "List a Session's schedules, oldest first.")),
  HttpApiEndpoint.get("schedule.get", "/api/experimental/schedule/:scheduleID", {
    params,
    success: Schema.Struct({ data: Schedule.Info }),
    error: errors,
  }).annotateMerge(annotations("get", "Get schedule", "Read one schedule.")),
  HttpApiEndpoint.patch("schedule.update", "/api/experimental/schedule/:scheduleID", {
    params,
    payload: Schedule.UpdateInput,
    success: Schema.Struct({ data: Schedule.Info }),
    error: [...errors, InvalidRequestError],
  }).annotateMerge(
    annotations(
      "update",
      "Update schedule",
      "Partially edit a schedule without replacing native conditions or stop constraints.",
    ),
  ),
  HttpApiEndpoint.get("schedule.history", "/api/experimental/schedule/:scheduleID/history", {
    params,
    query: HistoryQuery,
    success: Schema.Struct({ data: Schedule.History }),
    error: [...errors, InvalidRequestError],
  }).annotateMerge(
    annotations(
      "history",
      "Schedule history",
      "Page retained occurrence evidence, including after schedule deletion, using its exact original Session placement.",
    ),
  ),
  HttpApiEndpoint.post("schedule.pause", "/api/experimental/schedule/:scheduleID/pause", {
    params,
    success: Schema.Struct({ data: Schedule.Info }),
    error: errors,
  }).annotateMerge(annotations("pause", "Pause schedule", "Stop a schedule from firing until it is resumed.")),
  HttpApiEndpoint.post("schedule.resume", "/api/experimental/schedule/:scheduleID/resume", {
    params,
    success: Schema.Struct({ data: Schedule.Info }),
    error: errors,
  }).annotateMerge(
    annotations(
      "resume",
      "Resume schedule",
      "Resume a paused schedule. A one-shot that fell due while paused fires once; a repeating schedule resumes at its next slot.",
    ),
  ),
  HttpApiEndpoint.delete("schedule.delete", "/api/experimental/schedule/:scheduleID", {
    params,
    success: HttpApiSchema.NoContent,
    error: errors,
  }).annotateMerge(annotations("delete", "Delete schedule", "Delete a schedule.")),
] as const
