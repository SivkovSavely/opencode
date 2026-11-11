export * as SubagentCompletion from "./subagent-completion.js"

import { Cause, Effect, Exit } from "effect"
import type { Job } from "../job.js"
import type { Session } from "../session.js"
import type { SessionMessage } from "./message.js"
import type { SessionChild } from "./child.js"
import type { SessionExecution } from "./execution.js"
import { HangDiagnostics } from "../hang-diagnostics.js"

export const NO_TEXT = "Subagent completed without a text response."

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

export const deliver = Effect.fnUntraced(function* (
  sessions: Pick<Session.Interface, "synthetic">,
  jobs: Pick<Job.Interface, "completeBackground">,
  input: Pick<Job.Info, "status" | "output" | "error" | "notificationID"> & {
    recovery: Extract<Job.Recovery, { kind: "subagent" }>
    resume?: boolean
  },
) {
  if (input.status === "running") return
  const recovery = input.recovery
  const text =
    input.status === "completed"
      ? (input.output ?? NO_TEXT)
      : input.status === "error"
        ? (input.error ?? "Subagent failed")
        : "Subagent cancelled"
  yield* sessions.synthetic({
    ...(input.notificationID ? { id: input.notificationID } : {}),
    sessionID: recovery.parentSessionID,
    ...(input.resume === false ? { resume: false } : {}),
    description: recovery.description,
    text: `<subagent sessionID="${recovery.childSessionID}" state="${input.status}" description="${recovery.description}">\n${text}\n</subagent>`,
    metadata: { source: "subagent", childID: recovery.childSessionID, agent: recovery.agent, state: input.status },
  })
  HangDiagnostics.diagnostics.mark("notification.admitted", {
    parentID: recovery.parentSessionID,
    childID: recovery.childSessionID,
    messageID: input.notificationID,
    state: input.status,
  })
  if (input.notificationID) yield* jobs.completeBackground(input.notificationID)
})

export const deliverLinked = Effect.fnUntraced(function* (
  children: SessionChild.Store,
  execution: SessionExecution.Interface,
  sessions: Pick<Session.Interface, "synthetic">,
  jobs: Pick<Job.Interface, "completeBackground">,
  link: SessionChild.Link,
  terminal?: Pick<Job.Info, "status">,
) {
  yield* execution.awaitPrepared(link.parent_id)
  yield* execution.awaitIdle(link.parent_id)
  yield* execution.awaitIdle(link.child_id)
  const verified = yield* children.result(link)
  if (!verified) return
  HangDiagnostics.diagnostics.mark("task.result.verified", {
    parentID: link.parent_id,
    childID: link.child_id,
    promptID: link.prompt_id,
    callID: link.parent_call_id,
    state: verified.status,
  })
  const outcome =
    terminal?.status === "cancelled" ? { status: "cancelled" as const, error: "Subagent cancelled" } : verified
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) yield* Effect.sleep(attempt === 1 ? "1 second" : "5 seconds")
    const current = yield* children.read(link.prompt_id)
    if (current?.notification_state === "delivered") {
      yield* jobs.completeBackground(link.notification_id)
      yield* execution.notify(link.parent_id, link.notification_id)
      return
    }
    if (!(yield* children.claim(link))) return
    const delivered = yield* children
      .deliver(link, (commit) =>
        sessions.synthetic({
          commit,
          id: link.notification_id,
          sessionID: link.parent_id,
          resume: false,
          description: link.description,
          text: `<subagent sessionID="${link.child_id}" state="${outcome.status}" description="${link.description}">\n${outcome.status === "completed" ? outcome.output : outcome.error}\n</subagent>`,
          metadata: {
            source: "subagent",
            childID: link.child_id,
            agent: link.agent,
            promptID: link.prompt_id,
            parentMessageID: link.parent_message_id,
            parentCallID: link.parent_call_id,
            state: outcome.status,
          },
        }),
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
      })
      yield* jobs.completeBackground(link.notification_id)
      yield* execution.notify(link.parent_id, link.notification_id)
      return
    }
    yield* children.release(link)
    if (Exit.isFailure(delivered) && Cause.hasInterrupts(delivered.cause))
      return yield* Effect.failCause(delivered.cause)
  }
})
