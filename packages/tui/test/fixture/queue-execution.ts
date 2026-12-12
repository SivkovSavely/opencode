import { expect } from "bun:test"
import { Effect, Layer, Schema, Stream } from "effect"
import { TestLLM, compileRequest } from "../../../ai/src/testing"
import { Agent } from "@opencode/core/agent"
import { Command } from "@opencode/core/command"
import { Config } from "@opencode/core/config"
import { ConfigCommandPlugin } from "@opencode/core/config/plugin/command"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance/service"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Instructions } from "@opencode/core/instructions/index"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { Model } from "@opencode/core/model"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { Session } from "@opencode/core/session"
import { SessionQueueRuntime } from "@opencode/core/session/queue-runtime"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRetirement } from "@opencode/core/session/retirement"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { Snapshot } from "@opencode/core/snapshot"
import { AbsolutePath } from "@opencode/schema/schema"
import { Document } from "@opencode/schema/config"
import { SessionQueue } from "@opencode/schema/session-queue"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { offlineModels } from "../../../core/test/fixture/models"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { host } from "../../../core/test/plugin/host"

const llm = TestLLM.testLayer({ fallback: TestLLM.text("complete", "answer") })
export const queueExecutionLayer = AppNodeBuilder.build(
  LayerNode.group([
    Session.node,
    SessionQueueRuntime.node,
    SessionExecution.node,
    SessionRetirement.node,
    Instance.node,
    FSUtil.node,
    AppProcess.node,
    SubagentJob.node,
  ]),
  [
    offlineModels,
    LayerNodePlatform.aiClient.replace(llm),
    Watcher.node.replace(Watcher.configured({ enabled: false })),
    Config.node.replace(
      Config.testLayer([
        Schema.decodeUnknownSync(Document)({
          type: "document",
          info: { commands: { review: { agent: "build", template: "Review $ARGUMENTS" } } },
        }),
      ]),
    ),
    Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
    PluginSupervisor.node.replace(Layer.empty),
    Snapshot.node.replace(Snapshot.noopLayer),
    InstructionBuiltIns.node.replace(
      Layer.mock(InstructionBuiltIns.Service, { load: () => Effect.succeed(Instructions.empty) }),
    ),
    InstructionDiscovery.node.replace(
      Layer.mock(InstructionDiscovery.Service, {
        project: false,
        global: false,
        claude: false,
        load: () => Effect.succeed(Instructions.empty),
      }),
    ),
    SkillInstructions.node.replace(
      Layer.mock(SkillInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
    ),
    ReferenceInstructions.node.replace(
      Layer.mock(ReferenceInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
    ),
  ],
).pipe(Layer.provideMerge(llm))

// No runner/model-resolver replacement: admission and execution use native preparation.
export const executeCapturedQueue = (input: unknown, variant: string) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      location: { directory: AbsolutePath.make(directory.path) },
      title: "TUI capture execution",
    })
    const instances = yield* Instance.Service
    yield* Effect.gen(function* () {
      const providers = yield* Provider.Service
      yield* providers.transform((editor) => {
        editor.update(Provider.ID.make("demo"), (provider) => {
          provider.activation = "enabled"
        })
        editor.models.update(Provider.ID.make("demo"), Model.ID.make("model"), (model) => {
          model.package = "@opencode/ai/providers/openai/chat"
          model.settings = { ...model.settings, reasoningEffort: "medium" }
          model.variants = [{ id: Model.VariantID.make("high"), settings: { reasoningEffort: "high" } }]
          model.capabilities = { ...model.capabilities, input: ["text"], output: ["text"] }
        })
      })
      const agents = yield* Agent.Service
      yield* agents.transform((editor) =>
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.model = {
            providerID: Provider.ID.make("demo"),
            id: Model.ID.make("model"),
            variant: Model.VariantID.make("high"),
          }
        }),
      )
      const commands = yield* Command.Service
      yield* ConfigCommandPlugin.Plugin.effect(
        host({
          command: {
            list: () => Effect.die("unused command list"),
            reload: commands.reload,
            transform: commands.transform,
          },
          event: { subscribe: () => Stream.empty },
        }),
      )
    }).pipe(instances.provide(session))
    const queue = yield* SessionQueueRuntime.Service
    const scope = { sessionID: session.id, projectID: session.projectID, ...session.location }
    const captured = Schema.decodeUnknownSync(SessionQueue.Submit)(input)
    yield* queue.submit(scope, captured, { wake: false })
    const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(SessionQueue.Snapshot))(
      JSON.stringify(yield* queue.snapshot(scope)),
    )
    expect(snapshot.items[0]?.payload).toEqual(captured.payload)
    yield* queue.resume(scope)
    yield* sessions.wait(session.id)
    const client = yield* TestLLM.Test
    expect(yield* Effect.forEach(yield* client.requests(), compileRequest)).toMatchObject([
      {
        body: { model: "model", reasoning_effort: variant === "high" ? "high" : "medium" },
      },
    ])
    expect(String(snapshot.items[0]?.payload.model.variant)).toBe(variant)
    if (snapshot.items[0]?.payload.kind === "command")
      expect(String(snapshot.items[0].payload.selection?.variant)).toBe(variant)
  })
