import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { Workspace } from "@opencode/schema/workspace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const calls: Parameters<SessionExecution.Interface["retryNow"]>[] = []
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    Watcher.node.replace(Watcher.configured({ enabled: false })),
    SessionExecution.node.replace(
      Layer.succeed(SessionExecution.Service, {
        active: Effect.succeed(new Set<Session.ID>()),
        isActive: () => Effect.succeed(false),
        resume: () => Effect.die("unexpected resume"),
        wake: () => Effect.die("unexpected wake"),
        poke: () => Effect.die("unexpected poke"),
        interrupt: () => Effect.succeed(false),
        awaitIdle: () => Effect.void,
        retryNow: (...args) => Effect.sync(() => calls.push(args) === 1),
      }),
    ),
  ]),
)

it.live("retry-now only forwards local sessions and returns the execution decision", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    const local = yield* sessions.create({ location: { directory } })
    const other = yield* sessions.create({ location: { directory: AbsolutePath.make((yield* tmpdirScoped()).path) } })
    const remote = yield* sessions.create({ location: { directory, workspaceID: Workspace.ID.create() } })
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const rpc = yield* Rpc.Service
      yield* plugins.awaitActivation
      const retry = { attempt: 2, at: 12345 }
      const release = (sessionID: string) => rpc.call("retry-now", "release", { sessionID, ...retry })
      for (const id of ["ses_missing", other.id, remote.id]) expect(yield* release(id)).toEqual({ accepted: false })
      expect(calls).toEqual([])
      expect(yield* release(local.id)).toEqual({ accepted: true })
      expect(yield* release(local.id)).toEqual({ accepted: false })
      expect(calls).toEqual([[local.id, retry], [local.id, retry]])
    }).pipe(Effect.provide(locations.get(local.location)))
  }),
)
