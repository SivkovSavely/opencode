import { expect } from "bun:test"
import path from "node:path"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionExecution } from "@opencode/core/session/execution"
import { Session } from "@opencode/schema/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Context, Deferred, Effect, Fiber, Layer, Option } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { offlineModels } from "../../core/test/fixture/models"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { Api } from "../src/api"
import { ServerAuth } from "../src/auth"
import { LocationHandler } from "../src/handlers/location"
import { layer } from "../src/location"
import { authorizationLayer } from "../src/middleware/authorization"
import { schemaErrorLayer } from "../src/middleware/schema-error"

const server = Effect.gen(function* () {
  const directory = (yield* tmpdirScoped()).path
  const services = AppNodeBuilder.build(LayerNode.group([SessionExecution.node, LocationServiceMap.node]), [
    Database.node.replace(Database.configured({ path: ":memory:" })),
    Global.node.replace(Global.layerWith({ config: directory })),
    Config.node.replace(Config.configured({ project: false, claude: false })),
    offlineModels,
  ])
  const context = yield* Layer.build(
    HttpApiBuilder.layer(HttpApi.make("server").add(Api.groups["server.location"])).pipe(
      Layer.provide(LocationHandler),
      Layer.provide(layer),
      Layer.provide(schemaErrorLayer),
      Layer.provide(authorizationLayer.pipe(Layer.provide(ServerAuth.Config.configLayer({ password: Option.none() })))),
      Layer.provide(HttpServer.layerServices),
      Layer.provideMerge(services),
      Layer.provideMerge(HttpRouter.layer),
    ),
  )
  const handler = Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context))
  const reload = Effect.promise(() =>
    handler(new Request("http://opencode.local/api/location/reload", { method: "POST" })),
  )
  return { execution: Context.get(context, SessionExecution.Service), context, reload, directory, handler }
})

it.live("reload returns a conflict while a private Location boots and succeeds after boot", () =>
  Effect.gen(function* () {
    const app = yield* server
    const locations = Context.get(app.context, LocationServiceMap.Service)
    if (!locations.instances) return yield* Effect.die("Expected private Location support")
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const instances = yield* locations.instances((ref, _key, host) =>
      Layer.unwrap(
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          return Instance.layer(ref, { host })
        }),
      ),
    )
    const ref = Location.Ref.make({ directory: AbsolutePath.make(app.directory) })
    const boot = yield* Layer.build(instances.get(ref, "private")).pipe(Effect.forkScoped)
    yield* Deferred.await(entered)
    const response = yield* app.reload.pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    expect(response.status).toBe(409)
    expect(yield* Effect.promise(() => response.json())).toEqual({
      _tag: "ConflictError",
      message: "Runtime is busy. Retry reload when idle.",
    })
    yield* Fiber.join(boot)
    expect((yield* app.reload).status).toBe(204)
  }),
)

it.live("reload refuses in-flight execution admission and succeeds once idle", () =>
  Effect.gen(function* () {
    const app = yield* server
    const response = yield* app.execution.withAdmission(Session.ID.make("ses_synthetic"), () => app.reload)
    expect(response.status).toBe(409)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: "ConflictError" })
    expect((yield* app.reload).status).toBe(204)
    yield* app.execution.configureRuntime(false)
    yield* app.execution.requestRuntime("shutdown")
    expect((yield* app.reload).status).toBe(409)
  }),
)

it.live("an admitted reload excludes a second reload and defers new admission until settlement", () =>
  Effect.gen(function* () {
    const app = yield* server
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const rebuild = yield* app.execution
      .reload(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
      .pipe(Effect.forkScoped)
    yield* Deferred.await(entered)
    const admission = yield* app.execution
      .withAdmission(Session.ID.make("ses_synthetic"), () => Deferred.isDone(release))
      .pipe(Effect.forkScoped({ startImmediately: true }))
    const response = yield* app.reload.pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    expect(response.status).toBe(409)
    expect(yield* Fiber.join(rebuild)).toBe(true)
    expect(yield* Fiber.join(admission)).toBe(true)
  }),
)

it.live("invalid reload returns only a safe diagnostic and admits a corrected retry", () =>
  Effect.gen(function* () {
    const app = yield* server
    const file = path.join(app.directory, "opencode.json")
    const url = new URL("http://opencode.local/api/location")
    url.searchParams.set("location[directory]", app.directory)
    expect((yield* Effect.promise(() => app.handler(new Request(url)))).status).toBe(200)
    yield* Effect.promise(() => Bun.write(file, "{synthetic-private-input"))
    const response = yield* app.reload
    expect(response.status).toBe(400)
    expect(yield* Effect.promise(() => response.json())).toEqual({
      _tag: "InvalidRequestError",
      message: "Invalid configuration",
    })
    yield* Effect.promise(() => Bun.write(file, "{}"))
    expect((yield* app.reload).status).toBe(204)
  }),
)
