import { HistoricalFence } from "@opencode/schema/historical-fence"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { LocationQuery, locationQueryOpenApi } from "./location.js"
import { LocationNotFoundError } from "../errors.js"

const annotations = (method: string) =>
  OpenApi.annotations({
    identifier: `experimental.maintenance.${method}`,
    summary: `Maintenance ${method}`,
    description:
      "Experimental: may change without compatibility guarantees. Requires normal HTTP authorization and a fixed trusted maintenance authority. Permanent partial admission evidence is never permission to reuse a workspace or proof of historical cleanup.",
  })

export const MaintenanceGroup = HttpApiGroup.make("server.maintenance").add(
  HttpApiEndpoint.get("maintenance.identity", "/api/experimental/maintenance/identity", {
    query: LocationQuery,
    success: Schema.Struct({ data: HistoricalFence.Binding }),
    error: [HistoricalFence.Rejected, LocationNotFoundError],
  })
    .annotateMerge(annotations("identity"))
    .annotateMerge(locationQueryOpenApi),
  HttpApiEndpoint.post("maintenance.enroll", "/api/experimental/maintenance/enroll", {
    query: LocationQuery,
    // Core owns exact unknown-input validation, including rejection of excess attestation fields.
    payload: Schema.Struct({ attestation: Schema.Json, signature: Schema.String }),
    success: Schema.Struct({ data: HistoricalFence.Enrollment }),
    error: [HistoricalFence.Rejected, LocationNotFoundError],
  })
    .annotateMerge(annotations("enroll"))
    .annotateMerge(locationQueryOpenApi),
  HttpApiEndpoint.post("maintenance.prune", "/api/experimental/maintenance/prune", {
    query: LocationQuery,
    payload: Schema.Struct({ sessionID: Session.ID }),
    success: Schema.Struct({ data: HistoricalFence.Pruned }),
    error: [HistoricalFence.Rejected, LocationNotFoundError],
  })
    .annotateMerge(annotations("prune"))
    .annotateMerge(locationQueryOpenApi),
)
