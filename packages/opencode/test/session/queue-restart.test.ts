import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionQueue } from "@/session/queue"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([SessionQueue.node, Session.node, SessionProjector.node, Database.node])),
)

it.instance("protective blocks cannot make a frameless recovery hold restartable", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const queue = yield* SessionQueue.Service
    const { db } = yield* Database.Service
    const { id } = yield* sessions.create({})
    const state = () => db.get(sql`SELECT blocked, restartable FROM session_queue_state WHERE session_id = ${id}`)

    yield* queue.block(id)
    expect(yield* state()).toEqual({ blocked: 1, restartable: 1 })
    yield* queue.blockForRecovery(id)
    yield* queue.block(id)
    yield* queue.abandon(id)
    expect(yield* state()).toEqual({ blocked: 1, restartable: 0 })
    yield* queue.unblock(id)
    yield* queue.abandon(id)
    yield* queue.block(id)
    expect(yield* state()).toEqual({ blocked: 1, restartable: 1 })
    yield* queue.unblock(id)
    expect(yield* state()).toEqual({ blocked: 0, restartable: 0 })
    yield* queue.blockForRecovery(id)
    expect(yield* state()).toEqual({ blocked: 1, restartable: 0 })
  }),
)
