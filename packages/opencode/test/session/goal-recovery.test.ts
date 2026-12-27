import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { InstanceBootstrap } from "@/project/bootstrap"
import { InstanceStore } from "@/project/instance-store"
import { InstanceState } from "@/effect/instance-state"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { SessionQueue } from "@/session/queue"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { makeGoals, type Review } from "@/session/goal"
import { provideInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
const it = testEffect(AppNodeBuilder.build(CrossSpawnSpawner.node))

for (const mode of ["nonGit", "disabled", "length", "variant", "lost", "repeated", "unrelated", "missingGit", "changed", "edit", "held edit"] as const) {
  it.live(`recover recorded blind verdict once after DB reopen: ${mode}`, () => Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: ["disabled", "missingGit", "changed"].includes(mode), config: { snapshot: mode !== "disabled" } })
    const file = `${yield* tmpdirScoped()}/goals.sqlite`
    const open = () => AppNodeBuilder.build(LayerNode.group([
      Session.node, SessionProjector.node, SessionPrompt.node, SessionQueue.node, Database.node, InstanceStore.node,
    ]), [
      [Database.node, Database.layerFromPath(file)],
      [InstanceBootstrap.node, Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))],
    ])
    const providerID = ProviderV2.ID.make("test")
    const modelID = ModelV2.ID.make("candidate")
    const edit = mode.endsWith("edit")
    const key = MessageID.ascending()
    const id = yield* Effect.gen(function* () {
      const sessions = yield* Session.Service
      const goals = yield* makeGoals()
      const ctx = yield* InstanceState.context
      const parent = yield* sessions.create({ model: { providerID, id: modelID, variant: "high" } })
      const child = yield* sessions.create({ parentID: parent.id, goalVerifier: true })
      const first: Review = { sessionID: SessionID.create(), model: "opencode-go/deepseek-v4.1-flash", variant: "high", stage: "first", verdict: "complete" }
      const blind: Review = { sessionID: child.id, model: "test/candidate", variant: "high", stage: "blind", verdict: "pending" }
      const running = MessageID.ascending()
      const history: Review[] = []
      if (mode === "repeated" || mode === "unrelated") history.push({ ...blind, sessionID: SessionID.create(), verdict: "stale" })
      if (mode === "unrelated") history.push({ ...first, sessionID: SessionID.create(), verdict: "continue" })
      yield* goals.change(parent.id, () => ({
        objective: "test", status: "active", stage: "blind", running, epoch: "before", lineage: "unavailable", owner: "old",
        root: ctx.worktree, model: blind.model, variant: blind.variant, agent: "build", requests: edit ? { [key]: "edit new" } : {}, failures: 0,
        ledger: [], history: [...history, first, blind], votes: [first], tree: ["lost", "repeated", "unrelated", "changed"].includes(mode) ? "previous" : undefined,
      }))
      if (edit) {
        const queue = yield* SessionQueue.Service
        yield* queue.registerSteer(parent.id, key, {
          kind: "command", command: "goal", arguments: "edit new", agent: "build", variant: "high", model: {providerID, modelID},
        }, { goalEdit: true })
        if (mode === "held edit") yield* queue.block(parent.id)
      }
      yield* sessions.setAgentModel({sessionID: parent.id, agent: "build", time: Date.now(), model: { providerID, id: ModelV2.ID.make("changed"), variant: "low" }})
      const messageID = MessageID.ascending()
      yield* sessions.updateMessage({
        id: messageID, sessionID: child.id, parentID: running, role: "assistant", agent: "build", mode: "build",
        modelID, providerID, variant: mode === "variant" ? "low" : "high", finish: mode === "length" ? "length" : "stop",
        path: { cwd: dir, root: ctx.worktree }, time: { created: 1, completed: 2 }, cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })
      yield* sessions.updatePart({ type: "text", id: PartID.ascending(), sessionID: child.id, messageID,
        text: JSON.stringify({ verdict: "complete", reason: "verified candidate" }) })
      if (mode === "changed") yield* sessions.updatePart({ type: "step-finish", id: PartID.ascending(), sessionID: child.id, messageID,
        reason: "stop", snapshot: "previous", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })
      return parent.id
    }).pipe(provideInstance(dir), Effect.provide(open()), Effect.scoped)

    yield* Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const goals = yield* makeGoals()
      const sessions = yield* Session.Service
      expect((yield* sessions.get(id)).model?.id).toBe(ModelV2.ID.make("changed"))
      expect((yield* goals.read(id))?.history.at(-1)?.verdict).toBe("pending")
      yield* prompt.recoverGoal!(id, "before")
      const result = yield* goals.read(id)
      expect((yield* sessions.get(id)).metadata?.goalStatus).toBe(result?.status)
      if (edit) {
        const queue = yield* SessionQueue.Service
        expect((yield* queue.list(id)).items).toHaveLength(mode === "held edit" ? 1 : 0)
        expect(result?.requests[key]).toBe("edit new")
        if (mode === "held edit") {
          expect(result).toMatchObject({status: "paused", objective: "test"})
          return
        }
        expect(result).toMatchObject({objective: "new", steer: "new", stage: "executor", owner: "unavailable"})
        expect(result?.history.at(-1)?.verdict).toBe("superseded")
        expect(result?.votes).toBeUndefined()
        return
      }
      if (mode === "length" || mode === "variant") {
        expect(result?.status).toBe("paused")
        expect(result?.reason).toContain(mode)
        expect(result?.votes).toHaveLength(1)
        return
      }
      if (["lost", "repeated", "unrelated", "missingGit", "changed"].includes(mode)) {
        expect(result?.history.at(-1)?.verdict).toBe("stale")
        expect(result?.votes).toEqual([])
        expect(result?.status).toBe(mode === "repeated" ? "paused" : "active")
        return
      }
      expect(result?.status).toBe("complete")
      expect(result?.votes?.map(v => v.model)).toEqual(["opencode-go/deepseek-v4.1-flash", "test/candidate"])
      expect(result?.running).toBeUndefined()
      yield* prompt.recoverGoal!(id, "before")
      expect(yield* goals.read(id)).toEqual(result)
    }).pipe(provideInstance(dir), Effect.provide(open()), Effect.scoped)

    if (mode === "nonGit" || mode === "disabled") {
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const goals = yield* makeGoals()
        const persisted = yield* goals.read(id)
        expect(persisted?.status).toBe("complete")
        expect((yield* sessions.get(id)).metadata?.goalStatus).toBe(persisted?.status)
      }).pipe(provideInstance(dir), Effect.provide(open()), Effect.scoped)
    }
  }))
}
