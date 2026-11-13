export * as SubagentJob from "./subagent-job.js"

import { Context, Effect, Layer, Scope } from "effect"
import { eq } from "drizzle-orm"
import { SessionExecutionTable } from "./execution/sql.js"
import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Job } from "../job.js"
import { Session } from "../session.js"
import { SubagentCompletion } from "./subagent-completion.js"
import { SessionChild } from "./child.js"
import { Database } from "../database/database.js"
import { SessionStore } from "./store.js"
import { Bus } from "../bus.js"
import { SessionExecution } from "./execution.js"
import { SessionInbox } from "./inbox.js"
import { HangDiagnostics } from "../hang-diagnostics.js"
import { ManagedTask } from "./managed-task.js"

type Recovery = Extract<Job.Recovery, { kind: "subagent" }>

export const id = (recovery: Recovery) =>
  recovery.promptID ? `child:${recovery.childSessionID}:${recovery.promptID}` : recovery.childSessionID

export interface Interface {
  prepare: (input: SessionChild.Input) => Effect.Effect<SessionChild.Link | undefined>
  interrupt: (recovery: Recovery) => Effect.Effect<void>
  start: (recovery: Recovery) => Effect.Effect<Job.Info>
  background: (recovery: Recovery) => Effect.Effect<void>
  notify: (recovery: Recovery, startedAt: number) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SubagentJob") {}

const make = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const jobs = yield* Job.Service
  const scope = yield* Scope.Scope
  const db = (yield* Database.Service).db
  const store = yield* SessionStore.Service
  const bus = yield* Bus.Service
  const children = yield* SessionChild.make(db, store, bus)
  const execution = yield* SessionExecution.Service
  // Jobs and their completion observers outlive the plugin that launched them.
  // Fork with the global context too, rather than retaining the caller's location.
  const context = yield* Effect.context<never>()
  // One observer per job generation, including continuations of the same child.
  const notifications = new Set<string>()

  const notify = Effect.fn("SubagentJob.notify")(function* (recovery: Recovery, startedAt: number) {
    yield* ManagedTask.reject(db, recovery.childSessionID)
    if (recovery.promptID) yield* children.promote(recovery.promptID)
    const key = `${id(recovery)}:${startedAt}`
    if (notifications.has(key)) return
    notifications.add(key)
    yield* Effect.gen(function* () {
      const info = (yield* jobs.wait({ id: id(recovery) })).info
      if (!info) return
      const link = recovery.promptID ? yield* children.read(recovery.promptID) : undefined
      if (link) yield* SubagentCompletion.deliverLinked(children, execution, sessions, jobs, link, info)
      else yield* Effect.logWarning("Subagent completion has no verifiable current prompt; notification retained")
    }).pipe(
      Effect.ensuring(Effect.sync(() => notifications.delete(key))),
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.setContext(context),
    )
  })

  return Service.of({
    prepare: (input) =>
      Effect.gen(function* () {
        if (input.source === "queue")
          yield* SessionInbox.promoteExact(db, bus, input.parent_id, input.parent_message_id, Effect.void)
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
    interrupt: (recovery) =>
      Effect.gen(function* () {
        const records = yield* children.links(recovery.parentSessionID)
        const link = records.find((record) => record.prompt_id === recovery.promptID)
        const intent = yield* db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, recovery.parentSessionID))
          .get()
          .pipe(Effect.orDie)
        // Scope disposal is recoverable. Only a durable Stop invalidates the child's intent.
        if (
          !link?.cancelled &&
          !(
            intent &&
            !intent.desired_active &&
            (intent.state === "active" || intent.state === "retry_wait" || intent.state === "cancelled")
          )
        )
          return
        yield* sessions.interrupt(recovery.childSessionID).pipe(Effect.orDie)
        yield* execution.awaitIdle(recovery.childSessionID)
        yield* jobs.cancel(id(recovery))
        HangDiagnostics.diagnostics.mark("task.stop.settled", {
          parentID: recovery.parentSessionID,
          childID: recovery.childSessionID,
          promptID: recovery.promptID,
          state: "cancelled",
        })
      }),
    start: (recovery: Recovery) =>
      Effect.gen(function* () {
        const credential = yield* ManagedTask.captureRun(db, recovery.childSessionID)
        return yield* jobs
          .start({
            id: id(recovery),
            type: "subagent",
            title: recovery.description,
            metadata: {},
            recovery,
            run: Effect.gen(function* () {
              if (!credential) yield* execution.wake(recovery.childSessionID, true)
              yield* execution.resume(recovery.childSessionID)
              yield* execution.awaitIdle(recovery.childSessionID)
              if (recovery.promptID) {
                const link = yield* children.read(recovery.promptID)
                const result = link ? yield* children.result(link) : undefined
                if (result?.status === "completed") return result.output
                return yield* Effect.die(
                  new Error(result?.error ?? "Could not verify a result for the current child prompt"),
                )
              }
              return yield* Effect.die(
                new Error("A current child prompt is required; historical answers are not reusable"),
              )
            }),
          })
          .pipe((effect) => ManagedTask.running(credential, effect), Effect.setContext(context))
      }),
    background: Effect.fn("SubagentJob.background")(function* (recovery: Recovery) {
      yield* ManagedTask.reject(db, recovery.childSessionID)
      if (recovery.promptID) yield* children.promote(recovery.promptID)
      const info = yield* jobs.background(id(recovery))
      if (info) yield* notify(recovery, info.started_at)
    }),
    notify,
  })
})

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer: Layer.effect(Service, make),
  deps: [Session.node, Job.node, Database.node, SessionStore.node, Bus.node, SessionExecution.node],
})
