import { describe, expect } from "bun:test"
import path from "path"
import { AI, LanguageModel, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Event } from "@opencode/schema/event"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionBackground } from "@opencode/core/session/background"
import { SessionRetirement } from "@opencode/core/session/retirement"
import { ManagedCommand } from "@opencode/core/managed-command"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import {
  SessionChildTable,
  SessionDeletedChildReportTable,
  SessionExecutionTable,
} from "@opencode/core/session/execution/sql"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionInboxTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { Shell } from "@opencode/core/shell"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Tool } from "@opencode/core/tool"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ShellSelect } from "@opencode/core/shell/select"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { and, eq, sql } from "drizzle-orm"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Schedule, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { registerToolPlugin } from "./lib/tool"

const e2e = testEffect(Layer.empty)

const pluginSupervisor = makeLocationNode({
  name: "test/subagent-idle-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* registerToolPlugin(ShellTool.Plugin)
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Database.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Job.node,
    Location.node,
    Model.node,
    Permission.node,
    PluginHooks.node,
    Session.node,
    SessionExecution.node,
    SessionStore.node,
    SessionRetirement.node,
    ManagedCommand.node,
    Shell.node,
    RipgrepBinary.node,
    ShellSelect.node,
    Bus.node,
    SubagentJob.node,
    Tool.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  SessionRestart.node,
  SessionInbox.node,
  LocationServiceMap.node,
  SessionStore.node,
  KV.node,
])

const modelLayer = Layer.succeed(
  SessionRunnerModel.Service,
  SessionRunnerModel.Service.of({
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: (_session, _available, request) =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          LanguageModel.make({
            id: request.agent,
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        ),
      ),
  }),
)

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("parent ack", "parent-ack") })

const beforeLinkedAdmission = (before: Effect.Effect<unknown>, after: Effect.Effect<unknown> = Effect.void) =>
  makeGlobalNode({
    service: SessionInbox.Service,
    layer: Layer.effect(
      SessionInbox.Service,
      Effect.gen(function* () {
        const inbox = yield* SessionInbox.Service
        const admit: typeof inbox.admit = (request) => {
          const item: SessionInbox.Item = request.item
          if (request.commit && item.type === "synthetic" && item.payload.metadata?.source === "subagent")
            return before.pipe(Effect.andThen(inbox.admit(request).pipe(Effect.ensuring(after))))
          return inbox.admit(request)
        }
        return { ...inbox, admit }
      }).pipe(Effect.provide(SessionInbox.layer)),
    ),
    deps: [Database.node, Bus.node],
  })

/** Linked delivery waits for idle. Hold the direct report inside the child's settlement instead. */
const holdInbox = (reached: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  makeGlobalNode({
    service: SessionInbox.Service,
    layer: Layer.effect(
      SessionInbox.Service,
      Effect.gen(function* () {
        const inner = yield* SessionInbox.Service
        const admit: typeof inner.admit = (request) =>
          !request.commit && request.item.type === "synthetic"
            ? Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(inner.admit(request)),
              )
            : inner.admit(request)
        return { ...inner, admit }
      }).pipe(Effect.provide(SessionInbox.layer)),
    ),
    deps: [Database.node, Bus.node],
  })

type Snapshot = { readonly file: string; readonly ready: Deferred.Deferred<void>; parentID?: Session.ID }

// Keep the SQLite image at acknowledgement, before the caller can ring the parent's doorbell.
const snapshotOnAck = (snapshot: Snapshot) =>
  makeGlobalNode({
    service: Job.Service,
    deps: [Database.node],
    layer: Layer.effect(
      Job.Service,
      Effect.gen(function* () {
        const jobs = yield* Job.make
        const database = yield* Database.Service
        return Job.Service.of({
          ...jobs,
          completeBackground: (id, parent) =>
            Effect.gen(function* () {
              yield* jobs.completeBackground(id, parent)
              if (!parent || (snapshot.parentID && parent !== snapshot.parentID)) return
              yield* database.db.run(sql`VACUUM INTO ${snapshot.file}`).pipe(Effect.orDie)
              yield* Deferred.succeed(snapshot.ready, undefined)
            }),
        })
      }),
    ),
  })

const crashInbox = (crashed: Deferred.Deferred<void>) =>
  beforeLinkedAdmission(
    Deferred.succeed(crashed, undefined).pipe(
      Effect.andThen(Effect.die(new Error("simulated crash before linked subagent admission"))),
    ),
  )

type InboxNode = ReturnType<typeof beforeLinkedAdmission>

const blocked = Effect.fnUntraced(function* (...events: readonly StreamEvent[]) {
  const started = yield* Deferred.make<void>()
  return {
    started: Deferred.await(started),
    response: Stream.fromIterable(events).pipe(
      Stream.concat(Stream.unwrap(Deferred.succeed(started, undefined).pipe(Effect.as(Stream.never)))),
    ),
  }
})

const script = (responses: Record<string, ReadonlyArray<TestLLM.Response>>) => {
  const queues = new Map(Object.entries(responses).map(([agent, queue]) => [agent, [...queue]]))
  return (request: { readonly model: { readonly id: string } }) => {
    const next = queues.get(request.model.id)?.shift()
    if (next) return next
    return TestLLM.text("unexpected request", "unexpected")
  }
}

const boot = (
  scope: Scope.Scope,
  input: {
    readonly database: string
    readonly global: Context.Context<Global.Service>
    readonly llm: Context.Context<AI.Service>
    readonly inbox?: InboxNode
    readonly snapshotOnAck?: Snapshot
    readonly replacements?: ReadonlyArray<LayerNode.Replacement>
  },
) =>
  Effect.gen(function* () {
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Database.configured({ path: input.database })),
        Global.node.replace(Layer.succeedContext(input.global)),
        offlineModels,
        PluginSupervisor.node.replace(pluginSupervisor),
        LayerNodePlatform.aiClient.replace(Layer.succeedContext(input.llm)),
        SessionRunnerModel.node.replace(modelLayer),
        ...(input.inbox ? [SessionInbox.node.replace(input.inbox)] : []),
        ...(input.snapshotOnAck ? [Job.node.replace(snapshotOnAck(input.snapshotOnAck))] : []),
        ...(input.replacements ?? []),
      ]),
      scope,
    )
    return {
      context,
      sessions: Context.get(context, Session.Service),
      execution: Context.get(context, SessionExecution.Service),
      jobs: Context.get(context, Job.Service),
      restart: Context.get(context, SessionRestart.Service),
      database: Context.get(context, Database.Service),
      store: Context.get(context, SessionStore.Service),
      locations: Context.get(context, LocationServiceMap.Service),
    }
  })

type HarnessInput = {
  readonly config?: Record<string, unknown>
  readonly inbox?: InboxNode
  readonly replacements?: ReadonlyArray<LayerNode.Replacement>
}

const setup = Effect.fnUntraced(function* (input?: HarnessInput) {
  const dir = yield* tmpdirScoped()
  if (input?.config)
    yield* Effect.promise(() => Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify(input.config)))
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const global = yield* Layer.buildWithScope(tempGlobalLayer, yield* Effect.scope)
  const llmContext = yield* Layer.buildWithScope(llmLayer, yield* Effect.scope)
  return {
    dir,
    location,
    global,
    llmContext,
    llm: Context.get(llmContext, TestLLM.Test),
    database: path.join(dir.path, "session.sqlite"),
  }
})

const prepareLocation = (
  app: { readonly locations: Context.Service.Shape<typeof LocationServiceMap.Service> },
  location: Location.Ref,
) =>
  Effect.gen(function* () {
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(app.locations.get(location)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        for (const id of ["build", "reviewer", "fallback"]) {
          editor.update(Agent.ID.make(id), (agent) => {
            agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
          })
        }
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.mode = "primary"
        })
        for (const id of ["reviewer", "fallback"]) {
          editor.update(Agent.ID.make(id), (agent) => {
            agent.mode = "subagent"
          })
        }
      }),
    ).pipe(Effect.provide(app.locations.get(location)))
  })

const harness = Effect.fnUntraced(function* (input?: HarnessInput) {
  const base = yield* setup(input)
  const app = yield* boot(yield* Effect.scope, {
    database: base.database,
    global: base.global,
    llm: base.llmContext,
    inbox: input?.inbox,
    replacements: input?.replacements,
  })
  yield* prepareLocation(app, base.location)
  const registry = yield* Tool.Service.pipe(Effect.provide(app.locations.get(base.location)))
  const parent = yield* app.sessions.create({
    location: base.location,
    model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
  })
  const call = (id: string, input?: Record<string, unknown>) => callSubagent(app, base.llm, parent.id, id, input)
  return { ...base, ...app, registry, parent, call }
})

const callSubagent = Effect.fnUntraced(function* (
  app: { readonly sessions: Session.Interface; readonly database: Database.Interface },
  llm: TestLLM.TestInterface,
  sessionID: Session.ID,
  callID: string,
  overrides?: Record<string, unknown>,
) {
  const input = { agent: "reviewer", description: "review", prompt: "review this", ...overrides }
  yield* app.sessions.wait(sessionID)
  yield* llm.push(TestLLM.toolCall(callID, SubagentTool.name, input))
  yield* app.sessions.prompt({ sessionID, text: `Launch ${input.description}` })
  yield* app.sessions.wait(sessionID)
  const assistant = (yield* app.sessions.context(sessionID)).find(
    (message) =>
      message.type === "assistant" && message.content.some((part) => part.type === "tool" && part.id === callID),
  )
  const tool =
    assistant?.type === "assistant"
      ? assistant.content.find((part) => part.type === "tool" && part.id === callID)
      : undefined
  if (tool?.type !== "tool" || tool.state.status !== "completed")
    return yield* Effect.die(new Error(`Native subagent tool ${callID} did not complete: ${JSON.stringify(tool)}`))
  const metadata = Schema.decodeUnknownSync(
    Schema.Struct({ sessionID: Session.ID, status: Schema.Literal("running") }),
  )(tool.state.metadata)
  const link = yield* app.database.db
    .select()
    .from(SessionChildTable)
    .where(and(eq(SessionChildTable.parent_id, sessionID), eq(SessionChildTable.parent_call_id, callID)))
    .get()
    .pipe(Effect.orDie)
  expect(link).toMatchObject({
    child_id: metadata.sessionID,
    parent_message_id: assistant?.id,
    original_input: input,
    source: "tool",
    mode: "background",
  })
  if (!link) return yield* Effect.die(new Error(`Missing persisted child link for ${callID}`))
  return { status: tool.state.status, metadata, link, jobID: `child:${link.child_id}:${link.prompt_id}` }
})

const deliveredReports = (app: { readonly sessions: Session.Interface }, sessionID: Session.ID) =>
  app.sessions
    .context(sessionID)
    .pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "synthetic" && message.metadata?.source === "subagent"
            ? [{ id: message.id, text: message.text, metadata: message.metadata }]
            : [],
        ),
      ),
    )

const retainedReports = (app: { readonly database: Database.Interface }) =>
  app.database.db.select().from(SessionDeletedChildReportTable).all().pipe(Effect.orDie)

// Boot may filter out a notice or fork its delivery. Join the latter even if the parent is still idle.
const noticeAttempt = Effect.fnUntraced(function* (before: Effect.Effect<unknown> = Effect.void, target?: Session.ID) {
  const done = yield* Deferred.make<void>()
  let scheduled = false
  const node = SessionExecution.node.mapLayer((layer) =>
    Layer.effect(
      SessionExecution.Service,
      Effect.gen(function* () {
        const execution = yield* SessionExecution.Service
        const notify: typeof execution.notify = (...args) => {
          if (target && args[0] !== target) return execution.notify(...args)
          scheduled = true
          return before.pipe(
            Effect.andThen(execution.notify(...args)),
            Effect.ensuring(Deferred.succeed(done, undefined)),
          )
        }
        return { ...execution, notify }
      }),
    ).pipe(Layer.provide(layer)),
  )
  return {
    replacement: SessionExecution.node.replace(node),
    settled: Effect.suspend(() => (scheduled ? Deferred.await(done) : Effect.void)),
  }
})

const noticeStart = Effect.fnUntraced(function* (when: "before" | "after") {
  const reached = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  let armed = false
  const node = Bus.node.mapLayer((layer) =>
    Layer.effect(
      Bus.Service,
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const gate = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
        const around = <A, E>(effect: Effect.Effect<A, E>) =>
          when === "before" ? gate.pipe(Effect.andThen(effect)) : effect.pipe(Effect.tap(() => gate))
        const publish: typeof bus.publish = (event, data, options) => {
          const effect = bus.publish(event, data, options)
          return armed && event.type === SessionEvent.Execution.Started.type ? around(effect) : effect
        }
        type Item = Bus.PublishInput<Event.DurableDefinition, unknown>
        const publishAll = <const I extends readonly [Item, ...Item[]]>(
          events: I,
        ): Effect.Effect<Bus.PublishResult<I>, Bus.PublishError<I>> => {
          const effect = bus.publishAll(events)
          return armed && events[0][0].type === SessionEvent.Execution.Started.type ? around(effect) : effect
        }
        return { ...bus, publish, publishAll }
      }),
    ).pipe(Layer.provide(layer)),
  )
  return {
    replacement: Bus.node.replace(node),
    arm: () => {
      armed = true
    },
    reached: Deferred.await(reached),
    release: Deferred.succeed(release, undefined),
  }
})

const launchBlockedChild = Effect.fnUntraced(function* (
  h: Effect.Success<ReturnType<typeof harness>>,
  callID = "call-launch",
) {
  const child = yield* blocked()
  yield* h.llm.serve(script({ reviewer: [child.response], build: [TestLLM.text("launched", "launch")] }))
  const launched = yield* h.call(callID)
  yield* child.started
  return launched.link
})

const claims = (app: { readonly database: Database.Interface }) =>
  app.database.db
    .select({ id: SessionTable.id, claimed: SessionTable.time_suspended })
    .from(SessionTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => Object.fromEntries(rows.map((row) => [row.id, row.claimed !== null]))),
    )

const waitForReports = Effect.fnUntraced(function* (
  app: { readonly sessions: Session.Interface },
  sessionID: Session.ID,
  count: number,
) {
  const reports = yield* deliveredReports(app, sessionID).pipe(
    Effect.repeat({ until: (reports) => reports.length >= count, times: 500, schedule: Schedule.spaced(20) }),
  )
  expect(
    reports.length,
    `Session ${sessionID}: expected at least ${count} reports, got ${reports.length}`,
  ).toBeGreaterThanOrEqual(count)
  yield* app.sessions.wait(sessionID)
})

describe("Code Mode session jobs", () => {
  const launch = Effect.fnUntraced(function* (enabled: boolean) {
    const h = yield* harness({ config: { experimental: { full_codemode: enabled } } })
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* h.registry.transform((editor) =>
      editor.add({
        name: "hold",
        description: "Wait for release",
        input: Schema.Struct({}),
        execute: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ content: "done" }),
          ),
      }),
    )
    yield* h.llm.push(
      TestLLM.toolCall("call-execute", "execute", {
        code: 'const prefix = "result: "; return prefix + await tools.hold({})',
      }),
      TestLLM.text("Finished the step", "receipt"),
      TestLLM.text("Received the result", "ack"),
    )
    yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Run the script" })
    yield* Deferred.await(started)
    const state = h.sessions
      .context(h.parent.id)
      .pipe(
        Effect.map((messages) =>
          messages
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .find((part) => part.type === "tool" && part.id === "call-execute"),
        ),
      )
    return { h, state, release: Deferred.succeed(release, undefined), idle: h.sessions.wait(h.parent.id) }
  })

  for (const [name, enabled] of [
    ["a fast script returns normally", true],
    ["a slow script stays in the foreground with the flag off", false],
  ] as const) {
    e2e.effect(name, () =>
      Effect.gen(function* () {
        const s = yield* launch(enabled)
        if (!enabled) {
          yield* TestClock.adjust("121 seconds")
          expect(yield* s.state).toMatchObject({ state: { status: "running" } })
        }
        yield* s.release
        yield* s.idle
        expect(yield* s.state).toMatchObject({
          state: { status: "completed", content: [{ type: "text", text: "result: done" }] },
        })
        expect(yield* s.h.jobs.pendingBackground).toEqual([])
      }),
    )
  }

  e2e.effect("a slow script returns a receipt, then wakes its session with the result", () =>
    Effect.gen(function* () {
      const s = yield* launch(true)
      yield* TestClock.adjust("2 minutes")
      yield* s.idle
      const [job] = yield* s.h.jobs.pendingBackground
      expect(job).toMatchObject({ status: "running", recovery: { kind: "codemode", sessionID: s.h.parent.id } })
      expect(yield* s.state).toMatchObject({
        state: {
          status: "completed",
          content: [
            {
              type: "text",
              text: `Script ${job.id} is still running after 2 minutes and moved to the background. Its result will arrive as a <background-result> message, even after you end your turn. Do other work or end your turn; don't poll or run it again.`,
            },
          ],
        },
      })
      const delivered = yield* Context.get(s.h.context, Bus.Service)
        .subscribe(SessionEvent.InboxDelivered)
        .pipe(
          Stream.filter((event) => event.data.inboxID === job.notificationID),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        )
      yield* s.release
      yield* Fiber.join(delivered)
      yield* s.idle
      expect(yield* s.h.jobs.pendingBackground).toEqual([])
      const text = `<background-result kind="codemode" id="${job.id}" state="completed">\nresult: done\n</background-result>`
      expect((yield* s.h.llm.requests()).at(-1)?.messages).toContainEqual(
        expect.objectContaining({ content: expect.arrayContaining([expect.objectContaining({ type: "text", text })]) }),
      )
    }),
  )
})

describe("subagent idle reports end to end", () => {
  e2e.live(
    "reports immediately with running background work and again after the shell exits",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const release = path.join(h.dir.path, "release")
        const command =
          process.platform === "win32"
            ? `while (!(Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 25 }; Write-Output done`
            : `while [ ! -e '${release}' ]; do sleep 0.025; done; printf done`
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-shell", "shell", { command, background: true }),
              TestLLM.text("Started tests", "turn-1"),
              TestLLM.text("Tests green", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )

        const launched = yield* h.call("call-launch")
        expect(launched).toMatchObject({ status: "completed", metadata: { status: "running" } })

        yield* waitForReports(h, h.parent.id, 1)
        const first = yield* deliveredReports(h, h.parent.id)
        expect(first).toHaveLength(1)
        expect(first[0]?.text).toContain(
          `<background-result kind="subagent" sessionID="${launched.metadata.sessionID}" state="running"`,
        )
        expect(first[0]?.metadata?.state).toBe("completed")
        expect(first[0]!.text).toContain("Started tests")
        expect(first[0]!.text).toContain("Background work still running:\n- shell (")
        expect(first[0]!.text).toContain(command)

        yield* Effect.promise(() => Bun.write(release, "go"))
        yield* waitForReports(h, h.parent.id, 2)
        const second = yield* deliveredReports(h, h.parent.id)
        expect(second).toHaveLength(2)
        expect(second[1]!.id).not.toBe(first[0]!.id)
        expect(second[1]?.text).toContain(
          `<background-result kind="subagent" sessionID="${launched.metadata.sessionID}" state="completed"`,
        )
        expect(second[1]?.metadata?.state).toBe("completed")
        expect(second[1]!.text).toContain("Tests green")
        expect(second[1]!.text).not.toContain("Started tests")
        expect(second[1]!.text).not.toContain("Background work still running:")
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "reports every directly prompted busy period on a finished background child",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const quote = "The report used this heading:\n\nBackground work still running:\n- shell (sh_1): bun test"
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text(quote, "turn-1"),
              TestLLM.text("second answer", "turn-2"),
              TestLLM.text("third answer", "turn-3"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = launched.metadata.sessionID
        yield* waitForReports(h, h.parent.id, 1)
        const text = `<background-result kind="subagent" sessionID="${childID}" state="completed" description="review">\n${quote}\n</background-result>`
        expect((yield* deliveredReports(h, h.parent.id))[0]).toMatchObject({
          text,
          metadata: { source: "subagent", childID, agent: "reviewer", state: "completed" },
        })
        const parent = (yield* h.llm.requests()).filter((request) => request.model.id === "build").at(-1)
        expect(parent?.messages).toContainEqual(
          expect.objectContaining({
            content: expect.arrayContaining([expect.objectContaining({ type: "text", text })]),
          }),
        )
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: launched.jobID })

        yield* h.sessions.prompt({ sessionID: childID, text: "Follow up" })
        yield* waitForReports(h, h.parent.id, 2)
        const second = (yield* deliveredReports(h, h.parent.id))[1]!
        expect(second.text).toContain("second answer")
        expect(second.text).not.toContain(quote)

        yield* h.sessions.prompt({ sessionID: childID, text: "Follow up again" })
        yield* waitForReports(h, h.parent.id, 3)
        const third = (yield* deliveredReports(h, h.parent.id))[2]!
        expect(third.text).toContain("third answer")
        expect(third.text).not.toContain("second answer")
        const ids = (yield* deliveredReports(h, h.parent.id)).map((report) => report.id)
        expect(new Set(ids).size).toBe(3)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "reports once for each background follow-up to an idle child",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text("first answer", "turn-1"),
              TestLLM.text("second answer", "turn-2"),
              TestLLM.text("third answer", "turn-3"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = launched.metadata.sessionID
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: launched.jobID })

        const second = yield* h.call("call-follow-up", { sessionID: childID })
        expect(second).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* waitForReports(h, h.parent.id, 2)
        expect((yield* deliveredReports(h, h.parent.id))[1]!.text).toContain("second answer")

        const third = yield* h.call("call-follow-up-again", { sessionID: childID })
        expect(third).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* waitForReports(h, h.parent.id, 3)
        expect((yield* deliveredReports(h, h.parent.id))[2]!.text).toContain("third answer")
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "a follow-up sent while the child settles reports once and leaves no outbox row",
    () =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const h = yield* harness({ inbox: holdInbox(reached, release) })
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text("initial answer", "initial"),
              TestLLM.text("first answer", "turn-1"),
              TestLLM.text("second answer", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = launched.metadata.sessionID
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.prompt({ sessionID: childID, text: "Direct follow-up" })
        // The child's turn ended and its report is being delivered: it still owns its execution.
        yield* Deferred.await(reached)
        expect(yield* h.execution.isActive(childID)).toBe(true)

        const followUp = yield* h.call("call-follow-up", { sessionID: childID })
        expect(followUp).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* Deferred.succeed(release, undefined)

        yield* waitForReports(h, h.parent.id, 3)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: followUp.jobID })
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => report.text.includes("second answer"))).toEqual([false, false, true])
        expect(reports[1]!.text).toContain("first answer")
        expect(new Set(reports.map((report) => report.id)).size).toBe(3)
        expect(yield* h.jobs.pendingBackground).toEqual([])

        // Nothing is left for a restart to replay as another report.
        yield* h.restart.resumeSuspendedSessions
        yield* h.sessions.wait(h.parent.id)
        expect(yield* deliveredReports(h, h.parent.id)).toHaveLength(3)
      }),
    30_000,
  )

  e2e.live(
    "nested subagents report one level at a time",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({
          config: {
            experimental: { subagent_depth: 2 },
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          },
        })
        const release = path.join(h.dir.path, "release")
        const command =
          process.platform === "win32"
            ? `while (!(Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 25 }; Write-Output done`
            : `while [ ! -e '${release}' ]; do sleep 0.025; done; printf done`
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-grandchild", SubagentTool.name, {
                agent: "fallback",
                description: "grandchild review",
                prompt: "review the grandchild fixture",
              }),
              TestLLM.text("child launched grandchild", "child-turn-1"),
              TestLLM.text("child saw first grandchild report", "child-turn-2"),
              TestLLM.text("child saw grandchild finish", "child-turn-3"),
            ],
            fallback: [
              TestLLM.toolCall("call-grandchild-shell", ShellTool.name, { command, background: true }),
              TestLLM.text("grandchild started tests", "grandchild-turn-1"),
              TestLLM.text("grandchild finished", "grandchild-turn-2"),
            ],
            build: [
              TestLLM.text("parent ack", "parent-1"),
              TestLLM.text("parent ack", "parent-2"),
              TestLLM.text("parent ack", "parent-3"),
              TestLLM.text("parent ack", "parent-4"),
            ],
          }),
        )

        const launched = yield* h.call("call-child", { description: "child review" })
        const childID = launched.metadata.sessionID

        yield* waitForReports(h, h.parent.id, 1)
        const firstRoot = (yield* deliveredReports(h, h.parent.id))[0]!
        expect(firstRoot.text).toContain("child launched grandchild")
        expect(firstRoot.text).toContain("Background work still running:")
        expect(firstRoot.text).toMatch(/- (subagent \(fallback, sessionID: ses_|shell \()/)

        yield* waitForReports(h, childID, 1)
        const firstChild = (yield* deliveredReports(h, childID))[0]!
        const grandchildID = Schema.decodeUnknownSync(Session.ID)(firstChild.metadata?.childID)
        expect(firstChild.text).toContain("grandchild started tests")
        expect(firstChild.text).toContain("Background work still running:\n- shell (")

        // The child reports the grandchild's still-running shell to the root, attributed to
        // the grandchild's session rather than skipping a level.
        yield* waitForReports(h, h.parent.id, 2)
        const secondRoot = (yield* deliveredReports(h, h.parent.id))[1]!
        expect(secondRoot.text).toContain("child saw first grandchild report")
        expect(secondRoot.text).toContain("Background work still running:\n- shell (")
        expect(secondRoot.text).toContain(`in ${grandchildID})`)

        yield* Effect.promise(() => Bun.write(release, "go"))
        yield* waitForReports(h, childID, 2)
        yield* waitForReports(h, h.parent.id, 3)
        const childReports = yield* deliveredReports(h, childID)
        const rootReports = yield* deliveredReports(h, h.parent.id)
        expect(childReports[1]!.text).toContain("grandchild finished")
        expect(childReports[1]!.text).not.toContain("Background work still running:")
        expect(childReports.every((report) => report.metadata?.childID === grandchildID)).toBe(true)
        expect(rootReports.some((report) => report.text.includes("child saw grandchild finish"))).toBe(true)
        expect(rootReports.every((report) => report.metadata?.childID === childID)).toBe(true)
        // A grandchild's shell is named in the child's background list, but the grandchild
        // never sends its own `<background-result kind="subagent">` report to the root.
        expect(
          rootReports.some((report) =>
            report.text.includes(`<background-result kind="subagent" sessionID="${grandchildID}"`),
          ),
        ).toBe(false)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  for (const replay of [false, true]) {
    e2e.live(`recovers the parent wake after ${replay ? "replayed" : "live"} report acknowledgement`, () =>
      Effect.gen(function* () {
        const base = yield* setup()
        const snapshot = { file: path.join(base.dir.path, "ack.sqlite"), ready: yield* Deferred.make<void>() }
        const crashed = yield* Deferred.make<void>()
        const firstScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void))
        const input = { database: base.database, global: base.global, llm: base.llmContext }
        const first = yield* boot(firstScope, {
          ...input,
          inbox: replay ? crashInbox(crashed) : undefined,
          snapshotOnAck: replay ? undefined : snapshot,
        })
        yield* prepareLocation(first, base.location)
        const parent = yield* first.sessions.create({
          location: base.location,
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        const launched = yield* callSubagent(first, base.llm, parent.id, "launch")
        const child = launched.metadata.sessionID
        yield* first.execution.awaitIdle(child)
        yield* first.jobs.wait({ id: launched.jobID })
        if (replay) {
          yield* Deferred.await(crashed)
          yield* Scope.close(firstScope, Exit.void)
          const restarted = yield* boot(yield* Effect.scope, { ...input, snapshotOnAck: snapshot })
          yield* prepareLocation(restarted, base.location)
          yield* restarted.restart.resumeSuspendedSessions
        }
        yield* Deferred.await(snapshot.ready)
        const next = yield* boot(yield* Effect.scope, { ...input, database: snapshot.file })
        yield* prepareLocation(next, base.location)
        const pending = yield* next.sessions.inbox(parent.id)
        expect(pending).toMatchObject([{ type: "synthetic", payload: { metadata: { childID: child } } }])
        expect(pending[0]?.id).toBe(launched.link.notification_id)
        expect(yield* next.jobs.pendingBackground).toEqual([])
        expect(yield* next.store.listSuspended()).toEqual([])
        const parked = yield* next.sessions.create({ location: base.location })
        yield* next.sessions.synthetic({
          sessionID: parked.id,
          text: "admit only",
          metadata: { source: "subagent" },
          resume: false,
        })
        yield* next.restart.resumeSuspendedSessions
        yield* waitForReports(next, parent.id, 1)
        expect((yield* deliveredReports(next, parent.id)).map((notice) => notice.id)).toEqual([pending[0]!.id])
        expect(yield* next.sessions.inbox(parent.id)).toEqual([])
        expect(yield* next.sessions.inbox(parked.id)).toHaveLength(1)
      }),
    )
  }

  e2e.live("an archived parent keeps its acknowledged linked report pending on restart", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const snapshot = { file: path.join(dir.path, "ack.sqlite"), ready: yield* Deferred.make<void>() }
      const h = yield* harness({ replacements: [Job.node.replace(snapshotOnAck(snapshot))] })
      const launched = yield* h.call("launch")
      yield* Deferred.await(snapshot.ready)
      yield* waitForReports(h, h.parent.id, 1)

      const attempt = yield* noticeAttempt()
      const next = yield* boot(yield* Effect.scope, {
        database: snapshot.file,
        global: h.global,
        llm: h.llmContext,
        replacements: [attempt.replacement],
      })
      yield* prepareLocation(next, h.location)
      const id = launched.link.notification_id
      const marker = next.database.db
        .select({ wake: SessionInboxTable.wake_on_restart })
        .from(SessionInboxTable)
        .where(eq(SessionInboxTable.id, id))
        .get()
      expect(yield* marker).toEqual({ wake: true })
      expect(yield* next.jobs.pendingBackground).toEqual([])
      expect(yield* next.store.listSuspended()).toEqual([])
      yield* next.sessions.archive(h.parent.id)
      const count = (yield* h.llm.requests()).length
      yield* next.restart.resumeSuspendedSessions
      yield* attempt.settled
      expect({
        calls: (yield* h.llm.requests()).length,
        pending: (yield* next.sessions.inbox(h.parent.id)).map((item) => item.id),
      }).toEqual({ calls: count, pending: [id] })
      expect(yield* next.store.message(id)).toBeUndefined()
      expect(yield* next.sessions.inbox(h.parent.id)).toMatchObject([
        { id, type: "synthetic", payload: { metadata: { childID: launched.link.child_id } } },
      ])
    }),
  )

  e2e.live("an archived parent keeps a native report replayed from the terminal outbox pending", () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const h = yield* harness({ inbox: holdInbox(reached, release) })
      const launched = yield* h.call("launch")
      const childID = launched.link.child_id
      yield* waitForReports(h, h.parent.id, 1)

      // A direct follow-up commits a native report, not another linked job. Capture the
      // released execution and terminal outbox before the first parent inbox admission.
      yield* h.llm.push(TestLLM.text("native follow-up answer", "follow-up"))
      yield* h.sessions.prompt({ sessionID: childID, text: "Follow up" })
      yield* Deferred.await(reached)
      yield* Effect.gen(function* () {
        yield* h.sessions.archive(h.parent.id)
        const file = path.join(h.dir.path, "terminal.sqlite")
        yield* h.database.db.run(sql`VACUUM INTO ${file}`).pipe(Effect.orDie)
        const attempt = yield* noticeAttempt()
        const next = yield* boot(yield* Effect.scope, {
          database: file,
          global: h.global,
          llm: h.llmContext,
          replacements: [attempt.replacement],
        })
        yield* prepareLocation(next, h.location)
        expect((yield* next.sessions.get(h.parent.id)).time.archived).toBeDefined()
        expect(yield* next.store.listSuspended()).toEqual([])
        expect(yield* next.sessions.inbox(h.parent.id)).toEqual([])
        const jobs = yield* next.jobs.pendingBackground
        expect(jobs).toMatchObject([
          {
            status: "completed",
            output: "native follow-up answer",
            recovery: { kind: "subagent", parentSessionID: h.parent.id, childSessionID: childID, outstanding: [] },
          },
        ])
        expect(jobs[0]!.recovery).not.toHaveProperty("promptID")
        const id = jobs[0]!.notificationID
        const calls = (yield* h.llm.requests()).length
        yield* next.restart.resumeSuspendedSessions
        yield* attempt.settled
        expect(yield* next.jobs.pendingBackground).toEqual([])
        expect({
          calls: (yield* h.llm.requests()).length,
          pending: (yield* next.sessions.inbox(h.parent.id)).map((item) => item.id),
        }).toEqual({ calls, pending: [id] })
        expect(yield* next.store.message(id)).toBeUndefined()
        expect(yield* next.sessions.inbox(h.parent.id)).toMatchObject([
          {
            id,
            type: "synthetic",
            payload: { text: expect.stringContaining("native follow-up answer"), metadata: { childID } },
          },
        ])
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    }),
  )

  const nestedRestart = (scenario: "original" | "follow-up" | "backlog") =>
    Effect.gen(function* () {
      const base = yield* setup()
      const outgoing = yield* Deferred.make<void>()
      const snapshot: Snapshot = {
        file: path.join(base.dir.path, "grandchild.sqlite"),
        ready: yield* Deferred.make<void>(),
      }
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const input = { database: base.database, global: base.global, llm: base.llmContext }
      const first = yield* boot(scope, {
        ...input,
        inbox: beforeLinkedAdmission(Deferred.succeed(outgoing, undefined).pipe(Effect.andThen(Effect.interrupt))),
        snapshotOnAck: snapshot,
      })
      yield* prepareLocation(first, base.location)
      const parent = yield* first.sessions.create({
        location: base.location,
        model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
      })
      yield* base.llm.serve(script({ reviewer: [TestLLM.text("child result", "child-result")] }))
      const launched = yield* callSubagent(first, base.llm, parent.id, "child")
      const childID = launched.link.child_id
      yield* Deferred.await(outgoing)
      // Capture only the grandchild ACK, not the direct follow-up's own report to the parent.
      snapshot.parentID = childID
      if (scenario === "follow-up") {
        yield* base.llm.push(TestLLM.text("direct answer", "direct"))
        const prompt = yield* first.sessions.prompt({ sessionID: childID, text: "Follow up" })
        yield* first.sessions.wait(childID)
        yield* waitForReports(first, parent.id, 1)
        const users = (yield* first.sessions.context(childID)).filter((message) => message.type === "user")
        expect(users.map((message) => message.id)).toEqual([launched.link.prompt_id, prompt.id])
        expect(yield* deliveredReports(first, parent.id)).toMatchObject([
          { text: expect.stringContaining("direct answer") },
        ])
      }
      const backlog =
        scenario === "backlog"
          ? yield* first.sessions.prompt({
              sessionID: parent.id,
              text: "Old queued question",
              delivery: "queue",
              resume: false,
            })
          : undefined

      // A directly prompted grandchild reports through the native outbox. After ACK
      // there is no grandchild link that could independently redeliver the notice.
      const grandchild = yield* first.sessions.create({
        parentID: childID,
        agent: Agent.ID.make("fallback"),
        model: parent.model,
      })
      yield* base.llm.push(TestLLM.text("grandchild result", "grandchild-result"))
      yield* first.sessions.prompt({ sessionID: grandchild.id, text: "Review this" })
      yield* Deferred.await(snapshot.ready)
      yield* Scope.close(scope, Exit.void)

      const attempt = yield* noticeAttempt(Effect.void, childID)
      const next = yield* boot(yield* Effect.scope, {
        ...input,
        database: snapshot.file,
        replacements: [attempt.replacement],
      })
      yield* prepareLocation(next, base.location)
      expect(yield* next.store.listSuspended()).toEqual([])
      expect((yield* next.sessions.inbox(parent.id)).map((item) => item.id)).toEqual(backlog ? [backlog.id] : [])
      expect(yield* next.jobs.pendingBackground).toMatchObject([
        { id: launched.jobID, status: "completed", notificationID: launched.link.notification_id },
      ])
      const links = yield* next.database.db.select().from(SessionChildTable).all().pipe(Effect.orDie)
      expect(links).toMatchObject([
        { child_id: childID, current: true, mode: "background", notification_state: "pending" },
      ])
      const inbox = yield* next.sessions.inbox(childID)
      expect(inbox).toMatchObject([{ type: "synthetic", payload: { metadata: { childID: grandchild.id } } }])
      const id = inbox[0]!.id
      const pending = next.database.db
        .select({ id: SessionInboxTable.id, wake: SessionInboxTable.wake_on_restart })
        .from(SessionInboxTable)
        .where(eq(SessionInboxTable.session_id, childID))
        .all()
      expect(yield* pending).toEqual([{ id, wake: true }])
      const count = (yield* base.llm.requests()).length
      return { next, base, parent, childID, launched, id, pending, attempt, count, backlog }
    })

  const checkGrandchildNotice = (h: Effect.Success<ReturnType<typeof nestedRestart>>) =>
    Effect.gen(function* () {
      yield* h.attempt.settled
      yield* h.next.sessions.wait(h.childID)
      const requests = (yield* h.base.llm.requests()).slice(h.count)
      const childCalls = requests.filter((request) => request.model.id === "reviewer")
      expect({
        delivered: (yield* deliveredReports(h.next, h.childID)).map((item) => item.id),
        pending: yield* h.pending,
        childCalls: childCalls.length,
      }).toEqual({ delivered: [h.id], pending: [], childCalls: 1 })
      expect(childCalls[0]?.messages).toContainEqual(
        expect.objectContaining({
          content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("grandchild result") })]),
        }),
      )
      expect(requests.some((request) => request.model.id === "fallback")).toBe(false)
    })

  e2e.live("a completed child with a pending outgoing report receives its acknowledged grandchild notice on restart", () =>
    Effect.gen(function* () {
      const h = yield* nestedRestart("original")
      yield* h.next.restart.resumeSuspendedSessions
      yield* waitForReports(h.next, h.parent.id, 1)
      yield* checkGrandchildNotice(h)
      const parentReports = yield* deliveredReports(h.next, h.parent.id)
      expect(parentReports.filter((item) => item.id === h.launched.link.notification_id)).toMatchObject([
        { text: expect.stringContaining("child result"), metadata: { childID: h.childID } },
      ])
      const requests = (yield* h.base.llm.requests()).slice(h.count)
      expect(requests.some((request) => request.model.id === "build")).toBe(true)
      expect(yield* h.next.jobs.pendingBackground).toEqual([])
    }),
  )

  e2e.live("a direct follow-up does not strand an acknowledged grandchild notice behind a stale linked prompt", () =>
    Effect.gen(function* () {
      const h = yield* nestedRestart("follow-up")
      yield* h.base.llm.serve(script({ reviewer: [TestLLM.text("processed grandchild", "processed")] }))
      yield* h.next.restart.resumeSuspendedSessions
      yield* checkGrandchildNotice(h)
      yield* waitForReports(h.next, h.parent.id, 2)
      const reports = yield* deliveredReports(h.next, h.parent.id)
      expect(reports.map((report) => report.id)).not.toContain(h.launched.link.notification_id)
      expect(reports).toMatchObject([
        { text: expect.stringContaining("direct answer") },
        { text: expect.stringContaining("processed grandchild") },
      ])
    }),
  )

  e2e.live("a restarted child's native report reaches its idle parent without draining older queued input", () =>
    Effect.gen(function* () {
      const h = yield* nestedRestart("backlog")
      const queued = h.backlog!.id
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const response = Stream.unwrap(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(Stream.fromIterable(TestLLM.text("processed grandchild", "processed"))),
        ),
      )
      yield* h.base.llm.serve(
        script({
          reviewer: [response],
          build: [TestLLM.text("linked report received", "linked"), TestLLM.text("native report received", "native")],
        }),
      )
      const sessionID = h.parent.id
      yield* Effect.gen(function* () {
        yield* h.next.restart.resumeSuspendedSessions
        yield* Deferred.await(started)
        // Separate the two parent executions: the linked notice must already have settled.
        yield* waitForReports(h.next, sessionID, 1)
        expect(yield* deliveredReports(h.next, sessionID)).toMatchObject([
          { id: h.launched.link.notification_id, text: expect.stringContaining("child result") },
        ])
        expect((yield* h.next.sessions.inbox(sessionID)).map((item) => item.id)).toEqual([queued])
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
      yield* checkGrandchildNotice(h)
      yield* waitForReports(h.next, sessionID, 2)
      const reports = yield* deliveredReports(h.next, sessionID)
      expect(reports[1]).toMatchObject({
        text: expect.stringContaining("processed grandchild"),
        metadata: { childID: h.childID },
      })
      const inputs = (yield* h.base.llm.requests())
        .slice(h.count)
        .filter((request) => request.model.id === "build")
        .map((request) =>
          request.messages.flatMap((message) =>
            message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
          ),
        )
      expect(inputs[0]).toContainEqual(expect.stringContaining("child result"))
      expect(inputs[1]).toContainEqual(expect.stringContaining("processed grandchild"))
      expect({
        questions: inputs.map((step) => step.filter((text) => text.includes("Old queued question"))),
        pending: (yield* h.next.sessions.inbox(sessionID)).map((item) => item.id),
      }).toEqual({ questions: [[], []], pending: [queued] })
      expect(yield* h.next.store.message(queued)).toBeUndefined()
      expect(yield* h.next.jobs.pendingBackground).toEqual([])
    }),
  )

  e2e.live(
    "replays the report committed before a crash without running the child again",
    () =>
      Effect.gen(function* () {
        const crashed = yield* Deferred.make<void>()
        const base = yield* setup()
        const firstScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void))
        const bootInput = { database: base.database, global: base.global, llm: base.llmContext }
        const h = yield* boot(firstScope, { ...bootInput, inbox: crashInbox(crashed) })
        yield* prepareLocation(h, base.location)
        const parent = yield* h.sessions.create({
          location: base.location,
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        yield* base.llm.serve(
          script({
            reviewer: [TestLLM.text("crash-safe answer", "turn-1")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )

        const launched = yield* callSubagent(h, base.llm, parent.id, "call-launch")
        const childID = launched.metadata.sessionID
        yield* Deferred.await(crashed)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: launched.jobID })

        // The terminal transaction released the claim and persisted the report,
        // but delivery never happened.
        expect((yield* h.sessions.context(parent.id)).filter((message) => message.type === "synthetic")).toEqual([])
        expect(yield* h.jobs.pendingBackground).toMatchObject([
          {
            id: launched.jobID,
            status: "completed",
            output: "crash-safe answer",
            notificationID: launched.link.notification_id,
          },
        ])
        expect(yield* SessionBackground.outstanding(h.jobs, h.store, childID, yield* h.execution.active)).toEqual([])
        expect(yield* claims(h)).toEqual({ [parent.id]: false, [childID]: false })
        const requests = yield* base.llm.requests()
        const childRequests = requests.filter((request) => request.model.id === "reviewer").length
        expect(childRequests).toBe(1)

        yield* Scope.close(firstScope, Exit.void)
        const recovered = yield* boot(yield* Effect.scope, bootInput)
        yield* prepareLocation(recovered, base.location)
        yield* recovered.restart.resumeSuspendedSessions
        yield* waitForReports(recovered, parent.id, 1)
        const reports = yield* deliveredReports(recovered, parent.id)
        expect(reports[0]?.id).toBe(launched.link.notification_id)
        expect(reports[0]!.text).toContain("crash-safe answer")
        expect(reports[0]!.text).not.toContain("Background work still running:")
        expect(yield* recovered.jobs.pendingBackground).toEqual([])
        expect((yield* base.llm.requests()).filter((request) => request.model.id === "reviewer")).toHaveLength(
          childRequests,
        )
        expect(
          (yield* recovered.sessions.context(parent.id)).filter((message) => message.type === "synthetic"),
        ).toHaveLength(1)

        // A second sweep is idempotent.
        yield* recovered.restart.resumeSuspendedSessions
        expect(yield* deliveredReports(recovered, parent.id)).toHaveLength(1)
      }),
    30_000,
  )

  e2e.live(
    "resumes a background child killed mid-turn and reports exactly once",
    () =>
      Effect.gen(function* () {
        const base = yield* setup()
        const firstScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void))
        const first = yield* boot(firstScope, {
          database: base.database,
          global: base.global,
          llm: base.llmContext,
        })
        yield* prepareLocation(first, base.location)
        const parent = yield* first.sessions.create({
          location: base.location,
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        const gate = yield* blocked(
          StreamEvent.textStart({ id: "turn-1" }),
          StreamEvent.textDelta({ id: "turn-1", text: "interrupted answer" }),
          StreamEvent.textEnd({ id: "turn-1" }),
        )
        yield* base.llm.serve(
          script({
            reviewer: [gate.response, TestLLM.text("recovered answer", "turn-2")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const launched = yield* callSubagent(first, base.llm, parent.id, "call-launch", {
          description: "restart review",
        })
        const childID = launched.metadata.sessionID
        yield* gate.started
        const pending = [{ id: launched.jobID, notificationID: launched.link.notification_id, status: "running" }]
        expect(yield* first.jobs.pendingBackground).toMatchObject(pending)
        expect((yield* claims(first))[childID]).toBe(true)

        // Crash the first process mid-turn: the claim and running outbox row survive.
        yield* Scope.close(firstScope, Exit.void)

        const secondScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(secondScope, Exit.void))
        const second = yield* boot(secondScope, {
          database: base.database,
          global: base.global,
          llm: base.llmContext,
        })
        yield* prepareLocation(second, base.location)
        expect((yield* claims(second))[childID]).toBe(true)
        expect(yield* second.jobs.pendingBackground).toMatchObject(pending)
        expect((yield* second.sessions.get(childID)).parentID).toBe(parent.id)
        yield* second.restart.resumeSuspendedSessions

        yield* waitForReports(second, parent.id, 1)
        const reports = yield* deliveredReports(second, parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]?.id).toBe(launched.link.notification_id)
        expect(reports[0]!.text).toContain("recovered answer")
        expect(reports[0]!.text).not.toContain("interrupted answer")
        expect(yield* second.jobs.pendingBackground).toEqual([])
        expect((yield* claims(second))[childID]).toBe(false)
        const reviewerRequests = (yield* base.llm.requests()).filter((request) => request.model.id === "reviewer")
        expect(reviewerRequests).toHaveLength(2)

        yield* second.restart.resumeSuspendedSessions
        expect(yield* deliveredReports(second, parent.id)).toHaveLength(1)
      }),
    30_000,
  )

  e2e.live(
    "deleting a parent mid-run settles cleanly without leftover job rows",
    () => {
      const errors: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Error") errors.push(String(message))
      })
      return Effect.gen(function* () {
        const h = yield* harness()
        const gate = yield* blocked()
        yield* h.llm.serve(
          script({
            reviewer: [gate.response],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = launched.metadata.sessionID
        yield* gate.started
        expect((yield* claims(h))[childID]).toBe(true)

        expect(Exit.isSuccess(yield* h.sessions.remove(h.parent.id).pipe(Effect.exit))).toBe(true)
        yield* h.execution.awaitIdle(h.parent.id)
        expect(yield* h.sessions.get(h.parent.id).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
        expect(yield* h.sessions.get(childID).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect(yield* h.jobs.get(launched.jobID)).toBeUndefined()
        expect(yield* h.database.db.select().from(JobTable).all().pipe(Effect.orDie)).toEqual([])
        expect(yield* retainedReports(h)).toEqual([])
        expect(errors).toEqual([])
      }).pipe(Effect.provide(Logger.layer([logger])))
    },
    30_000,
  )

  e2e.live(
    "deleting a child mid-run settles cleanly and clears its job",
    () => {
      const errors: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Error") errors.push(String(message))
      })
      return Effect.gen(function* () {
        const h = yield* harness()
        const gate = yield* blocked()
        yield* h.llm.serve(
          script({
            reviewer: [gate.response],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = launched.metadata.sessionID
        yield* gate.started
        const neighbor = yield* h.sessions.prompt({
          sessionID: h.parent.id,
          text: "Leave this queued",
          delivery: "queue",
          resume: false,
        })

        expect(Exit.isSuccess(yield* h.sessions.remove(childID).pipe(Effect.exit))).toBe(true)
        yield* waitForReports(h, h.parent.id, 1)
        expect(yield* h.sessions.get(childID).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
        expect(yield* h.sessions.get(h.parent.id)).toMatchObject({ id: h.parent.id })
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect(yield* h.jobs.get(launched.jobID)).toBeUndefined()
        expect(yield* h.database.db.select().from(JobTable).all().pipe(Effect.orDie)).toEqual([])
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]?.id).toBe(launched.link.notification_id)
        expect(reports[0]!.metadata).toMatchObject({ source: "subagent", childID, state: "cancelled" })
        expect((yield* h.sessions.inbox(h.parent.id)).map((item) => item.id)).toEqual([neighbor.id])
        expect(errors).toEqual([])
      }).pipe(Effect.provide(Logger.layer([logger])))
    },
    30_000,
  )

  for (const deleteParent of [false, true])
    e2e.live(
      deleteParent
        ? "deleting the busy parent cascades a retained child report"
        : "deleting a child preserves its cancellation while the parent remains busy",
      () =>
        Effect.gen(function* () {
          const h = yield* harness()
          const child = yield* blocked()
          const parentStarted = yield* Deferred.make<void>()
          const releaseParent = yield* Deferred.make<void>()
          const parent = Stream.unwrap(
            Deferred.succeed(parentStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseParent)),
              Effect.as(Stream.fromIterable(TestLLM.text("busy parent finished", "busy"))),
            ),
          )
          yield* h.llm.serve(
            script({ reviewer: [child.response], build: [TestLLM.text("launched", "launch"), parent] }),
          )
          const launched = yield* h.call("call-launch")
          yield* child.started
          yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Unrelated work in the parent" })
          yield* Deferred.await(parentStarted)

          yield* h.sessions.remove(launched.link.child_id).pipe(Effect.timeout("3 seconds"))
          expect(yield* h.store.get(launched.link.child_id)).toBeUndefined()
          expect(yield* h.jobs.get(launched.jobID)).toBeUndefined()
          expect(yield* h.execution.isActive(h.parent.id)).toBe(true)
          expect(yield* h.sessions.inbox(h.parent.id)).toEqual([])
          expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
          expect(yield* retainedReports(h)).toMatchObject([
            {
              id: launched.link.notification_id,
              parent_id: h.parent.id,
              payload: { metadata: { state: "cancelled" } },
            },
          ])

          if (deleteParent) {
            const requestCount = (yield* h.llm.requests()).length
            yield* h.sessions.remove(h.parent.id)
            expect(yield* h.store.get(h.parent.id)).toBeUndefined()
            expect(yield* h.store.message(launched.link.notification_id)).toBeUndefined()
            expect(yield* retainedReports(h)).toEqual([])
            expect(yield* h.jobs.pendingBackground).toEqual([])
            expect(yield* h.llm.requests()).toHaveLength(requestCount)
            return
          }

          yield* Deferred.succeed(releaseParent, undefined)
          yield* waitForReports(h, h.parent.id, 1)
          expect(yield* deliveredReports(h, h.parent.id)).toEqual([
            expect.objectContaining({
              id: launched.link.notification_id,
              metadata: expect.objectContaining({ state: "cancelled" }),
            }),
          ])
          expect(yield* h.jobs.pendingBackground).toEqual([])
        }),
    )

  e2e.live("deleting a child preserves the verified completion when a notification claim is in flight", () =>
    Effect.gen(function* () {
      const claimed = yield* Deferred.make<void>()
      const releaseClaim = yield* Deferred.make<void>()
      const h = yield* harness({
        inbox: beforeLinkedAdmission(
          Deferred.succeed(claimed, undefined).pipe(
            Effect.flatMap((first) => (first ? Deferred.await(releaseClaim) : Effect.void)),
          ),
        ),
      })
      yield* h.llm.serve(script({ reviewer: [TestLLM.text("verified child answer", "answer")] }))
      const launched = yield* h.call("call-launch")
      yield* Deferred.await(claimed)
      expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
      const requestCount = (yield* h.llm.requests()).length

      yield* Effect.gen(function* () {
        const link = yield* h.database.db
          .select()
          .from(SessionChildTable)
          .where(eq(SessionChildTable.prompt_id, launched.link.prompt_id))
          .get()
          .pipe(Effect.orDie)
        expect(link?.notification_state).toBe("claimed")
        yield* h.sessions.remove(launched.link.child_id).pipe(Effect.timeout("3 seconds"))
        expect(yield* h.store.get(launched.link.child_id)).toBeUndefined()
        expect(yield* h.jobs.get(launched.jobID)).toBeUndefined()
      }).pipe(Effect.ensuring(Deferred.succeed(releaseClaim, undefined)))

      yield* waitForReports(h, h.parent.id, 1)
      expect(yield* deliveredReports(h, h.parent.id)).toEqual([
        expect.objectContaining({
          id: launched.link.notification_id,
          text: expect.stringContaining("verified child answer"),
          metadata: expect.objectContaining({ state: "completed" }),
        }),
      ])
      expect(yield* h.jobs.pendingBackground).toEqual([])
      const requests = yield* h.llm.requests()
      expect(requests.filter((request) => request.model.id === "reviewer")).toHaveLength(1)
      expect(requests).toHaveLength(requestCount + 1)
    }),
  )

  e2e.live("interrupting deletion after durable transfer does not strand the child notice", () =>
    Effect.gen(function* () {
      const closing = yield* Deferred.make<void>()
      const transport = SessionModelTransport.node.mapLayer((layer) =>
        Layer.effect(
          SessionModelTransport.Service,
          Effect.gen(function* () {
            const original = yield* SessionModelTransport.Service
            const close: typeof original.close = (id) =>
              original.close(id).pipe(
                Effect.andThen(Deferred.succeed(closing, undefined)),
                Effect.flatMap((first) => (first ? Effect.never : Effect.void)),
              )
            return { ...original, close }
          }),
        ).pipe(Layer.provide(layer)),
      )
      const h = yield* harness({ replacements: [SessionModelTransport.node.replace(transport)] })
      const child = yield* blocked()
      yield* h.llm.serve(script({ reviewer: [child.response] }))
      const launched = yield* h.call("call-launch")
      yield* child.started

      const removing = yield* h.sessions.remove(launched.link.child_id).pipe(Effect.forkScoped)
      yield* Deferred.await(closing)
      expect(yield* h.store.get(launched.link.child_id)).toBeDefined()
      expect(yield* retainedReports(h)).toMatchObject([{ id: launched.link.notification_id }])
      yield* Fiber.interrupt(removing)
      yield* waitForReports(h, h.parent.id, 1)
      yield* h.sessions.remove(launched.link.child_id)

      expect(yield* h.store.get(launched.link.child_id)).toBeUndefined()
      expect(yield* deliveredReports(h, h.parent.id)).toEqual([
        expect.objectContaining({
          id: launched.link.notification_id,
          metadata: expect.objectContaining({ state: "cancelled" }),
        }),
      ])
    }),
  )

  e2e.live("an exact notice admitted during terminal settlement gets another execution", () =>
    Effect.gen(function* () {
      const settling = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const node = Bus.node.mapLayer((layer) =>
        Layer.effect(
          Bus.Service,
          Effect.gen(function* () {
            const bus = yield* Bus.Service
            const publish: typeof bus.publish = (event, data, options) =>
              bus
                .publish(event, data, options)
                .pipe(
                  Effect.tap(() =>
                    event.type === SessionEvent.Execution.Succeeded.type
                      ? Deferred.succeed(settling, undefined).pipe(
                          Effect.flatMap((first) => (first ? Deferred.await(release) : Effect.void)),
                        )
                      : Effect.void,
                  ),
                )
            return { ...bus, publish }
          }),
        ).pipe(Layer.provide(layer)),
      )
      const h = yield* harness({ replacements: [Bus.node.replace(node)] })
      yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Run until the final inbox check" })
      yield* Deferred.await(settling)
      const result = yield* Effect.gen(function* () {
        const queued = yield* h.sessions.prompt({
          sessionID: h.parent.id,
          text: "Stay queued",
          delivery: "queue",
          resume: false,
        })
        const notice = yield* h.sessions.synthetic({ sessionID: h.parent.id, text: "Exact late report", resume: false })
        expect(yield* h.execution.isActive(h.parent.id)).toBe(true)
        const notifying = yield* h.execution
          .notify(h.parent.id, notice.id)
          .pipe(Effect.forkScoped({ startImmediately: true }))
        notifying.currentDispatcher.flush()
        expect(notifying.pollUnsafe()).toBeUndefined()
        return { queued, notice, notifying }
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))

      expect(yield* Fiber.join(result.notifying)).toBe(true)
      expect(yield* h.store.message(result.notice.id)).toMatchObject({
        message: { type: "synthetic", text: "Exact late report" },
      })
      expect((yield* h.sessions.inbox(h.parent.id)).map((item) => item.id)).toEqual([result.queued.id])
      expect(yield* h.llm.requests()).toHaveLength(2)
    }),
  )

  for (const prompt of [false, true])
    e2e.live(
      prompt
        ? "a prompt during an exact notice reaches the model once in the next step"
        : "an exact notice alone does not promote older backlog",
      () =>
        Effect.gen(function* () {
          const h = yield* harness()
          const started = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const first = Stream.unwrap(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(Stream.fromIterable(TestLLM.text("Report received", "ack"))),
            ),
          )
          yield* h.llm.serve(script({ build: [first, TestLLM.text("Answered", "answer")] }))
          const sessionID = h.parent.id
          const text = prompt ? "New question during report" : "Old queued question"
          const backlog = prompt
            ? undefined
            : yield* h.sessions.prompt({ sessionID, text, delivery: "queue", resume: false })
          const notice = yield* h.sessions.synthetic({ sessionID, text: "Exact report", resume: false })
          const notifying = yield* h.execution.notify(sessionID, notice.id).pipe(Effect.forkScoped)
          yield* Deferred.await(started)
          const user = yield* Effect.gen(function* () {
            const item = backlog ?? (yield* h.sessions.prompt({ sessionID, text }))
            expect(yield* h.sessions.inbox(sessionID)).toMatchObject([{ id: item.id }])
            return item
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
          expect(yield* Fiber.join(notifying)).toBe(true)
          yield* h.execution.awaitIdle(sessionID)
          const inputs = (yield* h.llm.requests()).map((request) =>
            request.messages.flatMap((message) =>
              message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
            ),
          )
          expect(inputs[0]).toContain("Exact report")
          expect({
            questions: inputs.map((step) => step.filter((part) => part === text)),
            pending: (yield* h.sessions.inbox(sessionID)).map((item) => item.id),
          }).toEqual(prompt ? { questions: [[], [text]], pending: [] } : { questions: [[]], pending: [user.id] })
        }),
    )

  for (const deleted of [false, true])
    e2e.live(`a staged revert blocks a live ${deleted ? "deleted" : "linked"} child notice`, () =>
      Effect.gen(function* () {
        const admitted = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const attempt = yield* noticeAttempt(
          Deferred.succeed(admitted, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        const h = yield* harness({ replacements: [attempt.replacement] })
        const link = deleted ? yield* launchBlockedChild(h) : (yield* h.call("launch")).link
        if (deleted) yield* h.sessions.remove(link.child_id)
        yield* Deferred.await(admitted)
        const sessionID = h.parent.id
        const count = (yield* h.llm.requests()).length
        const owner = h.database.db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, sessionID))
          .get()
        const before = yield* owner
        yield* Effect.gen(function* () {
          expect(before?.state).toBe("completed")
          expect(yield* h.sessions.inbox(sessionID)).toMatchObject([{ id: link.notification_id }])
          yield* h.sessions.revert.stage({ sessionID, messageID: link.parent_message_id, files: false })
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        yield* attempt.settled
        expect({
          calls: (yield* h.llm.requests()).length,
          pending: (yield* h.sessions.inbox(sessionID)).map((item) => item.id),
        }).toEqual({ calls: count, pending: [link.notification_id] })
        expect(yield* owner).toEqual(before)
        expect((yield* h.sessions.get(sessionID)).revert?.messageID).toBe(link.parent_message_id)
        expect(yield* h.store.message(link.notification_id)).toBeUndefined()
      }),
    )

  e2e.live("an ordinary parent execution cannot promote a retained report after archive", () =>
    Effect.gen(function* () {
      const admitted = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const h = yield* harness({
        inbox: beforeLinkedAdmission(
          Effect.void,
          Deferred.succeed(admitted, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      })
      const link = yield* launchBlockedChild(h)
      yield* h.sessions.remove(link.child_id)
      yield* Deferred.await(admitted)
      yield* Effect.gen(function* () {
        expect(yield* h.sessions.inbox(h.parent.id)).toMatchObject([{ id: link.notification_id, type: "synthetic" }])
        yield* h.sessions.archive(h.parent.id)
        const user = yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Run other input", resume: false })
        const inbox = Context.get(h.context, SessionInbox.Service)
        yield* inbox.promote(h.parent.id, "input")
        expect(yield* h.store.message(link.notification_id)).toBeUndefined()
        expect(yield* h.store.message(user.id)).toBeDefined()
        expect(yield* h.sessions.inbox(h.parent.id)).toMatchObject([{ id: link.notification_id }])
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    }),
  )

  e2e.live("a retained report is durable input when its execution start is published", () =>
    Effect.gen(function* () {
      const start = yield* noticeStart("after")
      const h = yield* harness({ replacements: [start.replacement] })
      const link = yield* launchBlockedChild(h)
      const neighbor = yield* h.sessions.prompt({
        sessionID: h.parent.id,
        text: "Keep queued",
        delivery: "queue",
        resume: false,
      })
      const count = (yield* h.llm.requests()).length
      start.arm()
      yield* h.sessions.remove(link.child_id)
      yield* start.reached
      yield* Effect.gen(function* () {
        expect((yield* claims(h))[h.parent.id]).toBe(true)
        expect(yield* h.llm.requests()).toHaveLength(count)
        expect(yield* h.store.message(link.notification_id)).toMatchObject({
          sessionID: h.parent.id,
          message: { type: "synthetic", metadata: { childID: link.child_id, state: "cancelled" } },
        })
        expect((yield* h.sessions.inbox(h.parent.id)).map((item) => item.id)).toEqual([neighbor.id])
      }).pipe(Effect.ensuring(start.release))
      yield* h.sessions.wait(h.parent.id)
      expect(yield* h.llm.requests()).toHaveLength(count + 1)
      expect((yield* h.sessions.inbox(h.parent.id)).map((item) => item.id)).toEqual([neighbor.id])
    }),
  )

  e2e.live("Stop durably cancels a committed exact notice before start dispatch returns", () =>
    Effect.gen(function* () {
      const start = yield* noticeStart("after")
      const h = yield* harness({ replacements: [start.replacement] })
      const link = yield* launchBlockedChild(h)
      const peer = yield* h.sessions.create({ location: h.location, model: h.parent.model })
      const blockedPeer = yield* blocked()
      yield* h.llm.serve(script({ build: [blockedPeer.response] }))
      yield* h.sessions.prompt({ sessionID: peer.id, text: "Run independently" })
      yield* blockedPeer.started
      const count = (yield* h.llm.requests()).length
      const owner = h.database.db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, h.parent.id))
        .get()

      start.arm()
      yield* h.sessions.remove(link.child_id)
      yield* start.reached
      yield* Effect.gen(function* () {
        const committed = yield* owner
        expect(committed?.desired_active).toBe(true)
        expect(yield* h.store.message(link.notification_id)).toBeDefined()
        expect(yield* h.execution.interrupt(h.parent.id).pipe(Effect.timeout("3 seconds"))).toBe(true)
        expect(yield* owner).toMatchObject({ id: committed?.id, fence: committed?.fence, desired_active: false })
        expect(yield* h.execution.isActive(h.parent.id)).toBe(true)
        expect(yield* h.execution.interrupt(peer.id).pipe(Effect.timeout("3 seconds"))).toBe(true)
        yield* h.execution.awaitIdle(peer.id).pipe(Effect.timeout("3 seconds"))
      }).pipe(Effect.ensuring(start.release))

      yield* h.execution.awaitIdle(h.parent.id)
      expect(yield* owner).toMatchObject({ state: "cancelled", desired_active: false })
      expect((yield* claims(h))[h.parent.id]).toBe(false)
      expect(yield* h.llm.requests()).toHaveLength(count)
    }),
  )

  e2e.live("Resume joining an exact notice cannot authorize an advisory wake after Stop", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const model = yield* blocked()
      yield* h.llm.serve(script({ build: [model.response] }))
      const notice = yield* h.sessions.synthetic({ sessionID: h.parent.id, text: "Exact notice", resume: false })
      const notifying = yield* h.execution.notify(h.parent.id, notice.id).pipe(Effect.forkScoped)
      yield* model.started
      const resuming = yield* h.execution.resume(h.parent.id).pipe(Effect.forkScoped({ startImmediately: true }))
      resuming.currentDispatcher.flush()
      expect(resuming.pollUnsafe()).toBeUndefined()

      expect(yield* h.execution.interrupt(h.parent.id)).toBe(true)
      expect(Exit.isFailure(yield* Fiber.await(resuming))).toBe(true)
      expect(Exit.isFailure(yield* Fiber.await(notifying))).toBe(true)
      yield* h.execution.awaitIdle(h.parent.id)
      const owner = h.database.db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, h.parent.id))
        .get()
      const stopped = yield* owner
      expect(stopped).toMatchObject({ state: "cancelled", desired_active: false })

      const count = (yield* h.llm.requests()).length
      const advisory = yield* h.sessions.synthetic({ sessionID: h.parent.id, text: "Unrelated advisory input" })
      yield* h.execution.awaitIdle(h.parent.id)
      expect(yield* owner).toEqual(stopped)
      expect(yield* h.store.message(advisory.id)).toBeUndefined()
      expect(yield* h.llm.requests()).toHaveLength(count)

      const user = yield* h.sessions.prompt({ sessionID: h.parent.id, text: "New user input after Stop" })
      yield* h.execution.awaitIdle(h.parent.id)
      expect(yield* h.store.message(user.id)).toBeDefined()
      expect(yield* owner).toMatchObject({ state: "completed", desired_active: false })
    }),
  )

  e2e.live("a failed exact report promotion rolls back its execution claim", () =>
    Effect.gen(function* () {
      const admitted = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const h = yield* harness({
        inbox: beforeLinkedAdmission(
          Effect.void,
          Deferred.succeed(admitted, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      })
      const link = yield* launchBlockedChild(h)
      yield* h.sessions.remove(link.child_id)
      yield* Deferred.await(admitted)
      yield* Effect.gen(function* () {
        const db = h.database.db
        const owner = db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, h.parent.id))
          .get()
        const before = yield* owner
        const count = (yield* h.llm.requests()).length
        yield* db.run(sql`CREATE TRIGGER reject_notice_delivery BEFORE DELETE ON session_inbox
          BEGIN SELECT RAISE(ABORT, 'fixture rejects notice delivery'); END`)
        const failed = yield* h.execution.notify(h.parent.id, link.notification_id).pipe(Effect.exit)
        if (Exit.isSuccess(failed)) return yield* Effect.die("Expected notice delivery to roll back")
        expect(Cause.pretty(failed.cause)).toContain("fixture rejects notice delivery")
        expect(yield* owner).toEqual(before)
        expect((yield* claims(h))[h.parent.id]).toBe(false)
        expect(yield* h.store.message(link.notification_id)).toBeUndefined()
        expect(yield* h.sessions.inbox(h.parent.id)).toMatchObject([{ id: link.notification_id }])
        expect(yield* retainedReports(h)).toMatchObject([{ id: link.notification_id }])
        expect(yield* h.llm.requests()).toHaveLength(count)
        yield* db.run(sql`DROP TRIGGER reject_notice_delivery`)
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
      yield* waitForReports(h, h.parent.id, 1)
      expect((yield* deliveredReports(h, h.parent.id)).map((report) => report.id)).toEqual([link.notification_id])
    }),
  )

  for (const change of ["archive", "placement change", "cancel", "stop"] as const)
    e2e.live(`a retained report reserved before ${change} cannot start without its input`, () =>
      Effect.gen(function* () {
        const start = yield* noticeStart("before")
        const h = yield* harness({ replacements: [start.replacement] })
        const link = yield* launchBlockedChild(h)
        const sibling = change === "cancel" ? yield* launchBlockedChild(h, "call-sibling") : undefined
        const count = (yield* h.llm.requests()).length
        const ref = { sessionID: h.parent.id, inboxID: link.notification_id }
        start.arm()
        yield* h.sessions.remove(link.child_id)
        yield* start.reached
        const receipts = yield* Effect.gen(function* () {
          expect(yield* h.execution.isActive(h.parent.id)).toBe(true)
          expect(yield* h.sessions.inbox(h.parent.id)).toMatchObject([{ id: ref.inboxID }])
          if (change === "archive") yield* h.sessions.archive(h.parent.id)
          if (change === "placement change")
            yield* h.database.db
              .update(SessionDeletedChildReportTable)
              .set({ directory: path.join(h.dir.path, "different-placement") })
              .where(eq(SessionDeletedChildReportTable.id, ref.inboxID))
          if (change === "stop") expect(yield* h.execution.interrupt(h.parent.id)).toBe(true)
          if (change === "cancel") {
            const db = h.database.db
            yield* db.run(sql`CREATE TRIGGER reject_notice_cancellation BEFORE DELETE ON session_deleted_child_report
              BEGIN SELECT RAISE(ABORT, 'fixture rejects receipt cancellation'); END`)
            const failed = yield* h.sessions.cancelInbox(ref).pipe(Effect.exit)
            if (Exit.isSuccess(failed)) return yield* Effect.die("Expected inbox cancellation to roll back")
            expect(Cause.pretty(failed.cause)).toContain("fixture rejects receipt cancellation")
            expect(yield* h.sessions.inbox(h.parent.id)).toMatchObject([{ id: ref.inboxID }])
            expect(yield* retainedReports(h)).toMatchObject([{ id: ref.inboxID }])
            yield* db.run(sql`DROP TRIGGER reject_notice_cancellation`)
            yield* h.sessions.cancelInbox(ref)
          }
          return yield* retainedReports(h)
        }).pipe(Effect.ensuring(start.release))
        yield* h.execution.awaitIdle(h.parent.id)
        expect(yield* h.llm.requests()).toHaveLength(count)
        expect((yield* claims(h))[h.parent.id]).toBe(false)
        expect(yield* h.store.message(ref.inboxID)).toBeUndefined()
        expect(receipts.map((report) => report.id)).toEqual(change === "cancel" ? [] : [ref.inboxID])
        expect((yield* h.sessions.inbox(h.parent.id)).map((item) => item.id)).toEqual(
          change === "cancel" ? [] : [ref.inboxID],
        )
        if (sibling) {
          expect(yield* h.execution.isActive(sibling.child_id)).toBe(true)
          expect(yield* h.jobs.get(`child:${sibling.child_id}:${sibling.prompt_id}`)).toMatchObject({
            notificationID: sibling.notification_id,
          })
          expect(yield* h.store.message(sibling.notification_id)).toBeUndefined()
        }
      }),
    )

  e2e.live("a deleted child notice retries if the parent settles after rejecting admission", () =>
    Effect.gen(function* () {
      const admitting = yield* Deferred.make<void>()
      const attempted = yield* Deferred.make<void>()
      const parentStarted = yield* Deferred.make<void>()
      const releaseParent = yield* Deferred.make<void>()
      const parentIdle = yield* Deferred.make<void>()
      const child = yield* blocked()
      const h = yield* harness({
        inbox: beforeLinkedAdmission(
          Deferred.succeed(admitting, undefined).pipe(
            Effect.flatMap((first) => (first ? Deferred.await(parentStarted) : Effect.void)),
          ),
          Deferred.succeed(attempted, undefined).pipe(
            Effect.flatMap((first) => (first ? Deferred.await(parentIdle) : Effect.void)),
          ),
        ),
      })
      const response = Stream.unwrap(
        Deferred.succeed(parentStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseParent)),
          Effect.as(Stream.fromIterable(TestLLM.text("parent settled", "settled"))),
        ),
      )
      yield* h.llm.serve(script({ reviewer: [child.response], build: [TestLLM.text("launched", "launch"), response] }))
      const launched = yield* h.call("call-launch")
      yield* child.started
      yield* h.sessions.remove(launched.link.child_id)
      yield* Deferred.await(admitting)

      yield* Effect.gen(function* () {
        yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Beat the report to admission" })
        yield* Deferred.await(attempted)
        expect(yield* SessionInbox.find(h.database.db, launched.link.notification_id)).toBeUndefined()
        yield* Deferred.succeed(releaseParent, undefined)
        yield* h.execution.awaitIdle(h.parent.id)
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(parentStarted, undefined).pipe(Effect.andThen(Deferred.succeed(parentIdle, undefined))),
        ),
      )

      yield* waitForReports(h, h.parent.id, 1)
      expect(yield* deliveredReports(h, h.parent.id)).toEqual([
        expect.objectContaining({
          id: launched.link.notification_id,
          metadata: expect.objectContaining({ state: "cancelled" }),
        }),
      ])
    }),
  )

  for (const overlap of [true, false])
    e2e.live(
      overlap
        ? "overlapping removals preserve the child stop after the original caller is cancelled"
        : "retrying a removal cancelled after its committed stop preserves the child report",
      () =>
        Effect.gen(function* () {
          const stopped = yield* Deferred.make<void>()
          const releaseStop = yield* Deferred.make<void>()
          const parentStarted = yield* Deferred.make<void>()
          const releaseParent = yield* Deferred.make<void>()
          const interrupts = SessionExecution.node.mapLayer((layer) =>
            Layer.effect(
              SessionExecution.Service,
              Effect.gen(function* () {
                const execution = yield* SessionExecution.Service
                const interrupt: typeof execution.interrupt = (id, options) =>
                  execution
                    .interrupt(id, options)
                    .pipe(
                      Effect.tap((accepted) =>
                        accepted
                          ? Deferred.succeed(stopped, undefined).pipe(Effect.andThen(Deferred.await(releaseStop)))
                          : Effect.void,
                      ),
                    )
                return { ...execution, interrupt }
              }),
            ).pipe(Layer.provide(layer)),
          )
          const h = yield* harness({ replacements: [SessionExecution.node.replace(interrupts)] })
          const child = yield* blocked()
          const parent = Stream.unwrap(
            Deferred.succeed(parentStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseParent)),
              Effect.as(Stream.fromIterable(TestLLM.text("unrelated work finished", "finished"))),
            ),
          )
          yield* h.llm.serve(
            script({ reviewer: [child.response], build: [TestLLM.text("launched", "launch"), parent] }),
          )
          const launched = yield* h.call("call-launch")
          yield* child.started
          yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Keep the parent busy" })
          yield* Deferred.await(parentStarted)
          const remove = h.sessions.remove(launched.link.child_id)
          const first = yield* remove.pipe(Effect.forkScoped)
          yield* Deferred.await(stopped)
          yield* h.execution.awaitIdle(launched.link.child_id)
          expect(yield* retainedReports(h)).toMatchObject([{ id: launched.link.notification_id }])
          const job = (yield* h.jobs.pendingBackground).find((job) => job.id === launched.jobID)
          expect(job).toMatchObject({ notificationID: launched.link.notification_id })
          expect(job?.status).not.toBe("cancelled")

          const second = overlap ? yield* remove.pipe(Effect.forkScoped({ startImmediately: true })) : undefined
          yield* Fiber.interrupt(first)
          yield* Deferred.succeed(releaseStop, undefined)
          yield* second ? Fiber.join(second) : remove

          expect(yield* h.store.get(launched.link.child_id)).toBeUndefined()
          expect(yield* h.execution.isActive(h.parent.id)).toBe(true)
          expect(yield* h.sessions.inbox(h.parent.id)).toEqual([])
          expect(yield* retainedReports(h)).toMatchObject([
            { id: launched.link.notification_id, payload: { metadata: { state: "cancelled" } } },
          ])
          const requests = (yield* h.llm.requests()).length
          yield* Deferred.succeed(releaseParent, undefined)
          yield* waitForReports(h, h.parent.id, 1)
          expect(yield* deliveredReports(h, h.parent.id)).toEqual([
            expect.objectContaining({
              id: launched.link.notification_id,
              metadata: expect.objectContaining({ state: "cancelled" }),
            }),
          ])
          expect(yield* h.llm.requests()).toHaveLength(requests + 1)
          expect(yield* h.jobs.pendingBackground).toEqual([])
        }),
    )

  e2e.live("deleting an idle child that never ran does not invent a cancellation", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const child = yield* h.sessions.create({ parentID: h.parent.id })
      expect(yield* h.execution.isActive(child.id)).toBe(false)
      yield* h.sessions.remove(child.id)
      expect(yield* h.store.get(child.id)).toBeUndefined()
      expect(yield* retainedReports(h)).toEqual([])
      expect(yield* h.sessions.inbox(h.parent.id)).toEqual([])
      expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
      expect(yield* h.llm.requests()).toEqual([])
    }),
  )

  for (const archiveParent of [false, true])
    e2e.live(
      archiveParent
        ? "retrying a rolled back child receipt does not notify an archived parent"
        : "retrying a rolled back child receipt cancels the still-owned child once",
      () =>
        Effect.gen(function* () {
          const h = yield* harness()
          const child = yield* blocked()
          const parentStarted = yield* Deferred.make<void>()
          const releaseParent = yield* Deferred.make<void>()
          const parent = Stream.unwrap(
            Deferred.succeed(parentStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseParent)),
              Effect.as(Stream.fromIterable(TestLLM.text("unrelated work finished", "finished"))),
            ),
          )
          yield* h.llm.serve(
            script({ reviewer: [child.response], build: [TestLLM.text("launched", "launch"), parent] }),
          )
          const launched = yield* h.call("call-launch")
          yield* child.started
          yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Keep the parent busy" })
          yield* Deferred.await(parentStarted)

          const db = h.database.db
          yield* db.run(sql`CREATE TRIGGER reject_deleted_receipt BEFORE UPDATE OF cancelled ON session_child
        WHEN NEW.cancelled = 1 AND OLD.cancelled = 0
        BEGIN SELECT RAISE(ABORT, 'fixture rejects child receipt commit'); END`)
          const remove = h.sessions.remove(launched.link.child_id)
          const failed = yield* remove.pipe(Effect.exit)
          if (Exit.isSuccess(failed)) return yield* Effect.die("Expected retention to roll back")
          expect(Cause.pretty(failed.cause)).toContain("fixture rejects child receipt commit")
          expect(yield* h.execution.isActive(launched.link.child_id)).toBe(true)
          expect(yield* h.store.get(launched.link.child_id)).toBeDefined()
          expect(yield* retainedReports(h)).toEqual([])
          const link = yield* db
            .select()
            .from(SessionChildTable)
            .where(eq(SessionChildTable.prompt_id, launched.link.prompt_id))
            .get()
          expect(link?.cancelled).toBe(false)
          const job = (yield* h.jobs.pendingBackground).find((row) => row.id === launched.jobID)
          expect(job).toMatchObject({ notificationID: launched.link.notification_id })
          expect(job?.status).not.toBe("cancelled")

          yield* db.run(sql`DROP TRIGGER reject_deleted_receipt`)
          if (archiveParent) yield* h.sessions.archive(h.parent.id)
          yield* remove
          expect(yield* h.store.get(launched.link.child_id)).toBeUndefined()
          expect(yield* h.sessions.inbox(h.parent.id)).toEqual([])
          const calls = (yield* h.llm.requests()).length
          if (archiveParent) {
            expect(yield* retainedReports(h)).toEqual([])
            yield* Deferred.succeed(releaseParent, undefined)
            yield* h.sessions.wait(h.parent.id)
            expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
            expect(yield* h.llm.requests()).toHaveLength(calls)
            expect(yield* h.jobs.pendingBackground).toEqual([])
            return
          }
          expect(yield* retainedReports(h)).toMatchObject([
            { id: launched.link.notification_id, payload: { metadata: { state: "cancelled" } } },
          ])
          yield* Deferred.succeed(releaseParent, undefined)
          yield* waitForReports(h, h.parent.id, 1)
          expect(yield* deliveredReports(h, h.parent.id)).toEqual([
            expect.objectContaining({
              id: launched.link.notification_id,
              metadata: expect.objectContaining({ state: "cancelled" }),
            }),
          ])
          expect(yield* h.llm.requests()).toHaveLength(calls + 1)
          expect(yield* h.jobs.pendingBackground).toEqual([])
        }),
    )
  e2e.live("deletion rolls back the successor stop and receipt together", () =>
    Effect.gen(function* () {
      const aboutToStop = yield* Deferred.make<void>()
      const allowStop = yield* Deferred.make<void>()
      const interrupts = SessionExecution.node.mapLayer((layer) =>
        Layer.effect(
          SessionExecution.Service,
          Effect.gen(function* () {
            const execution = yield* SessionExecution.Service
            const interrupt: typeof execution.interrupt = (id, options) =>
              Deferred.succeed(aboutToStop, undefined).pipe(
                Effect.flatMap((first) => (first ? Deferred.await(allowStop) : Effect.void)),
                Effect.andThen(execution.interrupt(id, options)),
              )
            return { ...execution, interrupt }
          }),
        ).pipe(Layer.provide(layer)),
      )
      const h = yield* harness({ replacements: [SessionExecution.node.replace(interrupts)] })
      const first = yield* blocked()
      const second = yield* blocked()
      const parentStarted = yield* Deferred.make<void>()
      const releaseParent = yield* Deferred.make<void>()
      const parent = Stream.unwrap(
        Deferred.succeed(parentStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseParent)),
          Effect.as(Stream.fromIterable(TestLLM.text("unrelated work finished", "finished"))),
        ),
      )
      yield* h.llm.serve(
        script({ reviewer: [first.response, second.response], build: [TestLLM.text("launched", "launch"), parent] }),
      )
      const launched = yield* h.call("call-launch")
      const childID = launched.link.child_id
      yield* first.started
      yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Keep the parent busy" })
      yield* Deferred.await(parentStarted)
      const db = h.database.db
      const generation = db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, childID))
        .get()
      const g1 = yield* generation
      const deleting = yield* h.sessions.remove(childID).pipe(Effect.exit, Effect.forkScoped)
      yield* Deferred.await(aboutToStop)
      const g2 = yield* Effect.gen(function* () {
        expect(yield* h.execution.interrupt(childID)).toBe(true)
        yield* h.execution.awaitIdle(childID)
        yield* h.execution.resume(childID).pipe(Effect.exit, Effect.forkScoped)
        yield* second.started
        const g2 = yield* generation
        expect(g2?.fence).toBeGreaterThan(g1?.fence ?? 0)
        yield* db.run(sql`CREATE TRIGGER reject_successor_receipt BEFORE UPDATE OF cancelled ON session_child
          WHEN NEW.cancelled = 1 AND OLD.cancelled = 0
          BEGIN SELECT RAISE(ABORT, 'fixture rejects successor receipt commit'); END`)
        return g2
      }).pipe(Effect.ensuring(Deferred.succeed(allowStop, undefined)))
      const failed = yield* Fiber.join(deleting)
      if (Exit.isSuccess(failed)) return yield* Effect.die("Expected retention to roll back")
      expect(Cause.pretty(failed.cause)).toContain("fixture rejects successor receipt commit")
      const afterFailure = yield* generation
      expect(yield* retainedReports(h)).toEqual([])
      yield* db.run(sql`DROP TRIGGER reject_successor_receipt`)
      yield* h.sessions.remove(childID)
      expect(yield* retainedReports(h)).toMatchObject([
        { id: launched.link.notification_id, payload: { metadata: { state: "cancelled" } } },
      ])
      expect(afterFailure).toMatchObject({ id: g2?.id, fence: g2?.fence, desired_active: true })
      expect(yield* h.store.get(childID)).toBeUndefined()
      expect(yield* h.sessions.inbox(h.parent.id)).toEqual([])
      yield* Deferred.succeed(releaseParent, undefined)
      yield* waitForReports(h, h.parent.id, 1)
      expect(yield* deliveredReports(h, h.parent.id)).toEqual([
        expect.objectContaining({
          id: launched.link.notification_id,
          metadata: expect.objectContaining({ state: "cancelled" }),
        }),
      ])
    }),
  )
})
