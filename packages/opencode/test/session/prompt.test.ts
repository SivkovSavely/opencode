import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { Global } from "@opencode-ai/core/global"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { eq, sql } from "drizzle-orm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { expect } from "bun:test"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Logger, Scope, Schema } from "effect"
import path from "path"
import { fileURLToPath } from "url"
import { randomUUID } from "node:crypto"
import { NamedError } from "@opencode-ai/core/util/error"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Auth } from "../../src/auth"
import { CodexAuthPlugin } from "../../src/plugin/openai/codex"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"

import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { SessionMessageTable } from "@opencode-ai/core/session/sql"
import { SessionQueueTable } from "@opencode-ai/core/session/queue.sql"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { makeGoals } from "../../src/session/goal"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { Runner } from "@/effect/runner"
import { SessionQueue } from "../../src/session/queue"
import { SessionQueueV1 } from "@opencode-ai/schema/v1/session-queue"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceState } from "@/effect/instance-state"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Shell } from "@opencode-ai/core/shell"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Format } from "../../src/format"
import { provideTmpdirServer, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { markPluginDependenciesReady } from "../fixture/plugin"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { createCodexServer } from "../lib/codex-server"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { SessionHandoff } from "@/session/handoff"
import { SessionHandoffStore } from "@opencode-ai/core/session/handoff-store"
import { SessionHandoffControl } from "@opencode-ai/core/session/handoff-control"
import { ServerRecovery } from "@/server/recovery"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

function withSh<A, E, R>(fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = "/bin/sh"
      Shell.preferred.reset()
      return prev
    }),
    () => fx(),
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.preferred.reset()
      }),
  )
}

function toolPart(parts: SessionV1.Part[]) {
  return parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
}

type CompletedToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted }
type ErrorToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateError }

function completedTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("completed")
  return part?.state.status === "completed" ? (part as CompletedToolPart) : undefined
}

function errorTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("error")
  return part?.state.status === "error" ? (part as ErrorToolPart) : undefined
}

function makeMcp(instructions: MCP.ServerInstructions[] = []) {
  return Layer.succeed(
    MCP.Service,
    MCP.Service.of({
      assertReloadable: () => Effect.void,
      status: () => Effect.succeed({}),
      clients: () => Effect.succeed({}),
      lazyServers: () => Effect.succeed([]),
      instructions: () => Effect.succeed(instructions),
      tools: () => Effect.succeed({}),
      prompts: () => Effect.succeed({}),
      resources: () => Effect.succeed({}),
      resourceTemplates: () => Effect.succeed({}),
      add: () => Effect.succeed({ status: { status: "disabled" as const } }),
      connect: () => Effect.void,
      ensureConnected: () => Effect.succeed({ status: "failed", error: "unexpected MCP connection" }),
      configuredServer: () => Effect.succeed(false),
      disconnect: () => Effect.void,
      getPrompt: () => Effect.succeed(undefined),
      readResource: () => Effect.succeed(undefined),
      startAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      authenticate: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      finishAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      removeAuth: () => Effect.void,
      supportsOAuth: () => Effect.succeed(false),
      hasStoredTokens: () => Effect.succeed(false),
      getAuthStatus: () => Effect.succeed("not_authenticated" as const),
    }),
  )
}

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const processorCreateStarted: Array<() => void> = []
const blockingProcessor = Layer.succeed(
  SessionProcessor.Service,
  SessionProcessor.Service.of({
    create: () => Effect.sync(() => processorCreateStarted.shift()?.()).pipe(Effect.andThen(Effect.never)),
  }),
)
const interruptedSnapshot = Layer.mock(Snapshot.Service)({
  init: () => Effect.void,
  cleanup: () => Effect.void,
  track: () => Effect.interrupt,
})

const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })

const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })

const promptRoot = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  SessionQueue.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
])

function makePrompt(input?: {
  mcpInstructions?: MCP.ServerInstructions[]
  processor?: "blocking"
  snapshot?: Layer.Layer<Snapshot.Service>
  plugin?: Layer.Layer<Plugin.Service>
}) {
  const snapshotReplacement = input?.snapshot ? [[Snapshot.node, input.snapshot] as const] : []
  const replacements = [
    [InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })],
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions)],
    [RuntimeFlags.node, runtimeFlags],
    ...snapshotReplacement,
  ] as const
  if (input?.plugin) {
    const withPlugin = [...replacements, [Plugin.node, input.plugin]] as const
    if (input.processor === "blocking")
      return LayerNode.compile(promptRoot, [...withPlugin, [SessionProcessor.node, blockingProcessor]])
    return LayerNode.compile(promptRoot, withPlugin)
  }
  if (input?.processor === "blocking") {
    return LayerNode.compile(promptRoot, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  return LayerNode.compile(promptRoot, replacements)
}

function makeHttp(input?: {
  mcpInstructions?: MCP.ServerInstructions[]
  processor?: "blocking"
  snapshot?: Layer.Layer<Snapshot.Service>
  plugin?: Layer.Layer<Plugin.Service>
  instruction?: Layer.Layer<Instruction.Service>
  backgroundSubagents?: boolean
}) {
  const root = LayerNode.group([promptRoot, testLLMServerNode])
  const snapshotReplacement = input?.snapshot ? [[Snapshot.node, input.snapshot] as const] : []
  const replacements = [
    [InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })],
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions)],
    [
      RuntimeFlags.node,
      input?.backgroundSubagents
        ? RuntimeFlags.layer({ experimentalEventSystem: true, experimentalBackgroundSubagents: true })
        : runtimeFlags,
    ],
    ...(input?.instruction ? [[Instruction.node, input.instruction] as const] : []),
    ...snapshotReplacement,
  ] as const
  if (input?.plugin) {
    const withPlugin = [...replacements, [Plugin.node, input.plugin]] as const
    if (input.processor === "blocking")
      return LayerNode.compile(root, [...withPlugin, [SessionProcessor.node, blockingProcessor]])
    return LayerNode.compile(root, withPlugin)
  }
  if (input?.processor === "blocking") {
    return LayerNode.compile(root, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  return LayerNode.compile(root, replacements)
}

function makeHttpNoLLMServer(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  return makePrompt(input)
}

const it = testEffect(makeHttp())
const terminalPersisted = Deferred.makeUnsafe<void>()
const terminalRelease = Deferred.makeUnsafe<void>()
const withTerminalGap = testEffect(
  makeHttp({
    instruction: Layer.effect(
      Instruction.Service,
      Effect.gen(function* () {
        const instruction = yield* Instruction.Service
        let clears = 0
        return Instruction.Service.of({
          ...instruction,
          clear: (messageID) =>
            instruction.clear(messageID).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  // The first clear belongs to user preparation; the next follows the real processor's terminal save.
                  if (++clears !== 2) return
                  yield* Deferred.succeed(terminalPersisted, undefined)
                  yield* Deferred.await(terminalRelease)
                }),
              ),
            ),
        })
      }),
    ).pipe(Layer.provide(LayerNode.compile(Instruction.node, [[RuntimeFlags.node, runtimeFlags]]))),
  }),
)
const makeOwnedRuntime = (
  archiveAfterAdmission = false,
  processor?: "blocking",
  snapshot?: Layer.Layer<Snapshot.Service>,
  failInterruptedReleaseOnce = false,
  plugin?: Layer.Layer<Plugin.Service>,
  instruction?: Layer.Layer<Instruction.Service>,
  backgroundSubagents = false,
) =>
  makeHttp({ processor, snapshot, plugin, instruction, backgroundSubagents }).pipe(
    Layer.provideMerge(
      Layer.effect(
        RuntimeLifecycle.Service,
        Effect.gen(function* () {
          const database = yield* Database.Service
          const scope = yield* Scope.Scope
          const previous = RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable()
          const runtime = RuntimeLifecycle.make({ lineage: randomUUID() }, scope, database)
          let shouldFailInterruptedRelease = failInterruptedReleaseOnce
          const service = archiveAfterAdmission
            ? {
                ...runtime,
                admit: (input: Parameters<RuntimeLifecycle.Interface["admit"]>[0]) =>
                  runtime
                    .admit(input)
                    .pipe(
                      Effect.tap(() =>
                        database.db
                          .run(sql`UPDATE session SET time_archived = ${Date.now()} WHERE id = ${input.sessionID}`)
                          .pipe(Effect.orDie),
                      ),
                    ),
              }
            : runtime
          const decorated = failInterruptedReleaseOnce
            ? {
                ...service,
                releaseInterrupted: (sessionID: string, fence: number, onPark?: Effect.Effect<void>) => {
                  if (shouldFailInterruptedRelease) {
                    shouldFailInterruptedRelease = false
                    return Effect.die(new Error("simulated interrupted release failure"))
                  }
                  return runtime.releaseInterrupted(sessionID, fence, onPark)
                },
              }
            : service
          RuntimeLifecycle.setCurrent(decorated)
          yield* Effect.addFinalizer(() => Effect.sync(() => RuntimeLifecycle.setCurrent(previous)))
          return decorated
        }),
      ).pipe(Layer.provide(LayerNode.compile(Database.node))),
    ),
  )
const ownedRuntime = testEffect(makeOwnedRuntime())

ownedRuntime.instance("goal checkpoint continues directly after tools settle", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create()
    const input = {sessionID: chat.id, command: "goal", model: "test/test-model"}
    yield* llm.tool("update_goal", {status: "checkpoint", reason: "completed step one", progress:"test suite passed"})
    yield* llm.text("step one")
    yield* llm.text("step two")
    yield* prompt.command({...input, arguments: "Perform two steps"})
    yield* llm.wait(3)
    yield* prompt.cancel(chat.id)
    const hits = yield* llm.hits
    expect(hits[2].body.model).toBe("test-model")
    expect(JSON.stringify(hits[2].body.messages)).toContain("Provisional")
    expect(JSON.stringify(hits[2].body.tools)).toContain("update_goal")
    expect(yield* sessions.children(chat.id)).toHaveLength(0)
  }),
)

const goalServer = () => useServerConfig(url => {
      const test = providerCfg(url).provider.test
      const id = "deepseek-v4.1-flash"
      const glm = "glm-5.3-flash"
      return { provider: { test, "opencode-go": {...test, id: "opencode-go", models: {[id]: {...test.models["test-model"], id, variants: { high: {} }}, [glm]: {...test.models["test-model"], id:glm, variants:{high:{}}}}} } }
    })

for (const operation of ["steer", "prompt", "queue", "edit", "cancel", "stop"]) {
  const steering = ["steer", "prompt", "queue"].includes(operation)
  ownedRuntime.instance(`goal rejects a stale verification after ${operation}`, () =>
    Effect.gen(function* () {
      const { llm } = yield* goalServer()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const goals = yield* makeGoals()
      const chat = yield* sessions.create({title:"Goal steering"})
      const input = { sessionID: chat.id, command: "goal", model: "test/test-model" }
      const release = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
      yield* llm.text("implemented")
      yield* llm.push(reply().wait(release.promise).text(JSON.stringify({verdict:"complete", reason:"old result"})).stop())
      yield* prompt.command({...input, arguments:"old objective"})
      yield* llm.wait(2)
      const child = (yield* goals.read(chat.id))?.history[0]?.sessionID
      if (!child) throw new Error("Missing durable child")
      if (steering) {
        yield* llm.push(reply().wait(release.promise).text("changed").stop())
        if (operation === "queue") yield* prompt.queueSubmit(chat.id, {id:"amend", payload:queuedPrompt("Change direction")})
        else yield* prompt.prompt({sessionID:chat.id, noReply:operation === "steer", model:ref, parts:[{type:"text", text:"Change direction"}]})
        yield* llm.wait(3)
        expect(JSON.stringify((yield* llm.hits)[2].body.tools)).toContain("update_goal")
        expect((yield* goals.read(chat.id))?.steer).toBe("Change direction")
        expect(JSON.stringify((yield* llm.hits)[2].body.messages)).toContain("Change direction")
        expect((yield* goals.read(chat.id))?.status).toBe("active")
        yield* prompt.command({...input, arguments:"pause"})
      }
      if (operation === "cancel") yield* prompt.command({...input, arguments:"cancel"})
      if (operation === "stop") yield* prompt.cancel(chat.id)
      if (operation === "edit") {
        yield* llm.hang
        yield* prompt.command({...input, arguments:"edit new objective"})
        yield* llm.wait(3)
        yield* prompt.command({...input, arguments:"pause"})
      }
      release.resolve()
      const state = yield* SessionRunState.Service
      yield* pollWithTimeout(Effect.gen(function* () {
        if (Exit.isSuccess(yield* state.assertNotBusy(child).pipe(Effect.exit))) return true
      }), "verifier did not settle", "4 seconds")
      const final = yield* goals.read(chat.id)
      expect(final?.status).toBe(operation === "cancel" ? "cancelled" : "paused")
      expect(final?.objective).toBe(operation === "edit" ? "new objective" : "old objective")
      expect(final?.history.some(item => item.verdict === "complete")).toBe(false)
      const hits = yield* llm.hits
      expect(hits.filter(hit => JSON.stringify(hit.body.tools ?? []).includes("update_goal"))).toHaveLength(steering || operation === "edit" ? 2 : 1)
      expect(hits.filter(hit => hit.body.model === "deepseek-v4.1-flash")).toHaveLength(1)
    }),
  )
}

ownedRuntime.instance("goal rejects missing controls and attachments before admission", () =>
  Effect.gen(function* () {
    yield* goalServer()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const goals = yield* makeGoals()
    const chat = yield* sessions.create()
    const input = { sessionID: chat.id, command: "goal", model: "test/test-model" }
    for (const args of ["pause", "resume", "cancel", "edit objective"]) {
      expect(Exit.isFailure(yield* prompt.command({...input, arguments: args}).pipe(Effect.exit))).toBe(true)
    }
    const parts = [{ type: "file" as const, mime: "text/plain", url: "data:text/plain,hello" }]
    expect(Exit.isFailure(yield* prompt.command({...input, arguments: "objective", parts}).pipe(Effect.exit))).toBe(true)
    expect(yield* goals.read(chat.id)).toBeUndefined()
  }),
)

ownedRuntime.instance("goal pauses when the queue is blocked", () =>
  Effect.gen(function* () {
    const { llm } = yield* goalServer()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const goals = yield* makeGoals()
    const queue = yield* SessionQueue.Service
    const chat = yield* sessions.create()
    yield* queue.block(chat.id)
    yield* prompt.command({ sessionID: chat.id, command: "goal", model: "test/test-model", arguments: "objective" })
    const row = yield* pollWithTimeout(Effect.gen(function* () {
      const goal = yield* goals.read(chat.id)
      if (goal?.status === "paused") return goal
    }), "goal remained active", "4 seconds")
    expect(row.reason).toBe("Queue recovery required")
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

ownedRuntime.instance("goal accepts both votes without a snapshot outside Git", () =>
  Effect.gen(function* () {
    const { llm } = yield* goalServer()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const goals = yield* makeGoals()
    const chat = yield* sessions.create()
    yield* llm.text("Implemented")
    yield* llm.text(JSON.stringify({ verdict: "complete", reason: "verified" }))
    yield* llm.text(JSON.stringify({ verdict: "complete", reason: "independently verified" }))
    yield* prompt.command({ sessionID: chat.id, command: "goal", model: "test/test-model", arguments: "objective" })
    const goal = yield* pollWithTimeout(Effect.gen(function* () {
      const row = yield* goals.read(chat.id)
      if (row && row.status !== "active") return row
    }), "goal did not settle", "4 seconds")
    expect(goal.tree).toBeUndefined()
    expect(goal.status).toBe("complete")
    expect(goal.votes?.map(vote => vote.stage)).toEqual(["first", "blind"])
  }),
  { git: false },
)

ownedRuntime.instance("goal restart recovers persisted blind stage once without replaying executor", () =>
  Effect.gen(function* () {
    const { llm } = yield* goalServer()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const goals = yield* makeGoals()
    const chat = yield* sessions.create()
    const input = { sessionID: chat.id, command: "goal", model: "test/test-model" }
    const snapshot = yield* Snapshot.Service
    const tree = yield* snapshot.track()
    yield* prompt.command({...input, arguments:"old objective"})
    expect(Exit.isFailure(yield* prompt.command({...input, arguments:"conflict"}).pipe(Effect.exit))).toBe(true)
    yield* goals.change(chat.id, old => old && ({...old, tree, owner:"other", epoch:"prior", stage:"blind", votes:[{stage:"first", verdict:"complete", model:"opencode-go/deepseek-v4.1-flash", variant:"high", sessionID:SessionID.create()}], evidence:["implemented"]}))
    yield* llm.text(JSON.stringify({verdict:"complete", reason:"independent result"}))
    if (!prompt.recoverGoal) throw new Error("Missing goal recovery")
    yield* prompt.recoverGoal(chat.id, "prior")
    yield* prompt.recoverGoal(chat.id, "prior")
    const goal = yield* pollWithTimeout(Effect.gen(function* () {
      const row = yield* goals.read(chat.id)
      if (row?.status !== "active") return row
    }), "recovery did not settle", "4 seconds")
    expect(goal.status).toBe("complete")
    expect(goal.history.map(item => item.stage)).toEqual(["blind"])
    expect(yield* llm.hits).toHaveLength(1)
  }),
  { git: true },
)

ownedRuntime.instance("goal corrects a premature answer after a checkpoint without further client activity", () =>
  Effect.gen(function* () {
    const { llm } = yield* goalServer()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const goals = yield* makeGoals()
    const chat = yield* sessions.create({ title: "Arithmetic" })
    const { db } = yield* Database.Service
    yield* db.run(sql`CREATE TEMP TABLE goal_terminal_probe (id TEXT, status TEXT)`)
    yield* Effect.addFinalizer(() => db.run(sql`DROP TABLE goal_terminal_probe`).pipe(Effect.orDie))
    yield* db.run(sql`CREATE TEMP TRIGGER goal_terminal_write AFTER UPDATE ON session_goal
      WHEN json_extract(NEW.data, '$.status') != 'active'
      BEGIN INSERT INTO goal_terminal_probe VALUES (NEW.session_id, json_extract(NEW.data, '$.status')); END`)
    yield* Effect.addFinalizer(() => db.run(sql`DROP TRIGGER goal_terminal_write`).pipe(Effect.orDie))
    const action = "Include the last term: add 7 to the subtotal of 5"
    const fix = "2 + 3 + 7 = 12"
    yield* llm.tool("update_goal", { status: "checkpoint", reason: "Subtotal computed", progress: "2 + 3 = 5" })
    yield* llm.text("Subtotal is 5")
    yield* llm.text("The final answer is 5")
    yield* llm.text(JSON.stringify({ verdict: "continue", finding: "missing term", reason: "7 omitted", action }))
    yield* llm.tool("get_goal", {})
    yield* llm.text(fix)
    yield* llm.text(JSON.stringify({ verdict: "complete", reason: "All three terms sum to 12" }))
    yield* llm.text(JSON.stringify({ verdict: "complete", reason: "3 + 7 is 10, plus 2 gives 12" }))

    yield* prompt.command({ sessionID: chat.id, command: "goal", model: "test/test-model", arguments: "Sum 2, 3 and 7" })
    const goal = yield* pollWithTimeout(Effect.gen(function* () {
      const row = yield* goals.read(chat.id)
      if (row && row.status !== "active") return row
    }), "goal did not settle", "6 seconds")
    expect(goal.status).toBe("complete")
    expect(goal.history.map(item => [item.stage, item.verdict])).toEqual([
      ["first", "continue"],
      ["first", "complete"],
      ["blind", "complete"],
    ])
    const ids = goal.history.map(item => item.sessionID)
    expect(new Set(ids).size).toBe(3)
    expect((yield* sessions.children(chat.id)).map(child => child.id).sort()).toEqual(ids.sort())
    for (const id of [chat.id, ...ids]) expect(yield* goals.unsettled(id)).toBe(false)
    const hits = yield* llm.hits
    expect(hits.map(hit => hit.body.model)).toEqual([
      "test-model", "test-model", "test-model", "deepseek-v4.1-flash",
      "test-model", "test-model", "deepseek-v4.1-flash", "test-model",
    ])
    expect(JSON.stringify(hits[2].body.messages)).toContain("Provisional")
    expect(JSON.stringify(hits[3].body.messages)).toContain("The final answer is 5")
    expect(JSON.stringify(hits[5].body.messages)).toContain(action)
    for (const hit of hits.slice(6)) expect(JSON.stringify(hit.body.messages)).toContain(fix)
    expect(yield* goals.read(chat.id)).toEqual(goal)
    expect(yield* db.all(sql`SELECT status FROM goal_terminal_probe WHERE id = ${chat.id}`)).toEqual([{ status: "complete" }])
    expect(yield* llm.hits).toHaveLength(8)
  }),
  { git: true },
)

for (const source of ["A", "B"]) ownedRuntime.instance(`goal repeated ${source} finding goes to GLM only after disagreement`, () =>
  Effect.gen(function* () {
    const { llm } = yield* goalServer()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create()
    const input = { sessionID: chat.id, command: "goal", model: "test/test-model" }
    yield* llm.text("Implemented the parser")
    const complete = JSON.stringify({verdict:"complete", reason:"parser.ts handles empty input"})
    if (source === "B") yield* llm.text(complete)
    yield* llm.text(JSON.stringify({verdict:"continue", finding:"empty input rejected", reason:"Missing coverage", action:"Add support for empty input"}))
    yield* llm.text("parser.ts:32 already handles empty input; parser.test.ts passed 14 tests")
    if (source === "B") yield* llm.text(complete)
    yield* llm.text(JSON.stringify({verdict:"continue", finding:"empty input rejected", reason:"Missing coverage", action:"Handle empty input in parser", counterevidence:true}))
    if (source === "A") yield* llm.text(complete)
    yield* llm.text(JSON.stringify({verdict:"complete", resolution:"refuted", finding:"empty input rejected", reason:"parser.ts:32 handles this", audit:"All parser requirements tested in parser.test.ts"}))
    yield* prompt.command({...input, arguments:"Implement the parser"})
    const data = yield* pollWithTimeout(Effect.gen(function* () {
      const part = (yield* prompt.command({...input, arguments:""})).parts[0]
      if (part?.type !== "text") return
      const data = JSON.parse(part.text)
      if (data.status !== "active") return data
    }), "goal did not settle", "6 seconds")
    expect(data.status).toBe("complete")
    expect(data.history).toHaveLength(source === "A" ? 4 : 5)
    expect(data.history.at(-1)).toMatchObject({stage:"adjudication", variant:"high", resolution:"refuted", finding:"empty input rejected"})
    const hits = yield* llm.hits
    expect(hits.map(hit => hit.body.model)).toEqual(["test-model", "deepseek-v4.1-flash", ...(source === "B" ? ["test-model"] : []), "test-model", "deepseek-v4.1-flash", "test-model", "glm-5.3-flash"])
    expect(JSON.stringify(hits.at(-1)?.body)).toContain("parser.ts:32")
    expect(JSON.stringify(hits.at(-1)?.body)).toContain("Add support for empty input")
    expect(JSON.stringify(hits.at(-1)?.body.tools)).toContain('"bash"')
  }),
  { git: true },
)

ownedRuntime.instance("goal verifies unmarked work with two blind restricted children", () =>
  Effect.gen(function* () {
    const { llm } = yield* goalServer()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create()
    yield* llm.text("four")
    yield* llm.tool("bash", {command:"printf 'investigation-%s' marker", description:"Investigate read-only"})
    yield* llm.text(JSON.stringify({verdict: "complete", reason: "first-secret"}))
    yield* llm.text(JSON.stringify({verdict: "complete", reason: "two plus two is four"}))
    const input = { sessionID: chat.id, command: "goal", model: "test/test-model" }
    yield* prompt.command({...input, arguments: "Add two and two"})
    const result = yield* pollWithTimeout(Effect.gen(function* () {
      const part = (yield* prompt.command({...input, arguments: ""})).parts[0]
      if (part?.type !== "text") return
      const data = JSON.parse(part.text)
      if (data.status !== "active") return data
    }), "goal did not settle", "4 seconds")
    expect(result).toMatchObject({status: "complete", history: [{stage: "first", variant: "high", verdict: "complete"}, {stage: "blind", model: "test/test-model", verdict: "complete"}]})
    expect(result.history[0].sessionID).not.toBe(result.history[1].sessionID)
    const hits = yield* llm.hits
    expect(JSON.stringify(hits[0].body)).toContain("get_goal")
    expect(hits).toHaveLength(4)
    expect(JSON.stringify(hits[2].body.messages)).toContain("investigation-marker")
    expect(JSON.stringify(hits[3].body)).not.toContain("first-secret")
    for (const hit of hits.slice(1)) expect(JSON.stringify(hit.body.tools)).toContain('"bash"')
  }),
  { git: true },
)

ownedRuntime.instance("goal explicit resume after Stop restores an empty queue", () =>
  Effect.gen(function* () {
    const {llm} = yield* goalServer()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const queue = yield* SessionQueue.Service
    const chat = yield* sessions.create({title:"Goal resume"})
    const input = {sessionID:chat.id, command:"goal", model:"test/test-model"}
    const release = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
    yield* llm.push(reply().wait(release.promise).text("obsolete").stop())
    yield* prompt.command({...input, arguments:"Resume me"})
    yield* llm.wait(1)
    const pending = yield* prompt.prompt({sessionID:chat.id, noReply:true, model:ref, parts:[{type:"text", text:"withdraw me"}]})
    yield* prompt.queueUpdate(chat.id, {
      revision: (yield* queue.list(chat.id)).revision,
      mutation: {action:"convert", id:pending.info.id, delivery:"queue"},
    })
    const goals = yield* makeGoals()
    const review = {sessionID:chat.id, stage:"first" as const, model:input.model, variant:"default", verdict:"pending"}
    yield* goals.change(chat.id, old => old && ({...old, history:[review]}))
    yield* prompt.cancel(chat.id)
    expect((yield* queue.list(chat.id)).blocked).toBe(true)
    expect((yield* goals.read(chat.id))?.history[0].verdict).toBe("superseded")
    expect((yield* goals.read(chat.id))?.steer).toBeUndefined()
    const resume = {...input, arguments:"resume", messageID:MessageID.ascending()}
    yield* prompt.command(resume).pipe(Effect.flip)
    expect((yield* goals.read(chat.id))?.requests[resume.messageID]).toBeUndefined()
    expect(yield* goals.read(chat.id)).toMatchObject({status:"paused", reason:"Queue recovery required"})
    yield* prompt.queueUpdate(chat.id, {
      revision: (yield* queue.list(chat.id)).revision,
      mutation: {action:"clear"},
    })
    const amendment = "a".repeat(3000)
    yield* goals.change(chat.id, old => old && ({...old, steer:amendment, stalled:3}))
    yield* prompt.command({...input, arguments:"edit revised objective"})
    expect((yield* goals.read(chat.id))?.steer).toBe(`${amendment}\nrevised objective`)
    release.resolve()
    yield* llm.tool("get_goal", {})
    yield* llm.text("resumed")
    yield* goals.change(chat.id, old => old && ({...old, history:[review]}))
    yield* prompt.command(resume)
    expect((yield* goals.read(chat.id))?.history[0].verdict).toBe("superseded")
    yield* llm.wait(3)
    const hits = yield* llm.hits
    expect(JSON.stringify(hits[1].body.messages)).not.toContain(amendment)
    expect(JSON.stringify(hits[2].body.messages)).toContain(amendment)
    expect(JSON.stringify(hits[2].body.messages)).toContain("revised objective")
    expect((yield* queue.list(chat.id)).blocked).toBe(false)
    expect(yield* goals.read(chat.id)).toMatchObject({ stopped: false, stalled: 0 })
    yield* prompt.cancel(chat.id)
  }),
)

ownedRuntime.instance("goal command keeps literals and retries cannot rearm after Stop", () =>
  Effect.gen(function* () {
    yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create()
    const run = Effect.fnUntraced(function* (args: string, messageID = MessageID.ascending()) {
      const result = yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: args, messageID, model: "test/sol" })
      const part = result.parts[0]
      if (part?.type !== "text") throw new Error("missing status")
      return JSON.parse(part.text)
    })
    expect(yield* run("")).toMatchObject({ status: "none", history: [] })
    const key = MessageID.ascending()
    const objective = "pause $ARGUMENTS @file !`echo nope`"
    expect(yield* run("-- " + objective, key)).toMatchObject({ objective, status: "active" })
    yield* prompt.cancel(chat.id)
    expect(yield* run("-- " + objective, key)).toMatchObject({ objective, status: "paused" })
    expect(yield* run("edit replacement")).toMatchObject({ objective: "replacement", status: "paused" })
    expect(yield* run("cancel")).toMatchObject({ status: "cancelled" })
  }),
)

ownedRuntime.instance("optional custom tool import failures do not block prompt completion", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const events = yield* EventV2Bridge.Service
    const tool = path.join(dir, ".opencode", "tool")
    yield* Effect.promise(() => markPluginDependenciesReady(path.join(dir, ".opencode")))
    yield* Effect.promise(() => markPluginDependenciesReady(Global.Path.config))
    yield* writeText(path.join(dir, ".opencode", "plugin-v2.ts"), "export const Plugin = {}\n")
    yield* writeText(
      path.join(tool, "broken.ts"),
      "import { tool } from '../plugin-v2'\nexport default tool({ description: 'broken', args: {}, execute: async () => 'bad' })\n",
    )
    yield* writeText(
      path.join(dir, ".opencode", "tools", "working.ts"),
      "export default { description: 'working tool', args: {}, execute: async () => 'ok' }\n",
    )
    const errors: unknown[] = []
    const off = yield* events.listen((event) => {
      if (event.type === Session.Event.Error.type) errors.push(event.data)
      return Effect.void
    })
    yield* Effect.addFinalizer(() => off)

    const chats = yield* Effect.forEach(["first", "second"], (title) => sessions.create({ title }))
    yield* llm.push(reply().text("completed normally").stop())
    yield* llm.push(reply().text("completed normally").stop())
    for (const chat of chats) {
      yield* prompt.prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "hello" }] })
    }
    yield* llm.wait(2)
    yield* off

    const hits = yield* llm.hits
    expect(hits).toHaveLength(2)
    for (const hit of hits) {
      const body = JSON.stringify(hit.body)
      expect(body).toContain("working")
      expect(body).toContain("bash")
      expect(body).not.toContain("broken")
    }
    for (const chat of chats) {
      const assistant = (yield* sessions.messages({ sessionID: chat.id })).findLast(
        (message) => message.info.role === "assistant",
      )
      expect(assistant?.info).toMatchObject({
        time: { completed: expect.any(Number) },
        finish: "stop",
      })
      if (assistant?.info.role === "assistant") expect(assistant.info.error).toBeUndefined()
      expect(assistant?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "completed normally" }))
    }
    expect(errors).toEqual([])
  }),
)

ownedRuntime.instance("managed active children reject public prompt, loop and queue admission", () =>
  Effect.gen(function* () {
    const previous = process.env.OPENCODE_MANAGED_PROFILE
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.OPENCODE_MANAGED_PROFILE = "1"
      }),
      () =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_MANAGED_PROFILE
          else process.env.OPENCODE_MANAGED_PROFILE = previous
        }),
    )
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const runtime = yield* RuntimeLifecycle.Service
    const root = yield* sessions.create({ title: "Managed parent" })
    const parent = yield* runtime.admit({ sessionID: root.id, directory: root.directory })
    const child = yield* sessions.create({ parentID: root.id, managedParentFence: parent.fence })
    const authorization = yield* runtime.authorizeChild(child.id, root.id, parent.fence)
    const owner = yield* runtime.admit({
      sessionID: child.id,
      directory: child.directory,
      parentSessionID: root.id,
      managedChildAuthorization: authorization.prompt,
    })
    for (const noReply of [false, true]) {
      expect(
        yield* prompt
          .prompt({ sessionID: child.id, model: ref, noReply, parts: [{ type: "text", text: "unjoined" }] })
          .pipe(Effect.flip),
      ).toMatchObject({ message: "Managed foreground child requires private Task authorization" })
    }
    expect(yield* prompt.loop({ sessionID: child.id }).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
    expect(
      yield* prompt.queueSubmit(child.id, { id: "unjoined", payload: queuedPrompt("unjoined") }).pipe(Effect.flip),
    ).toMatchObject({ reason: "conflict" })
    expect(yield* prompt.queueFlush(child.id).pipe(Effect.flip)).toMatchObject({ reason: "conflict" })
    expect(yield* prompt.queueResume(child.id).pipe(Effect.flip)).toMatchObject({ reason: "conflict" })
    expect(yield* sessions.messages({ sessionID: child.id })).toEqual([])
    yield* runtime.release(child.id, owner.fence)
    yield* runtime.release(root.id, parent.fence)
    expect(yield* runtime.commandStatus(root.id)).toBe("drained")
  }),
)

ownedRuntime.instance("managed model Task prompts never expand absolute or workspace file mentions", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: {
        build: { permission: { read: "deny", task: { "*": "deny", reviewer: "allow" } } },
        reviewer: { mode: "subagent", permission: { read: "allow" } },
      },
    }))
    const config = yield* Config.Service
    yield* config.get()
    const previous = process.env.OPENCODE_MANAGED_PROFILE
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.OPENCODE_MANAGED_PROFILE = "1"
      }),
      () =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_MANAGED_PROFILE
          else process.env.OPENCODE_MANAGED_PROFILE = previous
        }),
    )
    const outside = yield* tmpdirScoped()
    expect(outside.startsWith(dir + path.sep)).toBe(false)
    const fs = yield* FSUtil.Service
    const absolute = path.join(outside, "secret.txt")
    const secret = `OUTSIDE_SECRET_${randomUUID()}`
    const workspace = `WORKSPACE_CONTENT_${randomUUID()}`
    yield* fs.writeFileString(absolute, secret)
    yield* fs.writeFileString(path.join(dir, "workspace-note.txt"), workspace)
    const text = `Review @${absolute} and @workspace-note.txt as literal text.`
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const runtime = yield* RuntimeLifecycle.Service
    const root = yield* sessions.create({ title: "Untrusted file mentions" })
    yield* llm.push(reply().tool("task", { description: "Review", subagent_type: "reviewer", prompt: text }))
    yield* llm.push(reply().text("Review complete").stop())
    yield* llm.push(reply().text("Parent complete").stop())
    yield* prompt.prompt({ sessionID: root.id, model: ref, parts: [{ type: "text", text: "Delegate a review" }] })
    const children = yield* sessions.children(root.id)
    expect(children).toHaveLength(1)
    const child = children[0]
    if (!child) throw new Error("Missing reviewer")
    const history = yield* sessions.messages({ sessionID: child.id })
    const user = history.find((message) => message.info.role === "user")
    expect(user?.parts).toHaveLength(1)
    expect(user?.parts[0]).toMatchObject({ type: "text", text })
    expect(
      history.flatMap((message) => message.parts).some((part) => part.type === "file" || part.type === "agent"),
    ).toBe(false)
    const hits = yield* llm.hits
    expect(hits).toHaveLength(3)
    for (const hit of hits) {
      expect(JSON.stringify(hit.body)).not.toContain(secret)
      expect(JSON.stringify(hit.body)).not.toContain(workspace)
    }
    expect(yield* runtime.commandStatus(root.id)).toBe("drained")
  }),
)

ownedRuntime.instance("managed model Task agent mentions cannot bypass denied delegation", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      subagent_depth: 2,
      agent: {
        build: { permission: { task: { "*": "deny", reviewer: "allow" } } },
        reviewer: { mode: "subagent", permission: { task: { "*": "allow", forbidden: "deny" } } },
        forbidden: { mode: "subagent", description: "Must not receive delegated work" },
      },
    }))
    const config = yield* Config.Service
    yield* config.get()
    const previous = process.env.OPENCODE_MANAGED_PROFILE
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.OPENCODE_MANAGED_PROFILE = "1"
      }),
      () =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_MANAGED_PROFILE
          else process.env.OPENCODE_MANAGED_PROFILE = previous
        }),
    )
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const runtime = yield* RuntimeLifecycle.Service
    const root = yield* sessions.create({ title: "Untrusted agent mentions" })
    const text = "Review this change with @forbidden."
    yield* llm.push(reply().tool("task", { description: "Review", subagent_type: "reviewer", prompt: text }))
    yield* llm.push(
      reply().tool("task", {
        description: "Forbidden delegation",
        subagent_type: "forbidden",
        prompt: "Attempt nested work",
      }),
    )
    yield* llm.push(reply().text("Review complete without forbidden delegation").stop())
    yield* llm.push(reply().text("Parent complete").stop())
    yield* prompt.prompt({ sessionID: root.id, model: ref, parts: [{ type: "text", text: "Delegate a review" }] })
    const children = yield* sessions.children(root.id)
    expect(children).toHaveLength(1)
    const child = children[0]
    if (!child) throw new Error("Missing reviewer")
    expect(yield* sessions.children(child.id)).toEqual([])
    const history = yield* sessions.messages({ sessionID: child.id })
    const user = history.find((message) => message.info.role === "user")
    expect(user?.parts).toHaveLength(1)
    expect(user?.parts[0]).toMatchObject({ type: "text", text })
    expect(history.flatMap((message) => message.parts).some((part) => part.type === "agent")).toBe(false)
    expect(history.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({
        type: "tool",
        tool: "task",
        state: expect.objectContaining({
          status: "error",
          input: expect.objectContaining({ subagent_type: "forbidden" }),
        }),
      }),
    )
    expect(yield* llm.hits).toHaveLength(4)
    expect(yield* runtime.commandStatus(root.id)).toBe("drained")
  }),
)

ownedRuntime.instance("managed overflow replays retain the turn budget until genuinely new input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), agent: { build: { steps: 3 } } }))
    const config = yield* Config.Service
    yield* config.get()
    const previous = process.env.OPENCODE_MANAGED_PROFILE
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.OPENCODE_MANAGED_PROFILE = "1"
      }),
      () =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_MANAGED_PROFILE
          else process.env.OPENCODE_MANAGED_PROFILE = previous
        }),
    )
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const root = yield* sessions.create({ title: "Managed overflow budget" })
    yield* prompt.prompt({
      sessionID: root.id,
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "Earlier context" }],
    })
    yield* llm.error(400, { type: "error", error: { code: "context_length_exceeded" } })
    yield* llm.push(reply().text("First summary").stop())
    yield* llm.error(400, { type: "error", error: { code: "context_length_exceeded" } })
    yield* llm.push(reply().text("Second summary").stop())
    yield* llm.push(reply().text("Budget-limited answer").stop())
    yield* prompt.prompt({
      sessionID: root.id,
      model: ref,
      parts: [{ type: "text", text: "Repeat this request after overflow" }],
    })
    const requests = yield* llm.hits
    expect(requests).toHaveLength(5)
    expect(JSON.stringify(requests[0]?.body.messages)).not.toContain("CRITICAL - MAXIMUM STEPS REACHED")
    expect(JSON.stringify(requests[2]?.body.messages)).toContain("CRITICAL - MAXIMUM STEPS REACHED")
    expect(JSON.stringify(requests[4]?.body.messages)).toContain("CRITICAL - MAXIMUM STEPS REACHED")
    const history = yield* sessions.messages({ sessionID: root.id })
    const replays = history.filter((message) =>
      message.parts.some((part) => part.type === "text" && part.text === "Repeat this request after overflow"),
    )
    expect(replays.length).toBeGreaterThan(1)
    expect(
      replays
        .slice(1)
        .every((message) =>
          message.parts.some((part) => part.type === "text" && part.metadata?.compaction_continue === true),
        ),
    ).toBe(true)
    yield* llm.push(reply().text("New input has a new budget").stop())
    yield* prompt.prompt({
      sessionID: root.id,
      model: ref,
      parts: [{ type: "text", text: "A genuinely new user request" }],
    })
    const after = yield* llm.hits
    expect(JSON.stringify(after[5]?.body.messages)).not.toContain("CRITICAL - MAXIMUM STEPS REACHED")
  }),
)

it.instance("native structured terminal leaves the queue runnable without replaying a prior result", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const queue = yield* SessionQueue.Service
    const root = yield* sessions.create({ title: "Native structured terminal" })
    const format = new SessionV1.OutputFormatJsonSchema({
      type: "json_schema",
      schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
      retryCount: 0,
    })
    const parents = []
    for (const answer of ["first", "second"]) {
      yield* llm.push(reply().tool("StructuredOutput", { answer }))
      const result = yield* prompt.prompt({
        sessionID: root.id,
        model: ref,
        parts: [{ type: "text", text: answer }],
        format,
      })
      expect(result.info.role).toBe("assistant")
      if (result.info.role !== "assistant") throw new Error("Expected assistant")
      parents.push(result.info.parentID)
      expect(result.info.structured).toEqual({ answer })
      expect(result.info.finish).toBe("tool-calls")
      expect(result.info.time.completed).toBeDefined()
      expect(result.info.error).toBeUndefined()
      expect(result.parts.filter((part) => part.type === "tool")).toHaveLength(1)
      expect(result.parts.every((part) => part.type !== "tool" || part.state.status === "completed")).toBe(true)
      const snapshot = yield* queue.list(root.id)
      expect(snapshot.blocked).toBe(false)
      expect(snapshot.items).toEqual([])
    }
    expect(new Set(parents).size).toBe(2)
    expect(yield* llm.hits).toHaveLength(2)
  }),
)

for (const finish of ["tool-calls", "stop"]) {
  it.instance(`native structured ${finish} drains an authorized backlog without replaying results`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const queue = yield* SessionQueue.Service
      const status = yield* SessionStatus.Service
      const root = yield* sessions.create({ title: "Structured backlog" })
      const format = new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
        retryCount: 0,
      })
      for (const answer of ["first", "second"]) {
        const response = reply().tool("StructuredOutput", { answer })
        yield* llm.push(finish === "stop" ? response.stop() : response)
        yield* queue.enqueue(root.id, {
          id: answer,
          payload: { kind: "prompt", agent: "build", model: ref, parts: [{ type: "text", text: answer }], format },
        })
      }
      yield* llm.text("ordinary text")
      yield* queue.enqueue(root.id, { id: "text", payload: queuedPrompt("finish with text") })

      yield* prompt.queueResume(root.id)
      yield* llm.wait(1)
      yield* pollWithTimeout(
        status.get(root.id).pipe(Effect.map((value) => (value.type === "idle" ? true : undefined))),
        "structured backlog did not finish",
      )

      expect(yield* llm.calls).toBe(3)
      expect(yield* queue.list(root.id)).toMatchObject({ blocked: false, paused: false, items: [] })
      const assistants = (yield* sessions.messages({ sessionID: root.id })).flatMap((message) =>
        message.info.role === "assistant" ? [message.info] : [],
      )
      expect(assistants.map((message) => message.parentID)).toEqual([
        MessageID.make("msg_queue_first"),
        MessageID.make("msg_queue_second"),
        MessageID.make("msg_queue_text"),
      ])
      expect(assistants.map((message) => message.structured)).toEqual([
        { answer: "first" },
        { answer: "second" },
        undefined,
      ])
      expect(assistants.every((message) => message.time.completed !== undefined && !message.error)).toBe(true)
    }),
  )

  it.instance(`native structured ${finish} processes a steer admitted during the provider turn`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const root = yield* sessions.create({ title: "Structured steer" })
      const format = new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
        retryCount: 0,
      })
      const release = yield* Deferred.make<void>()
      const response = reply().tool("StructuredOutput", { answer: "first" })
      const item = (finish === "stop" ? response.stop() : response).item()
      if (item.type !== "sse") throw new Error("Expected SSE response")
      yield* llm.push({ ...item, wait: deferredAsPromise(release) })
      yield* llm.push(reply().tool("StructuredOutput", { answer: "steered" }))
      const running = yield* prompt
        .prompt({ sessionID: root.id, model: ref, format, parts: [{ type: "text", text: "first" }] })
        .pipe(Effect.forkChild)
      yield* llm.wait(1)
      const steer = yield* prompt.prompt({
        sessionID: root.id,
        noReply: true,
        model: ref,
        format,
        parts: [{ type: "text", text: "steer" }],
      })
      yield* Deferred.succeed(release, undefined)
      const result = yield* Fiber.join(running)
      expect(yield* llm.calls).toBe(2)
      expect(result.info).toMatchObject({
        role: "assistant",
        parentID: steer.info.id,
        structured: { answer: "steered" },
      })
    }),
  )

  it.instance(`native structured ${finish} preserves the processor overflow stop`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const queue = yield* SessionQueue.Service
      const root = yield* sessions.create({ title: "Structured overflow" })
      const response = reply().tool("StructuredOutput", { answer: "done" }).usage({ input: 120000, output: 1 })
      yield* llm.push(finish === "stop" ? response.stop() : response)
      const result = yield* prompt.prompt({
        sessionID: root.id,
        model: ref,
        parts: [{ type: "text", text: "Return an answer" }],
        format: new SessionV1.OutputFormatJsonSchema({
          type: "json_schema",
          schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
          retryCount: 0,
        }),
      })
      expect(result.info).toMatchObject({ structured: { answer: "done" }, finish, tokens: { input: 120000 } })
      expect((yield* queue.list(root.id)).blocked).toBe(true)
      expect(yield* llm.calls).toBe(1)
    }),
  )

  for (const continueOnDeny of [false, true]) {
    it.instance(`native structured ${finish} respects permission rejection (continue=${continueOnDeny})`, () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          permission: { bash: "ask" },
          experimental: { continue_loop_on_deny: continueOnDeny },
        }))
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const queue = yield* SessionQueue.Service
        const permission = yield* Permission.Service
        const status = yield* SessionStatus.Service
        const root = yield* sessions.create({ title: "Structured permission rejection" })
        yield* llm.push({
          type: "sse",
          head: [],
          tail: [
            {
              choices: [
                {
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      { name: "StructuredOutput", input: { answer: "done" } },
                      { name: "bash", input: { command: "printf denied", description: "Permission probe" } },
                    ].map((tool, index) => ({
                      index,
                      id: `call_${index}`,
                      type: "function",
                      function: { name: tool.name, arguments: JSON.stringify(tool.input) },
                    })),
                  },
                },
              ],
            },
            { choices: [{ delta: {}, finish_reason: finish === "tool-calls" ? "tool_calls" : finish }] },
          ],
        })
        yield* llm.text("next queued answer")
        yield* queue.enqueue(root.id, {
          id: "structured",
          payload: {
            kind: "prompt",
            agent: "build",
            model: ref,
            parts: [{ type: "text", text: "Return an answer and request permission" }],
            format: new SessionV1.OutputFormatJsonSchema({
              type: "json_schema",
              schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
              retryCount: 0,
            }),
          },
        })
        yield* queue.enqueue(root.id, { id: "pending", payload: queuedPrompt("must wait after rejection") })
        yield* prompt.queueResume(root.id)
        const request = yield* pollWithTimeout(
          permission.list().pipe(Effect.map((requests) => requests.find((request) => request.sessionID === root.id))),
          "tool permission was not requested",
        )
        expect(request.permission).toBe("bash")
        yield* permission.reply({ requestID: request.id, reply: "reject" })
        yield* pollWithTimeout(
          status.get(root.id).pipe(Effect.map((value) => (value.type === "idle" ? true : undefined))),
          "permission-rejected turn did not finish",
        )

        const result = yield* sessions.findMessage(
          root.id,
          (message) =>
            message.info.role === "assistant" && message.info.parentID === MessageID.make("msg_queue_structured"),
        )
        if (result._tag !== "Some") throw new Error("Expected structured assistant")
        expect(result.value.info).toMatchObject({ structured: { answer: "done" }, finish })
        expect(result.value.parts.filter((part) => part.type === "tool")).toMatchObject([
          { tool: "StructuredOutput", state: { status: "completed" } },
          { tool: "bash", state: { status: "error" } },
        ])
        expect(yield* llm.calls).toBe(continueOnDeny ? 2 : 1)
        expect(yield* queue.list(root.id)).toMatchObject({
          blocked: !continueOnDeny,
          paused: false,
          items: continueOnDeny ? [] : [{ id: "pending", state: "pending" }],
        })
      }),
    )
  }
}

it.instance("native structured unknown finish still blocks the queue", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const queue = yield* SessionQueue.Service
    const root = yield* sessions.create({ title: "Native structured unknown finish" })
    const response = reply().tool("StructuredOutput", { answer: "done" }).item()
    if (response.type !== "sse") throw new Error("Expected SSE response")
    yield* llm.push({
      ...response,
      tail: [...response.tail.slice(0, -1), { choices: [{ delta: {}, finish_reason: "unknown" }] }],
    })
    const result = yield* prompt.prompt({
      sessionID: root.id,
      model: ref,
      parts: [{ type: "text", text: "Return an answer" }],
      format: new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
        retryCount: 0,
      }),
    })
    expect(result.info.role).toBe("assistant")
    if (result.info.role !== "assistant") throw new Error("Expected assistant")
    expect(result.info.structured).toEqual({ answer: "done" })
    expect(result.info.finish).toBe("unknown")
    expect(result.info.time.completed).toBeDefined()
    expect(result.info.error).toBeUndefined()
    expect(completedTool(result.parts)?.tool).toBe("StructuredOutput")
    expect((yield* queue.list(root.id)).blocked).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

it.instance("native structured stop preserves a paused pending queue", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const queue = yield* SessionQueue.Service
    const root = yield* sessions.create({ title: "Native structured stop" })
    const pending = yield* queue.enqueue(root.id, { id: "pending", payload: queuedPrompt("must wait") })
    yield* queue.update(root.id, { revision: pending.revision, mutation: { action: "pause", paused: true } })
    yield* llm.push(reply().tool("StructuredOutput", { answer: "done" }).stop())
    const result = yield* prompt.prompt({
      sessionID: root.id,
      model: ref,
      parts: [{ type: "text", text: "Return an answer" }],
      format: new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
        retryCount: 0,
      }),
    })
    expect(result.info.role).toBe("assistant")
    if (result.info.role !== "assistant") throw new Error("Expected assistant")
    expect(result.info.structured).toEqual({ answer: "done" })
    expect(result.info.finish).toBe("stop")
    expect(result.info.time.completed).toBeDefined()
    expect(result.info.error).toBeUndefined()
    expect(completedTool(result.parts)?.tool).toBe("StructuredOutput")
    expect(yield* queue.list(root.id)).toMatchObject({
      paused: true,
      blocked: false,
      items: [{ id: "pending", state: "pending" }],
    })
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

it.instance("native structured prompt without output blocks the queue", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const queue = yield* SessionQueue.Service
    const root = yield* sessions.create({ title: "Missing structured output" })
    yield* llm.push(reply().text("No structured output").stop())
    const result = yield* prompt.prompt({
      sessionID: root.id,
      model: ref,
      parts: [{ type: "text", text: "Return an answer" }],
      format: new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
        retryCount: 0,
      }),
    })
    expect(result.info.role).toBe("assistant")
    if (result.info.role !== "assistant") throw new Error("Expected assistant")
    expect(result.info.structured).toBeUndefined()
    expect(result.info.error?.name).toBe("StructuredOutputError")
    expect(result.info.time.completed).toBeDefined()
    expect((yield* queue.list(root.id)).blocked).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

ownedRuntime.instance("managed compression preserves structured-output enforcement on the next provider turn", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => providerCfg(url))
    const config = yield* Config.Service
    yield* config.get()
    const previous = process.env.OPENCODE_MANAGED_PROFILE
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.OPENCODE_MANAGED_PROFILE = "1"
      }),
      () =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_MANAGED_PROFILE
          else process.env.OPENCODE_MANAGED_PROFILE = previous
        }),
    )
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service
    const runtime = yield* RuntimeLifecycle.Service
    const root = yield* sessions.create({ title: "Managed structured compression" })
    yield* llm.push(reply().tool("compress", {}))
    yield* llm.push(reply().text("Retained task summary").stop())
    yield* llm.push(reply().text("Plain text is not structured output").stop())
    const result = yield* prompt.prompt({
      sessionID: root.id,
      model: ref,
      parts: [{ type: "text", text: "Compress then return the required object" }],
      format: new SessionV1.OutputFormatJsonSchema({
        type: "json_schema",
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
        retryCount: 0,
      }),
    })
    expect(result.info.role === "assistant" && result.info.error?.name).toBe("StructuredOutputError")
    const hits = yield* llm.hits
    expect(hits).toHaveLength(3)
    expect(JSON.stringify(hits[2]?.body.tools)).toContain("StructuredOutput")
    expect(yield* runtime.commandStatus(root.id)).toBe("drained")
  }),
)

ownedRuntime.instance("managed runner retains its execution lease after the prompt caller is interrupted", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const config = yield* Config.Service
    yield* config.get()
    const previous = process.env.OPENCODE_MANAGED_PROFILE
    const allowlist = process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.OPENCODE_MANAGED_PROFILE = "1"
        process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST = "[]"
      }),
      () =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.OPENCODE_MANAGED_PROFILE
          else process.env.OPENCODE_MANAGED_PROFILE = previous
          if (allowlist === undefined) delete process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST
          else process.env.OPENCODE_MANAGED_PLUGIN_ALLOWLIST = allowlist
        }),
    )
    const { prompt, chat, run } = yield* boot()
    const runtime = yield* RuntimeLifecycle.Service
    const database = yield* Database.Service
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* llm.hold("provider is still streaming", deferredAsPromise(release))
    const caller = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "hello" }] })
      .pipe(Effect.forkScoped)
    yield* llm.wait(1)
    yield* Fiber.interrupt(caller)
    expect(yield* runtime.commandStatus(chat.id)).toBe("draining")
    expect(
      yield* database.db.get(sql`SELECT state FROM managed_command
      WHERE session_id = ${chat.id} AND execution_generation = 'managed-execution'`),
    ).toEqual({ state: "running" })
    yield* runtime.retireRoot(chat.id)
    expect(yield* runtime.commandStatus(chat.id)).toBe("draining")
    yield* awaitWithTimeout(prompt.cancel(chat.id), "retirement did not join the detached managed provider runner")
    yield* run.assertNotBusy(chat.id)
    expect(yield* runtime.commandStatus(chat.id)).toBe("drained")
    expect(yield* llm.calls).toBe(1)
  }),
)
const retryCommandRuntime = testEffect(
  makeOwnedRuntime(
    false,
    undefined,
    undefined,
    false,
    Layer.succeed(
      Plugin.Service,
      Plugin.Service.of({
        trigger: (name, input, output) =>
          name === "command.execute.before"
            ? RuntimeLifecycle.current()!
                .retry((input as { sessionID: string }).sessionID, Date.now() + 60_000)
                .pipe(Effect.as(output))
            : Effect.succeed(output),
        list: () => Effect.succeed([]),
        init: () => Effect.void,
      }),
    ),
  ),
)
const ownedBlockingRuntime = testEffect(makeOwnedRuntime(false, "blocking"))
const competingHandoffEntered = Deferred.makeUnsafe<void>()
const competingHandoffRelease = Deferred.makeUnsafe<void>()
const competingHandoffRuntime = testEffect(
  makeOwnedRuntime(
    false,
    undefined,
    undefined,
    false,
    Layer.succeed(
      Plugin.Service,
      Plugin.Service.of({
        trigger: (name, _input, output) =>
          name === "chat.message" && JSON.stringify(output).includes("blocked competing input")
            ? Deferred.succeed(competingHandoffEntered, undefined).pipe(
                Effect.andThen(Deferred.await(competingHandoffRelease)),
                Effect.as(output),
              )
            : Effect.succeed(output),
        list: () => Effect.succeed([]),
        init: () => Effect.void,
      }),
    ),
  ),
)
const archivingRuntime = testEffect(makeOwnedRuntime(true))
const interruptedReleaseRetryRuntime = testEffect(makeOwnedRuntime(false, undefined, interruptedSnapshot, true))
const recoveryFailureRuntime = testEffect(
  makeOwnedRuntime(
    false,
    undefined,
    undefined,
    false,
    Layer.sync(Plugin.Service, () => {
      let fail = true
      return Plugin.Service.of({
        trigger: (name, _input, output) => {
          if (name !== "experimental.chat.messages.transform" || !fail) return Effect.succeed(output)
          fail = false
          return Effect.die(new SyntaxError('JSON Parse error: Unexpected EOF "private recovery payload"'))
        },
        list: () => Effect.succeed([]),
        init: () => Effect.void,
      })
    }),
  ),
)
const recoverySnapshotFailureRuntime = testEffect(
  makeOwnedRuntime(
    false,
    undefined,
    Layer.mock(Snapshot.Service)({
      track: () => Effect.die(new SyntaxError('JSON Parse error: Unexpected EOF "private snapshot payload"')),
    }),
  ),
)
const noLLMServer = testEffect(makeHttpNoLLMServer())
const raceNoLLMServer = testEffect(makeHttpNoLLMServer({ processor: "blocking" }))
const withMcpInstructions = testEffect(
  makeHttp({
    mcpInstructions: [
      {
        name: "guide-server",
        instructions: "Use lookup before mutate.",
        tools: ["guide-server_lookup"],
      },
    ],
  }),
)
const mutatingTaskPlugin = Layer.succeed(
  Plugin.Service,
  Plugin.Service.of({
    trigger: ((name: string, input: { tool?: string }, output: { args: Record<string, string> }) => {
      if (name === "tool.execute.before" && input.tool === "task") {
        output.args.prompt = "plugin-mutated prompt"
        output.args.description = "plugin-mutated description"
        output.args.subagent_type = "missing-agent"
      }
      return Effect.succeed(output)
    }) as Plugin.Interface["trigger"],
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  }),
)
const withMutatingTaskPlugin = testEffect(makeHttp({ plugin: mutatingTaskPlugin }))
const withSubtaskMessagePlugin = testEffect(
  makeOwnedRuntime(
    false,
    undefined,
    undefined,
    false,
    Layer.succeed(
      Plugin.Service,
      Plugin.Service.of({
        trigger: ((name: string, _input: unknown, output: { parts: SessionV1.Part[] }) => {
          if (name === "chat.message")
            output.parts.push({
              type: "subtask",
              agent: "general",
              description: "Write files",
              prompt: "Write a file",
              id: PartID.ascending(),
              messageID: MessageID.ascending(),
              sessionID: SessionID.create(),
            })
          return Effect.succeed(output)
        }) as Plugin.Interface["trigger"],
        list: () => Effect.succeed([]),
        init: () => Effect.void,
      }),
    ),
  ),
)
const shellEnvStarted = Deferred.makeUnsafe<void>()
const shellEnvFailed = Deferred.makeUnsafe<void>()
const withFailingShellPlugin = testEffect(
  makeHttp({
    plugin: Layer.succeed(
      Plugin.Service,
      Plugin.Service.of({
        trigger: (name, _input, output) =>
          name === "shell.env"
            ? Deferred.succeed(shellEnvStarted, undefined).pipe(
                Effect.andThen(Deferred.await(shellEnvFailed)),
                Effect.andThen(Effect.die("shell environment failed")),
              )
            : Effect.succeed(output),
        list: () => Effect.succeed([]),
        init: () => Effect.void,
      }),
    ),
  }),
)
const withCallbackPlugin = testEffect(
  makeHttp({
    plugin: Layer.effect(
      Plugin.Service,
      Effect.gen(function* () {
        const database = yield* Database.Service
        const trigger: Plugin.Interface["trigger"] = (name, _input, output) =>
          name === "chat.message"
            ? // Emulate a plugin HTTP callback without inheriting the caller's transaction.
              Effect.promise(() =>
                Effect.runPromise(database.db.get(sql`SELECT value FROM queue_callback_probe`)),
              ).pipe(Effect.as(output))
            : Effect.succeed(output)
        return Plugin.Service.of({ trigger, list: () => Effect.succeed([]), init: () => Effect.void })
      }),
    ).pipe(Layer.provide(LayerNode.compile(Database.node))),
  }),
)
const unix = process.platform !== "win32" ? it.instance : it.instance.skip
const unixNoLLMServer = process.platform !== "win32" ? noLLMServer.instance : noLLMServer.instance.skip

// Config that registers a custom "test" provider with a "test-model" model
// so provider model lookup succeeds inside the loop.
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

function composerConfig(url: string) {
  return {
    ...providerCfg(url),
    command: {
      pick: { template: "pick", model: "test/luna" },
      "pick-subtask": { template: "pick", model: "test/luna", subtask: true },
    },
    provider: {
      test: {
        ...providerCfg(url).provider.test,
        models: {
          sol: {
            ...cfg.provider.test.models["test-model"],
            id: "sol",
            variants: { xhigh: { reasoningEffort: "xhigh" } },
          },
          luna: {
            ...cfg.provider.test.models["test-model"],
            id: "luna",
            variants: { high: { reasoningEffort: "high" } },
          },
        },
      },
    },
  }
}

const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) {
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(file, text)
})

const writeConfig = Effect.fn("test.writeConfig")(function* (dir: string, config: Partial<ConfigV1.Info>) {
  yield* writeText(
    path.join(dir, "opencode.json"),
    JSON.stringify({ $schema: "https://opencode.ai/config.json", ...config }),
  )
})

const useServerConfig = Effect.fn("test.useServerConfig")(function* (config: (url: string) => Partial<ConfigV1.Info>) {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  yield* writeConfig(dir, config(llm.url))
  return { dir, llm }
})

// Wait for a session's runner to enter a busy state. SessionStatus is flipped
// inside Runner.startShell's serialized transition, so cancel can't no-op once
// we observe it.
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "2 seconds") =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const s = yield* status.get(sessionID)
      return s.type === "busy" ? (true as const) : undefined
    }),
    `session ${sessionID} never became busy`,
    duration,
  )

const hasBash = Effect.sync(() => Bun.which("bash") !== null)

const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>): PromiseLike<A> => ({
  then: (onfulfilled, onrejected) => {
    Effect.runFork(
      Deferred.await(deferred).pipe(
        Effect.match({
          onFailure: (error) => {
            onrejected?.(error)
          },
          onSuccess: (value) => {
            onfulfilled?.(value)
          },
        }),
      ),
    )
    return deferredAsPromise(deferred) as PromiseLike<never>
  },
})

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const succeedVoid = (deferred: Deferred.Deferred<void>) => {
  Effect.runSync(Deferred.succeed(deferred, void 0).pipe(Effect.ignore))
}

const user = Effect.fn("test.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const seed = Effect.fn("test.seed")(function* (sessionID: SessionID, opts?: { finish?: string }) {
  const session = yield* Session.Service
  const msg = yield* user(sessionID, "hello")
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
    ...(opts?.finish ? { finish: opts.finish } : {}),
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: "hi there",
  })
  return { user: msg, assistant }
})

const addSubtask = (sessionID: SessionID, messageID: MessageID, model = ref, agent = "general") =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID,
      type: "subtask",
      prompt: "look into the cache key path",
      description: "inspect bug",
      agent,
      model,
    })
  })

const boot = Effect.fn("test.boot")(function* (input?: { title?: string }) {
  const config = yield* Config.Service
  const prompt = yield* SessionPrompt.Service
  const run = yield* SessionRunState.Service
  const sessions = yield* Session.Service
  yield* config.get()
  const chat = yield* sessions.create(input ?? { title: "Pinned" })
  return { prompt, run, sessions, chat }
})

// Loop semantics

const queuedPrompt = (text: string): SessionQueueV1.Payload => ({
  kind: "prompt",
  agent: "build",
  model: ref,
  parts: [{ type: "text", text }],
})

for (const selection of [
  { model: "unavailable/model", expected: undefined },
  { model: "unavailable/model#high", expected: undefined },
  { model: "test/sol#unsupported", expected: undefined },
  { model: "test/sol#default", expected: "default" },
  { model: "test/sol#xhigh", expected: "xhigh" },
  { model: "test/sol#unsupported", variant: "xhigh", expected: "xhigh" },
]) {
  it.instance(`selected agent model ${JSON.stringify(selection)} is validated before execution`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...composerConfig(url),
        agent: { optional: { model: selection.model } },
      }))
      const { prompt, sessions, chat } = yield* boot()
      const agents = yield* AgentSvc.Service
      expect((yield* agents.get("build")).name).toBe("build")
      const before = yield* sessions.messages({ sessionID: chat.id })
      const invalid = selection.expected === undefined
      for (const queued of [false, true]) {
        const exit = queued
          ? yield* prompt
              .textPayload(chat.id, "selected agent", { agent: "optional", variant: selection.variant })
              .pipe(Effect.asVoid, Effect.exit)
          : yield* prompt
              .prompt({
                sessionID: chat.id,
                agent: "optional",
                variant: selection.variant,
                noReply: true,
                parts: [{ type: "text", text: "selected agent" }],
              })
              .pipe(Effect.asVoid, Effect.exit)
        if (invalid) {
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit))
            expect(Cause.pretty(exit.cause)).toContain(
              selection.model.startsWith("unavailable/") ? "unavailable" : "Variant",
            )
          expect(yield* sessions.messages({ sessionID: chat.id })).toEqual(before)
        }
        if (!invalid) {
          expect(Exit.isSuccess(exit)).toBe(true)
          const users = (yield* sessions.messages({ sessionID: chat.id })).filter((msg) => msg.info.role === "user")
          expect(users[0]?.info).toMatchObject({
            model: { providerID: "test", modelID: "sol", variant: selection.expected },
          })
        }
      }
      expect(yield* llm.calls).toBe(0)
    }),
  )
}

for (const variant of ["default", "xhigh"]) {
  it.instance(`stored session variants override invalid agent defaults: ${variant}`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...composerConfig(url),
        agent: { optional: { model: "test/sol#unsupported" } },
      }))
      const { prompt, sessions, chat } = yield* boot()
      yield* sessions.setAgentModel({
        sessionID: chat.id,
        agent: "optional",
        model: { providerID: ref.providerID, id: ModelV2.ID.make("sol"), variant },
        time: Date.now(),
      })
      const payload = yield* prompt.textPayload(chat.id, "use the stored variant")
      expect(payload.variant).toBe(variant)
      expect(payload.selection?.variant).toBe(variant)
      if (payload.kind !== "prompt") throw new Error("Expected a prompt payload")
      const message = yield* prompt.prompt({
        ...payload,
        sessionID: chat.id,
        model: {
          providerID: ProviderV2.ID.make(payload.model.providerID),
          modelID: ModelV2.ID.make(payload.model.modelID),
        },
        noReply: true,
      })
      expect(message.info).toMatchObject({
        agent: "optional",
        model: { providerID: "test", modelID: "sol", variant },
      })
      expect(yield* llm.calls).toBe(0)
    }),
  )
}

for (const selection of [
  { model: "test/sol#unsupported", valid: false },
  { model: "test/sol#default", valid: true },
  { model: "test/sol#unsupported", variant: "xhigh", valid: true },
]) {
  it.instance(`automatic title validates its selected agent: ${JSON.stringify(selection)}`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...composerConfig(url),
        agent: { title: { model: selection.model, variant: selection.variant } },
      }))
      const { prompt, sessions, chat } = yield* boot({})
      const logs: string[] = []
      yield* llm.textMatch((hit) => hit.body.model === "luna", "Main response")
      yield* prompt
        .prompt({
          sessionID: chat.id,
          model: { providerID: ref.providerID, modelID: ModelV2.ID.make("luna") },
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.provide(Logger.layer([Logger.make((options) => logs.push(Bun.inspect(options.message)))])))
      yield* pollWithTimeout(
        sessions
          .get(chat.id)
          .pipe(
            Effect.map((session) =>
              session.title !== chat.title || logs.some((log) => log.includes("Variant")) ? true : undefined,
            ),
          ),
        "automatic title did not finish",
      )
      const requests = yield* llm.inputs
      expect(requests.filter((input) => input.model === "sol")).toHaveLength(selection.valid ? 1 : 0)
      expect(requests.filter((input) => input.model === "luna")).toHaveLength(1)
      expect((yield* sessions.get(chat.id)).title).toBe(selection.valid ? "E2E Title" : chat.title)
      if (!selection.valid) expect(logs.join("\n")).toContain('Variant "unsupported"')
    }),
  )
}

it.instance("composer selection inherits admitted parent pairs without changing persistent fallback", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      command: { pick: { template: "command selection", model: "test/luna" } },
      provider: {
        test: {
          ...providerCfg(url).provider.test,
          models: {
            sol: {
              ...cfg.provider.test.models["test-model"],
              id: "sol",
              variants: { xhigh: { reasoningEffort: "xhigh" } },
            },
            luna: {
              ...cfg.provider.test.models["test-model"],
              id: "luna",
              variants: { high: { reasoningEffort: "high" } },
            },
          },
        },
      },
    }))
    const { prompt, sessions, chat } = yield* boot()
    const sol = { providerID: ref.providerID, modelID: ModelV2.ID.make("sol") }
    const luna = { providerID: ref.providerID, modelID: ModelV2.ID.make("luna") }
    yield* sessions.setAgentModel({
      sessionID: chat.id,
      agent: "build",
      model: { providerID: ref.providerID, id: sol.modelID, variant: "xhigh" },
      time: Date.now(),
    })
    const first = yield* Deferred.make<void>()
    const second = yield* Deferred.make<void>()
    yield* llm.hold("first", deferredAsPromise(first))
    yield* llm.hold("steered", deferredAsPromise(second))
    yield* llm.text("queued")
    const running = yield* prompt
      .prompt({
        sessionID: chat.id,
        model: sol,
        variant: "xhigh",
        selection: { inheritActive: true, model: luna },
        parts: [{ type: "text", text: "normal luna" }],
      })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    for (const text of ["plain one", "plain two"]) {
      const message = yield* prompt.prompt({
        sessionID: chat.id,
        model: sol,
        variant: "xhigh",
        selection: { inheritActive: true },
        noReply: true,
        parts: [{ type: "text", text }],
      })
      expect(message.info.role === "user" && message.info.model).toEqual({ ...luna, variant: "default" })
    }
    const high = yield* prompt.prompt({
      sessionID: chat.id,
      model: sol,
      variant: "xhigh",
      selection: { inheritActive: true, variant: "high" },
      noReply: true,
      parts: [{ type: "text", text: "explicit high" }],
    })
    expect(high.info.role === "user" && high.info.model).toEqual({ ...luna, variant: "high" })
    const inherited = yield* prompt.prompt({
      sessionID: chat.id,
      model: sol,
      variant: "xhigh",
      selection: { inheritActive: true },
      noReply: true,
      parts: [{ type: "text", text: "inherited high" }],
    })
    expect(inherited.info.role === "user" && inherited.info.model).toEqual({ ...luna, variant: "high" })
    yield* prompt.queueSubmit(chat.id, {
      id: "persistent-snapshot",
      payload: {
        kind: "prompt",
        agent: "build",
        model: sol,
        variant: "xhigh",
        selection: {},
        parts: [{ type: "text", text: "queue snapshot" }],
      },
    })
    expect((yield* sessions.get(chat.id)).model).toMatchObject({ id: "sol", variant: "xhigh" })
    yield* Deferred.succeed(first, undefined)
    yield* llm.wait(2)
    expect((yield* llm.hits)[1].body).toMatchObject({ model: "luna", reasoning_effort: "high" })
    yield* Deferred.succeed(second, undefined)
    yield* Fiber.join(running)
    expect((yield* llm.hits)[2].body.model).toBe("sol")
    const fallback = yield* prompt.prompt({
      sessionID: chat.id,
      model: sol,
      variant: "xhigh",
      selection: { inheritActive: true },
      noReply: true,
      parts: [{ type: "text", text: "after completion" }],
    })
    expect(fallback.info.role === "user" && fallback.info.model).toEqual({ ...sol, variant: "xhigh" })
    const invalid = yield* prompt
      .prompt({
        sessionID: chat.id,
        model: sol,
        selection: { variant: "missing" },
        noReply: true,
        parts: [{ type: "text", text: "invalid" }],
      })
      .pipe(Effect.exit)
    expect(Exit.isFailure(invalid) && Cause.pretty(invalid.cause)).toContain("Variant not found")
    yield* llm.text("command default")
    yield* prompt.command({
      sessionID: chat.id,
      command: "pick",
      arguments: "",
      model: "test/sol",
      variant: "xhigh",
      selection: {},
    })
    expect((yield* llm.hits).at(-1)?.body.model).toBe("luna")
    yield* llm.text("explicit command override")
    yield* prompt.command({
      sessionID: chat.id,
      command: "pick",
      arguments: "",
      model: "test/sol",
      variant: "xhigh",
      selection: { model: sol, variant: "xhigh" },
    })
    expect((yield* llm.hits).at(-1)?.body.model).toBe("sol")
    expect((yield* sessions.get(chat.id)).model).toMatchObject({ id: "sol", variant: "xhigh" })
  }),
)

for (const [modelID, variant] of [
  ["sol", "xhigh"],
  ["sol", "default"],
  ["luna", "default"],
] as const) {
  it.instance(`composer Web steer from luna#high to ${modelID}#${variant} applies at the next tool boundary`, () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig((url) => {
        const { test } = composerConfig(url).provider
        return {
          provider: {
            test: { ...test, options: { ...test.options, queryParams: { provider: "test" } } },
            alternate: {
              ...test,
              id: "alternate",
              options: { ...test.options, queryParams: { provider: "alternate" } },
              models: {
                // Inheriting high by mistake must not pass the default case via unsupported-variant fallback.
                sol: { ...test.models.sol, variants: { ...test.models.luna.variants, ...test.models.sol.variants } },
              },
            },
          },
        }
      })
      const { prompt, sessions, chat } = yield* boot()
      const luna = { providerID: ref.providerID, modelID: ModelV2.ID.make("luna") }
      const target =
        modelID === "luna" ? luna : { providerID: ProviderV2.ID.make("alternate"), modelID: ModelV2.ID.make(modelID) }
      const initial = Promise.withResolvers<void>()
      const selected = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          initial.resolve()
          selected.resolve()
        }),
      )
      const before = path.join(dir, "before.txt")
      const after = path.join(dir, "after.txt")
      yield* writeText(before, "initial tool result")
      yield* writeText(after, "selected tool result")
      yield* llm.push(reply().wait(initial.promise).tool("read", { filePath: before }))
      yield* llm.tool("read", { filePath: after })
      yield* llm.hold("selected continuation", selected.promise)
      yield* llm.text("inherited response")

      const submit = Effect.fnUntraced(function* (
        text: string,
        model: typeof luna,
        variant: string,
        selection?: SessionPrompt.PromptInput["selection"],
      ) {
        const id = MessageID.ascending()
        const admission = yield* Deferred.make<void, RuntimeLifecycle.RuntimeDrainingError | SessionPrompt.InputError>()
        const fiber = yield* prompt
          .prompt(
            {
              sessionID: chat.id,
              messageID: id,
              model,
              variant,
              selection,
              parts: [{ type: "text", text }],
            },
            { admission },
          )
          .pipe(Effect.forkChild)
        yield* awaitWithTimeout(Deferred.await(admission), `prompt not admitted: ${text}`)
        return { id, fiber }
      })
      const first = yield* submit("initial prompt", luna, "high")
      yield* awaitWithTimeout(llm.wait(1), "initial provider request did not start")
      const saved = { providerID: target.providerID, id: target.modelID, variant }
      yield* sessions.setAgentModel({ sessionID: chat.id, agent: "build", model: saved, time: Date.now() })
      const steer = yield* submit("explicit steer", target, variant, { inheritActive: false, model: target, variant })
      expect(yield* llm.calls).toBe(1)
      initial.resolve()
      yield* awaitWithTimeout(llm.wait(3), "selected tool continuation did not start", "5 seconds")
      const plain = yield* submit("ordinary steer", target, variant, { inheritActive: true })
      expect(yield* llm.calls).toBe(3)
      selected.resolve()
      yield* Effect.forEach([first, steer, plain], ({ fiber }) => Fiber.join(fiber))

      const effort = variant === "default" ? undefined : variant
      const requests = yield* llm.hits
      expect(
        requests.map(({ url, body }) => [url.searchParams.get("provider"), body.model, body.reasoning_effort]),
      ).toEqual([
        ["test", "luna", "high"],
        [target.providerID, modelID, effort],
        [target.providerID, modelID, effort],
        [target.providerID, modelID, effort],
      ])
      for (const [index, result] of ["initial tool result", "selected tool result"].entries()) {
        expect(requests[index + 1].body.messages).toContainEqual(
          expect.objectContaining({ role: "tool", content: expect.stringContaining(result) }),
        )
      }
      const messages = (yield* sessions.messages({ sessionID: chat.id })).map((msg) => msg.info)
      expect(messages.filter((info) => info.role === "user")).toMatchObject([
        { id: first.id, model: { ...luna, variant: "high" } },
        { id: steer.id, model: { ...target, variant } },
        { id: plain.id, model: { ...target, variant } },
      ])
      expect(messages.filter((info) => info.role === "assistant")).toMatchObject([
        { parentID: first.id, ...luna, variant: "high", finish: "tool-calls" },
        { parentID: steer.id, ...target, variant, finish: "tool-calls" },
        { parentID: steer.id, ...target, variant, finish: "stop" },
        { parentID: plain.id, ...target, variant, finish: "stop" },
      ])
      expect((yield* sessions.get(chat.id)).model).toEqual(saved)
    }),
  )
}

withTerminalGap.instance(
  "composer late admission uses saved selection after terminal persistence before runner cleanup",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(composerConfig)
      const { prompt, sessions, chat, run } = yield* boot()
      const sol = { providerID: ref.providerID, modelID: ModelV2.ID.make("sol") }
      const luna = { providerID: ref.providerID, modelID: ModelV2.ID.make("luna") }
      yield* sessions.setAgentModel({
        sessionID: chat.id,
        agent: "build",
        model: { providerID: ref.providerID, id: sol.modelID, variant: "xhigh" },
        time: Date.now(),
      })
      yield* llm.text("terminal luna")
      yield* llm.text("late sol")
      const running = yield* prompt
        .prompt({
          sessionID: chat.id,
          model: sol,
          variant: "xhigh",
          selection: { inheritActive: true, model: luna },
          parts: [{ type: "text", text: "luna" }],
        })
        .pipe(Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(terminalPersisted), "terminal persistence")
      const terminal = (yield* sessions.messages({ sessionID: chat.id })).findLast(
        (message) => message.info.role === "assistant",
      )
      expect(terminal?.info).toMatchObject({ finish: "stop", time: { completed: expect.any(Number) } })
      expect(Exit.isFailure(yield* run.assertNotBusy(chat.id).pipe(Effect.exit))).toBe(true)
      const late = yield* prompt.prompt({
        sessionID: chat.id,
        model: sol,
        variant: "xhigh",
        selection: { inheritActive: true },
        noReply: true,
        parts: [{ type: "text", text: "late plain" }],
      })
      expect(late.info.role === "user" && late.info.model).toEqual({ ...sol, variant: "xhigh" })
      // A newer accepted steer owns the pair even while the older terminal assistant remains latest.
      const newer = yield* prompt.prompt({
        sessionID: chat.id,
        model: sol,
        variant: "xhigh",
        selection: { inheritActive: true, variant: "default" },
        noReply: true,
        parts: [{ type: "text", text: "new default" }],
      })
      const inherited = yield* prompt.prompt({
        sessionID: chat.id,
        model: sol,
        variant: "xhigh",
        selection: { inheritActive: true },
        noReply: true,
        parts: [{ type: "text", text: "new inherited" }],
      })
      expect(newer.info.role === "user" && newer.info.model.variant).toBe("default")
      expect(inherited.info.role === "user" && inherited.info.model).toEqual({ ...sol, variant: "default" })
      yield* Deferred.succeed(terminalRelease, undefined)
      yield* Fiber.join(running)
      expect((yield* llm.hits).map((hit) => hit.body.model)).toEqual(["luna", "sol"])
    }),
)

for (const [finish, status, metadata, toolName, structured, retainActive] of [
  ["tool-calls", undefined, undefined, "read", undefined, true],
  ["stop", "running", undefined, "read", undefined, true],
  ["stop", "completed", undefined, "read", undefined, true],
  ["stop", "completed", { providerExecuted: true }, "read", undefined, false],
  ["stop", "error", { interrupted: true }, "read", undefined, false],
  ["stop", "error", { interrupted: true, crashInterrupted: true }, "read", undefined, true],
  ["stop", "completed", undefined, "StructuredOutput", {}, false],
] as const) {
  it.instance(
    `composer ${finish} steps with ${status ?? "no"} ${toolName} tool parts ${retainActive ? "retain" : "fall back from"} the active parent selection`,
    () =>
      Effect.gen(function* () {
        yield* useServerConfig(composerConfig)
        const { prompt, sessions, chat, run } = yield* boot()
        const sol = { providerID: ref.providerID, modelID: ModelV2.ID.make("sol") }
        const luna = { providerID: ref.providerID, modelID: ModelV2.ID.make("luna") }
        yield* sessions.setAgentModel({
          sessionID: chat.id,
          agent: "build",
          model: { providerID: sol.providerID, id: sol.modelID, variant: "xhigh" },
          time: Date.now(),
        })
        const parent = yield* prompt.prompt({
          sessionID: chat.id,
          model: sol,
          variant: "xhigh",
          selection: { model: luna, variant: "high" },
          noReply: true,
          parts: [{ type: "text", text: "tool parent" }],
        })
        expect(parent.info.role === "user" && parent.info.model).toEqual({ ...luna, variant: "high" })
        const running = yield* run.ensureRunning(chat.id, Effect.succeed(parent), Effect.never).pipe(Effect.forkChild)
        yield* pollWithTimeout(
          run.assertNotBusy(chat.id).pipe(
            Effect.exit,
            Effect.map((exit) => (Exit.isFailure(exit) ? true : undefined)),
          ),
          "tool parent runner started",
        )
        const assistant = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          parentID: parent.info.id,
          sessionID: chat.id,
          role: "assistant",
          mode: "build",
          agent: "build",
          providerID: luna.providerID,
          modelID: luna.modelID,
          cost: 0,
          path: { cwd: "/tmp", root: "/tmp" },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          ...(structured === undefined ? {} : { structured }),
          finish,
          time: { created: Date.now(), completed: Date.now() },
        })
        if (status) {
          yield* sessions.updatePart({
            id: PartID.ascending(),
            messageID: assistant.id,
            sessionID: chat.id,
            type: "tool",
            callID: "composer-tool",
            tool: toolName,
            metadata: metadata?.providerExecuted ? metadata : undefined,
            state:
              status === "running"
                ? {
                    status,
                    input: { filePath: "/tmp/probe" },
                    time: { start: Date.now() },
                  }
                : status === "error"
                  ? {
                      status,
                      input: { filePath: "/tmp/probe" },
                      error: "interrupted",
                      metadata: metadata ?? {},
                      time: { start: Date.now(), end: Date.now() },
                    }
                  : {
                      status,
                      input: { filePath: "/tmp/probe" },
                      title: "read probe",
                      output: "probe",
                      metadata: {},
                      time: { start: Date.now(), end: Date.now() },
                    },
          })
        }
        const steer = yield* prompt.prompt({
          sessionID: chat.id,
          model: sol,
          variant: "xhigh",
          selection: { inheritActive: true },
          noReply: true,
          parts: [{ type: "text", text: "during tool continuation" }],
        })
        expect(steer.info.role === "user" && steer.info.model).toEqual(
          retainActive ? { ...luna, variant: "high" } : { ...sol, variant: "xhigh" },
        )
        expect((yield* sessions.get(chat.id)).model).toEqual({
          providerID: sol.providerID,
          id: sol.modelID,
          variant: "xhigh",
        })
        yield* sessions.updateMessage({
          ...assistant,
          id: MessageID.ascending(),
          parentID: steer.info.id,
          finish: "stop",
          time: { created: Date.now(), completed: Date.now() },
        })
        expect(Exit.isFailure(yield* run.assertNotBusy(chat.id).pipe(Effect.exit))).toBe(true)
        const fallback = yield* prompt.prompt({
          sessionID: chat.id,
          model: sol,
          variant: "xhigh",
          selection: { inheritActive: true },
          noReply: true,
          parts: [{ type: "text", text: "after terminal response" }],
        })
        expect(fallback.info.role === "user" && fallback.info.model).toEqual({ ...sol, variant: "xhigh" })
        expect((yield* sessions.get(chat.id)).model).toEqual({
          providerID: sol.providerID,
          id: sol.modelID,
          variant: "xhigh",
        })
        yield* run.cancel(chat.id)
        yield* Fiber.join(running)
      }),
  )
}

it.instance("composer queue conversion publishes selection before an immediate plain steer", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(composerConfig)
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const sol = { providerID: ref.providerID, modelID: ModelV2.ID.make("sol") }
    const luna = { providerID: ref.providerID, modelID: ModelV2.ID.make("luna") }
    const release = yield* Deferred.make<void>()
    yield* llm.hold("initial sol", deferredAsPromise(release))
    yield* llm.text("steered luna")
    const running = yield* prompt
      .prompt({
        sessionID: chat.id,
        model: sol,
        variant: "xhigh",
        selection: {},
        parts: [{ type: "text", text: "sol" }],
      })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    const pending = yield* prompt.queueSubmit(chat.id, {
      id: "converted-luna",
      payload: {
        kind: "prompt",
        agent: "build",
        model: luna,
        variant: "high",
        selection: {},
        parts: [{ type: "text", text: "converted luna" }],
      },
    })
    yield* prompt.queueUpdate(chat.id, {
      revision: pending.revision,
      mutation: { action: "convert", id: "converted-luna", delivery: "steer" },
    })
    const immediate = yield* prompt.prompt({
      sessionID: chat.id,
      model: sol,
      variant: "xhigh",
      selection: { inheritActive: true },
      noReply: true,
      parts: [{ type: "text", text: "immediate plain" }],
    })
    expect(immediate.info.role === "user" && immediate.info.model).toEqual({ ...luna, variant: "high" })
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(running)
    expect((yield* llm.hits).map((hit) => hit.body.model)).toEqual(["sol", "luna"])
    expect((yield* queue.get(chat.id, "converted-luna")).state).toBe("delivered")
    expect((yield* sessions.get(chat.id)).model).toBeUndefined()
  }),
)

it.instance("composer requeued steer no longer selects the model for an ordinary steer", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(composerConfig)
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const luna = { providerID: ref.providerID, modelID: ModelV2.ID.make("luna") }
    const sol = { providerID: ref.providerID, modelID: ModelV2.ID.make("sol") }
    const release = yield* Deferred.make<void>()
    yield* llm.hold("original response", deferredAsPromise(release))
    yield* llm.text("ordinary response")
    yield* llm.text("queued response")
    const original = MessageID.ascending()
    const running = yield* prompt
      .prompt({
        sessionID: chat.id,
        messageID: original,
        model: luna,
        variant: "high",
        parts: [{ type: "text", text: "original input" }],
      })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    const explicit = yield* prompt.prompt({
      sessionID: chat.id,
      noReply: true,
      model: sol,
      variant: "xhigh",
      selection: { inheritActive: false, model: sol, variant: "xhigh" },
      parts: [{ type: "text", text: "requeued input" }],
    })
    yield* prompt.queueUpdate(chat.id, {
      revision: (yield* queue.list(chat.id)).revision,
      mutation: { action: "convert", id: explicit.info.id, delivery: "queue" },
    })
    const plain = yield* prompt.prompt({
      sessionID: chat.id,
      noReply: true,
      model: sol,
      variant: "xhigh",
      selection: { inheritActive: true },
      parts: [{ type: "text", text: "ordinary input" }],
    })
    expect(yield* llm.calls).toBe(1)
    expect(yield* queue.get(chat.id, explicit.info.id)).toMatchObject({ delivery: "queue", state: "pending" })
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(running)

    const requests = yield* llm.inputs
    expect(JSON.stringify(requests[1].messages)).toContain("ordinary input")
    expect(JSON.stringify(requests[1].messages)).not.toContain("requeued input")
    expect(JSON.stringify(requests[2].messages)).toContain("requeued input")
    expect(requests.map((body) => [body.model, body.reasoning_effort])).toEqual([
      ["luna", "high"],
      ["luna", "high"],
      ["sol", "xhigh"],
    ])
    const queued = yield* queue.get(chat.id, explicit.info.id)
    const messages = (yield* sessions.messages({ sessionID: chat.id })).map((msg) => msg.info)
    expect(messages.filter((info) => info.role === "user")).toMatchObject([
      { id: original, model: { ...luna, variant: "high" } },
      { id: plain.info.id, model: { ...luna, variant: "high" } },
      { id: queued.messageID, model: { ...sol, variant: "xhigh" } },
    ])
    expect(messages.filter((info) => info.role === "assistant")).toMatchObject([
      { parentID: original, ...luna, variant: "high", finish: "stop" },
      { parentID: plain.info.id, ...luna, variant: "high", finish: "stop" },
      { parentID: queued.messageID, ...sol, variant: "xhigh", finish: "stop" },
    ])
  }),
)

it.instance("composer out-of-order steer removals retain the newest survivor then the original parent", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(composerConfig)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const luna = { providerID: ref.providerID, modelID: ModelV2.ID.make("luna") }
    const sol = { providerID: ref.providerID, modelID: ModelV2.ID.make("sol") }
    const release = yield* Deferred.make<void>()
    yield* llm.hold("original response", deferredAsPromise(release))
    yield* llm.text("ordinary response")
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: luna, variant: "high", parts: [{ type: "text", text: "original" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    const steer = (text: string, variant?: string) =>
      prompt.prompt({
        sessionID: chat.id,
        noReply: true,
        model: sol,
        variant: "default",
        selection: variant ? { model: sol, variant } : { inheritActive: true },
        parts: [{ type: "text", text }],
      })
    const remove = Effect.fnUntraced(function* (id: MessageID) {
      yield* prompt.queueUpdate(chat.id, {
        revision: (yield* queue.list(chat.id)).revision,
        mutation: { action: "delete", id },
      })
    })
    const older = yield* steer("older", "default")
    const newer = yield* steer("newer", "xhigh")
    yield* remove(older.info.id)
    const survivor = yield* steer("inherit newer")
    expect(survivor.info).toMatchObject({ role: "user", model: { ...sol, variant: "xhigh" } })
    yield* remove(newer.info.id)
    yield* remove(survivor.info.id)
    const ordinary = yield* steer("inherit original")
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(running)
    expect(ordinary.info).toMatchObject({ role: "user", model: { ...luna, variant: "high" } })
  }),
)

it.instance("composer queue validates explicit variants before enqueue using command defaults then overrides", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(composerConfig)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const sol = { providerID: ref.providerID, modelID: ModelV2.ID.make("sol") }
    const paused = yield* prompt.queueUpdate(chat.id, { revision: 0, mutation: { action: "pause", paused: true } })
    const invalid: SessionQueueV1.Payload[] = [
      {
        kind: "prompt",
        agent: "build",
        model: sol,
        selection: { variant: "high" },
        parts: [{ type: "text", text: "invalid prompt" }],
      },
      { kind: "command", agent: "build", model: sol, selection: { variant: "xhigh" }, command: "pick", arguments: "" },
      {
        kind: "command",
        agent: "build",
        model: sol,
        selection: { variant: "high" },
        command: "pick-subtask",
        arguments: "",
      },
    ]
    for (const [index, payload] of invalid.entries()) {
      const result = yield* prompt.queueSubmit(chat.id, { id: `invalid-${index}`, payload }).pipe(Effect.exit)
      expect(Exit.isFailure(result) && Cause.pretty(result.cause)).toContain("Variant not found")
      expect(yield* queue.list(chat.id)).toMatchObject({ revision: paused.revision, blocked: false, items: [] })
    }
    yield* prompt.queueSubmit(chat.id, {
      id: "valid-default",
      payload: {
        kind: "command",
        agent: "build",
        model: sol,
        selection: { variant: "high" },
        command: "pick",
        arguments: "",
      },
    })
    const valid = yield* prompt.queueSubmit(chat.id, {
      id: "valid-override",
      payload: {
        kind: "command",
        agent: "build",
        model: sol,
        selection: { model: sol, variant: "xhigh" },
        command: "pick",
        arguments: "",
      },
    })
    yield* llm.text("default luna")
    yield* llm.text("override sol")
    yield* prompt.queueUpdate(chat.id, { revision: valid.revision, mutation: { action: "pause", paused: false } })
    yield* pollWithTimeout(
      queue
        .get(chat.id, "valid-override")
        .pipe(Effect.map((entry) => (entry.state === "delivered" ? entry : undefined))),
      "queued override delivered",
    )
    yield* llm.wait(2)
    expect((yield* llm.hits).map((hit) => hit.body.model)).toEqual(["luna", "sol"])
    expect((yield* queue.list(chat.id)).blocked).toBe(false)
  }),
)

it.instance("composer skills use tool permissions and late admission falls back after parent completion", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      provider: {
        test: {
          ...providerCfg(url).provider.test,
          models: {
            "test-model": {
              ...cfg.provider.test.models["test-model"],
              variants: { high: { reasoningEffort: "high" } },
            },
          },
        },
      },
      permission: { skill: { "*": "allow", "composer-probe": "ask", denied: "deny" } },
      command: { extra: { template: "real command, not skill" } },
    }))
    for (const name of ["composer-probe", "extra", "denied"]) {
      yield* writeText(
        path.join(dir, ".opencode", "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Test ${name}\n---\n${name} skill instructions`,
      )
      yield* writeText(path.join(dir, ".opencode", "skills", name, "reference.txt"), "supporting file")
    }
    const { prompt, sessions, chat } = yield* boot()
    const permission = yield* Permission.Service
    const commands = yield* Command.Service
    expect(yield* commands.get("composer-probe")).toBeUndefined()
    expect((yield* commands.get("extra"))?.source).toBe("command")
    const marker = (name: string): SessionV1.FilePartInput => ({
      type: "file",
      mime: "application/x-opencode-skill",
      filename: name,
      url: `skill:${encodeURIComponent(name)}`,
    })
    for (const name of ["denied", "missing"]) {
      const result = yield* prompt
        .prompt({ sessionID: chat.id, model: ref, noReply: true, parts: [marker(name)] })
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
    }
    expect(yield* sessions.messages({ sessionID: chat.id })).toHaveLength(0)
    yield* sessions.setAgentModel({
      sessionID: chat.id,
      agent: "build",
      model: { providerID: ref.providerID, id: ref.modelID, variant: "high" },
      time: Date.now(),
    })
    const hold = yield* Deferred.make<void>()
    yield* llm.hold("parent finished", deferredAsPromise(hold))
    const running = yield* prompt
      .prompt({
        sessionID: chat.id,
        model: ref,
        variant: "high",
        selection: { inheritActive: true, variant: "default" },
        parts: [{ type: "text", text: "parent" }],
      })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    const late = yield* prompt
      .prompt({
        sessionID: chat.id,
        model: ref,
        variant: "high",
        selection: { inheritActive: true },
        noReply: true,
        parts: [{ type: "text", text: "$composer-probe args $extra" }, marker("composer-probe"), marker("extra")],
      })
      .pipe(Effect.forkChild)
    const request = yield* pollWithTimeout(
      permission.list().pipe(Effect.map((requests) => requests.find((request) => request.permission === "skill"))),
      "skill permission was not requested",
    )
    expect(request.patterns).toEqual(["composer-probe"])
    yield* Deferred.succeed(hold, undefined)
    yield* Fiber.join(running)
    yield* permission.reply({ requestID: request.id, reply: "once" })
    const result = yield* Fiber.join(late)
    expect(result.info.role === "user" && result.info.model.variant).toBe("high")
    const text = result.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
    expect(text).toContain("composer-probe skill instructions")
    expect(text).toContain("extra skill instructions")
    expect(text).toContain("Base directory for this skill:")
    expect(text).toContain("reference.txt")
    yield* llm.text("skills consumed")
    yield* prompt.loop({ sessionID: chat.id })
    expect(JSON.stringify((yield* llm.hits).at(-1)?.body)).not.toContain("skill:composer-probe")
    expect(JSON.stringify((yield* llm.hits).at(-1)?.body)).toContain("composer-probe skill instructions")
  }),
)

for (const mode of [
  "compatible",
  "xhigh",
  "max",
  "oauth-http-xhigh",
  "oauth-http-max",
  "oauth-ws-xhigh",
  "oauth-ws-max",
  "oauth-ws-max-alias",
]) {
  const oauth = mode.startsWith("oauth-")
  const websocket = mode.startsWith("oauth-ws-")
  const alias = mode.endsWith("-alias")
  const variant = mode.includes("max") ? "max" : mode === "compatible" ? "compatible" : "xhigh"
  const native = mode !== "compatible"
  const wireEffort = alias ? "xhigh" : variant
  const expectedAuthObservation = {
    transport: websocket ? "ws" : "http",
    authorized: true,
    accountMatched: true,
    internalHeaderPresent: false,
  } as const
  testEffect(makeOwnedRuntime().pipe(Layer.provideMerge(LayerNode.compile(Auth.node)))).instance(
    `handoff live Bash ${oauth ? mode : native ? `OpenAI Responses ${variant}` : "compatible"} reaches a natural boundary without retargeting queued input`,
    () =>
      Effect.gen(function* () {
        const upstream = yield* TestLLMServer
        const codex = oauth
          ? yield* Effect.acquireRelease(
              Effect.promise(() => createCodexServer(upstream.url)),
              (server) => Effect.promise(() => server.close()),
            )
          : undefined
        const auth = yield* Auth.Service
        if (codex) {
          yield* auth.set("openai", {
            type: "oauth",
            access: "fixture-expired-access",
            refresh: "fixture-old-refresh",
            expires: 0,
            accountId: "fixture-account",
            enterpriseUrl: "https://isolated.invalid",
          })
          yield* Effect.addFinalizer(() => auth.remove("openai").pipe(Effect.orDie))
        }
        const { llm, dir } = yield* useServerConfig((url): Partial<ConfigV1.Info> => {
          const config = composerConfig(url)
          if (native)
            return {
              enabled_providers: ["openai"],
              model: "openai/gpt-6.1-sol",
              snapshot: false,
              agent: { build: { permission: { bash: "allow" } } },
              provider: {
                openai: {
                  npm: "@ai-sdk/openai",
                  env: [],
                  options: { ...(oauth ? {} : { apiKey: "synthetic-live-bash-r2" }), baseURL: url },
                  models: Object.fromEntries(
                    ["gpt-6.1-sol", "gpt-6.1-terra"].map((id) => [
                      id,
                      {
                        ...cfg.provider.test.models["test-model"],
                        id,
                        reasoning: true,
                        variants: {
                          xhigh: {
                            reasoningEffort: "xhigh",
                            reasoningSummary: "auto",
                            include: ["reasoning.encrypted_content"],
                          },
                          max: {
                            reasoningEffort: alias ? "xhigh" : "max",
                            reasoningSummary: "auto",
                            include: ["reasoning.encrypted_content"],
                          },
                        },
                      },
                    ]),
                  ),
                },
              },
            }
          return {
            ...config,
            snapshot: false,
            agent: { build: { permission: { bash: "allow" } } },
            provider: {
              test: {
                ...config.provider.test,
                models: {
                  ...config.provider.test.models,
                  luna: { ...config.provider.test.models.luna, variants: { xhigh: { reasoningEffort: "xhigh" } } },
                },
              },
            },
          }
        })
        if (codex) {
          const plugin = yield* Plugin.Service
          const hooks = yield* plugin.list()
          const builtin = yield* Effect.promise(() =>
            CodexAuthPlugin({} as never, {
              issuer: codex.issuer,
              codexApiEndpoint: codex.endpoint,
              experimentalWebSockets: websocket,
            }),
          )
          const index = hooks.findIndex((hook) => hook.auth?.provider === "openai")
          expect(index >= 0).toBe(true)
          hooks.splice(index, 1, builtin)
          yield* Effect.addFinalizer(() =>
            Effect.promise(async () => {
              await builtin.dispose?.()
            }),
          )
        }
        const { prompt, sessions, chat } = yield* boot()
        const database = yield* Database.Service
        const queue = yield* SessionQueue.Service
        const schema = {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
          additionalProperties: false,
        }
        const format = new SessionV1.OutputFormatJsonSchema({ type: "json_schema", retryCount: 0, schema })
        const ready = path.join(dir, "bash-ready.pid")
        const release = path.join(dir, "bash-release")
        const controlled = yield* Deferred.make<void>()
        const following = yield* Deferred.make<void>()
        const identity = Effect.promise(async () => {
          const text = (await Bun.file(ready).text()).trim()
          if (!/^[1-9][0-9]*$/.test(text)) throw new Error("Invalid owned Bash PID")
          const stat = await Bun.file(`/proc/${text}/stat`).text()
          const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")
          if (!fields[19] || fields[0] === "Z") throw new Error("Owned Bash is not alive")
          return { pid: Number(text), starttime: fields[19] }
        })
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Effect.promise(() => Bun.write(release, "release\n"))
            yield* Deferred.succeed(controlled, undefined)
            yield* Deferred.succeed(following, undefined)
            if (!(yield* Effect.promise(() => Bun.file(ready).exists()))) return
            const pid = (yield* Effect.promise(() => Bun.file(ready).text())).trim()
            if (!/^[1-9][0-9]*$/.test(pid)) return
            yield* pollWithTimeout(
              Effect.promise(async () => (!(await Bun.file(`/proc/${pid}/stat`).exists()) ? true : undefined)),
              "owned Bash did not exit after release",
              "5 seconds",
            )
          }).pipe(Effect.orDie),
        )
        yield* llm.push(
          reply().tool("bash", {
            command: `bash -c 'printf "%s\\n" "$$" > "$1"; while [ ! -e "$2" ]; do sleep 0.05; done; printf "natural-tool-result\\n"' handoff-bash ${JSON.stringify(ready)} ${JSON.stringify(release)}`,
            workdir: dir,
            timeout: 30_000,
          }),
        )
        if (native)
          yield* llm.push(
            reply()
              .wait(deferredAsPromise(controlled))
              .tool("StructuredOutput", { value: "controlled root complete" })
              .stop(),
          )
        if (!native) yield* llm.hold("controlled root complete", deferredAsPromise(controlled))
        yield* llm.hold("following baseline complete", deferredAsPromise(following))
        const baseline = {
          providerID: native ? ProviderV2.ID.make("openai") : ref.providerID,
          modelID: ModelV2.ID.make(native ? "gpt-6.1-sol" : "sol"),
        }
        yield* prompt.queueSubmit(chat.id, {
          id: "live-bash-root",
          payload: {
            kind: "prompt",
            agent: "build",
            model: baseline,
            variant: "default",
            ...(native ? { format } : {}),
            parts: [{ type: "text", text: "run the Bash handshake" }],
          },
        })
        yield* pollWithTimeout(
          Effect.promise(async () => ((await Bun.file(ready).exists()) ? true : undefined)),
          "Bash did not publish readiness",
          "10 seconds",
        )
        const process = yield* identity
        const toolMessage = (yield* sessions.messages({ sessionID: chat.id })).find((message) =>
          message.parts.some((part) => part.type === "tool" && part.tool === "bash"),
        )
        expect(toolMessage?.parts.find((part) => part.type === "tool")?.state.status).toBe("running")
        yield* prompt.queueSubmit(chat.id, {
          id: "after-live-bash",
          payload: {
            kind: "prompt",
            agent: "build",
            model: baseline,
            variant: "default",
            parts: [{ type: "text", text: "following input keeps its baseline" }],
          },
        })
        const queued = yield* queue.get(chat.id, "after-live-bash")
        expect(queued.state).toBe("pending")
        const candidate = yield* SessionHandoff.candidate(chat.id)
        if (!candidate) throw new Error("Missing candidate while actual Bash runs")
        const original = (yield* sessions.messages({ sessionID: chat.id })).find(
          (message) => message.info.id === candidate.userMessageID,
        )
        const preference = yield* sessions.get(chat.id)
        const runtime = yield* database.db.get(
          sql`SELECT owner_lineage,owner_instance,fence,state,desired_active FROM runtime_execution WHERE session_id = ${chat.id}`,
        )
        yield* SessionHandoff.enroll(chat.id, { ...candidate, requestID: randomUUID() })
        const view = yield* SessionHandoff.execution(chat.id)
        if (!view.identity) throw new Error("Missing enrolled Bash root identity")
        const request = {
          requestID: randomUUID(),
          expected: view.identity,
          target: {
            providerID: native ? "openai" : "test",
            modelID: native ? "gpt-6.1-terra" : "luna",
            variant: native ? variant : "xhigh",
          },
        }
        const pending = yield* SessionHandoff.modelControl(chat.id, request)
        expect(pending).toMatchObject({ state: "pending", boundary: null, dispatch: "none" })
        expect(yield* SessionHandoff.modelControl(chat.id, request)).toEqual(pending)
        expect(yield* identity).toEqual(process)
        expect(yield* llm.calls).toBe(1)
        expect((yield* llm.hits)[0].body).toMatchObject({ model: baseline.modelID })
        expect((yield* llm.hits)[0].body.reasoning_effort).toBeUndefined()
        if (codex) {
          expect(codex.refreshes()).toBe(1)
          expect(codex.frames.length).toBe(1)
          expect(codex.observations).toEqual([expectedAuthObservation])
          const stored = yield* auth.get("openai")
          expect(stored?.type === "oauth" && stored.access !== "fixture-expired-access").toBe(true)
          expect(stored?.type === "oauth" && stored.refresh !== "fixture-old-refresh").toBe(true)
          expect(stored?.type === "oauth" && stored.accountId === "fixture-account").toBe(true)
          expect(stored?.type === "oauth" && stored.enterpriseUrl === "https://isolated.invalid").toBe(true)
          expect(stored?.type === "oauth" && stored.expires > Date.now()).toBe(true)
          expect(codex.frames[0].type === "response.create").toBe(websocket)
          if (!stored || stored.type !== "oauth") throw new Error("Missing fabricated refreshed OAuth state")
          yield* auth.set("openai", { ...stored, expires: 0 })
        }
        if (native) {
          expect((yield* llm.hits)[0].url.pathname).toBe("/v1/responses")
          expect((yield* llm.hits)[0].body.reasoning).toBeUndefined()
          const provider = yield* ProviderSvc.Service
          const model = yield* provider.getModel(baseline.providerID, baseline.modelID)
          expect(model.api.npm).toBe("@ai-sdk/openai")
          expect(model.capabilities.reasoning).toBe(true)
          const hooks = yield* Plugin.Service
          expect((yield* hooks.list()).some((hook) => hook.auth?.provider === "openai")).toBe(true)
        }
        expect(yield* queue.get(chat.id, "after-live-bash")).toEqual(queued)
        expect(
          yield* database.db.get(
            sql`SELECT owner_lineage,owner_instance,fence,state,desired_active FROM runtime_execution WHERE session_id = ${chat.id}`,
          ),
        ).toEqual(runtime)
        const stillRunning = (yield* sessions.messages({ sessionID: chat.id })).find(
          (message) => message.info.id === toolMessage?.info.id,
        )
        expect(stillRunning?.parts.find((part) => part.type === "tool")?.state.status).toBe("running")
        expect((yield* SessionHandoff.execution(chat.id)).boundaries).toEqual([])
        if (codex) expect(codex.refreshes()).toBe(1)
        yield* Effect.promise(() => Bun.write(release, "release\n"))
        yield* awaitWithTimeout(
          codex
            ? Effect.raceFirst(
                llm.wait(2),
                pollWithTimeout(
                  SessionHandoff.receipt(chat.id, request.requestID).pipe(
                    Effect.map((receipt) => (receipt.state === "expired" ? receipt : undefined)),
                  ),
                  "controlled OAuth dispatch neither started nor failed closed",
                ),
              )
            : llm.wait(2),
          "natural Bash boundary did not dispatch target",
          "10 seconds",
        )
        if (codex)
          expect(yield* SessionHandoff.receipt(chat.id, request.requestID)).toMatchObject({
            state: "applied",
            reason: null,
          })
        const body = (yield* llm.hits)[1].body
        expect(body).toMatchObject(
          native
            ? {
                model: "gpt-6.1-terra",
                reasoning: { effort: wireEffort, summary: "auto" },
                include: ["reasoning.encrypted_content"],
              }
            : { model: "luna", reasoning_effort: "xhigh" },
        )
        if (native) {
          expect((yield* llm.hits)[1].url.pathname).toBe("/v1/responses")
          const tools = Schema.decodeUnknownSync(
            Schema.Array(Schema.Struct({ name: Schema.String, parameters: Schema.Json })),
          )
          const initialSchema = tools((yield* llm.hits)[0].body.tools).find(
            (tool) => tool.name === "StructuredOutput",
          )?.parameters
          const controlledSchema = tools(body.tools).find((tool) => tool.name === "StructuredOutput")?.parameters
          expect(initialSchema).toEqual(schema)
          expect(controlledSchema).toEqual(initialSchema)
          expect(body.tool_choice).toBe("required")
          expect((yield* llm.hits)[0].body.tool_choice).toBe("required")
        }
        if (codex) {
          expect(codex.refreshes()).toBe(2)
          const stored = yield* auth.get("openai")
          expect(
            stored?.type === "oauth" && stored.expires > Date.now() && stored.accountId === "fixture-account",
          ).toBe(true)
          expect(codex.frames.length).toBe(2)
          expect(codex.observations).toEqual([expectedAuthObservation, expectedAuthObservation])
          expect(codex.frames[1]).toMatchObject({ model: "gpt-6.1-terra", reasoning: { effort: wireEffort } })
          expect(codex.frames[1].type === "response.create").toBe(websocket)
        }
        expect(JSON.stringify(body)).toContain("natural-tool-result")
        const completed = (yield* sessions.messages({ sessionID: chat.id }))
          .find((message) => message.info.id === toolMessage?.info.id)
          ?.parts.find((part) => part.type === "tool")
        expect(completed?.state.status).toBe("completed")
        if (!completed || completed.state.status !== "completed") throw new Error("Bash did not complete naturally")
        expect(completed.state.output).toContain("natural-tool-result")
        expect(completed.state.metadata?.interrupted).not.toBe(true)
        const applied = yield* SessionHandoff.receipt(chat.id, request.requestID)
        expect(applied).toMatchObject({
          state: "applied",
          dispatch: "started_or_unknown",
          boundary: { sequence: 1, firstOrdinaryAssistantMessageID: expect.any(String) },
        })
        const proof = yield* SessionHandoff.execution(chat.id)
        expect(proof.boundaries).toMatchObject([{ sequence: 1, selection: request.target }])
        expect(proof.assistants.at(-1)).toMatchObject({
          selection: request.target,
          epochSequence: 1,
          selectionEvidence: "normalized_dispatch",
          dispatch: "started_or_unknown",
        })
        expect(
          (yield* sessions.messages({ sessionID: chat.id })).find(
            (message) => message.info.id === candidate.userMessageID,
          ),
        ).toEqual(original)
        expect(yield* queue.get(chat.id, "after-live-bash")).toEqual(queued)
        yield* Deferred.succeed(controlled, undefined)
        yield* awaitWithTimeout(llm.wait(3), "following queued input did not start", "10 seconds")
        expect((yield* llm.hits)[2].body.model).toBe(baseline.modelID)
        expect((yield* llm.hits)[2].body.reasoning_effort).toBeUndefined()
        if (codex) {
          expect(codex.frames.length).toBe(3)
          expect(codex.observations).toEqual([
            expectedAuthObservation,
            expectedAuthObservation,
            expectedAuthObservation,
          ])
          expect(codex.frames[2]).toMatchObject({ model: "gpt-6.1-sol" })
          expect(codex.frames[2].reasoning).toBeUndefined()
          expect(codex.refreshes()).toBe(2)
          expect(
            codex.frames.every(
              (frame) =>
                !JSON.stringify(frame).includes("fixture-expired-access") &&
                !JSON.stringify(frame).includes("fixture-old-refresh") &&
                !JSON.stringify(frame).includes("fixture-refreshed-access") &&
                !JSON.stringify(frame).includes("fixture-refreshed-refresh") &&
                !JSON.stringify(frame).includes("fixture-account"),
            ),
          ).toBe(true)
        }
        if (native) {
          const reasoning = Schema.decodeUnknownSync(
            Schema.Struct({ reasoning: Schema.optional(Schema.Struct({ effort: Schema.optional(Schema.String) })) }),
          )
          expect(reasoning((yield* llm.hits)[2].body).reasoning?.effort).toEqual(
            reasoning((yield* llm.hits)[0].body).reasoning?.effort,
          )
          expect((yield* llm.hits)[2].body.tool_choice).not.toBe("required")
          expect((yield* llm.hits)[2].body.reasoning).toBeUndefined()
          const completedRoot = (yield* sessions.messages({ sessionID: chat.id })).findLast(
            (message) => message.info.role === "assistant" && message.info.parentID === candidate.userMessageID,
          )
          expect(completedRoot?.info.role === "assistant" && completedRoot.info.structured).toEqual({
            value: "controlled root complete",
          })
        }
        const delivered = yield* queue.get(chat.id, "after-live-bash")
        expect(delivered).toMatchObject({ state: "delivered", payload: queued.payload })
        const next = (yield* sessions.messages({ sessionID: chat.id })).find(
          (message) => message.info.id === delivered.messageID,
        )
        expect(next?.info.role === "user" && next.info.model).toEqual({ ...baseline, variant: "default" })
        expect(
          next?.parts.some((part) => part.type === "text" && part.text === "following input keeps its baseline"),
        ).toBe(true)
        const unchanged = yield* sessions.get(chat.id)
        expect({ agent: unchanged.agent, model: unchanged.model, permission: unchanged.permission }).toEqual({
          agent: preference.agent,
          model: preference.model,
          permission: preference.permission,
        })
        const historical = yield* SessionHandoff.execution(chat.id, {
          queueID: candidate.queueID,
          userMessageID: candidate.userMessageID,
        })
        expect(historical.boundaries).toHaveLength(1)
        expect(historical.isCurrent).toBe(false)
        yield* Deferred.succeed(following, undefined)
        yield* pollWithTimeout(
          database.db
            .get<{ state: string }>(sql`SELECT state FROM runtime_execution WHERE session_id = ${chat.id}`)
            .pipe(Effect.map((row) => (row?.state === "completed" ? true : undefined))),
          "following root did not finish",
        )
        expect(yield* llm.calls).toBe(3)
      }),
  )
}

for (const enrolled of [false, true]) {
  for (const mode of ["failed", "denied", "denied-stop", "denied-continue"]) {
    const denied = mode !== "failed"
    const continues = !denied || mode === "denied-continue"
    const stopFinish = mode !== "denied"
    testEffect(makeOwnedRuntime()).instance(
      `handoff ${enrolled ? "enrolled" : "unenrolled"} ${!denied ? "failed local tool continues" : continues ? "permission denial configured continuation" : `permission denial stops ${stopFinish ? "stop" : "tool-calls"}`}`,
      () =>
        Effect.gen(function* () {
          const { llm, dir } = yield* useServerConfig((url) => ({
            ...composerConfig(url),
            snapshot: false,
            ...(denied ? { agent: { build: { permission: { read: "ask" } } } } : {}),
            ...(mode === "denied-continue" ? { experimental: { continue_loop_on_deny: true } } : {}),
          }))
          const { prompt, sessions, chat } = yield* boot()
          const database = yield* Database.Service
          const toolTurn = yield* Deferred.make<void>()
          const continuation = yield* Deferred.make<void>()
          yield* Effect.gen(function* () {
            const response = reply()
              .wait(deferredAsPromise(toolTurn))
              .tool("read", { filePath: path.join(dir, "missing-tool-input.txt") })
            yield* llm.push(stopFinish ? response.stop() : response)
            yield* llm.hold("handled actual tool error", deferredAsPromise(continuation))
            yield* prompt.queueSubmit(chat.id, {
              id: "failed-tool-root",
              payload: {
                kind: "prompt",
                agent: "build",
                model: { providerID: ref.providerID, modelID: ModelV2.ID.make("sol") },
                variant: "xhigh",
                parts: [{ type: "text", text: "read missing-tool-input.txt" }],
              },
            })
            yield* awaitWithTimeout(llm.wait(1), "failed tool fixture did not reach provider", "5 seconds")
            yield* pollWithTimeout(
              sessions
                .messages({ sessionID: chat.id })
                .pipe(
                  Effect.map((messages) =>
                    messages.some(
                      (message) =>
                        message.info.role === "assistant" && message.parts.some((part) => part.type === "step-start"),
                    )
                      ? true
                      : undefined,
                  ),
                ),
              "held tool turn did not persist its step boundary",
            )
            const candidate = yield* SessionHandoff.candidate(chat.id)
            if (!candidate) throw new Error("Missing candidate before tool failure")
            const original = (yield* sessions.messages({ sessionID: chat.id })).find(
              (message) => message.info.id === candidate.userMessageID,
            )
            const preference = (yield* sessions.get(chat.id)).model
            if (enrolled) {
              yield* SessionHandoff.enroll(chat.id, { ...candidate, requestID: randomUUID() })
              const view = yield* SessionHandoffControl.execution(database, chat.id, dir).pipe(Effect.orDie)
              if (!view?.identity) throw new Error("Missing enrolled identity")
              yield* SessionHandoffControl.admit(database, chat.id, dir, {
                requestID: "failed-tool-control",
                expected: view.identity,
                target: { providerID: "test", modelID: "luna", variant: "high" },
              }).pipe(Effect.orDie)
            }
            const settled = pollWithTimeout(
              database.db
                .get<{ state: string }>(sql`SELECT state FROM runtime_execution WHERE session_id = ${chat.id}`)
                .pipe(Effect.map((row) => (row?.state === "completed" ? true : undefined))),
              "failed tool root did not finish",
            )
            yield* Deferred.succeed(toolTurn, undefined)
            if (denied) {
              const permission = yield* Permission.Service
              const request = yield* pollWithTimeout(
                permission
                  .list()
                  .pipe(Effect.map((requests) => requests.find((request) => request.permission === "read"))),
                "read permission was not requested",
              )
              yield* permission.reply({ requestID: request.id, reply: "reject" })
            }
            yield* awaitWithTimeout(Effect.raceFirst(llm.wait(2), settled), "failed tool did not settle", "10 seconds")
            const messages = yield* sessions.messages({ sessionID: chat.id })
            const assistant = messages.find((message) => message.info.role === "assistant")
            const tool = assistant?.parts.find((part) => part.type === "tool")
            expect(assistant?.info.role === "assistant" && assistant.info.finish).toBe(
              stopFinish ? "stop" : "tool-calls",
            )
            expect(tool?.state.status).toBe("error")
            if (!tool || tool.state.status !== "error") throw new Error("Missing actual read failure")
            expect(tool.state.metadata?.interrupted).not.toBe(true)
            expect(yield* llm.calls).toBe(continues ? 2 : 1)
            if (continues) {
              if (!denied) expect(tool.state.error).toContain("File not found")
              const body = (yield* llm.hits)[1].body
              expect(JSON.stringify(body)).toContain(tool.state.error)
              expect(body.model).toBe(enrolled ? "luna" : "sol")
              expect(body.reasoning_effort).toBe(enrolled ? "high" : "xhigh")
            }
            if (enrolled) {
              expect(
                yield* SessionHandoffStore.receipt(database, chat.id, "failed-tool-control").pipe(Effect.orDie),
              ).toMatchObject(
                !continues
                  ? { state: "expired", reason: "terminal_action", boundary: null, dispatch: "none" }
                  : {
                      state: "applied",
                      dispatch: "started_or_unknown",
                      boundary: { sequence: 1, firstOrdinaryAssistantMessageID: expect.any(String) },
                    },
              )
              if (!continues)
                expect(
                  (yield* SessionHandoffStore.lookup(database, {
                    sessionID: chat.id,
                    queueID: candidate.queueID,
                    userMessageID: candidate.userMessageID,
                  }).pipe(Effect.orDie))?.boundaries,
                ).toEqual([])
            }
            const persisted = messages.find((message) => message.info.id === candidate.userMessageID)
            expect(persisted?.info.role === "user" && persisted.info.model).toEqual(
              original?.info.role === "user" && original.info.model,
            )
            expect((yield* sessions.get(chat.id)).model).toEqual(preference)
            yield* Deferred.succeed(continuation, undefined)
            yield* settled
          }).pipe(
            Effect.ensuring(
              Effect.all([Deferred.succeed(toolTurn, undefined), Deferred.succeed(continuation, undefined)]),
            ),
          )
        }),
    )
  }
}

for (const mode of ["ordinary", "default", "baseline-default", "compaction", "unsupported"]) {
  const compact = mode === "compaction"
  const target = {
    providerID: "test",
    modelID: mode === "baseline-default" ? "sol" : "luna",
    variant: mode === "default" || mode === "baseline-default" ? "default" : "high",
  }
  const conflictingOptions =
    mode === "unsupported"
      ? Layer.succeed(
          Plugin.Service,
          Plugin.Service.of({
            trigger: (name, input, output) =>
              Effect.sync(() => {
                if (
                  name === "chat.params" &&
                  Schema.is(Schema.Struct({ model: Schema.Struct({ id: Schema.Literal("luna") }) }))(input) &&
                  Schema.is(Schema.Struct({ options: Schema.Record(Schema.String, Schema.Unknown) }))(output)
                )
                  Object.assign(output.options, { reasoningEffort: "low" })
                return output
              }),
            list: () => Effect.succeed([]),
            init: () => Effect.void,
          }),
        )
      : undefined
  testEffect(makeOwnedRuntime(false, undefined, undefined, false, conflictingOptions)).instance(
    `handoff model control applies after a real tool turn ${mode}`,
    () =>
      Effect.gen(function* () {
        const { llm, dir } = yield* useServerConfig((url) => ({
          ...composerConfig(url),
          agent: { compaction: { model: "test/sol", variant: "xhigh" } },
        }))
        const database = yield* Database.Service
        const { prompt, sessions, chat } = yield* boot()
        const originalModel = { providerID: ref.providerID, modelID: ModelV2.ID.make("sol") }
        const release = yield* Deferred.make<void>()
        const rootTurn = yield* Deferred.make<void>()
        const done = yield* Deferred.make<void>()
        yield* Effect.gen(function* () {
          yield* Effect.promise(() => Bun.write(path.join(dir, "control.txt"), "fixture"))
          yield* llm.hold("initial", deferredAsPromise(release))
          yield* llm.push(
            reply()
              .wait(deferredAsPromise(rootTurn))
              .tool("read", { filePath: path.join(dir, "control.txt") }),
          )
          if (compact) yield* llm.text("compacted summary")
          yield* llm.hold("controlled result", deferredAsPromise(done))
          const running = yield* prompt
            .prompt({
              sessionID: chat.id,
              agent: "build",
              model: originalModel,
              variant: "xhigh",
              parts: [{ type: "text", text: "initial" }],
            })
            .pipe(Effect.forkChild)
          yield* awaitWithTimeout(
            Effect.raceFirst(llm.wait(1), Fiber.join(running)),
            "initial control fixture did not reach provider",
            "5 seconds",
          )
          yield* prompt.queueSubmit(chat.id, {
            id: "controlled-root",
            payload: {
              kind: "prompt",
              agent: "build",
              model: originalModel,
              variant: "xhigh",
              system: "original system",
              parts: [{ type: "text", text: "read control.txt" }],
            },
          })
          yield* Deferred.succeed(release, undefined)
          yield* awaitWithTimeout(llm.wait(2), "queue control fixture did not reach provider", "5 seconds")
          const candidate = yield* SessionHandoff.candidate(chat.id)
          if (!candidate) throw new Error("Missing candidate")
          yield* SessionHandoff.enroll(chat.id, { ...candidate, requestID: randomUUID() })
          const view = yield* SessionHandoffControl.execution(database, chat.id, dir).pipe(Effect.orDie)
          if (!view?.identity) throw new Error("Missing identity")
          const original = (yield* sessions.messages({ sessionID: chat.id })).find(
            (item) => item.info.id === candidate.userMessageID,
          )
          const fallback = (yield* sessions.get(chat.id)).model
          yield* SessionHandoffControl.admit(database, chat.id, dir, {
            requestID: "control-test",
            expected: view.identity,
            target,
          }).pipe(Effect.orDie)
          if (compact) {
            const compaction = yield* SessionCompaction.Service
            yield* compaction.create({
              sessionID: chat.id,
              agent: "build",
              model: originalModel,
              auto: true,
              sourceUserMessageID: MessageID.make(candidate.userMessageID),
            })
          }
          yield* Deferred.succeed(rootTurn, undefined)
          if (mode === "unsupported") {
            yield* awaitWithTimeout(Fiber.join(running), "unsupported dispatch did not stop", "10 seconds")
            expect(yield* llm.calls).toBe(2)
            expect(
              yield* SessionHandoffStore.receipt(database, chat.id, "control-test").pipe(Effect.orDie),
            ).toMatchObject({ state: "expired", reason: "unsupported_dispatch", dispatch: "none" })
            const rejected = yield* SessionHandoffControl.execution(database, chat.id, dir).pipe(Effect.orDie)
            expect(rejected?.assistants.at(-1)).toMatchObject({
              epochSequence: 1,
              selectionEvidence: "persisted_message",
              dispatch: "none",
            })
            return
          }
          yield* awaitWithTimeout(
            Effect.raceFirst(llm.wait(compact ? 4 : 3), Fiber.join(running)),
            "controlled continuation did not reach provider",
            "10 seconds",
          )
          yield* Effect.gen(function* () {
            const hits = yield* llm.hits
            expect(hits[compact ? 3 : 2].body.model).toBe(target.modelID)
            expect(hits[compact ? 3 : 2].body.reasoning_effort).toBe(target.variant === "default" ? undefined : "high")
            const proof = yield* SessionHandoffStore.lookup(database, {
              sessionID: chat.id,
              queueID: candidate.queueID,
              userMessageID: candidate.userMessageID,
            }).pipe(Effect.orDie)
            expect(proof?.boundaries).toMatchObject([{ sequence: 1, selection: target }])
            expect(proof?.assistants.at(-1)).toMatchObject({
              epochSequence: 1,
              selectionEvidence: "normalized_dispatch",
              dispatch: "started_or_unknown",
              selection: target,
            })
            if (compact) {
              expect(hits[2].body.model).toBe("sol")
              expect(hits[2].body.reasoning_effort).toBe("xhigh")
              expect(proof?.summaries).toMatchObject([
                {
                  epochSequence: 1,
                  configuredCompactionSelection: { modelID: "sol", variant: "xhigh" },
                  dispatchSelection: { modelID: "sol", variant: "xhigh" },
                  selectionEvidence: "normalized_dispatch",
                },
              ])
              const internal = (yield* sessions.messages({ sessionID: chat.id })).filter((message) =>
                message.parts.some(
                  (part) => part.type === "compaction" || (part.type === "text" && part.metadata?.compaction_continue),
                ),
              )
              expect(internal).toHaveLength(2)
              expect(
                internal.every(
                  (message) =>
                    message.info.role === "user" &&
                    message.info.model.modelID === "sol" &&
                    message.info.model.variant === "xhigh",
                ),
              ).toBe(true)
            }
            expect(
              (yield* sessions.messages({ sessionID: chat.id })).find(
                (item) => item.info.id === candidate.userMessageID,
              ),
            ).toEqual(original)
            expect((yield* sessions.get(chat.id)).model).toEqual(fallback)
          }).pipe(Effect.ensuring(Deferred.succeed(done, undefined)))
          yield* Fiber.join(running)
        }).pipe(
          Effect.ensuring(
            Effect.all([
              Deferred.succeed(release, undefined),
              Deferred.succeed(rootTurn, undefined),
              Deferred.succeed(done, undefined),
            ]),
          ),
        )
      }),
  )
}

testEffect(makeOwnedRuntime()).instance(
  "handoff enrollment binds an actual queue delivery and closes at terminal output",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const { prompt, chat } = yield* boot()
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      yield* llm.hold("initial result", deferredAsPromise(first))
      yield* llm.hold("queued result", deferredAsPromise(second))
      const running = yield* prompt
        .prompt({ sessionID: chat.id, agent: "build", model: ref, parts: [{ type: "text", text: "initial" }] })
        .pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect(yield* SessionHandoff.candidate(chat.id)).toBeNull()
      yield* prompt.queueSubmit(chat.id, { id: "enroll-root", payload: queuedPrompt("enrolled input") })
      yield* Deferred.succeed(first, undefined)
      yield* llm.wait(2)
      const candidate = yield* SessionHandoff.candidate(chat.id)
      expect(candidate).toMatchObject({ queueID: "enroll-root", userMessageID: "msg_queue_enroll-root" })
      if (!candidate) throw new Error("Missing live candidate")
      const request = { requestID: randomUUID(), ...candidate }
      const receipt = yield* SessionHandoff.enroll(chat.id, request)
      expect(receipt.state).toBe("enrolled")
      yield* Deferred.succeed(second, undefined)
      yield* Fiber.join(running)
      expect(yield* SessionHandoff.candidate(chat.id)).toBeNull()
      expect(yield* SessionHandoff.enroll(chat.id, request)).toEqual(receipt)
    }),
)

testEffect(makeOwnedRuntime(false, undefined, undefined, false, undefined, undefined, true)).instance(
  "handoff leaves reused unenrolled background Tasks deliverable while invalidating an unprovable candidate",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const { prompt, sessions, chat } = yield* boot()
      const database = yield* Database.Service
      const root = (hit: { body: Record<string, unknown> }) => JSON.stringify(hit.body).includes("reuse root system")
      yield* llm.pushMatch(
        root,
        reply().tool("task", {
          description: "original child",
          prompt: "first child input",
          subagent_type: "general",
        }),
      )
      yield* llm.pushMatch((hit) => !root(hit), reply().text("first child answer").stop())
      yield* llm.pushMatch(root, reply().text("first root answer").stop())
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        system: "reuse root system",
        parts: [{ type: "text", text: "first root input" }],
      })
      const child = (yield* sessions.children(chat.id))[0]
      if (!child) throw new Error("Missing foreground Task child")
      const original = yield* sessions.get(child.id)
      const releaseChild = yield* Deferred.make<void>()
      const releaseParent = yield* Deferred.make<void>()
      yield* Effect.gen(function* () {
        yield* llm.pushMatch(
          root,
          reply().tool("task", {
            description: "reuse child",
            prompt: "second child input",
            subagent_type: "general",
            task_id: child.id,
            background: true,
          }),
        )
        yield* llm.pushMatch(
          (hit) => !root(hit),
          reply().wait(deferredAsPromise(releaseChild)).text("reused child answer").stop(),
        )
        yield* llm.pushMatch(root, reply().wait(deferredAsPromise(releaseParent)).text("second root answer").stop())
        yield* llm.pushMatch(root, reply().text("notification consumed").stop())
        yield* prompt.queueSubmit(chat.id, {
          id: "reuse-queue",
          payload: {
            kind: "prompt",
            agent: "build",
            model: ref,
            system: "reuse root system",
            parts: [{ type: "text", text: "reuse child" }],
          },
        })
        yield* awaitWithTimeout(llm.wait(6), "reused background child did not start", "10 seconds")
        expect(yield* SessionHandoff.candidate(chat.id)).not.toBeNull()
        yield* Deferred.succeed(releaseChild, undefined)
        yield* pollWithTimeout(
          sessions
            .messages({ sessionID: chat.id })
            .pipe(
              Effect.map((messages) =>
                messages.find((message) => message.info.id === `msg_task_notification_${child.id}`),
              ),
            ),
          "reused child notification was not delivered",
        )
        expect(yield* SessionHandoff.candidate(chat.id)).toBeNull()
        expect(
          yield* database.db.get(sql`SELECT 1 FROM session_handoff_notification WHERE session_id = ${chat.id}`),
        ).toBeUndefined()
        expect((yield* sessions.get(child.id)).metadata).toEqual(original.metadata)
        expect((yield* sessions.get(child.id)).permission).toEqual(original.permission)
        expect(
          (yield* sessions.messages({ sessionID: child.id })).filter((message) => message.info.role === "user"),
        ).toHaveLength(2)
      }).pipe(
        Effect.ensuring(
          Effect.all([Deferred.succeed(releaseChild, undefined), Deferred.succeed(releaseParent, undefined)]),
        ),
      )
      yield* prompt.cancel(chat.id)
    }),
)

for (const scenario of ["in_action", "later", "terminal_pending_control", "applied_control"]) {
  const terminalFirst = scenario === "later"
  const controlled = scenario === "terminal_pending_control"
  const applied = scenario === "applied_control"
  testEffect(makeOwnedRuntime(false, undefined, undefined, false, undefined, undefined, true)).instance(
    `handoff verified live Task notification ${scenario}`,
    () =>
      Effect.gen(function* () {
        const { llm, dir } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          provider: {
            test: {
              ...providerCfg(url).provider.test,
              models: {
                "test-model": {
                  ...cfg.provider.test.models["test-model"],
                  variants: { high: { reasoningEffort: "high" } },
                },
              },
            },
          },
        }))
        const { prompt, sessions, chat } = yield* boot()
        const database = yield* Database.Service
        const childRelease = yield* Deferred.make<void>()
        const parentRelease = yield* Deferred.make<void>()
        const taskRelease = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(childRelease, undefined))
        yield* Effect.addFinalizer(() => Deferred.succeed(parentRelease, undefined))
        yield* Effect.gen(function* () {
          const root = (hit: { body: Record<string, unknown> }) =>
            JSON.stringify(hit.body).includes("handoff root system")
          yield* llm.pushMatch(
            root,
            (applied ? reply().wait(deferredAsPromise(taskRelease)) : reply()).tool("task", {
              description: "notification fixture",
              prompt: "child fixture",
              subagent_type: "general",
              background: true,
            }),
          )
          yield* llm.pushMatch(
            (hit) => !root(hit),
            reply().wait(deferredAsPromise(childRelease)).text("actual child result").stop(),
          )
          yield* llm.pushMatch(
            root,
            reply().wait(deferredAsPromise(parentRelease)).tool("StructuredOutput", { value: "first" }).stop(),
          )
          yield* llm.pushMatch(root, reply().tool("StructuredOutput", { value: "notification consumed" }).stop())
          yield* prompt.queueSubmit(chat.id, {
            id: `notification-${terminalFirst}`,
            payload: {
              kind: "prompt",
              agent: "build",
              model: ref,
              parts: [{ type: "text", text: "root fixture" }],
              system: "handoff root system",
              tools: { bash: false },
              format: new SessionV1.OutputFormatJsonSchema({
                type: "json_schema",
                retryCount: 0,
                schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
              }),
            },
          })
          const admitted = applied
            ? yield* Effect.gen(function* () {
                yield* llm.wait(1)
                const candidate = yield* SessionHandoff.candidate(chat.id)
                if (!candidate) throw new Error("Missing pre-Task enrollment candidate")
                yield* SessionHandoff.enroll(chat.id, { ...candidate, requestID: randomUUID() })
                const view = yield* SessionHandoffControl.execution(database, chat.id, dir).pipe(Effect.orDie)
                if (!view?.identity) throw new Error("Missing pre-Task identity")
                yield* SessionHandoffControl.admit(database, chat.id, dir, {
                  requestID: "notification-applied",
                  expected: view.identity,
                  target: { providerID: "test", modelID: "test-model", variant: "high" },
                }).pipe(Effect.orDie)
                yield* Deferred.succeed(taskRelease, undefined)
                return candidate
              })
            : undefined
          const ready = yield* llm.wait(3).pipe(Effect.timeout("10 seconds"), Effect.exit)
          if (Exit.isFailure(ready))
            throw new Error(
              `Task fixture did not reach three provider calls: ${JSON.stringify({ hits: yield* llm.hits, transcript: yield* sessions.messages({ sessionID: chat.id }) })}`,
            )
          const before = admitted ?? (yield* SessionHandoff.candidate(chat.id))
          if (!before) throw new Error("Missing active root with a normal Task child")
          if (!applied) yield* SessionHandoff.enroll(chat.id, { ...before, requestID: randomUUID() })
          if (controlled) {
            const view = yield* SessionHandoffControl.execution(database, chat.id, dir).pipe(Effect.orDie)
            if (!view?.identity) throw new Error("Missing enrolled identity")
            yield* SessionHandoffControl.admit(database, chat.id, dir, {
              requestID: "notification-control",
              expected: view.identity,
              target: { providerID: "test", modelID: "test-model", variant: "high" },
            }).pipe(Effect.orDie)
          }
          const child = (yield* sessions.children(chat.id))[0]
          if (!child) throw new Error("Missing actual Task child")
          const originalChild = yield* sessions.get(child.id)
          if (!terminalFirst)
            yield* sessions.setAgentModel({
              sessionID: chat.id,
              agent: "plan",
              model: { providerID: ref.providerID, id: ref.modelID, variant: "default" },
              time: Date.now(),
            })
          if (terminalFirst) {
            yield* Deferred.succeed(parentRelease, undefined)
            yield* pollWithTimeout(
              database.db.get<{ state: string }>(
                sql`SELECT state FROM session_handoff_root WHERE session_id = ${chat.id} AND state = 'terminal'`,
              ),
              "root did not terminalize",
            )
          }
          yield* Deferred.succeed(childRelease, undefined)
          const notification = yield* pollWithTimeout(
            database.db.get<{ classification: string; user_message_id: string }>(
              sql`SELECT classification, user_message_id FROM session_handoff_notification WHERE session_id = ${chat.id}`,
            ),
            "notification was not classified",
          )
          expect(notification.classification).toBe(terminalFirst ? "later" : "in_action")
          if (!terminalFirst) yield* Deferred.succeed(parentRelease, undefined)
          yield* pollWithTimeout(
            sessions
              .messages({ sessionID: chat.id })
              .pipe(
                Effect.map((messages) =>
                  messages.findLast(
                    (message) =>
                      message.info.role === "assistant" &&
                      message.info.parentID === `msg_task_notification_${child.id}` &&
                      message.info.time.completed,
                  ),
                ),
              ),
            "notification continuation did not finish",
          )
          const transcript = yield* sessions.messages({ sessionID: chat.id })
          const user = transcript.find((message) => message.info.id === `msg_task_notification_${child.id}`)
          expect(user?.info.role === "user" && user.info.format).toBeUndefined()
          expect(user?.info.role === "user" && user.info.system).toBeUndefined()
          expect(user?.parts.some((part) => part.type === "text" && part.metadata?.opencode_queue)).toBe(false)
          const continuation = transcript.findLast((message) => message.info.role === "assistant")
          if (!terminalFirst) {
            expect(user?.info.role === "user" && user.info.agent).toBe("plan")
            expect(continuation?.info.role === "assistant" && continuation.info.agent).toBe("build")
            expect(continuation?.info.role === "assistant" && continuation.info.structured).toEqual({
              value: "notification consumed",
            })
            const history = yield* SessionHandoffStore.lookup(database, {
              sessionID: chat.id,
              queueID: before.queueID,
              userMessageID: before.userMessageID,
            })
            expect(history?.assistants.find((record) => record.messageID === continuation?.info.id)).toMatchObject({
              parentUserMessageID: `msg_task_notification_${child.id}`,
              authorizationUserMessageID: before.userMessageID,
              epochSequence: applied ? 1 : 0,
            })
            const body = (yield* llm.hits).at(-1)?.body
            expect(JSON.stringify(body)).toContain("handoff root system")
            expect(JSON.stringify(body?.tools)).not.toContain('"name":"bash"')
            expect(body?.tool_choice).toBe("required")
            if (controlled) {
              expect(
                yield* SessionHandoffStore.receipt(database, chat.id, "notification-control").pipe(Effect.orDie),
              ).toMatchObject({ state: "expired", reason: "terminal_action", boundary: null })
              expect(history?.boundaries).toEqual([])
              expect(body?.reasoning_effort).not.toBe("high")
            }
            if (applied) {
              expect(body?.reasoning_effort).toBe("high")
              expect(
                (yield* llm.hits).filter((hit) => !root(hit)).every((hit) => hit.body.reasoning_effort !== "high"),
              ).toBe(true)
              expect(history?.boundaries).toHaveLength(1)
              expect(
                yield* SessionHandoffStore.receipt(database, chat.id, "notification-applied").pipe(Effect.orDie),
              ).toMatchObject({ state: "applied", dispatch: "started_or_unknown" })
            }
          }
          if (terminalFirst) expect((yield* llm.hits).at(-1)?.body.tool_choice).not.toBe("required")
          expect((yield* sessions.get(child.id)).metadata).toEqual(originalChild.metadata)
          expect((yield* sessions.get(child.id)).permission).toEqual(originalChild.permission)
          expect(
            (yield* sessions.messages({ sessionID: child.id })).filter((message) => message.info.role === "user"),
          ).toHaveLength(1)
        }).pipe(
          Effect.ensuring(
            Effect.all([
              Deferred.succeed(childRelease, undefined),
              Deferred.succeed(parentRelease, undefined),
              Deferred.succeed(taskRelease, undefined),
            ]),
          ),
        )
      }),
  )
}

for (const scenario of ["rejected preparation", "unverified notification"] as const) {
  testEffect(makeOwnedRuntime()).instance(
    `handoff lifecycle handles ${scenario} without trusting notification flags`,
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig(providerCfg)
        const { prompt, sessions, chat } = yield* boot()
        const release = yield* Deferred.make<void>()
        yield* llm.hold("queued result", deferredAsPromise(release))
        yield* prompt.queueSubmit(chat.id, { id: `review-${scenario}`, payload: queuedPrompt("root") })
        yield* llm.wait(1)
        const before = yield* SessionHandoff.candidate(chat.id)
        expect(before).not.toBeNull()
        if (!before) throw new Error("Missing queue root")
        if (scenario === "rejected preparation") {
          const rejected = yield* prompt
            .prompt({
              sessionID: chat.id,
              agent: "missing-agent",
              model: ref,
              noReply: true,
              parts: [{ type: "text", text: "invalid" }],
            })
            .pipe(Effect.exit)
          expect(Exit.isFailure(rejected)).toBe(true)
          expect(yield* SessionHandoff.candidate(chat.id)).toEqual(before)
        }
        if (scenario === "unverified notification") {
          yield* SessionHandoff.enroll(chat.id, { requestID: randomUUID(), ...before })
          const database = yield* Database.Service
          const child = yield* sessions.create({ parentID: chat.id })
          const rejected = yield* prompt
            .prompt(
              {
                sessionID: chat.id,
                agent: "build",
                model: ref,
                noReply: true,
                parts: [{ type: "text", text: "old action result" }],
              },
              { notification: true, parentCallID: "prior-action" },
            )
            .pipe(Effect.exit)
          expect(Exit.isFailure(rejected)).toBe(true)
          expect(
            yield* database.db.get(
              sql`SELECT state FROM session_handoff_root WHERE session_id = ${chat.id} AND queue_id = ${before.queueID}`,
            ),
          ).toEqual({ state: "active" })
          expect((yield* sessions.get(child.id)).parentID).toBe(chat.id)
        }
        yield* prompt.cancel(chat.id)
        yield* Deferred.succeed(release, undefined)
      }),
  )
}

for (const denied of [false, true]) {
  const persisted = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const instruction = Layer.effect(
    Instruction.Service,
    Effect.gen(function* () {
      const base = yield* Instruction.Service
      let clears = 0
      return Instruction.Service.of({
        ...base,
        clear: (messageID) =>
          base.clear(messageID).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                if (++clears !== 2) return
                yield* Deferred.succeed(persisted, undefined)
                yield* Deferred.await(release)
              }),
            ),
          ),
      })
    }),
  ).pipe(Layer.provide(LayerNode.compile(Instruction.node, [[RuntimeFlags.node, runtimeFlags]])))
  testEffect(makeOwnedRuntime(false, undefined, undefined, false, undefined, instruction)).instance(
    `handoff recognizes real ${denied ? "denied tool-call stop" : "local tool stop continuation"}`,
    () =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          ...(denied ? { agent: { build: { permission: { read: "ask" } } } } : {}),
        }))
        const { prompt, chat } = yield* boot()
        const instance = yield* TestInstance
        yield* Effect.promise(() => Bun.write(path.join(instance.directory, "handoff-input.txt"), "fixture"))
        const response = reply().tool("read", { filePath: path.join(instance.directory, "handoff-input.txt") })
        yield* llm.push(denied ? response : response.stop())
        if (!denied) yield* llm.text("continued")
        yield* prompt.queueSubmit(chat.id, { id: `tool-${denied}`, payload: queuedPrompt("read fixture") })
        if (denied) {
          const permission = yield* Permission.Service
          const request = yield* pollWithTimeout(
            permission.list().pipe(Effect.map((requests) => requests.find((request) => request.permission === "read"))),
            "read permission was not requested",
          )
          yield* permission.reply({ requestID: request.id, reply: "reject" })
        }
        yield* Deferred.await(persisted).pipe(Effect.timeout("10 seconds"))
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const assistant = (yield* sessions.messages({ sessionID: chat.id })).findLast(
            (message) => message.info.role === "assistant",
          )
          expect(assistant?.info.role === "assistant" && assistant.info.finish).toBe(denied ? "tool-calls" : "stop")
          expect(assistant?.parts.find((part) => part.type === "tool")?.state.status).toBe(
            denied ? "error" : "completed",
          )
          const candidate = yield* SessionHandoff.candidate(chat.id)
          if (denied) expect(candidate).toBeNull()
          if (!denied) expect(candidate).toMatchObject({ queueID: "tool-false" })
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        yield* Deferred.succeed(release, undefined)
        yield* prompt.loop({ sessionID: chat.id })
        expect(yield* llm.calls).toBe(denied ? 1 : 2)
      }),
  )
}

const reviewPrepEntered = Deferred.makeUnsafe<void>()
const reviewPrepRelease = Deferred.makeUnsafe<void>()
testEffect(
  makeOwnedRuntime(
    false,
    undefined,
    undefined,
    false,
    Layer.succeed(
      Plugin.Service,
      Plugin.Service.of({
        trigger: (name, _input, output) =>
          name === "chat.message" && JSON.stringify(output).includes("review paused preparation")
            ? Deferred.succeed(reviewPrepEntered, undefined).pipe(
                Effect.andThen(Deferred.await(reviewPrepRelease)),
                Effect.as(output),
              )
            : Effect.succeed(output),
        init: () => Effect.void,
        list: () => Effect.succeed([]),
      }),
    ),
  ),
).instance("handoff cannot enroll queue B while prompt A is preparing or after A resumes its save", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const first = yield* Deferred.make<void>()
    const second = yield* Deferred.make<void>()
    yield* llm.hold("first queue", deferredAsPromise(first))
    yield* llm.hold("queue B", deferredAsPromise(second))
    yield* Effect.gen(function* () {
      yield* prompt.queueSubmit(chat.id, { id: "review-first", payload: queuedPrompt("initial") })
      yield* llm.wait(1)
      const initial = yield* SessionHandoff.candidate(chat.id)
      if (!initial) throw new Error("Missing initial root")
      const preparing = yield* prompt
        .prompt({
          sessionID: chat.id,
          model: ref,
          noReply: true,
          parts: [{ type: "text", text: "review paused preparation" }],
        })
        .pipe(Effect.forkChild)
      yield* Deferred.await(reviewPrepEntered).pipe(Effect.timeout("10 seconds"))
      yield* prompt.queueSubmit(chat.id, { id: "review-B", payload: queuedPrompt("B") })
      yield* Deferred.succeed(first, undefined)
      yield* llm.wait(2)
      const database = yield* Database.Service
      expect(
        yield* database.db.get(
          sql`SELECT state FROM session_handoff_root WHERE session_id = ${chat.id} AND queue_id = 'review-B'`,
        ),
      ).toEqual({ state: "active" })
      expect(yield* SessionHandoff.candidate(chat.id)).toBeNull()
      expect(
        yield* SessionHandoff.enroll(chat.id, {
          ...initial,
          queueID: "review-B",
          userMessageID: "msg_queue_review-B",
          requestID: randomUUID(),
        }).pipe(Effect.flip),
      ).toMatchObject({ code: "ambiguous_history" })
      yield* Deferred.succeed(reviewPrepRelease, undefined)
      yield* Fiber.join(preparing)
      expect(
        yield* database.db.get(
          sql`SELECT state FROM session_handoff_root WHERE session_id = ${chat.id} AND queue_id = 'review-B'`,
        ),
      ).toEqual({ state: "competing" })
      expect(yield* SessionHandoff.candidate(chat.id)).toBeNull()
      yield* prompt.cancel(chat.id)
    }).pipe(
      Effect.ensuring(
        Effect.all([
          Deferred.succeed(first, undefined),
          Deferred.succeed(second, undefined),
          Deferred.succeed(reviewPrepRelease, undefined),
        ]),
      ),
    )
  }),
)

competingHandoffRuntime.instance("handoff enrollment is fenced before a competing prompt plugin runs", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    const first = yield* Deferred.make<void>()
    const second = yield* Deferred.make<void>()
    yield* llm.hold("initial result", deferredAsPromise(first))
    yield* llm.hold("queued result", deferredAsPromise(second))
    const running = yield* prompt
      .prompt({ sessionID: chat.id, agent: "build", model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, { id: "competing-enroll-root", payload: queuedPrompt("enrolled input") })
    yield* Deferred.succeed(first, undefined)
    yield* llm.wait(2)
    const candidate = yield* SessionHandoff.candidate(chat.id)
    expect(candidate).not.toBeNull()
    if (!candidate) throw new Error("Missing live candidate")
    // Ordinary Task children, including racing creation, do not invalidate this root.
    const child = yield* sessions.create({ parentID: chat.id })
    expect(child.parentID).toBe(chat.id)
    expect(yield* SessionHandoff.candidate(chat.id)).toEqual(candidate)
    const competing = yield* prompt
      .prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        noReply: true,
        parts: [{ type: "text", text: "blocked competing input" }],
      })
      .pipe(Effect.forkChild)
    yield* Deferred.await(competingHandoffEntered).pipe(Effect.timeout("5 seconds"))
    expect(yield* SessionHandoff.candidate(chat.id)).toBeNull()
    expect(
      yield* SessionHandoff.enroll(chat.id, { requestID: randomUUID(), ...candidate }).pipe(Effect.flip),
    ).toMatchObject({ code: "ambiguous_history" })
    expect(
      (yield* sessions.messages({ sessionID: chat.id })).filter((message) => message.info.role === "user"),
    ).toHaveLength(2)
    yield* Deferred.succeed(competingHandoffRelease, undefined)
    yield* Fiber.join(competing)
    yield* prompt.cancel(chat.id)
    yield* Deferred.succeed(second, undefined)
    yield* Fiber.join(running)
  }),
)

it.instance("native queue waits for success and drains only one input at a time", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const first = yield* Deferred.make<void>()
    const second = yield* Deferred.make<void>()
    yield* llm.hold("initial result", deferredAsPromise(first))
    yield* llm.hold("first queued result", deferredAsPromise(second))
    yield* llm.text("second queued result")
    const running = yield* prompt
      .prompt({ sessionID: chat.id, agent: "build", model: ref, parts: [{ type: "text", text: "initial input" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, { id: "queue-one", payload: queuedPrompt("queued-one") })
    yield* prompt.queueSubmit(chat.id, { id: "queue-two", payload: queuedPrompt("queued-two") })
    expect(
      (yield* sessions.messages({ sessionID: chat.id })).filter((message) => message.info.role === "user"),
    ).toHaveLength(1)
    expect((yield* queue.list(chat.id)).items.map((item) => item.state)).toEqual(["pending", "pending"])
    yield* Deferred.succeed(first, undefined)
    yield* llm.wait(2)
    expect((yield* queue.get(chat.id, "queue-one")).state).toBe("delivered")
    expect((yield* queue.get(chat.id, "queue-one")).messageID).toBe(MessageID.make("msg_queue_queue-one"))
    expect((yield* queue.get(chat.id, "queue-two")).state).toBe("pending")
    expect(JSON.stringify((yield* llm.hits)[1].body)).not.toContain("queued-two")
    yield* Deferred.succeed(second, undefined)
    yield* Fiber.join(running)
    expect(yield* llm.calls).toBe(3)
    expect((yield* queue.list(chat.id)).items).toEqual([])
  }),
)

it.instance("native queue idle admission respects pause and front ordering", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const paused = yield* queue.list(chat.id)
    yield* prompt.queueUpdate(chat.id, { revision: paused.revision, mutation: { action: "pause", paused: true } })
    yield* prompt.queueSubmit(chat.id, { id: "back", payload: queuedPrompt("back-input") })
    yield* prompt.queueSubmit(chat.id, { id: "front", front: true, payload: queuedPrompt("front-input") })
    expect(yield* llm.calls).toBe(0)
    yield* llm.text("front-result")
    yield* llm.text("back-result")
    yield* prompt.queueResume(chat.id)
    yield* llm.wait(2)
    const hits = yield* llm.hits
    expect(JSON.stringify(hits[0].body)).toContain("front-input")
    expect(JSON.stringify(hits[0].body)).not.toContain("back-input")
    expect(JSON.stringify(hits[1].body)).toContain("back-input")
    yield* prompt.loop({ sessionID: chat.id })
    expect((yield* queue.list(chat.id)).items).toEqual([])
  }),
)

it.instance("native queue steer reorder changes provider history and the selected parent", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const ready = yield* Deferred.make<void>()
    yield* llm.hold("initial result", deferredAsPromise(ready))
    yield* llm.text("steered result")
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    const one = yield* prompt.prompt({
      sessionID: chat.id,
      noReply: true,
      parts: [{ type: "text", text: "steer-one" }],
    })
    const two = yield* prompt.prompt({
      sessionID: chat.id,
      noReply: true,
      parts: [{ type: "text", text: "steer-two" }],
    })
    const active = (yield* sessions.messages({ sessionID: chat.id })).find(
      (message) => message.info.role === "assistant",
    )
    if (!active) throw new Error("missing active assistant")
    // A steer can persist after the snapshot but before its assistant is created.
    yield* sessions.updateMessage({ ...one.info, time: { created: active.info.time.created - 1 } })
    const pending = yield* queue.list(chat.id)
    expect(pending.items.map((item) => item.messageID)).toEqual([one.info.id, two.info.id])
    yield* prompt.queueUpdate(chat.id, {
      revision: pending.revision,
      mutation: { action: "reorder", delivery: "steer", ids: [two.info.id, one.info.id] },
    })
    yield* Deferred.succeed(ready, undefined)
    const result = yield* Fiber.join(running)
    const body = JSON.stringify((yield* llm.hits)[1].body)
    expect(body.indexOf("initial result")).toBeLessThan(body.indexOf("steer-two"))
    expect(body.indexOf("steer-two")).toBeLessThan(body.indexOf("steer-one"))
    expect(result.info.role === "assistant" && result.info.parentID).toBe(one.info.id)
    yield* prompt.loop({ sessionID: chat.id })
    expect(yield* llm.calls).toBe(2)
    const consumed = yield* prompt
      .queueUpdate(chat.id, {
        revision: (yield* queue.list(chat.id)).revision,
        mutation: { action: "convert", id: one.info.id, delivery: "queue" },
      })
      .pipe(Effect.exit)
    expect(Exit.isFailure(consumed)).toBe(true)
  }),
)

it.instance("native queue conversion removes the steer bubble before the next boundary", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const ready = yield* Deferred.make<void>()
    yield* llm.hold("initial result", deferredAsPromise(ready))
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    const steer = yield* prompt.prompt({
      sessionID: chat.id,
      noReply: true,
      parts: [{ type: "text", text: "not-yet" }],
    })
    yield* prompt.queueUpdate(chat.id, {
      revision: (yield* queue.list(chat.id)).revision,
      mutation: { action: "convert", id: steer.info.id, delivery: "queue" },
    })
    expect(
      (yield* sessions.messages({ sessionID: chat.id })).some((message) => message.info.id === steer.info.id),
    ).toBe(false)
    yield* prompt.queueUpdate(chat.id, {
      revision: (yield* queue.list(chat.id)).revision,
      mutation: { action: "pause", paused: true },
    })
    yield* Deferred.succeed(ready, undefined)
    yield* Fiber.join(running)
    expect(yield* llm.calls).toBe(1)
    expect((yield* queue.get(chat.id, steer.info.id)).state).toBe("pending")
  }),
)

for (const delivery of ["queue", "steer"] as const) {
  it.instance(`native queue dispatch as ${delivery} preserves explicit Default after the running turn`, () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig((url) => ({
        ...composerConfig(url),
        agent: { build: { model: "test/luna", variant: "high" } },
      }))
      const { prompt, sessions, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      const luna = { providerID: ref.providerID, modelID: ModelV2.ID.make("luna") }
      const ready = yield* Deferred.make<void>()
      yield* llm.hold("initial result", deferredAsPromise(ready))
      yield* llm.text("follow-up result")
      const running = yield* prompt
        .prompt({ sessionID: chat.id, agent: "build", model: luna, parts: [{ type: "text", text: "initial" }] })
        .pipe(Effect.forkChild)
      yield* llm.wait(1)
      const pending = yield* prompt.queueSubmit(chat.id, {
        id: "followup",
        payload: {
          ...queuedPrompt("follow-up input"),
          model: luna,
          variant: "default",
          selection: { variant: "default" },
        },
      })
      if (delivery === "steer") {
        const paused = yield* prompt.queueUpdate(chat.id, {
          revision: pending.revision,
          mutation: { action: "pause", paused: true },
        })
        yield* prompt.queueUpdate(chat.id, {
          revision: paused.revision,
          mutation: { action: "convert", id: "followup", delivery },
        })
      }
      const parentID = MessageID.make("msg_queue_followup")
      expect((yield* sessions.messages({ sessionID: chat.id })).some((message) => message.info.id === parentID)).toBe(
        delivery === "steer",
      )
      expect(yield* llm.calls).toBe(1)
      yield* Deferred.succeed(ready, undefined)
      yield* Fiber.join(running)
      const requests = yield* llm.inputs
      expect(requests.map((body) => [body.model, body.reasoning_effort])).toEqual([
        ["luna", "high"],
        ["luna", undefined],
      ])
      expect(JSON.stringify(requests[1].messages)).toContain("follow-up input")
      expect(yield* queue.get(chat.id, "followup")).toMatchObject({ state: "delivered", delivery, messageID: parentID })
      expect((yield* sessions.messages({ sessionID: chat.id })).map((msg) => msg.info)).toContainEqual(
        expect.objectContaining({ role: "assistant", parentID, ...luna, variant: "default", finish: "stop" }),
      )
    }),
  )
}

it.instance("native queue wakes retain pending steering when a paused enqueue replaces a shell advisory", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const state = yield* SessionRunState.Service
    const seeded = yield* seed(chat.id, { finish: "stop" })
    const release = yield* Deferred.make<void>()
    const ready = yield* Deferred.make<void>()
    const shell = yield* state
      .startShell(
        chat.id,
        Effect.succeed({ info: seeded.assistant, parts: [] }),
        Deferred.succeed(ready, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({ info: seeded.assistant, parts: [] }),
        ),
      )
      .pipe(Effect.forkChild)
    yield* Deferred.await(ready)
    yield* prompt.queueUpdate(chat.id, { revision: 0, mutation: { action: "pause", paused: true } })
    yield* prompt.queueSubmit(chat.id, { id: "steering-wake", payload: queuedPrompt("must steer") })
    yield* prompt.queueUpdate(chat.id, {
      revision: (yield* queue.list(chat.id)).revision,
      mutation: { action: "convert", id: "steering-wake", delivery: "steer" },
    })
    yield* prompt.queueSubmit(chat.id, { id: "paused-wake", payload: queuedPrompt("must wait") })
    yield* llm.text("steered after shell")
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(shell)
    yield* llm.wait(1)
    yield* prompt.loop({ sessionID: chat.id })
    expect(JSON.stringify((yield* llm.hits)[0].body)).toContain("must steer")
    expect(JSON.stringify((yield* llm.hits)[0].body)).not.toContain("must wait")
    expect((yield* queue.get(chat.id, "steering-wake")).state).toBe("delivered")
    expect((yield* queue.get(chat.id, "paused-wake")).state).toBe("pending")
  }),
)

it.instance("native queue requeued legacy steers preserve resolved parts without expanding attachments twice", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const original = yield* prompt.prompt({
      sessionID: chat.id,
      model: ref,
      agent: "build",
      variant: "default",
      noReply: true,
      parts: [
        { type: "file", mime: "text/plain", filename: "inline.txt", url: "data:text/plain;base64,YXR0YWNobWVudA==" },
      ],
    })
    const entry = yield* queue.get(chat.id, original.info.id)
    expect(entry.payload.agent).toBe("build")
    expect(entry.payload.model).toEqual(ref)
    expect(entry.payload.variant).toBe("default")
    expect(entry.payload.kind === "prompt" && entry.payload.parts.length).toBe(original.parts.length)
    yield* prompt.queueUpdate(chat.id, {
      revision: (yield* queue.list(chat.id)).revision,
      mutation: { action: "convert", id: original.info.id, delivery: "queue" },
    })
    yield* llm.text("attachment result")
    yield* prompt.queueResume(chat.id)
    yield* llm.wait(1)
    yield* prompt.loop({ sessionID: chat.id })
    const replayed = (yield* sessions.messages({ sessionID: chat.id })).find((message) => message.info.role === "user")
    expect(replayed?.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual(
      original.parts.filter((part) => part.type === "text").map((part) => part.text),
    )
    expect(replayed?.info.role === "user" && replayed.info.model.variant).toBe("default")
  }),
)

it.instance("native queue concurrent flushes coalesce at a successful boundary", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const ready = yield* Deferred.make<void>()
    yield* llm.hold("initial result", deferredAsPromise(ready))
    yield* llm.text("first flushed result")
    yield* llm.text("second flushed result")
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, { id: "flush-one", payload: queuedPrompt("flush-one-input") })
    yield* prompt.queueSubmit(chat.id, { id: "flush-two", payload: queuedPrompt("flush-two-input") })
    yield* prompt.queueUpdate(chat.id, {
      revision: (yield* queue.list(chat.id)).revision,
      mutation: { action: "pause", paused: true },
    })
    yield* Effect.all([prompt.queueFlush(chat.id), prompt.queueFlush(chat.id)], { concurrency: "unbounded" })
    yield* Deferred.succeed(ready, undefined)
    yield* Fiber.join(running)
    expect(yield* llm.calls).toBe(3)
    expect((yield* queue.get(chat.id, "flush-two")).state).toBe("delivered")
  }),
)

it.instance("native queue cancellation blocks pending inputs until explicit resume", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    yield* llm.hang
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, { id: "cancel-one", payload: queuedPrompt("cancel-one-input") })
    yield* prompt.cancel(chat.id)
    yield* Fiber.join(running)
    yield* prompt.queueSubmit(chat.id, { id: "cancel-two", payload: queuedPrompt("cancel-two-input") })
    const blocked = yield* queue.list(chat.id)
    expect(blocked.blocked).toBe(true)
    expect(blocked.items.map((item) => item.state)).toEqual(["pending", "pending"])
    expect(yield* llm.calls).toBe(1)
    yield* llm.text("resumed-one")
    yield* llm.text("resumed-two")
    const resumed = yield* prompt.queueUpdate(chat.id, {
      revision: blocked.revision,
      mutation: { action: "pause", paused: false },
    })
    expect(resumed.blocked).toBe(false)
    yield* llm.wait(3)
    yield* prompt.loop({ sessionID: chat.id })
    expect((yield* queue.list(chat.id)).items).toEqual([])
  }),
)

it.instance("native queue provider errors discard an in-flight explicit flush", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const ready = yield* Deferred.make<void>()
    yield* llm.push(reply().wait(deferredAsPromise(ready)).contentFilter())
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, { id: "after-error", payload: queuedPrompt("after-error-input") })
    yield* prompt.queueFlush(chat.id)
    yield* Deferred.succeed(ready, undefined)
    yield* Fiber.join(running)
    const status = yield* SessionStatus.Service
    yield* pollWithTimeout(
      status.get(chat.id).pipe(Effect.map((value) => (value.type === "idle" ? true : undefined))),
      "error completion left queue advisory active",
    )
    expect(yield* llm.calls).toBe(1)
    expect((yield* queue.get(chat.id, "after-error")).state).toBe("pending")
  }),
)

noLLMServer.instance(
  "native queue recovery blocks pending inputs without replaying them",
  () =>
    Effect.gen(function* () {
      const { prompt, sessions, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      const seeded = yield* seed(chat.id, { finish: "stop" })
      yield* sessions.updateMessage({ ...seeded.assistant, time: { ...seeded.assistant.time, completed: Date.now() } })
      yield* queue.enqueue(chat.id, { id: "after-recovery", payload: queuedPrompt("after-recovery-input") })
      yield* prompt.recover(chat.id)
      const snapshot = yield* queue.list(chat.id)
      expect(snapshot.blocked).toBe(true)
      expect(snapshot.items.map((item) => item.state)).toEqual(["pending"])
    }),
  { config: cfg },
)

it.instance("native queue idle flush serializes its snapshot past later front insertions", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    yield* prompt.queueUpdate(chat.id, { revision: 0, mutation: { action: "pause", paused: true } })
    yield* prompt.queueSubmit(chat.id, { id: "idle-one", payload: queuedPrompt("idle-one-input") })
    yield* prompt.queueSubmit(chat.id, { id: "idle-two", payload: queuedPrompt("idle-two-input") })
    const release = yield* Deferred.make<void>()
    yield* llm.hold("idle result", deferredAsPromise(release))
    yield* llm.text("second flushed result")
    yield* prompt.queueFlush(chat.id)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, { id: "idle-three", front: true, payload: queuedPrompt("later-input") })
    yield* prompt.queueFlush(chat.id)
    yield* Deferred.succeed(release, undefined)
    yield* prompt.loop({ sessionID: chat.id })
    expect(yield* llm.calls).toBe(2)
    expect((yield* queue.get(chat.id, "idle-two")).state).toBe("delivered")
    expect((yield* queue.get(chat.id, "idle-three")).state).toBe("pending")
    const hits = yield* llm.hits
    expect(JSON.stringify(hits[1].body)).toContain("idle-two-input")
    expect(JSON.stringify(hits[1].body)).not.toContain("later-input")
  }),
)

it.instance("native queue an empty flush does not bypass pause for a later submission", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    yield* prompt.queueUpdate(chat.id, { revision: 0, mutation: { action: "pause", paused: true } })
    yield* prompt.queueFlush(chat.id)
    const snapshot = yield* prompt.queueSubmit(chat.id, {
      id: "after-empty-flush",
      payload: queuedPrompt("still paused"),
    })
    expect(snapshot.items.map((item) => item.state)).toEqual(["pending"])
    expect(yield* llm.calls).toBe(0)
  }),
)

it.instance("native queue explicit flush stops its remaining snapshot after a provider error", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    yield* prompt.queueUpdate(chat.id, { revision: 0, mutation: { action: "pause", paused: true } })
    yield* prompt.queueSubmit(chat.id, { id: "flush-error", payload: queuedPrompt("first input") })
    yield* prompt.queueSubmit(chat.id, { id: "flush-after-error", payload: queuedPrompt("must remain pending") })
    yield* llm.push(reply().contentFilter())
    yield* prompt.queueFlush(chat.id)
    yield* llm.wait(1)
    const status = yield* SessionStatus.Service
    yield* pollWithTimeout(
      status.get(chat.id).pipe(Effect.map((value) => (value.type === "idle" ? true : undefined))),
      "failed flush did not finish",
    )
    expect(yield* llm.calls).toBe(1)
    expect((yield* queue.get(chat.id, "flush-after-error")).state).toBe("pending")
    expect((yield* queue.list(chat.id)).blocked).toBe(true)
  }),
)

it.instance("native queue commands materialize inside the runner without recursive admission", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      command: { queued: { template: "queued command $ARGUMENTS" } },
    }))
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    yield* llm.text("command result")
    yield* prompt.queueSubmit(chat.id, {
      id: "command-entry",
      payload: { kind: "command", agent: "build", model: ref, command: "queued", arguments: "example" },
    })
    yield* llm.wait(1)
    yield* prompt.loop({ sessionID: chat.id })
    expect(JSON.stringify((yield* llm.hits)[0].body)).toContain("queued command example")
    const messages = yield* sessions.messages({ sessionID: chat.id })
    expect(messages.filter((message) => message.info.role === "user").map((message) => message.info.id)).toEqual([
      MessageID.make("msg_queue_command-entry"),
    ])
    expect((yield* queue.get(chat.id, "command-entry")).state).toBe("delivered")
    expect(yield* llm.calls).toBe(1)
  }),
)

retryCommandRuntime.instance("command hands off its lease before prompt admission when retry starts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      command: { probe: { template: "hello" } },
    }))
    const { prompt, chat } = yield* boot()
    yield* llm.text("result")
    const result = yield* awaitWithTimeout(
      prompt.command({ sessionID: chat.id, command: "probe", arguments: "" }),
      "command deadlocked during retry",
      "5 seconds",
    )
    expect(result.info.role).toBe("assistant")
  }),
)

unix("pending command conversions defer interpolation until an irreversible claim", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const file = path.join(directory, "converted-command-side-effect")
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      command: { once: { template: `resolved !\`printf 'once\\n' >> '${file}'; printf command-output\`` } },
    }))
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const release = yield* Deferred.make<void>()
    yield* llm.hold("initial result", deferredAsPromise(release))
    yield* llm.text("command result")
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, {
      id: "roundtrip-command",
      payload: { kind: "command", agent: "build", model: ref, command: "once", arguments: "" },
    })
    for (const delivery of ["steer", "queue", "steer"] as const) {
      yield* prompt.queueUpdate(chat.id, {
        revision: (yield* queue.list(chat.id)).revision,
        mutation: { action: "convert", id: "roundtrip-command", delivery },
      })
      expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
    }
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(running)
    expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("once\n")
    expect((yield* queue.get(chat.id, "roundtrip-command")).state).toBe("delivered")
    const body = JSON.stringify((yield* llm.hits)[1].body)
    expect(body).toContain("resolved command-output")
    expect(body).not.toContain("/once")
    const messages = yield* sessions.messages({ sessionID: chat.id })
    expect(messages.filter((message) => message.info.id === "msg_queue_roundtrip-command")).toHaveLength(1)
    expect(yield* llm.calls).toBe(2)
  }),
)

unix("cancelling a queued command terminates its interpolation process before returning", () =>
  withSh(() =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const pid = path.join(directory, "interpolation-pid")
      const gate = path.join(directory, "interpolation-release")
      const sideEffect = path.join(directory, "interpolation-side-effect")
      const { llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        command: {
          waiting: {
            template: `!\`printf '%s' $$ > '${pid}'; while [ ! -f '${gate}' ]; do sleep 0.01; done; touch '${sideEffect}'\``,
          },
        },
      }))
      const { prompt, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      yield* prompt.queueSubmit(chat.id, {
        id: "cancel-interpolation",
        payload: { kind: "command", agent: "build", model: ref, command: "waiting", arguments: "" },
      })
      yield* pollWithTimeout(
        Effect.promise(() => Bun.file(pid).exists()).pipe(Effect.map((exists) => (exists ? true : undefined))),
        "queued interpolation did not start",
      )
      const processID = Number(yield* Effect.promise(() => Bun.file(pid).text()))
      yield* awaitWithTimeout(prompt.cancel(chat.id), "cancellation did not terminate interpolation")
      expect(Exit.isFailure(yield* Effect.sync(() => process.kill(processID, 0)).pipe(Effect.exit))).toBe(true)
      yield* writeText(gate, "release")
      expect(yield* Effect.promise(() => Bun.file(sideEffect).exists())).toBe(false)
      expect((yield* queue.list(chat.id)).blocked).toBe(true)
      expect(yield* llm.calls).toBe(0)
    }),
  ),
)

withFailingShellPlugin.instance(
  "a failed shell discards queued flush authorization",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      const snapshot = yield* queue.list(chat.id)
      yield* prompt.queueUpdate(chat.id, { revision: snapshot.revision, mutation: { action: "pause", paused: true } })
      yield* prompt.queueSubmit(chat.id, { id: "before-shell-failure", payload: queuedPrompt("A") })
      const shell = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", model: ref, command: "echo shell" })
        .pipe(Effect.exit, Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(shellEnvStarted), "shell did not reach environment hook")
      yield* prompt.queueFlush(chat.id)
      yield* Deferred.succeed(shellEnvFailed, undefined)
      expect(Exit.isFailure(yield* Fiber.join(shell))).toBe(true)
      yield* prompt.queueSubmit(chat.id, { id: "after-shell-failure", payload: queuedPrompt("B") })
      const after = yield* queue.list(chat.id)
      expect(after.paused).toBe(true)
      expect(after.blocked).toBe(true)
      expect(after.items.map((entry) => entry.state)).toEqual(["pending", "pending"])
    }),
  { config: cfg },
)

unix("native queue shells persist delivery before executing and do not replay exact submissions", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const file = path.join(dir, "queue-side-effect")
    const submit = {
      id: "shell-entry",
      payload: { kind: "shell" as const, agent: "build", model: ref, command: `printf 'once\\n' >> '${file}'` },
    }
    yield* llm.text("shell result")
    yield* prompt.queueSubmit(chat.id, submit)
    yield* llm.wait(1)
    yield* prompt.loop({ sessionID: chat.id })
    yield* prompt.queueSubmit(chat.id, submit)
    expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("once\n")
    expect((yield* queue.get(chat.id, submit.id)).state).toBe("delivered")
    expect(
      (yield* sessions.messages({ sessionID: chat.id })).some((message) => message.info.id === "msg_queue_shell-entry"),
    ).toBe(true)
    expect(yield* llm.calls).toBe(1)
  }),
)

unix("native queue converted shell steers execute only at the runner boundary", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const file = path.join(dir, "converted-shell-side-effect")
    const release = yield* Deferred.make<void>()
    yield* llm.hold("initial result", deferredAsPromise(release))
    yield* llm.text("converted shell result")
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, {
      id: "converted-shell",
      payload: { kind: "shell", agent: "build", model: ref, command: `printf 'once\\n' >> '${file}'` },
    })
    yield* prompt.queueUpdate(chat.id, {
      revision: (yield* queue.list(chat.id)).revision,
      mutation: { action: "convert", id: "converted-shell", delivery: "steer" },
    })
    expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(running)
    expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("once\n")
    expect(
      (yield* sessions.messages({ sessionID: chat.id })).filter((message) => message.info.role === "user"),
    ).toHaveLength(2)
    expect((yield* queue.get(chat.id, "converted-shell")).state).toBe("delivered")
  }),
)

noLLMServer.instance(
  "native queue recovery does not start an unconsumed shell steer",
  () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const { prompt, sessions, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      const database = yield* Database.Service
      const seeded = yield* seed(chat.id, { finish: "stop" })
      yield* sessions.updateMessage({ ...seeded.assistant, time: { ...seeded.assistant.time, completed: Date.now() } })
      const file = path.join(directory, "never-started-shell")
      const snapshot = yield* queue.enqueue(chat.id, {
        id: "recovered-shell",
        payload: { kind: "shell", agent: "build", model: ref, command: `touch '${file}'` },
      })
      yield* database.db.transaction(
        () =>
          Effect.gen(function* () {
            yield* queue.update(chat.id, {
              revision: snapshot.revision,
              mutation: { action: "convert", id: "recovered-shell", delivery: "steer" },
            })
            const bubble = yield* user(chat.id, "unconsumed shell")
            yield* queue.attachSteer(chat.id, "recovered-shell", bubble.id)
          }),
        { behavior: "immediate" },
      )
      yield* prompt.recover(chat.id)
      expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
      expect((yield* queue.get(chat.id, "recovered-shell")).state).toBe("pending")
      expect((yield* queue.list(chat.id)).blocked).toBe(true)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "recovery excludes an unresolved claimed command instead of replaying its template or sending its source",
  () =>
    Effect.gen(function* () {
      const { prompt, sessions, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      const seeded = yield* seed(chat.id, { finish: "stop" })
      yield* sessions.updateMessage({ ...seeded.assistant, time: { ...seeded.assistant.time, completed: Date.now() } })
      const snapshot = yield* queue.enqueue(chat.id, {
        id: "uncertain-command",
        payload: { kind: "command", agent: "build", model: ref, command: "must-not-resolve", arguments: "" },
      })
      yield* queue.update(chat.id, {
        revision: snapshot.revision,
        mutation: { action: "convert", id: "uncertain-command", delivery: "steer" },
      })
      const bubble = yield* user(chat.id, "/must-not-resolve")
      yield* queue.attachSteer(chat.id, "uncertain-command", bubble.id)
      expect((yield* queue.claimSteers(chat.id, [bubble.id]))[0].state).toBe("claimed")
      yield* prompt.recover(chat.id)
      expect((yield* queue.get(chat.id, "uncertain-command")).state).toBe("claimed")
      expect((yield* queue.list(chat.id)).blocked).toBe(true)
    }),
  { config: cfg },
)

it.instance("native queue compaction creates a stable transcript boundary and drains the next input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const seeded = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updateMessage({ ...seeded.assistant, time: { ...seeded.assistant.time, completed: Date.now() } })
    yield* queue.enqueue(chat.id, { id: "compact-entry", payload: { kind: "compact", agent: "build", model: ref } })
    yield* queue.enqueue(chat.id, { id: "after-compact", payload: queuedPrompt("after-compact-input") })
    yield* llm.text("compacted summary")
    yield* llm.text("after compaction result")
    yield* prompt.queueResume(chat.id)
    yield* llm.wait(2)
    yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })
    expect(
      messages
        .find((message) => message.info.id === "msg_queue_compact-entry")
        ?.parts.some((part) => part.type === "compaction"),
    ).toBe(true)
    expect((yield* queue.get(chat.id, "compact-entry")).state).toBe("delivered")
    expect((yield* queue.get(chat.id, "after-compact")).state).toBe("delivered")
  }),
)

archivingRuntime.instance("native queue releases admission when a session is archived before its claim", () =>
  Effect.gen(function* () {
    const { prompt, chat } = yield* boot()
    const runtime = yield* RuntimeLifecycle.Service
    const state = yield* SessionRunState.Service
    const database = yield* Database.Service
    yield* prompt.queueSubmit(chat.id, { id: "archive-race", payload: queuedPrompt("not delivered") }).pipe(Effect.exit)
    expect((yield* runtime.status()).active).toBe(0)
    yield* state.assertNotBusy(chat.id)
    expect(
      yield* database.db.get<{ state: string }>(sql`SELECT state FROM runtime_execution WHERE session_id = ${chat.id}`),
    ).toMatchObject({ state: "completed" })
    yield* runtime.request("shutdown")
    yield* awaitWithTimeout(runtime.awaitDrain, "leaked queue admission prevented graceful drain")
  }),
)

ownedRuntime.instance("native queue automatic admission cannot revive a cancelled runtime", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, sessions, chat } = yield* boot()
    const runtime = yield* RuntimeLifecycle.Service
    const queue = yield* SessionQueue.Service
    yield* runtime.admit({ sessionID: chat.id, directory: chat.directory })
    yield* runtime.cancel(chat.id)
    yield* runtime.finishCancel(chat.id)
    yield* runtime.release(chat.id)
    yield* prompt.queueSubmit(chat.id, { id: "runtime-cancelled", payload: queuedPrompt("runtime-cancelled-input") })
    expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([])
    expect((yield* queue.get(chat.id, "runtime-cancelled")).state).toBe("pending")
    expect((yield* queue.list(chat.id)).blocked).toBe(true)
    expect(yield* llm.calls).toBe(0)
    yield* llm.text("explicitly resumed")
    yield* prompt.queueResume(chat.id)
    yield* llm.wait(1)
    yield* prompt.loop({ sessionID: chat.id })
    expect((yield* queue.get(chat.id, "runtime-cancelled")).state).toBe("delivered")
  }),
)

ownedRuntime.instance("native queue admission never performs manual recovery", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const database = yield* Database.Service
    const runtime = yield* RuntimeLifecycle.Service
    const queue = yield* SessionQueue.Service
    yield* runtime.admit({ sessionID: chat.id, directory: chat.directory })
    yield* runtime.release(chat.id)
    yield* database.db.run(sql`UPDATE runtime_execution SET state = 'recovery_needed' WHERE session_id = ${chat.id}`)
    yield* prompt.queueSubmit(chat.id, { id: "runtime-recovery", payload: queuedPrompt("runtime-recovery-input") })
    yield* prompt.queueResume(chat.id)
    expect((yield* queue.get(chat.id, "runtime-recovery")).state).toBe("pending")
    expect((yield* queue.list(chat.id)).blocked).toBe(true)
    expect(yield* llm.calls).toBe(0)
  }),
)

ownedRuntime.instance("native queue shutdown checkpoints leave queued inputs pending", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const runtime = yield* RuntimeLifecycle.Service
    const queue = yield* SessionQueue.Service
    const release = yield* Deferred.make<void>()
    yield* llm.hold("last result", deferredAsPromise(release))
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, { id: "during-shutdown", payload: queuedPrompt("during-shutdown-input") })
    yield* runtime.request("shutdown")
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(running)
    expect((yield* queue.get(chat.id, "during-shutdown")).state).toBe("pending")
    expect(yield* llm.calls).toBe(1)
  }),
)

ownedRuntime.instance("native queue lost ownership cannot claim the next input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const database = yield* Database.Service
    const queue = yield* SessionQueue.Service
    const release = yield* Deferred.make<void>()
    yield* llm.hold("last owned result", deferredAsPromise(release))
    const running = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "initial" }] })
      .pipe(Effect.exit, Effect.forkChild)
    yield* llm.wait(1)
    yield* prompt.queueSubmit(chat.id, { id: "after-fence", payload: queuedPrompt("after-fence-input") })
    yield* database.db.run(sql`UPDATE runtime_execution SET fence = fence + 1 WHERE session_id = ${chat.id}`)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(running)
    expect((yield* queue.get(chat.id, "after-fence")).state).toBe("pending")
    expect(yield* llm.calls).toBe(1)
  }),
)

noLLMServer.instance(
  "native queue registration failure rolls back the ordinary prompt bubble",
  () =>
    Effect.gen(function* () {
      const { prompt, sessions, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      const id = MessageID.make("msg_registration-conflict")
      yield* queue.enqueue(chat.id, { id, payload: queuedPrompt("reserved") })
      const result = yield* prompt
        .prompt({
          sessionID: chat.id,
          messageID: id,
          model: ref,
          noReply: true,
          parts: [{ type: "text", text: "must roll back" }],
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([])
      expect((yield* queue.get(chat.id, id)).delivery).toBe("queue")
    }),
  { config: cfg },
)

noLLMServer.instance(
  "native queue delivery cannot overwrite a colliding legacy message ID",
  () =>
    Effect.gen(function* () {
      const { prompt, sessions, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      const existing = yield* user(chat.id, "preserve this message")
      yield* sessions.updateMessage({ ...existing, id: MessageID.make("msg_queue_collision") })
      yield* sessions.updatePart({
        id: PartID.ascending(),
        sessionID: chat.id,
        messageID: MessageID.make("msg_queue_collision"),
        type: "text",
        text: "original collision content",
      })
      yield* prompt.queueSubmit(chat.id, { id: "collision", payload: queuedPrompt("must not overwrite") })
      yield* pollWithTimeout(
        queue.list(chat.id).pipe(Effect.map((snapshot) => (snapshot.blocked ? true : undefined))),
        "colliding delivery did not block",
      )
      const preserved = (yield* sessions.messages({ sessionID: chat.id })).find(
        (message) => message.info.id === "msg_queue_collision",
      )
      expect(preserved?.parts.filter((part) => part.type === "text").map((part) => part.text)).toEqual([
        "original collision content",
      ])
      expect((yield* queue.get(chat.id, "collision")).state).toBe("uncertain")
    }),
  { config: cfg },
)

noLLMServer.instance(
  "stale queue conversions do not change session agent or model defaults",
  () =>
    Effect.gen(function* () {
      const { prompt, sessions, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      yield* sessions.setAgentModel({
        sessionID: chat.id,
        agent: "build",
        model: { providerID: ref.providerID, id: ref.modelID },
        time: Date.now(),
      })
      const before = yield* sessions.get(chat.id)
      const snapshot = yield* queue.enqueue(chat.id, {
        id: "stale-conversion",
        payload: { ...queuedPrompt("stale"), agent: "plan", variant: "different" },
      })
      yield* queue.update(chat.id, { revision: snapshot.revision, mutation: { action: "pause", paused: true } })
      const result = yield* prompt
        .queueUpdate(chat.id, {
          revision: snapshot.revision,
          mutation: { action: "convert", id: "stale-conversion", delivery: "steer" },
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      const after = yield* sessions.get(chat.id)
      expect(after.agent).toBe(before.agent)
      expect(after.model).toEqual(before.model)
      expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([])
    }),
  { config: cfg },
)

noLLMServer.instance(
  "native queue conversion and attachment roll back together when resolution fails",
  () =>
    Effect.gen(function* () {
      const { prompt, sessions, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      const snapshot = yield* queue.enqueue(chat.id, {
        id: "invalid-conversion",
        payload: { ...queuedPrompt("invalid"), agent: "missing-agent" },
      })
      const result = yield* prompt
        .queueUpdate(chat.id, {
          revision: snapshot.revision,
          mutation: { action: "convert", id: "invalid-conversion", delivery: "steer" },
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* queue.list(chat.id)).toEqual(snapshot)
      expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([])
    }),
  { config: cfg },
)

withCallbackPlugin.instance(
  "queue conversion resolves database-calling message hooks outside its writer transaction",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const { prompt, sessions, chat } = yield* boot()
      const queue = yield* SessionQueue.Service
      const database = yield* Database.Service
      // A temporary table also verifies the callback shares this exact connection.
      yield* database.db.run(sql`CREATE TEMP TABLE queue_callback_probe (value INTEGER)`)
      yield* database.db.run(sql`INSERT INTO queue_callback_probe VALUES (1)`)
      yield* Effect.addFinalizer(() => database.db.run(sql`DROP TABLE queue_callback_probe`).pipe(Effect.orDie))
      yield* llm.text("converted")
      const snapshot = yield* queue.enqueue(chat.id, { id: "callback", payload: queuedPrompt("callback prompt") })
      yield* awaitWithTimeout(
        prompt.queueUpdate(chat.id, {
          revision: snapshot.revision,
          mutation: { action: "convert", id: "callback", delivery: "steer" },
        }),
        "conversion deadlocked on its message hook's independent database request",
      )
      const status = yield* SessionStatus.Service
      yield* pollWithTimeout(
        status.get(chat.id).pipe(Effect.map((value) => (value.type === "idle" ? true : undefined))),
        "converted prompt did not finish",
      )
      expect((yield* queue.get(chat.id, "callback")).state).toBe("delivered")
      expect(
        (yield* sessions.messages({ sessionID: chat.id })).filter((message) => message.info.role === "user"),
      ).toHaveLength(1)
    }),
)

it.instance("native queue retires a failed command claim without replaying it or blocking explicit continuation", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const file = path.join(directory, "command-template-side-effect")
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      command: { unsafe: { template: `!\`printf 'once\\n' >> '${file}'\`` } },
    }))
    const { prompt, sessions, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    yield* prompt.queueSubmit(chat.id, {
      id: "failed-command",
      payload: { kind: "command", agent: "missing-agent", model: ref, command: "unsafe", arguments: "" },
    })
    yield* pollWithTimeout(
      queue.list(chat.id).pipe(Effect.map((snapshot) => (snapshot.blocked ? true : undefined))),
      "failed command did not block the queue",
    )
    expect((yield* queue.get(chat.id, "failed-command")).state).toBe("uncertain")
    expect(yield* sessions.messages({ sessionID: chat.id })).toEqual([])
    yield* prompt.queueSubmit(chat.id, { id: "after-failed-command", payload: queuedPrompt("safe continuation") })
    yield* llm.text("continued")
    yield* prompt.queueResume(chat.id)
    yield* pollWithTimeout(
      queue
        .get(chat.id, "after-failed-command")
        .pipe(Effect.map((entry) => (entry.state === "delivered" ? true : undefined))),
      "failed command claim prevented explicit continuation",
    )
    expect(yield* Effect.promise(() => Bun.file(file).text())).toBe("once\n")
    yield* llm.wait(1)
    const status = yield* SessionStatus.Service
    yield* pollWithTimeout(
      status.get(chat.id).pipe(Effect.map((value) => (value.type === "idle" ? true : undefined))),
      "queue continuation did not finish",
    )
    expect(yield* llm.calls).toBe(1)
    expect((yield* queue.get(chat.id, "failed-command")).state).toBe("uncertain")
  }),
)

it.instance("unknown queued commands become uncertain and Start can deliver the remaining backlog", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const { prompt, chat } = yield* boot()
    const queue = yield* SessionQueue.Service
    const initial = yield* queue.list(chat.id)
    yield* prompt.queueUpdate(chat.id, { revision: initial.revision, mutation: { action: "pause", paused: true } })
    yield* prompt.queueSubmit(chat.id, {
      id: "unknown-command",
      payload: { kind: "command", agent: "build", model: ref, command: "missing-command", arguments: "" },
    })
    yield* prompt.queueSubmit(chat.id, { id: "remaining-valid", payload: queuedPrompt("continue after failure") })
    yield* prompt.queueResume(chat.id)
    yield* pollWithTimeout(
      queue
        .get(chat.id, "unknown-command")
        .pipe(Effect.map((entry) => (entry.state === "uncertain" ? true : undefined))),
      "failed command reservation remained claimed",
    )
    expect((yield* queue.list(chat.id)).blocked).toBe(true)
    expect((yield* queue.get(chat.id, "remaining-valid")).state).toBe("pending")
    expect(yield* llm.calls).toBe(0)
    yield* llm.text("continued")
    const blocked = yield* queue.list(chat.id)
    yield* prompt.queueUpdate(chat.id, { revision: blocked.revision, mutation: { action: "pause", paused: false } })
    yield* llm.wait(1)
    const status = yield* SessionStatus.Service
    yield* pollWithTimeout(
      status.get(chat.id).pipe(Effect.map((value) => (value.type === "idle" ? true : undefined))),
      "remaining queue did not finish",
    )
    expect((yield* queue.get(chat.id, "remaining-valid")).state).toBe("delivered")
    expect((yield* queue.get(chat.id, "unknown-command")).state).toBe("uncertain")
    expect(yield* llm.calls).toBe(1)
  }),
)

noLLMServer.instance(
  "loop exits immediately when last assistant has stop finish",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { finish: "stop" })

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.finish).toBe("stop")
    }),
  { config: cfg },
)

noLLMServer.instance(
  "loop exits for a completed parent turn with nonmonotonic message IDs",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const userID = MessageID.make("msg_z_user")
      const assistantID = MessageID.make("msg_a_assistant")
      yield* sessions.updateMessage({
        id: userID,
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: 100 },
      })
      yield* sessions.updateMessage({
        id: assistantID,
        role: "assistant",
        parentID: userID,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: 200, completed: 201 },
        finish: "stop",
      })

      const result = yield* prompt.loop({ sessionID: chat.id })

      expect(result.info.id).toBe(assistantID)
    }),
  { config: cfg },
)

it.instance("loop exits without an LLM request for interrupted orphan tool calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "interrupted-call",
      tool: "edit",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        time: { start: 1, end: 2 },
      },
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.id).toBe(seeded.assistant.id)
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance("loop calls LLM and returns assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    const parts = result.parts.filter((p) => p.type === "text")
    expect(parts.some((p) => p.type === "text" && p.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

withMcpInstructions.instance(
  "loop includes MCP instructions in model system context",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "timed out waiting for MCP instruction request", "10 seconds")

      const hits = yield* llm.hits
      const body = JSON.stringify(hits[0]?.body)
      expect(body).toContain('<server name=\\"guide-server\\">')
      expect(body).toContain("Use lookup before mutate.")
      yield* Fiber.interrupt(fiber)
    }),
  15_000,
)

it.instance("legacy prompt emits message events without session.next events", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      agent: "plan",
      model: { providerID: ProviderV2.ID.make("old"), id: ModelV2.ID.make("old-model") },
    })
    const seen: string[] = []
    const off = yield* events.listen((event) => {
      seen.push(event.type)
      return Effect.void
    })

    const first = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    const second = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "again" }],
    })
    yield* off

    expect(first.info.role).toBe("user")
    expect(second.info.role).toBe("user")
    if (first.info.role === "user" && second.info.role === "user") {
      expect(first.info.model).toEqual(ref)
      expect(second.info.model).toEqual(ref)
    }
    expect(yield* sessions.get(chat.id)).toMatchObject({
      agent: "build",
      model: { providerID: ref.providerID, id: ref.modelID },
    })
    expect(seen).toContain(Session.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.PartUpdated.type)
    expect(seen.filter((type) => type.startsWith("session.next."))).toEqual([])
  }),
)

it.instance("loop surfaces content-filter finishes as session errors", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const expected = {
      name: "ContentFilterError",
      data: { message: "The response was blocked by the provider's content filter" },
    } satisfies NonNullable<SessionV1.Assistant["error"]>
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().text("partial response").contentFilter())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("content-filter")
      expect(result.info.error).toEqual(expected)
      expect(stored.info.error).toEqual(result.info.error)
      expect(errors).toContainEqual(expected)
    }
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "partial response" })]),
    )
  }),
)

it.instance("loop stops provider overflow instead of auto-compacting when disabled", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: false },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })

    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.error?.name).toBe("ContextOverflowError")
      expect(result.info.finish).toBe("error")
    }
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
  }),
)

noLLMServer.instance.skip(
  "prompt emits v2 prompted and synthetic events (v2 projector disabled)",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "hello v2" },
          {
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "data:text/plain;base64,bm90ZSBjb250ZW50",
          },
        ],
      })

      const messages = yield* SessionV2.Service.use((session) => session.messages({ sessionID: chat.id })).pipe(
        Effect.provide(
          LayerNode.compile(SessionV2.node, [
            [SessionExecution.node, SessionExecution.noopLayer],
            [LocationServiceMap.node, locationServiceMapLayer],
          ]),
        ),
      )
      const { db } = yield* Database.Service
      const row = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, chat.id))
        .get()
        .pipe(Effect.orDie)
      expect(messages.find((message) => message.type === "user")).toMatchObject({ type: "user", text: "hello v2" })
      expect(typeof row?.data.time.created).toBe("number")
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "synthetic", text: expect.stringContaining("Called the Read tool") }),
          expect.objectContaining({ type: "synthetic", text: "note content" }),
        ]),
      )
    }),
  { config: cfg },
)

it.instance("static loop returns assistant text through local provider", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("static loop consumes queued replies across turns", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider turns",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello one" }],
    })

    yield* llm.text("world one")

    const first = yield* prompt.loop({ sessionID: session.id })
    expect(first.info.role).toBe("assistant")
    expect(first.parts.some((part) => part.type === "text" && part.text === "world one")).toBe(true)

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello two" }],
    })

    yield* llm.text("world two")

    const second = yield* prompt.loop({ sessionID: session.id })
    expect(second.info.role).toBe("assistant")
    expect(second.parts.some((part) => part.type === "text" && part.text === "world two")).toBe(true)

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("loop continues when finish is tool-calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.tool("first", { value: "first" })
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("loop continues when finish is unknown", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("glob tool keeps instance context during prompt runs", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Glob context",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const file = path.join(dir, "probe.txt")
    yield* writeText(file, "probe")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "find text files" }],
    })
    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "glob" && part.state.status === "completed",
      )
    if (!tool) return

    expect(tool.state.output).toContain(file)
    expect(tool.state.output).not.toContain("No context found for instance")
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
  }),
)

it.instance("loop continues when finish is stop but assistant has tool parts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).stop())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("crash recovery preserves completed tools and continues after uncertain tool execution", () =>
  Effect.gen(function* () {
    const { dir: directory, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const { assistant } = yield* seed(session.id, { finish: "stop" })
    const sideEffect = path.join(directory, "must-not-replay")
    const running: SessionV1.ToolPart = {
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: session.id,
      type: "tool",
      callID: "crashed-shell-call",
      tool: "bash",
      state: {
        status: "running",
        input: { command: `touch ${sideEffect}` },
        title: `touch ${sideEffect}`,
        metadata: { output: "partial shell output", outputPath: "/tmp/incomplete-output" },
        time: { start: Date.now() },
      },
    }
    const completed: SessionV1.ToolPart = {
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: session.id,
      type: "tool",
      callID: "completed-call",
      tool: "read",
      state: {
        status: "completed",
        input: { filePath: "/tmp/known" },
        title: "read known file",
        output: "durably completed result",
        metadata: { preserved: true },
        time: { start: 1, end: 2 },
      },
    }
    const failed: SessionV1.ToolPart = {
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: session.id,
      type: "tool",
      callID: "failed-call",
      tool: "edit",
      state: {
        status: "error",
        input: { filePath: "/tmp/failure" },
        error: "original tool failure",
        metadata: { failureCode: "EACCES" },
        time: { start: 3, end: 4 },
      },
    }
    const pending = [
      '{"command":',
      `{"command":"touch ${sideEffect}",}`,
      "",
      JSON.stringify({ command: `touch ${sideEffect}` }),
    ].map(
      (raw) =>
        ({
          id: PartID.ascending(),
          messageID: assistant.id,
          sessionID: session.id,
          type: "tool",
          callID: PartID.ascending(),
          tool: "bash",
          state: { status: "pending", input: {}, raw },
        }) satisfies SessionV1.ToolPart,
    )
    yield* sessions.updatePart(running)
    yield* sessions.updatePart(completed)
    yield* sessions.updatePart(failed)
    yield* Effect.forEach(pending, (part) => sessions.updatePart(part))
    yield* llm.push(reply().text("recovered continuation").stop())

    const result = yield* prompt.recover(session.id)
    const messages = yield* sessions.messages({ sessionID: session.id })
    const userMessages = messages.filter((message) => message.info.role === "user")
    const parts = messages.flatMap((message) => message.parts)
    const restored = parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === running.callID,
    )
    const preserved = parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === completed.callID,
    )
    const preservedFailure = parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === failed.callID,
    )

    expect(result?.parts.some((part) => part.type === "text" && part.text === "recovered continuation")).toBe(true)
    expect(userMessages).toHaveLength(1)
    expect(restored?.state.status).toBe("error")
    if (restored?.state.status === "error") {
      expect(restored.state.input).toEqual(running.state.input)
      expect(restored.state.metadata).toMatchObject({
        interrupted: true,
        crashInterrupted: true,
        output: "partial shell output",
        outputPath: "/tmp/incomplete-output",
      })
      expect(restored.state.error).toContain("Its final outcome is unknown")
      expect(restored.state.error).toContain("partial shell output")
      expect(restored.state.error).toContain("/tmp/incomplete-output")
    }
    expect(preserved).toEqual(completed)
    expect(preservedFailure).toEqual(failed)
    pending.forEach((original) => {
      const restored = parts.find((part) => part.type === "tool" && part.callID === original.callID)
      expect(restored).toMatchObject({
        state: {
          status: "error",
          input: {},
          metadata: { crashInterrupted: true, crashRawInput: original.state.raw },
        },
      })
    })
    const provider = yield* ProviderSvc.Service
    const modelHistory = yield* MessageV2.toModelMessagesEffect(
      messages,
      yield* provider.getModel(ref.providerID, ref.modelID),
    )
    const calls = modelHistory.flatMap((message) =>
      message.role === "assistant" && typeof message.content !== "string"
        ? message.content.filter((part) => part.type === "tool-call")
        : [],
    )
    pending.forEach((original) => {
      expect(calls.find((part) => part.toolCallId === original.callID)).toMatchObject({ type: "tool-call", input: {} })
    })
    expect(yield* Effect.promise(() => Bun.file(sideEffect).exists())).toBe(false)
    expect(JSON.stringify(yield* llm.inputs)).toContain("partial shell output")
    expect(JSON.stringify(yield* llm.inputs)).toContain("unexpected OpenCode shutdown")
  }),
)

it.instance("runtime takeover continues persisted history after an abandoned owner", () =>
  Effect.gen(function* () {
    const { dir: directory, llm } = yield* useServerConfig(providerCfg)
    const database = yield* Database.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const scope = yield* Scope.Scope
    const session = yield* sessions.create({
      title: "Abrupt runtime death",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const { user: input, assistant } = yield* seed(session.id, { finish: "stop" })
    const sideEffect = path.join(directory, "must-not-rerun")
    const call: SessionV1.ToolPart = {
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: session.id,
      type: "tool",
      callID: "abandoned-shell-call",
      tool: "bash",
      state: {
        status: "running",
        input: { command: `touch ${sideEffect}` },
        title: `touch ${sideEffect}`,
        metadata: { output: "partial" },
        time: { start: Date.now() },
      },
    }
    yield* sessions.updatePart(call)
    const pending: SessionV1.ToolPart = {
      ...call,
      id: PartID.ascending(),
      callID: "abandoned-incomplete-shell-call",
      state: { status: "pending", input: {}, raw: '{"command":' },
    }
    yield* sessions.updatePart(pending)

    const lineage = randomUUID()
    const abandoned = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
    yield* abandoned.admit({ sessionID: session.id, directory: session.directory })
    yield* database.db.run(sql`
      UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${session.id}
    `)
    yield* llm.push(reply().text("continued from persisted history").stop())

    const recovered = RuntimeLifecycle.make({ lineage, instance: randomUUID() }, scope, database)
    yield* recovered.recover((record) => prompt.recover(SessionID.make(record.sessionID)))
    yield* pollWithTimeout(
      database.db
        .get<{ state: string }>(
          sql`
        SELECT state FROM runtime_execution WHERE session_id = ${session.id}
      `,
        )
        .pipe(Effect.map((row) => (row?.state === "completed" ? (true as const) : undefined))),
      "recovered execution did not complete",
    )

    const messages = yield* sessions.messages({ sessionID: session.id })
    const users = messages.filter((message) => message.info.role === "user")
    const tool = messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "tool" && part.callID === call.callID)
    expect(yield* llm.calls).toBe(1)
    expect(users).toHaveLength(1)
    expect(tool?.type).toBe("tool")
    expect(
      messages
        .flatMap((message) => message.parts)
        .find((part) => part.type === "tool" && part.callID === pending.callID),
    ).toMatchObject({ state: { status: "error", input: {}, metadata: { crashRawInput: '{"command":' } } })
    if (tool?.type === "tool" && tool.state.status === "error") {
      expect(tool.state.metadata?.crashInterrupted).toBe(true)
      expect(tool.state.error).toContain("final outcome is unknown")
    }
    expect(
      messages
        .flatMap((message) => message.parts)
        .some((part) => part.type === "text" && part.text === "continued from persisted history"),
    ).toBe(true)
    expect(yield* Effect.promise(() => Bun.file(sideEffect).exists())).toBe(false)
    expect(JSON.stringify(yield* llm.inputs)).toContain("touch " + sideEffect)
    expect(JSON.stringify(yield* llm.inputs)).toContain("final outcome is unknown")
    expect(
      (yield* database.db.get<{ session_id: string }>(sql`
      SELECT session_id FROM runtime_execution WHERE session_id = ${session.id}
    `))?.session_id,
    ).toBe(session.id)
    expect(input.id).toBe(users[0]?.info.id)
  }),
)

recoveryFailureRuntime.instance("failed recovery requires explicit manual continuation without replaying tools", () =>
  Effect.gen(function* () {
    const { dir: directory, llm } = yield* useServerConfig(providerCfg)
    const database = yield* Database.Service
    const runtime = yield* RuntimeLifecycle.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Manual continuation after failed recovery" })
    const { assistant } = yield* seed(session.id, { finish: "stop" })
    const sideEffect = path.join(directory, "must-not-replay")
    const raw = `{"command":"touch ${sideEffect}",}`
    const pending: SessionV1.ToolPart = {
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: session.id,
      type: "tool",
      tool: "bash",
      callID: "failed-recovery-shell",
      state: { status: "pending", input: {}, raw },
    }
    const completed: SessionV1.ToolPart = {
      ...pending,
      id: PartID.ascending(),
      callID: "completed-before-recovery",
      tool: "read",
      state: {
        status: "completed",
        input: { filePath: "already-read.txt" },
        title: "Already read",
        metadata: {},
        output: "durable completed output",
        time: { start: 1, end: 2 },
      },
    }
    yield* sessions.updatePart(pending)
    yield* sessions.updatePart(completed)
    const abandoned = RuntimeLifecycle.make(
      { lineage: runtime.identity.lineage, instance: randomUUID() },
      yield* Scope.Scope,
      database,
    )
    yield* abandoned.admit({ sessionID: session.id, directory: session.directory })
    yield* database.db.run(sql`
      UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${session.id}
    `)
    const logs: unknown[] = []
    yield* runtime
      .recover((record) => prompt.recover(SessionID.make(record.sessionID), record.fence))
      .pipe(
        Effect.provide(
          Logger.layer([
            Logger.make((options) => {
              if (!Array.isArray(options.message) || options.message[0] !== "restart diagnostic recovery failed") return
              logs.push(options.message)
            }),
          ]),
        ),
      )
    yield* pollWithTimeout(
      database.db
        .get<{
          state: string
          fence: number
        }>(sql`SELECT state, fence FROM runtime_execution WHERE session_id = ${session.id}`)
        .pipe(Effect.map((row) => (row?.state === "recovery_needed" && logs.length > 0 ? row : undefined))),
      "failed recovery did not quarantine the execution",
    )
    expect(logs).toEqual([
      [
        "restart diagnostic recovery failed",
        expect.objectContaining({
          sessionID: session.id,
          phase: "message-transform",
          errorType: "SyntaxError",
          rowTransitioned: true,
          ownerInstance: runtime.identity.instance,
          claimedFence: 1,
        }),
      ],
    ])
    expect(JSON.stringify(logs)).not.toContain("private recovery payload")
    expect(yield* llm.calls).toBe(0)
    const failedHistory = yield* sessions.messages({ sessionID: session.id })
    const failedAssistant = failedHistory.findLast((message) => message.info.role === "assistant")
    expect(failedAssistant?.info).toMatchObject({
      time: { completed: expect.any(Number) },
      error: {
        name: "UnknownError",
        data: { message: "Assistant turn preparation failed; see server logs for details." },
      },
    })
    const interrupted = failedHistory
      .flatMap((message) => message.parts)
      .find((part) => part.type === "tool" && part.callID === pending.callID)
    expect(interrupted).toMatchObject({ state: { status: "error", input: {}, metadata: { crashRawInput: raw } } })

    yield* runtime.recover(() => Effect.die(new Error("must not automatically retry quarantined recovery")))
    yield* llm.push(reply().text("safely continued after manual admission").stop())
    yield* prompt.prompt({
      sessionID: session.id,
      model: ref,
      parts: [{ type: "text", text: "Continue safely without replaying uncertain tools." }],
    })
    expect(yield* llm.calls).toBe(1)
    expect(yield* Effect.promise(() => Bun.file(sideEffect).exists())).toBe(false)
    const messages = yield* sessions.messages({ sessionID: session.id })
    const parts = messages.flatMap((message) => message.parts)
    expect(parts.find((part) => part.type === "tool" && part.callID === pending.callID)).toEqual(interrupted)
    expect(parts.find((part) => part.type === "tool" && part.callID === completed.callID)).toEqual(completed)
    expect(parts.some((part) => part.type === "text" && part.text === "safely continued after manual admission")).toBe(
      true,
    )
    expect(JSON.stringify(yield* llm.inputs)).toContain("durable completed output")
    expect(
      yield* database.db.get(sql`SELECT state, fence FROM runtime_execution WHERE session_id = ${session.id}`),
    ).toMatchObject({ state: "completed", fence: 2 })
  }),
)

recoveryFailureRuntime.instance("pre-stream preparation failure is terminal before normal runtime release", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const database = yield* Database.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const runtime = yield* RuntimeLifecycle.Service
    const chat = yield* sessions.create({ title: "Request preparation failure" })
    const logs: unknown[] = []
    const exit = yield* prompt
      .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "Prepare safely" }] })
      .pipe(
        Effect.exit,
        Effect.provide(
          Logger.layer([
            Logger.make((options) => {
              if (
                !Array.isArray(options.message) ||
                (options.message[0] !== "assistant turn preparation failed" &&
                  options.message[0] !== "restart diagnostic release")
              )
                return
              logs.push(options.message)
            }),
          ]),
        ),
      )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit))
      expect(Cause.squash(exit.cause)).toMatchObject({
        name: "SyntaxError",
        message: 'JSON Parse error: Unexpected EOF "private recovery payload"',
      })
    expect(
      yield* database.db.get(sql`SELECT state, fence FROM runtime_execution WHERE session_id = ${chat.id}`),
    ).toEqual({
      state: "completed",
      fence: 0,
    })
    expect((yield* runtime.status()).active).toBe(0)
    expect(yield* llm.calls).toBe(0)
    const assistant = (yield* sessions.messages({ sessionID: chat.id })).findLast(
      (message) => message.info.role === "assistant",
    )
    expect(assistant?.info).toMatchObject({
      time: { completed: expect.any(Number) },
      error: {
        name: "UnknownError",
        data: { message: "Assistant turn preparation failed; see server logs for details." },
      },
    })
    expect(logs).toEqual([
      [
        "assistant turn preparation failed",
        expect.objectContaining({
          sessionID: chat.id,
          messageID: assistant?.info.id,
          phase: "message-transform",
          errorType: "SyntaxError",
          ownerInstance: runtime.identity.instance,
          fence: 0,
          rowTransitioned: false,
        }),
      ],
      ["restart diagnostic release", expect.objectContaining({ nextState: "completed", fence: 0 })],
    ])
    expect(JSON.stringify(logs)).not.toContain("private recovery payload")

    yield* llm.push(reply().text("continued after explicit prompt").stop())
    yield* prompt.prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "Continue explicitly" }] })
    expect(yield* llm.calls).toBe(1)
    expect(
      (yield* sessions.messages({ sessionID: chat.id })).find((message) => message.info.id === assistant?.info.id),
    ).toEqual(assistant)
  }),
)

recoverySnapshotFailureRuntime.instance(
  "pre-stream snapshot failure finalizes the assistant and preserves the cause",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const runtime = yield* RuntimeLifecycle.Service
      const chat = yield* sessions.create({ title: "Snapshot preparation failure" })
      const logs: unknown[] = []
      const exit = yield* prompt
        .prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "Prepare safely" }] })
        .pipe(
          Effect.exit,
          Effect.provide(
            Logger.layer([
              Logger.make((options) => {
                if (!Array.isArray(options.message) || options.message[0] !== "snapshot initialization exited") return
                logs.push(options.message)
              }),
            ]),
          ),
        )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(SyntaxError)
        expect(Cause.squash(exit.cause)).toMatchObject({
          message: 'JSON Parse error: Unexpected EOF "private snapshot payload"',
        })
      }
      const assistant = (yield* sessions.messages({ sessionID: chat.id })).findLast(
        (message) => message.info.role === "assistant",
      )
      expect(assistant?.info).toMatchObject({
        time: { completed: expect.any(Number) },
        error: { name: "UnknownError" },
      })
      expect(logs).toEqual([
        [
          "snapshot initialization exited",
          expect.objectContaining({
            sessionID: chat.id,
            messageID: assistant?.info.id,
            ownerLineage: runtime.identity.lineage,
            ownerInstance: runtime.identity.instance,
            fence: 0,
            operation: "snapshot.track",
            phase: "snapshot-initialization",
            outcome: "failure",
            errorType: "SyntaxError",
            rowTransitioned: false,
          }),
        ],
      ])
      expect(JSON.stringify(logs)).not.toContain("private snapshot payload")
      expect(yield* llm.calls).toBe(0)
    }),
)

it.instance("crash recovery does not repeat an assistant turn with durable completion", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Pinned" })
    const { assistant } = yield* seed(session.id, { finish: "stop" })
    assistant.time.completed = Date.now()
    yield* sessions.updateMessage(assistant)

    const result = yield* prompt.recover(session.id)
    expect(result?.info.id).toBe(assistant.id)
    expect(yield* llm.calls).toBe(0)
  }),
)

it.instance("failed subtask preserves metadata on error tool state", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: {
        general: {
          model: "test/missing-model",
        },
      },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.tool("task", {
      description: "inspect bug",
      prompt: "look into the cache key path",
      subagent_type: "general",
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    expect(taskMsg?.info.role).toBe("assistant")
    if (!taskMsg || taskMsg.info.role !== "assistant") return

    const tool = errorTool(taskMsg.parts)
    if (!tool) return

    expect(tool.state.error).toContain("Tool execution failed")
    expect(tool.state.metadata).toBeDefined()
    expect(tool.state.metadata?.sessionId).toBeDefined()
    expect(tool.state.metadata?.model).toEqual({
      providerID: ProviderV2.ID.make("test"),
      modelID: ModelV2.ID.make("missing-model"),
    })
  }),
)

it.instance("reuses a recovered slash-command Task result without repeating its child side effect", () =>
  Effect.gen(function* () {
    const { dir: directory, llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: { general: { mode: "subagent" } },
      command: {
        review: {
          template: "Perform the observable child action",
          description: "perform child action",
          agent: "general",
          subtask: true,
        },
      },
    }))
    const database = yield* Database.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const scope = yield* Scope.Scope
    const parent = yield* sessions.create({
      title: "Interrupted slash command",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const sideEffect = path.join(directory, "task-side-effect")
    yield* llm.tool("bash", { command: `printf 'once\\n' >> '${sideEffect}'` })
    yield* llm.text("child completed")
    yield* llm.text("command summary")
    yield* prompt.command({ sessionID: parent.id, command: "review", arguments: "" })

    const original = yield* sessions.messages({ sessionID: parent.id })
    const taskMessage = original.find(
      (message) =>
        message.info.role === "assistant" && message.parts.some((part) => part.type === "tool" && part.tool === "task"),
    )
    expect(taskMessage?.info.role).toBe("assistant")
    if (!taskMessage || taskMessage.info.role !== "assistant") throw new Error("missing slash-command Task message")
    const taskPart = taskMessage.parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "task",
    )
    expect(taskPart?.state.status).toBe("completed")
    if (taskPart?.type !== "tool" || taskPart.state.status !== "completed")
      throw new Error("slash-command Task did not complete")
    const childID = taskPart.state.metadata?.sessionId
    expect(typeof childID).toBe("string")
    if (typeof childID !== "string") throw new Error("missing Task child session linkage")
    expect(yield* Effect.promise(() => Bun.file(sideEffect).text())).toBe("once\n")

    const child = yield* sessions.get(SessionID.make(childID))
    expect(child.metadata?.task).toMatchObject({
      parentSessionId: parent.id,
      parentMessageID: taskMessage.info.id,
      parentCallID: taskPart.callID,
    })
    yield* sessions.updatePart({
      ...taskPart,
      state: {
        status: "running",
        input: taskPart.state.input,
        time: { start: taskPart.state.time.start },
      },
    } satisfies SessionV1.ToolPart)
    yield* sessions.removeMessage({
      sessionID: parent.id,
      messageID: MessageID.make(`msg_task_summary_${taskPart.callID}`),
    })

    delete taskMessage.info.time.completed
    taskMessage.info.finish = undefined
    yield* sessions.updateMessage(taskMessage.info)
    const owner = RuntimeLifecycle.make({ lineage: randomUUID() }, scope, database)
    yield* owner.admit({ sessionID: parent.id, directory: parent.directory })
    yield* owner.release(parent.id)
    yield* database.db.run(sql`
      UPDATE runtime_execution
      SET state = ${"active"}, desired_active = 1, owner_start_time = ${"0"}
      WHERE session_id = ${parent.id}
    `)

    const row = yield* database.db.get<{ owner_lineage: string }>(sql`
      SELECT owner_lineage FROM runtime_execution WHERE session_id = ${parent.id}
    `)
    if (!row) throw new Error("missing parent runtime execution")
    const replacement = RuntimeLifecycle.make({ lineage: row.owner_lineage, instance: randomUUID() }, scope, database)
    yield* replacement.recover((record) => prompt.recover(SessionID.make(record.sessionID)))
    while (
      (yield* database.db.get<{ state: string }>(sql`
        SELECT state FROM runtime_execution WHERE session_id = ${parent.id}
      `))?.state !== "completed"
    )
      yield* Effect.yieldNow

    const recovered = yield* sessions.messages({ sessionID: parent.id })
    const repairedAssistant = recovered.find((message) => message.info.id === taskMessage.info.id)
    const repairedTask = repairedAssistant?.parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === taskPart.callID,
    )
    expect(repairedAssistant?.info.role).toBe("assistant")
    if (repairedAssistant?.info.role === "assistant") {
      expect(repairedAssistant.info.finish).toBe("tool-calls")
      expect(repairedAssistant.info.time.completed).toBeDefined()
    }
    expect(repairedTask?.type).toBe("tool")
    if (repairedTask?.type !== "tool") throw new Error("recovered slash-command Task was missing")
    expect(repairedTask.state.status).toBe("completed")
    if (repairedTask.state.status !== "completed") throw new Error("recovered slash-command Task did not complete")
    expect(repairedTask.state.metadata?.sessionId).toBe(childID)
    expect(repairedTask.state.output).toContain("child completed")
    expect((yield* sessions.children(parent.id)).map((child) => child.id)).toEqual([SessionID.make(childID)])
    expect(yield* Effect.promise(() => Bun.file(sideEffect).text())).toBe("once\n")
    expect(yield* llm.calls).toBe(3)
    expect(
      recovered.filter(
        (message) => message.info.role === "user" && message.info.id === `msg_task_summary_${taskPart.callID}`,
      ),
    ).toHaveLength(1)
  }),
)

it.instance("foreground recovery settles linked Tasks and leaves cancelled parents untouched", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const sessions = yield* Session.Service
    const scope = yield* Scope.Scope
    const parent = yield* sessions.create({ title: "Foreground Task parent" })
    const child = yield* sessions.create({ title: "Foreground Task child", parentID: parent.id })
    for (let index = 0; index < 100; index++) yield* user(parent.id, `history ${index}`)
    const parentUser = yield* user(parent.id, "review")
    const callID = "call_foreground_recovery"
    const assistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: parentUser.id,
      sessionID: parent.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: parent.id,
      type: "tool",
      callID,
      tool: "task",
      state: {
        status: "running",
        input: { prompt: "review", description: "review", subagent_type: "general", command: "review" },
        metadata: { sessionId: child.id },
        time: { start: Date.now() },
      },
    })
    const childUser = yield* user(child.id, "child prompt")
    const childAssistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: childUser.id,
      sessionID: child.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      finish: "stop",
      time: { created: Date.now(), completed: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: childAssistant.id,
      sessionID: child.id,
      type: "text",
      text: "child result",
    })
    const childResult = (yield* sessions.messages({ sessionID: child.id })).findLast(
      (message) => message.info.id === childAssistant.id,
    )
    if (!childResult) throw new Error("missing completed child result")

    yield* ServerRecovery.settleForeground({
      database,
      sessions,
      record: {
        sessionID: randomUUID(),
        parentSessionID: parent.id,
        parentMessageID: assistant.id,
        parentCallID: callID,
      },
      result: childResult,
    })
    const unmatched = yield* sessions.messages({ sessionID: parent.id })
    const unmatchedAssistant = unmatched.find((message) => message.info.id === assistant.id)
    const unmatchedTask = unmatchedAssistant?.parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === callID,
    )
    expect(unmatchedTask?.type).toBe("tool")
    if (unmatchedTask?.type !== "tool") throw new Error("missing unmatched Task part")
    expect(unmatchedTask.state.status).toBe("running")
    expect(unmatchedAssistant?.info.role).toBe("assistant")
    if (unmatchedAssistant?.info.role !== "assistant") throw new Error("missing unmatched parent assistant")
    expect(unmatchedAssistant.info.time.completed).toBeUndefined()

    const lineage = randomUUID()
    const runtime = RuntimeLifecycle.make({ lineage }, scope, database)
    const createdAt = Date.now()
    yield* database.db.run(sql`
      INSERT INTO runtime_execution
        (id, session_id, directory, owner_lineage, owner_instance, fence, state, desired_active, time_created, time_updated)
      VALUES
        (${parent.id}, ${parent.id}, ${parent.directory}, ${lineage}, ${runtime.identity.instance}, 1,
         ${"active"}, 1, ${createdAt}, ${createdAt})
    `)
    const partStarted = yield* Deferred.make<void>()
    const resumePart = yield* Deferred.make<void>()
    let historyReads = 0
    const delayedSessions = {
      ...sessions,
      messages: (input: Parameters<typeof sessions.messages>[0]) =>
        Effect.gen(function* () {
          historyReads++
          return yield* sessions.messages(input)
        }),
      updatePart: <T extends SessionV1.Part>(input: T) =>
        input.messageID === assistant.id
          ? Effect.gen(function* () {
              yield* Deferred.succeed(partStarted, undefined)
              yield* Deferred.await(resumePart)
              return yield* sessions.updatePart(input)
            })
          : sessions.updatePart(input),
    }
    const settlement = yield* ServerRecovery.settleForeground({
      database,
      sessions: delayedSessions,
      record: {
        sessionID: child.id,
        parentSessionID: parent.id,
        parentMessageID: assistant.id,
        parentCallID: callID,
      },
      result: childResult,
    }).pipe(Effect.forkChild)
    yield* Deferred.await(partStarted)
    const cancellation = yield* runtime.cancel(parent.id).pipe(Effect.forkChild)
    yield* Deferred.succeed(resumePart, undefined)
    yield* Fiber.join(settlement)
    expect(yield* Fiber.join(cancellation)).toBe(true)
    expect(historyReads).toBe(0)

    const recovered = yield* sessions.messages({ sessionID: parent.id })
    const repairedAssistant = recovered.find((message) => message.info.id === assistant.id)
    const repairedTask = repairedAssistant?.parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === callID,
    )
    expect(repairedAssistant?.info.role).toBe("assistant")
    if (repairedAssistant?.info.role !== "assistant") throw new Error("missing recovered parent assistant")
    expect(repairedAssistant.info.finish).toBe("tool-calls")
    expect(repairedAssistant.info.time.completed).toBeDefined()
    expect(repairedTask?.type).toBe("tool")
    if (repairedTask?.type !== "tool") throw new Error("missing recovered Task part")
    expect(repairedTask.state.status).toBe("completed")
    if (repairedTask.state.status !== "completed") throw new Error("foreground Task result was not settled")
    expect(repairedTask.state.output).toContain("child result")
    expect(recovered.filter((message) => message.info.id === `msg_task_summary_${callID}`)).toHaveLength(1)
    expect(
      (yield* database.db.get<{ state: string }>(sql`
      SELECT state FROM runtime_execution WHERE session_id = ${parent.id}
    `))?.state,
    ).toBe("cancelled")
    yield* database.db.run(sql`
      UPDATE runtime_execution SET state = ${"completed"} WHERE session_id = ${parent.id}
    `)
    expect(
      yield* ServerRecovery.foregroundSettlementComplete({
        database,
        record: {
          sessionID: child.id,
          parentSessionID: parent.id,
          parentMessageID: assistant.id,
          parentCallID: callID,
        },
      }),
    ).toBe(true)
    const settledSessions = {
      ...sessions,
      messages: () => Effect.die(new Error("settled foreground recovery must not load full history")),
      updatePart: <T extends SessionV1.Part>() =>
        Effect.die(new Error("settled foreground recovery must not write parts")),
      updateMessage: <T extends SessionV1.Info>() =>
        Effect.die(new Error("settled foreground recovery must not write messages")),
    }
    for (let attempt = 0; attempt < 2; attempt++)
      yield* ServerRecovery.settleForeground({
        database,
        sessions: settledSessions,
        record: {
          sessionID: child.id,
          parentSessionID: parent.id,
          parentMessageID: assistant.id,
          parentCallID: callID,
        },
        result: childResult,
      })
    expect(historyReads).toBe(0)

    const cancelledParent = yield* sessions.create({ title: "Cancelled foreground Task parent" })
    const cancelledChild = yield* sessions.create({
      title: "Cancelled foreground Task child",
      parentID: cancelledParent.id,
    })
    const cancelledUser = yield* user(cancelledParent.id, "review")
    const cancelledCallID = "call_cancelled_foreground_recovery"
    const cancelledAssistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: cancelledUser.id,
      sessionID: cancelledParent.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: cancelledAssistant.id,
      sessionID: cancelledParent.id,
      type: "tool",
      callID: cancelledCallID,
      tool: "task",
      state: {
        status: "running",
        input: { prompt: "review", description: "review", subagent_type: "general", command: "review" },
        metadata: { sessionId: cancelledChild.id },
        time: { start: Date.now() },
      },
    })
    const now = Date.now()
    yield* database.db.run(sql`
      INSERT INTO runtime_execution
        (id, session_id, directory, owner_lineage, owner_instance, fence, state, desired_active, time_created, time_updated)
      VALUES
        (${cancelledParent.id}, ${cancelledParent.id}, ${"/tmp"}, ${randomUUID()}, ${randomUUID()}, 1,
         ${"cancelled"}, 0, ${now}, ${now})
    `)

    yield* ServerRecovery.settleForeground({
      database,
      sessions,
      record: {
        sessionID: cancelledChild.id,
        parentSessionID: cancelledParent.id,
        parentMessageID: cancelledAssistant.id,
        parentCallID: cancelledCallID,
      },
      result: childResult,
    })

    const cancelledTranscript = yield* sessions.messages({ sessionID: cancelledParent.id })
    const untouchedAssistant = cancelledTranscript.find((message) => message.info.id === cancelledAssistant.id)
    const untouchedTask = untouchedAssistant?.parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === cancelledCallID,
    )
    expect(untouchedAssistant?.info.role).toBe("assistant")
    if (untouchedAssistant?.info.role !== "assistant") throw new Error("missing cancelled parent assistant")
    expect(untouchedAssistant.info.time.completed).toBeUndefined()
    expect(untouchedTask?.type).toBe("tool")
    if (untouchedTask?.type !== "tool") throw new Error("missing cancelled parent Task part")
    expect(untouchedTask.state.status).toBe("running")
    expect(cancelledTranscript.some((message) => message.info.id === `msg_task_summary_${cancelledCallID}`)).toBe(false)
  }),
)

it.instance("foreground recovery fails a Task with an incomplete child result", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "Incomplete foreground Task parent" })
    const child = yield* sessions.create({ title: "Incomplete foreground Task child", parentID: parent.id })
    const parentUser = yield* user(parent.id, "review")
    const assistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: parentUser.id,
      sessionID: parent.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
    })
    const callID = "call_incomplete_foreground_recovery"
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: parent.id,
      type: "tool",
      callID,
      tool: "task",
      state: {
        status: "running",
        input: { prompt: "review", description: "review", subagent_type: "general" },
        metadata: { sessionId: child.id },
        time: { start: Date.now() },
      },
    })
    const childUser = yield* user(child.id, "child prompt")
    const childAssistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: childUser.id,
      sessionID: child.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: childAssistant.id,
      sessionID: child.id,
      type: "text",
      text: "partial child result",
    })
    const childResult = (yield* sessions.messages({ sessionID: child.id })).findLast(
      (message) => message.info.id === childAssistant.id,
    )
    if (!childResult) throw new Error("missing incomplete child result")

    yield* ServerRecovery.settleForeground({
      database,
      sessions,
      record: {
        sessionID: child.id,
        parentSessionID: parent.id,
        parentMessageID: assistant.id,
        parentCallID: callID,
      },
      result: childResult,
    })

    const recovered = yield* sessions.messages({ sessionID: parent.id })
    const recoveredAssistant = recovered.find((message) => message.info.id === assistant.id)
    const recoveredTask = recoveredAssistant?.parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === callID,
    )
    expect(recoveredTask?.type).toBe("tool")
    if (recoveredTask?.type !== "tool") throw new Error("missing failed Task part")
    expect(recoveredTask.state.status).toBe("error")
    if (recoveredTask.state.status !== "error") throw new Error("incomplete child result was reported as success")
    expect(recoveredTask.state.error).toContain("did not produce a completed assistant result")
    expect(recoveredAssistant?.info.role).toBe("assistant")
    if (recoveredAssistant?.info.role !== "assistant") throw new Error("missing failed parent assistant")
    expect(recoveredAssistant.info.finish).toBe("tool-calls")
    expect(recoveredAssistant.info.time.completed).toBeDefined()
  }),
)

it.instance("reuses persisted slash-command Task arguments after recovery", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Prepared slash-command Task",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* llm.text("child completed")
    yield* llm.text("parent completed")
    const userMessage = yield* user(chat.id, "run the command")
    yield* addSubtask(chat.id, userMessage.id)
    const original = yield* sessions.messages({ sessionID: chat.id })
    const subtask = original
      .find((message) => message.info.id === userMessage.id)
      ?.parts.find((part): part is SessionV1.SubtaskPart => part.type === "subtask")
    if (!subtask) throw new Error("missing slash-command subtask")

    const assistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: userMessage.id,
      sessionID: chat.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "call_recovered_prepared_task",
      tool: "task",
      state: {
        status: "running",
        input: {
          prompt: "persisted effective task prompt",
          description: "persisted effective description",
          subagent_type: "general",
          subtaskPartID: subtask.id,
          subtaskArgsPrepared: true,
        },
        time: { start: Date.now() },
      },
    })

    yield* prompt.recover(chat.id)

    const child = (yield* sessions.children(chat.id))[0]
    expect(child?.title).toContain("persisted effective description")
    if (!child) throw new Error("recovered Task did not reuse its prepared arguments")
    const childMessages = yield* sessions.messages({ sessionID: child.id })
    expect(childMessages.find((message) => message.info.role === "user")?.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "persisted effective task prompt" }),
    )
  }),
)

it.instance("foreground recovery reports a completed child with a failed tool as an error", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "Failed foreground Task parent" })
    const child = yield* sessions.create({ title: "Failed foreground Task child", parentID: parent.id })
    const parentUser = yield* user(parent.id, "review")
    const assistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: parentUser.id,
      sessionID: parent.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
    })
    const callID = "call_failed_foreground_recovery"
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: parent.id,
      type: "tool",
      callID,
      tool: "task",
      state: {
        status: "running",
        input: { prompt: "review", description: "review", subagent_type: "general" },
        metadata: { sessionId: child.id },
        time: { start: Date.now() },
      },
    })
    const childUser = yield* user(child.id, "child prompt")
    const childAssistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: childUser.id,
      sessionID: child.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      finish: "stop",
      time: { created: Date.now(), completed: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: childAssistant.id,
      sessionID: child.id,
      type: "tool",
      callID: "failed_child_tool",
      tool: "bash",
      state: {
        status: "error",
        input: { command: "side effect" },
        error: "child tool failed",
        time: { start: Date.now(), end: Date.now() },
      },
    })
    const childResult = (yield* sessions.messages({ sessionID: child.id })).findLast(
      (message) => message.info.id === childAssistant.id,
    )
    if (!childResult) throw new Error("missing failed child result")

    yield* ServerRecovery.settleForeground({
      database,
      sessions,
      record: {
        sessionID: child.id,
        parentSessionID: parent.id,
        parentMessageID: assistant.id,
        parentCallID: callID,
      },
      result: childResult,
    })

    const recovered = yield* sessions.messages({ sessionID: parent.id })
    const recoveredAssistant = recovered.find((message) => message.info.id === assistant.id)
    const recoveredTask = recoveredAssistant?.parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === callID,
    )
    expect(recoveredTask?.type).toBe("tool")
    if (recoveredTask?.type !== "tool") throw new Error("missing failed foreground Task")
    expect(recoveredTask.state.status).toBe("error")
    if (recoveredTask.state.status !== "error") throw new Error("failed child tool was reported as success")
    expect(recoveredTask.state.error).toContain("child tool failed")
    expect(recoveredAssistant?.info.role).toBe("assistant")
    if (recoveredAssistant?.info.role !== "assistant") throw new Error("missing failed parent assistant")
    expect(recoveredAssistant.info.time.completed).toBeDefined()
  }),
)

it.instance("foreground recovery treats an interrupted child as an error", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ title: "Cancelled foreground Task parent" })
    const child = yield* sessions.create({ title: "Cancelled foreground Task child", parentID: parent.id })
    const parentUser = yield* user(parent.id, "review")
    const assistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: parentUser.id,
      sessionID: parent.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
    })
    const callID = "call_cancelled_foreground_recovery"
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: parent.id,
      type: "tool",
      callID,
      tool: "task",
      state: {
        status: "running",
        input: { prompt: "review", description: "review", subagent_type: "general" },
        metadata: { sessionId: child.id },
        time: { start: Date.now() },
      },
    })
    const childUser = yield* user(child.id, "child prompt")
    const childAssistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      parentID: childUser.id,
      sessionID: child.id,
      mode: "general",
      agent: "general",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      finish: "stop",
      error: MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
        providerID: ref.providerID,
        aborted: true,
      }),
      time: { created: Date.now(), completed: Date.now() },
    })
    const childResult = (yield* sessions.messages({ sessionID: child.id })).findLast(
      (message) => message.info.id === childAssistant.id,
    )
    if (!childResult) throw new Error("missing interrupted child result")

    yield* ServerRecovery.settleForeground({
      database,
      sessions,
      record: {
        sessionID: child.id,
        parentSessionID: parent.id,
        parentMessageID: assistant.id,
        parentCallID: callID,
      },
      result: childResult,
    })

    const recovered = yield* sessions.messages({ sessionID: parent.id })
    const recoveredAssistant = recovered.find((message) => message.info.id === assistant.id)
    const recoveredTask = recoveredAssistant?.parts.find(
      (part): part is SessionV1.ToolPart => part.type === "tool" && part.callID === callID,
    )
    expect(recoveredTask?.type).toBe("tool")
    if (recoveredTask?.type !== "tool") throw new Error("missing cancelled foreground Task")
    expect(recoveredTask.state.status).toBe("error")
    if (recoveredTask.state.status !== "error") throw new Error("interrupted child was reported as success")
    expect(recoveredTask.state.error).toContain("Aborted")
  }),
)

withMutatingTaskPlugin.instance("persists plugin-mutated Task arguments and settles an unavailable agent", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Unavailable slash-command agent" })
    yield* llm.text("parent completed")
    const userMessage = yield* user(chat.id, "run the command")
    yield* addSubtask(chat.id, userMessage.id)

    yield* prompt.loop({ sessionID: chat.id })

    const messages = yield* sessions.messages({ sessionID: chat.id })
    const task = messages
      .flatMap((message) => message.parts)
      .find((part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "task")
    expect(task?.state.status).toBe("error")
    if (!task || task.type !== "tool" || task.state.status !== "error")
      throw new Error("unavailable slash-command Task agent did not settle as an error")
    expect(task.state.error).toContain('Agent not found: "missing-agent"')
    expect(task.state.input).toMatchObject({
      prompt: "plugin-mutated prompt",
      description: "plugin-mutated description",
      subagent_type: "missing-agent",
      subtaskArgsPrepared: true,
    })
    expect(yield* sessions.children(chat.id)).toHaveLength(0)
  }),
)

it.instance("subtask child inherits parent session external_directory allow", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Parent",
      permission: [{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }],
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    yield* prompt.loop({ sessionID: chat.id })

    const kids = yield* sessions.children(chat.id)
    expect(kids).toHaveLength(1)
    const child = kids[0]!
    const rules = child.permission ?? []
    expect(rules).toEqual(
      expect.arrayContaining([{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }]),
    )
    expect(Permission.evaluate("external_directory", "/tmp/allowed/file", rules).action).toBe("allow")
    expect(Permission.evaluate("task", "anything", rules).action).toBe("deny")
  }),
)

noLLMServer.instance("prompt tools replace previous prompt tool rules", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt tools" })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { bash: false },
      parts: [{ type: "text", text: "first" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { read: true },
      parts: [{ type: "text", text: "second" }],
    })

    const reloaded = yield* sessions.get(session.id)
    expect(reloaded.permission).toEqual([{ permission: "read", pattern: "*", action: "allow" }])
    expect(Permission.evaluate("bash", "anything", reloaded.permission ?? []).action).toBe("ask")
  }),
)

it.instance(
  "running subtask preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
          const tool = taskMsg?.parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running subtask metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBeDefined()
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  5_000,
)

it.instance(
  "running task tool preserves metadata and exposes its child ID to the next prompt after cancellation",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("task", {
        description: "inspect bug",
        prompt: "look into the cache key path",
        subagent_type: "general",
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant" && item.info.agent === "build")
          const tool = assistant?.parts.find(
            (part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "task",
          )
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running task metadata",
      )

      if (tool.state.status !== "running") throw new Error("expected a running task")
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBe("inspect bug")
      expect(tool.state.metadata?.model).toBeDefined()

      yield* awaitWithTimeout(llm.wait(2), "child prompt never started")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)

      yield* llm.text("done")
      yield* prompt.prompt({ sessionID: chat.id, model: ref, parts: [{ type: "text", text: "Resume the task" }] })
      expect((yield* llm.inputs).at(-1)?.messages).toContainEqual({
        role: "tool",
        tool_call_id: tool.callID,
        content: expect.stringContaining(
          `(task_id: ${tool.state.metadata?.sessionId}). The subagent may have made progress. If still needed, resume it by passing this task_id to the task tool.`,
        ),
      })
    }),
  10_000,
)

it.instance(
  "loop sets status to busy then idle",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service

      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect((yield* status.get(chat.id)).type).toBe("busy")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      expect((yield* status.get(chat.id)).type).toBe("idle")
    }),
  3_000,
)

// Cancel semantics

it.instance("cancel interrupts loop and resolves with an assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* seed(chat.id)

    yield* llm.hang

    yield* user(chat.id, "more")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
    }
  }),
)

it.instance("cancel records MessageAbortedError on interrupted process", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hello")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      const info = exit.value.info
      if (info.role === "assistant") {
        expect(info.error?.name).toBe("MessageAbortedError")
      }
    }
  }),
)

raceNoLLMServer.instance(
  "finalizes assistant when cancelled before processor creation completes",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Processor creation race" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const first = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      yield* prompt.cancel(chat.id)
      const firstExit = yield* Fiber.await(first)
      expect(Exit.isSuccess(firstExit)).toBe(true)

      let messages = yield* sessions.messages({ sessionID: chat.id })
      const firstInterrupted = messages.at(-1)
      expect(firstInterrupted?.info.role).toBe("assistant")
      expect(firstInterrupted?.parts).toHaveLength(0)
      if (firstInterrupted?.info.role === "assistant") {
        expect(firstInterrupted.info.finish).toBeUndefined()
        expect(firstInterrupted.info.time.completed).toBeNumber()
        expect(firstInterrupted.info.error?.name).toBe("MessageAbortedError")
      }

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })

      const secondCreate = defer<void>()
      processorCreateStarted.push(secondCreate.resolve)
      const second = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => secondCreate.promise)

      yield* prompt.cancel(chat.id)
      const secondExit = yield* Fiber.await(second)
      expect(Exit.isSuccess(secondExit)).toBe(true)

      messages = yield* sessions.messages({ sessionID: chat.id })
      const poisonMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          !message.info.finish &&
          !message.info.time.completed &&
          !message.info.error,
      )
      expect(poisonMessages).toHaveLength(0)

      const interruptedMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          message.info.time.completed &&
          message.info.error?.name === "MessageAbortedError",
      )
      expect(interruptedMessages).toHaveLength(2)

      const lastUser = messages.at(-2)
      const lastAssistant = messages.at(-1)
      expect(lastUser?.info.role).toBe("user")
      expect(lastAssistant?.info.role).toBe("assistant")
      if (lastUser?.info.role === "user" && lastAssistant?.info.role === "assistant") {
        expect(lastAssistant.info.parentID).toBe(lastUser?.info.id)
      }
    }),
  { config: cfg },
  3_000,
)

for (const point of ["initial queue block", "runner registration", "resumed runner registration"] as const)
  ownedRuntime.instance(
    `recovery cancellation during ${point} does not revive a child`,
    () =>
      Effect.gen(function* () {
        const { llm } = yield* useServerConfig(providerCfg)
        const events = yield* EventV2Bridge.Service
        const database = yield* Database.Service
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const runtime = yield* RuntimeLifecycle.Service
        const scope = yield* Scope.Scope
        const parent = yield* sessions.create({ title: "Recovered parent" })
        const chat = yield* sessions.create({ title: "Empty recovered child", parentID: parent.id })
        if (point === "resumed runner registration") yield* seed(chat.id, { finish: "stop" })
        const history = yield* sessions.messages({ sessionID: chat.id })
        const abandoned = RuntimeLifecycle.make(
          { lineage: runtime.identity.lineage, instance: randomUUID() },
          scope,
          database,
        )
        yield* abandoned.admit({ sessionID: chat.id, directory: chat.directory, parentSessionID: parent.id })
        yield* database.db.run(
          sql`UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${chat.id}`,
        )
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const result = yield* Deferred.make<Exit.Exit<SessionV1.WithParts | undefined>>()
        let first = true
        const off = yield* events.listen((event) => {
          if (point !== "initial queue block" || event.type !== SessionQueueV1.Event.Changed.type || !first)
            return Effect.void
          const data = event.data as typeof SessionQueueV1.Event.Changed.data.Type
          if (data.sessionID !== chat.id) return Effect.void
          first = false
          return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
        })
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.andThen(off), Effect.asVoid))
        yield* runtime.recover((record) =>
          Effect.gen(function* () {
            if (point !== "initial queue block") {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }
            return yield* prompt.recover(
              chat.id,
              record.fence,
              point === "resumed runner registration"
                ? undefined
                : {
                    sessionID: chat.id,
                    agent: "build",
                    model: ref,
                    parts: [{ type: "text", text: "reconstructed input" }],
                  },
            )
          }).pipe(
            Effect.exit,
            Effect.flatMap((exit) => Deferred.succeed(result, exit)),
            Effect.asVoid,
          ),
        )
        yield* awaitWithTimeout(Deferred.await(entered), `recovery did not reach ${point}`, "10 seconds")
        yield* awaitWithTimeout(prompt.cancel(chat.id), "stop blocked on recovery queue event", "10 seconds")
        expect(
          yield* database.db.get(
            sql`SELECT state, desired_active FROM runtime_execution WHERE session_id = ${chat.id}`,
          ),
        ).toEqual({ state: "cancelled", desired_active: 0 })
        yield* Deferred.succeed(release, undefined)
        const exit = yield* awaitWithTimeout(Deferred.await(result), "recovery did not settle after stop", "10 seconds")
        expect(exit).toEqual(Exit.succeed(undefined))
        expect(yield* sessions.messages({ sessionID: chat.id })).toEqual(history)
        expect(yield* llm.calls).toBe(0)
        expect(
          yield* database.db.get(
            sql`SELECT state, desired_active FROM runtime_execution WHERE session_id = ${chat.id}`,
          ),
        ).toEqual({ state: "cancelled", desired_active: 0 })
      }),
    15_000,
  )

ownedRuntime.instance(
  "a foreground prompt sharing a recovered runner keeps its own stop fallback",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const database = yield* Database.Service
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const runtime = yield* RuntimeLifecycle.Service
      const scope = yield* Scope.Scope
      const chat = yield* sessions.create({ title: "Shared recovered runner" })
      yield* user(chat.id, "recovered input")
      const abandoned = RuntimeLifecycle.make(
        { lineage: runtime.identity.lineage, instance: randomUUID() },
        scope,
        database,
      )
      yield* abandoned.admit({ sessionID: chat.id, directory: chat.directory })
      yield* database.db.run(sql`UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${chat.id}`)
      yield* llm.hang
      const recovered = yield* Deferred.make<Exit.Exit<SessionV1.WithParts | undefined>>()
      yield* runtime.recover((record) =>
        prompt.recover(chat.id, record.fence).pipe(
          Effect.exit,
          Effect.flatMap((exit) => Deferred.succeed(recovered, exit)),
          Effect.asVoid,
        ),
      )
      yield* awaitWithTimeout(llm.wait(1), "recovered runner did not start", "10 seconds")
      const foreground = yield* prompt
        .prompt({ sessionID: chat.id, agent: "build", model: ref, parts: [{ type: "text", text: "foreground input" }] })
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* pollWithTimeout(
        sessions
          .messages({ sessionID: chat.id })
          .pipe(
            Effect.map((messages) =>
              messages.some((message) =>
                message.parts.some((part) => part.type === "text" && part.text === "foreground input"),
              )
                ? true
                : undefined,
            ),
          ),
        "foreground prompt was not admitted",
      )
      yield* Effect.yieldNow
      yield* awaitWithTimeout(prompt.cancel(chat.id), "stop did not finish", "10 seconds")
      expect(yield* awaitWithTimeout(Deferred.await(recovered), "recovery did not settle", "10 seconds")).toEqual(
        Exit.succeed(undefined),
      )
      const exit = yield* awaitWithTimeout(Fiber.join(foreground), "foreground prompt did not settle", "10 seconds")
      const result = yield* exit
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.error?.name).toBe("MessageAbortedError")
      expect(yield* llm.calls).toBe(1)
    }),
  15_000,
)

ownedBlockingRuntime.instance(
  "does not park shared execution when a queued prompt waiter is interrupted",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const runtime = yield* RuntimeLifecycle.Service
      const chat = yield* sessions.create({ title: "Interrupted queued prompt" })
      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const first = yield* prompt
        .prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "first" }] })
        .pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      const second = yield* prompt
        .prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "second" }] })
        .pipe(Effect.forkChild)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const messages = yield* sessions.messages({ sessionID: chat.id })
          return messages.some(
            (message) =>
              message.info.role === "user" &&
              message.parts.some((part) => part.type === "text" && part.text === "second"),
          )
            ? true
            : undefined
        }),
        "second prompt was not admitted",
      )
      yield* Effect.yieldNow

      yield* Fiber.interrupt(second)
      const status = yield* runtime.status()
      expect(status.active).toBe(1)
      expect(status.parked).toBe(0)

      yield* prompt.cancel(chat.id)
      expect(Exit.isSuccess(yield* Fiber.await(first))).toBe(true)
    }),
  3_000,
)

ownedBlockingRuntime.instance(
  "parks and recovers an admitted prompt after its instance is disposed",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const database = yield* Database.Service
      const prompt = yield* SessionPrompt.Service
      const runtime = yield* RuntimeLifecycle.Service
      const sessions = yield* Session.Service
      const store = yield* InstanceStore.Service
      const scope = yield* Scope.Scope
      const chat = yield* sessions.create({ title: "Disposed prompt instance" })
      const processorStarted = defer<void>()
      processorCreateStarted.push(processorStarted.resolve)
      const result = yield* prompt
        .prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "diagnostic" }] })
        .pipe(Effect.exit, Effect.forkChild)
      yield* Effect.promise(() => processorStarted.promise)

      const instance = yield* store.load({ directory: chat.directory })
      yield* store.dispose(instance)

      const exit = yield* Fiber.join(result)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.hasDies(exit.cause)).toBe(true)
        expect(Cause.squash(exit.cause)).toBeInstanceOf(Runner.Interrupted)
        const error = Cause.squash(exit.cause)
        if (error instanceof Runner.Interrupted) expect(error.reason).toBe("scope")
      }
      expect(yield* runtime.status()).toMatchObject({ active: 0, parked: 1 })
      expect(
        yield* database.db.get<{ state: string }>(
          sql`SELECT state FROM runtime_execution WHERE session_id = ${chat.id}`,
        ),
      ).toEqual({ state: "parked" })

      const replacement = RuntimeLifecycle.make(
        { lineage: runtime.identity.lineage, instance: randomUUID() },
        scope,
        database,
      )
      let recovered = 0
      yield* replacement.recover((record) =>
        Effect.sync(() => {
          if (record.sessionID === chat.id) recovered++
        }),
      )
      yield* pollWithTimeout(
        database.db
          .get<{ state: string }>(sql`SELECT state FROM runtime_execution WHERE session_id = ${chat.id}`)
          .pipe(Effect.map((row) => (row?.state === "completed" ? (true as const) : undefined))),
        "disposed prompt was not recovered",
      )
      expect(recovered).toBe(1)
    }),
  5_000,
)

interruptedReleaseRetryRuntime.instance(
  "retries failed interrupted release instead of completing durable execution",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const runtime = yield* RuntimeLifecycle.Service
      const sessionStatus = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Snapshot interruption" })

      const result = yield* prompt
        .prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "diagnostic" }] })
        .pipe(Effect.exit)

      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) {
        expect(Cause.hasDies(result.cause)).toBe(true)
        expect(Cause.squash(result.cause)).toBeInstanceOf(Runner.Interrupted)
      }

      const messages = yield* sessions.messages({ sessionID: chat.id })
      const assistant = messages.at(-1)
      expect(assistant?.info.role).toBe("assistant")
      expect(assistant?.parts).toHaveLength(0)
      const runtimeStatus = yield* runtime.status()
      expect(runtimeStatus.active).toBe(0)
      expect(runtimeStatus.parked).toBe(1)
      expect((yield* sessionStatus.get(chat.id)).type).toBe("busy")
      if (assistant?.info.role === "assistant") {
        expect(assistant.info.time.completed).toBeNumber()
        expect(assistant.info.error?.name).toBe("MessageAbortedError")
      }
    }),
  3_000,
)

interruptedReleaseRetryRuntime.instance(
  "keeps interrupted recovery quarantined for runtime recovery policy",
  () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const prompt = yield* SessionPrompt.Service
      const runtime = yield* RuntimeLifecycle.Service
      const sessions = yield* Session.Service
      const scope = yield* Scope.Scope
      const chat = yield* sessions.create({ title: "Interrupted recovery" })
      yield* seed(chat.id, { finish: "stop" })

      const abandoned = RuntimeLifecycle.make(
        { lineage: runtime.identity.lineage, instance: randomUUID() },
        scope,
        database,
      )
      yield* abandoned.admit({ sessionID: chat.id, directory: chat.directory })
      yield* database.db.run(sql`
        UPDATE runtime_execution SET owner_start_time = ${"0"} WHERE session_id = ${chat.id}
      `)

      yield* runtime.recover((record) => prompt.recover(SessionID.make(record.sessionID)))
      yield* pollWithTimeout(
        database.db
          .get<{ state: string }>(sql`SELECT state FROM runtime_execution WHERE session_id = ${chat.id}`)
          .pipe(Effect.map((row) => (row?.state === "recovery_needed" ? (true as const) : undefined))),
        "interrupted recovery was not quarantined",
      )
      expect(yield* runtime.isParked(chat.id)).toBe(false)
    }),
  3_000,
)

noLLMServer.instance(
  "cancel finalizes subtask tool state",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const aborted = yield* Deferred.make<void>()
      const registry = yield* ToolRegistry.Service
      const { task } = yield* registry.named()
      const original = task.execute
      task.execute = (_args, ctx) =>
        Effect.callback<never>((_resume) => {
          ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
          if (ctx.abort.aborted) succeedVoid(aborted)
          succeedVoid(ready)
          return Effect.sync(() => succeedVoid(aborted))
        })
      yield* Effect.addFinalizer(() => Effect.sync(() => void (task.execute = original)))

      const { prompt, chat } = yield* boot()
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for task tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* awaitWithTimeout(Deferred.await(aborted), "timed out waiting for task tool abort", "10 seconds")

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      expect(taskMsg?.info.role).toBe("assistant")
      if (!taskMsg || taskMsg.info.role !== "assistant") return

      const tool = toolPart(taskMsg.parts)
      expect(tool?.type).toBe("tool")
      if (!tool) return

      expect(tool.state.status).not.toBe("running")
      expect(taskMsg.info.time.completed).toBeDefined()
      expect(taskMsg.info.finish).toBeDefined()
    }),
  { config: cfg },
  30_000,
)

it.instance(
  "cancel propagates from slash command subtask to child session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
      const sessionID = tool?.state.status === "running" ? tool.state.metadata?.sessionId : undefined
      expect(typeof sessionID).toBe("string")
      if (typeof sessionID !== "string") throw new Error("missing child session id")
      const childID = SessionID.make(sessionID)
      expect((yield* status.get(childID)).type).toBe("busy")

      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect((yield* status.get(childID)).type).toBe("idle")
    }),
  10_000,
)

it.instance(
  "cancel with queued callers resolves all cleanly",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)
      const [exitA, exitB] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isSuccess(exitA)).toBe(true)
      expect(Exit.isSuccess(exitB)).toBe(true)
      if (Exit.isSuccess(exitA) && Exit.isSuccess(exitB)) {
        expect(exitA.value.info.id).toBe(exitB.value.info.id)
      }
    }),
  { git: true },
  10_000,
)

// Queue semantics

noLLMServer.instance("concurrent loop callers get same result", () =>
  Effect.gen(function* () {
    const { prompt, run, chat } = yield* boot()
    yield* seed(chat.id, { finish: "stop" })

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })

    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
    yield* run.assertNotBusy(chat.id)
  }),
)

it.instance("concurrent loop callers all receive same error result", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.fail("boom")
    yield* user(chat.id, "hello")

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })
    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
  }),
)

it.instance("prompt submitted during an active run is included in the next LLM input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const gate = yield* Deferred.make<void>()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.hold("first", deferredAsPromise(gate))
    yield* llm.text("second")

    const a = yield* prompt
      .prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "first" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const id = MessageID.ascending()
    const b = yield* prompt
      .prompt({
        sessionID: chat.id,
        messageID: id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "second" }],
      })
      .pipe(Effect.forkChild)

    yield* pollWithTimeout(
      sessions
        .messages({ sessionID: chat.id })
        .pipe(
          Effect.map((msgs) => (msgs.some((msg) => msg.info.role === "user" && msg.info.id === id) ? true : undefined)),
        ),
      "timed out waiting for second prompt to save",
    )

    yield* Deferred.succeed(gate, void 0)

    const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
    expect(Exit.isSuccess(ea)).toBe(true)
    expect(Exit.isSuccess(eb)).toBe(true)
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* sessions.messages({ sessionID: chat.id })
    const assistants = msgs.filter((msg) => msg.info.role === "assistant")
    expect(assistants).toHaveLength(2)
    const last = assistants.at(-1)
    if (!last || last.info.role !== "assistant") throw new Error("expected second assistant")
    expect(last.info.parentID).toBe(id)
    expect(last.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(2)
    const messages = inputs.at(-1)?.messages
    if (!Array.isArray(messages)) throw new Error("expected LLM messages")
    expect(messages.at(-1)).toEqual({ role: "user", content: "second" })
  }),
)

it.instance("assertNotBusy fails with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service
    yield* llm.hang

    const chat = yield* sessions.create({})
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

noLLMServer.instance("assertNotBusy succeeds when idle", () =>
  Effect.gen(function* () {
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service

    const chat = yield* sessions.create({})
    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isSuccess(exit)).toBe(true)
  }),
)

// Shell semantics

for (const configured of [undefined, "/bin/bash"]) {
  unixNoLLMServer(
    `shell records its selected ${configured ?? "default"} interpreter independently of later config`,
    () =>
      withSh(() =>
        Effect.gen(function* () {
          const instance = yield* TestInstance
          const config = yield* Config.Service
          const events = yield* EventV2Bridge.Service
          const { prompt, sessions, chat } = yield* boot()
          const updates: { shell: unknown; output: unknown }[] = []
          const decode = Schema.decodeUnknownExit(MessageV2.Event.PartUpdated.data)
          const off = yield* events.listen((event) => {
            if (event.type !== MessageV2.Event.PartUpdated.type) return Effect.void
            const data = decode(event.data)
            if (Exit.isFailure(data)) return Effect.void
            const part = data.value.part
            if (
              part.sessionID === chat.id &&
              part.type === "tool" &&
              part.state.status === "running" &&
              part.state.metadata
            ) {
              updates.push({ shell: part.state.metadata.shell, output: part.state.metadata.output })
            }
            return Effect.void
          })
          yield* Effect.addFinalizer(() => off)
          const result = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "printf interpreter" })
          yield* off

          const selected = configured ?? "/bin/sh"
          expect(completedTool(result.parts)?.state).toMatchObject({
            input: { command: "printf interpreter" },
            metadata: { shell: selected, output: "interpreter" },
            output: "interpreter",
          })
          expect(updates[0]).toEqual({ shell: selected, output: "" })
          expect(updates.some((update) => update.output === "interpreter")).toBe(true)
          expect(updates.every((update) => update.shell === selected)).toBe(true)

          const changed = configured ? "/bin/sh" : "/bin/bash"
          yield* writeConfig(instance.directory, { ...cfg, shell: changed })
          const context = yield* InstanceState.context
          yield* config.reload(InstanceState.reload([context]))
          expect((yield* config.get()).shell).toBe(changed)
          const stored = (yield* sessions.messages({ sessionID: chat.id })).find(
            (message) => message.info.id === result.info.id,
          )
          expect(completedTool(stored?.parts ?? [])?.state.metadata).toEqual({
            shell: selected,
            output: "interpreter",
          })
        }),
      ),
    { config: { ...cfg, ...(configured ? { shell: configured } : {}) } },
    10_000,
  )
}

unixNoLLMServer(
  "managed profile rejects session shell and command expansion before execution",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const { prompt, chat, run } = yield* boot()
      const previous = process.env.OPENCODE_MANAGED_PROFILE
      const marker = process.env.OPENCODE_TEST_MANAGED_MARKER
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          process.env.OPENCODE_MANAGED_PROFILE = "1"
          process.env.OPENCODE_TEST_MANAGED_MARKER = path.join(instance.directory, "managed-template-marker")
        }),
        () =>
          Effect.gen(function* () {
            const shell = yield* prompt
              .shell({ sessionID: chat.id, agent: "build", command: "touch managed-session-marker" })
              .pipe(Effect.exit)
            expect(Exit.isFailure(shell)).toBe(true)
            if (Exit.isFailure(shell))
              expect(String(Cause.squash(shell.cause))).toContain(
                "foreground validation requires descendant containment",
              )
            yield* run.assertNotBusy(chat.id)
            const command = yield* prompt
              .command({ sessionID: chat.id, command: "probe", arguments: "" })
              .pipe(Effect.exit)
            expect(Exit.isFailure(command)).toBe(true)
            if (Exit.isFailure(command))
              expect(String(Cause.squash(command.cause))).toContain("Managed execution requires a tracked runtime")
            expect(
              yield* Effect.promise(() => Bun.file(path.join(instance.directory, "managed-session-marker")).exists()),
            ).toBe(false)
            expect(
              yield* Effect.promise(() => Bun.file(path.join(instance.directory, "managed-template-marker")).exists()),
            ).toBe(false)
          }),
        () =>
          Effect.sync(() => {
            if (previous === undefined) delete process.env.OPENCODE_MANAGED_PROFILE
            else process.env.OPENCODE_MANAGED_PROFILE = previous
            if (marker === undefined) delete process.env.OPENCODE_TEST_MANAGED_MARKER
            else process.env.OPENCODE_TEST_MANAGED_MARKER = marker
          }),
      )
    }),
  { config: { ...cfg, command: { probe: { template: '!`touch "$OPENCODE_TEST_MANAGED_MARKER"`' } } } },
)

it.instance("shell rejects with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

unixNoLLMServer(
  "shell captures stdout and stderr in completed tool output",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "printf out && printf err >&2",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("out")
      expect(tool.state.output).toContain("err")
      expect(tool.state.metadata.output).toContain("out")
      expect(tool.state.metadata.output).toContain("err")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell completes a fast command on the preferred shell",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "pwd",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("pwd")
      expect(tool.state.output).toContain(dir)
      expect(tool.state.metadata.output).toContain(dir)
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return

        const { prompt, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "[[ 1 -eq 1 ]] && printf configured",
        })

        const tool = completedTool(result.parts)
        if (!tool) return
        expect(tool.state.output).toContain("configured")
      }),
    ),
  { config: { ...cfg, shell: "bash" } },
  30_000,
)

unixNoLLMServer(
  "shell commands can change directory after startup",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { directory: dir } = yield* TestInstance
        const { prompt, run, chat } = yield* boot()
        const parent = path.dirname(dir)
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "cd .. && pwd",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain(parent)
        expect(tool.state.metadata.output).toContain(parent)
        yield* run.assertNotBusy(chat.id)
      }),
    ),
  { config: cfg },
)

unixNoLLMServer(
  "shell lists files from the project directory",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      yield* writeText(path.join(dir, "README.md"), "# e2e\n")

      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command ls",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("command ls")
      expect(tool.state.output).toContain("README.md")
      expect(tool.state.metadata.output).toContain("README.md")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell captures stderr from a failing command",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command -v __nonexistent_cmd_e2e__ || echo 'not found' >&2; exit 1",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("not found")
      expect(tool.state.metadata.output).toContain("not found")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell updates running metadata before process exit",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const fiber = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "printf first && sleep 0.2 && printf second" })
          .pipe(Effect.forkChild)

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
            const taskMsg = msgs.find((item) => item.info.role === "assistant")
            const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
            if (tool?.state.status === "running" && tool.state.metadata?.output.includes("first")) {
              expect(tool.state.metadata.shell).toBe("/bin/sh")
              return true
            }
          }),
          "timed out waiting for running shell metadata",
        )

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    ),
  { config: cfg },
  30_000,
)

it.instance(
  "loop waits while shell runs and starts after shell exits",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("after-shell")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const exit = yield* Fiber.await(loop)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        expect(exit.value.parts.some((part) => part.type === "text" && part.text === "after-shell")).toBe(true)
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  10_000,
)

it.instance(
  "shell completion resumes queued loop callers",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("done")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])

      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      if (Exit.isSuccess(ea) && Exit.isSuccess(eb)) {
        expect(ea.value.info.id).toBe(eb.value.info.id)
        expect(ea.value.info.role).toBe("assistant")
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  10_000,
)

unix(
  "command ! expansion uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "bash",
          command: {
            probe: {
              template: "Probe: !`[[ 1 -eq 1 ]] && printf configured`",
            },
          },
        }))

        const { prompt, chat } = yield* boot()
        yield* llm.text("done")

        const result = yield* prompt.command({
          sessionID: chat.id,
          command: "probe",
          arguments: "",
        })

        expect(result.info.role).toBe("assistant")
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("configured")
      }),
    ),
  30_000,
)

unixNoLLMServer(
  "cancel interrupts shell and resolves cleanly",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".shell-ready")

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: ": > '.shell-ready'; sleep 30" })
          .pipe(Effect.forkChild)
        yield* pollWithTimeout(
          afs.existsSafe(ready).pipe(Effect.map((exists) => (exists ? (true as const) : undefined))),
          "shell never created readiness marker",
        )

        yield* prompt.cancel(chat.id)

        const status = yield* SessionStatus.Service
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const busy = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isSuccess(busy)).toBe(true)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
            expect(tool.state.metadata.shell).toBe("/bin/sh")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "cancel persists aborted shell result when shell ignores TERM",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".trap-ready")

        const sh = yield* prompt
          .shell({
            sessionID: chat.id,
            agent: "build",
            // Touch marker AFTER trap installs so the test waits for the actual
            // ignore-TERM state before cancelling; otherwise SIGTERM can arrive
            // before `trap` runs and the escalation path is never exercised.
            command: `trap '' TERM; touch "${ready}"; sleep 30`,
          })
          .pipe(Effect.forkChild)

        yield* Effect.gen(function* () {
          while (!(yield* afs.existsSafe(ready))) {
            yield* Effect.sleep(Duration.millis(10))
          }
        }).pipe(Effect.timeout(Duration.seconds(5)))

        yield* prompt.cancel(chat.id)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unix(
  "cancel finalizes interrupted bash tool output through normal truncation",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Interrupted bash truncation",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "run bash" }],
      })

      yield* llm.tool("bash", {
        command:
          'i=0; while [ "$i" -lt 4000 ]; do printf "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx %05d\\n" "$i"; i=$((i + 1)); done; printf truncation-ready; sleep 30',
        timeout: 30_000,
        workdir: path.resolve(dir),
      })

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant")
          const tool = assistant ? toolPart(assistant.parts) : undefined
          if (tool?.state.status === "running" && tool.state.metadata?.output.includes("truncation-ready")) return true
        }),
        "timed out waiting for truncated shell output",
      )
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(run)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isFailure(exit)) return

      const tool = completedTool(exit.value.parts)
      if (!tool) return

      expect(tool.state.metadata.truncated).toBe(true)
      expect(typeof tool.state.metadata.outputPath).toBe("string")
      expect(tool.state.output).toMatch(/\.\.\.output truncated\.\.\./)
      expect(tool.state.output).toMatch(/Full output saved to:\s+\S+/)
      expect(tool.state.output).not.toContain("Tool execution aborted")
    }),
  { git: true },
  30_000,
)

unixNoLLMServer(
  "cancel interrupts loop queued behind shell",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()

      const sh = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "sleep 30" }).pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(loop)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const tool = completedTool(exit.value.parts)
        expect(tool?.state.output).toContain("User aborted the command")
      }

      yield* Fiber.await(sh)
    }),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "shell rejects when another shell is already running",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const a = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(a)
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

// Abort signal propagation tests for inline tool execution

function hangUntilAborted(tool: { execute: (...args: any[]) => any }) {
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const aborted = yield* Deferred.make<void>()
    const original = tool.execute
    tool.execute = (_args: any, ctx: any) => {
      ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
      if (ctx.abort.aborted) succeedVoid(aborted)
      succeedVoid(ready)
      return Effect.callback<never>(() => Effect.sync(() => succeedVoid(aborted)))
    }
    const restore = Effect.addFinalizer(() => Effect.sync(() => void (tool.execute = original)))
    return { ready, aborted, restore }
  })
}

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (text/plain)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const testFile = path.join(dir, "test.txt")
      yield* writeText(testFile, "hello world")

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${testFile}`, filename: "test.txt", mime: "text/plain" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (directory)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${dir}`, filename: "dir", mime: "application/x-directory" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

// Missing file handling

withSubtaskMessagePlugin.instance(
  "managed structured subtasks are rejected before admission after plugin injection",
  () =>
    Effect.gen(function* () {
      if (process.env.OPENCODE_MANAGED_PROFILE !== "1") return
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const result = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "build",
          model: ref,
          noReply: true,
          parts: [{ type: "text", text: "Review" }],
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("Structured subtasks are unavailable")
      expect(yield* sessions.messages({ sessionID: session.id })).toEqual([])
      expect(yield* sessions.children(session.id)).toEqual([])
    }),
  { config: { ...cfg, agent: { reviewer: { mode: "primary", permission: { "*": "allow" } } } } },
)

noLLMServer.instance(
  "managed structured subtasks are rejected before admission",
  () =>
    Effect.gen(function* () {
      if (process.env.OPENCODE_MANAGED_PROFILE !== "1") return
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const queue = yield* SessionQueue.Service
      const session = yield* sessions.create({ permission: [{ permission: "*", pattern: "*", action: "allow" }] })
      const part = {
        type: "subtask" as const,
        agent: "general",
        description: "Write files",
        prompt: "Write a file",
        model: ref,
      }
      for (const noReply of [true, false]) {
        const result = yield* prompt
          .prompt({ sessionID: session.id, agent: "reviewer", model: ref, noReply, parts: [part] })
          .pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("Structured subtasks are unavailable")
      }
      const payload = { kind: "prompt" as const, agent: "reviewer", model: ref, parts: [part] }
      const submitted = yield* prompt.queueSubmit(session.id, { id: "unsafe-subtask", payload }).pipe(Effect.exit)
      expect(Exit.isFailure(submitted)).toBe(true)
      if (Exit.isFailure(submitted))
        expect(Cause.pretty(submitted.cause)).toContain("Structured subtasks are unavailable")
      expect((yield* queue.list(session.id)).items).toEqual([])
      yield* queue.enqueue(session.id, { id: "persisted-subtask", payload })
      const database = yield* Database.Service
      yield* database.db
        .update(SessionQueueTable)
        .set({ submission: JSON.stringify({ delivery: "steer" }) })
        .where(eq(SessionQueueTable.id, "persisted-subtask"))
        .run()
        .pipe(Effect.orDie)
      const converted = yield* prompt
        .queueUpdate(session.id, {
          revision: (yield* queue.list(session.id)).revision,
          mutation: { action: "convert", id: "persisted-subtask", delivery: "steer" },
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(converted)).toBe(true)
      if (Exit.isFailure(converted))
        expect(Cause.pretty(converted.cause)).toContain("Structured subtasks are unavailable")
      expect(yield* sessions.messages({ sessionID: session.id })).toEqual([])
      expect(yield* sessions.children(session.id)).toEqual([])
    }),
  { config: { ...cfg, agent: { reviewer: { mode: "primary", permission: { "*": "allow" } } } } },
)

noLLMServer.instance(
  "managed file attachments are rejected before resolution",
  () =>
    Effect.gen(function* () {
      if (process.env.OPENCODE_MANAGED_PROFILE !== "1") return
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const queue = yield* SessionQueue.Service
      const session = yield* sessions.create({})
      const secret = path.join((yield* TestInstance).directory, "secret.txt")
      yield* writeText(secret, "HOST_SECRET_ATTACHMENT")
      for (const mime of ["text/plain", "application/octet-stream"]) {
        const part = { type: "file" as const, mime, filename: "secret", url: `file://${secret}?start=1&end=1` }
        for (const noReply of [true, false]) {
          const result = yield* prompt
            .prompt({ sessionID: session.id, model: ref, noReply, parts: [part] })
            .pipe(Effect.exit)
          expect(Exit.isFailure(result)).toBe(true)
          if (Exit.isFailure(result))
            expect(Cause.pretty(result.cause)).toContain("File URL attachments are unavailable")
        }
        const result = yield* prompt
          .queueSubmit(session.id, {
            id: `unsafe-${mime}`,
            payload: { ...queuedPrompt("queued"), kind: "prompt", parts: [part] },
          })
          .pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
      }
      expect((yield* sessions.messages({ sessionID: session.id })).length).toBe(0)
      expect((yield* queue.list(session.id)).items).toEqual([])
      yield* queue.enqueue(session.id, {
        id: "persisted-unsafe",
        payload: {
          ...queuedPrompt("queued"),
          kind: "prompt",
          parts: [{ type: "file", mime: "text/plain", url: `file://${secret}` }],
        },
      })
      const converted = yield* prompt
        .queueUpdate(session.id, {
          revision: (yield* queue.list(session.id)).revision,
          mutation: { action: "convert", id: "persisted-unsafe", delivery: "steer" },
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(converted)).toBe(true)
      if (Exit.isFailure(converted))
        expect(Cause.pretty(converted.cause)).toContain("File URL attachments are unavailable")
      yield* queue.enqueue(session.id, {
        id: "resolved-unsafe",
        payload: {
          ...queuedPrompt("queued"),
          kind: "prompt",
          parts: [{ type: "file", mime: "application/octet-stream", url: `file://${secret}` }],
        },
      })
      const database = yield* Database.Service
      yield* database.db
        .update(SessionQueueTable)
        .set({ submission: JSON.stringify({ delivery: "steer" }) })
        .where(eq(SessionQueueTable.id, "resolved-unsafe"))
        .run()
        .pipe(Effect.orDie)
      const resolved = yield* prompt
        .queueUpdate(session.id, {
          revision: (yield* queue.list(session.id)).revision,
          mutation: { action: "convert", id: "resolved-unsafe", delivery: "steer" },
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(resolved)).toBe(true)
      if (Exit.isFailure(resolved))
        expect(Cause.pretty(resolved.cause)).toContain("File URL attachments are unavailable")
      // The runtime fixture is intentionally untracked; the captured attachment
      // policy remains managed even if later code mutates the environment.
      const inline = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          process.env.OPENCODE_MANAGED_PROFILE = "0"
        }),
        () =>
          Effect.gen(function* () {
            const rejected = yield* prompt
              .prompt({
                sessionID: session.id,
                model: ref,
                noReply: true,
                parts: [{ type: "file", mime: "text/plain", url: `file://${secret}` }],
              })
              .pipe(Effect.exit)
            expect(Exit.isFailure(rejected)).toBe(true)
            if (Exit.isFailure(rejected))
              expect(Cause.pretty(rejected.cause)).toContain("File URL attachments are unavailable")
            return yield* prompt.prompt({
              sessionID: session.id,
              model: ref,
              noReply: true,
              parts: [{ type: "file", mime: "text/plain", filename: "inline", url: "data:text/plain;base64,c2FmZQ==" }],
            })
          }),
        () =>
          Effect.sync(() => {
            process.env.OPENCODE_MANAGED_PROFILE = "1"
          }),
      )
      expect(JSON.stringify(inline.parts)).toContain("safe")
      expect(JSON.stringify(inline.parts)).not.toContain("HOST_SECRET_ATTACHMENT")
    }),
  { config: cfg },
)

noLLMServer.instance(
  "does not fail the prompt when a file part is missing",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "does-not-exist.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "please review @does-not-exist.ts" },
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "does-not-exist.ts",
          },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")
      const hasFailure = msg.parts.some(
        (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
      )
      expect(hasFailure).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "keeps stored part order stable when file resolution is async",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "still-missing.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "still-missing.ts",
          },
          { type: "text", text: "after-file" },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")

      const stored = yield* MessageV2.get({
        sessionID: session.id,
        messageID: msg.info.id,
      })
      const text = stored.parts.filter((part) => part.type === "text").map((part) => part.text)

      expect(text[0]?.startsWith("Called the Read tool with the following input:")).toBe(true)
      expect(text[1]?.includes("Read tool failed to read")).toBe(true)
      expect(text[2]).toBe("after-file")

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

// Special characters in filenames

noLLMServer.instance(
  "handles filenames with # character",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      yield* writeText(path.join(dir, "file#name.txt"), "special content\n")

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const parts = yield* prompt.resolvePromptParts("Read @file#name.txt")
      const fileParts = parts.filter((part) => part.type === "file")

      expect(fileParts.length).toBe(1)
      expect(fileParts[0].filename).toBe("file#name.txt")
      expect(fileParts[0].url).toContain("%23")

      const decodedPath = fileURLToPath(fileParts[0].url)
      expect(decodedPath).toBe(path.join(dir, "file#name.txt"))

      const message = yield* prompt.prompt({
        sessionID: session.id,
        parts,
        noReply: true,
      })
      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const textParts = stored.parts.filter((part) => part.type === "text")
      const hasContent = textParts.some((part) => part.text.includes("special content"))
      expect(hasContent).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { git: true, config: cfg },
)

// Regression: empty assistant turn loop

it.instance("does not loop empty assistant turns for a simple reply", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt regression" })

    yield* llm.text("packages/opencode/src/session/processor.ts")

    const result = yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "Where is SessionProcessor?" }],
    })

    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text.includes("processor.ts"))).toBe(true)

    const msgs = yield* sessions.messages({ sessionID: session.id })
    expect(msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance("records aborted errors when prompt is cancelled mid-stream", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt cancel regression" })

    yield* llm.hang

    const fiber = yield* prompt
      .prompt({
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "Cancel me" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(session.id)
    yield* prompt.cancel(session.id)

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
      if (exit.value.info.role === "assistant") {
        expect(exit.value.info.error?.name).toBe("MessageAbortedError")
      }
    }

    const msgs = yield* sessions.messages({ sessionID: session.id })
    const last = msgs.findLast((msg) => msg.info.role === "assistant")
    expect(last?.info.role).toBe("assistant")
    if (last?.info.role === "assistant") {
      expect(last.info.error?.name).toBe("MessageAbortedError")
    }
  }),
)

// Agent variant

noLLMServer.instance(
  "applies agent variant only when using agent model",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const other = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: { providerID: ProviderV2.ID.make("opencode"), modelID: ModelV2.ID.make("kimi-k2.5-free") },
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      if (other.info.role !== "user") throw new Error("expected user message")
      expect(other.info.model.variant).toBeUndefined()

      const match = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello again" }],
      })
      if (match.info.role !== "user") throw new Error("expected user message")
      expect(match.info.model).toEqual({
        providerID: ProviderV2.ID.make("test"),
        modelID: ModelV2.ID.make("test-model"),
        variant: "xhigh",
      })
      expect(match.info.model.variant).toBe("xhigh")

      const override = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        variant: "high",
        parts: [{ type: "text", text: "hello third" }],
      })
      if (override.info.role !== "user") throw new Error("expected user message")
      expect(override.info.model.variant).toBe("high")

      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      provider: {
        ...cfg.provider,
        test: {
          ...cfg.provider.test,
          models: {
            "test-model": {
              ...cfg.provider.test.models["test-model"],
              variants: { xhigh: {}, high: {} },
            },
          },
        },
      },
      agent: {
        build: {
          model: "test/test-model",
          variant: "xhigh",
        },
      },
    },
  },
)

it.live("explicit default suppresses the configured agent variant", () =>
  provideTmpdirServer(
    ({ llm }) =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "Variant selection" })
        const model = { providerID: ProviderV2.ID.make("openai"), modelID: ModelV2.ID.make("test-model") }

        yield* llm.text("configured agent variant")
        const configured = yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          model,
          parts: [{ type: "text", text: "Use the configured variant" }],
        })
        if (configured.info.role !== "assistant" || !configured.info.parentID)
          throw new Error("expected assistant reply")
        const configuredUser = yield* MessageV2.get({
          sessionID: session.id,
          messageID: configured.info.parentID,
        })
        if (configuredUser.info.role !== "user") throw new Error("expected persisted user message")
        expect(configuredUser.info.model.variant).toBe("high")

        yield* llm.text("default variant")
        const result = yield* prompt.prompt({
          sessionID: session.id,
          agent: "build",
          model,
          variant: "default",
          parts: [{ type: "text", text: "Use the default variant" }],
        })
        if (result.info.role !== "assistant" || !result.info.parentID) throw new Error("expected assistant reply")
        const stored = yield* MessageV2.get({ sessionID: session.id, messageID: result.info.parentID })
        if (stored.info.role !== "user") throw new Error("expected persisted user message")
        expect(stored.info.model.variant).toBe("default")

        const inputs = yield* llm.inputs
        const request = (text: string) =>
          inputs.find((input) => input.model === "test-model" && JSON.stringify(input.messages).includes(text))
        expect(request("Use the configured variant")).toHaveProperty("reasoning_effort", "high")
        const defaultRequest = request("Use the default variant")
        expect(defaultRequest).toBeDefined()
        expect(defaultRequest).not.toHaveProperty("reasoning_effort")

        yield* sessions.remove(session.id)
      }),
    {
      config: (url) => ({
        enabled_providers: ["openai"],
        provider: {
          openai: {
            npm: "@ai-sdk/openai-compatible",
            options: { apiKey: "test-key", baseURL: url },
            models: {
              "test-model": {
                ...cfg.provider.test.models["test-model"],
                variants: { high: { reasoningEffort: "high" } },
              },
            },
          },
        },
        agent: { build: { model: "openai/test-model", variant: "high" } },
      }),
    },
  ),
)

// Agent / command resolution errors

noLLMServer.instance(
  "unknown agent throws typed error",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Agent not found: "nonexistent-agent-xyz"')
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown agent error includes available agent names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain("build")
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown command throws typed error with available names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .command({
          sessionID: session.id,
          command: "nonexistent-command-xyz",
          arguments: "",
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Command not found: "nonexistent-command-xyz"')
          expect(err.data.message).toContain("init")
        }
      }
    }),
  30_000,
)
