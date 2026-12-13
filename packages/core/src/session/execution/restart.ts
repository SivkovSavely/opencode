export * as SessionRestart from "./restart.js"

import { setImmediate } from "node:timers/promises"
import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Semaphore } from "effect"
import { isReadonlyArrayNonEmpty } from "effect/Array"
import { and, asc, eq, inArray, sql } from "drizzle-orm"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { ID } from "@opencode/schema/shell"
import { Agent } from "../../agent.js"
import { BlobStore } from "../../blob-store.js"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { SessionHandoff } from "../handoff.js"
import { Environments } from "../../environments.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Flag } from "../../flag.js"
import { Instance } from "../../instance/service.js"
import { Job } from "../../job.js"
import { Permission } from "../../permission.js"
import { Plugin } from "../../plugin.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { CodeModeJob } from "../../codemode/job.js"
import { CodeModeRepl } from "../../codemode/repl.js"
import { CodeModeSnapshotFile } from "../../codemode/snapshot-file.js"
import { CodeModeSnapshots } from "../../codemode/snapshots.js"
import { Session } from "../../session.js"
import { SessionContext } from "../context.js"
import { Shell } from "../../shell.js"
import { ImageGenerateTool } from "../../tool/plugin/image-generate.js"
import { ShellTool } from "../../tool/plugin/shell.js"
import { VideoGenerateTool } from "../../tool/plugin/video-generate.js"
import { VideoGeneration } from "../../video-generation.js"
import { SessionBackground } from "../background.js"
import { SessionEvent } from "../event.js"
import { SessionExecution } from "../execution.js"
import { SessionExecutionTable } from "./sql.js"
import { SessionHistory } from "../history.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { SessionInboxTable, SessionPartTable } from "../sql.js"
import { ShellResult } from "../../shell/result.js"
import { Tool } from "../../tool.js"
import { ToolOutput } from "../../tool-output.js"
import { SubagentCompletion } from "../subagent-completion.js"
import { SubagentJob } from "../subagent-job.js"
import { SessionChild } from "../child.js"
import { SessionInbox } from "../inbox.js"
import { ManagedTask } from "../managed-task.js"
import { ManagedWorkspace } from "../../managed-workspace.js"

export interface Options {
  /**
   * @deprecated The durable crash recovery budget is fixed at three. Removed in the next minor.
   */
  readonly maxAttempts?: number
}

type Notices = Pick<Session.Interface, "synthetic">

/** The data an execute call saves: the run its snapshot and remote work are keyed by. */
const CodeModeRunData = Schema.Struct({ runID: Schema.String })

// Records an execute call whose Code Mode shells a boot sweep must not stop: its script job may resume and wait on
// the commands the call started. The sweep protects by call ID, because the job record carries only the run ID.
const protectCodeModeCall = (
  protectedCalls: Map<SessionSchema.ID, Set<string>>,
  sessionID: SessionSchema.ID,
  callID: string,
) => {
  const calls = protectedCalls.get(sessionID) ?? new Set<string>()
  calls.add(callID)
  protectedCalls.set(sessionID, calls)
}

export interface Interface {
  /**
   * Resumes Sessions whose execution claim was never released — turns orphaned
   * by a process that died without teardown, or interrupted by a graceful
   * shutdown (which preserves the claim on purpose). The claim is never
   * cleared here: only a terminal event releases it, so a death anywhere in
   * the resume path leaves the same orphaned claim for the next boot.
   */
  readonly resumeSuspendedSessions: Effect.Effect<void>
}

/**
 * Recovery for orphaned executions. Claims are written at turn start by
 * SessionExecution, so this sweep needs no cooperation from the previous
 * process: crash, SIGKILL, isolate eviction, and graceful restart all leave
 * the same durable signature.
 *
 * Recovery is at-least-once: local coordination prevents concurrent drains,
 * not repeated external side effects after a crash.
 *
 * Active owners require positive, comparable process-death evidence. A deliberately
 * parked execution permits handoff; unknown owners and legacy timestamps defer.
 * Startup installs preparation gates before this service is published. The managed
 * server and embedders then invoke the sweep without waiting for model responses.
 */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRestart") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const store = yield* SessionStore.Service
      const binding = yield* ManagedWorkspace.Policy
      const database = yield* Database.Service
      const bound = (id: Session.ID) =>
        store
          .get(id)
          .pipe(
            Effect.map(
              (session) =>
                !binding ||
                (!!session &&
                  session.location.directory === binding.directory &&
                  session.location.workspaceID === undefined),
            ),
            // Terminal outbox replay and deleted reports bypass normal execution admission.
            Effect.flatMap((allowed) => allowed
              ? SessionHandoff.held(id).pipe(Effect.provideService(Database.Service, database), Effect.map((held) => !held))
              : Effect.succeed(false)),
          )
      const execution = yield* SessionExecution.Service
      const scope = yield* Effect.scope
      const setup = yield* Semaphore.make(2)
      const notifications = yield* Semaphore.make(2)
      const claims = yield* Semaphore.make(1)
      let next = 0
      // Serialize only through the durable claim. Keep a setup slot through Location
      // creation and preparation (or failed-start cleanup), never through model work.
      const launch = <A, E>(run: (startup: SessionExecution.Startup) => Effect.Effect<A, E>) =>
        setup.withPermit(Effect.gen(function* () {
          const claimed = yield* Deferred.make<boolean>()
          const prepared = yield* Deferred.make<void>()
          // The first preparation returns launch's permit. Each foreground unwind
          // takes a fresh slot until its next preparation or terminal cleanup.
          let resumed = false
          const release = Effect.uninterruptible(Effect.gen(function* () {
            if (!resumed) return
            resumed = false
            yield* setup.release(1)
          }))
          const startup: SessionExecution.Startup = {
            claimed,
            prepared: Deferred.succeed(prepared, undefined).pipe(Effect.andThen(release)),
            resume: Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
              if (resumed || !(yield* Deferred.isDone(prepared))) return
              yield* restore(setup.take(1))
              resumed = true
            })),
          }
          const fiber = yield* claims.withPermit(Effect.gen(function* () {
            const delay = next - (yield* Clock.currentTimeMillis)
            if (delay > 0) yield* Effect.sleep(delay)
            const fiber = yield* run(startup).pipe(
              Effect.ensuring(release),
              Effect.ensuring(Deferred.succeed(claimed, false)),
              Effect.forkIn(scope),
            )
            if (yield* Deferred.await(claimed)) next = (yield* Clock.currentTimeMillis) + 2000
            return fiber
          }))
          yield* Effect.raceFirst(Deferred.await(prepared), Fiber.await(fiber))
          return fiber
        }))
      const trace = execution.startupTrace
      const unchanged = <A>(value: A) => value
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const instances = yield* Instance.Service
      const snapshots = yield* CodeModeSnapshots.Service
      const repl = yield* CodeModeRepl.Service
      const db = database.db
      // The boot-only Code Mode cleanup depends on data and retained shells that only full_codemode writes.
      const fullCodemode = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const session = yield* store.get(sessionID)
        if (!session) return false
        return yield* Flag.enabled("full_codemode").pipe(
          instances.provide(session),
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(false)),
        )
      })
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      const children = yield* SessionChild.make(db, store, bus)
      if (options?.maxAttempts !== undefined && options.maxAttempts !== 3)
        yield* Effect.logWarning("SessionRestart.maxAttempts is deprecated; the durable crash budget is fixed at three")
      // Install per-Session gates before this startup service is published to callers.
      yield* execution.prepareRecovery.pipe(trace?.track("gates") ?? unchanged)

      const restartMessage = (background: Job.Background, recovery: Exclude<Job.Recovery, { kind: "subagent" }>) => {
        if (recovery.kind === "codemode") return CodeModeJob.notice(background)
        const state = background.status === "running" ? "cancelled" : background.status
        if (recovery.kind === "shell") {
          const text =
            background.status === "running"
              ? "Command cancelled because the server restarted"
              : state === "completed"
                ? (background.output ?? "Command completed")
                : state === "error"
                  ? (background.error ?? "Command failed")
                  : "Command cancelled"
          return {
            description: recovery.command,
            ...ShellResult.notification({
              jobID: background.id,
              shellID: recovery.shellID,
              command: recovery.command,
              state,
              text,
            }),
          }
        }
        if (recovery.kind === "video") {
          const body =
            background.status === "running"
              ? `Video request for ${recovery.path} couldn't be saved after the server restarted: its project folder no longer exists.`
              : state === "completed"
                ? (background.output ?? `Video request finished. Saved video: ${recovery.path}.`)
                : state === "error"
                  ? (background.error ?? `Video request failed for ${recovery.path}.`)
                  : `Video request for ${recovery.path} was cancelled.`
          return {
            description: "Video generation",
            text: VideoGenerateTool.notice({ id: background.id, state, body }),
            metadata: { source: VideoGenerateTool.name, jobID: background.id, state, path: recovery.path },
          }
        }
        const body =
          background.status === "running"
            ? `Image request for ${recovery.path} was cancelled because the server restarted.`
            : state === "completed"
              ? (background.output ?? `Image request finished. Saved image: ${recovery.path} (${recovery.model}).`)
              : state === "error"
                ? (background.error ?? `Image request failed for ${recovery.path}.`)
                : `Image request for ${recovery.path} was cancelled.`
        return {
          description: "Image generation",
          text: ImageGenerateTool.notice({ id: background.id, state, body }),
          metadata: {
            source: "generate_image",
            jobID: background.id,
            state,
            path: recovery.path,
          },
        }
      }

      const recoverToolJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Exclude<Job.Recovery, { kind: "subagent" }>,
        retainReceipt: boolean,
        /** A Code Mode interruption notice wakes its idle owner, which has no execution left to report it. */
        notice?: { readonly notices: Notices; readonly resume: boolean },
      ) {
        const delivered = yield* (notice?.notices ?? sessions)
          .synthetic({
            id: background.notificationID,
            sessionID: recovery.sessionID,
            ...restartMessage(background, recovery),
            // Restart notices must not revive idle owners of long-lived background tools.
            // Interrupted executions resume separately after their notices are admitted.
            resume: notice?.resume ?? false,
          })
          .pipe(
            Effect.as(true),
            // The owner may be deleted after the pending row was read; the notice is owed
            // to nobody, so acknowledge the row instead of failing the whole sweep.
            Effect.catchTag("Session.NotFoundError", () => Effect.succeed(true)),
            // Retain the owner's row: the conflict proves another item already owns the ID,
            // so deleting it would lose the notice without admitting anything.
            Effect.catchTag("Session.SyntheticConflictError", (error) =>
              Effect.logWarning("Failed to admit recovered tool notification due to ID conflict", {
                notificationID: background.notificationID,
                sessionID: recovery.sessionID,
                error,
              }).pipe(Effect.as(false)),
            ),
            Effect.catchTag("RuntimeDrainingError", () => Effect.succeed(false)),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Unexpected failure delivering recovered tool notification", {
                    notificationID: background.notificationID,
                    sessionID: recovery.sessionID,
                    cause,
                  }).pipe(Effect.as(false)),
            ),
          )
        if (!delivered) return
        if (retainReceipt) return background.notificationID
        yield* jobs.completeBackground(background.notificationID)
        return notice ? background.notificationID : undefined
      })

      // The video service keeps polling a running video itself, here or in another server, so the tool's wait, copy and
      // notice just continue. Without the session's Location it is reported as lost.
      const recoverVideoJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "video" }>,
        notices: Notices,
        retainReceipt: boolean,
      ) {
        if (background.status !== "running") return yield* recoverToolJob(background, recovery, retainReceipt)
        const session = yield* store.get(recovery.sessionID)
        if (!session) return yield* recoverToolJob(background, recovery, retainReceipt)
        const optional = <I, S>(service: Context.Service<I, S>) =>
          Effect.map(Effect.serviceOption(service), Option.getOrUndefined)
        const services = yield* Effect.all([
          optional(VideoGeneration.Service),
          optional(BlobStore.Service),
          optional(Environment.Service),
          optional(Environments.Service),
          optional(FileAccess.Service),
          optional(Permission.Service),
        ]).pipe(
          instances.provide(session),
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.undefined),
        )
        if (!services) return yield* recoverToolJob(background, recovery, retainReceipt)
        const [videos, blobs, environment, environments, access, permission] = services
        if (!videos || !blobs || !environment) return yield* recoverToolJob(background, recovery, retainReceipt)
        const trackBase = {
          jobs,
          sessions: notices,
          videos,
          blobs,
          scope,
          notificationID: background.notificationID,
          sessionID: recovery.sessionID,
          videoID: recovery.videoID,
          path: recovery.path,
        }
        if (!recovery.target) return yield* VideoGenerateTool.track({ ...trackBase, files: environment.files })
        if (!environments || !access || !permission) return yield* recoverToolJob(background, recovery, retainReceipt)
        const target = recovery.target
        const environmentOf = (id: Environment.ID) =>
          id === environment.id ? Effect.succeed(environment) : environments.get(id)
        const targetEnvironment = yield* environmentOf(target.base.environment.id)
        const cwd = target.cwd
          ? { absolute: target.cwd.absolute, environment: yield* environmentOf(target.cwd.environment.id) }
          : undefined
        const resume = VideoGenerateTool.track({
          ...trackBase,
          files: targetEnvironment.files,
          authorization: {
            access,
            permission,
            context: {
              sessionID: recovery.sessionID,
              agent: target.agent ?? session.agent ?? Agent.defaultID,
              messageID: target.messageID,
              id: target.callID,
            },
            base: target.base,
            authorizedExternal: new Set(target.authorizedExternal),
          },
        })
        yield* cwd ? Effect.provideService(resume, Environment.CurrentWorkingDirectory, cwd) : resume
      })

      // With full_codemode every execute call is a job, and its run ID is the job's ID, so a planned handoff leaves a
      // snapshot the next server can wait on again. Without a usable snapshot the job is reported as interrupted.
      type CodeModeCall = {
        readonly messageID: SessionMessage.ID
        readonly callID: string
        readonly executed: boolean
        readonly running: boolean
        readonly runID: string
        /** The input the call ran with, which its after hook reports when a resumed run settles. */
        readonly input: Record<string, unknown>
      }

      /**
       * A script this boot can resume, collected before its job starts. Recovery settles every other saved run first, so
       * an `agent()` child is classified before the resumed script waits on it.
       */
      type ResumableCodeModeScript = {
        readonly sessionID: SessionSchema.ID
        /** The execute call the script runs, whose started commands the shell sweep must spare. */
        readonly callID: string
        readonly background: Job.Background
        readonly execute: Effect.Effect<Tool.NormalizedResult, Tool.Error>
        readonly output: ToolOutput.Interface
        readonly worker: boolean
        readonly closed: Effect.Effect<boolean>
        readonly started: Effect.Effect<void>
      }

      // One execute call, running or (after a resume) completed with its job's ID.
      const codeModeCall = (messageID: SessionMessage.ID, part: SessionMessage.AssistantContent) => {
        if (part.type !== "tool" || part.name !== "execute") return undefined
        if (part.state.status === "running") {
          const data = Option.getOrUndefined(Schema.decodeUnknownOption(CodeModeRunData)(part.state.data))
          return data === undefined
            ? undefined
            : {
                messageID,
                callID: part.id,
                executed: part.executed === true,
                running: true,
                runID: data.runID,
                input: part.state.input,
              }
        }
        if (part.state.status !== "completed") return undefined
        const jobID = part.state.metadata?.jobID
        return typeof jobID === "string"
          ? {
              messageID,
              callID: part.id,
              executed: part.executed === true,
              running: false,
              runID: jobID,
              input: part.state.input,
            }
          : undefined
      }

      // The execute calls in a session's messages, running or (after a resume) completed with their job's ID.
      const codeModeCalls = (messages: ReadonlyArray<SessionMessage.Info>) =>
        messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) => {
                const call = codeModeCall(message.id, part)
                return call === undefined ? [] : [call]
              })
            : [],
        )

      // `load` reads from the latest completed compaction, so a call can fall out of view while its job keeps running.
      // Find the saved part by the run ID that keys its snapshot instead.
      const codeModeCallForRun = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, runID: string) {
        const row = yield* db
          .select()
          .from(SessionPartTable)
          .where(
            and(
              eq(SessionPartTable.session_id, sessionID),
              eq(SessionPartTable.type, "tool"),
              sql`(json_extract(${SessionPartTable.data}, '$.state.data.runID') = ${runID} or json_extract(${SessionPartTable.data}, '$.state.metadata.jobID') = ${runID})`,
            ),
          )
          .orderBy(asc(SessionPartTable.ordinal))
          .get()
          .pipe(Effect.orDie)
        if (!row) return undefined
        const part = Option.getOrUndefined(Schema.decodeUnknownOption(SessionMessage.AssistantContent)(row.data))
        return part === undefined ? undefined : codeModeCall(row.message_id, part)
      })

      // Builds the session's execute tool the way a turn does and asks it to wait on the call's saved run. Flag off and
      // an unavailable Location are distinct: the first is today's restart, the second is a run whose session cannot
      // be reached at all and whose interruption must still be reported.
      type ResumedCodeMode = {
        readonly _tag: "Resumed"
        readonly execute: Effect.Effect<Tool.NormalizedResult, Tool.Error>
        readonly output: ToolOutput.Interface
      }
      const resumeCodeModeCall = (
        session: SessionSchema.Info,
        call: CodeModeCall,
      ): Effect.Effect<ResumedCodeMode | { readonly _tag: "FlagOff" } | { readonly _tag: "Unavailable" }> =>
        Effect.gen(function* () {
          if (!(yield* Flag.enabled("full_codemode"))) return { _tag: "FlagOff" } as const
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const context = yield* SessionContext.Service
          const selection = yield* context.select(session.id)
          const resume = selection.tools.resume
          if (resume === undefined) return { _tag: "Unavailable" } as const
          const output = yield* Effect.serviceOption(ToolOutput.Service)
          if (Option.isNone(output)) return { _tag: "Unavailable" } as const
          const waiting = yield* resume({
            sessionID: session.id,
            agent: selection.agent.id,
            messageID: call.messageID,
            callID: Tool.CallID.make(call.callID),
            runID: call.runID,
            input: call.input,
          })
          if (Option.isNone(waiting)) return { _tag: "Unavailable" } as const
          return {
            _tag: "Resumed",
            // The job outlives this call's instance selection, so it holds the Location's lease itself.
            execute: instances
              .provide(session)(waiting.value)
              .pipe(Effect.mapError((error) => new Tool.Error({ message: error.message }))),
            output: output.value,
          } as const
        }).pipe(
          instances.provide(session),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.logDebug("Code Mode run cannot resume from its session", {
                  sessionID: session.id,
                  runID: call.runID,
                  cause,
                }).pipe(Effect.as({ _tag: "Unavailable" as const })),
          ),
        )

      // Discards a saved run the sweep refuses to resume, through the execute tool's cancel phase, which stops the work
      // its calls had running before removing its snapshot. The registry, not a request's filtered inventory, finds
      // the saved tools, so a discarded run still stops its shell with full_codemode off or execute hidden.
      const discardCodeModeRun = Effect.fnUntraced(function* (
        session: SessionSchema.Info | undefined,
        sessionID: SessionSchema.ID,
        runID: string,
        call?: CodeModeCall,
      ) {
        // The cancel runs under the call's own ID when its part is known; otherwise under a fresh ID, since the saved
        // run records its own call inside the snapshot.
        const messageID = call?.messageID ?? SessionMessage.ID.create()
        const callID = Tool.CallID.make(call?.callID ?? runID)
        if (session) {
          const discarded = yield* Effect.gen(function* () {
            // Cold-boot Locations activate plugins asynchronously; wait so a plugin's durable tool is registered.
            const plugins = yield* Plugin.Service
            yield* plugins.awaitActivation
            const tools = yield* Tool.Service
            yield* tools.discard({
              sessionID,
              agent: session.agent ?? Agent.defaultID,
              messageID,
              callID,
              runID,
            })
          }).pipe(instances.provide(session), Effect.exit)
          if (Exit.isSuccess(discarded)) return
          if (Cause.hasInterruptsOnly(discarded.cause))
            return yield* Effect.failCause(discarded.cause as Cause.Cause<never>)
          yield* Effect.logDebug("Failed to discard a Code Mode run through its tools", {
            sessionID,
            runID,
            cause: discarded.cause,
          })
        }
        // The session or its Location services are gone: the snapshot store is global, so remove the run's file itself
        // once its header proves it belongs to this run and session.
        const saved = yield* snapshots.read(runID)
        if (Option.isNone(saved)) return
        if (saved.value.header.runID !== runID || saved.value.header.sessionID !== sessionID) return
        yield* snapshots.remove(runID)
      })

      const backgrounded = (sessionID: SessionSchema.ID, call: CodeModeCall, jobID: string) =>
        call.running
          ? bus.publish(SessionEvent.Tool.Success, {
              sessionID,
              assistantMessageID: call.messageID,
              id: call.callID,
              content: [{ type: "text", text: CodeModeJob.backgrounded(jobID) }],
              metadata: { jobID },
              executed: call.executed,
            })
          : Effect.void

      // Settles a running execute part whose run no boot will wait on again, so it cannot report a second time.
      const failCodeModeCall = (sessionID: SessionSchema.ID, call: CodeModeCall) =>
        bus.publish(SessionEvent.Tool.Failed, {
          sessionID,
          assistantMessageID: call.messageID,
          id: call.callID,
          error: { type: "aborted", message: "Interrupted by server restart." },
          executed: call.executed,
        })

      // A resumed job's session was marked closed while no worker was open here. The in-process handle set is empty at
      // boot, so ask the persisted marker instead.
      const closedWorker = (sessionID: SessionSchema.ID) =>
        Effect.map(
          store.get(sessionID),
          (session) => session === undefined || CodeModeAgents.isClosedWorker(session.id, session.metadata),
        )

      // A resumed script, with the call it runs so the shell sweep knows which started commands it still waits on.
      const makeResumable = (input: {
        readonly session: SessionSchema.Info
        readonly sessionID: SessionSchema.ID
        readonly background: Job.Background
        readonly call: CodeModeCall
        readonly resumed: ResumedCodeMode
      }): ResumableCodeModeScript => ({
        sessionID: input.sessionID,
        callID: input.call.callID,
        background: input.background,
        execute: input.resumed.execute,
        output: input.resumed.output,
        worker: CodeModeAgents.isWorkerSession(input.session),
        closed: closedWorker(input.sessionID),
        started: backgrounded(input.sessionID, input.call, input.background.id),
      })

      // A job this boot refuses: discard its run, replay its settled report, and settle its running part once so a
      // later boot cannot report it again. The call is recorded as settled, so the shell sweep stops the commands it
      // started instead of sparing them for a job that will never wait on them.
      const failJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "codemode" }>,
        session: SessionSchema.Info | undefined,
        call: CodeModeCall | undefined,
        settled: Set<string>,
        notices: Notices,
        retain?: (id: SessionMessage.ID) => void,
      ) {
        yield* discardCodeModeRun(session, recovery.sessionID, background.id, call)
        // A running job this boot cannot resume has no execution left to report it, so its interruption notice wakes
        // an idle non-worker like the job's own delivery would. A worker is never revived, and with the flag off the
        // notice stays admit-only for every background tool.
        const resume =
          !retain &&
          background.status === "running" &&
          session !== undefined &&
          !CodeModeAgents.isWorkerSession(session) &&
          (yield* fullCodemode(session.id))
        // A suspended owner already has an isolated drain. Keep the outbox until that
        // drain promotes this exact receipt, including terminal caller cancellations.
        const delivered = yield* recoverToolJob(background, recovery, !!retain, { notices, resume })
        if (delivered) retain?.(delivered)
        if (call === undefined) return
        settled.add(call.callID)
        if (delivered && call.running) yield* failCodeModeCall(recovery.sessionID, call)
      })

      const recoverCodeModeJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "codemode" }>,
        settled: Set<string>,
        notices: Notices,
        retain?: (id: SessionMessage.ID) => void,
      ): Effect.fn.Return<ResumableCodeModeScript | undefined> {
        // This process already resumed the job; its watcher owns the notice. A settled in-memory entry whose notice
        // failed on an earlier sweep is still replayed.
        if ((yield* jobs.get(background.id))?.status === "running") return
        const session = yield* store.get(recovery.sessionID)
        if (!session) {
          yield* failJob(background, recovery, undefined, undefined, settled, notices)
          return
        }
        // Only a caller cancellation persists a cancelled row; a handoff leaves the row running (or writes none) so
        // its snapshot can be resumed. Any row that isn't running, or a call that can't be found or resumed, is
        // reported interrupted and its snapshot discarded through the execute cancel.
        // The indexed lookup finds a compacted part too, without loading the whole session for every job.
        const found =
          (yield* codeModeCallForRun(recovery.sessionID, background.id)) ??
          (yield* SessionHistory.load(db, recovery.sessionID, "latest").pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<SessionMessage.Info>),
            Effect.map((messages) =>
              codeModeCalls(messages)
                .filter((item) => item.runID === background.id)
                .at(-1),
            ),
          ))
        // Settle the part with the notice, so a second crash before the turn resumes cannot report it again.
        if (background.status !== "running" || found === undefined) {
          yield* failJob(background, recovery, session, found, settled, notices, retain)
          return
        }
        const resumed = yield* resumeCodeModeCall(session, found)
        if (resumed._tag !== "Resumed") {
          yield* failJob(background, recovery, session, found, settled, notices, retain)
          return
        }
        return makeResumable({ session, sessionID: recovery.sessionID, background, call: found, resumed })
      })

      // Reports a script this boot will not resume and settles its running call as interrupted. The notice ID is the
      // run's own, so a later boot that still sees the part cannot admit a second one. A worker's owner waits on its
      // result, so its notice stays admit-only instead of waking a worker nobody asked for.
      const settleInterruptedCodeModeCall = Effect.fnUntraced(function* (input: {
        readonly sessionID: SessionSchema.ID
        readonly call: CodeModeCall
        readonly notices: Notices
        readonly resume: boolean
      }): Effect.fn.Return<boolean> {
        const delivered = yield* input.notices
          .synthetic({
            id: CodeModeJob.noticeID(input.call.runID),
            sessionID: input.sessionID,
            ...CodeModeJob.notice({ id: input.call.runID, status: "running" }),
            resume: input.resume,
          })
          .pipe(
            Effect.as(true),
            // A deleted session has nobody left to tell.
            Effect.catchTag("Session.NotFoundError", () => Effect.succeed(true)),
            // Another item owns the ID. This boot cannot tell the session, so the part is settled to stop it
            // repeating on the next one.
            Effect.catchTag("Session.SyntheticConflictError", () => Effect.succeed(true)),
            Effect.catchTag("RuntimeDrainingError", () => Effect.succeed(false)),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("failed to deliver a Code Mode interruption notice", {
                    sessionID: input.sessionID,
                    runID: input.call.runID,
                    cause,
                  }).pipe(Effect.as(false)),
            ),
          )
        // A failed notice leaves the running part for the next boot to retry.
        if (!delivered) return false
        yield* failCodeModeCall(input.sessionID, input.call)
        return true
      })

      // A handoff's suspend can end the foreground job before its row is written, leaving only the call's saved data.
      // Resume that call as a new job with the run's ID, or report it interrupted when no snapshot survives.
      const recoverCodeModeCalls = Effect.fnUntraced(function* (
        sessionID: SessionSchema.ID,
        notices: Notices,
        pending: ReadonlySet<string>,
      ): Effect.fn.Return<ReadonlyArray<ResumableCodeModeScript>, never> {
        const session = yield* store.get(sessionID)
        if (!session) return []
        const messages = yield* SessionHistory.incompleteAssistants(db, sessionID).pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<SessionMessage.Info>),
        )
        // A turn can run several execute calls at once; each running call is a script to resume or report.
        const calls = [
          ...new Map(
            codeModeCalls(messages)
              .filter((item) => item.running && !pending.has(item.runID))
              .map((item) => [item.runID, item]),
          ).values(),
        ]
        if (calls.length === 0) return []
        const resumable: ResumableCodeModeScript[] = []
        yield* Effect.forEach(
          calls,
          (call) =>
            Effect.gen(function* () {
              if ((yield* jobs.get(call.runID))?.status === "running") return
              const resumed = yield* resumeCodeModeCall(session, call)
              // The flag off is a restart that doesn't resume Code Mode; discard the saved run so a later wait can't
              // pick it up. No notice: without the flag, restart behaviour is today's.
              if (resumed._tag === "FlagOff") return yield* discardCodeModeRun(session, sessionID, call.runID, call)
              if (resumed._tag === "Unavailable") {
                // Every snapshot this boot can't resume is discarded through the execute cancel.
                yield* discardCodeModeRun(session, sessionID, call.runID, call)
                yield* settleInterruptedCodeModeCall({
                  sessionID,
                  call,
                  notices,
                  resume: !CodeModeAgents.isWorkerSession(session),
                })
                return
              }
              resumable.push(
                makeResumable({
                  session,
                  sessionID,
                  background: {
                    id: call.runID,
                    notificationID: SessionMessage.ID.create(),
                    recovery: { kind: "codemode", sessionID, jobID: call.runID },
                    status: "running",
                  },
                  call,
                  resumed,
                }),
              )
            }),
          { discard: true },
        )
        return resumable
      })

      // The Shell of a session's Location, booted so it takes back the commands the daemon still runs for it.
      const shellOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const session = yield* store.get(sessionID)
        if (!session) return undefined
        return yield* Effect.serviceOption(Shell.Service).pipe(
          instances.provide(session),
          Effect.map(Option.getOrUndefined),
          // The session's directory is gone: its commands are reported like any lost background work.
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(undefined)),
        )
      })

      // A command whose call cannot resume is stopped and released, so the daemon may forget its retained shell.
      const stopAndReleaseShell = (shell: Shell.Interface, id: ID) =>
        shell.stop(id, "killed").pipe(Effect.ignore, Effect.andThen(shell.release(id).pipe(Effect.ignore)))

      // A command a dead worker left is always stopped. Only full_codemode retains shells, so releasing one is Code
      // Mode's cleanup; a flag-off boot stops the command exactly as it did before retention existed.
      const stopDeadWorkerShell = (sessionID: SessionSchema.ID, shell: Shell.Interface, id: ID) =>
        Effect.gen(function* () {
          yield* shell.stop(id, "killed").pipe(Effect.ignore)
          if (yield* fullCodemode(sessionID)) yield* shell.release(id).pipe(Effect.ignore)
        })

      // Running commands a Code Mode script started record the execute call as `metadata.callID`. When that call will
      // not resume — its session is a dead worker, this boot refused its job, or its part is no longer running — nobody
      // waits on the command: stop it and release the retained shell. A running part whose job may still resume keeps
      // it, and a plain shell call records its own ID rather than an execute call's, so it is left to shell recovery.
      const settleCodeModeShells = Effect.fnUntraced(function* (input: {
        readonly sessionID: SessionSchema.ID
        /** The session is a dead worker: none of its calls can resume. */
        readonly dead?: boolean
        /**
         * Execute call IDs whose script job may still resume and wait on the commands it started. Only that call's
         * shells are spared; a shell another call started is settled as before.
         */
        readonly protected?: ReadonlySet<string>
        /**
         * Execute call IDs whose job this boot could not resume. Their part may still read as running, but nothing
         * will wait on it again, so its shells are stopped instead of spared.
         */
        readonly settled?: ReadonlySet<string>
      }) {
        if (!(yield* fullCodemode(input.sessionID))) return
        const shell = yield* shellOf(input.sessionID)
        if (!shell) return
        const running = (yield* shell.list()).flatMap((info) =>
          Schema.is(Schema.String)(info.metadata.callID) && info.metadata.sessionID === input.sessionID
            ? [{ id: info.id, callID: info.metadata.callID }]
            : [],
        )
        if (running.length === 0) return
        const parts = yield* db
          .select({ callID: SessionPartTable.call_id, data: SessionPartTable.data })
          .from(SessionPartTable)
          .where(
            and(
              eq(SessionPartTable.session_id, input.sessionID),
              eq(SessionPartTable.type, "tool"),
              inArray(
                SessionPartTable.call_id,
                running.map((item) => item.callID),
              ),
            ),
          )
          .all()
          .pipe(Effect.orDie)
        const calls = new Map(
          parts.flatMap((row) =>
            row.callID !== null && row.data.type === "tool" && row.data.name === "execute"
              ? [[row.callID, row.data.state.status] as const]
              : [],
          ),
        )
        yield* Effect.forEach(
          running,
          (item) => {
            const status = calls.get(item.callID)
            // A script job that may resume still waits on the command, so its call's shells stay retained.
            if (input.dead !== true && input.protected?.has(item.callID) === true) return Effect.void
            // A plain shell call records its own ID here, and no execute part has that ID, so a direct call is
            // skipped and shell recovery reattaches or settles it. A Code Mode command whose execute part is missing
            // (dropped or compacted away) is skipped for the same reason: without that part the sweep cannot tell it
            // apart from a plain shell call.
            if (status === undefined) return Effect.void
            // A running part may still be resumed and wait on the command, unless this boot has already refused
            // its job. A dead worker never resumes.
            if (!input.dead && status === "running" && input.settled?.has(item.callID) !== true) return Effect.void
            return stopAndReleaseShell(shell, item.id)
          },
          { discard: true },
        )
      })

      // A shell job the previous server left running is watched again if its command is still known (running or
      // finished during the restart); otherwise it is reported as lost.
      const recoverShellJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "shell" }>,
        notices: Notices,
        reattached: Set<string>,
        retainReceipt: boolean,
      ) {
        const shell = background.status === "running" ? yield* shellOf(recovery.sessionID) : undefined
        const info =
          shell && Schema.is(ID)(recovery.shellID)
            ? yield* shell.get(recovery.shellID).pipe(Effect.option)
            : Option.none()
        if (!shell || Option.isNone(info)) return yield* recoverToolJob(background, recovery, retainReceipt)
        reattached.add(info.value.id)
        yield* ShellTool.reattach({
          shell,
          jobs,
          sessions: notices,
          sessionID: recovery.sessionID,
          info: info.value,
          notificationID: background.notificationID,
        })
      })

      // A server that stopped (shut down or killed) during a foreground shell call leaves the call unsettled, its
      // command still running in the daemon. Settle the call as moved to the background and watch the command.
      const settleBackgroundedCalls = Effect.fnUntraced(function* (
        sessionID: SessionSchema.ID,
        messages: ReadonlyArray<SessionMessage.Info>,
        notices: Notices,
        reattached: ReadonlySet<string>,
        guard: Effect.Effect<void>,
      ) {
        const calls = messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) =>
                part.type === "tool" && part.name === ShellTool.name && part.state.status === "running"
                  ? [{ assistantMessageID: message.id, part }]
                  : [],
              )
            : [],
        )
        if (calls.length === 0) return
        const shell = yield* shellOf(sessionID)
        if (!shell) return
        yield* Effect.forEach(
          calls,
          Effect.fnUntraced(function* (call) {
            const info = yield* shell.byToolCall({
              sessionID,
              assistantMessageID: call.assistantMessageID,
              callID: call.part.id,
            })
            if (!info) return
            const result = ShellTool.backgroundToolResult(info)
            if (!isReadonlyArrayNonEmpty(result.content)) return
            yield* bus.publish(
              SessionEvent.Tool.Success,
              {
                sessionID,
                assistantMessageID: call.assistantMessageID,
                id: call.part.id,
                content: result.content,
                metadata: result.metadata,
                executed: call.part.executed === true,
              },
              { commit: () => guard },
            )
            // Backgrounded but stopped before the call was settled: its job row was already reattached (and, for a
            // command that already finished, may even be done).
            if (reattached.has(info.id)) return
            yield* ShellTool.reattach({ shell, jobs, sessions: notices, sessionID, info })
          }),
          { discard: true },
        )
      })

      // Ends the work a dead worker left: its saved execute runs and Code Mode shells. Runs after recovery, so a script
      // this boot took over has already protected the work it still owns.
      const cleanupDeadWorker = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const messages = yield* SessionHistory.incompleteAssistants(db, sessionID).pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<SessionMessage.Info>),
        )
        const calls = messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) =>
                part.type === "tool" && part.name === ShellTool.name && part.state.status === "running"
                  ? [{ assistantMessageID: message.id, part }]
                  : [],
              )
            : [],
        )
        const session = yield* store.get(sessionID)
        // A call whose script this boot cannot resume is discarded through the execute cancel, which stops the work
        // its calls had running, and its part fails without a notice: the session stays asleep.
        for (const call of codeModeCalls(messages).filter((call) => call.running)) {
          yield* discardCodeModeRun(session, sessionID, call.runID, call)
          yield* failCodeModeCall(sessionID, call)
        }
        const shell = calls.length > 0 ? yield* shellOf(sessionID) : undefined
        if (shell) {
          yield* Effect.forEach(
            calls,
            (call) =>
              shell
                .byToolCall({ sessionID, assistantMessageID: call.assistantMessageID, callID: call.part.id })
                .pipe(Effect.flatMap((info) => (info ? stopDeadWorkerShell(sessionID, shell, info.id) : Effect.void))),
            { discard: true },
          )
        }
        yield* settleCodeModeShells({ sessionID, dead: true })
      })

      const deliverSubagentSafe = Effect.fnUntraced(function* (
        notices: Notices,
        notificationID: Job.Background["notificationID"],
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        result: Pick<Job.Background, "status" | "output" | "error">,
      ) {
        yield* SubagentCompletion.deliver(notices, jobs, {
          ...result,
          recovery,
          notificationID,
        }).pipe(
          // A deleted parent owes nothing to the report; clear its row.
          Effect.catchTag("Session.NotFoundError", () => jobs.completeBackground(notificationID)),
          // Retain the outbox row for the next boot: the notification ID is
          // already owned by another item, so deleting it would lose the report.
          Effect.catchTag("Session.SyntheticConflictError", (error) =>
            Effect.logWarning("Failed to admit recovered subagent notification due to ID conflict", {
              notificationID,
              parentSessionID: recovery.parentSessionID,
              childSessionID: recovery.childSessionID,
              error,
            }),
          ),
          Effect.catchTag("RuntimeDrainingError", () => Effect.void),
          // One bad row must never abort the sweep for other Sessions. A deleted parent
          // is acknowledged; any other failure keeps the row for the next boot.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : store.get(recovery.parentSessionID).pipe(
                  Effect.flatMap((parent) =>
                    parent === undefined
                      ? jobs.completeBackground(notificationID)
                      : Effect.logWarning("Unexpected failure delivering recovered subagent notification", {
                          notificationID,
                          parentSessionID: recovery.parentSessionID,
                          childSessionID: recovery.childSessionID,
                          cause,
                        }),
                  ),
                ),
          ),
        )
      })

      const recoverSubagent = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        notices: Notices,
        repair: NonNullable<Parameters<SessionExecution.Interface["recoverChild"]>[1]>,
        admitted: (link: SessionChild.Link) => Effect.Effect<void>,
      ) {
        if (yield* ManagedTask.read(db, recovery.childSessionID)) return
        // Native terminal outbox rows carry the settlement snapshot. This is report replay,
        // not permission to resume a legacy child with no current-prompt link.
        if (!recovery.promptID && background.status !== "running") {
          const recorded = yield* SessionInbox.find(db, background.notificationID)
          const delivered = yield* store.message(background.notificationID)
          if (delivered?.sessionID === recovery.parentSessionID && delivered.message.type === "synthetic") {
            yield* jobs.completeBackground(background.notificationID)
            return
          }
          const child = yield* store.get(recovery.childSessionID)
          if (recovery.outstanding !== undefined && child?.parentID === recovery.parentSessionID) {
            yield* deliverSubagentSafe(notices, background.notificationID, recovery, background)
            return
          }
          if (recorded && (recorded.sessionID !== recovery.parentSessionID || recorded.type !== "synthetic")) {
            yield* Effect.logWarning("Failed to admit recovered subagent notification due to ID conflict", {
              notificationID: background.notificationID,
            })
          }
        }
        const link = recovery.promptID ? yield* children.read(recovery.promptID) : undefined
        if (
          !link ||
          !children.matches(link, recovery) ||
          link.notification_id !== background.notificationID ||
          !(yield* background.status === "cancelled" ? children.isCurrentPrompt(link) : children.validate(link))
        ) {
          yield* Effect.logWarning("Background child has no verified current-prompt linkage; pending evidence retained")
          return
        }
        yield* children.promote(link.prompt_id)

        const notify = Effect.fnUntraced(function* (terminal: Pick<Job.Info, "status">) {
          const outstanding =
            recovery.outstanding ??
            (yield* SessionBackground.outstanding(jobs, store, link.child_id, yield* execution.active))
          yield* SubagentCompletion.deliverLinked(
            children,
            execution,
            sessions,
            jobs,
            link,
            terminal,
            outstanding,
            admitted(link),
            notifications,
          ).pipe(Effect.ignoreCause({ log: "Warn", message: "Failed to admit recovered linked subagent notification" }))
        })

        if (background.status === "cancelled" || (yield* children.result(link))) {
          yield* notify(background).pipe(Effect.forkIn(scope))
          return
        }
        if (yield* execution.isActive(recovery.childSessionID)) return

        yield* jobs.start({
          id: background.id,
          type: "subagent",
          title: recovery.description,
          notificationID: background.notificationID,
          recovery,
          background: true,
          cancel: Effect.gen(function* () {
            if (yield* children.isCurrentPrompt(link)) yield* execution.interrupt(link.child_id)
          }),
          run: launch((startup) => execution.recoverChild(link.prompt_id, repair, startup)).pipe(
            Effect.flatMap(Fiber.join),
            Effect.flatMap((recovered) => (recovered ? children.result(link) : Effect.succeed(undefined))),
            Effect.flatMap((result) =>
              result?.status === "completed"
                ? Effect.succeed(result.output)
                : Effect.die(new Error(result?.error ?? "Current child result could not be verified")),
            ),
          ),
        })
        yield* jobs.wait({ id: background.id }).pipe(
          Effect.flatMap((result) => (result.info ? notify(result.info) : Effect.void)),
          Effect.forkIn(scope),
        )
      })

      return Service.of({
        resumeSuspendedSessions: Effect.gen(function* () {
          let scanned = 0
          const cooperate = Effect.suspend(() => ++scanned % 32 === 0 ? Effect.promise(() => setImmediate()) : Effect.void)
          const active = yield* execution.active
          const allPending = yield* jobs.pendingBackground.pipe(trace?.scan("jobs") ?? unchanged)
          const roots = yield* execution.prepareRecovery.pipe(trace?.scan("roots") ?? unchanged)
          const recoverableChildren = yield* children.pending().pipe(trace?.scan("children") ?? unchanged)
          const gated = new Set(roots)
          const outgoing = new Map<SessionSchema.ID, Effect.Effect<void>[]>()
          for (const link of recoverableChildren) {
            yield* cooperate
            if (!(yield* children.result(link))) {
              // A direct follow-up can supersede this link's answer. A completed
              // execution won't run recoverChild's repair to deliver incoming notices.
              const child = yield* db
                .select({ state: SessionExecutionTable.state })
                .from(SessionExecutionTable)
                .where(eq(SessionExecutionTable.session_id, link.child_id))
                .get()
                .pipe(Effect.orDie)
              if (child?.state !== "completed") gated.add(link.child_id)
              continue
            }
            // A completed child needs no repair. Freeze its outgoing result in the parent
            // inbox before an incoming notice can change its latest assistant response.
            if (link.notification_state !== "delivered") outgoing.set(link.child_id, [])
          }
          const suspended = new Set<SessionSchema.ID>()
          const eligible = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, notice?: "shell" | "report") {
            const seen = new Set<SessionSchema.ID>()
            let current: SessionSchema.ID | undefined = sessionID
            while (current !== undefined) {
              if (seen.has(current) || !(yield* bound(current))) return false
              if (!(yield* execution.canRepair(current, current === sessionID ? notice : undefined))) return false
              seen.add(current)
              current = (yield* store.get(current))?.parentID
            }
            return true
          })
          // Dead Code Mode workers (closed or orphaned unclosed workers with no surviving script) and their
          // descendants: drop their orphaned jobs, stop any daemon shells they left running, release their claims,
          // and persist `closed: true` on orphaned workers.
          const orphanedWorkers = new Map<SessionSchema.ID, SessionSchema.Info>()
          const deadWorkerCache = new Map<SessionSchema.ID, boolean>()
          const isDeadWorkerTree = Effect.fnUntraced(function* (
            sessionID: SessionSchema.ID,
          ): Effect.fn.Return<boolean> {
            const path: Array<SessionSchema.ID> = []
            const seen = new Set<SessionSchema.ID>()
            let current: SessionSchema.ID | undefined = sessionID
            let dead = false
            while (current !== undefined) {
              const cached = deadWorkerCache.get(current)
              if (cached !== undefined) {
                dead = cached
                break
              }
              if (seen.has(current)) break
              seen.add(current)
              path.push(current)
              const session: SessionSchema.Info | undefined = yield* store.get(current)
              if (!session) break
              const marker = CodeModeAgents.sessionMarker(session.id, session.metadata)
              if (marker !== undefined) {
                if (marker.closed === true) {
                  dead = true
                  break
                }
                if (!active.has(session.id) && !CodeModeAgents.isOpenWorker(session.id)) {
                  orphanedWorkers.set(session.id, session)
                  dead = true
                  break
                }
              }
              current = session.parentID
            }
            for (const id of path) deadWorkerCache.set(id, dead)
            return dead
          })
          // Classify before recovering and clean up only afterwards: recovery takes over the Code Mode scripts it can,
          // and what it could not resume is what the dead-worker sweep settles.
          const pending: Job.Background[] = []
          const deadPending: Job.Background[] = []
          for (const background of allPending) {
            yield* cooperate
            const recovery = background.recovery
            const owner = recovery.kind === "subagent" ? recovery.parentSessionID : recovery.sessionID
            const notice =
              recovery.kind === "shell"
                ? "shell"
                : recovery.kind === "subagent" && background.status !== "running"
                  ? "report"
                  : undefined
            if (!(yield* eligible(owner, notice))) continue
            // Terminal outbox replay does not resume a child. In particular its execution
            // can already be cancelled, which correctly fails ordinary recovery admission.
            if (recovery.kind === "subagent") {
              if (!(yield* bound(recovery.childSessionID))) continue
              if (background.status === "running" && !(yield* eligible(recovery.childSessionID))) continue
            }
            const dead =
              (yield* isDeadWorkerTree(owner)) ||
              (recovery.kind === "subagent" && (yield* isDeadWorkerTree(recovery.childSessionID)))
            if (dead) deadPending.push(background)
            else pending.push(background)
          }
          // Suspended sessions a dead worker owns: none of their calls can resume, so Code Mode recovery skips them
          // and the sweep below cleans them.
          const deadSessions = new Map<SessionSchema.ID, SessionSchema.Info>()
          const candidates = new Set([
            ...(yield* store.listSuspended()),
            ...roots,
            ...recoverableChildren.map((link) => link.child_id),
          ])
          for (const sessionID of candidates) {
            yield* cooperate
            if (active.has(sessionID) || !(yield* eligible(sessionID))) continue
            if (!(yield* isDeadWorkerTree(sessionID))) {
              suspended.add(sessionID)
              continue
            }
            const session = yield* store.get(sessionID)
            if (session) deadSessions.set(sessionID, session)
          }
          const marked = yield* db
            .select({ sessionID: SessionInboxTable.session_id, id: SessionInboxTable.id })
            .from(SessionInboxTable)
            .where(and(eq(SessionInboxTable.wake_on_restart, true), eq(SessionInboxTable.type, "synthetic")))
            .all()
            .pipe(Effect.orDie)
          const recovered = new Map<SessionSchema.ID, Job.Background["notificationID"][]>()
          const retain = (sessionID: SessionSchema.ID, id: SessionMessage.ID) => {
            const ids = recovered.get(sessionID) ?? []
            ids.push(id)
            recovered.set(sessionID, ids)
          }
          const reattached = new Set<string>()
          let deferred: Array<Effect.Effect<void>> | undefined = []
          const markedIDs = new Set(marked.map((item) => item.id))
          const markedAllowed = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, id: SessionMessage.ID) {
            if (!(yield* children.notificationAncestry(sessionID))) return false
            const pending = yield* db
              .select({ wake: SessionInboxTable.wake_on_restart })
              .from(SessionInboxTable)
              .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.id, id)))
              .get()
              .pipe(Effect.orDie)
            return pending?.wake === true
          })
          const notify = (sessionID: SessionSchema.ID, id: SessionMessage.ID, report = false) => {
            const wake = execution.awaitPrepared(sessionID).pipe(
              Effect.andThen(execution.awaitIdle(sessionID)),
              Effect.andThen(execution.notify(sessionID, id, Effect.gen(function* () {
                const session = yield* store.get(sessionID)
                if (!session || session.revert || CodeModeAgents.isClosedWorker(sessionID, session.metadata)) return false
                if (markedIDs.has(id)) return yield* markedAllowed(sessionID, id)
                return !report || (yield* children.notificationAncestry(sessionID))
              }), notifications)),
              Effect.ignoreCause,
              Effect.forkIn(scope),
              Effect.asVoid,
            )
            const waiting = outgoing.get(sessionID)
            if (!waiting) return wake
            waiting.push(wake)
            return Effect.void
          }
          const admitted = Effect.fnUntraced(function* (link: SessionChild.Link) {
            const waiting = outgoing.get(link.child_id)
            outgoing.delete(link.child_id)
            for (const wake of waiting ?? []) yield* wake
            yield* notify(link.parent_id, link.notification_id, true)
          })
          for (const { sessionID, id } of marked) {
            yield* cooperate
            if (!(yield* eligible(sessionID)) || (yield* isDeadWorkerTree(sessionID))) continue
            if (!gated.has(sessionID)) {
              deferred.push(notify(sessionID, id))
              continue
            }
            retain(sessionID, id)
          }
          const notices: Notices = {
            synthetic: (input) =>
              sessions
                .synthetic({ ...input, resume: false })
                .pipe(
                  Effect.tap((receipt) => {
                    if (input.resume === false) return Effect.void
                    const wake = notify(input.sessionID, receipt.id, input.metadata?.source === "subagent")
                    if (!deferred) return wake
                    deferred.push(wake)
                    return Effect.void
                  }),
                ),
          }
          const kept = new Set<SessionSchema.ID>()
          const unfinished = (sessionID: SessionSchema.ID) =>
            SessionHistory.incompleteAssistants(db, sessionID).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Failed to read interrupted assistants", { sessionID, error }).pipe(Effect.as([])),
              ),
            )
          const repair = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, guard: Effect.Effect<void>) {
            // Only admit exact tool receipts recorded by this sweep; never deliver neighboring inputs.
            for (const id of recovered.get(sessionID) ?? []) {
              if (!(yield* children.retainedNotificationAllowed(sessionID, id))) continue
              if (markedIDs.has(id) && !(yield* markedAllowed(sessionID, id))) continue
              yield* guard
              const blocked = Symbol("Marked wake retired before promotion")
              const check = Effect.gen(function* () {
                yield* guard
                // InboxDelivered already consumed the marker inside this transaction.
                if (markedIDs.has(id) && !(yield* children.notificationAncestry(sessionID))) return yield* Effect.die(blocked)
              })
              const delivered = yield* SessionInbox.promoteExact(db, bus, sessionID, id, check).pipe(
                Effect.provideService(SessionInbox.Service, inbox),
                Effect.catchDefect((cause) => cause === blocked ? Effect.succeed(0) : Effect.die(cause)),
              )
              if (delivered || !markedIDs.has(id)) yield* jobs.completeBackground(id)
            }
            // A claim alone isn't a cut-off turn. Only the fenced recovery of an unfinished
            // assistant adds continuation context, without waking or promoting ordinary input.
            const messages = yield* unfinished(sessionID)
            if (messages.length === 0) return
            if (!kept.has(sessionID)) yield* settleBackgroundedCalls(sessionID, messages, notices, reattached, guard)
            yield* bus.publish(
              SessionEvent.Synthetic,
              {
                sessionID,
                text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
                description: "Continuing after restart",
                metadata: { notice: "restart" },
              },
              { commit: () => guard },
            )
          })
          const recoverable = Effect.fnUntraced(function* (background: Job.Background) {
            return (yield* jobs.get(background.id))?.status !== "running"
          })
          // Shell and tool outcomes first, then calls a killed server left unsettled, and only then recovered children,
          // whose first resume would otherwise fail their own unsettled shell calls.
          const pendingIDs = new Set(allPending.map((item) => item.id))
          const protectedCodeModeCalls = new Map<SessionSchema.ID, Set<string>>()
          /** Execute calls whose job this boot refused, so the shell sweep stops the commands they started. */
          const settledCodeModeCalls = new Map<SessionSchema.ID, Set<string>>()
          const resumableScripts: ResumableCodeModeScript[] = []
          /** The runs this process still executes, whether resumed by this sweep or already running before it. */
          const liveCodeModeJobs = new Set<string>()
          // The exact runs this boot takes over, and the session each belongs to.
          const resumedRunSessions = new Map<string, SessionSchema.ID>()

          // A resumed script still waits on the commands its call started. Its part is completed now, so the shell
          // sweep can no longer tell from the part alone that the script is live.
          const collectScript = (script: ResumableCodeModeScript) => {
            resumedRunSessions.set(script.background.id, script.sessionID)
            liveCodeModeJobs.add(script.background.id)
            resumableScripts.push(script)
            protectCodeModeCall(protectedCodeModeCalls, script.sessionID, script.callID)
          }
          const recoverCodeModeJobs = (backgrounds: Iterable<Job.Background>) =>
            Effect.forEach(
              backgrounds,
              Effect.fnUntraced(function* (background) {
                const recovery = background.recovery
                if (recovery.kind !== "codemode") return
                if (!(yield* recoverable(background))) {
                  // This process already runs the job, so its watcher owns the notice, but the script still waits on
                  // the commands its call started. Its part is completed, so protect those shells by the call's ID.
                  liveCodeModeJobs.add(background.id)
                  const call = yield* codeModeCallForRun(recovery.sessionID, background.id)
                  if (call !== undefined) protectCodeModeCall(protectedCodeModeCalls, recovery.sessionID, call.callID)
                  return
                }
                const settled = settledCodeModeCalls.get(recovery.sessionID) ?? new Set<string>()
                settledCodeModeCalls.set(recovery.sessionID, settled)
                const script = yield* recoverCodeModeJob(
                  background,
                  recovery,
                  settled,
                  notices,
                  gated.has(recovery.sessionID) ? (id) => retain(recovery.sessionID, id) : undefined,
                )
                if (script !== undefined) collectScript(script)
              }),
              { discard: true },
            )
          const recoverCodeModeSession = (sessionIDs: Iterable<SessionSchema.ID>) =>
            Effect.forEach(
              sessionIDs,
              (sessionID) =>
                cooperate.pipe(
                  Effect.andThen(recoverCodeModeCalls(sessionID, notices, pendingIDs)),
                  Effect.tap((scripts) => Effect.sync(() => scripts.forEach(collectScript))),
                  Effect.catch((error) =>
                    Effect.logWarning("failed to resume a Code Mode script", { sessionID, error }),
                  ),
                ),
              { discard: true },
            )

          // Code Mode resume runs before the dead-worker and shell sweeps: a script this boot takes over still owns
          // the calls and commands it started, while one that cannot resume is reported and discarded here. Collect
          // each script it will run instead of starting it yet: an agent() child is classified and cleaned up before
          // the resumed script can wait on it again.
          yield* recoverCodeModeJobs(pending)
          // A foreground execute leaves no job row, so its running call is recovered from its snapshot. A handoff can
          // also settle the job before its row is written, leaving only that call and the saved data.
          yield* recoverCodeModeSession(suspended)

          // A durable agent() child has nobody else to run it: only the wait of the exact run that started it
          // reconnects to it. Keep such a child's claim and marker so that wait can resume it, while an agent.start()
          // worker, and a child whose own run did not resume, stays dead.
          const keptAgentChild = (session: SessionSchema.Info) => {
            const marker = CodeModeAgents.sessionMarker(session.id, session.metadata)
            return (
              marker?.kind === "agent" &&
              marker.runID !== undefined &&
              marker.closed !== true &&
              session.parentID !== undefined &&
              resumedRunSessions.get(marker.runID) === session.parentID
            )
          }

          // A kept child was classified dead only because no surviving run was known to wait on it yet. Recover it
          // as an ordinary suspended session before any resumed parent waits on it: its own scripts, saved calls and
          // pending jobs, or the turn would settle them as interrupted. Round by round, because a child's resumed
          // script can keep its own agent() children too.
          while (true) {
            const candidate = new Map([...deadSessions, ...orphanedWorkers])
            const adopted = [...candidate.values()].filter(keptAgentChild)
            if (adopted.length === 0) break
            const adoptedIDs = new Set(adopted.map((session) => session.id))
            for (const session of adopted) {
              // No longer a dead worker: it resumes as a living session and the later sweep leaves it alone.
              deadSessions.delete(session.id)
              orphanedWorkers.delete(session.id)
              suspended.add(session.id)
              gated.add(session.id)
              deadWorkerCache.delete(session.id)
              kept.add(session.id)
            }
            yield* recoverCodeModeSession(adoptedIDs)
            const moved: Job.Background[] = []
            for (let index = deadPending.length - 1; index >= 0; index--) {
              const background = deadPending[index]!
              const recovery = background.recovery
              const owner = recovery.kind === "subagent" ? recovery.parentSessionID : recovery.sessionID
              if (!adoptedIDs.has(owner)) continue
              deadPending.splice(index, 1)
              pending.push(background)
              pendingIDs.add(background.id)
              moved.push(background)
            }
            yield* recoverCodeModeJobs(moved)
          }
          // Dead-worker and shell cleanup now that recovery has taken over what it could. A dead worker is never told
          // its script was interrupted: the notice would wake it for a turn nobody waits on, so only its part is
          // settled, which the next boot cannot report again.
          for (const background of deadPending) {
            const recovery = background.recovery
            if (recovery.kind === "codemode") {
              // The worker's script job names the run its saved call left behind, even when the call's part was
              // already settled at shutdown. Discard it through the execute cancel like a dead session's saved calls.
              const session = yield* store.get(recovery.sessionID)
              const call = yield* codeModeCallForRun(recovery.sessionID, background.id)
              yield* discardCodeModeRun(session, recovery.sessionID, background.id, call)
              if (session && call?.running) yield* failCodeModeCall(recovery.sessionID, call)
            }
            if (recovery.kind === "shell" && background.status === "running") {
              const shell = yield* shellOf(recovery.sessionID)
              if (shell && Schema.is(ID)(recovery.shellID))
                yield* stopDeadWorkerShell(recovery.sessionID, shell, recovery.shellID)
            }
            if (recovery.kind === "subagent" && !active.has(recovery.childSessionID)) {
              yield* execution.discardWorker(recovery.childSessionID)
            }
            yield* jobs.completeBackground(background.notificationID)
          }
          // An adopted child was removed from both maps, so what remains is what no resumed script waits on. Only a
          // dead session releases its claim, and only an orphaned worker gets the closed marker: a non-worker
          // descendant of a dead worker tree must not be stamped as one, and an idle worker has no claim to release.
          for (const session of new Map([...deadSessions, ...orphanedWorkers]).values()) {
            yield* cleanupDeadWorker(session.id)
            if (deadSessions.has(session.id)) yield* execution.discardWorker(session.id)
            if (orphanedWorkers.has(session.id))
              yield* sessions
                .setMetadata({
                  sessionID: session.id,
                  metadata: CodeModeAgents.closedMetadata(session.id, session.metadata),
                })
                .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
          }
          // Shell, video and directly durable jobs resume after the Code Mode sweep. Recovered children start later
          // still, so their first resume cannot fail on an unsettled shell call of their own.
          yield* Effect.forEach(
            pending,
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              if (
                recovery.kind === "subagent" ||
                recovery.kind === "codemode" ||
                !(yield* bound(recovery.sessionID)) ||
                !(yield* recoverable(background))
              )
                return
              const gatedOwner = gated.has(recovery.sessionID)
              const id = yield* recovery.kind === "shell"
                ? recoverShellJob(background, recovery, notices, reattached, gatedOwner)
                : recovery.kind === "video"
                  ? recoverVideoJob(background, recovery, notices, gatedOwner)
                  : recoverToolJob(background, recovery, gatedOwner)
              if (id) retain(recovery.sessionID, id)
            }),
            { discard: true },
          )
          // Sessions whose script job did not resume but which may still own retained Code Mode shells.
          const settledCodeModeSessions = new Set(
            pending.flatMap((background) =>
              background.recovery.kind === "codemode" && !liveCodeModeJobs.has(background.id)
                ? [background.recovery.sessionID]
                : [],
            ),
          )
          // A session that is not suspended can still own retained Code Mode shells after its script job ended. A
          // session can also have both a settled job and a resumable one; only the resumable call's shells are spared.
          // Code Mode recovery ran first: a call it took over is protected now, and the shell sweep must see the final
          // status recovery left on its part.
          yield* Effect.forEach(
            new Set([...suspended, ...settledCodeModeSessions]),
            (sessionID) =>
              settleCodeModeShells({
                sessionID,
                protected: protectedCodeModeCalls.get(sessionID),
                settled: settledCodeModeCalls.get(sessionID),
              }).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("failed to settle orphaned Code Mode shells", { sessionID, error }),
                ),
              ),
            { discard: true },
          )
          // A kept child has no independent drain. Finish its shell transfer before the
          // parent reconnects, but leave receipt delivery and continuation to that wait.
          for (const id of kept) {
            yield* execution.adoptWorker(id, repair, (sessionID, guard) =>
              unfinished(sessionID).pipe(
                Effect.flatMap((messages) => settleBackgroundedCalls(sessionID, messages, notices, reattached, guard)),
              ),
            )
          }
          // A notice must not start a drain while the boot sweep still owns the worker's calls.
          for (const wake of deferred) {
            yield* cooperate
            yield* wake
          }
          deferred = undefined
          // Every script and child is classified and every shell is settled: a resumed script may now wait on its
          // agent() children. Start the deepest children first (recovery appends them after the parent that kept them),
          // so a kept child's call is settled before its parent's wait resumes that child.
          yield* Effect.forEach(
            [...resumableScripts].reverse(),
            (script) =>
              CodeModeJob.resume({
                jobs,
                notices,
                output: script.output,
                scope,
                background: script.background,
                sessionID: script.sessionID,
                worker: script.worker,
                closed: script.closed,
                execute: script.execute,
                started: script.started,
                repl,
              }),
            { discard: true },
          )
          yield* Effect.forEach(
            pending,
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              if (
                recovery.kind !== "subagent" ||
                !(yield* bound(recovery.parentSessionID)) ||
                !(yield* bound(recovery.childSessionID)) ||
                !(yield* recoverable(background))
              )
                return
              yield* recoverSubagent(background, recovery, notices, repair, admitted)
            }),
            { discard: true },
          )

          // Linkage is written before Job.start/background, so a crash in that window is discoverable too.
          const recorded = new Set(allPending.map((background) => background.notificationID))
          const skipped = new Set<SessionSchema.ID>()
          for (const link of recoverableChildren) {
            if (!suspended.has(link.child_id)) {
              if (!active.has(link.child_id)) skipped.add(link.child_id)
              continue
            }
            if (yield* ManagedTask.read(db, link.child_id)) continue
            if (recorded.has(link.notification_id)) continue
            yield* recoverSubagent(
              {
                id: SubagentJob.id({
                  kind: "subagent",
                  parentSessionID: link.parent_id,
                  childSessionID: link.child_id,
                  promptID: link.prompt_id,
                  agent: link.agent,
                  description: link.description,
                }),
                notificationID: link.notification_id,
                status: "running",
                recovery: {
                  kind: "subagent",
                  parentSessionID: link.parent_id,
                  childSessionID: link.child_id,
                  parentMessageID: link.parent_message_id,
                  parentCallID: link.parent_call_id,
                  promptID: link.prompt_id,
                  agent: link.agent,
                  description: link.description,
                },
              },
              {
                kind: "subagent",
                parentSessionID: link.parent_id,
                childSessionID: link.child_id,
                parentMessageID: link.parent_message_id,
                parentCallID: link.parent_call_id,
                promptID: link.prompt_id,
                agent: link.agent,
                description: link.description,
              },
              notices,
              repair,
              admitted,
            )
          }

          // An excluded background child has no root drain or recoverChild finalizer
          // to finish preparation. Release its waiter without changing durable intent.
          yield* execution.deferRecovery(undefined, skipped)

          for (const report of yield* children.deletedReports()) {
            yield* cooperate
            if (!(yield* bound(report.parent_id)) || (yield* isDeadWorkerTree(report.parent_id))) continue
            yield* SubagentCompletion.deliverDeleted(children, execution, sessions, report, notifications).pipe(
              Effect.ignoreCause({ log: "Warn", message: "Deleted subagent notification remains pending" }),
              Effect.forkIn(scope),
            )
          }

          const resumed = yield* execution.active
          yield* Effect.forEach(
            roots.filter((sessionID) => !resumed.has(sessionID)),
            (sessionID) =>
              launch((startup) =>
                bound(sessionID).pipe(
                  Effect.flatMap((allowed) => allowed ? execution.recover(sessionID, repair, startup) : Effect.void),
                  Effect.ignoreCause,
                ),
              ),
            { concurrency: 2, discard: true },
          ).pipe(Effect.forkIn(scope))
        }).pipe(
          trace?.track("sweep") ?? unchanged,
          Effect.tap(() => execution.deliverWatches ?? Effect.void),
          execution.activity,
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? execution.deferRecovery(
                  Cause.hasInterruptsOnly(exit.cause) ? undefined : "Startup recovery failed before safe repair",
                )
              : Effect.void,
          ),
        ),
      })
    }),
  )

export const node = makeGlobalNode({
  service: Service,
  layer: layer(),
  deps: [
    SessionStore.node,
    SessionExecution.node,
    Bus.node,
    CodeModeRepl.node,
    Job.node,
    Session.node,
    SessionInbox.node,
    Instance.node,
    Database.node,
    Shell.daemonNode,
    CodeModeSnapshotFile.node,
  ],
})
