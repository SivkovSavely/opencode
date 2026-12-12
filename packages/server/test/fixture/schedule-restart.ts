import { Clock, Context, Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { TestLLM } from "../../../ai/src/testing"
import { LanguageModel } from "../../../ai/src/effect"
import { ChatCompletions } from "../../../ai/src/apis"
import { Provider } from "@opencode/schema/provider"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Instructions } from "@opencode/core/instructions/index"
import { Model } from "@opencode/core/model"
import { KV } from "@opencode/core/kv"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { Schedule } from "@opencode/core/schedule"
import { ScheduleOccurrenceTable, ScheduleTable } from "@opencode/core/schedule/sql"
import { Changed } from "@opencode/schema/schedule"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionQueueRuntime } from "@opencode/core/session/queue-runtime"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { Snapshot } from "@opencode/core/snapshot"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { Node } from "@opencode/util/effect/app-node"
import { offlineModels } from "../../../core/test/fixture/models"
import { createRoutes } from "../../src/routes"

const [directory, token, mode] = process.argv.slice(2)
if (!directory || !token || !["first", "replacement"].includes(mode))
  throw new Error("Private serving fixture arguments required")
setTimeout(() => process.exit(70), 25_000).unref()
const live = Context.get(Context.empty(), Clock.Clock)
const now = mode === "first" ? 0 : 60_000
const clock: Clock.Clock = {
  currentTimeMillisUnsafe: () => now,
  currentTimeMillis: Effect.succeed(now),
  currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
  currentTimeNanos: Effect.succeed(BigInt(now) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: live.monotonicTimeNanos,
  sleep: (duration) => live.sleep(duration),
}
await Effect.runPromise(
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({
        id: Model.ID.make("synthetic"),
        provider: Provider.ID.make("fixture"),
        api: ChatCompletions.with({ baseURL: "https://fixture.invalid", metadataKey: "fixture" }),
      }),
      {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 1000 },
      },
    )
    const context = yield* Layer.build(
      createRoutes(
        {
          password: "restart-fixture",
          database: { path: `${directory}/restart.sqlite` },
          config: { global: false, system: false, project: false, claude: false },
          models: { fetch: false },
          fs: { filewatcher: false },
        },
        () => [],
        [
          Config.node.replace(Config.testLayer([{ type: "document", info: { experimental: { schedules: true } } }])),
          offlineModels,
          Watcher.node.replace(Watcher.configured({ enabled: false })),
          LayerNodePlatform.aiClient.replace(
            TestLLM.testLayer({ fallback: TestLLM.text("synthetic completion", "answer") }),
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
          Model.node.replace(
            Layer.mock(Model.Service, { available: () => Effect.succeed([]), get: () => Effect.undefined }),
          ),
          Agent.node.replace(
            Layer.mock(Agent.Service, {
              select: () =>
                Effect.succeed({ id: Agent.ID.make("build"), info: Agent.Info.default(Agent.ID.make("build")) }),
              get: () => Effect.succeed(Agent.Info.default(Agent.ID.make("build"))),
              resolve: () => Effect.succeed(Agent.Info.default(Agent.ID.make("build"))),
              list: () => Effect.succeed([Agent.Info.default(Agent.ID.make("build"))]),
            }),
          ),
          SessionRunnerModel.node.replace(
            Node.makeLocationNode({
              service: SessionRunnerModel.Service,
              deps: [],
              layer: Layer.succeed(SessionRunnerModel.Service, {
                select: () =>
                  Effect.succeed({ info: Model.Info.default(model.ref.providerID, model.ref.id), variant: undefined }),
                resolve: () =>
                  Effect.gen(function* () {
                    if (mode === "first") {
                      yield* Deferred.succeed(entered, undefined)
                      yield* Deferred.await(release)
                    }
                    return model
                  }),
              }),
            }),
          ),
        ],
      ).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const execution = Context.get(context, SessionExecution.Service)
    const schedules = Context.get(context, Schedule.Service)
    const sessions = Context.get(context, Session.Service)
    const database = Context.get(context, Database.Service)
    const kv = Context.get(context, KV.Service)
    const bus = Context.get(context, Bus.Service)
    const observeSlot = Effect.fn("Fixture.observeSlot")(function* (
      sessionID: Session.ID,
      status: "deferred" | "accepted",
    ) {
      const observed = yield* Deferred.make<void>()
      yield* bus.subscribe(Changed).pipe(
        Stream.filter((event) => event.data.sessionID === sessionID),
        Stream.runForEach(() =>
          Effect.gen(function* () {
            const occurrences = yield* database.db.select().from(ScheduleOccurrenceTable).all()
            const occurrence = occurrences.find(
              (row) => row.session_id === sessionID && row.scheduled_at === 0 && row.status === status,
            )
            if (!occurrence) return
            const cursor = yield* kv.get("schedule:cursor")
            if (cursor !== occurrence.schedule_id) return yield* Effect.die("Automatic loop cursor mismatch")
            console.log(
              `F035_AUTO_SLOT ${JSON.stringify({ token, pid: process.pid, status, id: occurrence.id, scheduledAt: occurrence.scheduled_at, cursor })}`,
            )
            yield* Deferred.succeed(observed, undefined)
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      return observed
    })
    const startupCursor = yield* kv.get("schedule:cursor")
    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler(request) })
    console.log(`Serving graph built ${mode}`)
    yield* Effect.addFinalizer(() => Effect.sync(() => server.stop(true)))
    if (mode === "first") {
      const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
      yield* sessions.prompt({ sessionID: session.id, text: "native active input", resume: false })
      const work = yield* execution.resume(session.id).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      console.log("Native execution selection entered")
      yield* schedules.create({
        sessionID: session.id,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "deferred served input" },
        sessionState: "idle",
        deferUntilIdle: true,
        missed: "all",
        limit: 1,
      })
      const deferred = yield* observeSlot(session.id, "deferred")
      yield* Effect.forkScoped(schedules.run)
      yield* Deferred.await(deferred)
      console.log("Original idle occurrence deferred by native Schedule.run")
      yield* execution.configureRuntime(false)
      yield* execution.requestRuntime("shutdown")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.await(work)
      yield* execution.awaitIdle(session.id)
      console.log("Original execution parked by native shutdown")
    }
    if (mode === "replacement") {
      const row = yield* database.db.select().from(ScheduleTable).get()
      if (!row?.session_id) return yield* Effect.die("Missing retained schedule")
      const sessionID = row.session_id
      const completed = yield* Deferred.make<void>()
      yield* bus.listen((event) =>
        Effect.sync(() => console.log(`Native restart event ${event.type} ${JSON.stringify(event.data)}`)),
      )
      const completion = yield* bus.subscribe(SessionEvent.Execution.Succeeded).pipe(
        Stream.filter((event) => event.data.sessionID === sessionID),
        Stream.take(1),
        Stream.runForEach(() => Deferred.succeed(completed, undefined)),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Context.get(context, SessionRestart.Service).resumeSuspendedSessions
      yield* Deferred.await(completed)
      yield* Fiber.join(completion)
      yield* execution.awaitIdle(sessionID)
      const delivered = yield* Deferred.make<void>()
      const delivery = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
        Stream.filter((event) => event.data.sessionID === sessionID),
        Stream.take(1),
        Stream.runForEach(() => Deferred.succeed(delivered, undefined)),
        Effect.forkChild({ startImmediately: true }),
      )
      const accepted = yield* observeSlot(sessionID, "accepted")
      yield* Effect.forkScoped(schedules.run)
      yield* Deferred.await(accepted)
      const queue = Context.get(context, SessionQueueRuntime.Service)
      const session = yield* sessions.get(sessionID)
      // Native restart intentionally blocks queued work until the operator explicitly resumes it.
      yield* queue.resume({
        sessionID: session.id,
        projectID: session.projectID,
        directory: session.location.directory,
      })
      yield* Deferred.await(delivered)
      yield* execution.awaitIdle(sessionID)
      yield* Fiber.join(delivery)
    }
    console.log(
      `F035_SERVE_READY ${JSON.stringify({ token, pid: process.pid, mode, scheduler: "native-run", now, startupCursor, cursor: yield* kv.get("schedule:cursor"), url: `http://127.0.0.1:${server.port}` })}`,
    )
    yield* Effect.never
  }).pipe(
    Effect.scoped,
    Effect.provideService(Global.Service, Global.make({ data: directory })),
    Effect.provideService(Clock.Clock, clock),
  ),
)
