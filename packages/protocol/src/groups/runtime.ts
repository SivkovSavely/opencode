import { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { InvalidRequestError } from "../errors.js"

const annotations = (method: string) =>
  OpenApi.annotations({
    identifier: `experimental.runtime.${method}`,
    summary: `Runtime ${method}`,
    description:
      "Experimental: may change without compatibility guarantees. Server-scoped cooperative lifecycle control; health is not admission readiness.",
  })
const success = Schema.Struct({ data: RuntimeLifecycle.Status })
export const RuntimeEndpoints = [
  HttpApiEndpoint.get("runtime.status", "/api/experimental/runtime", { success }).annotateMerge(annotations("status")),
  HttpApiEndpoint.post("runtime.restart", "/api/experimental/runtime/restart", {
    success,
    error: InvalidRequestError,
  }).annotateMerge(annotations("restart")),
  HttpApiEndpoint.post("runtime.shutdown", "/api/experimental/runtime/shutdown", {
    success,
    error: InvalidRequestError,
  }).annotateMerge(annotations("shutdown")),
] as const
