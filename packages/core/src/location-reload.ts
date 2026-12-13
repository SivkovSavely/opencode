export * as LocationReload from "./location-reload.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Option, Scope, Semaphore } from "effect"

export interface Interface {
  readonly activity: Semaphore.Semaphore["withPermit"]
  readonly exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<Option.Option<A>, E, R>
  readonly authorize: Effect.Effect<number, never, Scope.Scope>
}

// Ordinary admissions run concurrently. Only reload needs every permit, and must never queue.
const capacity = Number.MAX_SAFE_INTEGER
export const make = (): Interface => {
  const gate = Semaphore.makeUnsafe(capacity)
  return {
    activity: gate.withPermit,
    exclusive: gate.withPermitsIfAvailable(capacity),
    authorize: Effect.acquireRelease(gate.take(1), () => gate.release(1)),
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LocationReload") {}

export const node = makeGlobalNode({ service: Service, layer: Layer.sync(Service, make), deps: [] })
