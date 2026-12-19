import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { InstanceBootstrap } from "@/project/bootstrap"
import { InstanceStore } from "@/project/instance-store"
import { Session } from "@/session/session"
import { makeGoals, type Goal } from "@/session/goal"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([
    Session.node,
    SessionStatus.node,
    SessionRunState.node,
    SessionProjector.node,
    Database.node,
    InstanceStore.node,
  ]), [
    [InstanceBootstrap.node, Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))],
  ]),
)

it.instance("excludes goal verifiers before pagination but preserves direct access", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const { db } = yield* Database.Service
    const parent = yield* sessions.create({})
    const input = { parentID: parent.id, title: `goal child ${parent.id}` }
    const child = yield* sessions.create({ ...input, metadata: { goalVerifier: true } })
    expect(child.metadata?.goalVerifier).toBeUndefined()
    const hidden = yield* sessions.create({ ...input, goalVerifier: true })
    expect(hidden.metadata?.goalVerifier).toBe(true)
    yield* sessions.setMetadata({ sessionID: hidden.id, metadata: { other: true } })
    expect((yield* sessions.get(hidden.id)).metadata).toEqual({ goalVerifier: true, other: true })
    yield* db.run(sql`UPDATE session SET time_updated = ${child.time.updated + 1000} WHERE id = ${hidden.id}`)
    const page = { search: input.title, limit: 1 }
    expect((yield* sessions.list(page)).map((s) => s.id)).toEqual([child.id])
    expect((yield* sessions.listGlobal(page)).map((s) => s.id)).toEqual([child.id])
    expect((yield* sessions.children(parent.id, { visibleOnly: true })).map((s) => s.id)).toEqual([child.id])
    expect((yield* sessions.get(hidden.id)).id).toBe(hidden.id)
    yield* sessions.remove(parent.id)
    expect(yield* db.all(sql`SELECT id FROM session WHERE id IN (${hidden.id}, ${child.id})`)).toEqual([])
    expect(yield* db.all(sql`SELECT * FROM session_goal_verifier WHERE session_id = ${hidden.id}`)).toEqual([])
  }),
)

it.instance("goal metadata follows in-place changes and repairs missing legacy markers", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const goals = yield* makeGoals()
    const { db } = yield* Database.Service
    const { id } = yield* sessions.create({ metadata: { other: true } })
    yield* goals.change(id, () => ({ status: "active" } as Goal))
    yield* goals.change(id, goal => {
      if (!goal) return
      goal.status = "paused"
      return goal
    })
    const mutated = (yield* sessions.get(id)).metadata
    yield* db.run(sql`UPDATE session SET metadata = '{"other":true}' WHERE id = ${id}`)
    yield* goals.change(id, goal => goal)
    expect([mutated, (yield* sessions.get(id)).metadata]).toEqual([
      { other: true, goalStatus: "paused" },
      { other: true, goalStatus: "paused" },
    ])
  }),
)

it.instance("goal status survives metadata replacement and follows transitions", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const goals = yield* makeGoals()
    const session = yield* sessions.create({})
    yield* goals.change(session.id, () => ({ status: "active" } as Goal))
    yield* sessions.setMetadata({ sessionID: session.id, metadata: { goalStatus: "blocked", other: true } })
    expect((yield* sessions.get(session.id)).metadata).toEqual({ goalStatus: "active", other: true })
    yield* goals.pause(session.id, "Stopped")
    expect((yield* sessions.get(session.id)).metadata).toEqual({ goalStatus: "paused", other: true })
  }),
)

it.instance("public metadata replacement cannot forge or erase runtime state", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const { db } = yield* Database.Service
    const forged = { unattendedTurn: { fence: "fake" }, goalVerifier: true, goalStatus: "active" }
    const session = yield* sessions.create({ metadata: forged })
    expect(session.metadata).toBeUndefined()
    yield* sessions.setMetadata({ sessionID: session.id, metadata: { ...forged, old: true } })
    expect((yield* sessions.get(session.id)).metadata).toEqual({ old: true })
    const unattendedTurn = { fence: "real", messageID: "msg_real" }
    yield* db.run(sql`UPDATE session SET metadata = json_set(metadata, '$.unattendedTurn', json(${JSON.stringify(unattendedTurn)})) WHERE id = ${session.id}`)
    yield* sessions.setMetadata({ sessionID: session.id, metadata: { ...forged, replacement: true } })
    expect((yield* sessions.get(session.id)).metadata).toEqual({ unattendedTurn, replacement: true })
    yield* sessions.setMetadata({ sessionID: session.id, metadata: {} })
    expect((yield* sessions.get(session.id)).metadata).toEqual({ unattendedTurn })
    yield* sessions.remove(session.id)
  }),
)

it.instance("parent cancellation reaches hidden goal verifiers", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service
    const runs = yield* SessionRunState.Service
    const parent = yield* sessions.create({})
    const hidden = yield* sessions.create({ parentID: parent.id, goalVerifier: true })
    yield* status.set(hidden.id, { type: "busy" })
    yield* runs.cancel(parent.id)
    expect(yield* status.get(hidden.id)).toEqual({ type: "idle" })
  }),
)
