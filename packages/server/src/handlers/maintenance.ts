import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { HttpApiBuilder } from "effect/http-api"
import { HttpServerRequest } from "effect/http"
import { HistoricalFence } from "@opencode/core/historical-fence"
import { SessionPrune } from "@opencode/core/session/prune"
import { SessionExecution } from "@opencode/core/session/execution"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { ManagedWorkspace } from "@opencode/core/managed-workspace"
import { AbsolutePath } from "@opencode/schema/schema"
import { Api } from "../api"
import { HistoricalFenceAuthority } from "../historical-fence-authority"
import { locationErrors, requestRef } from "../location"

export const MaintenanceHandler = HttpApiBuilder.group(Api, "server.maintenance", (handlers) =>
  Effect.gen(function* () {
    const authority = yield* HistoricalFenceAuthority.Policy
    const workspace = yield* ManagedWorkspace.Policy
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const execution = yield* SessionExecution.Service
    const locations = yield* LocationServiceMap.Service
    const fs = yield* FSUtil.Service
    const binding = Effect.gen(function* () {
      if (!authority.enabled) return yield* new HistoricalFence.Rejected({ reason: "maintenance_disabled" })
      const request = yield* HttpServerRequest.HttpServerRequest
      const ref = requestRef(request, workspace)
      const directory = yield* fs
        .realPath(ref.directory)
        .pipe(Effect.mapError(() => new HistoricalFence.Rejected({ reason: "invalid_directory" })))
      return yield* Effect.gen(function* () {
        const location = yield* Location.Service
        return {
          databaseID: yield* HistoricalFence.identity(db),
          projectID: location.project.id,
          directory: location.directory,
          workspaceID: location.workspaceID ?? null,
        }
      }).pipe(Effect.provide(locations.get({ ...ref, directory: AbsolutePath.make(directory) })), locationErrors)
    })
    return handlers
      .handle("maintenance.identity", () => binding.pipe(Effect.map((data) => ({ data }))))
      .handle("maintenance.enroll", (ctx) =>
        Effect.gen(function* () {
          const expected = yield* binding
          return {
            data: yield* HistoricalFence.make(db, expected, authority).enroll(
              ctx.payload.attestation,
              ctx.payload.signature,
            ),
          }
        }),
      )
      .handle("maintenance.prune", (ctx) =>
        Effect.gen(function* () {
          const expected = yield* binding
          return { data: yield* SessionPrune.make(db, bus, execution, expected).prune(ctx.payload.sessionID) }
        }),
      )
  }),
)
