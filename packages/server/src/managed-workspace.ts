export * as ManagedWorkspaceHttp from "./managed-workspace.js"

import { realpath } from "node:fs/promises"
import { ManagedWorkspace } from "@opencode/core/managed-workspace"
import { Session } from "@opencode/core/session"
import { Database } from "@opencode/core/database/database"
import { HistoricalFence } from "@opencode/core/historical-fence"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/schema/schema"
import { Effect, Option, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { isDcp, noStore } from "./request-site"

// Deliberately independent of the API catalog: new operations never inherit authority.
export const grants = [
  "GET /api/info",
  "GET /api/event",
  "GET /api/command",
  "POST /api/session",
  "GET /api/session/active",
  "GET /api/session/:sessionID",
  "GET /api/session/:sessionID/message",
  "GET /api/session/:sessionID/message/:messageID",
  "GET /api/session/:sessionID/inbox",
  "POST /api/session/:sessionID/prompt",
  "POST /api/session/:sessionID/interrupt",
  "POST /api/experimental/session/:sessionID/retire",
  "GET /api/session/:sessionID/permission",
  "GET /api/session/:sessionID/permission/:requestID",
  "POST /api/session/:sessionID/permission/:requestID/reply",
  "GET /api/session/:sessionID/form",
  "GET /api/session/:sessionID/form/:formID",
  "POST /api/session/:sessionID/form/:formID/reply",
  "DELETE /api/session/:sessionID/form/:formID",
  "GET /api/experimental/maintenance/identity",
  "POST /api/experimental/maintenance/enroll",
  "POST /api/experimental/maintenance/prune",
] as const

const patterns = grants.map((grant) => new RegExp(`^${grant.replace(/:[A-Za-z]+/g, "[^/]+")}$`))
const forbidden = () => HttpServerResponse.jsonUnsafe({ code: "managed_workspace_forbidden" }, { status: 403 })

export function guard<A extends HttpServerResponse.HttpServerResponse, E, R>(
  app: Effect.Effect<A, E, R>,
  binding: typeof ManagedWorkspace.startup,
  sessions?: Session.Interface,
  replay?: (id: Session.ID, operation: "prune" | "retire") => Effect.Effect<boolean>,
) {
  if (!binding) return app
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const allowed = yield* validate(request, binding.directory, sessions, replay).pipe(
      Effect.orElseSucceed(() => false),
    )
    if (!allowed) {
      if (isDcp(request.url)) yield* noStore
      return forbidden()
    }
    return yield* app
  })
}

const validate = Effect.fn("ManagedWorkspaceHttp.validate")(function* (
  request: HttpServerRequest.HttpServerRequest,
  directory: string,
  sessions?: Session.Interface,
  replay?: (id: Session.ID, operation: "prune" | "retire") => Effect.Effect<boolean>,
) {
  // Refuse parser disagreements rather than normalizing a different router target.
  if (
    /[%;\\\x00-\x20]/.test(request.url.split("?")[0]) ||
    request.url.includes(";") ||
    /%(?![0-9a-f]{2})/i.test(request.url)
  )
    return false
  if (request.headers.upgrade || Object.keys(request.headers).some((key) => /workspace/i.test(key))) return false
  const url = new URL(request.url, "http://localhost")
  if (!patterns.some((pattern) => pattern.test(`${request.method} ${url.pathname}`))) return false
  const equal = (value: string) =>
    Effect.tryPromise(() => realpath(value)).pipe(Effect.map((value) => value === directory))
  for (const [key, value] of url.searchParams) {
    if (key.includes("\ufffd") || value.includes("\ufffd")) return false
    if (/workspace/i.test(key)) return false
    if (/directory/i.test(key)) {
      if (key !== "directory" && key !== "location[directory]") return false
      if (!(yield* equal(value))) return false
    }
  }
  if (request.headers["x-opencode-directory"] !== undefined) {
    const hint = yield* Effect.try(() => decodeURIComponent(request.headers["x-opencode-directory"]))
    if (!(yield* equal(hint))) return false
  }
  const owned = (value: unknown, operation?: "prune" | "retire") =>
    Effect.gen(function* () {
      const id = Schema.decodeUnknownOption(Session.ID)(value)
      if (!sessions || Option.isNone(id)) return false
      const info = yield* sessions.get(id.value).pipe(Effect.orElseSucceed(() => undefined))
      if (info) return info.location.directory === directory && info.location.workspaceID === undefined
      return operation && replay ? yield* replay(id.value, operation) : false
    })
  const sessionID = /^\/api\/(?:experimental\/)?session\/([^/]+)/.exec(url.pathname)?.[1]
  if (
    sessions &&
    sessionID &&
    sessionID !== "active" &&
    !(yield* owned(
      sessionID,
      request.method === "POST" && url.pathname === `/api/experimental/session/${sessionID}/retire`
        ? "retire"
        : undefined,
    ))
  )
    return false
  if (request.method === "POST") {
    const text = yield* request.text
    if (text) {
      const body = yield* Effect.try(() =>
        Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(text),
      )
      // JSON syntax is already validated. Track keys per object, never across opaque metadata or array members.
      const objects: Set<string>[] = []
      for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
        if (token[0] === "{") {
          objects.push(new Set())
          continue
        }
        if (token[0] === "}") {
          objects.pop()
          continue
        }
        if (
          !text
            .slice(token.index + token[0].length)
            .trimStart()
            .startsWith(":")
        )
          continue
        const key = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String))(token[0])
        if (
          ![
            "location",
            "directory",
            "workspaceID",
            "workspaceId",
            "workspace_id",
            "parentID",
            "id",
            "sessionID",
            "rootSessionID",
          ].includes(key)
        )
          continue
        const keys = objects.at(-1)
        if (keys?.has(key)) return false
        keys?.add(key)
      }
      if (Object.keys(body).some((key) => /workspace|directory/i.test(key))) return false
      if ("location" in body) {
        const location = Schema.decodeUnknownOption(Schema.Struct({ directory: Schema.String }), {
          onExcessProperty: "error",
        })(body.location)
        if (Option.isNone(location) || !(yield* equal(location.value.directory))) return false
      }
      if (sessions && url.pathname === "/api/session") {
        if ("parentID" in body && !(yield* owned(body.parentID))) return false
        if ("id" in body) {
          if (!(yield* owned(body.id))) return false
        }
      }
      if (
        sessions &&
        "sessionID" in body &&
        !(yield* owned(body.sessionID, url.pathname === "/api/experimental/maintenance/prune" ? "prune" : undefined))
      )
        return false
      if ("parts" in body || "subtasks" in body || "subtask" in body) return false
    }
  }
  return true
})

export const layer = HttpRouter.middleware(
  Effect.gen(function* () {
    const policy = yield* ManagedWorkspace.Policy
    const sessions = yield* Session.Service
    const db = (yield* Database.Service).db
    const locations = yield* LocationServiceMap.Service
    const replay = (id: Session.ID, operation: "prune" | "retire") =>
      Effect.gen(function* () {
        if (!policy) return false
        const binding = yield* HistoricalFence.replayBinding(db, id, operation)
        if (!binding || binding.directory !== policy.directory || binding.workspaceID !== null) return false
        return yield* Effect.gen(function* () {
          const location = yield* Location.Service
          return (
            location.project.id === binding.projectID &&
            location.directory === binding.directory &&
            location.workspaceID === undefined
          )
        }).pipe(Effect.provide(locations.get({ directory: AbsolutePath.make(policy.directory) })))
      }).pipe(Effect.orDie)
    return (app) => guard(app, policy, sessions, replay)
  }),
  { global: true },
)
