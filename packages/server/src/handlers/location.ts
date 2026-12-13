import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { LocationReloadBusy } from "@opencode/core/location-services"
import { SessionExecution } from "@opencode/core/session/execution"
import { ConflictError, InvalidRequestError, UnknownError } from "@opencode/protocol/errors"
import { Cause, Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

export const LocationHandler = HttpApiBuilder.group(Api, "server.location", (handlers) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const execution = yield* SessionExecution.Service
    return handlers
      .handle(
        "location.get",
        Effect.fnUntraced(function* () {
          const location = yield* Location.Service
          return new Location.Info({
            directory: location.directory,
            project: location.project,
          })
        }),
      )
      .handle("location.reload", () =>
        execution.reload(locations.reload).pipe(
          Effect.withSpan("LocationServiceMap.reload"),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause))
              return Effect.failCause(Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)))
            if (cause.reasons.every((reason) => Cause.isDieReason(reason) && reason.defect instanceof LocationReloadBusy))
              return Effect.succeed(false)
            const invalid = cause.reasons.every(
              (reason) =>
                Cause.isDieReason(reason) &&
                reason.defect instanceof Error &&
                reason.defect.message === "Invalid configuration",
            )
            return Effect.fail(
              invalid
                ? new InvalidRequestError({ message: "Invalid configuration" })
                : new UnknownError({ message: "Configuration reload failed" }),
            )
          }),
          Effect.flatMap((done) =>
            done
              ? Effect.void
              : Effect.fail(new ConflictError({ message: "Runtime is busy. Retry reload when idle." })),
          ),
        ),
      )
  }),
)
