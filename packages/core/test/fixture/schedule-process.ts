import { Clock, Context, Effect, Layer, Schema } from "effect"
import { eq } from "drizzle-orm"
import path from "node:path"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Instance } from "@opencode/core/instance/service"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ProjectTable } from "@opencode/core/project/sql"
import { Schedule } from "@opencode/core/schedule"
import { ScheduleTable, ScheduleOccurrenceTable } from "@opencode/core/schedule/sql"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionQueueProcess } from "@opencode/core/session/queue-process"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Document } from "@opencode/schema/config"
import { LanguageModel } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "./models"

export const sessionID = Session.ID.make("ses_owned_schedule_process")
export const fixedClock = (now: number): Clock.Clock => {
  const live = Context.get(Context.empty(), Clock.Clock)
  return {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.succeed(now),
    currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    currentTimeNanos: Effect.succeed(BigInt(now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: live.monotonicTimeNanos,
    sleep: (duration) => live.sleep(duration),
  }
}
const agent = Agent.Info.default(Agent.ID.make("build"))
// This selector exposes only Schedule's selected-path capabilities. No host tools or provider run here.
const selected = (beforeResolve: Effect.Effect<void>) =>
  Layer.mergeAll(
    Layer.mock(Plugin.Service, { awaitActivation: Effect.void }),
    Layer.mock(PluginHooks.Service, { trigger: (_scope, _hook, event) => Effect.succeed(event) }),
    Flag.testLayer([
      Schema.decodeUnknownSync(Document)({ type: "document", info: { experimental: { schedules: true } } }),
    ]),
    Layer.mock(Agent.Service, { select: () => Effect.succeed({ id: agent.id, info: agent }) }),
    Layer.mock(Model.Service, { available: () => Effect.succeed([]) }),
    Layer.mock(SessionRunnerModel.Service, {
      resolve: () =>
        beforeResolve.pipe(
          Effect.as(
            SessionRunnerModel.resolved(
              LanguageModel.make({
                id: "captured",
                provider: "synthetic",
                api: ChatCompletions.with({ baseURL: "https://synthetic.invalid", metadataKey: "synthetic" }),
              }),
              {
                capabilities: { tools: true, input: ["text"], output: ["text"] },
                cost: [],
                limit: { context: 1000, output: 100 },
              },
            ),
          ),
        ),
    }),
  ) as unknown as Layer.Layer<Instance.Services>

export const graph = (
  filename: string,
  wake: Effect.Effect<void> = Effect.void,
  beforeResolve: Effect.Effect<void> = Effect.void,
) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionInbox.node,
      Session.node,
      Schedule.node,
      SessionExecution.node,
      Instance.node,
    ]),
    [
      Database.node.replace(Database.configured({ path: filename })),
      Bus.node.replace(Bus.configured({ persist: true })),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      Config.node.replace(Config.testLayer([])),
      Instance.node.replace(
        Layer.succeed(Instance.Service, { provide: () => (effect) => Effect.provide(effect, selected(beforeResolve)) }),
      ),
      SessionExecution.node.replace(
        Layer.effect(
          SessionExecution.Service,
          Effect.gen(function* () {
            const coordinator = yield* SessionRunCoordinator.make<Session.ID, never>({ drain: () => Effect.void })
            return SessionExecution.Service.of({
              ...SessionExecution.noop(),
              withAdmission: coordinator.withAdmission,
              runtimeStatus: Effect.succeed({
                phase: "running",
                available: true,
                restartSupported: false,
                lineage: "fixture",
                instance: "fixture",
                active: 0,
                parked: 0,
                settlementFailures: 0,
              }),
              wake: () => wake,
            })
          }),
        ),
      ),
    ],
  )

export const seed = (directory: string) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make(directory), sandboxes: [] })
      .onConflictDoNothing()
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        directory,
        slug: "owned",
        version: "test",
        title: "owned",
      })
      .onConflictDoNothing()
  })

if (import.meta.main) {
  const [filename, token, mode] = process.argv.slice(2)
  if (!filename || !token || !["admitted", "rollback", "committed", "claimed"].includes(mode))
    throw new Error("Expected private filename, readiness token and mode")
  setTimeout(() => process.exit(70), 15_000).unref()
  const directory = path.dirname(filename)
  const ready = (boundary: string) =>
    Effect.gen(function* () {
      const identity = yield* SessionQueueProcess.capture
      console.log(`F035_READY ${JSON.stringify({ token, pid: process.pid, boundary, identity })}`)
      yield* Effect.never
    })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* seed(directory)
      const schedules = yield* Schedule.Service
      const database = yield* Database.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "immutable owned input" },
        limit: 1,
      })
      yield* schedules.tick
      const occurrence = yield* database.db
        .select()
        .from(ScheduleOccurrenceTable)
        .where(eq(ScheduleOccurrenceTable.schedule_id, schedule.id))
        .get()
        .pipe(Effect.orDie)
      if (!occurrence?.queue_id) return yield* Effect.die("Actual Schedule did not admit its original slot")
      const queue = SessionQueueStore.make(database.db)
      const scope = { sessionID, projectID: Project.ID.global, directory }
      const identity = yield* SessionQueueProcess.capture
      const fence = { owner: identity ? JSON.stringify(identity) : "portable-unknown-owner", intent: token }
      yield* queue.claim(scope, { ...fence, delivery: "queue", id: occurrence.queue_id })
      if (mode === "claimed") return yield* ready("claimed")
      const messageID = SessionMessage.ID.make(`msg_${occurrence.id}`)
      // Native association-first order is permitted; no user exists yet, so accounting stays zero.
      yield* queue.deliver(scope, { ...fence, id: occurrence.queue_id, messageID })
      yield* sessions.prompt({ sessionID, id: messageID, text: occurrence.text ?? "", resume: false })
      if (mode === "rollback")
        yield* bus.project(SessionEvent.InboxDelivered, () =>
          Effect.gen(function* () {
            const user = yield* database.db
              .select()
              .from(SessionMessageTable)
              .where(eq(SessionMessageTable.id, messageID))
              .get()
              .pipe(Effect.orDie)
            const row = yield* database.db
              .select()
              .from(ScheduleTable)
              .where(eq(ScheduleTable.id, schedule.id))
              .get()
              .pipe(Effect.orDie)
            if (!user || row?.delivered_count !== 1)
              return yield* Effect.die("Barrier did not observe coupled native writes")
            yield* ready("inside-user-counter-transaction")
          }),
        )
      // Queue-owned inputs use the materializer's explicit event, not native-only inbox promotion.
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: messageID })
      yield* ready("committed-user-counter")
    }).pipe(
      Effect.provide(graph(filename, mode === "admitted" ? ready("committed-before-wake") : Effect.void)),
      Effect.scoped,
      Effect.provideService(Global.Service, Global.make({ data: directory })),
      Effect.provideService(Clock.Clock, fixedClock(0)),
    ),
  )
}
