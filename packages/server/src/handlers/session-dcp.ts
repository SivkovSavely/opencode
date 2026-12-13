import { realpath } from "node:fs/promises"
import { IncomingMessage } from "node:http"
import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { Session } from "@opencode/core/session"
import { SessionDcp } from "@opencode/core/session/dcp"
import { ForbiddenError, InvalidRequestError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { type HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "../auth"
import { sessionInfo } from "../location"
import { forwardDcp, WorkspaceTargets } from "../workspace"

const denied = () =>
  HttpServerResponse.jsonUnsafe(new ForbiddenError({ message: "DCP access denied" }), { status: 403 })

export const makeDcp = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  const auth = yield* ServerAuth.Config
  const targets = yield* WorkspaceTargets
  return Effect.fn("SessionHttpApi.dcp")(function* (id: Session.ID, request: HttpServerRequest.HttpServerRequest) {
    if (!ServerAuth.required(auth)) return denied()
    // FindMyWay and WHATWG URLs disagree on where the query starts and ends.
    if (/[;#]/.test(request.url)) return yield* new InvalidRequestError({ message: "Ambiguous DCP request URL" })
    const session = yield* sessionInfo(sessions, id)
    const location = session.location
    const query = new URL(request.url, "http://localhost").searchParams
    const invalid = () => new InvalidRequestError({ message: "Invalid DCP scope encoding" })
    yield* Effect.try({ try: () => decodeURIComponent(request.url), catch: invalid })
    const directories = [...query.getAll("directory"), ...query.getAll("location[directory]")]
    const workspaces = [...query.getAll("workspaceID"), ...query.getAll("workspace")]
    for (const key of query.keys()) {
      if (
        /directory|workspace/i.test(key) &&
        !["directory", "location[directory]", "workspaceID", "workspace"].includes(key)
      )
        return denied()
    }
    for (const [name, value] of Object.entries(request.headers)) {
      if (!name.startsWith("x-opencode-") || !/directory|workspace/i.test(name)) continue
      // Commas are legal in a single directory, so check physical fields before decoding.
      if (request.source instanceof IncomingMessage && (request.source.headersDistinct[name]?.length ?? 0) > 1)
        return denied()
      if (name === "x-opencode-directory")
        directories.push(yield* Effect.try({ try: () => decodeURIComponent(value), catch: invalid }))
      else if (name === "x-opencode-workspace") workspaces.push(value)
      else return denied()
    }
    if (workspaces.some((value) => value !== location.workspaceID)) return denied()
    for (const directory of directories) {
      if (directory === location.directory) continue
      const canonical = yield* Effect.tryPromise(() => realpath(directory)).pipe(Effect.orElseSucceed(() => undefined))
      if (canonical !== location.directory) return denied()
    }
    if (location.workspaceID !== undefined) {
      if (request.headers["x-opencode-dcp-local"] !== undefined) return denied()
      const target = targets?.find((item) => item.id === location.workspaceID)
      if (!target?.operations.includes("experimental.session.dcp") || target.directory !== location.directory)
        return denied()
      return yield* forwardDcp({ ...target, url: new URL(target.url) }, id).pipe(
        Effect.catch((error) => Effect.succeed(HttpServerResponse.jsonUnsafe(error, { status: 503 }))),
      )
    }
    return yield* Effect.gen(function* () {
      const serving = yield* Location.Service
      const current = yield* sessionInfo(sessions, id)
      if (serving.directory !== current.location.directory || serving.workspaceID !== current.location.workspaceID)
        return denied()
      const data = yield* SessionDcp.read(id)
      return HttpServerResponse.jsonUnsafe({ data })
    }).pipe(
      instances.provide(session),
      Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(denied())),
    )
  })
})
