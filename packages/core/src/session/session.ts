export * as Session from "./session.js"

import { ManagedTask } from "./managed-task.js"

import { DateTime, Effect, Fiber, Scope } from "effect"
import { and, eq, isNull } from "drizzle-orm"
import { SessionChildTable } from "./execution/sql.js"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { Permission } from "@opencode/schema/permission"
import { Event } from "@opencode/schema/event"
import { FSUtil } from "@opencode/util/fs-util"
import { Bus } from "../bus.js"
import { CodeModeAgents } from "../codemode/agents.js"
import { Database } from "../database/database.js"
import { Instance } from "../instance/service.js"
import { ShellResult } from "../shell/result.js"
import type { Skill } from "../skill.js"
import {
  BookmarkChildError,
  BusyError,
  ClosedError,
  CompactionConflictError,
  InboxConflictError,
  NotFoundError,
  PromptConflictError,
  SelectionError,
  ShellStartError,
  SyntheticConflictError,
} from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionExecution } from "./execution.js"
import { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import { SessionPrompt } from "./prompt.js"
import { SessionSelection } from "./selection.js"
import { CodeModeRepl } from "../codemode/repl.js"
import { ManagedInput } from "./managed-input.js"
import { SessionRevert } from "./revert.js"
import { SessionShell } from "./shell.js"
import { SessionWatch } from "./watch.js"
import { SessionSkill } from "./skill.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { McpActivation } from "./mcp-activation.js"
import { RuntimeDrainingError, SessionRetirement } from "./retirement.js"
import { ManagedProfile } from "../managed-profile.js"

const bookmarkLocks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

type PromptRequest = SessionPrompt.Input & {
  id?: SessionMessage.ID
  resume?: boolean
}

/**
 * Build once in the host Scope: `const sessions = yield* Session.make()`.
 * Use `sessions.forSession(id)` for handles that share host services and reload current state.
 */
export const make = Effect.fn("Session.make")(function* () {
  const bus = yield* Bus.Service
  const database = yield* Database.Service
  const repl = yield* CodeModeRepl.Service
  const store = yield* SessionStore.Service
  const instances = yield* Instance.Service
  const execution = yield* SessionExecution.Service
  const admission = yield* SessionInbox.Service
  const fs = yield* FSUtil.Service
  const scope = yield* Scope.Scope

  const get = Effect.fn("Session.get")(function* (sessionID: SessionSchema.ID) {
    const session = yield* store.get(sessionID)
    if (!session) return yield* new NotFoundError({ sessionID })
    return session
  })
  const requireOpen = (session: SessionSchema.Info) =>
    CodeModeAgents.isClosedWorker(session.id, session.metadata) || CodeModeAgents.isStopping(session.id)
      ? Effect.fail(new ClosedError({ sessionID: session.id }))
      : Effect.void
  const message = Effect.fn("Session.message")(function* (sessionID: SessionSchema.ID, messageID: SessionMessage.ID) {
    const stored = yield* store.message(messageID)
    return stored?.sessionID === sessionID ? stored.message : undefined
  })
  const view = Effect.fn("Session.view")(function* (sessionID: SessionSchema.ID, input: { idle: number }) {
    const session = yield* get(sessionID)
    if (
      session.time.idle === undefined ||
      input.idle > DateTime.toEpochMillis(session.time.idle) ||
      (session.time.viewed !== undefined && DateTime.toEpochMillis(session.time.viewed) >= input.idle)
    )
      return
    yield* bus.publish(SessionEvent.Viewed, { sessionID, idle: input.idle })
  })
  const rename = Effect.fn("Session.rename")(function* (sessionID: SessionSchema.ID, input: { title: string }) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.Renamed, { sessionID, title: input.title })
  })
  const setBookmarked = Effect.fn("Session.setBookmarked")(
    (sessionID: SessionSchema.ID, input: { bookmarked: boolean }) =>
      Effect.gen(function* () {
        const session = yield* get(sessionID)
        if (input.bookmarked && session.parentID) return yield* new BookmarkChildError({ sessionID })
        if ((session.experimental?.bookmarked ?? false) === input.bookmarked) return
        yield* bus.publish(SessionEvent.BookmarkChanged, { sessionID, bookmarked: input.bookmarked })
      }).pipe(bookmarkLocks.withLock(sessionID), Effect.uninterruptible),
  )
  const archive = Effect.fn("Session.archive")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (session.time.archived) return
    yield* bus.publish(SessionEvent.Archived, { sessionID })
  })
  const unarchive = Effect.fn("Session.unarchive")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (!session.time.archived) return
    yield* bus.publish(SessionEvent.Unarchived, { sessionID })
  })
  const setMetadata = Effect.fn("Session.setMetadata")(function* (
    sessionID: SessionSchema.ID,
    input: { metadata: SessionSchema.Metadata },
  ) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.MetadataUpdated, { sessionID, metadata: McpActivation.strip(input.metadata) ?? {} })
  })
  const setPermissions = Effect.fn("Session.setPermissions")(function* (
    sessionID: SessionSchema.ID,
    input: { permissions: Permission.Ruleset },
  ) {
    yield* get(sessionID)
    yield* bus.publish(SessionEvent.Permissions, { sessionID, permissions: input.permissions })
  })
  const switchAgent = Effect.fn("Session.switchAgent")(function* (
    sessionID: SessionSchema.ID,
    input: { agent: Agent.ID },
  ) {
    const session = yield* get(sessionID)
    // Without a stored agent the Session runs as its Location's default, which its last step records.
    const current =
      session.agent ??
      (yield* store.lastAssistantAfter({ sessionID }).pipe(Effect.orElseSucceed(() => undefined)))?.agent
    if (current === input.agent) return
    yield* bus.publish(SessionEvent.AgentSelected, { sessionID, agent: input.agent, previous: session.agent })
  })
  const switchModel = Effect.fn("Session.switchModel")(function* (
    sessionID: SessionSchema.ID,
    input: { model: Model.Ref },
  ) {
    const session = yield* get(sessionID)
    if (
      session.model?.providerID === input.model.providerID &&
      session.model.id === input.model.id &&
      (session.model.variant ?? "default") === (input.model.variant ?? "default")
    )
      return
    yield* bus.publish(SessionEvent.ModelSelected, { sessionID, model: input.model, previous: session.model })
  })
  const mutatePending = (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
    mutation: (input: {
      readonly id: SessionMessage.ID
      readonly sessionID: SessionSchema.ID
    }) => Effect.Effect<void, SessionInbox.LifecycleConflict>,
  ) =>
    mutation({ sessionID, id: inboxID }).pipe(
      Effect.catchTag("SessionInbox.LifecycleConflict", (error) =>
        Effect.gen(function* () {
          yield* get(sessionID)
          return yield* new InboxConflictError({
            sessionID,
            inboxID,
            ...(error.queueOwned ? { queueOwned: true } : {}),
          })
        }),
      ),
    )

  const inbox = Effect.fn("Session.inbox")(function* (sessionID: SessionSchema.ID) {
    yield* get(sessionID)
    return yield* admission.list(sessionID)
  })
  const cancelInbox = Effect.fn("Session.cancelInbox")(
    (sessionID: SessionSchema.ID, inboxID: SessionMessage.ID) => mutatePending(sessionID, inboxID, admission.cancel),
    Effect.uninterruptible,
  )
  const steerInbox = Effect.fn("Session.steerInbox")(function* (
    sessionID: SessionSchema.ID,
    inboxID: SessionMessage.ID,
  ) {
    let enqueued: number | undefined
    yield* mutatePending(sessionID, inboxID, (input) =>
      admission.steer(input, (seq) => {
        enqueued = seq
      }),
    )
    if (enqueued !== undefined) execution.steer?.(sessionID, enqueued)
    yield* execution.wake(sessionID, true)
  }, Effect.uninterruptible)
  const queueInbox = Effect.fn("Session.queueInbox")(
    (sessionID: SessionSchema.ID, inboxID: SessionMessage.ID) => mutatePending(sessionID, inboxID, admission.queue),
    Effect.uninterruptible,
  )
  const prompt = Effect.fn("Session.prompt")(
    (sessionID: SessionSchema.ID, input: PromptRequest, onAccepted?: Effect.Effect<void>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* ManagedInput.assert(input)
          const messageID = input.id ?? SessionMessage.ID.create()
          const managed = yield* ManagedTask.assertAdmission(database.db, sessionID, messageID, "user", input.text)
          yield* SessionRetirement.assertOpen(database.db, sessionID)
          yield* restore(execution.awaitPrepared(sessionID))
          const session = yield* get(sessionID)
          yield* requireOpen(session)
          let enqueued: number | undefined
          const admitted = yield* Effect.gen(function* () {
            const existing = yield* admission.reconcile({
              id: messageID,
              sessionID: session.id,
              type: "user",
              delivery: input.delivery ?? "steer",
            })
            if (existing) return existing
            // Preparation, the staged revert commit and admission share one acquisition of the session's location
            // services, so projections see its config whoever called prompt.
            return yield* Effect.gen(function* () {
              const live = (delivery?: SessionInbox.Delivery) =>
                input.resume !== false && delivery !== "queue" && execution.live
                  ? execution.live(sessionID)
                  : Effect.undefined
              const initial = managed ? undefined : yield* live(input.delivery)
              const first = managed
                ? undefined
                : yield* restore(SessionSelection.capture(session, input.selection, initial))
              const prepared = managed
                ? {
                    type: "user" as const,
                    payload: SessionInbox.UserPayload.make({ text: input.text }),
                    delivery: "steer" as const,
                  }
                : yield* restore(SessionPrompt.prepare({ session, agent: first?.agent, messageID, input }))
              // Commit a staged revert only after preparation succeeds, before admitting new work.
              if (session.revert) yield* SessionRevert.commit(bus, session)
              const stale = new Error("Prompt selection changed")
              for (let attempt = 0; attempt < 32; attempt++) {
                const current = attempt === 0 ? session : yield* get(sessionID)
                if (
                  current.location.directory !== session.location.directory ||
                  current.location.workspaceID !== session.location.workspaceID
                )
                  return yield* new SelectionError({ message: "Session moved during prompt preparation" })
                const source = attempt === 0 ? initial : yield* live(prepared.delivery)
                const selection =
                  managed || attempt === 0
                    ? first
                    : yield* restore(SessionSelection.capture(current, input.selection, source))
                if (selection?.agent !== first?.agent && prepared.payload.skills?.length)
                  return yield* new SelectionError({ message: "Skill agent changed during prompt preparation" })
                const item = selection ? { ...prepared, payload: { ...prepared.payload, selection } } : prepared
                const admitted = yield* admission
                  .admit({
                    id: messageID,
                    sessionID: session.id,
                    item,
                    validate: managed
                      ? undefined
                      : (seq) =>
                          Effect.gen(function* () {
                            const stored = yield* store.get(sessionID)
                            if (
                              !stored ||
                              stored.location.directory !== session.location.directory ||
                              stored.location.workspaceID !== session.location.workspaceID ||
                              !SessionSelection.same(stored, current) ||
                              !SessionSelection.same(yield* live(prepared.delivery), source)
                            )
                              return yield* Effect.die(stale)
                            enqueued = seq
                          }),
                    // Keep the first hook-prepared child input with the exact receipt.
                    commit: () =>
                      database.db
                        .update(SessionChildTable)
                        .set({ prepared: item.payload })
                        .where(
                          and(
                            eq(SessionChildTable.prompt_id, messageID),
                            eq(SessionChildTable.child_id, session.id),
                            isNull(SessionChildTable.prepared),
                          ),
                        )
                        .pipe(Effect.orDie, Effect.asVoid),
                  })
                  .pipe(Effect.catchDefect((error) => (error === stale ? Effect.undefined : Effect.die(error))))
                if (admitted) return admitted
              }
              return yield* new SelectionError({ message: "Prompt selection kept changing during admission" })
            }).pipe(
              instances.provide(session),
              Effect.provideService(Database.Service, database),
              Effect.provideService(FSUtil.Service, fs),
            )
          }).pipe(
            Effect.catchTag("SessionInbox.LifecycleConflict", () => new PromptConflictError({ sessionID, messageID })),
          )
          yield* SessionRetirement.assertOpen(database.db, sessionID)
          if (input.resume !== false) {
            if (admitted.delivery === "steer" && enqueued !== undefined) execution.steer?.(sessionID, enqueued)
            yield* execution.wake(sessionID, true)
          }
          // Checkpoint an accepted handoff before observing cancellation. Prompt preparation above stays interruptible.
          if (onAccepted) yield* onAccepted
          return admitted
        }),
      ),
  )
  const shell = Effect.fn("Session.shell")(function* (
    sessionID: SessionSchema.ID,
    input: { id?: SessionMessage.ID; command: string },
  ) {
    yield* ManagedTask.reject(database.db, sessionID)
    yield* SessionRetirement.assertOpen(database.db, sessionID)
    yield* execution.awaitPrepared(sessionID)
    const session = yield* get(sessionID)
    yield* requireOpen(session)
    // The server owns completion recording even if the submitting client disconnects.
    const running = yield* Effect.gen(function* () {
      const started = yield* SessionShell.start({ session, command: input.command }).pipe(
        Effect.provideService(Database.Service, database),
        Effect.provideService(Instance.Service, instances),
        Effect.tapError((error) =>
          error instanceof RuntimeDrainingError || error instanceof ManagedProfile.Error
            ? Effect.void
            : synthetic(sessionID, {
                text: `User shell command failed to start:\n${input.command}\n\n${error.message}`,
                description: input.command,
                metadata: { source: "shell", state: "error" },
                resume: false,
              }).pipe(
                Effect.catchTag("Session.NotFoundError", () => Effect.void),
                Effect.orDie,
              ),
        ),
        Effect.mapError((error) =>
          error instanceof RuntimeDrainingError || error instanceof ManagedProfile.Error
            ? error
            : new ShellStartError({ sessionID, message: error.message }),
        ),
      )
      // Unlike queue admission, this start already has the post-hook invocation.
      yield* bus.publish(
        SessionEvent.Shell.Started,
        {
          sessionID,
          shell: ShellResult.confirm(input.command, started.info),
        },
        { id: input.id ? Event.ID.make(input.id.replace(/^msg_/, "evt_")) : undefined },
      )
      const terminal = yield* started.result
      const preview = yield* started.output
      // Only a direct shell owns a terminal result. Queued shells continue under the drain's fence.
      yield* bus.publish(
        SessionEvent.Shell.Ended,
        { sessionID, shell: terminal.info, output: preview },
        {
          commit: () =>
            Effect.gen(function* () {
              const info = terminal.info
              if (info.status === "running" || (yield* SessionRetirement.blockingRoot(database.db, sessionID))) return
              const source = { sessionID, executionID: started.info.id }
              const event =
                info.status === "killed"
                  ? "cancelled"
                  : info.status === "exited" && info.exit === 0
                    ? "completed"
                    : "failed"
              yield* SessionWatch.capture(database.db, { ...source, event }).pipe(Effect.orDie)
              yield* SessionWatch.capture(database.db, { ...source, event: "idle" }).pipe(Effect.orDie)
            }),
        },
      )
      yield* execution.deliverWatches ?? Effect.void
      yield* synthetic(sessionID, {
        ...ShellResult.userNotification(terminal),
        resume: false,
      }).pipe(
        Effect.catchTag("Session.NotFoundError", () => Effect.void),
        Effect.orDie,
      )
    }).pipe(Effect.forkIn(scope, { startImmediately: true }))
    yield* Fiber.join(running)
  })
  const skill = Effect.fn("Session.skill")(function* (
    sessionID: SessionSchema.ID,
    input: { messageID?: SessionMessage.ID; skill: Skill.ID; resume?: boolean },
  ) {
    yield* ManagedTask.reject(database.db, sessionID)
    yield* execution.awaitPrepared(sessionID)
    const session = yield* get(sessionID)
    yield* requireOpen(session)
    const skill = yield* SessionSkill.get({ session, skill: input.skill }).pipe(
      Effect.provideService(Instance.Service, instances),
    )
    yield* bus.publish(
      SessionEvent.Skill.Activated,
      {
        sessionID,
        id: skill.id,
        name: skill.name,
        text: skill.content,
      },
      { id: input.messageID ? Event.ID.make(input.messageID.replace(/^msg_/, "evt_")) : undefined },
    )
    if (input.resume !== false)
      yield* execution
        .resume(sessionID)
        .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid)
  })
  const compact = Effect.fn("Session.compact")(function* (
    sessionID: SessionSchema.ID,
    input: { id?: SessionMessage.ID; delivery?: SessionInbox.Delivery },
  ) {
    yield* ManagedTask.reject(database.db, sessionID)
    yield* SessionRetirement.assertOpen(database.db, sessionID)
    yield* execution.awaitPrepared(sessionID)
    const session = yield* get(sessionID)
    yield* requireOpen(session)
    if (session.revert) yield* SessionRevert.commit(bus, session)
    const inputID = input.id ?? SessionMessage.ID.create()
    const admitted = yield* admission
      .admitCompaction({
        id: inputID,
        sessionID,
        delivery: input.delivery ?? "steer",
      })
      .pipe(
        Effect.catchTag("SessionInbox.LifecycleConflict", () => new CompactionConflictError({ sessionID, inputID })),
      )
    yield* SessionRetirement.assertOpen(database.db, sessionID)
    yield* execution.wake(sessionID, true)
    return admitted
  })
  const wait = Effect.fn("Session.wait")(function* (sessionID: SessionSchema.ID) {
    yield* get(sessionID)
    yield* execution.awaitIdle(sessionID)
  })
  const resume = Effect.fn("Session.resume")(function* (sessionID: SessionSchema.ID) {
    yield* SessionRetirement.assertOpen(database.db, sessionID)
    const session = yield* get(sessionID)
    yield* requireOpen(session)
    yield* execution.resume(sessionID)
  })
  const synthetic = Effect.fn("Session.synthetic")(
    (
      sessionID: SessionSchema.ID,
      input: {
        id?: SessionMessage.ID
        text: string
        description?: string
        metadata?: Record<string, unknown>
        delivery?: SessionInbox.Delivery
        resume?: boolean
        /** Internal SQL-only admission receipt. Never serialized into an inbox payload. */
        commit?: () => Effect.Effect<void>
      },
    ) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* ManagedTask.reject(database.db, sessionID)
          yield* SessionRetirement.assertOpen(database.db, sessionID)
          yield* get(sessionID)
          const inputID = input.id ?? SessionMessage.ID.create()
          const admittedInput = {
            type: "synthetic",
            payload: SessionInbox.SyntheticPayload.make({
              text: input.text,
              description: input.description,
              metadata: input.metadata,
            }),
            delivery: input.delivery ?? "steer",
          } satisfies SessionInbox.Item
          const admitted = yield* admission
            .admit({
              id: inputID,
              sessionID,
              item: admittedInput,
              commit: input.commit,
            })
            .pipe(
              Effect.catchTag(
                "SessionInbox.LifecycleConflict",
                () => new SyntheticConflictError({ sessionID, inputID }),
              ),
            )
          yield* SessionRetirement.assertOpen(database.db, sessionID)
          if (input.resume !== false && !(yield* get(sessionID)).revert) yield* execution.wake(sessionID)
          return admitted
        }),
      ),
  )
  const interrupt = Effect.fn("Session.interrupt")(
    (sessionID: SessionSchema.ID, options?: { readonly resume?: boolean }) =>
      Effect.uninterruptible(execution.interrupt(sessionID, options)),
  )
  const stage = Effect.fn("Session.revert.stage")(function* (
    sessionID: SessionSchema.ID,
    input: { messageID: SessionMessage.ID; files?: boolean; beforeRestore?: Effect.Effect<void> },
  ) {
    const session = yield* get(sessionID)
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    return yield* SessionRevert.stage({
      session,
      messageID: input.messageID,
      files: input.files,
      beforeRestore: (input.beforeRestore ?? Effect.void).pipe(
        Effect.andThen(Effect.sync(() => repl.forget(sessionID))),
      ),
    }).pipe(
      Effect.provideService(Instance.Service, instances),
      Effect.provideService(Database.Service, database),
      Effect.provideService(Bus.Service, bus),
    )
  })
  const clear = Effect.fn("Session.revert.clear")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    yield* SessionRevert.clear(session).pipe(
      Effect.provideService(Instance.Service, instances),
      Effect.provideService(Bus.Service, bus),
    )
    return yield* execution.wake(sessionID)
  })
  const commit = Effect.fn("Session.revert.commit")(function* (sessionID: SessionSchema.ID) {
    const session = yield* get(sessionID)
    if (yield* execution.isActive(sessionID)) return yield* new BusyError({ sessionID })
    return yield* SessionRevert.commit(bus, session)
  })
  const revert = { stage, clear, commit }
  const operations = {
    setBookmarked,
    get,
    message,
    view,
    rename,
    archive,
    unarchive,
    setMetadata,
    setPermissions,
    switchAgent,
    switchModel,
    inbox,
    prompt,
    synthetic,
    shell,
    skill,
    compact,
    wait,
    resume,
    interrupt,
    cancelInbox,
    steerInbox,
    queueInbox,
    revert,
  }

  const forSession = (sessionID: SessionSchema.ID) => {
    const get = operations.get.bind(undefined, sessionID)
    const message = operations.message.bind(undefined, sessionID)
    const view = operations.view.bind(undefined, sessionID)
    const rename = operations.rename.bind(undefined, sessionID)
    const setBookmarked = operations.setBookmarked.bind(undefined, sessionID)
    const archive = operations.archive.bind(undefined, sessionID)
    const unarchive = operations.unarchive.bind(undefined, sessionID)
    const setMetadata = operations.setMetadata.bind(undefined, sessionID)
    const setPermissions = operations.setPermissions.bind(undefined, sessionID)
    const switchAgent = operations.switchAgent.bind(undefined, sessionID)
    const switchModel = operations.switchModel.bind(undefined, sessionID)
    const inbox = operations.inbox.bind(undefined, sessionID)
    const prompt = operations.prompt.bind(undefined, sessionID)
    const synthetic = operations.synthetic.bind(undefined, sessionID)
    const shell = operations.shell.bind(undefined, sessionID)
    const skill = operations.skill.bind(undefined, sessionID)
    const compact = operations.compact.bind(undefined, sessionID)
    const wait = operations.wait.bind(undefined, sessionID)
    const resume = operations.resume.bind(undefined, sessionID)
    const interrupt = operations.interrupt.bind(undefined, sessionID)
    const cancelInbox = operations.cancelInbox.bind(undefined, sessionID)
    const steerInbox = operations.steerInbox.bind(undefined, sessionID)
    const queueInbox = operations.queueInbox.bind(undefined, sessionID)
    const stage = operations.revert.stage.bind(undefined, sessionID)
    const clear = operations.revert.clear.bind(undefined, sessionID)
    const commit = operations.revert.commit.bind(undefined, sessionID)
    const revert = { stage, clear, commit }

    return {
      id: sessionID,
      get,
      message,
      view,
      rename,
      setBookmarked,
      archive,
      unarchive,
      setMetadata,
      setPermissions,
      switchAgent,
      switchModel,
      inbox,
      prompt,
      synthetic,
      shell,
      skill,
      compact,
      wait,
      resume,
      interrupt,
      cancelInbox,
      steerInbox,
      queueInbox,
      revert,
    }
  }
  return { forSession, operations }
})

export type Handle = ReturnType<Effect.Success<ReturnType<typeof make>>["forSession"]>

// Mirrors the shell tool's in-memory preview safety limit.
