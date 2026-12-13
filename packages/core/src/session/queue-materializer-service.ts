export * as SessionQueueMaterializer from "./queue-materializer-service.js"

import { Context, type Effect } from "effect"
import type { SessionQueue } from "@opencode/schema/session-queue"
import type { SessionMessage } from "./message.js"
import type { SessionQueuePrepared } from "./queue-prepared.js"
import type { SessionQueueStore } from "./queue-store.js"
import type { SessionSchema } from "./schema.js"
import type { Bus } from "../bus.js"
import type { SessionRunner } from "./runner/index.js"

export class Unavailable extends Error {}

export interface Interface {
  readonly check: (sessionID: SessionSchema.ID, request: SessionQueue.Submit) => Effect.Effect<void, unknown>
  readonly prepare: (input: {
    readonly entry: SessionQueue.Entry
    readonly scheduled?: boolean
    readonly cached?: SessionQueuePrepared.Info
    readonly selection?: SessionQueue.Submit["selection"]
    readonly messageID: SessionMessage.ID
  }) => Effect.Effect<SessionQueuePrepared.Info, unknown>
  readonly execute: (input: {
    readonly sessionID: SessionSchema.ID
    readonly messageID: SessionMessage.ID
    readonly prepared: SessionQueuePrepared.Info
    readonly commit: (
      publication: readonly [Bus.PublishInput, ...Bus.PublishInput[]],
    ) => Effect.Effect<void, SessionQueueStore.Failure>
    readonly done: Effect.Effect<void, SessionQueueStore.Failure>
    readonly guard: Effect.Effect<void, SessionQueueStore.Failure>
    readonly execution?: SessionRunner.Execution
  }) => Effect.Effect<void, unknown>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionQueueMaterializer") {}
