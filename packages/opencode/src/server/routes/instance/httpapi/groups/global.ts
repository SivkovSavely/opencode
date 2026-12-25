import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { EventV2 } from "@opencode-ai/core/event"
import { EventManifest } from "@/event-manifest"
import { InstanceDisposed } from "@/server/event"
import "@opencode-ai/core/account"
import "@/server/event"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import semver from "semver"
import { GlobalProjectList } from "@/server/global-project-list"
import { described } from "./metadata"

const GlobalHealth = Schema.Struct({
  healthy: Schema.Literal(true),
  version: Schema.String,
  revision: Schema.String,
})

export const RuntimeStatus = Schema.Struct({
  state: Schema.Literals(["running", "draining", "quiescent", "stopping"]),
  action: Schema.optional(Schema.Literals(["restart", "shutdown"])),
  active: Schema.Number,
  parked: Schema.Number,
  restartSupported: Schema.Boolean,
  lineage: Schema.String,
  instance: Schema.String,
})

const SyncEventSchemas = EventManifest.Latest.values()
  .flatMap((definition) => {
    if (!definition.durable) return []
    return [
      Schema.Struct({
        type: Schema.Literal("sync"),
        id: EventV2.ID,
        syncEvent: Schema.Struct({
          type: Schema.Literal(EventV2.versionedType(definition.type, definition.durable.version)),
          id: EventV2.ID,
          seq: Schema.Finite,
          aggregateID: Schema.String,
          data: definition.data,
        }),
      }).annotate({ identifier: `SyncEvent.${definition.type}` }),
    ]
  })
  .toArray()

const GlobalEventSchema = Schema.Struct({
  directory: Schema.String,
  project: Schema.optional(Schema.String),
  workspace: Schema.optional(Schema.String),
  payload: Schema.Union([
    ...EventManifest.Latest.values()
      .map((definition) =>
        Schema.Struct({ id: EventV2.ID, type: Schema.Literal(definition.type), properties: definition.data }),
      )
      .toArray(),
    InstanceDisposed,
    Schema.Struct({
      id: EventV2.ID,
      type: Schema.Literal("config.reloaded"),
      properties: Schema.Struct({}),
    }).annotate({ identifier: "Event.config.reloaded" }),
    ...SyncEventSchemas,
  ]),
}).annotate({ identifier: "GlobalEvent" })

export const GlobalUpgradeInput = Schema.Struct({
  target: Schema.String.check(
    Schema.makeFilter((value) => (semver.valid(value) === null ? "Expected a semantic version" : undefined)),
  ),
})

const GlobalUpgradeResult = Schema.Union([
  Schema.Struct({
    success: Schema.Literal(true),
    version: Schema.String,
  }),
  Schema.Struct({
    success: Schema.Literal(false),
    error: Schema.String,
  }),
])

const GlobalProjects = Schema.Struct({ projects: Schema.Array(Schema.String) })

export class ConfigReloadInvalidError extends Schema.ErrorClass<ConfigReloadInvalidError>("ConfigReloadInvalidError")(
  { _tag: Schema.tag("ConfigReloadError"), kind: Schema.tag("invalid"), message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class ConfigReloadBusyError extends Schema.ErrorClass<ConfigReloadBusyError>("ConfigReloadBusyError")(
  { _tag: Schema.tag("ConfigReloadError"), kind: Schema.tag("busy"), message: Schema.String },
  { httpApiStatus: 409 },
) {}

export class ConfigReloadInternalError extends Schema.ErrorClass<ConfigReloadInternalError>(
  "ConfigReloadInternalError",
)(
  { _tag: Schema.tag("ConfigReloadError"), kind: Schema.tag("internal"), message: Schema.String },
  { httpApiStatus: 500 },
) {}

export const ConfigReloadError = [ConfigReloadInvalidError, ConfigReloadBusyError, ConfigReloadInternalError] as const

export const GlobalPaths = {
  health: "/global/health",
  event: "/global/event",
  config: "/global/config",
  configReload: "/global/config/reload",
  projects: "/global/projects",
  dispose: "/global/dispose",
  upgrade: "/global/upgrade",
  runtime: "/global/runtime",
  runtimeRestart: "/global/runtime/restart",
  runtimeShutdown: "/global/runtime/shutdown",
} as const

export const GlobalApi = HttpApi.make("global").add(
  HttpApiGroup.make("global")
    .add(
      HttpApiEndpoint.get("health", GlobalPaths.health, {
        success: described(GlobalHealth, "Health information"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.health",
          summary: "Get health",
          description: "Get health information about the OpenCode server.",
        }),
      ),
      HttpApiEndpoint.get("event", GlobalPaths.event, {
        success: GlobalEventSchema,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.event",
          summary: "Get global events",
          description: "Subscribe to global events from the OpenCode system using server-sent events.",
        }),
      ),
      HttpApiEndpoint.get("configGet", GlobalPaths.config, {
        success: described(ConfigV1.Info, "Get global config info"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.get",
          summary: "Get global configuration",
          description: "Retrieve the current global OpenCode configuration settings and preferences.",
        }),
      ),
      HttpApiEndpoint.patch("configUpdate", GlobalPaths.config, {
        payload: ConfigV1.Info,
        success: described(ConfigV1.Info, "Successfully updated global config"),
        error: ConfigReloadError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.update",
          summary: "Update global configuration",
          description: "Update global OpenCode configuration settings and preferences.",
        }),
      ),
      HttpApiEndpoint.post("configReload", GlobalPaths.configReload, {
        success: described(Schema.Literal(true), "Configuration reloaded"),
        error: ConfigReloadError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.reload",
          summary: "Reload configuration",
          description:
            "Reload configuration and loaded project caches without disposing instances, while the runtime is idle.",
        }),
      ),
      HttpApiEndpoint.get("projectsList", GlobalPaths.projects, {
        success: described(GlobalProjects, "Added project list"),
        error: HttpApiError.InternalServerError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.projects.list",
          summary: "Get added projects",
          description: "Get the ordered list of project directories added to this OpenCode server.",
        }),
      ),
      HttpApiEndpoint.patch("projectsUpdate", GlobalPaths.projects, {
        payload: GlobalProjectList.Operation,
        success: described(GlobalProjects, "Successfully updated added projects"),
        error: HttpApiError.InternalServerError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.projects.update",
          summary: "Update added projects",
          description: "Add, remove, reorder, or merge project directories in the server-wide added project list.",
        }),
      ),
      HttpApiEndpoint.post("dispose", GlobalPaths.dispose, {
        success: described(Schema.Boolean, "Global disposed"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.dispose",
          summary: "Dispose instance",
          description: "Clean up and dispose all OpenCode instances, releasing all resources.",
        }),
      ),
      HttpApiEndpoint.post("upgrade", GlobalPaths.upgrade, {
        payload: GlobalUpgradeInput,
        success: described(GlobalUpgradeResult, "Upgrade result"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.upgrade",
          summary: "Upgrade opencode",
          description: "Upgrade opencode to the specified version.",
        }),
      ),
      HttpApiEndpoint.get("runtime", GlobalPaths.runtime, {
        success: described(RuntimeStatus, "Runtime lifecycle status"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.runtime",
          summary: "Get runtime lifecycle status",
          description: "Get the lifecycle state of this OpenCode runtime.",
        }),
      ),
      HttpApiEndpoint.post("runtimeRestart", GlobalPaths.runtimeRestart, {
        success: described(RuntimeStatus, "Restart request accepted"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.runtime.restart",
          summary: "Restart server when safe",
          description: "Stop admitting work, park active sessions, and restart this runtime when quiescent.",
        }),
      ),
      HttpApiEndpoint.post("runtimeShutdown", GlobalPaths.runtimeShutdown, {
        success: described(RuntimeStatus, "Shutdown request accepted"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.runtime.shutdown",
          summary: "Shut down server when safe",
          description: "Stop admitting work, park active sessions, and shut down this runtime when quiescent.",
        }),
      ),
    )
    .annotateMerge(OpenApi.annotations({ title: "global", description: "Global server routes." })),
)
