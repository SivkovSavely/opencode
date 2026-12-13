import { Agent } from "@opencode/core/agent"
import type { FileSystem } from "@opencode/core/filesystem"
import { Bus } from "@opencode/core/bus"
import { Image } from "@opencode/core/image"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { makeLocationServiceMap } from "./location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Skill } from "@opencode/core/skill"
import type { Location } from "@opencode/schema/location"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer } from "effect"

// Plain-prompt unit fixtures use virtual directories.
export const promptLocationNode = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* makeLocationServiceMap(
        (_ref: Location.Ref) =>
          LayerNode.compile(
            LayerNode.group([
              PluginHooks.node,
              Image.node,
              Skill.node,
              Plugin.node,
              Agent.node,
              Model.node,
              SessionRunnerModel.node,
            ]),
            {
              replacements: [
                Bus.node.replace(Layer.succeed(Bus.Service, bus)),
                Model.node.replace(Layer.mock(Model.Service, { available: () => Effect.succeed([]) })),
                ModelResolver.node.replace(Layer.mock(ModelResolver.Service, { fallback: () => Effect.undefined })),
                SessionStore.node.replace(Layer.mock(SessionStore.Service, { lastModel: () => Effect.undefined })),
                Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
              ],
            },
          ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      )
    }),
  ),
  deps: [Bus.node],
})
