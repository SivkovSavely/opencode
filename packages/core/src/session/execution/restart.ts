export * as SessionRestart from "./restart.js"

import { Cause, Context, Effect, Exit, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../../bus.js"
import { Job } from "../../job.js"
import { Session } from "../../session.js"
import { SessionExecution } from "../execution.js"
import { SessionStore } from "../store.js"
import { ImageNotice } from "../../image/notice.js"
import { ShellResult } from "../../shell/result.js"
import { SubagentCompletion } from "../subagent-completion.js"
import { SubagentJob } from "../subagent-job.js"
import { SessionChild } from "../child.js"
import { Database } from "../../database/database.js"
import { ManagedTask } from "../managed-task.js"
import { ManagedWorkspace } from "../../managed-workspace.js"

export interface Options {
  /**
   * @deprecated The durable crash recovery budget is fixed at three. Removed in the next minor.
   */
  readonly maxAttempts?: number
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
      const scope = yield* Effect.scope
      const db = (yield* Database.Service).db
      const bus = yield* Bus.Service
      const children = yield* SessionChild.make(db, store, bus)
      if (options?.maxAttempts !== undefined && options.maxAttempts !== 3)
        yield* Effect.logWarning("SessionRestart.maxAttempts is deprecated; the durable crash budget is fixed at three")
      // Install per-Session gates before this startup service is published to callers.
      yield* execution.prepareRecovery

      const restartMessage = (background: Job.Background, recovery: Exclude<Job.Recovery, { kind: "subagent" }>) => {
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
            source: "experimental_image_generate",
            jobID: background.id,
            state,
            path: recovery.path,
          },
        }
      }

      const recoverToolJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Exclude<Job.Recovery, { kind: "subagent" }>,
      ) {
        yield* sessions
          .synthetic({
            id: background.notificationID,
            sessionID: recovery.sessionID,
            ...restartMessage(background, recovery),
            // Restart notices must not revive idle owners of long-lived background tools.
            // Interrupted executions resume separately after their notices are admitted.
            resume: false,
          })
          .pipe(
            Effect.catchTag("Session.NotFoundError", () => Effect.void),
            Effect.orDie,
          )
        yield* jobs.completeBackground(background.notificationID)
      })

      const recoverSubagent = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
      ) {
        if (yield* ManagedTask.read(db, recovery.childSessionID)) return
        const link = recovery.promptID ? yield* children.read(recovery.promptID) : undefined
        if (
          !link ||
          link.child_id !== recovery.childSessionID ||
          link.parent_id !== recovery.parentSessionID ||
          link.parent_call_id !== recovery.parentCallID ||
          !(yield* children.validate(link))
        ) {
          yield* Effect.logWarning("Background child has no verified current-prompt linkage; pending evidence retained")
          return
        }
        yield* children.promote(link.prompt_id)

        const notify = Effect.fnUntraced(function* () {
          yield* SubagentCompletion.deliverLinked(children, execution, sessions, jobs, link, background).pipe(
            Effect.orDie,
          )
        })

        if (background.status === "cancelled" || (yield* children.result(link))) {
          yield* notify().pipe(Effect.forkIn(scope))
          return
        }
        if (yield* execution.isActive(recovery.childSessionID)) return

        yield* jobs.start({
          id: background.id,
          type: "subagent",
          title: recovery.description,
          notificationID: background.notificationID,
          recovery,
          run: execution.recoverChild(link.prompt_id).pipe(
            Effect.flatMap((recovered) => (recovered ? children.result(link) : Effect.succeed(undefined))),
            Effect.flatMap((result) =>
              result?.status === "completed"
                ? Effect.succeed(result.output)
                : Effect.die(new Error(result?.error ?? "Current child result could not be verified")),
            ),
          ),
        })
        yield* jobs.background(background.id)
        yield* jobs.wait({ id: background.id }).pipe(
          Effect.flatMap((result) => (result.info ? notify() : Effect.void)),
          Effect.forkIn(scope),
        )
      })

      return Service.of({
        resumeSuspendedSessions: Effect.gen(function* () {
          const pending = yield* jobs.pendingBackground
          yield* execution.prepareRecovery
          yield* Effect.forEach(
            // Admit shell outcomes before a recovered child can start its first model request.
            pending.toSorted((a, b) => Number(a.recovery.kind === "subagent") - Number(b.recovery.kind === "subagent")),
            Effect.fnUntraced(function* (background) {
              if (
                !(yield* bound(
                  background.recovery.kind === "subagent"
                    ? background.recovery.parentSessionID
                    : background.recovery.sessionID,
                ))
              )
                return
              if ((yield* jobs.get(background.id))?.status === "running") return
              const recovery = background.recovery
              if (recovery.kind === "subagent" && !(yield* bound(recovery.childSessionID))) return
              if (recovery.kind !== "subagent") return yield* recoverToolJob(background, recovery)
              yield* recoverSubagent(background, recovery)
            }),
            { discard: true },
          )

          // Linkage is written before Job.start/background, so a crash in that window is discoverable too.
          const recorded = new Set(pending.map((background) => background.notificationID))
          for (const link of yield* children.pending()) {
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
            )
          }

          // Background completion can wake a parent, so inspect local ownership only after recovery.
          const resumed = yield* execution.active
          yield* Effect.forEach(
            (yield* execution.prepareRecovery).filter((sessionID) => !resumed.has(sessionID)),
            (sessionID) =>
              bound(sessionID).pipe(
                Effect.flatMap((allowed) => (allowed ? execution.recover(sessionID) : Effect.void)),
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
  deps: [SessionStore.node, SessionExecution.node, Bus.node, Job.node, Session.node, Database.node],
})
