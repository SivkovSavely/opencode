import { expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { SessionLimits } from "@/session/limits"
import { SessionPrompt } from "@/session/prompt"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { provideTmpdirServer } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"

const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      CrossSpawnSpawner.node,
      SessionPrompt.node,
      Session.node,
      SessionStatus.node,
      SessionProjector.node,
    ]),
    [[InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })]],
  ).pipe(Layer.provideMerge(TestLLMServer.layer)),
)

for (const [mode, tool, name] of [
  ["immediate", "read", "immediate limit cancels a held provider request"],
  ["graceful", "read", "graceful limit finishes the tool without another provider turn"],
  ["unlimited", "read", "without a limit the tool causes a second provider turn"],
  ["immediate", "task", "immediate limit cancels a running task subagent"],
  ["graceful", "task", "graceful limit waits for a running task subagent without another parent turn"],
] as const) {
  it.live(name, () =>
    provideTmpdirServer(
      ({ llm }) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const prompt = yield* SessionPrompt.Service
          const status = yield* SessionStatus.Service
          const chat = yield* sessions.create({ title: "Run limits" })
          const gate = Promise.withResolvers<void>()
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              gate.resolve()
              SessionLimits.set(chat.id, [])
            }),
          )
          if (tool === "task") {
            yield* llm.tool("task", {
              description: "Inspect",
              prompt: "Inspect config",
              subagent_type: "general",
              background: false,
            })
            yield* llm.push(reply().wait(gate.promise).text("child finished").stop())
          } else {
            yield* llm.push(reply().wait(gate.promise).tool("read", { filePath: "opencode.json" }))
          }
          yield* llm.text("continued")
          const run = yield* prompt
            .prompt({
              sessionID: chat.id,
              model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("model") },
              parts: [{ type: "text", text: "Read the config" }],
            })
            .pipe(Effect.forkScoped)
          yield* awaitWithTimeout(llm.wait(tool === "task" ? 2 : 1), `${tool} never reached the provider`, "5 seconds")
          const child = tool === "task" ? (yield* sessions.children(chat.id))[0] : undefined
          if (tool === "task") {
            if (!child) throw new Error("Missing task session")
            expect((yield* status.get(child.id)).type).toBe("busy")
          }
          expect((yield* status.get(chat.id)).type).toBe("busy")
          if (mode !== "unlimited") {
            const result = SessionLimits.set(chat.id, [
              {
                id: "deadline",
                field: "deadline",
                op: "gte",
                value: Date.now() - 1,
                mode,
                queue: false,
                scheduled: false,
                manual: false,
                paused: false,
                rearm: false,
              },
            ])
            expect(result.rules[0].triggered).toBeNumber()
          }
          if (child && mode === "graceful") {
            expect((yield* status.get(chat.id)).type).toBe("busy")
            expect((yield* status.get(child.id)).type).toBe("busy")
          }
          if (mode !== "immediate") gate.resolve()
          const result = yield* awaitWithTimeout(Fiber.join(run), `${mode} prompt did not settle`, "5 seconds")
          yield* pollWithTimeout(
            status.get(chat.id).pipe(Effect.map((state) => (state.type === "idle" ? true : undefined))),
            `${mode} session did not return to idle`,
          )
          expect(yield* llm.calls).toBe(mode === "unlimited" || tool === "task" ? 2 : 1)
          if (result.info.role !== "assistant") throw new Error("Expected assistant response")
          if (child) {
            yield* pollWithTimeout(
              status.get(child.id).pipe(Effect.map((state) => (state.type === "idle" ? true : undefined))),
              `${mode} subagent did not return to idle`,
            )
            const history = yield* sessions.messages({ sessionID: child.id })
            const answer = history.findLast((message) => message.info.role === "assistant")
            if (answer?.info.role !== "assistant") throw new Error("Missing subagent response")
            const task = result.parts.find((part) => part.type === "tool" && part.tool === "task")
            if (mode === "immediate") {
              expect(answer.info.error?.name).toBe("MessageAbortedError")
              expect(task).toMatchObject({
                state: { status: "error", error: expect.stringContaining(`Task cancelled (task_id: ${child.id})`) },
              })
              return
            }
            expect(answer.info.error).toBeUndefined()
            expect(task).toMatchObject({
              state: { status: "completed", output: expect.stringContaining("child finished") },
            })
          }
          if (mode === "immediate") {
            expect(result.info.error?.name).toBe("MessageAbortedError")
            return
          }
          expect(result.info.error).toBeUndefined()
          if (mode === "graceful") {
            expect(result.info.finish).toBe("tool-calls")
            expect(result.parts.find((part) => part.type === "tool")?.state.status).toBe("completed")
            return
          }
          expect(result.parts.find((part) => part.type === "text")?.text).toBe("continued")
        }),
      {
        config: (baseURL) => ({
          provider: {
            test: {
              npm: "@ai-sdk/openai-compatible",
              options: { apiKey: "test", baseURL },
              models: { model: { name: "Test", tool_call: true, limit: { context: 100000, output: 10000 } } },
            },
          },
        }),
      },
    ),
  )
}
