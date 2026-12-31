import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LocationServiceMap.node, [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    Watcher.node.replace(Watcher.configured({ enabled: false })),
  ]),
)

it.live("build info reports the server PID and unavailable revision in an unbundled checkout", () =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const rpc = yield* Rpc.Service
      yield* plugins.awaitActivation
      expect(yield* rpc.call("experimental.buildInfo", "get", {})).toEqual({
        revision: "unavailable",
        pid: process.pid,
      })
    }).pipe(Effect.provide(locations.get({ directory })))
  }),
)
