import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SessionStore } from "@opencode/core/session/store"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionChild } from "@opencode/core/session/child"
import { LanguageModel } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Review complete", "review") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(
      LayerNode.group([
        Session.node,
        Job.node,
        SubagentJob.node,
        LocationServiceMap.node,
        SessionStore.node,
        Bus.node,
        Database.node,
      ]),
      [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        LayerNodePlatform.aiClient.replace(llmLayer),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
            resolve: (_session, _available, request) =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  LanguageModel.make({ id: request.agent, provider: "test", api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }) }),
                  {
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    cost: [],
                    limit: { context: 200_000, output: 32_000 },
                  },
                ),
              ),
          }),
        ),
      ],
    ),
  ),
)

describe("subagent observer lifetime", () => {
  for (const [evict, outcome] of [
    [false, "completed"],
    [true, "completed"],
    [true, "cancelled"],
  ] as const) {
    it.live(
      `notifies an idle parent exactly once after its moved child ${outcome} (evict=${evict})`,
      () =>
        Effect.gen(function* () {
          const parentDir = yield* tmpdirScoped()
          const childDir = yield* tmpdirScoped()
          yield* Effect.promise(() =>
            Bun.write(`${childDir.path}/opencode.json`, JSON.stringify({ agents: { reviewer: { mode: "subagent" } } })),
          )
          const sessions = yield* Session.Service
          const locations = yield* LocationServiceMap.Service
          const jobs = yield* Job.Service
          const subagents = yield* SubagentJob.Service
          const llm = yield* TestLLM.Test
          const model = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })
          const agent = Agent.ID.make("reviewer")
          const parent = yield* sessions.create({
            location: { directory: AbsolutePath.make(parentDir.path) },
            agent: Agent.ID.make("build"),
            model,
          })
          const child = yield* sessions.create({ parentID: parent.id, agent, model })
          yield* sessions.move({ sessionID: child.id, directory: AbsolutePath.make(childDir.path) })
          yield* sessions.wait(child.id)
          expect((yield* sessions.get(child.id)).location.directory).toBe(AbsolutePath.make(childDir.path))
          yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
            Effect.provide(locations.get(parent.location)),
          )
          const bus = yield* Bus.Service
          const database = yield* Database.Service
          const store = yield* SessionStore.Service
          const ownership = yield* SessionExecutionStore.make(database.db)
          const permit = yield* ownership.begin(parent.id)
          if (!permit) return yield* Effect.die("Missing idle parent fixture ownership")
          yield* ownership.settle(permit, "completed")
          const parentMessageID = SessionMessage.ID.create()
          const parentCallID = "call-review"
          const promptID = SessionMessage.ID.create()
          const input = {
            agent,
            sessionID: child.id,
            description: "Review fixture",
            prompt: "Review the fixture",
          }
          yield* bus.publish(SessionEvent.Step.Started, {
            sessionID: parent.id,
            assistantMessageID: parentMessageID,
            agent: Agent.ID.make("build"),
            model,
            started: 0,
          })
          yield* bus.publish(SessionEvent.Tool.Input.Started, {
            sessionID: parent.id,
            assistantMessageID: parentMessageID,
            id: parentCallID,
            name: "subagent",
          })
          yield* bus.publish(SessionEvent.Tool.Called, {
            sessionID: parent.id,
            assistantMessageID: parentMessageID,
            id: parentCallID,
            input,
            executed: false,
          })
          yield* bus.publish(SessionEvent.Tool.Success, {
            sessionID: parent.id,
            assistantMessageID: parentMessageID,
            id: parentCallID,
            content: [{ type: "text", text: "Background admitted" }],
            executed: false,
          })
          // Tool continuation refuses a child in another location. Exercise the observer
          // at the linked-job boundary with the recorded parent call and moved child.
          const link = yield* subagents.prepare({
            prompt_id: promptID,
            child_id: child.id,
            parent_id: parent.id,
            parent_message_id: parentMessageID,
            parent_call_id: parentCallID,
            directory: parent.location.directory,
            workspace_id: parent.location.workspaceID,
            agent,
            model,
            description: input.description,
            source: "tool",
            input,
            mode: "background",
          })
          if (!link) return yield* Effect.die("Missing moved child link")
          expect(link).toMatchObject({
            directory: parentDir.path,
            child_directory: childDir.path,
            original_input: input,
          })
          yield* sessions.prompt({ id: promptID, sessionID: child.id, text: input.prompt, resume: false })
          const children = yield* SessionChild.make(database.db, store, bus)
          expect(yield* children.validate(link)).toBe(true)
          const gate = yield* llm.gate()
          const job = yield* subagents
            .start({
              kind: "subagent",
              parentSessionID: parent.id,
              childSessionID: child.id,
              parentMessageID,
              parentCallID,
              promptID,
              agent,
              description: input.description,
            })
            .pipe(Effect.provide(locations.get(parent.location)))
          expect(job).toMatchObject({ id: `child:${child.id}:${promptID}`, status: "running" })
          yield* gate.started
          expect((yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")).toEqual([])
          if (evict) {
            expect(yield* locations.has(parent.location)).toBe(true)
            yield* locations.invalidate(parent.location)
            // Rebuilding a location must not lose or duplicate its former observer.
            yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
              Effect.provide(locations.get(parent.location)),
            )
            yield* locations.invalidate(parent.location)
            expect(yield* locations.has(parent.location)).toBe(false)
          }
          expect(yield* jobs.pendingBackground).toMatchObject([{ id: job.id, status: "running" }])
          if (outcome === "cancelled") yield* jobs.cancel(job.id)
          yield* gate.release
          expect((yield* jobs.wait({ id: job.id })).info?.status).toBe(outcome)
          yield* llm.wait(2).pipe(Effect.timeout("2 seconds"))
          yield* sessions.wait(parent.id)
          const notices = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
          expect(notices).toHaveLength(1)
          expect(notices[0]).toMatchObject({
            id: link.notification_id,
            metadata: {
              source: "subagent",
              childID: child.id,
              promptID,
              parentMessageID,
              parentCallID,
              state: outcome,
            },
          })
          expect((yield* children.read(promptID))?.notification_state).toBe("delivered")
          expect(yield* jobs.pendingBackground).toEqual([])
          yield* locations.invalidate(parent.location)
          yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(
            Effect.provide(locations.get(parent.location)),
          )
          expect((yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")).toEqual(
            notices,
          )
          expect((yield* llm.requests()).map((request) => String(request.model.id))).toEqual(["reviewer", "build"])
        }),
      20_000,
    )
  }
})
