import { describe, expect } from "bun:test"
import { FileSystem } from "@opencode/core/filesystem"
import {
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Latch,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  Sink,
  Stream,
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import { ExitCode, makeHandle, ProcessId } from "effect/process/ChildProcessSpawner"
import { TestClock } from "effect/testing"
import { eq, sql } from "drizzle-orm"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Image } from "@opencode/core/image"
import { Instance } from "@opencode/core/instance/service"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Schedule } from "@opencode/core/schedule"
import { ScheduleOccurrenceTable, ScheduleTable } from "@opencode/core/schedule/sql"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { ShellSelect } from "@opencode/core/shell/select"
import { Tool } from "@opencode/core/tool"
import { McpTool } from "@opencode/core/tool/mcp"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Snapshot } from "@opencode/core/snapshot"
import { Skill } from "@opencode/core/skill"
import { Config } from "@opencode/core/config"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { imagePassthrough } from "./lib/image"
import { offlineModels } from "./fixture/models"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { SessionQueueControlTable, SessionQueueEntryTable } from "@opencode/core/session/queue.sql"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { LanguageModel } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { KVTable } from "@opencode/core/kv/sql"
import { SessionExecutionTable } from "@opencode/core/session/execution/sql"
import { Provider } from "@opencode/schema/provider"
import { SessionQueueProcess } from "@opencode/core/session/queue-process"
import { tmpdirScoped } from "./fixture/tmpdir"
import { Global } from "@opencode/util/global"

const enabledDirectory = "/enabled"
const disabledDirectory = "/disabled"
const toggleDirectory = "/toggle"
const missingDirectory = "/missing"
// Only this OS identity proof needs Linux /proc; unknown-claim safety below is portable.
const nativeIdentity = await Effect.runPromise(SessionQueueProcess.capture)

const wakes: Session.ID[] = []
/** Runs inside the next wake, which happens while a schedule is firing. */
let duringWake: Effect.Effect<void> = Effect.void
let duringRun: Effect.Effect<void> = Effect.void
let beforeSelection: Effect.Effect<void> = Effect.void
let beforeSettings: Effect.Effect<void> = Effect.void
let beforeLocation: Effect.Effect<void> = Effect.void
let beforeAdmission = (_sessionID: Session.ID): Effect.Effect<void> => Effect.void
const execution = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const coordinator = yield* SessionRunCoordinator.make<Session.ID, never>({
      drain: () => Effect.suspend(() => duringRun),
    })
    return SessionExecution.Service.of({
      ...SessionExecution.noop(),
      runtimeStatus: Effect.succeed({
        phase: "running",
        available: true,
        restartSupported: false,
        lineage: "synthetic",
        instance: "synthetic",
        active: 0,
        parked: 0,
        settlementFailures: 0,
      }),
      active: coordinator.active,
      isActive: coordinator.isActive,
      withAdmission: (sessionID, admit) =>
        Effect.suspend(() => beforeAdmission(sessionID)).pipe(
          Effect.andThen(coordinator.withAdmission(sessionID, admit)),
        ),
      resume: (sessionID, options) => coordinator.run(sessionID, !options?.continued, options?.continued),
      interrupt: () => Effect.succeed(false),
      wake: (sessionID) =>
        Effect.suspend(() => {
          wakes.push(sessionID)
          const effect = duringWake
          duringWake = Effect.void
          return effect
        }),
      awaitIdle: coordinator.awaitIdle,
    })
  }),
)
const enabledEntries = [
  new Document({
    type: "document",
    info: new Info({
      timezone: "America/New_York",
      experimental: new ConfigExperimental.Info({ schedules: true }),
    }),
  }),
]
const disabledEntries = [
  new Document({
    type: "document",
    info: new Info({
      experimental: new ConfigExperimental.Info({ schedules: false }),
    }),
  }),
]
const enabled = Config.testLayer(enabledEntries)
const disabled = Config.testLayer(disabledEntries)
/** A location whose flag the test turns on, counting every config read. */
const toggle = { on: false, reads: 0 }
const toggled = Layer.succeed(
  Config.Service,
  Config.Service.of({
    entries: () =>
      beforeSettings.pipe(
        Effect.andThen(
          Effect.sync(() => {
            toggle.reads++
            return toggle.on ? enabledEntries : disabledEntries
          }),
        ),
      ),
    changes: () => Stream.empty,
  }),
)
/** Fake shell state and permission rules reset by `setup`. */
const shellState = {
  exitCode: 0,
  stdout: "",
  stderr: "",
  hangMs: 0,
  runs: [] as string[],
  missingNow: false,
}
const slack = { replies: 0, reads: 0, exports: 0, failing: false }
let agentRules: Permission.Ruleset = [{ action: "*", resource: "*", effect: "allow" }]
let activationGate: Effect.Effect<void> = Effect.void

const testEnvironment = Layer.effect(
  Environment.Service,
  Effect.gen(function* () {
    const memory = Environment.makeMemoryDriver()
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const script = command._tag === "StandardCommand" ? (command.args.at(-1) ?? command.command) : "pipeline"
        shellState.runs.push(Redacted.isRedacted(script) ? Redacted.value(script) : script)
        if (shellState.hangMs > 0) yield* Effect.sleep(shellState.hangMs)
        const outBytes = new TextEncoder().encode(shellState.stdout)
        const errBytes = new TextEncoder().encode(shellState.stderr)
        return makeHandle({
          pid: ProcessId(1),
          exitCode: Effect.succeed(ExitCode(shellState.exitCode)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: outBytes.byteLength > 0 ? Stream.make(outBytes) : Stream.empty,
          stderr: errBytes.byteLength > 0 ? Stream.make(errBytes) : Stream.empty,
          all: outBytes.byteLength > 0 ? Stream.make(outBytes) : Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        })
      }),
    )
    const environment = Environment.make(Environment.ID.make("schedule-test"), { ...memory, spawner })
    yield* environment.files.mkdir(enabledDirectory).pipe(Effect.orDie)
    yield* environment.files.mkdir(toggleDirectory).pipe(Effect.orDie)
    return environment
  }),
)

const configureAgent = Layer.effectDiscard(
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const tools = yield* Tool.Service
    const permission = yield* Permission.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.defaultID, (agent) => {
        agent.permissions = [...agentRules]
      }),
    )
    yield* tools.transform((editor) => {
      editor.add({
        name: "read_thread",
        description: "Read the thread",
        input: Schema.Struct({}),
        output: Schema.Struct({ replies: Schema.Number }),
        options: { namespace: "slack" },
        execute: (_input, context) =>
          permission
            .assert({
              action: "slack_read_thread",
              resources: ["*"],
              sessionID: context.sessionID,
              agent: context.agent,
            })
            .pipe(
              Effect.orDie,
              Effect.flatMap(() => {
                if (slack.failing) return Effect.fail(new Tool.Error({ message: "Slack is down" }))
                slack.reads++
                return Effect.succeed({ output: { replies: slack.replies } })
              }),
            ),
      })
      editor.add({
        name: "export_thread",
        description: "Export the thread to a file",
        input: Schema.Struct({}),
        options: { namespace: "slack" },
        execute: (_input, context) =>
          permission
            .assert({ action: "file_write", resources: ["*"], sessionID: context.sessionID, agent: context.agent })
            .pipe(
              Effect.orDie,
              Effect.map(() => {
                slack.exports++
                return { content: "exported" }
              }),
            ),
      })
      editor.add({
        name: "dangerous_edit",
        description: "Mutates files",
        input: Schema.Struct({}),
        options: { namespace: "slack", permission: "edit" },
        execute: () => Effect.succeed({ content: "edited" }),
      })
    })
  }),
)

const locations = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const saved = yield* PermissionSaved.Service
      return yield* makeLocationServiceMap(
        (ref: Location.Ref): Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError> => {
          if (ref.directory === missingDirectory && shellState.missingNow) {
            return Layer.effectDiscard(
              Effect.fail(
                new FileSystem.DirectoryNotFoundError({ directory: ref.directory, cause: new Error("missing") }),
              ),
            ) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>
          }
          const configuration =
            ref.directory === enabledDirectory || ref.directory === missingDirectory
              ? enabled
              : ref.directory === toggleDirectory
                ? toggled
                : disabled
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
          return Layer.mergeAll(
            Layer.effectDiscard(Effect.suspend(() => beforeLocation)),
            configureAgent.pipe(
              Layer.provideMerge(
                LayerNode.compile(
                  LayerNode.group([
                    Location.node,
                    Environment.node,
                    Config.node,
                    Flag.node,
                    PluginHooks.node,
                    Skill.node,
                    Tool.node,
                    Agent.node,
                    Permission.node,
                    FileAccess.node,
                  ]),
                  {
                    replacements: [
                      Config.node.replace(configuration),
                      offlineModels,
                      Watcher.node.replace(Watcher.configured({ enabled: false })),
                      Bus.node.replace(Layer.succeed(Bus.Service, bus)),
                      SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
                      PermissionSaved.node.replace(Layer.succeed(PermissionSaved.Service, saved)),
                      Location.node.replace(Layer.succeed(Location.Service, location(ref))),
                      Environment.node.replace(testEnvironment),
                      Image.node.replace(imagePassthrough),
                    ],
                  },
                ),
              ),
            ),
            Layer.mock(McpTool.Service, { flush: Effect.void }),
            Layer.mock(Model.Service, { available: () => Effect.succeed([]) }),
            Layer.mock(ModelResolver.Service, {
              fallback: () =>
                Effect.suspend(() => beforeSelection).pipe(
                  Effect.as(Model.Info.default(Provider.ID.make("synthetic"), Model.ID.make("synthetic"))),
                ),
            }),
            Layer.mock(SessionRunnerModel.Service, {
              // Prompt delivery can run inside schedule preparation without re-entering its gate.
              select: () =>
                Effect.succeed({
                  info: Model.Info.default(Provider.ID.make("synthetic"), Model.ID.make("synthetic")),
                  variant: undefined,
                }),
              resolve: () =>
                Effect.suspend(() => beforeSelection).pipe(
                  Effect.as(
                    SessionRunnerModel.resolved(
                      LanguageModel.make({
                        id: "synthetic",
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
            Layer.succeed(
              ShellSelect.Service,
              ShellSelect.Service.of({
                transform: () => Effect.die("unused"),
                reload: () => Effect.void,
                resolve: () => Effect.succeed("/bin/bash"),
              }),
            ),
            Layer.mock(Snapshot.Service, { capture: () => Effect.undefined, restore: () => Effect.void }),
            Layer.succeed(Plugin.Service, {
              awaitActivation: Effect.suspend(() => activationGate),
            } as unknown as Plugin.Interface),
          ).pipe(Layer.fresh) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>
        },
      )
    }),
  ),
  deps: [Bus.node, SessionStore.node, PermissionSaved.node],
})
const graph = (path = ":memory:") =>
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
      LocationServiceMap.node,
    ]),
    [
      Database.node.replace(Database.configured({ path })),
      Config.node.replace(Config.testLayer([])),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      Bus.node.replace(Bus.configured({ persist: true })),
      SessionExecution.node.replace(execution),
      LocationServiceMap.node.replace(locations),
    ],
  )
const it = testEffect(graph())

const sessionID = Session.ID.make("ses_schedule_test")

const setup = (directory = enabledDirectory) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "test", directory, title: "test", version: "test" })
      .run()
      .pipe(Effect.orDie)
    wakes.length = 0
    duringWake = Effect.void
    duringRun = Effect.void
    beforeSelection = Effect.void
    beforeSettings = Effect.void
    beforeLocation = Effect.void
    beforeAdmission = () => Effect.void
    toggle.on = false
    toggle.reads = 0
    shellState.exitCode = 0
    shellState.stdout = ""
    shellState.stderr = ""
    shellState.hangMs = 0
    shellState.runs = []
    shellState.missingNow = false
    slack.replies = 0
    slack.reads = 0
    slack.exports = 0
    slack.failing = false
    agentRules = [{ action: "*", resource: "*", effect: "allow" }]
    activationGate = Effect.void
    return yield* Schedule.Service
  })

const setTime = (iso: string) => TestClock.setTime(Date.parse(iso))
const pending = Database.Service.use(({ db }) =>
  db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.id)),
    ),
)
const queued = Database.Service.use(({ db }) =>
  db
    .select({ id: SessionQueueEntryTable.id })
    .from(SessionQueueEntryTable)
    .where(eq(SessionQueueEntryTable.state, "pending"))
    .orderBy(SessionQueueEntryTable.position)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.id)),
    ),
)
const queueItem = (id: string) =>
  Database.Service.use(({ db }) =>
    db.select().from(SessionQueueEntryTable).where(eq(SessionQueueEntryTable.id, id)).get().pipe(Effect.orDie),
  )
/** Moves pending prompts into the transcript, as a running Session would. */
const deliver = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const bus = yield* Bus.Service
  const sessions = yield* Session.Service
  const queue = SessionQueueStore.make(db)
  const scope = { sessionID, projectID: Project.ID.global, directory: enabledDirectory }
  const fence = { owner: "synthetic-delivery", intent: "synthetic-delivery" }
  for (;;) {
    const item = yield* queue.claim(scope, { ...fence, delivery: "queue" })
    if (!item) break
    if (item.payload.kind !== "prompt") return yield* Effect.die("Unexpected non-prompt fixture")
    const id = SessionMessage.ID.make(`msg_${item.id}`)
    yield* sessions.prompt({ sessionID, id, text: item.payload.text, resume: false })
    yield* SessionInbox.promote(db, bus, sessionID, "steer")
    yield* queue.deliver(scope, { ...fence, id: item.id, messageID: id })
  }
  yield* SessionInbox.promote(db, bus, sessionID, "steer")
})
const messageID = (schedule: Schedule.Info, run: number) => SessionMessage.ID.make(`msg_${schedule.id}_${run}`)
const iso = (time: DateTime.Utc | undefined) => time && DateTime.formatIso(time)

describe("Schedule", () => {
  it.effect("native conditional preview accepts 15/30 second cadence without relaxing ordinary admission", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      shellState.exitCode = 1
      const until = yield* schedules.create({
        sessionID,
        until: { type: "shell", run: "false" },
        action: { type: "prompt", prompt: "native short check" },
      })
      expect(until.when).toMatchObject({ type: "every", every: "30 seconds" })
      const runs = shellState.runs.length
      for (const seconds of [15, 30]) {
        const when = { type: "every" as const, every: `${seconds} seconds` }
        expect(
          (yield* schedules.preview({ when, from: DateTime.makeUnsafe(0), conditional: true, count: 2 })).map(
            DateTime.toEpochMillis,
          ),
        ).toEqual([seconds * 1000, seconds * 2000])
        expect(yield* schedules.preview({ when, count: 1 }).pipe(Effect.flip)).toBeInstanceOf(Schedule.InvalidError)
        expect(
          yield* schedules
            .create({ sessionID, when, action: { type: "prompt", prompt: "ordinary invalid" } })
            .pipe(Effect.flip),
        ).toBeInstanceOf(Schedule.InvalidError)
      }
      expect(shellState.runs).toHaveLength(runs)
      expect(
        yield* schedules.preview({ when: { type: "every", every: "14 seconds" }, conditional: true }).pipe(Effect.flip),
      ).toBeInstanceOf(Schedule.InvalidError)
      expect(yield* schedules.list({ sessionID })).toHaveLength(1)
    }),
  )

  for (const mode of ["ordinary", "if", "until"] as const)
    it.effect(`a ${mode} timing edit cannot move first due beyond its retained native end`, () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        shellState.exitCode = 1
        const runtime = yield* SessionExecution.Service
        const started = yield* Deferred.make<void>()
        const stop = yield* Deferred.make<void>()
        duringRun = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(stop)))
        const running = yield* runtime.resume(sessionID).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(started)
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "every", every: "1 minute" },
          ...(mode === "if" ? { if: { type: "shell" as const, run: "false" } } : {}),
          ...(mode === "until" ? { until: { type: "shell" as const, run: "false" } } : {}),
          ends: { after: "10 minutes", times: 4 },
          sessionState: "idle",
          deferUntilIdle: true,
          action: { type: "prompt", prompt: "retained end" },
        })
        yield* TestClock.adjust("1 minute")
        yield* schedules.tick
        const database = yield* Database.Service
        const before = yield* database.db.select().from(ScheduleTable).where(eq(ScheduleTable.id, schedule.id)).get()
        const history = yield* schedules.history({ sessionID, scheduleID: schedule.id })
        expect(history.items[0]).toMatchObject({ status: "deferred" })
        const error = yield* schedules
          .update(schedule.id, { when: { type: "every", every: "1 hour" } })
          .pipe(Effect.flip)
        expect(error).toBeInstanceOf(Schedule.InvalidError)
        expect(yield* database.db.select().from(ScheduleTable).where(eq(ScheduleTable.id, schedule.id)).get()).toEqual(
          before,
        )
        expect(yield* schedules.history({ sessionID, scheduleID: schedule.id })).toEqual(history)
        expect(yield* queued).toEqual([])
        const valid = yield* schedules.update(schedule.id, { when: { type: "every", every: "5 minutes" } })
        expect(iso(valid.nextDueAt)).toBe("1970-01-01T00:06:00.000Z")
        expect((yield* schedules.history({ sessionID, scheduleID: schedule.id })).items[0]).toMatchObject({
          id: history.items[0].id,
          status: "discarded",
        })
        const equal = yield* schedules.update(schedule.id, { when: { type: "every", every: "9 minutes" } })
        expect(equal.nextDueAt).toEqual(equal.endsAt)
        expect(equal.runCount).toBe(schedule.runCount)
        expect(equal.remainingRuns).toBe(schedule.remainingRuns)
        expect(equal.deliveredCount).toBe(0)
        yield* Deferred.succeed(stop, undefined)
        yield* Fiber.join(running)
        yield* runtime.awaitIdle(sessionID)
      }),
    )

  for (const changed of ["unchanged", "revision", "lease"] as const)
    it.effect(`a real Location acquisition exception before predicate capture respects ${changed} ownership`, () =>
      Effect.gen(function* () {
        const schedules = yield* setup(toggleDirectory)
        toggle.on = true
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
          action: { type: "prompt", prompt: "before acquisition failure" },
        })
        const database = yield* Database.Service
        const map = yield* LocationServiceMap.Service
        const context = yield* Effect.context<Schedule.Service | Database.Service>()
        beforeSettings = Effect.gen(function* () {
          beforeSettings = Effect.void
          beforeLocation = Effect.gen(function* () {
            if (changed === "revision")
              yield* schedules.update(schedule.id, { action: { type: "prompt", prompt: "new revision" } })
            if (changed === "lease")
              yield* database.db
                .update(KVTable)
                .set({ value: { owner: "successor", generation: "successor", until: 120_000 } })
                .where(eq(KVTable.key, "schedule:leader"))
            return yield* Effect.die("Location initializer failed before lifecycle predicate acquisition")
          }).pipe(Effect.provide(context), Effect.orDie)
          yield* map.invalidate(Location.Ref.make({ directory: AbsolutePath.make(toggleDirectory) }))
        })
        yield* schedules.tick
        expect(yield* queued).toEqual([])
        expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toEqual([])
        const current = yield* database.db
          .select()
          .from(ScheduleTable)
          .where(eq(ScheduleTable.id, schedule.id))
          .get()
          .pipe(Effect.orDie)
        expect(current?.run_count).toBe(0)
        expect(current?.last_outcome).toBe(changed === "unchanged" ? "failed" : null)
        expect(current?.retry_at).toBe(changed === "unchanged" ? 300_000 : null)
      }),
    )

  for (const selectionFails of [false, true])
    it.effect(
      `busy-to-idle resampling skips the slot even when selection ${selectionFails ? "fails" : "succeeds"}`,
      () =>
        Effect.gen(function* () {
          const schedules = yield* setup()
          const runtime = yield* SessionExecution.Service
          const started = yield* Deferred.make<void>()
          const stop = yield* Deferred.make<void>()
          const selecting = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          duringRun = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(stop)))
          const running = yield* runtime.resume(sessionID).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(started)
          const schedule = yield* schedules.create({
            sessionID,
            sessionState: "busy",
            when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
            action: { type: "prompt", prompt: "only while busy" },
          })
          beforeSelection = Deferred.succeed(selecting, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(selectionFails ? Effect.die("selection failed after execution settled") : Effect.void),
          )
          const ticking = yield* schedules.tick.pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(selecting)
          yield* Deferred.succeed(stop, undefined)
          yield* Fiber.join(running)
          yield* runtime.awaitIdle(sessionID)
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(ticking)
          expect(yield* queued).toEqual([])
          expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
            { id: Schedule.OccurrenceID.create(schedule.id, 0), status: "skipped" },
          ])
          expect(yield* schedules.get(schedule.id)).toMatchObject({ runCount: 0, deliveredCount: 0 })
        }),
    )

  for (const edit of ["disable deferral", "busy filter", "retain deferral"] as const)
    it.effect(`a same-grid ${edit} edit settles the original deferred slot without replay`, () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        const runtime = yield* SessionExecution.Service
        const started = yield* Deferred.make<void>()
        const stop = yield* Deferred.make<void>()
        duringRun = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(stop)))
        const running = yield* runtime.resume(sessionID).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(started)
        const schedule = yield* schedules.create({
          sessionID,
          sessionState: "idle",
          deferUntilIdle: true,
          when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
          action: { type: "prompt", prompt: "original deferred input" },
          ends: { times: 4 },
          limit: 2,
        })
        yield* schedules.tick
        const id = Schedule.OccurrenceID.create(schedule.id, 0)
        expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
          { id, scheduledAt: DateTime.makeUnsafe(0), status: "deferred" },
        ])
        if (edit === "busy filter") {
          yield* Deferred.succeed(stop, undefined)
          yield* Fiber.join(running)
          yield* runtime.awaitIdle(sessionID)
        }
        yield* schedules.update(
          schedule.id,
          edit === "disable deferral"
            ? { deferUntilIdle: false }
            : edit === "busy filter"
              ? { sessionState: "busy" }
              : { action: { type: "prompt", prompt: "updated deferred input" } },
        )
        yield* schedules.tick
        expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
          { id, scheduledAt: DateTime.makeUnsafe(0), status: edit === "retain deferral" ? "deferred" : "skipped" },
        ])
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          runCount: 0,
          deliveredCount: 0,
          remainingRuns: 4,
          limit: 2,
        })
        if (edit === "busy filter") {
          const startedAgain = yield* Deferred.make<void>()
          const stopAgain = yield* Deferred.make<void>()
          duringRun = Deferred.succeed(startedAgain, undefined).pipe(Effect.andThen(Deferred.await(stopAgain)))
          const again = yield* runtime.resume(sessionID).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(startedAgain)
          yield* schedules.tick
          yield* Deferred.succeed(stopAgain, undefined)
          yield* Fiber.join(again)
          yield* runtime.awaitIdle(sessionID)
        }
        if (edit !== "busy filter") {
          yield* Deferred.succeed(stop, undefined)
          yield* Fiber.join(running)
          yield* runtime.awaitIdle(sessionID)
          yield* schedules.tick
        }
        expect(yield* queued).toEqual(edit === "retain deferral" ? [id] : [])
        expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
          { id, scheduledAt: DateTime.makeUnsafe(0), status: edit === "retain deferral" ? "accepted" : "skipped" },
        ])
      }),
    )

  it.effect("idle-only without deferral skips busy slots and never replays them after settlement", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const runtime = yield* SessionExecution.Service
      const started = yield* Deferred.make<void>()
      const stop = yield* Deferred.make<void>()
      duringRun = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(stop)))
      const running = yield* runtime.resume(sessionID).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(started)
      const schedule = yield* schedules.create({
        sessionID,
        sessionState: "idle",
        deferUntilIdle: false,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "never replay skipped input" },
      })
      beforeSelection = Effect.die("State mismatch must precede selection")
      yield* schedules.tick
      yield* Deferred.succeed(stop, undefined)
      yield* Fiber.join(running)
      yield* runtime.awaitIdle(sessionID)
      yield* schedules.tick
      expect(yield* queued).toEqual([])
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
        { id: Schedule.OccurrenceID.create(schedule.id, 0), status: "skipped" },
      ])
      expect(yield* schedules.get(schedule.id)).toMatchObject({ runCount: 0, deliveredCount: 0 })
    }),
  )

  it.effect(
    "an uncertain orphan can establish actual delivery after schedule deletion without resurrection or downgrade",
    () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        const database = yield* Database.Service
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const queue = SessionQueueStore.make(database.db)
        const scope = { sessionID, projectID: Project.ID.global, directory: enabledDirectory }
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "in", in: "1 minute" },
          action: { type: "prompt", prompt: "orphan" },
          limit: 1,
        })
        yield* TestClock.adjust("1 minute")
        yield* schedules.tick
        const id = Schedule.OccurrenceID.create(schedule.id, 60_000)
        const fence = { owner: "unverifiable-test-owner", intent: "orphan-test-intent" }
        yield* queue.claim(scope, { ...fence, id, delivery: "queue" })
        yield* schedules.tick
        expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
          { status: "uncertain" },
        ])
        yield* schedules.remove(schedule.id)
        const messageID = SessionMessage.ID.make(`msg_${id}`)
        yield* sessions.prompt({ sessionID, id: messageID, text: "orphan", resume: false })
        yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
        yield* queue.deliver(scope, { ...fence, id, messageID })
        const history = schedules
          .history({ scheduleID: schedule.id, sessionID })
          .pipe(Effect.provideService(Location.Service, location({ directory: AbsolutePath.make(enabledDirectory) })))
        expect((yield* history).items).toMatchObject([{ id, status: "delivered", messageID }])
        yield* database.db.delete(SessionMessageTable).where(eq(SessionMessageTable.id, messageID))
        yield* schedules.tick
        yield* schedules.tick
        expect((yield* history).items).toMatchObject([{ id, status: "delivered", messageID }])
        expect(yield* database.db.select().from(ScheduleTable).all()).toEqual([])
        expect(yield* queued).toEqual([])
      }),
  )

  it.effect("native queue deletion discards an accepted orphan without recreating its schedule or payload", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const queue = SessionQueueStore.make(database.db)
      const scope = { sessionID, projectID: Project.ID.global, directory: enabledDirectory }
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "in", in: "1 minute" },
        action: { type: "prompt", prompt: "deleted orphan" },
      })
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      const id = Schedule.OccurrenceID.create(schedule.id, 60_000)
      yield* schedules.remove(schedule.id)
      const snapshot = yield* queue.snapshot(scope)
      yield* queue.update(scope, { revision: snapshot.revision, mutation: { action: "delete", id } })
      wakes.length = 0
      yield* schedules.tick
      yield* schedules.tick
      expect(
        (yield* schedules
          .history({ scheduleID: schedule.id, sessionID })
          .pipe(Effect.provideService(Location.Service, location({ directory: AbsolutePath.make(enabledDirectory) }))))
          .items,
      ).toMatchObject([{ id, status: "discarded" }])
      expect(yield* queued).toEqual([])
      expect(wakes).toEqual([])
      expect(yield* database.db.select().from(ScheduleTable).all()).toEqual([])
    }),
  )

  for (const evidence of ["execution", "lease"] as const)
    for (const before of [true, false])
      it.effect(
        `a separate file connection commits ${evidence} ${before ? "before" : "after"} actual scheduled admission`,
        () =>
          Effect.gen(function* () {
            const directory = yield* tmpdirScoped("f035-connection-order-")
            const path = `${directory.path}/schedule.sqlite`
            yield* Effect.gen(function* () {
              const schedules = yield* setup()
              const schedule = yield* schedules.create({
                sessionID,
                when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
                action: { type: "prompt", prompt: "committed order" },
              })
              const write = Effect.gen(function* () {
                const independent = yield* Database.Service
                const entries = yield* independent.db.select().from(SessionQueueEntryTable).all()
                expect(entries).toHaveLength(before ? 0 : 1)
                if (evidence === "execution")
                  yield* independent.db.insert(SessionExecutionTable).values({
                    session_id: sessionID,
                    id: "foreign-committed-execution",
                    lineage: "foreign",
                    owner: "foreign",
                    fence: 1,
                    desired_active: true,
                    state: "recovery_needed",
                    directory: enabledDirectory,
                  })
                if (evidence === "lease")
                  yield* independent.db
                    .update(KVTable)
                    .set({ value: { owner: "successor", generation: "successor", until: 120_000 } })
                    .where(eq(KVTable.key, "schedule:leader"))
              }).pipe(
                Effect.provide(Database.layer({ path })),
                Effect.provideService(Global.Service, Global.make({ data: directory.path })),
                Effect.scoped,
                Effect.orDie,
              )
              if (before) beforeSelection = write
              if (!before) duringWake = write
              yield* schedules.tick
              expect(yield* queued).toEqual(before ? [] : [Schedule.OccurrenceID.create(schedule.id, 0)])
              expect((yield* schedules.get(schedule.id)).runCount).toBe(before ? 0 : 1)
              expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toHaveLength(
                before ? 0 : 1,
              )
            }).pipe(Effect.provide(graph(path).pipe(Layer.fresh)), Effect.scoped)
          }),
      )

  it.effect("file graph close/reopen preserves deferred slots, edited input and the saturated scan cursor", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped("f035-file-reopen-")
      const path = `${directory.path}/schedule.sqlite`
      const initial = yield* Effect.gen(function* () {
        const schedules = yield* setup()
        const runtime = yield* SessionExecution.Service
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        duringRun = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
        const running = yield* runtime.resume(sessionID).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(started)
        const ids = yield* Effect.forEach(Array.from({ length: 34 }), () =>
          schedules
            .create({
              sessionID,
              when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
              sessionState: "idle",
              deferUntilIdle: true,
              missed: "all",
              action: { type: "prompt", prompt: "before restart" },
            })
            .pipe(Effect.map((x) => x.id)),
        )
        const first = ids[0]
        if (!first) return yield* Effect.die("Missing first deferred schedule")
        yield* schedules.tick
        expect((yield* schedules.history({ scheduleID: first, sessionID })).items).toMatchObject([
          { id: Schedule.OccurrenceID.create(first, 0), status: "deferred" },
        ])
        const database = yield* Database.Service
        const cursor = yield* database.db.select().from(KVTable).where(eq(KVTable.key, "schedule:cursor")).get()
        expect(cursor?.value).toBe(sessionID)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(running)
        yield* runtime.awaitIdle(sessionID)
        return { ids, cursor: cursor?.value }
      }).pipe(Effect.provide(graph(path).pipe(Layer.fresh)), Effect.scoped)
      // The first graph and its real file connection have closed; allow its persisted lease to expire.
      yield* TestClock.adjust("61 seconds")
      yield* Effect.gen(function* () {
        const schedules = yield* Schedule.Service
        const database = yield* Database.Service
        const cursor = yield* database.db.select().from(KVTable).where(eq(KVTable.key, "schedule:cursor")).get()
        expect(cursor?.value).toBe(initial.cursor)
        const id = initial.ids[0]
        if (!id) return yield* Effect.die("Missing original deferred schedule")
        yield* schedules.update(id, { action: { type: "prompt", prompt: "after restart" } })
        yield* schedules.tick
        const entries = yield* database.db
          .select()
          .from(SessionQueueEntryTable)
          .orderBy(SessionQueueEntryTable.position)
          .all()
        expect(entries.map((x) => x.id)).toEqual(
          initial.ids.slice(0, 32).map((x) => Schedule.OccurrenceID.create(x, 0)),
        )
        expect(entries).toHaveLength(32)
        expect(yield* queueItem(Schedule.OccurrenceID.create(id, 0))).toMatchObject({
          payload: { text: "after restart" },
        })
        expect((yield* schedules.history({ scheduleID: id, sessionID })).items).toMatchObject([
          { id: Schedule.OccurrenceID.create(id, 0), status: "accepted" },
        ])
      }).pipe(Effect.provide(graph(path).pipe(Layer.fresh)), Effect.scoped)
    }),
  )

  it.effect("scheduled admission releases its gate before a competing real coordinator start", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const runtime = yield* SessionExecution.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "admit before start" },
        sessionState: "idle",
      })
      const ran = yield* Deferred.make<void>()
      const context = yield* Effect.context<Database.Service>()
      duringRun = Effect.gen(function* () {
        expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 0)])
        yield* Deferred.succeed(ran, undefined)
      }).pipe(Effect.provide(context))
      duringWake = runtime.resume(sessionID).pipe(Effect.orDie)
      yield* schedules.tick
      yield* Deferred.await(ran)
      yield* runtime.awaitIdle(sessionID)
      expect((yield* schedules.get(schedule.id)).runCount).toBe(1)
    }),
  )

  it.effect("cancelling a scheduled gate waiter cannot admit late work after release", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const runtime = yield* SessionExecution.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "cancel waiter" },
      })
      const held = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const waiting = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const owner = yield* runtime
        .withAdmission(sessionID, () => Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))))
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(held)
      beforeAdmission = () => Deferred.succeed(waiting, undefined).pipe(Effect.asVoid)
      const tick = yield* schedules.tick.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(waiting)
      yield* Fiber.interrupt(tick)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(owner)
      expect(yield* queued).toEqual([])
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toEqual([])
      expect((yield* schedules.get(schedule.id)).runCount).toBe(0)
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 0)])
    }),
  )

  for (const change of ["revision", "lease"] as const)
    it.effect(`a settings failure cannot write through a newer ${change}`, () =>
      Effect.gen(function* () {
        const schedules = yield* setup(toggleDirectory)
        const database = yield* Database.Service
        toggle.on = true
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "in", in: "1 minute" },
          action: { type: "prompt", prompt: "original" },
        })
        const context = yield* Effect.context<Database.Service | Schedule.Service>()
        beforeSettings = Effect.gen(function* () {
          beforeSettings = Effect.void
          if (change === "revision")
            yield* schedules.update(schedule.id, { action: { type: "prompt", prompt: "new input" } }).pipe(Effect.orDie)
          if (change === "lease")
            yield* database.db
              .update(KVTable)
              .set({ value: { owner: "successor", generation: "successor", until: 120_000 } })
              .where(eq(KVTable.key, "schedule:leader"))
          return yield* Effect.die(new Error("old settings failure"))
        }).pipe(Effect.provide(context), Effect.orDie)
        yield* TestClock.adjust("1 minute")
        yield* schedules.tick
        expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "active", runCount: 0 })
        expect((yield* schedules.get(schedule.id)).lastOutcome).toBeUndefined()
        expect(
          yield* database.db
            .select({ retry: ScheduleTable.retry_at })
            .from(ScheduleTable)
            .where(eq(ScheduleTable.id, schedule.id))
            .get(),
        ).toEqual({ retry: null })
        expect(yield* queued).toEqual([])
      }),
    )

  for (const saturated of [false, true])
    it.effect(
      `a held Session gate cannot block ${saturated ? "the next bounded cursor batch" : "another Session in the same tick"}`,
      () =>
        Effect.gen(function* () {
          const schedules = yield* setup()
          const database = yield* Database.Service
          const runtime = yield* SessionExecution.Service
          const other = Session.ID.make("ses_schedule_other")
          yield* database.db.insert(SessionTable).values({
            id: other,
            project_id: Project.ID.global,
            slug: "other",
            directory: enabledDirectory,
            title: "other",
            version: "test",
          })
          const ids = yield* Effect.forEach(Array.from({ length: saturated ? 33 : 2 }), () =>
            schedules
              .create({
                sessionID,
                when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
                action: { type: "prompt", prompt: "independent" },
                missed: "all",
              })
              .pipe(Effect.map((x) => x.id)),
          )
          ids.sort()
          const last = ids.at(-1)
          if (!last) return yield* Effect.die("Missing last schedule")
          yield* database.db.update(ScheduleTable).set({ session_id: other }).where(eq(ScheduleTable.id, last))
          const held = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const admitted = yield* Deferred.make<void>()
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
          const owner = yield* runtime
            .withAdmission(sessionID, () =>
              Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
            )
            .pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(held)
          const waiting = yield* Deferred.make<void>()
          beforeAdmission = (id) =>
            id === sessionID ? Deferred.succeed(waiting, undefined).pipe(Effect.asVoid) : Effect.void
          duringWake = Deferred.succeed(admitted, undefined)
          const first = yield* schedules.tick.pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(waiting)
          const second = saturated
            ? yield* schedules.tick.pipe(Effect.forkChild({ startImmediately: true }))
            : undefined
          // A real-clock deadline bounds a deadlock assertion, not scheduler throughput.
          const progressed = yield* TestClock.withLive(Deferred.await(admitted).pipe(Effect.timeoutOption("5 seconds")))
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(owner)
          yield* Fiber.join(first)
          if (second) yield* Fiber.join(second)
          expect(Option.isSome(progressed)).toBe(true)
          expect(yield* schedules.get(last)).toMatchObject({ runCount: 1 })
          expect((yield* schedules.history({ scheduleID: last, sessionID: other })).items).toHaveLength(1)
        }),
    )

  it.effect("the normal run reaches another Session beyond a saturated page while preparation is held", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const other = Session.ID.make("ses_schedule_normal_run_other")
      yield* database.db.insert(SessionTable).values({
        id: other,
        project_id: Project.ID.global,
        slug: "normal-run-other",
        model: Model.Ref.make({ id: Model.ID.make("synthetic"), providerID: Provider.ID.make("synthetic") }),
        directory: enabledDirectory,
        title: "normal run other",
        version: "test",
      })
      const ids = yield* Effect.forEach(Array.from({ length: 34 }), () =>
        schedules
          .create({
            sessionID,
            when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
            missed: "all",
            action: { type: "prompt", prompt: "normal run fairness" },
          })
          .pipe(Effect.map((schedule) => schedule.id)),
      )
      ids.sort()
      const last = ids.at(-1)
      if (!last) return yield* Effect.die("Missing last schedule")
      yield* database.db.update(ScheduleTable).set({ session_id: other }).where(eq(ScheduleTable.id, last))
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const admitted = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      // Only A needs fallback. B's saved selection can proceed regardless of scan order.
      beforeSelection = Effect.sync(() => {
        beforeSelection = Effect.void
      }).pipe(Effect.andThen(Deferred.succeed(entered, undefined)), Effect.andThen(Deferred.await(release)))
      duringWake = Deferred.succeed(admitted, undefined)
      const running = yield* schedules.run.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      const progressed = yield* TestClock.withLive(Deferred.await(admitted).pipe(Effect.timeoutOption("5 seconds")))
      const otherBeforeRelease = yield* schedules.get(last)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.interrupt(running)
      expect(Option.isSome(progressed)).toBe(true)
      expect(otherBeforeRelease.runCount).toBe(1)
      expect((yield* schedules.history({ scheduleID: last, sessionID: other })).items).toMatchObject([
        { id: Schedule.OccurrenceID.create(last, 0), scheduledAt: DateTime.makeUnsafe(0), status: "accepted" },
      ])
    }),
  )

  for (const edit of ["pause", "remove", "grid"] as const)
    it.effect(`an actual ${edit} during scheduled preparation prevents the old slot admission`, () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
          action: { type: "prompt", prompt: "old preparation" },
        })
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        beforeSelection = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
        const firing = yield* schedules.tick.pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(entered)
        if (edit === "pause") yield* schedules.pause(schedule.id)
        if (edit === "remove") yield* schedules.remove(schedule.id)
        if (edit === "grid")
          yield* schedules.update(schedule.id, {
            when: { type: "interval", amount: 2, unit: "minutes", immediate: false, tz: "UTC" },
          })
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(firing)
        expect(yield* queued).toEqual([])
        if (edit === "remove") {
          expect(yield* schedules.get(schedule.id).pipe(Effect.flip)).toBeInstanceOf(Schedule.NotFoundError)
          return
        }
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          runCount: 0,
          deliveredCount: 0,
          status: edit === "pause" ? "paused" : "active",
        })
        expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toEqual([])
      }),
    )

  it.effect("managed runtime policy refuses a previously created conditional before any host check", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 minute" },
        if: { type: "shell", run: "synthetic managed runtime check" },
        action: { type: "prompt", prompt: "must not execute in managed runtime" },
      })
      const seeded = shellState.runs.length
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick.pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]")))
      expect(shellState.runs).toHaveLength(seeded)
      expect(yield* queued).toEqual([])
      expect((yield* schedules.get(schedule.id)).runCount).toBe(0)
    }),
  )

  it.effect("real accepted and uncertain reservations reject limit reductions without mutating captured payloads", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        missed: "all",
        limit: 2,
        ends: { times: 7 },
        action: { type: "prompt", prompt: "immutable accepted text" },
      })
      yield* schedules.tick
      const first = Schedule.OccurrenceID.create(schedule.id, 0)
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      const scope = { sessionID, projectID: Project.ID.global, directory: AbsolutePath.make(enabledDirectory) }
      yield* SessionQueueStore.make(database.db)
        .claim(scope, {
          id: first,
          owner: "unverifiable-limit-owner",
          intent: "uncertain-limit-control",
          delivery: "queue",
        })
        .pipe(Effect.orDie)
      yield* schedules.tick
      // Reconciliation wraps its bounded persisted-ID scan before revisiting the changed claim.
      yield* schedules.tick
      expect(
        (yield* schedules.history({ scheduleID: schedule.id, sessionID })).items.map((item) => item.status).sort(),
      ).toEqual(["accepted", "uncertain"])
      expect(yield* schedules.update(schedule.id, { limit: 1 }).pipe(Effect.flip)).toBeInstanceOf(Schedule.InvalidError)
      expect(
        yield* schedules.update(schedule.id, { limit: null, action: { type: "prompt", prompt: "future edited text" } }),
      ).toMatchObject({ limit: undefined, runCount: 2, deliveredCount: 0, remainingRuns: 5 })
      expect((yield* queueItem(first))?.payload).toMatchObject({ text: "immutable accepted text" })
      expect((yield* queueItem(Schedule.OccurrenceID.create(schedule.id, 60_000)))?.payload).toMatchObject({
        text: "immutable accepted text",
      })
    }),
  )

  it.effect("native target removal retains accepted audit without resurrecting its Schedule or queue", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "retained target deletion audit" },
      })
      yield* schedules.tick
      yield* sessions.remove(sessionID)
      yield* schedules.tick
      yield* schedules.tick
      expect(yield* database.db.select().from(ScheduleTable)).toEqual([])
      expect(yield* database.db.select().from(SessionQueueEntryTable)).toEqual([])
      expect(yield* database.db.select().from(ScheduleOccurrenceTable)).toMatchObject([
        { id: Schedule.OccurrenceID.create(schedule.id, 0), status: "uncertain", session_id: sessionID },
      ])
    }),
  )

  it.effect("keeps native time stop constraints when an activity mismatch skips the final slot", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 minute" },
        sessionState: "busy",
        ends: { after: "1 minute", times: 7 },
        action: { type: "prompt", prompt: "last skipped slot" },
      })
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* schedules.get(schedule.id)).toMatchObject({
        status: "done",
        nextDueAt: undefined,
        runCount: 0,
        remainingRuns: 7,
        deliveredCount: 0,
      })
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
        { status: "skipped" },
      ])
      expect(yield* queued).toEqual([])
    }),
  )

  it.effect("consumes a deferred conditional slot once an idle check does not match", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const runtime = yield* SessionExecution.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      shellState.exitCode = 1
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 minute" },
        until: { type: "shell", run: "synthetic check" },
        sessionState: "idle",
        deferUntilIdle: true,
        action: { type: "prompt", prompt: "deferred condition" },
      })
      duringRun = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
      const running = yield* Effect.forkChild(runtime.resume(sessionID))
      yield* Deferred.await(entered)
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(running)
      yield* schedules.tick
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
        { scheduledAt: DateTime.makeUnsafe(60_000), status: "skipped" },
      ])
      const checked = shellState.runs.length
      yield* schedules.tick
      expect(shellState.runs).toHaveLength(checked)
      shellState.exitCode = 0
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 120_000)])
    }),
  )

  it.effect("rechecks delivered counters during preparation and admits only the remaining delivery allowance", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        missed: "all",
        limit: 2,
        ends: { times: 7 },
        action: { type: "prompt", prompt: "two deliveries" },
      })
      yield* schedules.tick
      yield* TestClock.adjust("1 minute")
      beforeSelection = deliver.pipe(
        Effect.provide(
          yield* Effect.context<Database.Service | Bus.Service | Session.Service | SessionInbox.Service>(),
        ),
        Effect.orDie,
      )
      yield* schedules.tick
      expect(yield* schedules.get(schedule.id)).toMatchObject({ deliveredCount: 1, runCount: 2, remainingRuns: 5 })
      beforeSelection = Effect.die("Limit completion must block further preparation")
      yield* deliver
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* schedules.get(schedule.id)).toMatchObject({
        status: "done",
        deliveredCount: 2,
        runCount: 2,
        remainingRuns: 5,
      })
      expect(yield* queued).toEqual([])
    }),
  )

  it.effect("completes a lowered delivery limit at the delivered count and discards retained deferrals", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const runtime = yield* SessionExecution.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        sessionState: "idle",
        deferUntilIdle: true,
        action: { type: "prompt", prompt: "limit edit" },
      })
      yield* schedules.tick
      yield* deliver
      duringRun = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
      const running = yield* Effect.forkChild(runtime.resume(sessionID))
      yield* Deferred.await(entered)
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items[0]?.status).toBe("deferred")
      expect(yield* schedules.update(schedule.id, { limit: 1 })).toMatchObject({
        status: "done",
        deliveredCount: 1,
        nextDueAt: undefined,
      })
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items[0]?.status).toBe("discarded")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(running)
    }),
  )

  for (const afterCommit of [false, true])
    it.effect(
      `cancellation ${afterCommit ? "after queue commit" : "during selection"} preserves the admission boundary`,
      () =>
        Effect.gen(function* () {
          const schedules = yield* setup()
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const hold = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
          const schedule = yield* schedules.create({
            sessionID,
            when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
            action: { type: "prompt", prompt: "cancellation" },
          })
          if (afterCommit) duringWake = hold
          if (!afterCommit) beforeSelection = hold
          const firing = yield* Effect.forkChild(schedules.tick)
          yield* Deferred.await(entered)
          yield* Fiber.interrupt(firing)
          expect(yield* queued).toEqual(afterCommit ? [Schedule.OccurrenceID.create(schedule.id, 0)] : [])
          expect(yield* schedules.get(schedule.id)).toMatchObject({ runCount: afterCommit ? 1 : 0, deliveredCount: 0 })
          expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toHaveLength(
            afterCommit ? 1 : 0,
          )
        }),
    )
  ;(nativeIdentity ? it.effect : it.effect.skip)(
    "retains a verifiably live native queue claim without replaying it (requires Linux /proc identity)",
    () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        const database = yield* Database.Service
        const identity = yield* SessionQueueProcess.capture
        if (!identity) return yield* Effect.die("This native liveness proof requires an owned Linux process identity")
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "in", in: "1 minute" },
          action: { type: "prompt", prompt: "live claim" },
        })
        yield* TestClock.adjust("1 minute")
        yield* schedules.tick
        const id = Schedule.OccurrenceID.create(schedule.id, 60_000)
        yield* SessionQueueStore.make(database.db).claim(
          { sessionID, projectID: Project.ID.global, directory: enabledDirectory },
          { owner: JSON.stringify(identity), intent: "owned-test-claim", delivery: "queue", id },
        )
        wakes.length = 0
        yield* schedules.tick
        expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
          { status: "accepted" },
        ])
        expect(wakes).toEqual([])
        expect(yield* queueItem(id)).toMatchObject({ state: "claimed", intent: "owned-test-claim" })
      }),
  )

  it.effect("an unverifiable native queue claim becomes uncertain and is never replayed", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "in", in: "1 minute" },
        action: { type: "prompt", prompt: "unknown claim" },
      })
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      const id = Schedule.OccurrenceID.create(schedule.id, 60_000)
      yield* SessionQueueStore.make(database.db).claim(
        { sessionID, projectID: Project.ID.global, directory: enabledDirectory },
        { owner: "unverifiable-test-owner", intent: "unknown-test-claim", delivery: "queue", id },
      )
      wakes.length = 0
      yield* schedules.tick
      yield* schedules.tick
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
        { id, status: "uncertain" },
      ])
      expect(wakes).toEqual([])
      expect(yield* queued).toEqual([])
      expect(yield* queueItem(id)).toMatchObject({ state: "claimed", intent: "unknown-test-claim" })
      expect((yield* schedules.get(schedule.id)).deliveredCount).toBe(0)
    }),
  )

  it.effect("merges catchup by slot and definition order before admitting later work", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const create = (amount: number) =>
        schedules.create({
          sessionID,
          when: { type: "interval", amount, unit: "minutes", immediate: false, tz: "UTC" },
          missed: "all",
          action: { type: "prompt", prompt: "ordered" },
        })
      const slow = yield* create(3)
      const fast = yield* create(1)
      yield* TestClock.adjust("3 minutes")
      for (const _ of [1, 2, 3]) yield* schedules.tick
      expect(yield* queued).toEqual([
        Schedule.OccurrenceID.create(fast.id, 60_000),
        Schedule.OccurrenceID.create(fast.id, 120_000),
        Schedule.OccurrenceID.create(slow.id, 180_000),
        Schedule.OccurrenceID.create(fast.id, 180_000),
      ])
    }),
  )

  it.effect("32 fully reserved schedules cannot pin the page ahead of eligible slots", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      yield* Effect.forEach(Array.from({ length: 32 }), () =>
        schedules.create({
          sessionID,
          when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
          missed: "all",
          limit: 1,
          action: { type: "prompt", prompt: "held" },
        }),
      )
      yield* schedules.tick
      expect(yield* queued).toHaveLength(32)
      const create = (delay: string) =>
        schedules.create({ sessionID, when: { type: "in", in: delay }, action: { type: "prompt", prompt: delay } })
      const later = yield* create("3 minutes")
      const earlier = yield* create("2 minutes")
      yield* TestClock.adjust("3 minutes")
      yield* schedules.tick
      expect((yield* queued).slice(32)).toEqual([
        Schedule.OccurrenceID.create(earlier.id, 120_000),
        Schedule.OccurrenceID.create(later.id, 180_000),
      ])
    }),
  )

  it.effect("a fully reserved catchup does not starve later work in the same Session", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const held = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        missed: "all",
        limit: 1,
        action: { type: "prompt", prompt: "held" },
      })
      yield* schedules.tick
      const later = yield* schedules.create({
        sessionID,
        when: { type: "in", in: "3 minutes" },
        action: { type: "prompt", prompt: "later" },
      })
      yield* TestClock.adjust("3 minutes")
      yield* schedules.tick
      expect(yield* queued).toEqual([
        Schedule.OccurrenceID.create(held.id, 0),
        Schedule.OccurrenceID.create(later.id, 180_000),
      ])
      expect(yield* schedules.get(held.id)).toMatchObject({ runCount: 1, deliveredCount: 0 })
      expect((yield* schedules.get(held.id)).nextDueAt).toEqual(DateTime.makeUnsafe(60_000))
    }),
  )

  it.effect("safe resume finishes a Stop-failed one-shot but still fires an unattempted one late", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const create = (prompt: string) =>
        schedules.create({ sessionID, when: { type: "in", in: "1 minute" }, action: { type: "prompt", prompt } })
      const stopped = yield* create("stopped")
      const paused = yield* create("paused")
      yield* schedules.pause(paused.id)
      yield* database.db.insert(SessionExecutionTable).values({
        session_id: sessionID,
        id: "stop",
        lineage: "old",
        owner: "old",
        fence: 1,
        desired_active: false,
        state: "cancelled",
        directory: enabledDirectory,
      })
      yield* TestClock.adjust("2 minutes")
      yield* schedules.tick
      expect((yield* schedules.resume(stopped.id)).status).toBe("paused")
      yield* database.db.update(SessionExecutionTable).set({ state: "completed" })
      const resumed = yield* schedules.resume(stopped.id)
      expect(resumed.status).toBe("done")
      expect(resumed.nextDueAt).toBeUndefined()
      yield* schedules.resume(paused.id)
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(paused.id, 60_000)])
      expect((yield* schedules.history({ sessionID, scheduleID: stopped.id })).items).toMatchObject([
        { id: Schedule.OccurrenceID.create(stopped.id, 60_000), status: "failed" },
      ])
    }),
  )

  it.effect("Stop survives file reopen and requires safe explicit resume", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped("f035-stop-")
      const path = `${directory.path}/schedule.sqlite`
      const id = yield* Effect.gen(function* () {
        const schedules = yield* setup()
        const database = yield* Database.Service
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
          action: { type: "prompt", prompt: "stop" },
        })
        yield* database.db.insert(SessionExecutionTable).values({
          session_id: sessionID,
          id: "stop",
          lineage: "old",
          owner: "old",
          fence: 1,
          desired_active: false,
          state: "cancelled",
          directory: enabledDirectory,
        })
        yield* schedules.tick
        expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "paused", runCount: 0 })
        return schedule.id
      }).pipe(Effect.provide(graph(path).pipe(Layer.fresh)), Effect.scoped)
      yield* TestClock.adjust("61 seconds")
      yield* Effect.gen(function* () {
        const schedules = yield* Schedule.Service
        const database = yield* Database.Service
        expect((yield* schedules.history({ sessionID, scheduleID: id })).items).toMatchObject([{ status: "failed" }])
        expect((yield* schedules.resume(id)).status).toBe("paused")
        yield* database.db.update(SessionExecutionTable).set({ state: "completed" })
        yield* database.db.insert(SessionQueueControlTable).values({ session_id: sessionID, blocked: true })
        expect((yield* schedules.resume(id)).status).toBe("paused")
        yield* database.db.update(SessionQueueControlTable).set({ blocked: false })
        yield* schedules.update(id, { action: { type: "prompt", prompt: "edited" } })
        yield* schedules.tick
        expect(yield* queued).toEqual([])
        expect((yield* schedules.resume(id)).nextDueAt).toEqual(DateTime.makeUnsafe(120_000))
        yield* TestClock.adjust("59 seconds")
        yield* schedules.tick
        expect(yield* queued).toEqual([Schedule.OccurrenceID.create(id, 120_000)])
      }).pipe(Effect.provide(graph(path).pipe(Layer.fresh)), Effect.scoped)
    }),
  )

  it.effect("freezes saved selection rather than the routed model", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const model = Model.Ref.make({ id: Model.ID.make("saved"), providerID: Provider.ID.make("synthetic") })
      yield* database.db.update(SessionTable).set({ model, agent: Agent.defaultID })
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "saved" },
      })
      yield* schedules.tick
      const selection = { agent: Agent.defaultID, model: { ...model, variant: "default" } }
      expect(yield* queueItem(Schedule.OccurrenceID.create(schedule.id, 0))).toMatchObject({ payload: selection })
      expect((yield* schedules.history({ sessionID, scheduleID: schedule.id })).items).toMatchObject([{ selection }])
    }),
  )

  it.effect("bounds each tick and durably rotates its schedule cursor across a saturated batch", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const ids = yield* Effect.forEach(Array.from({ length: 34 }), () =>
        schedules
          .create({
            sessionID,
            when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
            missed: "all",
            action: { type: "prompt", prompt: "bounded" },
          })
          .pipe(Effect.map((schedule) => schedule.id)),
      )
      yield* schedules.tick
      expect(yield* queued).toHaveLength(32)
      yield* schedules.tick
      expect(yield* queued).toHaveLength(34)
      expect(
        (yield* schedules.list()).filter((schedule) => ids.includes(schedule.id)).map((schedule) => schedule.runCount),
      ).toEqual(Array.from({ length: 34 }, () => 1))
    }),
  )

  for (const missed of ["latest", "all", "none"] as const)
    it.effect(`reopens the scheduler graph with ${missed} missed slots and keeps exact startup separate`, () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "every", every: "1 minute" },
          missed,
          action: { type: "prompt", prompt: "catch up" },
        })
        const database = yield* Database.Service
        const sessions = yield* Session.Service
        const runtime = yield* SessionExecution.Service
        const instances = yield* Instance.Service
        const bus = yield* Bus.Service
        yield* TestClock.adjust("3 minutes")
        const reopened = Context.get(
          yield* Layer.build(
            LayerNode.compile(Schedule.node, {
              replacements: [
                Database.node.replace(Layer.succeed(Database.Service, database)),
                Session.node.replace(Layer.succeed(Session.Service, sessions)),
                SessionExecution.node.replace(Layer.succeed(SessionExecution.Service, runtime)),
                Instance.node.replace(Layer.succeed(Instance.Service, instances)),
                Bus.node.replace(Layer.succeed(Bus.Service, bus)),
              ],
            }).pipe(Layer.fresh),
          ),
          Schedule.Service,
        )
        for (const _ of [1, 2, 3]) {
          yield* reopened.tick
          yield* deliver
        }
        const history = (yield* reopened.history({ scheduleID: schedule.id, sessionID })).items
        expect(
          history
            .filter((item) => item.status === "delivered")
            .map((item) => DateTime.toEpochMillis(item.scheduledAt))
            .sort((a, b) => a - b),
        ).toEqual(missed === "all" ? [60_000, 120_000, 180_000] : missed === "latest" ? [120_000, 180_000] : [180_000])
        expect(
          history
            .filter((item) => item.status === "discarded")
            .map((item) => DateTime.toEpochMillis(item.scheduledAt))
            .sort((a, b) => a - b),
        ).toEqual(missed === "all" ? [] : missed === "latest" ? [60_000] : [60_000, 120_000])
        expect((yield* reopened.get(schedule.id)).nextDueAt).toEqual(DateTime.makeUnsafe(240_000))
      }),
    )

  it.effect("reserves conditional prompts in the native queue and counts actual delivery", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      shellState.exitCode = 1
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 minute" },
        until: { type: "shell", run: "synthetic check" },
        limit: 1,
        action: { type: "prompt", prompt: "condition met" },
      })
      shellState.exitCode = 0
      shellState.stdout = "matched"
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 60_000)])
      expect(yield* pending).toEqual([])
      expect(yield* schedules.get(schedule.id)).toMatchObject({ runCount: 1, deliveredCount: 0, remainingRuns: 0 })
      yield* deliver
      expect(yield* schedules.get(schedule.id)).toMatchObject({ deliveredCount: 1, status: "done" })
    }),
  )

  it.effect("defers a conditional slot before running its host check while busy", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const runtime = yield* SessionExecution.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      shellState.exitCode = 1
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 minute" },
        until: { type: "shell", run: "synthetic check" },
        sessionState: "idle",
        deferUntilIdle: true,
        action: { type: "prompt", prompt: "condition met" },
      })
      duringRun = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
      const running = yield* Effect.forkChild(runtime.resume(sessionID))
      yield* Deferred.await(entered)
      const seededRuns = shellState.runs.length
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(shellState.runs).toHaveLength(seededRuns)
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
        { scheduledAt: DateTime.makeUnsafe(60_000), status: "deferred" },
      ])
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(running)
      yield* runtime.awaitIdle(sessionID)
      shellState.exitCode = 0
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 60_000)])
    }),
  )

  it.effect("keeps the committed admission when its advisory wake fails", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "accepted before wake" },
      })
      duringWake = Effect.die("synthetic advisory wake failure")
      yield* schedules.tick
      expect(yield* schedules.get(schedule.id)).toMatchObject({
        runCount: 1,
        deliveredCount: 0,
        lastOutcome: "fired",
        nextDueAt: DateTime.makeUnsafe(60_000),
      })
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 0)])
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 0)])
      expect(wakes).toEqual([sessionID, sessionID])
    }),
  )
  it.effect("fences preparation after the same owner expires and reacquires its lease", () =>
    Effect.gen(function* () {
      const schedules = yield* setup(toggleDirectory)
      const database = yield* Database.Service
      toggle.on = true
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "stale preparation" },
      })
      beforeSelection = Effect.gen(function* () {
        const first = yield* database.db
          .select()
          .from(KVTable)
          .where(eq(KVTable.key, "schedule:leader"))
          .get()
          .pipe(Effect.orDie)
        beforeSelection = Effect.void
        yield* TestClock.adjust("60 seconds")
        toggle.on = false
        yield* schedules.tick
        toggle.on = true
        const second = yield* database.db
          .select()
          .from(KVTable)
          .where(eq(KVTable.key, "schedule:leader"))
          .get()
          .pipe(Effect.orDie)
        const lease = Schema.decodeUnknownSync(Schema.Struct({ owner: Schema.String, generation: Schema.String }))
        expect(lease(first?.value).owner).toBe(lease(second?.value).owner)
        expect(lease(first?.value).generation).not.toBe(lease(second?.value).generation)
      })
      yield* schedules.tick
      expect(yield* queued).toEqual([])
      expect(yield* database.db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)).toEqual([])
      expect((yield* schedules.get(schedule.id)).runCount).toBe(0)
    }),
  )
  for (const state of ["parked", "recovery_needed", "retry_wait"] as const)
    it.effect(`does not mistake committed ${state} evidence for idle or qualifying busy`, () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        const database = yield* Database.Service
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
          action: { type: "prompt", prompt: "blocked" },
        })
        yield* database.db
          .insert(SessionExecutionTable)
          .values({
            session_id: sessionID,
            id: "synthetic-execution",
            lineage: "unknown-lineage",
            owner: "unknown-owner",
            fence: 1,
            desired_active: true,
            state,
            directory: enabledDirectory,
          })
          .run()
          .pipe(Effect.orDie)
        beforeSelection = Effect.die("Blocked evidence must be checked before selection")
        yield* schedules.tick
        expect(yield* queued).toEqual([])
        expect(yield* database.db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)).toEqual([])
        expect((yield* schedules.get(schedule.id)).runCount).toBe(0)
      }),
    )
  it.effect("refuses an identical queue ID without trusted occurrence ownership", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "forged" },
      })
      const scope = { sessionID, projectID: Project.ID.global, directory: enabledDirectory }
      const id = Schedule.OccurrenceID.create(schedule.id, 0)
      yield* SessionQueueStore.make(database.db).submit(scope, {
        id,
        delivery: "queue",
        payload: {
          kind: "prompt",
          agent: Agent.defaultID,
          model: Model.Ref.make({ id: Model.ID.make("synthetic"), providerID: Provider.ID.make("synthetic") }),
          text: "forged",
        },
      })
      yield* schedules.tick
      expect(yield* queued).toEqual([id])
      expect(yield* database.db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)).toEqual([])
      expect((yield* schedules.get(schedule.id)).runCount).toBe(0)
    }),
  )
  it.effect("counts only an associated native user delivery once and completes the independent limit", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const sessions = yield* Session.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        limit: 1,
        ends: { times: 7 },
        action: { type: "prompt", prompt: "once" },
      })
      yield* schedules.tick
      expect((yield* schedules.get(schedule.id)).deliveredCount).toBe(0)
      const id = Schedule.OccurrenceID.create(schedule.id, 0)
      const scope = { sessionID, projectID: Project.ID.global, directory: enabledDirectory }
      const queue = SessionQueueStore.make(database.db)
      const fence = { owner: "synthetic-owner", intent: "synthetic-intent" }
      expect(yield* queue.claim(scope, { ...fence, delivery: "queue", id })).toMatchObject({ id, state: "claimed" })
      const messageID = SessionMessage.ID.make("msg_scheduled_delivery")
      yield* sessions.prompt({ sessionID, id: messageID, text: "once", resume: false })
      yield* deliver
      expect((yield* schedules.get(schedule.id)).deliveredCount).toBe(0)
      yield* queue.deliver(scope, { ...fence, id, messageID })
      expect(yield* schedules.get(schedule.id)).toMatchObject({
        deliveredCount: 1,
        status: "done",
        remainingRuns: 6,
        runCount: 1,
      })
      expect(yield* database.db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)).toMatchObject([
        { status: "delivered", message_id: messageID },
      ])
      yield* schedules.tick
      expect((yield* schedules.get(schedule.id)).deliveredCount).toBe(1)
    }),
  )
  it.effect("rechecks actual coordinator activity after selection and defers before a preparation error", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const runtime = yield* SessionExecution.Service
      const database = yield* Database.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const scope = yield* Effect.scope
      duringRun = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        sessionState: "idle",
        deferUntilIdle: true,
        action: { type: "prompt", prompt: "later" },
      })
      beforeSelection = Effect.gen(function* () {
        yield* runtime.resume(sessionID).pipe(Effect.forkIn(scope))
        yield* Deferred.await(entered)
        return yield* Effect.die("Selection invalidated while Session became busy")
      })
      yield* schedules.tick
      const occurrences = yield* database.db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)
      expect(occurrences).toMatchObject([{ schedule_id: schedule.id, scheduled_at: 0, status: "deferred" }])
      expect(yield* database.db.select().from(SessionQueueEntryTable).all().pipe(Effect.orDie)).toEqual([])
      expect((yield* schedules.get(schedule.id)).runCount).toBe(0)
      yield* Deferred.succeed(release, undefined)
      yield* runtime.awaitIdle(sessionID)
      beforeSelection = Effect.void
      yield* schedules.update(schedule.id, { action: { type: "prompt", prompt: "updated before acceptance" } })
      yield* schedules.tick
      expect(yield* database.db.select().from(SessionQueueEntryTable).all().pipe(Effect.orDie)).toMatchObject([
        { id: Schedule.OccurrenceID.create(schedule.id, 0), payload: { text: "updated before acceptance" } },
      ])
    }),
  )
  it.effect("atomically reserves the native queue and original slot before waking", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 1, unit: "minutes", immediate: true, tz: "UTC" },
        action: { type: "prompt", prompt: "captured" },
      })
      duringWake = Effect.gen(function* () {
        const queued = yield* database.db.select().from(SessionQueueEntryTable).all().pipe(Effect.orDie)
        const occurrences = yield* database.db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)
        expect(queued).toHaveLength(1)
        expect(queued[0]).toMatchObject({
          id: Schedule.OccurrenceID.create(schedule.id, 0),
          session_id: sessionID,
          delivery: "queue",
          state: "pending",
          payload: {
            kind: "prompt",
            text: "captured",
            agent: Agent.defaultID,
            model: { id: "synthetic", providerID: "synthetic" },
          },
        })
        expect(occurrences).toMatchObject([
          {
            id: Schedule.OccurrenceID.create(schedule.id, 0),
            queue_id: Schedule.OccurrenceID.create(schedule.id, 0),
            status: "accepted",
            scheduled_at: 0,
          },
        ])
        expect((yield* schedules.get(schedule.id).pipe(Effect.orDie)).runCount).toBe(1)
      })
      yield* schedules.tick
      expect(wakes).toEqual([sessionID])
      expect(yield* pending).toEqual([])
      expect((yield* schedules.get(schedule.id)).deliveredCount).toBe(0)
      yield* schedules.tick
      expect(yield* database.db.select().from(SessionQueueEntryTable).all().pipe(Effect.orDie)).toHaveLength(1)
    }),
  )
  it.effect("normalizes hidden deferral and resets the anchor only for a timing-grid edit", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "15 minutes" },
        ends: { times: 3 },
        sessionState: "idle",
        deferUntilIdle: true,
        action: { type: "prompt", prompt: "preserved" },
      })
      yield* database.db
        .insert(ScheduleOccurrenceTable)
        .values({
          id: Schedule.OccurrenceID.create(schedule.id, 0),
          schedule_id: schedule.id,
          session_id: sessionID,
          scheduled_at: 0,
          revision: 1,
          status: "deferred",
          directory: AbsolutePath.make(enabledDirectory),
          project_id: Project.ID.global,
          time_created: 0,
          time_updated: 0,
        })
        .run()
        .pipe(Effect.orDie)
      yield* TestClock.adjust("1 minute")
      expect(yield* schedules.update(schedule.id, { sessionState: "busy", deferUntilIdle: true })).toMatchObject({
        deferUntilIdle: false,
        anchor: schedule.anchor,
        remainingRuns: 3,
        action: schedule.action,
      })
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items[0]?.status).toBe("deferred")
      const changed = yield* schedules.update(schedule.id, { when: { type: "every", every: "20 minutes" } })
      expect(iso(changed.anchor)).toBe("1970-01-01T00:01:00.000Z")
      expect(iso(changed.nextDueAt)).toBe("1970-01-01T00:21:00.000Z")
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items[0]?.status).toBe("discarded")
    }),
  )

  it.effect(
    "keeps delivery limits separate from native counters and refuses reductions below accepted uncertainty",
    () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        const database = yield* Database.Service
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "every", every: "1 minute" },
          ends: { times: 7 },
          limit: 2,
          action: { type: "prompt", prompt: "limits" },
        })
        for (const [index, status] of (["accepted", "uncertain", "skipped", "deferred"] as const).entries()) {
          yield* database.db
            .insert(ScheduleOccurrenceTable)
            .values({
              id: Schedule.OccurrenceID.create(schedule.id, index),
              schedule_id: schedule.id,
              session_id: sessionID,
              scheduled_at: index,
              revision: 1,
              status,
              directory: AbsolutePath.make(enabledDirectory),
              project_id: Project.ID.global,
              time_created: 0,
              time_updated: 0,
            })
            .run()
            .pipe(Effect.orDie)
        }
        expect(yield* schedules.update(schedule.id, { limit: 1 }).pipe(Effect.result)).toMatchObject({
          _tag: "Failure",
        })
        expect(yield* schedules.update(schedule.id, { limit: 2 })).toMatchObject({
          limit: 2,
          deliveredCount: 0,
          remainingRuns: 7,
          runCount: 0,
        })
        expect(yield* schedules.update(schedule.id, { limit: null })).toMatchObject({
          limit: undefined,
          deliveredCount: 0,
          remainingRuns: 7,
          runCount: 0,
        })
      }),
  )

  it.effect("validates all typed units, calendar weekdays, leap last-day, unsafe arithmetic and strict cron", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      for (const [unit, millis] of [
        ["minutes", 60_000],
        ["hours", 3_600_000],
        ["days", 86_400_000],
        ["weeks", 604_800_000],
      ] as const) {
        const result = yield* schedules.preview({
          when: { type: "interval", unit, amount: 2, immediate: false, tz: "UTC" },
          count: 2,
        })
        expect(result.map(DateTime.toEpochMillis)).toEqual([millis * 2, millis * 4])
      }
      yield* setTime("2024-02-27T12:00:00Z")
      expect(
        (yield* schedules.preview({
          when: { type: "calendar", rule: { type: "lastday" }, hour: 9, minute: 0, tz: "UTC" },
          count: 1,
        })).map(DateTime.formatIso),
      ).toEqual(["2024-02-29T09:00:00.000Z"])
      expect(
        (yield* schedules.preview({
          when: { type: "calendar", rule: { type: "weekdays", days: [1, 5] }, hour: 9, minute: 0, tz: "UTC" },
          count: 2,
        })).map(DateTime.formatIso),
      ).toEqual(["2024-03-01T09:00:00.000Z", "2024-03-04T09:00:00.000Z"])
      expect(
        (yield* schedules.preview({
          when: { type: "calendar", rule: { type: "daily" }, hour: 9, minute: 0, tz: "UTC" },
          count: 1,
        })).map(DateTime.formatIso),
      ).toEqual(["2024-02-28T09:00:00.000Z"])
      for (const when of [
        { type: "interval", unit: "weeks", amount: Number.MAX_SAFE_INTEGER, immediate: false, tz: "UTC" },
        { type: "interval", unit: "minutes", amount: 0, immediate: false, tz: "UTC" },
        { type: "cron", cron: "0 0 0 * * *", tz: "UTC" },
        { type: "cron", cron: "0 0 31 2 *", tz: "UTC" },
        { type: "calendar", rule: { type: "daily" }, hour: 9, minute: 0, tz: "Not/AZone" },
      ] as const) {
        expect(
          yield* schedules
            .create({ sessionID, when, action: { type: "prompt", prompt: "refused" } })
            .pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure" })
      }
      expect(yield* schedules.list()).toEqual([])
    }),
  )

  it.effect(
    "rechecks target after conditional authorization and denies explicit foreign placement and managed checks",
    () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        const database = yield* Database.Service
        const input: Schedule.CreateInput = {
          sessionID,
          when: { type: "every", every: "1 minute" },
          action: { type: "prompt", prompt: "never" },
          until: { type: "shell", run: "true" },
        }
        expect(
          yield* schedules
            .create(input)
            .pipe(
              Effect.provideService(Location.Service, location({ directory: AbsolutePath.make("/foreign") })),
              Effect.result,
            ),
        ).toMatchObject({ _tag: "Failure" })
        expect(
          yield* schedules
            .create(input)
            .pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", "[]")), Effect.result),
        ).toMatchObject({ _tag: "Failure" })
        expect(shellState.runs).toEqual([])
        activationGate = database.db
          .update(SessionTable)
          .set({ time_archived: 1 })
          .where(eq(SessionTable.id, sessionID))
          .run()
          .pipe(Effect.orDie, Effect.asVoid)
        expect(yield* schedules.create(input).pipe(Effect.result)).toMatchObject({ _tag: "Failure" })
        expect(yield* schedules.list()).toEqual([])
        expect(yield* database.db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)).toEqual([])
      }),
  )

  it.effect("refuses native child evidence and retired targets without any schedule row", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const input: Schedule.CreateInput = {
        sessionID,
        when: { type: "every", every: "1 minute" },
        action: { type: "prompt", prompt: "refused" },
      }
      yield* database.db
        .insert(SessionTable)
        .values({
          id: Session.ID.make("ses_parent"),
          project_id: Project.ID.global,
          directory: enabledDirectory,
          slug: "parent",
          version: "fixture",
        })
        .run()
        .pipe(Effect.orDie)
      yield* database.db
        .run(
          sql`INSERT INTO session_child(prompt_id, child_id, parent_id, parent_message_id, parent_call_id, directory, agent, model, description, source, input, mode, notification_id) VALUES ('msg_child', ${sessionID}, 'ses_parent', 'msg_parent', 'call_parent', '/enabled', 'fixture', '{"providerID":"fixture","modelID":"fixture"}', 'fixture', 'tool', '{}', 'foreground', 'msg_notice')`,
        )
        .pipe(Effect.orDie)
      expect(yield* schedules.create(input).pipe(Effect.result)).toMatchObject({ _tag: "Failure" })
      yield* database.db.run(sql`DELETE FROM session_child`).pipe(Effect.orDie)
      yield* database.db
        .run(sql`INSERT INTO session_retirement(root_id, time_created) VALUES (${sessionID}, 0)`)
        .pipe(Effect.orDie)
      yield* database.db
        .run(sql`INSERT INTO session_retirement_member(root_id, session_id) VALUES (${sessionID}, ${sessionID})`)
        .pipe(Effect.orDie)
      expect(yield* schedules.create(input).pipe(Effect.result)).toMatchObject({ _tag: "Failure" })
      expect(yield* schedules.list()).toEqual([])
    }),
  )

  it.effect("keeps same-grid deferrals, discards only on lifecycle transitions, and retains deleted audit", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "interval", amount: 15, unit: "minutes", immediate: false, tz: "UTC" },
        action: { type: "prompt", prompt: "original" },
        sessionState: "idle",
        deferUntilIdle: true,
        limit: 2,
      })
      const insert = (slot: number, status: "deferred" | "accepted") =>
        database.db
          .insert(ScheduleOccurrenceTable)
          .values({
            id: Schedule.OccurrenceID.create(schedule.id, slot),
            schedule_id: schedule.id,
            session_id: sessionID,
            scheduled_at: slot,
            revision: 1,
            status,
            directory: AbsolutePath.make(enabledDirectory),
            project_id: Project.ID.global,
            time_created: 0,
            time_updated: 0,
          })
          .run()
          .pipe(Effect.orDie)
      yield* insert(1, "deferred")
      yield* insert(2, "accepted")
      const changed = yield* schedules.update(schedule.id, {
        when: { tz: "UTC", immediate: true, unit: "minutes", amount: 15, type: "interval" },
        action: { type: "prompt", prompt: "updated" },
      })
      expect(changed.anchor).toEqual(schedule.anchor)
      expect(changed).toMatchObject({ deliveredCount: 0, limit: 2, runCount: 0 })
      yield* schedules.update(schedule.id, { when: { type: "every", every: "15 minutes", tz: "UTC" } })
      expect(
        (yield* schedules.history({ scheduleID: schedule.id, sessionID })).items.map((item) => item.status),
      ).toEqual(["accepted", "deferred"])
      yield* schedules.pause(schedule.id)
      expect(
        (yield* schedules.history({ scheduleID: schedule.id, sessionID })).items.map((item) => item.status),
      ).toEqual(["accepted", "discarded"])
      yield* insert(3, "deferred")
      yield* schedules.pause(schedule.id)
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items[0]?.status).toBe("deferred")
      yield* TestClock.adjust("32 minutes")
      const resumed = yield* schedules.resume(schedule.id)
      expect(iso(resumed.nextDueAt)).toBe("1970-01-01T00:45:00.000Z")
      expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items[0]?.status).toBe("discarded")
      yield* insert(4, "deferred")
      yield* schedules.remove(schedule.id)
      expect(yield* schedules.history({ scheduleID: schedule.id, sessionID }).pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
      })
      const history = yield* schedules
        .history({ scheduleID: schedule.id, sessionID })
        .pipe(Effect.provideService(Location.Service, location({ directory: AbsolutePath.make(enabledDirectory) })))
      expect(history.items.map((item) => item.status)).toEqual(["discarded", "discarded", "accepted", "discarded"])
      expect(
        (yield* schedules
          .history({ scheduleID: schedule.id, sessionID, before: DateTime.makeUnsafe(0) })
          .pipe(Effect.provideService(Location.Service, location({ directory: AbsolutePath.make(enabledDirectory) }))))
          .items,
      ).toEqual([])
      expect(
        yield* schedules
          .history({ scheduleID: schedule.id, sessionID, before: DateTime.makeUnsafe(0) })
          .pipe(
            Effect.provideService(Location.Service, location({ directory: AbsolutePath.make("/foreign") })),
            Effect.result,
          ),
      ).toMatchObject({ _tag: "Failure" })
      expect(
        yield* schedules
          .history({ scheduleID: schedule.id, sessionID: Session.ID.make("ses_other") })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure" })
      expect(yield* schedules.list()).toEqual([])
    }),
  )

  it.effect("authorizes empty history pages from the owning Session rather than returned items", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "15 minutes" },
        action: { type: "prompt", prompt: "private" },
      })
      const input = { scheduleID: schedule.id, sessionID, before: DateTime.makeUnsafe(0) }
      expect((yield* schedules.history(input)).items).toEqual([])
      expect(
        yield* schedules
          .history(input)
          .pipe(
            Effect.provideService(Location.Service, location({ directory: AbsolutePath.make("/foreign") })),
            Effect.result,
          ),
      ).toMatchObject({ _tag: "Failure", failure: { _tag: "Schedule.NotFoundError" } })
    }),
  )

  it.effect("shares preview and dispatch timing for interval and calendar rules", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      yield* setTime("2026-01-30T12:00:00Z")
      for (const [when, expected] of [
        [
          { type: "calendar", rule: { type: "monthday", day: 31 }, hour: 9, minute: 0, tz: "UTC" },
          ["2026-01-31T09:00:00.000Z", "2026-03-31T09:00:00.000Z"],
        ],
        [
          { type: "calendar", rule: { type: "lastday" }, hour: 9, minute: 0, tz: "UTC" },
          ["2026-01-31T09:00:00.000Z", "2026-02-28T09:00:00.000Z"],
        ],
        [
          { type: "interval", amount: 15, unit: "minutes", immediate: true, tz: "UTC" },
          ["2026-01-30T12:00:00.000Z", "2026-01-30T12:15:00.000Z"],
        ],
      ] as const) {
        const preview = yield* schedules.preview({ when, count: 2 })
        expect(preview.map(DateTime.formatIso)).toEqual([...expected])
        const schedule = yield* schedules.create({ sessionID, when, action: { type: "prompt", prompt: "timing" } })
        expect(schedule.nextDueAt).toEqual(preview[0])
      }
    }),
  )

  it.effect("refuses archived and child targets before creating a row", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      for (const values of [{ time_archived: 1 }, { time_archived: null, parent_id: Session.ID.make("ses_parent") }]) {
        yield* database.db
          .update(SessionTable)
          .set(values)
          .where(eq(SessionTable.id, sessionID))
          .run()
          .pipe(Effect.orDie)
        const result = yield* schedules
          .create({ sessionID, when: { type: "every", every: "1 minute" }, action: { type: "prompt", prompt: "no" } })
          .pipe(Effect.result)
        expect(result._tag).toBe("Failure")
        expect(yield* schedules.list()).toEqual([])
      }
    }),
  )

  it.effect("decodes typed interval and calendar timing without rewriting native formats", () =>
    Effect.sync(() => {
      const decode = Schema.decodeUnknownOption(Schedule.When)
      expect(decode({ type: "interval", amount: 15, unit: "minutes", immediate: true, tz: "UTC" })._tag).toBe("Some")
      expect(decode({ type: "calendar", rule: { type: "lastday" }, hour: 9, minute: 30, tz: "UTC" })._tag).toBe("Some")
      expect(decode({ type: "interval", amount: 0, unit: "minutes", immediate: false, tz: "UTC" })._tag).toBe("None")
      expect(
        decode({ type: "interval", amount: Number.MAX_SAFE_INTEGER + 1, unit: "minutes", immediate: false, tz: "UTC" })
          ._tag,
      ).toBe("None")
      expect(decode({ type: "every", every: "30 seconds" })._tag).toBe("Some")
    }),
  )

  it.effect("fires an in schedule once", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "in", in: "5 minutes" },
        action: { type: "prompt", prompt: "check the build" },
      })
      expect(schedule.tz).toBe("America/New_York")

      yield* TestClock.adjust("4 minutes")
      yield* schedules.tick
      expect(yield* pending).toEqual([])

      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 300_000)])
      expect(wakes).toEqual([sessionID])
      const { db } = yield* Database.Service
      expect(
        yield* SessionQueueStore.make(db).read(
          { sessionID, projectID: Project.ID.global, directory: enabledDirectory },
          Schedule.OccurrenceID.create(schedule.id, 300_000),
        ),
      ).toMatchObject({
        delivery: "queue",
        payload: { text: "check the build" },
      })
      expect(yield* schedules.get(schedule.id)).toMatchObject({
        status: "done",
        runCount: 1,
        lastOutcome: "fired",
        nextDueAt: undefined,
      })

      yield* TestClock.adjust("10 minutes")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 300_000)])
    }),
  )

  it.effect("fires an at schedule at the wall-clock time in its zone", () =>
    Effect.gen(function* () {
      yield* setTime("2026-11-01T12:00:00Z")
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "at", at: "2026-11-02T09:30", tz: "Europe/Paris" },
        action: { type: "prompt", prompt: "standup" },
      })
      expect(iso(schedule.nextDueAt)).toBe("2026-11-02T08:30:00.000Z")
      expect(
        yield* Effect.flip(
          schedules.create({
            sessionID,
            when: { type: "at", at: "2026-11-01T11:00:00Z" },
            action: { type: "prompt", prompt: "too late" },
          }),
        ),
      ).toMatchObject({ _tag: "Schedule.InvalidError" })

      yield* setTime("2026-11-02T08:30:00Z")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, Date.parse("2026-11-02T08:30:00Z"))])
      expect((yield* schedules.get(schedule.id)).status).toBe("done")
    }),
  )

  it.effect("stops an every schedule after ends.times", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 minute" },
        ends: { times: 2 },
        action: { type: "prompt", prompt: "poll" },
      })
      for (const _ of [1, 2, 3]) {
        yield* TestClock.adjust("1 minute")
        yield* schedules.tick
        yield* deliver
      }
      expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "done", runCount: 2, remainingRuns: 0 })
      expect(wakes).toEqual([sessionID, sessionID])
    }),
  )

  it.effect("stops an every schedule at ends.at", () =>
    Effect.gen(function* () {
      yield* setTime("2026-10-26T12:00:00Z")
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "10 minutes" },
        ends: { at: "2026-10-26T12:25:00Z" },
        action: { type: "prompt", prompt: "poll" },
      })
      for (const _ of [1, 2, 3]) {
        yield* TestClock.adjust("10 minutes")
        yield* schedules.tick
        yield* deliver
      }
      expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "done", runCount: 2 })
    }),
  )

  it.effect("keeps cron at the same wall-clock time across a DST change", () =>
    Effect.gen(function* () {
      yield* setTime("2026-10-31T12:00:00Z")
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "cron", cron: "30 9 * * *", tz: "America/New_York" },
        action: { type: "prompt", prompt: "morning" },
      })
      expect(iso(schedule.nextDueAt)).toBe("2026-10-31T13:30:00.000Z")

      yield* setTime("2026-10-31T13:30:00Z")
      yield* schedules.tick
      expect(iso((yield* schedules.get(schedule.id)).nextDueAt)).toBe("2026-11-01T14:30:00.000Z")
    }),
  )

  it.effect("catches up once after downtime, marked late, and keeps the phase", () =>
    Effect.gen(function* () {
      yield* setTime("2026-10-26T12:00:00Z")
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "10 minutes" },
        action: { type: "prompt", prompt: "poll" },
      })

      yield* setTime("2026-10-26T13:05:00Z")
      yield* schedules.tick
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, Date.parse("2026-10-26T12:10:00Z"))])
      const { db } = yield* Database.Service
      expect(
        yield* db
          .select()
          .from(ScheduleOccurrenceTable)
          .where(eq(ScheduleOccurrenceTable.schedule_id, schedule.id))
          .all()
          .pipe(Effect.orDie),
      ).toMatchObject([{ scheduled_at: Date.parse("2026-10-26T12:10:00Z"), status: "accepted" }])
      expect(yield* schedules.get(schedule.id)).toMatchObject({ runCount: 1, lastOutcome: "late" })
      expect(iso((yield* schedules.get(schedule.id)).nextDueAt)).toBe("2026-10-26T13:10:00.000Z")
    }),
  )

  it.effect("skips a firing while the previous prompt is unconsumed", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 minute" },
        action: { type: "prompt", prompt: "poll" },
      })
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 60_000)])
      expect(yield* schedules.get(schedule.id)).toMatchObject({ runCount: 1, lastOutcome: "skipped" })
      // The skip wakes the Session again in case the wake after admission was lost.
      expect(wakes).toEqual([sessionID, sessionID])

      yield* deliver
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 180_000)])
    }),
  )

  for (const materialized of [false, true])
    it.effect(
      `does not duplicate a prompt admitted before a crash (${materialized ? "materialized" : "pending"})`,
      () =>
        Effect.gen(function* () {
          const schedules = yield* setup()
          const sessions = yield* Session.Service
          const database = yield* Database.Service
          const bus = yield* Bus.Service
          const schedule = yield* schedules.create({
            sessionID,
            when: { type: "in", in: "1 minute" },
            action: { type: "prompt", prompt: "once" },
          })
          yield* TestClock.adjust("1 minute")
          // Native pre-F035 admission committed, but its schedule cursor did not.
          yield* sessions.prompt({ sessionID, id: messageID(schedule, 1), text: "once", resume: false })
          if (materialized) yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
          yield* schedules.tick
          expect(yield* queued).toEqual([])
          expect(yield* pending).toEqual(materialized ? [] : [messageID(schedule, 1)])
          expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "paused", runCount: 0, deliveredCount: 0 })
          expect((yield* schedules.history({ scheduleID: schedule.id, sessionID })).items).toMatchObject([
            { status: "uncertain", messageID: messageID(schedule, 1), queueID: undefined },
          ])
          yield* schedules.tick
          expect(yield* queued).toEqual([])
        }),
    )

  it.effect("does not recreate an accepted queue receipt that becomes missing", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const database = yield* Database.Service
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "in", in: "1 minute" },
        action: { type: "prompt", prompt: "once" },
      })
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 60_000)])
      yield* database.db.delete(SessionQueueEntryTable).run().pipe(Effect.orDie)
      yield* schedules.tick
      expect(yield* queued).toEqual([])
      expect(wakes).toEqual([sessionID])
      expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "done", runCount: 1, deliveredCount: 0 })
      expect(yield* database.db.select().from(ScheduleOccurrenceTable).all().pipe(Effect.orDie)).toMatchObject([
        { status: "uncertain" },
      ])
    }),
  )

  it.effect("removes a Session's schedules with the Session", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "poll" },
      })
      const { db } = yield* Database.Service
      yield* db.delete(SessionTable).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie)
      expect(yield* schedules.list()).toEqual([])
    }),
  )

  it.effect("does nothing when experimental.schedules is off", () =>
    Effect.gen(function* () {
      const schedules = yield* setup(disabledDirectory)
      expect(
        yield* Effect.flip(
          schedules.create({
            sessionID,
            when: { type: "in", in: "1 minute" },
            action: { type: "prompt", prompt: "poll" },
          }),
        ),
      ).toMatchObject({ _tag: "Schedule.DisabledError" })

      const { db } = yield* Database.Service
      yield* db
        .insert(ScheduleTable)
        .values({
          id: Schedule.ID.create(),
          session_id: sessionID,
          action: { type: "prompt", prompt: "poll" },
          when: { type: "in", in: "1 minute" },
          tz: "UTC",
          next_due_at: 0,
          time_created: 0,
          time_updated: 0,
        })
        .run()
        .pipe(Effect.orDie)
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* pending).toEqual([])
      expect((yield* schedules.list())[0]).toMatchObject({ runCount: 0 })
    }),
  )

  it.effect("rechecks a schedule hourly while its location has the flag off, then catches up once it is on", () =>
    Effect.gen(function* () {
      const schedules = yield* setup(toggleDirectory)
      const { db } = yield* Database.Service
      const id = Schedule.ID.create()
      yield* db
        .insert(ScheduleTable)
        .values({
          id,
          session_id: sessionID,
          action: { type: "prompt", prompt: "poll" },
          when: { type: "every", every: "1 minute" },
          tz: "UTC",
          next_due_at: 60_000,
          time_created: 0,
          time_updated: 0,
        })
        .run()
        .pipe(Effect.orDie)
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* schedules.get(id)).toMatchObject({
        status: "active",
        runCount: 0,
        lastOutcome: "disabled",
        nextDueAt: DateTime.makeUnsafe(60_000),
      })
      const reads = toggle.reads
      expect(reads).toBeGreaterThan(0)

      // Within the hour the location is not booted to read the flag again.
      yield* TestClock.adjust("59 minutes")
      yield* schedules.tick
      expect(toggle.reads).toBe(reads)
      expect(yield* pending).toEqual([])

      // Once the flag is on and the hour has passed, the missed slot fires once, late, and keeps the phase.
      toggle.on = true
      yield* TestClock.adjust("2 minutes")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(id, 60_000)])
      expect(yield* schedules.get(id)).toMatchObject({
        status: "active",
        runCount: 1,
        lastOutcome: "late",
        nextDueAt: DateTime.makeUnsafe(63 * 60_000),
      })
    }),
  )

  it.effect("pauses and resumes at the next slot", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 minute" },
        action: { type: "prompt", prompt: "poll" },
      })
      expect((yield* schedules.pause(schedule.id)).status).toBe("paused")
      yield* TestClock.adjust("150 seconds")
      yield* schedules.tick
      expect(yield* pending).toEqual([])

      const resumed = yield* schedules.resume(schedule.id)
      expect(resumed.status).toBe("active")
      expect(iso(resumed.nextDueAt)).toBe(new Date(180_000).toISOString())
      yield* schedules.remove(schedule.id)
      expect(yield* Effect.flip(schedules.get(schedule.id))).toMatchObject({ _tag: "Schedule.NotFoundError" })
    }),
  )

  it.effect("keeps the run count when paused while a prompt is being admitted", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "1 minute" },
        action: { type: "prompt", prompt: "poll" },
      })
      yield* TestClock.adjust("1 minute")
      duringWake = schedules.pause(schedule.id).pipe(Effect.orDie, Effect.asVoid)
      yield* schedules.tick
      expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "paused", runCount: 1 })
      yield* deliver

      yield* schedules.resume(schedule.id)
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 120_000)])
    }),
  )

  it.effect("run sleeps until the next schedule is due", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const fired = yield* Deferred.make<void>()
      duringWake = Deferred.succeed(fired, undefined).pipe(Effect.asVoid)
      const fiber = yield* Effect.forkChild(schedules.run)
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "in", in: "10 seconds" },
        action: { type: "prompt", prompt: "soon" },
      })
      yield* TestClock.adjust("9 seconds")
      expect(yield* pending).toEqual([])
      yield* TestClock.adjust("1 second")
      yield* Deferred.await(fired)
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 10_000)])
      yield* Fiber.interrupt(fiber)
    }),
  )

  it.effect("fires the last slot when the tick lands just after ends_at", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "every", every: "10 minutes" },
        ends: { after: "20 minutes" },
        action: { type: "prompt", prompt: "poll" },
      })
      yield* TestClock.adjust("10 minutes")
      yield* schedules.tick
      yield* deliver
      yield* TestClock.adjust(600_001)
      yield* schedules.tick
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 1_200_000)])
      expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "done", runCount: 2, lastOutcome: "fired" })
    }),
  )

  // On 2026-11-01 New York falls back at 06:00Z, so 1:00-1:59 runs twice: 05:00Z EDT, then 06:00Z EST.
  const cron = (schedules: Schedule.Interface, expression: string) =>
    schedules.create({
      sessionID,
      when: { type: "cron", cron: expression, tz: "America/New_York" },
      action: { type: "prompt", prompt: expression },
    })

  it.effect("does not fire a step cron again in the repeated hour", () =>
    Effect.gen(function* () {
      yield* setTime("2026-11-01T05:50:00Z")
      const schedules = yield* setup()
      const schedule = yield* cron(schedules, "*/10 * * * *")
      // 1:50 EDT fired the last 1:xx slot; the next is 2:00 EST, an hour and ten minutes later.
      expect(iso(schedule.nextDueAt)).toBe("2026-11-01T07:00:00.000Z")

      // Created inside the repeated hour, the next slot is the first one after it, not three hours on.
      yield* setTime("2026-11-01T06:35:00Z")
      expect(iso((yield* cron(schedules, "*/10 * * * *")).nextDueAt)).toBe("2026-11-01T07:00:00.000Z")
      expect(iso((yield* cron(schedules, "0,30 * * * *")).nextDueAt)).toBe("2026-11-01T07:00:00.000Z")
      expect(iso((yield* cron(schedules, "0 * * * *")).nextDueAt)).toBe("2026-11-01T07:00:00.000Z")
    }),
  )

  it.effect("fires a fixed-time cron once in the repeated hour", () =>
    Effect.gen(function* () {
      yield* setTime("2026-11-01T05:00:00Z")
      const schedules = yield* setup()
      const schedule = yield* cron(schedules, "30 1 * * *")
      expect(iso(schedule.nextDueAt)).toBe("2026-11-01T05:30:00.000Z")

      yield* setTime("2026-11-01T05:30:00Z")
      yield* schedules.tick
      expect(iso((yield* schedules.get(schedule.id)).nextDueAt)).toBe("2026-11-02T06:30:00.000Z")

      yield* setTime("2026-11-01T06:05:00Z")
      expect(iso((yield* cron(schedules, "30 1 * * *")).nextDueAt)).toBe("2026-11-02T06:30:00.000Z")
    }),
  )

  it.effect("moves cron past the skipped hour when clocks spring forward", () =>
    Effect.gen(function* () {
      // On 2026-03-08 New York jumps from 2:00 EST to 3:00 EDT at 07:00Z.
      yield* setTime("2026-03-08T06:55:00Z")
      const schedules = yield* setup()
      expect(iso((yield* cron(schedules, "*/10 * * * *")).nextDueAt)).toBe("2026-03-08T07:00:00.000Z")
      expect(iso((yield* cron(schedules, "30 2 * * *")).nextDueAt)).toBe("2026-03-09T06:30:00.000Z")
    }),
  )

  it.effect("rejects a cron that never fires", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const error = yield* Effect.flip(
        schedules.create({
          sessionID,
          when: { type: "cron", cron: "0 0 31 2 *" },
          action: { type: "prompt", prompt: "never" },
        }),
      )
      expect(error).toMatchObject({ _tag: "Schedule.InvalidError" })
    }),
  )

  it.effect("wakes a Session on start when its scheduled prompt was never claimed", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      yield* schedules.create({
        sessionID,
        when: { type: "in", in: "1 minute" },
        action: { type: "prompt", prompt: "once" },
      })
      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      // The process died before the Session claimed the prompt, so that wake was lost.
      wakes.length = 0
      const rewoken = yield* Deferred.make<void>()
      duringWake = Deferred.succeed(rewoken, undefined).pipe(Effect.asVoid)
      const fiber = yield* Effect.forkChild(schedules.run)
      yield* Deferred.await(rewoken)
      expect(wakes).toEqual([sessionID])
      yield* Fiber.interrupt(fiber)
    }),
  )

  it.effect("parses at times with offsets or in the schedule's zone", () =>
    Effect.gen(function* () {
      yield* setTime("2026-11-01T12:00:00Z")
      const schedules = yield* setup()
      const at = (value: string) =>
        schedules
          .create({ sessionID, when: { type: "at", at: value }, action: { type: "prompt", prompt: "at" } })
          .pipe(Effect.map((schedule) => iso(schedule.nextDueAt)))
      expect(yield* at("2026-11-02T09:30:00-0500")).toBe("2026-11-02T14:30:00.000Z")
      expect(yield* at("2026-11-02T09:30:00-05:00")).toBe("2026-11-02T14:30:00.000Z")
      expect(yield* at("2026-11-02T09:30")).toBe("2026-11-02T14:30:00.000Z")
      expect(yield* at("2026-11-02 09:30:00-05:00")).toBe("2026-11-02T14:30:00.000Z")
      expect(yield* at("2026-11-02 14:30:00Z")).toBe("2026-11-02T14:30:00.000Z")
      expect(yield* at("2026-11-02 09:30")).toBe("2026-11-02T14:30:00.000Z")
    }),
  )

  it.effect("run ticks again at once when a schedule fell due while it was firing", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const first = yield* schedules.create({
        sessionID,
        when: { type: "in", in: "10 seconds" },
        action: { type: "prompt", prompt: "first" },
      })
      const second = yield* schedules.create({
        sessionID,
        when: { type: "in", in: "10500 millis" },
        action: { type: "prompt", prompt: "second" },
      })
      // Firing the first schedule takes a second.
      duringWake = TestClock.adjust("1 second")
      const fiber = yield* Effect.forkChild(schedules.run)
      yield* Effect.yieldNow
      yield* TestClock.adjust("10 seconds")
      // Without moving the clock again, the loop must tick a second time on its own.
      const ids = yield* Effect.yieldNow.pipe(
        Effect.andThen(queued),
        Effect.repeat({ until: (ids) => ids.length >= 2, times: 1000 }),
      )
      expect(ids).toEqual([
        Schedule.OccurrenceID.create(first.id, 10_000),
        Schedule.OccurrenceID.create(second.id, 10_500),
      ])
      yield* Fiber.interrupt(fiber)
    }),
  )

  it.effect("backs off for five minutes when selection fails, then admits once", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const schedule = yield* schedules.create({
        sessionID,
        when: { type: "in", in: "1 minute" },
        action: { type: "prompt", prompt: "flaky" },
      })
      yield* TestClock.adjust("1 minute")
      beforeSelection = Effect.die("selection failed")
      yield* schedules.tick
      expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "active", runCount: 0, lastOutcome: "failed" })
      beforeSelection = Effect.void

      // Not retried on every tick.
      wakes.length = 0
      yield* TestClock.adjust("4 minutes")
      yield* schedules.tick
      expect(wakes).toEqual([])

      yield* TestClock.adjust("1 minute")
      yield* schedules.tick
      expect(wakes).toEqual([sessionID])
      expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 60_000)])
      expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "done", runCount: 1, lastOutcome: "late" })
    }),
  )

  it.effect("rejects a zero duration or ends.times below 1", () =>
    Effect.gen(function* () {
      const schedules = yield* setup()
      const create = (input: Omit<Schedule.CreateInput, "sessionID" | "action">) =>
        Effect.flip(schedules.create({ sessionID, action: { type: "prompt", prompt: "x" }, ...input }))
      expect(yield* create({ when: { type: "in", in: "0 seconds" } })).toMatchObject({
        _tag: "Schedule.InvalidError",
        reason: "Duration must be positive: 0 seconds",
      })
      expect(yield* create({ when: { type: "every", every: "1 hour" }, ends: { times: 0 } })).toMatchObject({
        _tag: "Schedule.InvalidError",
        reason: "ends.times must be at least 1",
      })
      expect(yield* schedules.list({ sessionID })).toEqual([])
    }),
  )

  describe("shell checks", () => {
    it.effect("returns done immediately without queuing a prompt when an until check already passes at creation", () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        shellState.exitCode = 0
        shellState.stdout = "all green\n"
        const schedule = yield* schedules.create({
          sessionID,
          until: { type: "shell", run: "gh pr checks 123" },
          action: { type: "prompt", prompt: "CI passed." },
        })
        expect(schedule).toMatchObject({
          status: "done",
          runCount: 1,
          lastOutcome: "fired",
          lastOutput: "all green",
          nextDueAt: undefined,
          when: { type: "every", every: "30 seconds" },
        })
        expect(yield* pending).toEqual([])
        expect(wakes).toEqual([])
      }),
    )

    it.effect("polls until exit 0 with default 30s interval and 24h deadline, then wakes once and stops", () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        shellState.exitCode = 1
        const schedule = yield* schedules.create({
          sessionID,
          until: { type: "shell", run: "gh pr checks 123" },
          action: { type: "prompt", prompt: "CI passed." },
        })
        expect(schedule).toMatchObject({
          status: "active",
          when: { type: "every", every: "30 seconds" },
          remainingRuns: 1,
        })
        expect(iso(schedule.endsAt)).toBe(iso(DateTime.makeUnsafe(24 * 60 * 60_000)))

        yield* TestClock.adjust("30 seconds")
        yield* schedules.tick
        expect(yield* pending).toEqual([])
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          status: "active",
          runCount: 0,
          remainingRuns: 1,
          lastOutcome: "checked",
        })

        shellState.exitCode = 0
        shellState.stdout = "20 pass\n"
        yield* TestClock.adjust("30 seconds")
        yield* schedules.tick
        expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 60_000)])
        expect(yield* queueItem(Schedule.OccurrenceID.create(schedule.id, 60_000))).toMatchObject({
          payload: {
            text: "CI passed.\n\n20 pass",
          },
        })
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          status: "done",
          runCount: 1,
          remainingRuns: 0,
          lastOutcome: "fired",
          nextDueAt: undefined,
        })
      }),
    )

    it.effect("wakes once with expired when an until check hits its deadline without matching", () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        shellState.exitCode = 1
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "every", every: "30 seconds" },
          until: { type: "shell", run: "curl -sf http://localhost:3000" },
          ends: { after: "1 minute" },
          action: { type: "prompt", prompt: "Server check finished." },
        })

        yield* TestClock.adjust("30 seconds")
        yield* schedules.tick
        expect(yield* pending).toEqual([])

        yield* TestClock.adjust("30 seconds")
        yield* schedules.tick
        expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 60_000)])
        expect(yield* queueItem(Schedule.OccurrenceID.create(schedule.id, 60_000))).toMatchObject({
          payload: {
            text: expect.stringContaining("[Schedule timed out without matching: curl -sf http://localhost:3000]"),
          },
        })
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          status: "done",
          runCount: 1,
          lastOutcome: "expired",
          nextDueAt: undefined,
        })
      }),
    )

    it.effect("seeds changes baseline at t=0 and counts ends.times by wakes rather than quiet checks", () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        shellState.stdout = "sha-1\n"
        const schedule = yield* schedules.create({
          sessionID,
          when: { type: "every", every: "15 seconds" },
          if: { type: "shell", run: "git rev-parse HEAD", changes: true },
          ends: { times: 2 },
          action: { type: "prompt", prompt: "HEAD moved." },
        })

        // Quiet check: same output as t=0 baseline -> remainingRuns stays 2.
        yield* TestClock.adjust("15 seconds")
        yield* schedules.tick
        expect(yield* pending).toEqual([])
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          status: "active",
          runCount: 0,
          remainingRuns: 2,
          lastOutcome: "checked",
        })

        // Change before second tick: wakes once -> remainingRuns becomes 1.
        shellState.stdout = "sha-2\n"
        yield* TestClock.adjust("15 seconds")
        yield* schedules.tick
        expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 30_000)])
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          status: "active",
          runCount: 1,
          remainingRuns: 1,
          lastOutcome: "fired",
        })
        yield* deliver

        // Another quiet check at sha-2 -> remainingRuns stays 1.
        yield* TestClock.adjust("15 seconds")
        yield* schedules.tick
        expect(yield* pending).toEqual([])
        expect(yield* schedules.get(schedule.id)).toMatchObject({ status: "active", remainingRuns: 1 })

        // Second change -> wakes a second time and finishes.
        shellState.stdout = "sha-3\n"
        yield* TestClock.adjust("15 seconds")
        yield* schedules.tick
        expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 60_000)])
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          status: "done",
          runCount: 2,
          remainingRuns: 0,
          lastOutcome: "fired",
        })
      }),
    )

    it.effect("supports is and matches predicates, even when the command exits non-zero at creation", () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        // Service is still booting at creation (curl exits 7); creating an `until` with `is` still succeeds.
        shellState.exitCode = 7
        shellState.stdout = ""
        const exact = yield* schedules.create({
          sessionID,
          when: { type: "every", every: "20 seconds" },
          until: { type: "shell", run: "curl -sf http://localhost:3000/status", is: "MERGED" },
          action: { type: "prompt", prompt: "Merged." },
        })
        shellState.exitCode = 0
        shellState.stdout = "OPEN\n"
        const regex = yield* schedules.create({
          sessionID,
          when: { type: "every", every: "20 seconds" },
          until: { type: "shell", run: "gh pr view 2", matches: "^MERGED" },
          action: { type: "prompt", prompt: "Regex merged." },
        })

        yield* TestClock.adjust("20 seconds")
        yield* schedules.tick
        expect(yield* pending).toEqual([])

        shellState.stdout = "MERGED\n"
        yield* TestClock.adjust("20 seconds")
        yield* schedules.tick
        expect(yield* queued).toEqual([
          Schedule.OccurrenceID.create(exact.id, 40_000),
          Schedule.OccurrenceID.create(regex.id, 40_000),
        ])
      }),
    )

    it.effect("asks once without save at creation, runs unattended on ticks, and pauses after 3 failures", () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        agentRules = [{ action: "shell", resource: "*", effect: "ask" }]
        shellState.exitCode = 1

        const bus = yield* Bus.Service
        const instances = yield* Instance.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.get(sessionID)
        const asks = yield* Queue.unbounded<Permission.Request>()
        const unsubscribe = yield* bus.listen((event) =>
          event.type === Permission.Event.Asked.type
            ? Queue.offer(asks, event.data as Permission.Request).pipe(Effect.asVoid)
            : Effect.void,
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        const asked: Permission.Request[] = []
        const answerLoop = yield* Queue.take(asks).pipe(
          Effect.tap((request) => Effect.sync(() => asked.push(request))),
          Effect.flatMap((request) =>
            Permission.Service.use((permission) => permission.reply({ requestID: request.id, reply: "once" })).pipe(
              instances.provide(session),
            ),
          ),
          Effect.forever,
          Effect.forkChild,
        )

        const schedule = yield* schedules.create({
          sessionID,
          name: "ci",
          when: { type: "every", every: "1 minute" },
          if: { type: "shell", run: "gh pr checks 99" },
          action: { type: "prompt", prompt: "CI green." },
        })
        yield* Fiber.interrupt(answerLoop)
        expect(asked).toHaveLength(1)
        expect(asked[0]?.save).toBeUndefined()
        expect(asked[0]?.resources).toEqual(["gh pr checks 99"])

        // Unattended tick runs without asking again.
        yield* TestClock.adjust("1 minute")
        yield* schedules.tick
        expect(asked).toHaveLength(1)
        expect(yield* schedules.get(schedule.id)).toMatchObject({ lastOutcome: "checked" })

        // Revoking shell permission causes 3 consecutive check failures -> auto-pause + error wake.
        agentRules = [{ action: "shell", resource: "*", effect: "deny" }]
        const locationsMap = yield* LocationServiceMap.Service
        yield* locationsMap.invalidate(Location.Ref.make({ directory: AbsolutePath.make(enabledDirectory) }))

        for (const strike of [1, 2]) {
          yield* TestClock.adjust("1 minute")
          yield* schedules.tick
          expect(yield* schedules.get(schedule.id)).toMatchObject({
            status: "active",
            lastOutcome: "failed",
            runCount: 0,
          })
          expect(strike).toBeLessThan(3)
        }
        yield* TestClock.adjust("1 minute")
        yield* schedules.tick
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          status: "paused",
          lastOutcome: "failed",
          runCount: 1,
        })
        expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 120_000)])
        expect(yield* queueItem(Schedule.OccurrenceID.create(schedule.id, 120_000))).toMatchObject({
          payload: { text: expect.stringContaining("[Schedule paused after 3 failed checks:") },
        })
      }),
    )

    it.effect("waits for Plugin.awaitActivation and auto-pauses when the Session directory disappears", () =>
      Effect.gen(function* () {
        const schedules = yield* setup(missingDirectory)
        const gate = yield* Latch.make()
        activationGate = gate.await
        shellState.exitCode = 1
        const creating = yield* Effect.forkChild(
          schedules.create({
            sessionID,
            when: { type: "every", every: "1 minute" },
            until: { type: "shell", run: "gh pr checks 1" },
            action: { type: "prompt", prompt: "done" },
          }),
        )
        yield* Effect.repeat(Effect.yieldNow, { times: 5 })
        expect(shellState.runs).toEqual([])
        yield* gate.open
        const schedule = yield* Fiber.join(creating)
        expect(shellState.runs).toEqual(["gh pr checks 1"])

        // Simulate the worktree directory being deleted before the next tick.
        const session = yield* Session.Service.use((sessions) => sessions.get(sessionID))
        const locationsMap = yield* LocationServiceMap.Service
        shellState.missingNow = true
        yield* locationsMap.invalidate(session.location)

        yield* TestClock.adjust("1 minute")
        yield* schedules.tick
        expect(yield* schedules.get(schedule.id)).toMatchObject({
          status: "paused",
          lastOutcome: "failed",
        })
      }),
    )

    it.effect("validates check combinations, intervals, and regexes at creation", () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        const bad = (input: Omit<Schedule.CreateInput, "sessionID" | "action">) =>
          Effect.flip(schedules.create({ sessionID, action: { type: "prompt", prompt: "x" }, ...input }))

        expect(yield* bad({})).toMatchObject({ reason: "when is required unless until is set" })
        expect(
          yield* bad({
            if: { type: "shell", run: "true" },
            until: { type: "shell", run: "true" },
          }),
        ).toMatchObject({ reason: "Choose either if or until, not both" })
        expect(
          yield* bad({
            when: { type: "every", every: "10 seconds" },
            until: { type: "shell", run: "true" },
          }),
        ).toMatchObject({ reason: "every must be at least 15 seconds" })
        expect(
          yield* bad({
            until: { type: "shell", run: "echo hi", is: "hi", matches: "hi" },
          }),
        ).toMatchObject({ reason: "Choose at most one of is, matches or changes" })
        expect(
          yield* bad({
            until: { type: "shell", run: "echo hi", matches: "[unclosed" },
          }),
        ).toMatchObject({ _tag: "Schedule.InvalidError" })
      }),
    )
  })

  describe("code checks", () => {
    const watchThread = `
      const thread = await tools.slack.read_thread({})
      if (state === null || thread.replies <= state.replies) {
        return { wake: false, state: { replies: thread.replies, runs } }
      }
      return {
        wake: true,
        state: { replies: thread.replies, runs },
        message: thread.replies + " replies",
      }
    `

    it.effect(
      "seeds initial state at t=0 so replies before the first tick are caught, and counts ends.times by wakes",
      () =>
        Effect.gen(function* () {
          const schedules = yield* setup()
          slack.replies = 3
          const schedule = yield* schedules.create({
            sessionID,
            name: "thread",
            when: { type: "every", every: "2 minutes" },
            if: { type: "code", code: watchThread },
            ends: { times: 1 },
            action: { type: "prompt", prompt: "New thread activity." },
          })
          // Seeded at creation (t=0): 1 read, baseline state = { replies: 3, runs: 0 }.
          expect(slack.reads).toBe(1)

          // Quiet tick at +2m (still 3 replies): remainingRuns stays 1!
          yield* TestClock.adjust("2 minutes")
          yield* schedules.tick
          expect(yield* pending).toEqual([])
          expect(yield* schedules.get(schedule.id)).toMatchObject({
            status: "active",
            runCount: 0,
            remainingRuns: 1,
            lastOutcome: "checked",
          })

          // Reply arrives -> wakes once and stops because ends.times = 1.
          slack.replies = 4
          yield* TestClock.adjust("2 minutes")
          yield* schedules.tick
          expect(yield* queued).toEqual([Schedule.OccurrenceID.create(schedule.id, 240_000)])
          expect(yield* queueItem(Schedule.OccurrenceID.create(schedule.id, 240_000))).toMatchObject({
            payload: {
              text: "New thread activity.\n\n4 replies",
            },
          })
          expect(yield* schedules.get(schedule.id)).toMatchObject({
            status: "done",
            runCount: 1,
            remainingRuns: 0,
            lastOutcome: "fired",
          })
        }),
    )

    it.effect("supports boolean and state-free returns for until checks, including immediate t=0 match", () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        slack.replies = 5
        const immediate = yield* schedules.create({
          sessionID,
          until: {
            type: "code",
            code: `const t = await tools.slack.read_thread({}); return { wake: t.replies >= 5, message: "already 5" }`,
          },
          action: { type: "prompt", prompt: "Done." },
        })
        expect(immediate).toMatchObject({
          status: "done",
          lastOutcome: "fired",
          lastOutput: "already 5",
        })
        expect(yield* pending).toEqual([])

        slack.replies = 1
        const waiting = yield* schedules.create({
          sessionID,
          until: {
            type: "code",
            code: `return (await tools.slack.read_thread({})).replies >= 2 && typeof fetch === "undefined"`,
          },
          action: { type: "prompt", prompt: "Reached 2." },
        })
        expect(waiting.status).toBe("active")

        slack.replies = 2
        yield* TestClock.adjust("30 seconds")
        yield* schedules.tick
        expect(yield* queued).toEqual([Schedule.OccurrenceID.create(waiting.id, 30_000)])
        expect(yield* schedules.get(waiting.id)).toMatchObject({ status: "done", lastOutcome: "fired" })
      }),
    )

    it.effect("extracts tools statically, asks once without save, and denies unapproved side permissions", () =>
      Effect.gen(function* () {
        const schedules = yield* setup()
        agentRules = [{ action: "*", resource: "*", effect: "ask" }]
        const bus = yield* Bus.Service
        const instances = yield* Instance.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.get(sessionID)
        const asks = yield* Queue.unbounded<Permission.Request>()
        const unsubscribe = yield* bus.listen((event) =>
          event.type === Permission.Event.Asked.type
            ? Queue.offer(asks, event.data as Permission.Request).pipe(Effect.asVoid)
            : Effect.void,
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        const asked: Permission.Request[] = []
        const answerLoop = yield* Queue.take(asks).pipe(
          Effect.tap((request) => Effect.sync(() => asked.push(request))),
          Effect.flatMap((request) =>
            Permission.Service.use((permission) => permission.reply({ requestID: request.id, reply: "once" })).pipe(
              instances.provide(session),
            ),
          ),
          Effect.forever,
          Effect.forkChild,
        )

        const schedule = yield* schedules.create({
          sessionID,
          name: "thread",
          when: { type: "every", every: "1 minute" },
          if: { type: "code", code: watchThread },
          action: { type: "prompt", prompt: "Changed." },
        })
        yield* Fiber.interrupt(answerLoop)
        expect(asked).toHaveLength(1)
        expect(asked[0]).toMatchObject({
          action: "slack_read_thread",
          metadata: {
            schedule: "thread",
            mode: "if",
            when: { type: "every", every: "1 minute" },
            unattended: true,
            tools: ["slack.read_thread"],
          },
        })
        expect(asked[0]?.save).toBeUndefined()

        // Subsequent unattended ticks run without asking.
        yield* TestClock.adjust("1 minute")
        yield* schedules.tick
        expect(asked).toHaveLength(1)
        expect(yield* schedules.get(schedule.id)).toMatchObject({ lastOutcome: "checked" })

        // A tool requesting a second permission (`file_write`) that was not authorized fails at create/seed.
        const answerExport = yield* Queue.take(asks).pipe(
          Effect.flatMap((request) =>
            Permission.Service.use((permission) => permission.reply({ requestID: request.id, reply: "once" })).pipe(
              instances.provide(session),
            ),
          ),
          Effect.forever,
          Effect.forkChild,
        )
        const exportFailure = yield* Effect.flip(
          schedules.create({
            sessionID,
            until: { type: "code", code: `await tools.slack.export_thread({}); return true` },
            action: { type: "prompt", prompt: "Exported." },
          }),
        )
        yield* Fiber.interrupt(answerExport)
        expect(slack.exports).toBe(0)
        expect(exportFailure).toMatchObject({ _tag: "Schedule.InvalidError" })
      }),
    )

    it.effect(
      "rejects dynamic tool access, unknown tools, edit tools, and unattended scheduling or placement mutations",
      () =>
        Effect.gen(function* () {
          const schedules = yield* setup()
          const bad = (code: string) =>
            Effect.flip(
              schedules.create({
                sessionID,
                until: { type: "code", code },
                action: { type: "prompt", prompt: "x" },
              }),
            )

          expect(yield* bad("const x = {")).toMatchObject({ _tag: "Schedule.InvalidError" })
          expect(yield* bad("return await tools.slack[name]({})")).toMatchObject({ _tag: "Schedule.InvalidError" })
          expect(yield* bad("return await tools.slack.missing({})")).toMatchObject({
            reason: "Unknown Code Mode tool: slack.missing",
          })
          expect(yield* bad("return await tools.slack.dangerous_edit({})")).toMatchObject({
            reason: "Tool slack.dangerous_edit cannot be used inside a schedule check",
          })
          for (const path of [
            "opencode.schedule_create",
            "automation.create",
            "automation.pause",
            "automation.resume",
            "automation.delete",
            "opencode.session.move",
            "opencode.session.rename",
          ]) {
            expect(yield* bad(`return await tools.${path}({})`)).toMatchObject({
              reason: `Tool ${path} cannot be used inside a schedule check`,
            })
          }

          agentRules = [{ action: "execute", resource: "*", effect: "deny" }]
          expect(yield* bad("return true")).toMatchObject({ _tag: "Permission.BlockedError" })
        }),
    )

    it.effect(
      "fails schedule_create when a t=0 code run throws, and pauses on strike 1 when a later tick returns an invalid shape",
      () =>
        Effect.gen(function* () {
          const schedules = yield* setup()
          const thrown = yield* Effect.flip(
            schedules.create({
              sessionID,
              when: { type: "cron", cron: "0 9 * * *" },
              if: {
                type: "code",
                code: `const t = await tools.slack.read_thread({}); return t.nonexistent.length > 0`,
              },
              action: { type: "prompt", prompt: "Morning check." },
            }),
          )
          expect(thrown).toMatchObject({ _tag: "Schedule.InvalidError" })

          // First run (state === null) returns valid { wake: false, state: { ok: true } };
          // first scheduled tick (state !== null) returns an invalid string, pausing immediately on strike 1.
          const schedule = yield* schedules.create({
            sessionID,
            when: { type: "every", every: "1 minute" },
            if: {
              type: "code",
              code: `if (state === null) return { wake: false, state: { ok: true } }; return "not-a-check-result"`,
            },
            action: { type: "prompt", prompt: "Watch." },
          })
          yield* TestClock.adjust("1 minute")
          yield* schedules.tick
          expect(yield* schedules.get(schedule.id)).toMatchObject({
            status: "paused",
            lastOutcome: "failed",
            runCount: 1,
          })
          expect(yield* queueItem(Schedule.OccurrenceID.create(schedule.id, 60_000))).toMatchObject({
            payload: { text: expect.stringContaining("[Schedule paused after invalid check:") },
          })
        }),
    )

    it.effect("picks up a schedule created by another process sharing the DB while idle", () =>
      Effect.gen(function* () {
        const primary = yield* setup()
        const { db } = yield* Database.Service
        const runner = yield* Effect.forkChild(primary.run)
        // Let real SQLite work settle before advancing the idle loop's virtual timer.
        yield* TestClock.withLive(Effect.sleep("1 millis"))

        // Insert directly into SQLite (bypassing primary.create so primary's in-memory doorbell is never opened)
        // to simulate a short-lived `opencode serve` / `--standalone` writing a schedule and exiting.
        const now = yield* Clock.currentTimeMillis
        const externalID = Schedule.ID.create()
        yield* db
          .insert(ScheduleTable)
          .values({
            id: externalID,
            session_id: sessionID,
            name: "external",
            check: null,
            state: null,
            checks: 0,
            action: { type: "prompt", prompt: "Cross-process wake." },
            when: { type: "in", in: "10 seconds" },
            tz: "UTC",
            status: "active",
            next_due_at: now + 10_000,
            ends_at: null,
            remaining_runs: 1,
            time_created: now,
            time_updated: now,
          })
          .run()
          .pipe(Effect.orDie)

        // Bounded MAX_SLEEP (30s) wakes the idle loop, claims leadership, and fires the row.
        yield* TestClock.adjust("30 seconds")
        yield* primary.get(externalID).pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({ until: (value) => value.runCount === 1 }),
        )
        yield* Fiber.interrupt(runner)

        expect(yield* primary.get(externalID)).toMatchObject({
          status: "done",
          runCount: 1,
          lastOutcome: "fired",
        })
      }),
    )
  })
})
