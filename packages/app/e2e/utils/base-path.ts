import { Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "../../../server/src/auth"
import { authorizedRequest, unauthorizedResponse } from "../../../server/src/middleware/authorization"

export const basePath = "/opencode"

const auth = ServerAuth.Config.of({ username: "opencode", password: Option.some("synthetic-guide-only") })

export async function authorize(request: Request) {
  const incoming = HttpServerRequest.fromWeb(request)

  if (await Effect.runPromise(authorizedRequest(incoming, auth))) return

  return HttpServerResponse.toWeb(unauthorizedResponse(incoming))
}

export function sessionCookie(origin: string) {
  const url = new URL(origin)
  const value = ServerAuth.issueSession(auth)

  if (!value) throw new Error("Expected a signed test session")

  return { name: ServerAuth.sessionCookieName(url.host), value, domain: url.hostname, path: basePath, httpOnly: true }
}
