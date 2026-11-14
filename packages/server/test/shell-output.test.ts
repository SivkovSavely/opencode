import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { createServer } from "node:http"
import { NodeHttpServer } from "@effect/platform-node"
import { OpenCode } from "@opencode/client/promise"
import { make } from "../../client/src/effect/client"
import { buildLocationServiceMap, LocationServiceMap } from "@opencode/core/location-services"
import { AbsolutePath } from "@opencode/core/schema"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { Shell } from "@opencode/core/shell"
import { Global } from "@opencode/util/global"
import { Context, Effect, Fiber, Layer, Option, Queue } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { hostEnvironmentLayer } from "../../core/test/fixture/environment"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { offlineModels } from "../../core/test/fixture/models"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { Api } from "../src/api"
import { ServerAuth } from "../src/auth"
import { ShellHandler } from "../src/handlers/shell"
import { LocationMiddleware } from "../src/location"
import { authorizationLayer } from "../src/middleware/authorization"
import { schemaErrorLayer } from "../src/middleware/schema-error"

const ShellApi = HttpApi.make("server").add(Api.groups["server.shell"])
const command = (code: string) =>
  process.platform === "win32"
    ? `& '${process.execPath.replaceAll("'", "''")}' --no-env-file -e 'eval(Buffer.from("${Buffer.from(code).toString("base64")}","base64").toString())'`
    : `exec ${JSON.stringify(process.execPath)} --no-env-file -e ${JSON.stringify(code)}`

it.live("F033 native HTTP and both generated clients wait, cancel, and retain immediate reads", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const maps = yield* Layer.build(
      buildLocationServiceMap([
        Global.node.replace(tempGlobalLayer),
        Config.node.replace(Config.testLayer()),
        Environment.node.replace(hostEnvironmentLayer),
        offlineModels,
      ]),
    )
    const context = yield* Layer.build(
      Context.get(maps, LocationServiceMap.Service).get(
        Location.Ref.make({ directory: AbsolutePath.make(directory.path) }),
      ),
    )
    const shell = Context.get(context, Shell.Service)
    const location = Context.get(context, Location.Service)
    const entered = yield* Queue.unbounded<void>()
    const left = yield* Queue.unbounded<void>()
    const observed = Shell.Service.of({
      ...shell,
      output: (id, input) =>
        input?.experimental?.waitForOutput
          ? Queue.offer(entered, undefined).pipe(
              Effect.andThen(shell.output(id, input)),
              Effect.ensuring(Queue.offer(left, undefined)),
            )
          : shell.output(id, input),
    })
    const api = yield* Layer.build(
      HttpApiBuilder.layer(ShellApi).pipe(
        Layer.provide(ShellHandler),
        Layer.provide(schemaErrorLayer),
        Layer.provide(Layer.succeed(Shell.Service, observed)),
        Layer.provide(
          Layer.succeed(
            LocationMiddleware,
            LocationMiddleware.of((effect) =>
              effect.pipe(Effect.provideContext(Context.add(context, Shell.Service, observed))),
            ),
          ),
        ),
        Layer.provide(
          authorizationLayer.pipe(
            Layer.provide(ServerAuth.Config.configLayer({ password: Option.some("f033-private") })),
          ),
        ),
        Layer.provide(HttpServer.layerServices),
        Layer.provideMerge(HttpRouter.layer),
      ),
    )
    const node = createServer()
    const server = yield* NodeHttpServer.make(() => node, { port: 0, host: "127.0.0.1" })
    yield* Effect.addFinalizer(() => Effect.sync(() => node.closeAllConnections()))
    yield* server
      .serve(Context.get(api, HttpRouter.HttpRouter).asHttpEffect())
      .pipe(Effect.provide(NodeHttpServer.layerHttpServices))
    const baseUrl = HttpServer.formatAddress(server.address)
    const authorization = `Basic ${btoa("opencode:f033-private")}`
    const promise = OpenCode.make({ baseUrl, headers: { authorization } })
    const transport = yield* Layer.build(FetchHttpClient.layer)
    const effect = yield* make({ baseUrl }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.mapRequest(
          Context.get(transport, HttpClient.HttpClient),
          HttpClientRequest.setHeader("authorization", authorization),
        ),
      ),
    )
    const unauthorized = yield* Effect.promise(() => fetch(`${baseUrl}/api/shell`))
    expect(unauthorized.status).toBe(401)
    yield* Effect.promise(() => unauthorized.arrayBuffer())
    for (const client of ["promise", "effect"] as const) {
      const gate = `${client}-release`
      const info = yield* shell.create({
        timeout: 5000,
        command: command(
          [
            'const fs = require("node:fs")',
            `const emit = () => { if (fs.existsSync(${JSON.stringify(gate)})) { watcher.close(); process.stdout.write("first"); } }`,
            'const watcher = fs.watch(".", emit); emit()',
          ].join("; "),
        ),
      })
      const input = { id: info.id, location: { directory: location.directory } }
      const read = (wait = false, cursor = 0, id = info.id) =>
        client === "promise"
          ? Effect.tryPromise({
              try: (signal) =>
                promise.shell.output(
                  { ...input, id, cursor, ...(wait ? { "experimental.waitForOutput": true } : {}) },
                  { signal },
                ),
              catch: (cause) => cause,
            })
          : effect.shell.output({ ...input, id, cursor, ...(wait ? { "experimental.waitForOutput": true } : {}) })
      expect((yield* read()).data).toMatchObject({ output: "", cursor: 0 })
      const cancelled = yield* read(true).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Queue.take(entered)
      expect(cancelled.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(cancelled)
      yield* Queue.take(left)
      expect((yield* shell.get(info.id)).status).toBe("running")
      const waiting = yield* read(true).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Queue.take(entered)
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* Effect.promise(() => fs.writeFile(path.join(info.cwd, gate), ""))
      expect((yield* Fiber.join(waiting)).data).toMatchObject({ output: "first", cursor: 5, size: 5 })
      yield* Queue.take(left)
      yield* shell.wait(info.id)
      expect((yield* read(true)).data.output).toBe("first")
      yield* Queue.take(entered)
      yield* Queue.take(left)
      expect((yield* read(true, 5)).data).toMatchObject({ output: "", cursor: 5, size: 5 })
      yield* Queue.take(entered)
      yield* Queue.take(left)
      yield* shell.remove(info.id)

      const silent = yield* shell.create({
        timeout: 5000,
        command: command(
          [
            'const fs = require("node:fs")',
            `const finish = () => { if (fs.existsSync(${JSON.stringify(`${client}-silent`)})) watcher.close() }`,
            'const watcher = fs.watch(".", finish); finish()',
          ].join("; "),
        ),
      })
      const terminal = yield* read(true, 0, silent.id).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Queue.take(entered)
      expect(terminal.pollUnsafe()).toBeUndefined()
      yield* Effect.promise(() => fs.writeFile(path.join(silent.cwd, `${client}-silent`), ""))
      expect((yield* Fiber.join(terminal)).data).toMatchObject({ output: "", cursor: 0, size: 0 })
      yield* Queue.take(left)
      expect((yield* shell.wait(silent.id)).status).toBe("exited")
      yield* shell.remove(silent.id)
    }
  }),
)
