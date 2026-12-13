import { describe, expect } from "bun:test"
import path from "node:path"
import { ai, LanguageModel, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { aiClient } from "../src/effect/app-node-platform.js"
import { Database } from "../src/database/database.js"
import { Agent } from "../src/agent.js"
import { Bus } from "../src/bus.js"
import { Config } from "../src/config.js"
import { Environment } from "../src/environment/index.js"
import { FileAccess } from "../src/file-access.js"
import { Flag } from "../src/flag.js"
import { Global } from "@opencode/util/global"
import { Job } from "../src/job.js"
import { Location } from "../src/location.js"
import { AbsolutePath } from "../src/schema.js"
import { ManagedCommand } from "../src/managed-command.js"
import { ManagedCommandTable } from "../src/managed-command.sql.js"
import { ManagedProfile } from "../src/managed-profile.js"
import { ManagedAccess } from "../src/managed-access.js"
import { Permission } from "../src/permission.js"
import { PersistentPty } from "../src/persistent-pty/index.js"
import { PluginSupervisor } from "../src/plugin/supervisor.js"
import { RipgrepBinary } from "../src/ripgrep/binary.js"
import { Session } from "../src/session.js"
import { SessionExecution } from "../src/session/execution.js"
import { SessionExecutionStore } from "../src/session/execution/store.js"
import { SessionMessage } from "../src/session/message.js"
import { SessionProjector } from "../src/session/projector.js"
import { SessionStore } from "../src/session/store.js"
import { SessionRetirement } from "../src/session/retirement.js"
import { SessionRunner } from "../src/session/runner/index.js"
import { SessionRunnerLLM } from "../src/session/runner/llm.js"
import { SessionRunnerModel } from "../src/session/runner/model.js"
import { SessionStep } from "../src/session/runner/step.js"
import { Shell } from "../src/shell.js"
import { ShellSelect } from "../src/shell/select.js"
import { Snapshot } from "../src/snapshot.js"
import { Tool } from "../src/tool.js"
import { ToolOutput } from "../src/tool-output.js"
import { ShellTool } from "../src/tool/plugin/shell.js"
import { managedCapability } from "./fixture/managed-capability.js"
import { managedFixture } from "./fixture/managed-linux.js"
import { offlineModels } from "./fixture/models.js"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty.js"
import { tempGlobalLayer } from "./fixture/global.js"
import { testEffect } from "./lib/effect.js"
import { permissionLayer } from "./lib/permission.js"
import { registerToolPlugin } from "./lib/tool.js"

const it = testEffect(Layer.empty)
const plugins = makeLocationNode({
  name: "test/managed-shell-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(ShellTool.Plugin)),
  deps: [
    Agent.node,
    Bus.node,
    Flag.node,
    Database.node,
    ManagedCommand.node,
    Location.node,
    SessionRetirement.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Permission.node,
    RipgrepBinary.node,
    Session.node,
    Job.node,
    Shell.node,
    ShellSelect.node,
    Tool.node,
  ],
})

describe.skipIf(!managedCapability.available)("managed shell native execution", () => {
  for (const mode of [
    "success",
    "readonly",
    "lookalike",
    "ordered-allow",
    "ordered-deny",
    "stale",
    "outside",
    "background",
    "stop",
    "retire",
    "cooperative",
  ] as const) {
    it.live(`native execution -> provider step -> real shell: ${mode}`, () =>
      Effect.gen(function* () {
        const fixture = yield* Effect.acquireRelease(Effect.promise(managedFixture), (value) =>
          Effect.promise(() => value[Symbol.asyncDispose]()),
        )
        const cancel = yield* Deferred.make<void>()
        const readOnly = mode === "readonly" || mode === "ordered-deny"
        const model = SessionRunnerModel.resolved(
          LanguageModel.make({
            id: "test",
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://example.invalid/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 100_000, output: 1_000 },
            cost: [],
          },
        )
        let captured: SessionExecutionStore.Permit | undefined
        let providerRequests = 0
        const runner = makeLocationNode({
          service: SessionRunner.Service,
          layer: Layer.effect(
            SessionRunner.Service,
            Effect.gen(function* () {
              const steps = yield* SessionStep.make
              const registry = yield* Tool.Service
              const db = (yield* Database.Service).db
              const ownership = yield* SessionExecutionStore.make(db)
              return SessionRunner.Service.of({
                drain: (input) =>
                  Effect.gen(function* () {
                    yield* input.execution?.prepare(Effect.void) ?? Effect.void
                    yield* input.execution?.ready ?? Effect.void
                    captured = input.execution?.managed
                    if (!captured) return yield* Effect.die("Native runner did not capture original permit")
                    const original = captured
                    const tools = yield* registry.snapshot()
                    yield* steps.attempt({
                      execution: input.execution,
                      sessionID: input.sessionID,
                      assistantMessageID: SessionMessage.ID.create(),
                      agent: Agent.defaultID,
                      model,
                      isLocationClosed: () => false,
                      prepared: {
                        request: ai.request({ model: model.model, prompt: "Run the controlled managed shell" }),
                        options: {},
                        retry: () => Effect.void,
                        executeTool: (call) =>
                          Effect.gen(function* () {
                            if (mode === "stale") {
                              yield* ownership.cancel(original)
                              expect(yield* ownership.begin(input.sessionID)).toBeDefined()
                            }
                            return yield* tools.execute(
                              mode === "cooperative" ? { ...call, cancel: Deferred.await(cancel) } : call,
                            )
                          }),
                      },
                      retry: () => Effect.succeed({ retry: false }),
                      recoverContinuation: false,
                      recoverOverflow: Effect.succeed(false),
                      recoverSignature: Effect.succeed(false),
                    })
                    return SessionRunner.DrainResult.Complete()
                  }),
              })
            }),
          ),
          deps: [Bus.node, Database.node, Tool.node, ToolOutput.node, Snapshot.node, aiClient],
        })
        const policy = ManagedProfile.capture("1", "[]", fixture.workspace)
        const layer = AppNodeBuilder.build(
          LayerNode.group([
            Database.node,
            Session.node,
            SessionExecution.node,
            SessionProjector.node,
            SessionStore.node,
          ]),
          [
            Global.node.replace(tempGlobalLayer),
            Config.node.replace(Config.configured({ system: false, global: false, project: false })),
            offlineModels,
            PersistentPty.node.replace(disabledPersistentPtyLayer),
            RipgrepBinary.node.replace(
              Layer.succeed(
                RipgrepBinary.Service,
                RipgrepBinary.Service.of({
                  filepath: Effect.die("Unexpected rg download"),
                  installed: Effect.succeed(undefined),
                }),
              ),
            ),
            Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
            PluginSupervisor.node.replace(
              plugins.mapLayer((layer) => layer.pipe(Layer.provide(Layer.succeed(ManagedProfile.Policy, policy)))),
            ),
            SessionRunnerLLM.node.replace(runner),
            Snapshot.node.replace(Snapshot.noopLayer),
            aiClient.replace(
              TestLLM.testLayer({
                fallback: TestLLM.complete(
                  { reason: "stop" },
                  StreamEvent.toolCall({
                    id: "managed-call",
                    name: "shell",
                    input: {
                      command:
                        mode === "stop" || mode === "retire" || mode === "cooperative"
                          ? "touch ran; exec /usr/bin/sleep 60"
                          : readOnly
                            ? "printf native; if touch ran; then exit 77; fi; mkdir /tmp/build; printf scratch > /tmp/build/result"
                            : "printf native; touch ran",
                      ...(mode === "outside" ? { workdir: "/tmp" } : {}),
                      ...(mode === "background" ? { background: true } : {}),
                    },
                  }),
                ),
                transformRequest: (request) => {
                  providerRequests++
                  return request
                },
              }),
            ),
          ],
        ).pipe(Layer.provide(Layer.succeed(ManagedProfile.Policy, policy)))
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const store = yield* SessionStore.Service
          const execution = yield* SessionExecution.Service
          const db = (yield* Database.Service).db
          const session = yield* sessions.create({
            location: Location.Ref.make({ directory: AbsolutePath.make(fixture.workspace) }),
            model: model.ref,
            ...(mode === "readonly" ? { agent: Agent.ID.make("reviewer") } : {}),
            ...(mode === "lookalike" ? { agent: Agent.ID.make("reviewer-extra") } : {}),
            ...(mode === "ordered-allow" || mode === "ordered-deny"
              ? {
                  permissions: [
                    { action: "edit", resource: "*", effect: mode === "ordered-allow" ? "deny" : "allow" },
                    { action: "edit", resource: "*", effect: mode === "ordered-allow" ? "allow" : "deny" },
                  ] satisfies Permission.Ruleset,
                }
              : {}),
          })
          if (mode === "readonly" || mode === "lookalike" || mode === "ordered-allow" || mode === "ordered-deny")
            expect(yield* ManagedAccess.recorded(db, session.id)).toBe(readOnly)
          const running = yield* execution.resume(session.id).pipe(Effect.forkScoped)
          if (mode === "stop" || mode === "retire" || mode === "cooperative") {
            yield* Effect.promise(async () => {
              const deadline = performance.now() + 10_000
              while (!(await Bun.file(path.join(fixture.workspace, "ran")).exists())) {
                if (performance.now() >= deadline) throw new Error("Managed shell never reached running barrier")
                await Bun.sleep(5)
              }
            })
            if (mode === "stop") expect(yield* execution.interrupt(session.id)).toBe(true)
            if (mode === "retire") expect((yield* execution.retire(session.id)).commandStatus).not.toBe("drained")
            if (mode === "cooperative") yield* Deferred.succeed(cancel, undefined)
          }
          if (mode === "success") yield* Fiber.join(running)
          else yield* Fiber.await(running)
          expect(captured?.session_id).toBe(session.id)
          expect(providerRequests).toBe(1)
          const rows = yield* db.select().from(ManagedCommandTable)
          const admitted =
            mode === "success" ||
            mode === "readonly" ||
            mode === "lookalike" ||
            mode === "ordered-allow" ||
            mode === "ordered-deny" ||
            mode === "stop" ||
            mode === "retire" ||
            mode === "cooperative"
          expect(rows).toHaveLength(admitted ? 1 : 0)
          if (admitted)
            expect(rows[0]).toMatchObject({
              state: "confirmed",
              execution_id: captured?.id,
              owner: captured?.owner,
              fence: captured?.fence,
            })
          if (mode === "cooperative")
            expect(JSON.parse(rows[0]!.evidence!)).toMatchObject({ reason: "cancelled", cleanup: "confirmed" })
          if (mode === "cooperative")
            expect((yield* store.context(session.id))[0]).toMatchObject({
              content: [{ type: "tool", state: { status: "error", metadata: { interpreter: "bash" } } }],
            })
          if (
            mode === "success" ||
            mode === "readonly" ||
            mode === "lookalike" ||
            mode === "ordered-allow" ||
            mode === "ordered-deny"
          )
            expect((yield* store.context(session.id))[0]).toMatchObject({
              content: [
                {
                  type: "tool",
                  state: {
                    status: "completed",
                    metadata: {
                      interpreter: "bash",
                      managed: {
                        commandID: rows[0]?.id,
                        reason: "exit",
                        termination: { kind: "exit", exitCode: 0 },
                        cleanup: "confirmed",
                      },
                    },
                  },
                },
              ],
            })
          expect(yield* Effect.promise(() => Bun.file(path.join(fixture.workspace, "ran")).exists())).toBe(
            admitted && !readOnly,
          )
          if (mode === "retire") expect((yield* execution.retire(session.id)).commandStatus).toBe("unknown")
        }).pipe(Effect.provide(layer))
      }),
    )
  }
})
