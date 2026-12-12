export * as SubagentCompletion from "./subagent-completion.js"

import { Cause, Effect, Exit, type Semaphore } from "effect"
import { BackgroundResult } from "./background-result.js"
import type { Job } from "../job.js"
import type { Session } from "../session.js"
import type { SessionBackground } from "./background.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import type { SessionChild } from "./child.js"
import type { SessionExecution } from "./execution.js"
import { HangDiagnostics } from "../hang-diagnostics.js"

export const NO_TEXT = "Subagent completed without a text response."

export type RunningBackgroundItem = SessionBackground.OutstandingItem

/** A Session handle narrow enough for both Session.Service and SessionExecution to deliver a report. */
export interface SyntheticSession<E = never> {
  readonly synthetic: (input: {
    readonly id?: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly text: string
    readonly description?: string
    readonly metadata?: SessionSchema.Metadata
  }) => Effect.Effect<unknown, E>
}

export function text(message: SessionMessage.Info | undefined) {
  if (message?.type !== "assistant") return NO_TEXT
  return (
    message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .filter((text) => text.length > 0)
      .join("\n\n") || NO_TEXT
  )
}

/** `value` on one line, with runs of whitespace collapsed. */
export const clean = (value: string) => value.replace(/\s+/g, " ").trim()

/** `value` cut to at most `max` characters, ending with an ellipsis when cut, never splitting a surrogate pair. */
export const truncate = (value: string, max: number) => {
  const chars = Array.from(value)
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join("")}…`
}

const STILL_RUNNING = "\n\nBackground work still running:\n"

export function formatBody(
  body: string,
  childSessionID: SessionSchema.ID,
  background?: ReadonlyArray<RunningBackgroundItem>,
): string {
  if (!background || background.length === 0) return body
  return `${body}${STILL_RUNNING}${background.map((item) => line(item, childSessionID)).join("\n")}`
}

/** One running background item as a list line, naming the session it runs in when that is not `owner`. */
export function line(item: RunningBackgroundItem, owner: SessionSchema.ID) {
  const location = item.sessionID !== owner ? `, in ${item.sessionID}` : ""
  if (item.kind === "codemode") return `- Code Mode script (${item.jobID}${location})`
  if (item.kind === "shell") return `- shell (${item.shellID}${location}): ${clean(item.command)}`
  if (item.kind === "image") return `- image (${item.model}${location}): ${item.path}`
  if (item.kind === "video") return `- video (${item.path}${location})`
  return `- subagent (${item.agent}, sessionID: ${item.childSessionID}): ${clean(item.description)}`
}

export const deliver = Effect.fnUntraced(function* <E>(
  sessions: SyntheticSession<E>,
  jobs: Pick<Job.Interface, "completeBackground">,
  input: Pick<Job.Info, "status" | "output" | "error" | "notificationID"> & {
    recovery: Extract<Job.Recovery, { kind: "subagent" }>
  },
) {
  if (input.status === "running") return
  const recovery = input.recovery
  const body =
    input.status === "completed"
      ? (input.output ?? NO_TEXT)
      : input.status === "error"
        ? (input.error ?? "Subagent failed")
        : (input.output ?? input.error ?? "Subagent cancelled")
  // Older rows lack the snapshot. Replay their recorded job status and preserve the full report body.
  const state = input.status === "completed" && recovery.outstanding?.length ? "running" : input.status
  const formatted = formatBody(body, recovery.childSessionID, recovery.outstanding)
  yield* sessions.synthetic({
    ...(input.notificationID ? { id: input.notificationID } : {}),
    sessionID: recovery.parentSessionID,
    description: recovery.description,
    text: BackgroundResult.render(
      `kind="subagent" sessionID="${recovery.childSessionID}" state="${state}" description="${recovery.description}"`,
      formatted,
    ),
    metadata: { source: "subagent", childID: recovery.childSessionID, agent: recovery.agent, state: input.status },
  })
  HangDiagnostics.diagnostics.mark("notification.admitted", {
    parentID: recovery.parentSessionID,
    childID: recovery.childSessionID,
    messageID: input.notificationID,
    state: input.status,
  })
  if (input.notificationID) yield* jobs.completeBackground(input.notificationID, recovery.parentSessionID)
})

export const deliverLinked = Effect.fnUntraced(function* (
  children: SessionChild.Store,
  execution: SessionExecution.Interface,
  sessions: Pick<Session.Interface, "synthetic">,
  jobs: Pick<Job.Interface, "completeBackground">,
  link: SessionChild.Link,
  terminal?: Pick<Job.Info, "status">,
  outstanding?: ReadonlyArray<RunningBackgroundItem>,
  wake: Effect.Effect<unknown> = Effect.suspend(() =>
    execution.notify(link.parent_id, link.notification_id, children.notificationAncestry(link.parent_id)).pipe(Effect.orDie),
  ),
  notifications?: Semaphore.Semaphore,
) {
  yield* execution.awaitPrepared(link.parent_id)
  yield* execution.awaitIdle(link.parent_id)
  yield* execution.awaitIdle(link.child_id)
  if (notifications)
    yield* Effect.acquireRelease(notifications.take(1), () => notifications.release(1), { interruptible: true })
  const readOutcome = Effect.gen(function* () {
    if (terminal?.status !== "cancelled") return yield* children.result(link)
    if (yield* children.isCurrentPrompt(link)) return { status: "cancelled" as const, error: "Subagent cancelled" }
  })
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) yield* Effect.sleep(attempt === 1 ? "1 second" : "5 seconds")
    const current = yield* children.read(link.prompt_id)
    if (current?.notification_state === "delivered") {
      yield* jobs.completeBackground(link.notification_id, link.parent_id)
      yield* wake
      return true
    }
    const outcome = yield* readOutcome
    if (!outcome) return
    // Cancellation above checks the current prompt, but does not verify a child result.
    if (terminal?.status !== "cancelled")
      HangDiagnostics.diagnostics.mark("task.result.verified", {
        parentID: link.parent_id,
        childID: link.child_id,
        promptID: link.prompt_id,
        messageID: link.parent_message_id,
        callID: link.parent_call_id,
        state: outcome.status,
      })
    if (!(yield* children.claim(link))) return
    const body = outcome.status === "completed" ? outcome.output : outcome.error
    const delivered = yield* children
      .deliver(
        link,
        (commit) =>
          sessions.synthetic({
            commit,
            id: link.notification_id,
            sessionID: link.parent_id,
            resume: false,
            ...linkedPayload(link, outcome, outstanding),
          }),
        readOutcome.pipe(
          Effect.map(
            (current) =>
              current?.status === outcome.status &&
              (current.status === "completed" ? current.output : current.error) === body,
          ),
        ),
      )
      .pipe(
        Effect.onInterrupt(() => children.release(link)),
        Effect.exit,
      )
    if (Exit.isSuccess(delivered) && delivered.value) {
      HangDiagnostics.diagnostics.mark("notification.admitted", {
        parentID: link.parent_id,
        childID: link.child_id,
        promptID: link.prompt_id,
        messageID: link.notification_id,
        callID: link.parent_call_id,
        state: outcome.status,
      })
      yield* jobs.completeBackground(link.notification_id, link.parent_id)
      yield* wake
      return true
    }
    yield* children.release(link)
    if (Exit.isFailure(delivered) && Cause.hasInterrupts(delivered.cause))
      return yield* Effect.failCause(delivered.cause)
  }
}, Effect.scoped)

export function linkedPayload(
  link: SessionChild.Link,
  outcome: { status: "completed"; output: string } | { status: "error" | "cancelled"; error: string },
  outstanding?: ReadonlyArray<RunningBackgroundItem>,
) {
  const body = outcome.status === "completed" ? outcome.output : outcome.error
  const state = outcome.status === "completed" && outstanding?.length ? "running" : outcome.status
  return {
    description: link.description,
    text: BackgroundResult.render(
      `kind="subagent" sessionID="${link.child_id}" state="${state}" description="${link.description}"`,
      formatBody(body, link.child_id, outstanding),
    ),
    metadata: {
      source: "subagent",
      childID: link.child_id,
      agent: link.agent,
      promptID: link.prompt_id,
      parentMessageID: link.parent_message_id,
      parentCallID: link.parent_call_id,
      state: outcome.status,
    },
  }
}

export const deliverDeleted = Effect.fn("SubagentCompletion.deliverDeleted")(function* (
  children: SessionChild.Store,
  execution: SessionExecution.Interface,
  sessions: Pick<Session.Interface, "synthetic">,
  report: SessionChild.DeletedReport,
  notifications?: Semaphore.Semaphore,
) {
  const parentID = report.parent_id
  const valid = children.deletedReportEligible(report)
  yield* execution.awaitPrepared(parentID)
  for (;;) {
    if (yield* children.deletedReportDelivered(report)) return yield* children.finishDeletedReport(report)
    const state = yield* execution.withAdmission(parentID, (active) =>
      active
        ? Effect.succeed("busy" as const)
        : valid.pipe(Effect.map((ok) => (ok ? ("ready" as const) : ("blocked" as const)))),
    )
    if (state === "blocked") return
    if (state === "busy") {
      yield* execution.awaitIdle(parentID)
      continue
    }
    const changed = Symbol("Deleted child notice is no longer eligible")
    const admission = sessions
      .synthetic({
        sessionID: parentID,
        id: report.id,
        resume: false,
        ...report.payload,
        commit: () => valid.pipe(Effect.flatMap((ok) => (ok ? Effect.void : Effect.die(changed)))),
      })
      .pipe(
        Effect.as(true),
        Effect.catchDefect((error) => (error === changed ? Effect.succeed(false) : Effect.die(error))),
      )
    // Recheck at idle even if a competing execution already settled after the failed commit.
    if (!(yield* notifications ? notifications.withPermit(admission) : admission)) continue
    yield* execution.notify(parentID, report.id, children.deletedReportEligible(report, false), notifications)
    if (yield* children.deletedReportDelivered(report)) yield* children.finishDeletedReport(report)
    return
  }
})
