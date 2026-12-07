import { expect, spyOn } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServerError, HttpServerRequest } from "effect/unstable/http"
import { Database } from "@opencode-ai/core/database/database"
import { Global } from "@opencode-ai/core/global"
import path from "node:path"
import { ConfigVariable } from "../../src/config/variable"
import { GlobalPaths } from "../../src/server/routes/instance/httpapi/groups/global"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { Server } from "../../src/server/server"
import { withTimeout } from "../../src/util/timeout"
import { tmpdir } from "../fixture/fixture"
import { it } from "../lib/effect"

it.live(
  "keeps global Config readable after a client disconnects during the initial HTTP load",
  Effect.promise(async () => {
    expect(Database.path()).toBe(":memory:")
    await using directory = await tmpdir()
    const configFile = path.join(directory.path, "opencode.json")
    const config = (username: string) => ({ $schema: "https://opencode.ai/config.json", username })
    await Bun.write(configFile, JSON.stringify(config("before-reload")))

    const aborted = Promise.withResolvers<{ clientAbort: boolean; status: number }>()
    const marker = "x-test-config-disconnect"
    const previousConfigDir = Global.Path.config
    const createRoutes = HttpApiApp.createRoutes
    // The closed socket can't receive a status. Observe the actual router exit
    // and the response selected by the HTTP adapter without replacing either.
    const observer = HttpRouter.middleware(
      (handler) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          if (request.headers[marker] !== "1") return yield* handler
          let clientAbort = false
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.sync(() => {
              aborted.resolve({ clientAbort, status: response.status })
              return response
            }),
          )
          return yield* handler.pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                clientAbort =
                  Exit.isFailure(exit) &&
                  Cause.hasInterruptsOnly(exit.cause) &&
                  exit.cause.reasons.some(
                    (reason) =>
                      Cause.isInterruptReason(reason) && reason.annotations.has(HttpServerError.ClientAbort.key),
                  )
              }),
            ),
          )
        }),
      { global: true },
    )
    const routes = spyOn(HttpApiApp, "createRoutes").mockImplementation((...args) =>
      Layer.merge(createRoutes(...args), observer),
    )
    Global.Path.config = directory.path
    try {
      const listener = await Server.listen({ hostname: "127.0.0.1", port: 0 })
      const loading = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const disconnect = new AbortController()
      const substitute = ConfigVariable.substitute
      let paused = false
      const loadGate = spyOn(ConfigVariable, "substitute").mockImplementation(async (input) => {
        if (input.type === "path" && input.path === configFile && !paused) {
          paused = true
          loading.resolve()
          await release.promise
        }
        return substitute(input)
      })
      try {
        const url = new URL(GlobalPaths.config, listener.url)
        const abandoned = fetch(url, {
          signal: disconnect.signal,
          headers: { [marker]: "1", connection: "close" },
        }).then(
          (response) => response.status,
          (error: unknown) => error,
        )
        await withTimeout(loading.promise, 5_000, "initial HTTP config load did not reach the gate")
        disconnect.abort()
        expect(await withTimeout(abandoned, 5_000, "HTTP client did not abort")).toMatchObject({ name: "AbortError" })
        expect(await withTimeout(aborted.promise, 5_000, "server did not finish handling the aborted request")).toEqual(
          {
            clientAbort: true,
            status: 499,
          },
        )
        release.resolve()

        const request = async (route: string, method = "GET") => {
          const response = await fetch(new URL(route, listener.url), {
            method,
            signal: AbortSignal.timeout(5_000),
            headers: { connection: "close" },
          })
          return [response.status, response.ok ? await response.json() : await response.text()]
        }
        const independent = await request(GlobalPaths.config)
        await Bun.write(configFile, JSON.stringify(config("after-reload")))
        const reload = await request(GlobalPaths.configReload, "POST")
        const recovered = await request(GlobalPaths.config)
        // Check all three outcomes together so the red run also verifies recovery.
        expect({ independent, reload, recovered }).toEqual({
          independent: [200, config("before-reload")],
          reload: [200, true],
          recovered: [200, config("after-reload")],
        })
      } finally {
        disconnect.abort()
        release.resolve()
        loadGate.mockRestore()
        await withTimeout(listener.stop(true), 5_000, "timed out stopping the config cancellation listener")
      }
    } finally {
      routes.mockRestore()
      Global.Path.config = previousConfigDir
    }
  }),
  30_000,
)
