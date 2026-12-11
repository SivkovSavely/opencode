export * as SessionRestart from "./restart.js"

import { Cause, Context, Effect, Exit, Layer, Option, Schema } from "effect"
import { isReadonlyArrayNonEmpty } from "effect/Array"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { ID } from "@opencode/schema/shell"
import { FSUtil } from "@opencode/util/fs-util"
import { BlobStore } from "../../blob-store.js"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Environment } from "../../environment/index.js"
import { Instance } from "../../instance/service.js"
import { Job } from "../../job.js"
import { CodeModeJob } from "../../codemode/job.js"
import { Session } from "../../session.js"
import { Shell } from "../../shell.js"
import { ShellTool } from "../../tool/plugin/shell.js"
import { VideoGenerateTool } from "../../tool/plugin/video-generate.js"
import { VideoGeneration } from "../../video-generation.js"
import { SessionBackground } from "../background.js"
import { SessionEvent } from "../event.js"
import { SessionExecution } from "../execution.js"
import { SessionHistory } from "../history.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { ImageNotice } from "../../image/notice.js"
import { ShellResult } from "../../shell/result.js"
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
          )
      const execution = yield* SessionExecution.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const instances = yield* Instance.Service
      const db = (yield* Database.Service).db
      const scope = yield* Effect.scope
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      const children = yield* SessionChild.make(db, store, bus)
      if (options?.maxAttempts !== undefined && options.maxAttempts !== 3)
        yield* Effect.logWarning("SessionRestart.maxAttempts is deprecated; the durable crash budget is fixed at three")
      // Install per-Session gates before this startup service is published to callers.
      yield* execution.prepareRecovery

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
          text: ImageNotice.text({ id: background.id, state, body }),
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
      ) {
        const delivered = yield* sessions
          .synthetic({
            id: background.notificationID,
            sessionID: recovery.sessionID,
            ...restartMessage(background, recovery),
            // Restart notices must not revive idle owners of long-lived background tools.
            // Interrupted executions resume separately after their notices are admitted.
            resume: false,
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
        const services = session
          ? yield* Effect.all([
              Effect.serviceOption(VideoGeneration.Service),
              Effect.serviceOption(BlobStore.Service),
              Effect.serviceOption(FSUtil.Service),
              Effect.serviceOption(Environment.Service),
            ]).pipe(
              Effect.map((found) => Option.all(found)),
              instances.provide(session),
              Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(Option.none())),
            )
          : Option.none()
        if (Option.isNone(services)) return yield* recoverToolJob(background, recovery, retainReceipt)
        const [videos, blobs, fs, environment] = services.value
        yield* VideoGenerateTool.track({
          jobs,
          sessions: notices,
          videos,
          blobs,
          fs,
          files: environment.files,
          scope,
          notificationID: background.notificationID,
          sessionID: recovery.sessionID,
          videoID: recovery.videoID,
          path: recovery.path,
        })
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
        notices: Notices,
        reattached: ReadonlySet<string>,
        guard: Effect.Effect<void>,
      ) {
        const calls = (yield* SessionHistory.incompleteAssistants(db, sessionID)).flatMap((message) =>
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
          run: execution.recoverChild(link.prompt_id, repair).pipe(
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
          const pending = yield* jobs.pendingBackground
          const roots = yield* execution.prepareRecovery
          const recoverableChildren = yield* children.pending()
          const gated = new Set([...roots, ...recoverableChildren.map((link) => link.child_id)])
          const recovered = new Map<SessionSchema.ID, Job.Background["notificationID"][]>()
          const reattached = new Set<string>()
          const notices: Notices = {
            synthetic: (input) =>
              sessions
                .synthetic({ ...input, resume: false })
                .pipe(
                  Effect.tap((receipt) =>
                    input.resume === false
                      ? Effect.void
                      : execution
                          .awaitPrepared(input.sessionID)
                          .pipe(
                            Effect.andThen(execution.awaitIdle(input.sessionID)),
                            Effect.andThen(execution.notify(input.sessionID, receipt.id)),
                            Effect.ignoreCause,
                            Effect.forkIn(scope),
                            Effect.asVoid,
                          ),
                  ),
                ),
          }
          const repair = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, guard: Effect.Effect<void>) {
            // Only admit exact tool receipts recorded by this sweep; never deliver neighboring inputs.
            for (const id of recovered.get(sessionID) ?? []) {
              yield* SessionInbox.promoteExact(db, bus, sessionID, id, guard).pipe(
                Effect.provideService(SessionInbox.Service, inbox),
              )
              yield* jobs.completeBackground(id)
            }
            yield* settleBackgroundedCalls(sessionID, notices, reattached, guard).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Failed to settle backgrounded shell calls", { sessionID, error }),
              ),
            )
          })
          const recoverable = Effect.fnUntraced(function* (background: Job.Background) {
            return (yield* jobs.get(background.id))?.status !== "running"
          })
          yield* Effect.forEach(
            pending,
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              if (
                recovery.kind === "subagent" ||
                !(yield* bound(recovery.sessionID)) ||
                !(yield* recoverable(background))
              )
                return
              const retain = gated.has(recovery.sessionID)
              const id = yield* recovery.kind === "shell"
                ? recoverShellJob(background, recovery, notices, reattached, retain)
                : recovery.kind === "video"
                  ? recoverVideoJob(background, recovery, notices, retain)
                  : recoverToolJob(background, recovery, retain)
              if (!id) return
              const ids = recovered.get(recovery.sessionID) ?? []
              ids.push(id)
              recovered.set(recovery.sessionID, ids)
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
              yield* recoverSubagent(background, recovery, notices, repair)
            }),
            { discard: true },
          )

          // Linkage is written before Job.start/background, so a crash in that window is discoverable too.
          const recorded = new Set(pending.map((background) => background.notificationID))
          for (const link of recoverableChildren) {
            if (!(yield* bound(link.parent_id)) || !(yield* bound(link.child_id))) continue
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
            )
          }

          for (const report of yield* children.deletedReports()) {
            if (!(yield* bound(report.parent_id))) continue
            yield* SubagentCompletion.deliverDeleted(children, execution, sessions, report).pipe(
              Effect.ignoreCause({ log: "Warn", message: "Deleted subagent notification remains pending" }),
              Effect.forkIn(scope),
            )
          }

          const resumed = yield* execution.active
          yield* Effect.forEach(
            roots.filter((sessionID) => !resumed.has(sessionID)),
            (sessionID) =>
              bound(sessionID).pipe(
                Effect.flatMap((allowed) => (allowed ? execution.recover(sessionID, repair) : Effect.void)),
                Effect.ignoreCause,
                Effect.forkIn(scope),
              ),
            { concurrency: "unbounded", discard: true },
          )
        }).pipe(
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
    Job.node,
    Session.node,
    SessionInbox.node,
    Instance.node,
    Database.node,
    Shell.daemonNode,
  ],
})
