import { createHash } from "node:crypto"
import { hostname } from "node:os"
import { Duration, Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Database } from "@opencode/core/database/database"
import { HistoricalFence } from "@opencode/core/historical-fence"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { ForbiddenError, UnauthorizedError } from "@opencode/protocol/errors"
import { Api } from "../api"
import { ServerAuth } from "../auth"
import { ServerInfo } from "../server-info"
import { ServerPairing } from "../pairing"
import { RemoteAccess } from "../remote-access"

export const ServerHandler = HttpApiBuilder.group(Api, "server.server", (handlers) =>
  Effect.gen(function* () {
    const pairing = yield* ServerPairing.Service
    const auth = yield* ServerAuth.Config
    // The native server has one account per store. Keep its maintenance identity private.
    const database = yield* Database.Service
    const experimental = ServerAuth.required(auth)
      ? {
          draftOwner: createHash("sha256")
            .update("opencode:draft-owner:v1:")
            .update(yield* HistoricalFence.identity(database.db))
            .digest("hex"),
        }
      : undefined
    const denied = yield* RemoteAccess.make
    const allowed = Effect.gen(function* () {
      const message = yield* denied
      if (message !== undefined) return yield* new ForbiddenError({ message })
    })

    return handlers
      .handle("server.info", () =>
        Effect.gen(function* () {
          const info = yield* ServerInfo.Service
          return {
            version: info.app.version ?? "unknown",
            pid: process.pid ?? 0,
            hostname: hostname() || undefined,
            urls: info.urls(),
            paths: info.paths,
            ...(experimental && { experimental }),
            capabilities: { persistentPty: PersistentPty.available },
          }
        }),
      )
      .handle("server.pair", () => allowed.pipe(Effect.andThen(pairing.issue())))
      .handle(
        "server.connect",
        Effect.fnUntraced(function* (ctx) {
          yield* allowed
          const request = yield* HttpServerRequest.HttpServerRequest
          // Browser navigations ask for HTML; everything else is an API client that wants the token.
          const browser = request.headers.accept?.includes("text/html") === true
          const token = (yield* pairing.consume(ctx.params.code)) ? ServerAuth.issueSession(auth) : undefined
          if (token === undefined) {
            if (!browser) return yield* new UnauthorizedError({ message: "Pairing link expired or already used" })
            return HttpServerResponse.text(
              "This pairing link expired or was already used. Run `opencode pair` to get a new one.",
              { status: 401 },
            )
          }
          if (!browser) return { token }
          return HttpServerResponse.redirect("/").pipe(
            HttpServerResponse.setCookieUnsafe(ServerAuth.sessionCookieName(request.headers.host), token, {
              path: "/",
              httpOnly: true,
              sameSite: "lax",
              maxAge: Duration.seconds(ServerAuth.SESSION_COOKIE_SECONDS),
            }),
          )
        }),
      )
  }),
)
