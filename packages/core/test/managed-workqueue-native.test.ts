import { expect } from "bun:test"
import { ai, LanguageModel } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import path from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import { sql } from "drizzle-orm"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { aiClient } from "../src/effect/app-node-platform.js"
import { Agent } from "../src/agent.js"
import { Bus } from "../src/bus.js"
import { Database } from "../src/database/database.js"
import { Location } from "../src/location.js"
import { LocationServiceMap } from "../src/location-service-map.js"
import { ManagedAccess } from "../src/managed-access.js"
import { ManagedWorkspace } from "../src/managed-workspace.js"
import { ManagedCommand } from "../src/managed-command.js"
import { ManagedCommandTable } from "../src/managed-command.sql.js"
import { ManagedProfile } from "../src/managed-profile.js"
import { ManagedWorkQueue } from "../src/mcp/managed-workqueue.js"
import { Permission } from "../src/permission.js"
import { PluginSupervisor } from "../src/plugin/supervisor.js"
import { AbsolutePath } from "../src/schema.js"
import { Session } from "../src/session.js"
import { SessionExecution } from "../src/session/execution.js"
import { SessionExecutionStore } from "../src/session/execution/store.js"
import { SessionMessage } from "../src/session/message.js"
import { SessionProjector } from "../src/session/projector.js"
import { SessionStore } from "../src/session/store.js"
import { SessionTable } from "../src/session/sql.js"
import { SessionRunner } from "../src/session/runner/index.js"
import { SessionRunnerLLM } from "../src/session/runner/llm.js"
import { SessionRunnerModel } from "../src/session/runner/model.js"
import { SessionStep } from "../src/session/runner/step.js"
import { Snapshot } from "../src/snapshot.js"
import { Tool } from "../src/tool.js"
import { ToolOutput } from "../src/tool-output.js"
import { Config } from "../src/config.js"
import { Job } from "../src/job.js"
import { Model } from "../src/model.js"
import { SubagentJob } from "../src/session/subagent-job.js"
import { SessionInbox } from "../src/session/inbox.js"
import { SessionChild } from "../src/session/child.js"
import { SubagentTool } from "../src/tool/plugin/subagent.js"
import { ManagedWorkQueueTool } from "../src/tool/plugin/managed-workqueue.js"
import { tempGlobalLayer } from "./fixture/global.js"
import { offlineModels } from "./fixture/models.js"
import { workQueueFixture } from "./fixture/workqueue.js"
import { testEffect } from "./lib/effect.js"
import { registerToolPlugin } from "./lib/tool.js"

const it = testEffect(Layer.empty)

const scenarios = [
  ...(
    [
      "success",
      "stale",
      "missing",
      "absent",
      "invalid",
      "nonmanaged",
      "foreign",
      "unbound",
      "deny",
      "edit-deny",
      "parent-deny",
      "child-deny",
      "child-allow",
      "parent-selected-other",
      "parent-revoked",
      "child-revoked",
      "stop",
      "retire",
      "commit-failure",
      "503",
      "isError",
      "oversize",
      "lost-reply",
      "truncate",
      "presentation-failure",
      "concurrent",
      "ask-allow",
      "ask-reject",
    ] as const
  ).map((mode) => ({ mode, name: "wq_get_work" })),
  { mode: "reopened-read" as const, name: "wq_get_work" },
  { mode: "reopened-write" as const, name: "wq_claim_work" },
  { mode: "changed-policy" as const, name: "wq_claim_work" },
  ...ManagedWorkQueue.TOOL_NAMES.flatMap((name) => [
    { mode: "named-allow" as const, name },
    { mode: "named-deny" as const, name },
  ]),
]
for (const scenario of scenarios) {
  const mode = scenario.mode
  it.live(`native WorkQueue execution and exact leaf permission: ${mode} ${scenario.name}`, () =>
    Effect.gen(function* () {
      const reply = Promise.withResolvers<void>()
      const reopened = mode === "reopened-read" || mode === "reopened-write" || mode === "changed-policy"
      let readonlyNames: readonly string[] = []
      const held = mode === "stop" || mode === "retire" || mode === "commit-failure"
      const fixture = yield* Effect.acquireRelease(
        Effect.promise(() =>
          workQueueFixture({
            name: scenario.name,
            call: async (id) => {
              if (held) await reply.promise
              if (mode === "503") return new Response("synthetic unavailable", { status: 503 })
              if (mode === "lost-reply") return new Response("{", { headers: { "content-type": "application/json" } })
              return Response.json({
                jsonrpc: "2.0",
                id,
                result: {
                  ...(mode === "isError" ? { isError: true } : {}),
                  content: [
                    {
                      type: "text",
                      text:
                        mode === "oversize"
                          ? "x".repeat(1024 * 1024)
                          : mode === "truncate" || mode === "presentation-failure"
                            ? "x".repeat(100_000)
                            : "synthetic native completion",
                    },
                  ],
                },
              })
            },
          }),
        ),
        (f) => Effect.promise(() => f[Symbol.asyncDispose]()),
      )
      const model = SessionRunnerModel.resolved(
        LanguageModel.make({
          id: "test",
          provider: "test",
          api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
        }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          limit: { context: 100_000, output: 1_000 },
          cost: [],
        },
      )
      let captured: SessionExecutionStore.Permit | undefined
      let approval: Permission.Request | undefined
      const permits: SessionExecutionStore.Permit[] = []
      let available: string[] = []
      const plugins = makeLocationNode({
        name: "test/workqueue-plugin",
        layer: Layer.effectDiscard(
          Effect.gen(function* () {
            const agents = yield* Agent.Service
            yield* agents.transform((editor) => {
              editor.update(Agent.defaultID, (agent) => {
                agent.permissions = [
                  { action: "*", resource: "*", effect: "allow" },
                  ...(mode === "parent-deny" || mode === "parent-selected-other"
                    ? [{ action: "wq_*", resource: "*", effect: "deny" as const }]
                    : []),
                ]
              })
              editor.update(Agent.ID.make("reviewer"), (agent) => {
                agent.mode = "subagent"
                agent.permissions = [
                  { action: "*", resource: "*", effect: "allow" },
                  ...(mode === "child-deny" ? [{ action: "wq_*", resource: "*", effect: "deny" as const }] : []),
                ]
              })
            })
            yield* registerToolPlugin(ManagedWorkQueueTool.Plugin)
            yield* registerToolPlugin(SubagentTool.Plugin, {}, () => Effect.succeed({ dispose: Effect.void }))
          }),
        ).pipe(
          Layer.provide(
            Layer.succeed(
              ManagedWorkQueueTool.OperatorPolicy,
              mode === "absent"
                ? undefined
                : mode === "invalid"
                  ? "invalid"
                  : reopened
                    ? JSON.stringify({ ...JSON.parse(fixture.raw), issueId: "TEST-1" })
                    : fixture.raw,
            ),
          ),
          Layer.provide(
            Layer.effect(
              ManagedAccess.Policy,
              Effect.sync(() => readonlyNames),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              ManagedWorkspace.Policy,
              reopened || mode === "unbound" ? { directory: fixture.directory } : undefined,
            ),
          ),
          Layer.provide(
            Layer.succeed(ManagedProfile.Policy, ManagedProfile.capture(mode === "nonmanaged" ? undefined : "1", "[]")),
          ),
        ),
        deps: [
          ManagedCommand.node,
          Location.node,
          Permission.node,
          Agent.node,
          SessionStore.node,
          Database.node,
          Bus.node,
          Tool.node,
          Config.node,
          Job.node,
          Model.node,
          Session.node,
          SubagentJob.node,
          SessionExecution.node,
        ],
      })
      const runner = makeLocationNode({
        service: SessionRunner.Service,
        layer: Layer.effect(
          SessionRunner.Service,
          Effect.gen(function* () {
            const steps = yield* SessionStep.make
            const registry = yield* Tool.Service
            const db = (yield* Database.Service).db
            const ownership = yield* SessionExecutionStore.make(db)
            const store = yield* SessionStore.Service
            const bus = yield* Bus.Service
            const permission = yield* Permission.Service
            const inbox = yield* SessionInbox.Service
            return SessionRunner.Service.of({
              drain: (input) =>
                Effect.gen(function* () {
                  yield* input.execution?.prepare(Effect.void) ?? Effect.void
                  yield* input.execution?.ready ?? Effect.void
                  captured = input.execution?.managed
                  if (captured) permits.push(captured)
                  const session = yield* store.get(input.sessionID)
                  const delegated =
                    reopened ||
                    [
                      "parent-deny",
                      "child-deny",
                      "child-allow",
                      "parent-selected-other",
                      "parent-revoked",
                      "child-revoked",
                    ].includes(mode)
                  if (session?.parentID)
                    yield* SessionInbox.promote(db, bus, input.sessionID, "input").pipe(
                      Effect.provideService(SessionInbox.Service, inbox),
                    )
                  const tools = yield* registry.snapshot()
                  available = tools.definitions.map((tool) => tool.name)
                  if (session && ((reopened && session.parentID) || mode === "named-allow")) {
                    expect(available).toContain(scenario.name)
                    const advertised = yield* registry
                      .snapshot(Permission.Policy.fromRules(session.permissions ?? []), {
                        authority: {
                          sessionID: session.id,
                          agent: session.agent,
                        },
                      })
                      .pipe(Effect.provideService(ManagedAccess.Policy, readonlyNames))
                    available = advertised.definitions.map((tool) => tool.name)
                    if (mode === "changed-policy" && readonlyNames.length === 0)
                      return SessionRunner.DrainResult.Complete()
                  }
                  yield* steps.attempt({
                    execution: input.execution,
                    sessionID: input.sessionID,
                    assistantMessageID: SessionMessage.ID.create(),
                    agent: session?.agent ?? Agent.defaultID,
                    model,
                    isLocationClosed: () => false,
                    prepared: {
                      request: ai.request({
                        model: model.model,
                        prompt:
                          delegated && !session?.parentID ? "Delegate controlled WorkQueue" : "Controlled WorkQueue",
                      }),
                      options: {},
                      retry: () => Effect.void,
                      executeTool: (call) =>
                        Effect.gen(function* () {
                          if (session?.parentID && mode === "parent-selected-other")
                            yield* db
                              .update(SessionTable)
                              .set({ agent: Agent.ID.make("reviewer") })
                              .where(sql`id = ${session.parentID}`)
                              .pipe(Effect.orDie)
                          if (session?.parentID && mode === "parent-revoked")
                            yield* db
                              .run(
                                sql`UPDATE session_execution SET state = 'cancelled', desired_active = 0, fence = fence + 1 WHERE session_id = ${session.parentID}`,
                              )
                              .pipe(Effect.orDie)
                          if (session?.parentID && mode === "child-revoked")
                            yield* db
                              .run(sql`UPDATE session_child SET current = 0 WHERE child_id = ${session.id}`)
                              .pipe(Effect.orDie)
                          if (mode === "stale" && captured) {
                            yield* db
                              .run(
                                sql`UPDATE session_execution SET fence = fence + 1 WHERE session_id = ${input.sessionID}`,
                              )
                              .pipe(Effect.orDie)
                            expect(yield* ownership.valid(captured)).toBe(false)
                          }
                          if (mode === "ask-allow" || mode === "ask-reject")
                            return yield* Effect.scoped(
                              Effect.gen(function* () {
                                const asked = yield* Deferred.make<Permission.Request>()
                                const unsubscribe = yield* bus.listen((event) =>
                                  event.type === Permission.Event.Asked.type
                                    ? Deferred.succeed(
                                        asked,
                                        Schema.decodeUnknownSync(Permission.Request)(event.data),
                                      ).pipe(Effect.asVoid)
                                    : Effect.void,
                                )
                                yield* Effect.addFinalizer(() => unsubscribe)
                                const invoking = yield* tools.execute(call).pipe(Effect.forkScoped)
                                const request = yield* Deferred.await(asked).pipe(
                                  Effect.raceFirst(
                                    Fiber.join(invoking).pipe(
                                      Effect.andThen(Effect.die("Unexpected completion before approval")),
                                    ),
                                  ),
                                )
                                approval = request
                                expect(request).toMatchObject({
                                  action: scenario.name,
                                  resources: ["TEST"],
                                  sessionID: input.sessionID,
                                  source: { type: "tool", id: "wq-call" },
                                })
                                expect(fixture.messages).not.toContain("tools/call")
                                expect(yield* db.select().from(ManagedCommandTable).pipe(Effect.orDie)).toHaveLength(0)
                                yield* permission
                                  .reply({ requestID: request.id, reply: mode === "ask-allow" ? "once" : "reject" })
                                  .pipe(Effect.orDie)
                                return yield* Fiber.join(invoking)
                              }),
                            )
                          return yield* tools
                            .execute(call)
                            .pipe(
                              mode === "missing"
                                ? Effect.provideService(ManagedCommand.Current, undefined)
                                : (effect) => effect,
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
        deps: [
          Bus.node,
          Database.node,
          SessionStore.node,
          SessionInbox.node,
          Permission.node,
          Tool.node,
          ToolOutput.node,
          Snapshot.node,
          aiClient,
        ],
      })
      const llm = TestLLM.testLayer({})
      const layer = Layer.merge(
        llm,
        AppNodeBuilder.build(
          LayerNode.group([
            Global.node,
            LocationServiceMap.node,
            Database.node,
            Bus.node,
            Job.node,
            SessionStore.node,
            Session.node,
            SessionExecution.node,
            SessionProjector.node,
          ]),
          [
            Global.node.replace(tempGlobalLayer),
            Database.node.replace(Database.configured({ path: path.join(fixture.directory, "execution.sqlite") })),
            offlineModels,
            SessionRunnerModel.node.replace(
              Layer.succeed(SessionRunnerModel.Service, {
                select: () =>
                  Effect.succeed({ info: Model.Info.default(model.ref.providerID, model.ref.id), variant: undefined }),
                resolve: () => Effect.succeed(model),
              }),
            ),
            PluginSupervisor.node.replace(plugins),
            SessionRunnerLLM.node.replace(runner),
            Snapshot.node.replace(Snapshot.noopLayer),
            aiClient.replace(llm),
          ],
        ),
      )
      const parent = reopened
        ? yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const db = (yield* Database.Service).db
            const session = yield* sessions.create({
              location: Location.Ref.make({ directory: AbsolutePath.make(fixture.directory) }),
              model: model.ref,
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
            })
            if (mode !== "changed-policy") {
              yield* ManagedAccess.classify(db, session.id, { agent: "reviewer", policies: [] })
              return session
            }
            const synthetic = yield* TestLLM.Test
            yield* synthetic.serve(() =>
              TestLLM.toolCall("delegate-call", "subagent", {
                agent: "reviewer",
                description: "Controlled child",
                prompt: "Call the synthetic queue",
              }),
            )
            const execution = yield* SessionExecution.Service
            yield* execution.resume(session.id)
            const store = yield* SessionStore.Service
            const bus = yield* Bus.Service
            const children = yield* SessionChild.make(db, store, bus)
            const [link] = yield* children.links(session.id)
            if (!link) return yield* Effect.die("Missing original delegation")
            const jobs = yield* Job.Service
            yield* jobs.wait({ id: `child:${link.child_id}:${link.prompt_id}` })
            expect(available).toContain(scenario.name)
            yield* db
              .update(SessionTable)
              .set({ agent: Agent.ID.make("reviewer") })
              .where(sql`id = ${session.id}`)
            return session
          }).pipe(Effect.provide(layer), Effect.scoped)
        : undefined
      if (mode === "changed-policy") readonlyNames = [Agent.defaultID]
      yield* Effect.gen(function* () {
        const synthetic = yield* TestLLM.Test
        yield* synthetic.serve((request) =>
          JSON.stringify(request).includes("Delegate controlled")
            ? TestLLM.toolCall("delegate-call", "subagent", {
                agent: "reviewer",
                description: "Controlled child",
                prompt: "Call the synthetic queue",
              })
            : TestLLM.toolCall("wq-call", scenario.name, { issueId: "TEST-1" }),
        )
        const sessions = yield* Session.Service
        const execution = yield* SessionExecution.Service
        const db = (yield* Database.Service).db
        const store = yield* SessionStore.Service
        if (mode === "foreign") yield* Effect.promise(() => mkdir(path.join(fixture.directory, "foreign")))
        const session =
          parent ??
          (yield* sessions.create({
            location: Location.Ref.make({
              directory: AbsolutePath.make(
                mode === "foreign" ? path.join(fixture.directory, "foreign") : fixture.directory,
              ),
            }),
            model: model.ref,
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              ...(mode === "ask-allow" || mode === "ask-reject"
                ? [{ action: scenario.name, resource: "*", effect: "ask" as const }]
                : []),
              ...(["deny", "edit-deny", "named-deny"].includes(mode) ||
              (mode === "named-allow" && ManagedWorkQueue.isReadOnly(scenario.name))
                ? [
                    {
                      action: mode === "deny" ? "wq_*" : mode === "named-deny" ? scenario.name : "edit",
                      resource: "*",
                      effect: "deny" as const,
                    },
                  ]
                : []),
            ],
          }))
        if (mode === "presentation-failure") {
          const global = yield* Global.Service
          yield* Effect.promise(async () => {
            await mkdir(global.data, { recursive: true })
            await writeFile(path.join(global.data, ToolOutput.DIRECTORY), "not a directory")
          })
        }
        if (mode === "commit-failure") {
          yield* db.run(sql`CREATE TABLE _wq_parent(id TEXT PRIMARY KEY)`)
          yield* db.run(sql`CREATE TABLE _wq_commit(id TEXT REFERENCES _wq_parent(id) DEFERRABLE INITIALLY DEFERRED)`)
          yield* db.run(
            sql`CREATE TRIGGER wq_commit_failure AFTER UPDATE OF state ON managed_command WHEN NEW.state = 'running' BEGIN INSERT INTO _wq_commit VALUES ('missing'); END`,
          )
        }
        if (mode === "changed-policy") {
          const bus = yield* Bus.Service
          const children = yield* SessionChild.make(db, store, bus)
          const [link] = yield* children.links(session.id)
          if (!link) return yield* Effect.die("Missing reopened delegation")
          expect(yield* children.validate(link)).toBe(true)
          expect(yield* ManagedAccess.recorded(db, session.id)).toBe(false)
          expect(yield* ManagedAccess.recorded(db, link.child_id)).toBe(false)
          const child = yield* store.get(link.child_id)
          if (!child) return yield* Effect.die("Missing reopened child")
          const locations = yield* LocationServiceMap.Service
          const tools = yield* Effect.gen(function* () {
            const registry = yield* Tool.Service
            const catalog = yield* registry.snapshot()
            expect(catalog.definitions.map((tool) => tool.name)).toContain(scenario.name)
            return yield* registry.snapshot(undefined, {
              authority: { sessionID: child.id, agent: child.agent },
            })
          }).pipe(
            Effect.provide(locations.get(child.location)),
            Effect.provideService(ManagedAccess.Policy, readonlyNames),
          )
          expect(tools.definitions.map((tool) => tool.name)).not.toContain(scenario.name)
          expect(fixture.messages).not.toContain("tools/call")
          return
        }
        const running = yield* execution.resume(session.id).pipe(Effect.forkScoped)
        if (held) {
          yield* Effect.promise(() => fixture.arrived)
          if (mode === "stop") expect(yield* execution.interrupt(session.id)).toBe(true)
          if (mode === "retire") expect((yield* execution.retire(session.id)).commandStatus).toBe("draining")
          expect(yield* execution.isActive(session.id)).toBe(true)
          expect(running.pollUnsafe()).toBeUndefined()
          expect(yield* ManagedCommand.unresolved(db, session.id)).toBe(true)
          reply.resolve()
        }
        const outcome = yield* Fiber.await(running)
        if (mode === "stale") {
          expect(Exit.isFailure(outcome)).toBe(true)
          if (Exit.isFailure(outcome)) {
            const failure = Cause.pretty(outcome.cause)
            expect(failure).toContain("Stale provider attempt publication refused")
            expect(failure).toContain("Execution settlement fence lost")
          }
        }
        if (mode === "concurrent") {
          const other = yield* sessions.create({
            location: session.location,
            model: model.ref,
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          })
          yield* Effect.all([execution.resume(session.id), execution.resume(other.id)], { concurrency: "unbounded" })
          const concurrent = yield* db.select().from(ManagedCommandTable)
          expect(concurrent).toHaveLength(3)
          expect(new Set(concurrent.map((row) => row.execution_id)).size).toBe(3)
          for (const row of concurrent)
            expect(
              permits.some(
                (permit) =>
                  permit.session_id === row.session_id &&
                  permit.id === row.execution_id &&
                  permit.fence === row.fence &&
                  permit.owner === row.owner,
              ),
            ).toBe(true)
          return
        }
        const allowed = [
          "success",
          "edit-deny",
          "child-allow",
          "reopened-read",
          "stop",
          "retire",
          "commit-failure",
          "503",
          "isError",
          "oversize",
          "lost-reply",
          "truncate",
          "presentation-failure",
          "named-allow",
          "ask-allow",
        ].includes(mode)
        const uncertain = ["503", "isError", "oversize", "lost-reply"].includes(mode)
        if (mode === "ask-allow" || mode === "ask-reject") {
          expect(approval?.source).toBeDefined()
          if (!approval?.source) return yield* Effect.die("Native WorkQueue approval was not requested")
          const store = yield* SessionStore.Service
          expect((yield* store.message(SessionMessage.ID.make(approval.source.messageID)))?.sessionID).toBe(session.id)
        }
        if (
          reopened ||
          [
            "parent-deny",
            "child-deny",
            "child-allow",
            "parent-selected-other",
            "parent-revoked",
            "child-revoked",
          ].includes(mode)
        ) {
          const store = yield* SessionStore.Service
          const bus = yield* Bus.Service
          const children = yield* SessionChild.make(db, store, bus)
          const link = (yield* children.links(session.id))[0]
          expect(link).toBeDefined()
          if (!link) return yield* Effect.die("Native subagent did not create a link")
          const jobs = yield* Job.Service
          yield* jobs.wait({ id: `child:${link.child_id}:${link.prompt_id}` })
          expect(yield* children.validate(link)).toBe(mode !== "parent-revoked" && mode !== "child-revoked")
          const childMessages = (yield* store.context(link.child_id)).filter((message) => message.type === "assistant")
          expect(childMessages).toHaveLength(1)
          expect(childMessages[0]).toMatchObject({
            agent: "reviewer",
            content: [{ type: "tool", name: scenario.name, state: { status: allowed ? "completed" : "error" } }],
          })
        }
        const rows = yield* db.select().from(ManagedCommandTable)
        expect(rows).toHaveLength(allowed ? 1 : 0)
        expect(fixture.messages.filter((method) => method === "tools/call")).toHaveLength(allowed ? 1 : 0)
        if (mode === "reopened-write") expect(available).not.toContain(scenario.name)
        else if (["absent", "invalid", "nonmanaged", "foreign", "unbound"].includes(mode)) {
          expect(available).not.toContain("wq_get_work")
          expect(fixture.messages).toEqual([])
        } else expect(available).toContain(scenario.name)
        if (allowed) {
          expect(rows[0]).toMatchObject({
            state: uncertain ? "unknown" : "confirmed",
            execution_id: captured?.id,
            owner: captured?.owner,
            fence: captured?.fence,
          })
          expect(JSON.parse(rows[0]?.evidence ?? "null")).toMatchObject({
            kind: "workqueue",
            dispatched: true,
            cleanup: uncertain ? "failed" : "confirmed",
          })
          expect(yield* ManagedCommand.unresolved(db, session.id)).toBe(uncertain)
          if (mode === "retire") expect((yield* execution.retire(session.id)).commandStatus).toBe("unknown")
          if (mode === "commit-failure") {
            const messages = yield* store.context(session.id)
            expect(messages.find((message) => message.type === "assistant")).toMatchObject({
              content: [
                {
                  type: "tool",
                  state: {
                    status: "error",
                    error: { message: "Failed to execute statement" },
                  },
                },
              ],
            })
          }
          if (uncertain) {
            yield* execution.configureRuntime(true)
            yield* execution.requestRuntime("restart")
            expect(yield* execution.runtimeStatus).toMatchObject({ phase: "draining" })
            expect(fixture.messages.filter((method) => method === "tools/call")).toHaveLength(1)
          }
          if (mode === "presentation-failure") {
            const messages = yield* store.context(session.id)
            expect(messages.find((message) => message.type === "assistant")).toMatchObject({
              content: [
                {
                  type: "tool",
                  state: {
                    status: "completed",
                    metadata: { confirmation: "confirmed", truncated: true },
                    content: expect.arrayContaining([
                      expect.objectContaining({ text: expect.stringContaining("full output could not be saved") }),
                    ]),
                  },
                },
              ],
            })
            return
          }
          if (held) return
          const message = (yield* store.context(rows[0]!.session_id)).find((message) => message.type === "assistant")
          expect(message).toMatchObject({
            content: [
              {
                type: "tool",
                name: scenario.name,
                state: {
                  status: "completed",
                  metadata: {
                    project: "TEST",
                    commandID: rows[0]?.id,
                    confirmation: uncertain ? "unknown" : "confirmed",
                    cleanup: uncertain ? "failed" : "confirmed",
                    ...(uncertain ? { error: expect.stringContaining("outcome is unknown") } : {}),
                    truncated: mode === "truncate",
                    readOnly: ManagedWorkQueue.isReadOnly(scenario.name),
                  },
                },
              },
            ],
          })
        }
      }).pipe(Effect.provide(layer))
    }),
  )
}
