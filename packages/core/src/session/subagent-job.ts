export * as SubagentJob from "./subagent-job.js"

import { Context, Effect, Layer, Scope } from "effect"
import { eq } from "drizzle-orm"
import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { HangDiagnostics } from "../hang-diagnostics.js"
import { Job } from "../job.js"
import { Session } from "../session.js"
import { SessionBackground } from "./background.js"
import { SessionChild } from "./child.js"
import { SessionExecution } from "./execution.js"
import { SessionExecutionTable } from "./execution/sql.js"
import { SessionInbox } from "./inbox.js"
import { SessionStore } from "./store.js"
import { SubagentCompletion } from "./subagent-completion.js"
import { ManagedTask } from "./managed-task.js"

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>

export const id = (recovery: Recovery) =>
  recovery.promptID ? `child:${recovery.childSessionID}:${recovery.promptID}` : recovery.childSessionID

export interface Interface {
  readonly prepare: (input: SessionChild.Input) => Effect.Effect<SessionChild.Link | undefined>
  readonly start: (recovery: Recovery) => Effect.Effect<Job.Info>
  readonly interrupt: (recovery: Recovery) => Effect.Effect<void>
  readonly background: (recovery: Recovery) => Effect.Effect<void>
  readonly notify: (recovery: Recovery, startedAt: number) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentJob") {}

/** Native unlinked startup. Linked startup must use recoverChild, not a general resume. */
export function start(
  jobs: Job.Interface,
  execution: SessionExecution.Interface,
  recovery: Recovery,
  options?: {
    readonly notificationID?: Job.Background["notificationID"]
    /** Restart recovery continues the child's interrupted turn. */
    readonly continued?: boolean
  },
) {
  const childID = recovery.childSessionID
  return jobs.start({
    id: childID,
    type: "subagent",
    title: recovery.description,
    metadata: options?.notificationID === undefined ? {} : undefined,
    recovery,
    notificationID: options?.notificationID,
    background: true,
    run: execution.resume(childID, { continued: options?.continued }).pipe(
      // Only an explicit caller cancel releases the child's claim. A server shutdown
      // interrupts this job but must leave the child resumable on the next start.
      Effect.onInterrupt(() =>
        jobs
          .isCancelled(childID)
          .pipe(Effect.flatMap((cancelled) => (cancelled ? execution.interrupt(childID) : Effect.void))),
      ),
      Effect.as(""),
    ),
  })
}

const make = Effect.gen(function* () {
  const execution = yield* SessionExecution.Service
  const jobs = yield* Job.Service
  const sessions = yield* Session.Service
  const inbox = yield* SessionInbox.Service
  const store = yield* SessionStore.Service
  const bus = yield* Bus.Service
  const db = (yield* Database.Service).db
  const children = yield* SessionChild.make(db, store, bus)
  const scope = yield* Scope.Scope
  // Neither work nor its notice observer may retain the launching plugin's Location.
  const context = yield* Effect.context<never>()
  const observing = new Set<string>()

  return Service.of({
    prepare: Effect.fn("SubagentJob.prepare")(function* (input) {
      if (input.source === "queue")
        yield* SessionInbox.promoteExact(db, bus, input.parent_id, input.parent_message_id, Effect.void).pipe(
          Effect.provideService(SessionInbox.Service, inbox),
        )
      const link = yield* children.register(input)
      if (link)
        HangDiagnostics.diagnostics.mark("task.prepared", {
          parentID: link.parent_id,
          childID: link.child_id,
          promptID: link.prompt_id,
          messageID: link.parent_message_id,
          callID: link.parent_call_id,
        })
      return link
    }),
    start: Effect.fn("SubagentJob.start")(function* (recovery) {
      if (!recovery.promptID) return yield* start(jobs, execution, recovery)
      const link = yield* children.read(recovery.promptID)
      if (!link || !children.matches(link, recovery)) return yield* Effect.die(new Error("Missing exact child linkage"))
      const jobID = id(recovery)
      const childID = link.child_id
      const credential = yield* ManagedTask.captureRun(db, childID)
      const background = !credential && link.mode === "background"
      const info = yield* ManagedTask.running(
        credential,
        jobs.start({
          id: jobID,
          type: "subagent",
          title: recovery.description,
          metadata: {},
          recovery,
          ...(background ? { notificationID: link.notification_id } : {}),
          background,
          cancel: Effect.gen(function* () {
            if (yield* children.isCurrentPrompt(link)) yield* execution.interrupt(childID)
          }),
          run: Effect.gen(function* () {
            // An idle child starts only here, after the Job is installed. A busy child needs
            // a doorbell even if its drain is already in terminal settlement.
            if (!credential && (yield* execution.isActive(childID))) yield* execution.wake(childID, true)
            yield* execution.resume(childID, { initialPrompt: link.prompt_id })
            yield* execution.awaitIdle(childID)
            const outcome = yield* children.result(link)
            if (outcome?.status === "completed") return outcome.output
            return yield* Effect.fail(new Error(outcome?.error ?? "Current child result could not be verified"))
          }),
        }),
      ).pipe(Effect.setContext(context), (effect) => ManagedTask.running(credential, effect))
      if (!background) return info
      if (observing.has(jobID)) return info
      observing.add(jobID)
      yield* Effect.gen(function* () {
        const terminal = (yield* jobs.wait({ id: jobID })).info
        if (!terminal) return
        yield* execution.awaitIdle(childID)
        if (yield* children.superseded(link)) {
          yield* jobs.completeBackground(link.notification_id)
          return
        }
        // This records the linked job outcome after idle, not a child execution commit.
        if (terminal.status === "cancelled")
          HangDiagnostics.diagnostics.mark("task.stop.settled", {
            parentID: link.parent_id,
            childID,
            promptID: link.prompt_id,
            messageID: link.parent_message_id,
            callID: link.parent_call_id,
            state: terminal.status,
          })
        const outstanding = yield* SessionBackground.outstanding(jobs, store, childID, yield* execution.active)
        yield* SubagentCompletion.deliverLinked(children, execution, sessions, jobs, link, terminal, outstanding)
      }).pipe(
        Effect.ensuring(Effect.sync(() => observing.delete(jobID))),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.setContext(context),
      )
      return info
    }),
    interrupt: (recovery) =>
      Effect.gen(function* () {
        const link = recovery.promptID ? yield* children.read(recovery.promptID) : undefined
        const intent = yield* db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, recovery.parentSessionID))
          .get()
          .pipe(Effect.orDie)
        if (
          !link?.cancelled &&
          !(intent && !intent.desired_active && ["active", "retry_wait", "cancelled"].includes(intent.state))
        )
          return
        yield* sessions.interrupt(recovery.childSessionID).pipe(Effect.orDie)
        yield* execution.awaitIdle(recovery.childSessionID)
        yield* jobs.cancel(id(recovery))
      }),
    background: (recovery) => ManagedTask.reject(db, recovery.childSessionID),
    notify: (recovery) => ManagedTask.reject(db, recovery.childSessionID),
  })
})

export const layer = Layer.effect(Service, make)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [Session.node, Job.node, Database.node, SessionInbox.node, SessionStore.node, Bus.node, SessionExecution.node],
})
