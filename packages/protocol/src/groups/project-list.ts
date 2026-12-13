import { ProjectList } from "@opencode/schema/project-list"
import { ProjectAppearance } from "@opencode/schema/project-appearance"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { InvalidRequestError, ServiceUnavailableError } from "../errors.js"

export const ProjectListEndpoints = [
  HttpApiEndpoint.get("projects.list", "/api/experimental/projects", {
    success: ProjectList.Snapshot,
    error: ServiceUnavailableError,
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.projects.list",
      summary: "List added project directories",
      description:
        "Experimental: may change without compatibility guarantees. Ordered explicit directory membership, separate from project inventory.",
    }),
  ),
  HttpApiEndpoint.patch("projects.update", "/api/experimental/projects", {
    payload: Schema.Struct({ operation: ProjectList.Operation }),
    success: ProjectList.Snapshot,
    error: ServiceUnavailableError,
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.projects.update",
      summary: "Update added project directories",
      description:
        "Experimental: may change without compatibility guarantees. Serialized add, remove, move or server-first additive merge. Never deletes files, projects or sessions.",
    }),
  ),
  HttpApiEndpoint.get("projectAppearance.list", "/api/experimental/project-appearance", {
    success: ProjectAppearance.Snapshot,
    error: ServiceUnavailableError,
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.projectAppearance.list",
      summary: "List directory appearance overrides",
      description: "Experimental: may change without compatibility guarantees. Includes closed directories.",
    }),
  ),
  HttpApiEndpoint.patch("projectAppearance.update", "/api/experimental/project-appearance", {
    payload: ProjectAppearance.Patch,
    success: ProjectAppearance.Snapshot,
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.projectAppearance.update",
      summary: "Update directory appearance overrides",
      description:
        "Experimental: may change without compatibility guarantees. Omit fields to retain them or pass null to clear. Icons must be base64 image data URLs up to 8 MiB including the prefix.",
    }),
  ),
] as const
