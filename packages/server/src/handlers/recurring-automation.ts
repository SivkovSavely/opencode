import { Permission } from "@opencode/core/permission"
import { Schedule } from "@opencode/core/schedule"
import { Location } from "@opencode/core/location"
import type { Session } from "@opencode/core/session"
import { ForbiddenError, InvalidRequestError } from "@opencode/protocol/errors"
import {
  ScheduleNotFoundError,
  type CreatePayload,
  type PreviewPayload,
  type HistoryQuery,
} from "@opencode/protocol/groups/recurring-automation"
import { DateTime, Effect } from "effect"
import { HttpApiSchema } from "effect/http-api"
import { missingSession } from "./session-error"

/** Recurring automations use the owning Session's experimental.schedules config. */
export const makeRecurringAutomation = Effect.gen(function* () {
  const schedules = yield* Schedule.Service

  const allowed = (sessionID: Session.ID) =>
    schedules.enabled(sessionID).pipe(
      Effect.mapError(missingSession),
      Effect.flatMap((enabled) => (enabled ? Effect.void : Effect.fail(disabled()))),
    )

  // A schedule whose Session is gone, or whose location has the flag off, reads as missing or forbidden like the rest.
  const find = (id: Schedule.ID) =>
    Effect.gen(function* () {
      const info = yield* schedules.get(id).pipe(Effect.mapError(missingSchedule))
      if (info.sessionID === undefined) return yield* missingSchedule({ scheduleID: id })
      yield* allowed(info.sessionID).pipe(
        Effect.catchTag("SessionNotFoundError", () => Effect.fail(missingSchedule({ scheduleID: id }))),
      )
      return info
    })

  return {
    create: (payload: CreatePayload) =>
      // Stateless HTTP callers have no guaranteed UI listener to answer an interactive ask, so settle asks unattended.
      schedules.create(Schedule.toCreateInput(payload.sessionID, payload)).pipe(
        Effect.provideService(Permission.Unattended, []),
        Effect.map((data) => ({ data })),
        Effect.catchTags({
          "Schedule.InvalidError": (error) =>
            Effect.fail(new InvalidRequestError({ message: error.message, kind: "schedule" })),
          "Schedule.DisabledError": () => Effect.fail(disabled()),
          "Permission.BlockedError": (error) => Effect.fail(new ForbiddenError({ message: error.message })),
          "Permission.CorrectedError": (error) => Effect.fail(new ForbiddenError({ message: error.feedback })),
          "Session.NotFoundError": (error) => Effect.fail(missingSession(error)),
        }),
      ),
    list: (sessionID: Session.ID) =>
      allowed(sessionID).pipe(
        Effect.andThen(schedules.list({ sessionID })),
        Effect.map((data) => ({ data })),
      ),
    get: (id: Schedule.ID) => find(id).pipe(Effect.map((data) => ({ data }))),
    update: (id: Schedule.ID, input: Parameters<typeof schedules.update>[1]) =>
      find(id).pipe(
        Effect.andThen(schedules.update(id, input)),
        Effect.map((data) => ({ data })),
        Effect.catchTags({
          "Schedule.NotFoundError": (error) => Effect.fail(missingSchedule(error)),
          "Schedule.InvalidError": (error) => Effect.fail(invalid(error)),
        }),
      ),
    preview: (input: PreviewPayload) =>
      allowed(input.sessionID).pipe(
        Effect.andThen(schedules.preview(input)),
        Effect.map((data) => ({ data })),
        Effect.catchTag("Schedule.InvalidError", (error) => Effect.fail(invalid(error))),
      ),
    history: (id: Schedule.ID, input: HistoryQuery) =>
      allowed(input.sessionID).pipe(
        // Deleted targets have no config to resolve; Core still requires exact retained placement evidence.
        Effect.catchTag("SessionNotFoundError", () => Effect.void),
        Effect.andThen(
          schedules
            .history({
              sessionID: input.sessionID,
              before: input.before === undefined ? undefined : DateTime.makeUnsafe(input.before),
              limit: input.limit,
              scheduleID: id,
            })
            .pipe(
              // Compare the supplied placement to retained evidence only; never use it to resolve config or execute.
              Effect.provideService(Location.Service, {
                directory: input.directory,
                workspaceID: input.workspaceID,
                project: { id: input.projectID, directory: input.directory, canonical: input.directory },
              }),
            ),
        ),
        Effect.map((data) => ({ data })),
        Effect.catchTags({
          "Schedule.NotFoundError": (error) => Effect.fail(missingSchedule(error)),
          "Schedule.InvalidError": (error) => Effect.fail(invalid(error)),
        }),
      ),
    pause: (id: Schedule.ID) =>
      find(id).pipe(
        Effect.andThen(schedules.pause(id).pipe(Effect.mapError(missingSchedule))),
        Effect.map((data) => ({ data })),
      ),
    resume: (id: Schedule.ID) =>
      find(id).pipe(
        Effect.andThen(schedules.resume(id).pipe(Effect.mapError(missingSchedule))),
        Effect.map((data) => ({ data })),
      ),
    remove: (id: Schedule.ID) =>
      find(id).pipe(
        Effect.andThen(schedules.remove(id).pipe(Effect.mapError(missingSchedule))),
        Effect.as(HttpApiSchema.NoContent.make()),
      ),
  }
})

function missingSchedule(error: { readonly scheduleID: Schedule.ID }) {
  return new ScheduleNotFoundError({ scheduleID: error.scheduleID, message: `Schedule not found: ${error.scheduleID}` })
}

function disabled() {
  return new ForbiddenError({ message: new Schedule.DisabledError().message })
}

function invalid(error: Schedule.InvalidError) {
  return new InvalidRequestError({ message: error.message, kind: "schedule" })
}
