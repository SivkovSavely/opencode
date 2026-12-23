import { expect } from "bun:test"
import { Effect } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginInternal } from "@opencode/core/plugin/internal"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { Tool } from "@opencode/core/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { tempLocationLayer } from "../fixture/location"
import { offlineModels } from "../fixture/models"
import { testEffect } from "../lib/effect"
import { permissionLayer } from "../lib/permission"
import { executeTool, toolIdentity } from "../lib/tool"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([PluginInternal.requirements, Plugin.node]), [
    Location.node.replace(tempLocationLayer),
    Global.node.replace(tempGlobalLayer),
    Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
    offlineModels,
  ]),
)

it.live("built-in worker status reaches the coordinator captured before activation clears ambient services", () =>
  Effect.gen(function* () {
    const execution = yield* SessionExecution.Service
    const inspected: Session.ID[] = []
    const internal = yield* PluginInternal.list().pipe(
      Effect.provideService(SessionExecution.Service, {
        ...execution,
        drainIdentity: (id) =>
          Effect.gen(function* () {
            inspected.push(id)
            return yield* (execution.drainIdentity?.(id) ?? Effect.succeed(undefined))
          }),
      }),
    )
    const plugins = yield* Plugin.Service
    yield* plugins.activate(internal.pre.filter((plugin) => plugin.id === "opencode.tool.session-worker"))
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const parent = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    const id = Session.ID.create()
    yield* sessions.create({
      id,
      parentID: parent.id,
      agent: Agent.defaultID,
      metadata: { "opencode.task.origin": JSON.stringify([parent.id, id]) },
    })
    const tools = yield* Tool.Service
    const result = yield* executeTool(tools, {
      ...toolIdentity,
      sessionID: parent.id,
      call: { type: "tool-call", id: "worker", name: "session_worker", input: { action: "status", sessionID: id } },
    })
    expect(result).toMatchObject({ status: "completed", output: { active: false, job: null } })
    expect(inspected).toEqual([id])
  }),
)
