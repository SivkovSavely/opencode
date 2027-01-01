import { expect } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionQueueV1 } from "@opencode-ai/schema/v1/session-queue"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionLimits } from "@/session/limits"
import { SessionQueue } from "@/session/queue"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      SessionQueue.node,
      Session.node,
      SessionProjector.node,
      Database.node,
      EventV2Bridge.node,
      EventV2.node,
    ]),
  ),
)
const payload: SessionQueueV1.Payload = {
  kind: "prompt",
  agent: "build",
  model: { providerID: "test", modelID: "test" },
  parts: [{ type: "text", text: "pending" }],
}

for (const source of ["scheduled", "queue"] as const) {
  it.instance(`a ${source} limit preserves pending input even on explicit flush`, () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const queue = yield* SessionQueue.Service
      const session = yield* sessions.create({})
      const input = { id: "occ_test", payload }
      const snapshot =
        source === "scheduled"
          ? yield* queue.enqueueScheduled(session.id, input, {
              type: "scheduled",
              scheduleID: "sch_test",
              occurrenceID: input.id,
            })
          : yield* queue.enqueue(session.id, input)
      yield* Effect.addFinalizer(() => Effect.sync(() => SessionLimits.set(session.id, [])))
      SessionLimits.set(session.id, [
        {
          id: "past",
          field: "deadline",
          op: "gte",
          value: Date.now() - 1000,
          mode: "graceful",
          queue: source === "queue",
          scheduled: source === "scheduled",
          manual: false,
          paused: false,
          rearm: false,
        },
      ])
      expect(yield* queue.claimNext(session.id, true)).toBeUndefined()
      expect(yield* queue.list(session.id)).toEqual(snapshot)
      SessionLimits.set(session.id, [])
      expect((yield* queue.claimNext(session.id))?.id).toBe(input.id)
    }),
  )
}
