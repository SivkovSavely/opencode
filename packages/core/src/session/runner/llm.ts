export * as SessionRunnerLLM from "./llm.js"

import { ManagedTask } from "../managed-task.js"
import { reconcile } from "./reconciliation.js"

import { Message, SystemPart } from "@opencode/ai/effect"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { Cause, Effect, Exit, FiberMap, Layer } from "effect"
import { Database } from "../../database/database.js"
import { Bus } from "../../bus.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { ServerHandoff } from "../../codemode/handoff-signal.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { LocationLifecycle } from "../../location-lifecycle.js"
import { Environments } from "../../environments.js"
import { SessionCwd } from "../cwd.js"
import { InstructionState } from "../instruction-state.js"
import { SessionCompaction } from "../compaction.js"
import { CodeModeRepl } from "../../codemode/repl.js"
import { SessionContext } from "../context.js"
import { SessionEvent } from "../event.js"
import { SessionInbox } from "../inbox.js"
import { SessionBackground } from "../background.js"
import { Job } from "../../job.js"
import { SessionHistory } from "../history.js"
import { SessionHandoff } from "../handoff.js"
import { Model } from "../../model.js"
import { ModelResolver } from "../../model-resolver.js"
import { HandoffDispatch } from "../handoff-dispatch.js"
import { SessionModelRequest } from "../model-request.js"
import { SessionModelTransport } from "../model-transport.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionSelection } from "../selection.js"
import { SessionStore } from "../store.js"
import { SessionMessageTable } from "../sql.js"
import { SessionTitle } from "../title.js"
import { MediaLimit } from "../media-limit.js"
import { ThinkingSignature } from "../thinking-signature.js"
import { toSessionError } from "../to-session-error.js"
import { DrainResult, reach, Service, type Control, type Execution, type Interface, type Position } from "./index.js"
import { Snapshot } from "../../snapshot.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { aiClient } from "../../effect/app-node-platform.js"
import { StepFailedError } from "../error.js"
import { SessionRunnerRetry } from "./retry.js"
import { SessionStep } from "./step.js"
import { PersistentPty } from "../../persistent-pty/index.js"
import { ToolOutput } from "../../tool-output.js"
import { Plugin } from "../../plugin.js"
import { PluginHooks } from "../../plugin/hooks.js"
import { MAX_STEPS_PROMPT } from "./max-steps.js"
import { SessionQueueRuntime } from "../queue-runtime.js"
import type { SessionQueueStore } from "../queue-store.js"
import { RuntimeDrainingError } from "../retirement.js"
import { SessionExecutionToolTable } from "../execution/sql.js"

const MAX_MEDIA_RECOVERIES = 4

const CONTINUE_AFTER_OUTPUT_LIMIT =
  "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces."

type DrainInput = Parameters<Interface["drain"]>[0]

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const flags = yield* Flag.Service
    const lifecycle = yield* LocationLifecycle.Service
    const store = yield* SessionStore.Service
    const context = yield* SessionContext.Service
    const validate = yield* HandoffDispatch.validator
    const modelTransport = yield* SessionModelTransport.Service
    const database = yield* Database.Service
    const db = database.db
    const inbox = yield* SessionInbox.Service
    const compaction = yield* SessionCompaction.Service
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const jobs = yield* Job.Service
    const title = yield* SessionTitle.Service
    const steps = yield* SessionStep.make
    const cwd = yield* SessionCwd.make
    const pty = yield* PersistentPty.Service
    const handoff = yield* ServerHandoff.Service
    const repl = yield* CodeModeRepl.Service
    const mediaLimits = yield* MediaLimit.Service
    const signatures = yield* ThinkingSignature.Service
    const queue = yield* SessionQueueRuntime.Service
    const queueError = (error: SessionQueueStore.Failure) =>
      error instanceof RuntimeDrainingError
        ? error
        : new StepFailedError({ error: { type: `queue.${error.code}`, message: error.message } })
    // Title generation starts once input is visible and must not delay model execution.
    const titles = yield* FiberMap.make<SessionSchema.ID, void, never>()

    // Completes an assistant whose step never published a terminal, so its row cannot stay open.
    const settleAssistant = (sessionID: SessionSchema.ID, assistantMessageID: SessionMessage.ID) =>
      bus.publish(SessionEvent.Step.Failed, {
        sessionID,
        assistantMessageID,
        error: { type: "aborted", message: "Step interrupted" },
      })

    // Execution persists the terminal error. Setup defects can contain private config or plugin data.
    const setup = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.catchCause((cause): Effect.Effect<never, E | StepFailedError> => {
          if (!Cause.hasDies(cause) || Cause.hasInterrupts(cause)) return Effect.failCause(cause)
          return Effect.fail(
            new StepFailedError({
              error: { type: "session.setup", message: "Session setup failed before model execution" },
            }),
          )
        }),
      )

    // Each drain is one turn and starts its own trace, whatever fiber woke it.
    const drain = Effect.fn("SessionRunner.drain", { root: true })(function* (input: DrainInput) {
      const sessionID = input.sessionID
      yield* ManagedTask.assertRun(db, sessionID)
      const promotable = input.promotable ?? "input"
      const isolated = input.execution?.recovery === true
      let at: Position = input.at ?? { _tag: "Fresh", forced: false }
      // The step allowance. `at` carries it for a handoff: a mid-turn reset to step 1 always runs
      // that step, which records the next position, before the next handoff can happen.
      let step = at._tag === "Continue" ? at.step : 1
      let entering = true
      let saved: SessionSchema.Info | undefined
      if (!isolated && at._tag === "Fresh" && !at.forced) {
        const pending = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
        if (
          (pending._tag === "Empty" || pending._tag === "Parked") &&
          !(yield* queue.eligible(sessionID, promotable).pipe(Effect.mapError(queueError)))
        )
          return DrainResult.Complete({})
      }
      yield* setup(plugins.awaitActivation)
      const guard = input.execution?.guard.pipe(Effect.orDie) ?? Effect.void
      // Recheck after inbox/aggregate/SQL waits; interruption rolls control delivery back.
      const controlGuard = guard.pipe(Effect.andThen(input.execution?.checkpoint ?? Effect.void))
      const repair = settleStaleCompactions(sessionID, guard).pipe(
        Effect.andThen(settleStaleToolCalls(sessionID, guard)),
      )
      yield* input.execution ? input.execution.prepare(repair) : repair
      yield* input.execution?.ready ?? Effect.void
      const retained = input.execution && (yield* reconcile(database, input.execution))
      const recovery = retained?.reconciliation
      let previous = at._tag === "Continue" ? at.previous : undefined
      const pause = Effect.gen(function* () {
        const permit = input.execution?.managed
        if (!permit || !previous) return false
        while (yield* SessionHandoff.pauseActive(sessionID)) {
          yield* guard
          if (input.interruption?.()) return yield* Effect.interrupt
          if (yield* SessionHandoff.acknowledgePause(sessionID, permit, previous)) return true
          // Return to the inbox boundary for in-action delivery without subscribing.
          if (!isolated && (yield* SessionInbox.boundary(db, sessionID, "steer"))._tag === "Promote")
            return "replan" as const
          // Descendant cleanup can still be in flight after the root tool settles.
          yield* Effect.sleep(100)
        }
        return false
      }).pipe(Effect.provideService(Database.Service, database), Effect.orDie)

      const advanceToStep = Effect.fn("SessionRunner.advanceToStep")(() =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            while (true) {
              yield* input.execution?.checkpoint ?? Effect.void
              yield* input.execution?.guard ?? Effect.void
              if (lifecycle.isClosed()) {
                yield* restore(modelTransport.close(sessionID))
                return DrainResult.Reloaded({ at })
              }
              // Location entry and idle boundaries allow queued controls, not necessarily queued prompts.
              const pending: SessionInbox.Boundary = isolated
                ? { _tag: "Empty" }
                : yield* inbox.serialized(
                    sessionID,
                    Effect.gen(function* () {
                      const next = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
                      if (next._tag !== "Control") return next
                      const item = next.item
                      if (item.type === "compaction")
                        yield* bus.publishAll([
                          [
                            SessionEvent.InboxDelivered,
                            { sessionID, inboxID: item.id },
                            { commit: () => controlGuard },
                          ],
                          [SessionEvent.Compaction.Started, { sessionID, reason: "manual", inputID: item.id }],
                        ])
                      if (item.type === "move")
                        yield* Effect.gen(function* () {
                          yield* bus.publishAll([
                            [
                              SessionEvent.InboxDelivered,
                              { sessionID, inboxID: item.id },
                              { commit: () => controlGuard },
                            ],
                            [SessionEvent.Moved, { sessionID, ...item.payload }],
                          ])
                          yield* restore(modelTransport.close(sessionID))
                        })
                      return next
                    }),
                  )
              // Anything but a steer outside a turn starts a fresh one, with a fresh step allowance.
              const steered =
                pending._tag === "Control"
                  ? pending.item.delivery === "steer"
                  : pending._tag === "Promote" && pending.items[0].delivery === "steer"
              if (at._tag !== "Continue" && !steered) {
                entering = true
                step = 1
              }
              // The destination drain picks up unforced: the move itself was this boundary's work.
              if (pending._tag === "Control" && pending.item.type === "move")
                return DrainResult.Moved({ at: at._tag === "Fresh" ? { _tag: "Fresh", forced: false } : at })
              if (pending._tag === "Control") {
                const inputID = pending.item.id
                const compacted = yield* restore(
                  Effect.gen(function* () {
                    yield* plugins.awaitActivation
                    const selected = yield* context.select(sessionID)
                    const model = yield* context.resolveModel(selected.session, {
                      kind: "compaction",
                      agent: selected.agent.id,
                    })
                    // Preview updates without admitting them after the already-delivered compaction marker.
                    const history = yield* SessionHistory.preview(db, sessionID, selected.instructions, model.ref)
                    const result = yield* compaction.compact(
                      {
                        reason: "manual",
                        inputID,
                        context: {
                          session: selected.session,
                          agent: selected.agent,
                          tools: selected.tools,
                          model,
                          initial: history.initial,
                          messages: history.messages,
                        },
                      },
                      undefined,
                      input.execution,
                    )
                    if (result.status === "completed") mediaLimits.clearSession(sessionID)
                    return result
                  }).pipe(
                    Effect.catch((error) =>
                      bus.publish(SessionEvent.Compaction.Failed, {
                        sessionID,
                        reason: "manual",
                        inputID,
                        error: toSessionError(error),
                      }),
                    ),
                  ),
                ).pipe(Effect.exit)
                if (Exit.isFailure(compacted)) {
                  yield* bus.publish(SessionEvent.Compaction.Failed, {
                    sessionID,
                    reason: "manual",
                    error: Cause.hasInterruptsOnly(compacted.cause)
                      ? { type: "aborted", message: "Compaction cancelled" }
                      : { type: "compaction.failed", message: Cause.pretty(compacted.cause) },
                    inputID,
                  })
                  return yield* Effect.failCause(compacted.cause)
                }
                if (at._tag === "Fresh") at = { _tag: "Fresh", forced: false }
                continue
              }
              // Native controls and already-admitted native prompts own their boundary. In a turn
              // or when such a prompt is pending, compatibility may only deliver attached steers.
              const delivered = isolated
                ? { delivered: false, prompt: false }
                : yield* restore(
                    queue
                      .boundary(
                        sessionID,
                        at._tag === "Continue" || pending._tag === "Promote" ? "steer" : promotable,
                        controlGuard,
                        input.execution,
                      )
                      .pipe(Effect.mapError(queueError)),
                  )
              if (delivered.delivered && !delivered.prompt) {
                if (at._tag === "Fresh") at = { _tag: "Fresh", forced: false }
                continue
              }
              if (delivered.prompt) {
                // Commit to one native step before accepting another queued prompt, even on a Location handoff.
                step = 1
                if (pending._tag !== "Promote") {
                  at = { _tag: "Continue", step }
                  entering = false
                }
                while (true) {
                  const steer = yield* restore(
                    queue.boundary(sessionID, "steer", controlGuard, input.execution).pipe(Effect.mapError(queueError)),
                  )
                  if (!steer.delivered) break
                }
              }
              if (
                !isolated &&
                (at._tag === "BetweenTurns" || (at._tag === "Fresh" && !at.forced)) &&
                pending._tag !== "Promote"
              ) {
                // Control-only drains such as a manual compaction never ran the model, so they skip the hook.
                if (pending._tag === "Parked" || at._tag !== "BetweenTurns") return DrainResult.Complete({})
                // The Session would go idle; a plugin may admit input to keep this execution working.
                yield* restore(
                  SessionBackground.outstanding(jobs, store, sessionID).pipe(
                    Effect.flatMap((background) =>
                      hooks.trigger("session", "experimental.idle", { sessionID, background }),
                    ),
                  ),
                )
                const next = yield* SessionInbox.boundary(db, sessionID, reach(at, entering, promotable))
                if (
                  (next._tag === "Empty" || next._tag === "Parked") &&
                  !(yield* queue.eligible(sessionID, promotable).pipe(Effect.mapError(queueError)))
                )
                  return DrainResult.Complete({})
                continue
              }
              const ready = yield* restore(
                Effect.gen(function* () {
                  const user =
                    pending._tag === "Promote" ? pending.items.findLast((item) => item.type === "user") : undefined
                  const preview = user?.selection
                  const control = isolated
                    ? retained?.control
                    : at._tag === "Continue" && !user && !delivered.prompt
                      ? at.control
                      : undefined
                  const selected = yield* prepareContext(
                    sessionID,
                    preview,
                    user || delivered.prompt ? undefined : saved,
                    control,
                  )
                  // Delivery re-plans after preparation; only a fresh turn's entry may take a queued prompt.
                  const promoted = isolated
                    ? 0
                    : yield* inbox.promote(
                        sessionID,
                        entering && at._tag !== "Continue" ? promotable : "steer",
                        controlGuard,
                      )
                  // A control admitted during context preparation owns this boundary.
                  if (promoted === undefined) return undefined
                  if (
                    (promoted > 0 || delivered.prompt) &&
                    !selected.session.parentID &&
                    SessionTitle.isUntitled(selected.session)
                  )
                    yield* FiberMap.run(titles, sessionID, title.generate(sessionID), {
                      onlyIfMissing: true,
                    })
                  if (promoted > 0) step = 1
                  // The last user can change even if the preview survives and the batch size stays the same.
                  const actual = user && (yield* SessionContext.latestUser(db, sessionID))
                  const changed =
                    pending._tag === "Promote" &&
                    (promoted !== pending.items.length ||
                      (user && (actual?.id !== user.id || !SessionSelection.same(actual.selection, preview))))
                  const current =
                    changed || (promoted > 0 && !preview)
                      ? yield* prepareContext(sessionID, undefined, undefined, control)
                      : selected
                  if (promoted > 0 || delivered.prompt) input.execution?.select?.(current.intent)
                  return {
                    _tag: "Ready" as const,
                    context: yield* loadContext(current),
                  }
                }),
              )
              if (ready) return ready
            }
          }),
        ),
      )

      while (true) {
        const next = yield* advanceToStep()
        if (next._tag !== "Ready") return next
        yield* input.execution?.checkpoint ?? Effect.void
        yield* input.execution?.guard ?? Effect.void
        input.execution?.select?.({ agent: next.context.agent.id, model: next.context.model.ref })
        const result = yield* runStep(
          next.context,
          step,
          input.interruption,
          input.stopReason,
          input.execution,
          recovery,
          pause,
        ).pipe(Effect.tapCause(() => Effect.sync(() => input.execution?.select?.())))
        if (result === "paused")
          return DrainResult.Complete({ type: "paused", next: { _tag: "Continue", step, previous } })
        if (result === "replan") {
          at = { _tag: "Continue", step, control: next.context.control, previous }
          entering = false
          continue
        }
        const continuing = result.continuing
        previous = continuing && next.context.queueUser ? result.assistantMessageID : undefined
        if (previous && (yield* pause) === true)
          return DrainResult.Complete({ type: "paused", next: { _tag: "Continue", step: step + 1, previous } })
        if (!continuing) input.execution?.select?.()
        saved = continuing ? next.context.saved : undefined
        if (isolated && !continuing) {
          if (recovery) yield* recovery.resolved
          return DrainResult.Complete({})
        }
        step++
        at = continuing ? { _tag: "Continue", step, control: result.control, previous } : { _tag: "BetweenTurns" }
        entering = false
      }
    })

    const prepareContext = Effect.fn("SessionRunner.prepareContext")(function* (
      sessionID: SessionSchema.ID,
      preview?: SessionMessage.Selection,
      saved?: SessionSchema.Info,
      control?: Control,
    ) {
      // Plugins can reload mid-turn; each step and retry must read the settled agents, models and skills.
      yield* setup(plugins.awaitActivation)
      const selected = yield* setup(context.select(sessionID, preview, saved, control))
      if (control && !selected.control)
        return yield* new StepFailedError({
          error: { type: "handoff.stale_context", message: "Lost the controlled queue prompt" },
        })
      // A blocked initial instruction baseline must leave admitted input pending.
      yield* InstructionState.prepare(db, bus, selected.instructions, sessionID)
      return selected
    })

    const loadContext = Effect.fn("SessionRunner.loadContext")(function* (selected: SessionContext.Selection) {
      const loaded = yield* setup(context.load(selected))
      if (selected.replModeKey !== undefined && CodeModeRepl.needsEmptyNotice(loaded.messages)) {
        if (yield* repl.isEmpty(db, selected.session.id, selected.replModeKey)) {
          yield* bus.publish(SessionEvent.Synthetic, {
            sessionID: selected.session.id,
            text: CodeModeRepl.EMPTY_NOTICE,
            description: "Code Mode REPL reset",
            metadata: { notice: CodeModeRepl.NOTICE_KIND },
          })
          return yield* setup(context.load(selected))
        }
      }
      return loaded
    })

    /** Owns logical Step policy; each attempt owns its streaming, tools, and durable settlement. */
    const runStep = Effect.fn("SessionRunner.runStep")(function* (
      first: SessionContext.Loaded,
      step: number,
      interruption: DrainInput["interruption"],
      stopReason: DrainInput["stopReason"],
      execution?: Execution,
      recovery?: NonNullable<Effect.Success<ReturnType<typeof reconcile>>>["reconciliation"],
      pause: Effect.Effect<boolean | "replan"> = Effect.succeed(false),
    ) {
      const sessionID = first.session.id
      const admit = (execution?.guard ?? Effect.void).pipe(
        Effect.orDie,
        Effect.andThen(execution?.checkpoint ?? Effect.void),
      )
      let assistantMessageID = SessionMessage.ID.create()
      let preparedAssistant: SessionMessage.ID | undefined
      const boundary = Effect.fnUntraced(function* (continuing: boolean, blocked: boolean) {
        const permit = execution?.managed
        const userMessageID = first.queueUser
        if (!permit || !userMessageID || execution.recovery) return
        const next = yield* SessionHandoff.applyNext(sessionID, {
          permit,
          userMessageID,
          afterAssistantMessageID: assistantMessageID,
          validate,
          continuing,
          blocked,
        }).pipe(Effect.provideService(Database.Service, database), Effect.mapError(HandoffDispatch.failure))
        if (next) return { ...next, permit, userMessageID }
      })
      const retry = yield* SessionRunnerRetry.make(bus, sessionID, execution)
      let initial: SessionContext.Loaded | undefined = first
      let recoverOverflow = true
      let mediaRecoveries = MAX_MEDIA_RECOVERIES
      let recoverSignature = true
      let recoverContinuation = true
      let retryAttempt: number | undefined
      let started = false
      while (true) {
        yield* execution?.guard ?? Effect.void
        // Reuse boundary preparation once; retries refresh context without delivering more input.
        const loaded =
          initial ??
          (yield* prepareContext(sessionID, undefined, first.saved, first.control).pipe(
            Effect.flatMap(retryAttempt === undefined ? loadContext : (selected) => setup(context.load(selected))),
          ))
        initial = undefined
        const estimate = SessionCompaction.estimatePrompt(loaded)
        let stopped: "paused" | "replan" | undefined
        const stop =
          execution?.managed && loaded.queueUser
            ? pause.pipe(
                Effect.map((decision) => {
                  if (!decision) return false
                  stopped = decision === true ? "paused" : "replan"
                  return true
                }),
              )
            : undefined
        const compacted = yield* compaction.compact(
          { reason: "auto", context: loaded, estimate },
          admit,
          execution,
          stop,
        )
        if (stopped) return stopped
        if (compacted.status === "failed") return yield* new StepFailedError({ error: compacted.error })
        if (compacted.status === "completed") {
          mediaLimits.clearSession(sessionID)
          assistantMessageID = SessionMessage.ID.create()
          continue
        }
        yield* compaction.precompute(Effect.succeed(loaded), estimate, execution?.checkpoint)
        const stepLimitReached = loaded.agent.info.steps !== undefined && step >= loaded.agent.info.steps
        const tools = recovery
          ? recovery.tools(loaded.tools, loaded.intent?.format?.type === "json_schema")
          : loaded.tools
        const transcript = SessionModelRequest.baseTranscript({
          agent: loaded.agent.info,
          model: loaded.model,
          tools,
          initial: loaded.initial,
          messages: loaded.messages,
        })
        const dispatch =
          loaded.control &&
          HandoffDispatch.make(
            database,
            sessionID,
            loaded.control,
            assistantMessageID,
            loaded.model,
            preparedAssistant === assistantMessageID,
          )
        const prepared = yield* context.request
          .primary({
            session: loaded.session,
            agent: loaded.agent.id,
            model: loaded.model,
            tools,
            system: [
              ...transcript.system,
              ...(recovery ? [SystemPart.make(recovery.system)] : []),
              ...(loaded.intent?.system === undefined ? [] : [SystemPart.make(loaded.intent.system)]),
              ...(loaded.intent?.format?.type === "json_schema"
                ? [
                    SystemPart.make(
                      "When the task is complete, call StructuredOutput with the final result matching its schema.",
                    ),
                  ]
                : []),
            ],
            messages: stepLimitReached
              ? [...transcript.messages, Message.assistant(MAX_STEPS_PROMPT)]
              : transcript.messages,
            // Keep tool definitions on the final Step to preserve the provider's cached prefix.
            toolChoice: stepLimitReached ? "none" : undefined,
            webSocket: "session",
            inputTokens: estimate,
          })
          .pipe(
            setup,
            // The hook event holds every message from before images are bounded, screenshots included, and is a separate
            // copy once a plugin hook has rewritten it. The step and its tool callbacks live as long as the slowest tool,
            // so they keep only what they use.
            Effect.map((prepared) => ({
              request: prepared.request,
              options: prepared.options,
              retry: prepared.retry,
              executeTool: prepared.executeTool,
            })),
          )
        const activeCwd = yield* cwd.current(sessionID)
        const endsTurnTool =
          (yield* flags.enabled("codemode_agents")) &&
          CodeModeAgents.sessionMarker(loaded.session.id, loaded.session.metadata)?.structured === true
            ? CodeModeAgents.OUTPUT_TOOL
            : undefined
        let paused = false
        const outcome = yield* steps
          .attempt({
            dispatch,
            current: Effect.gen(function* () {
              const stored = yield* store.get(sessionID)
              if (
                !stored ||
                stored.location.directory !== loaded.session.location.directory ||
                stored.location.workspaceID !== loaded.session.location.workspaceID
              )
                return yield* Effect.interrupt
              if (lifecycle.isClosed()) return false
              if (!execution?.recovery && !started) {
                if ((yield* SessionInbox.boundary(db, sessionID, "steer"))._tag === "Promote") return false
                if (yield* queue.eligible(sessionID, "steer").pipe(Effect.orDie)) return false
              }
              yield* (execution?.guard ?? Effect.void).pipe(Effect.orDie)
              const decision = yield* pause
              paused = decision === true
              if (decision) return false
              execution?.select?.({ agent: loaded.agent.id, model: loaded.model.ref })
              return true
            }),
            execution,
            isLocationClosed: lifecycle.isClosed,
            interruption,
            stopReason,
            // Flag off sees exactly the daemon ticket, as on dev.
            handoffPrepared: () => pty.handoffPrepared() || (flags.current().full_codemode.enabled && handoff.active()),
            sessionID,
            assistantMessageID,
            agent: loaded.agent.id,
            model: loaded.model,
            prepared: {
              ...prepared,
              // A tool call can arrive during a reload; its permission check reads the session's agent.
              executeTool: (call) =>
                plugins.awaitActivation.pipe(
                  Effect.andThen((execution?.guard ?? Effect.void).pipe(Effect.orDie)),
                  Effect.andThen(Effect.suspend(() => prepared.executeTool(call))),
                ),
            },
            ...(endsTurnTool === undefined ? {} : { endsTurnTool }),
            retryAttempt,
            retry: (cause, error, proposed) =>
              retry.decide({
                cause,
                error,
                agent: loaded.agent.id,
                model: loaded.model.ref,
                hook: prepared.retry,
                retry: proposed,
              }),
            recoverContinuation,
            recoverOverflow: Effect.suspend(() =>
              recoverOverflow
                ? compaction
                    .compact({ reason: "overflow", context: loaded, estimate }, admit, execution, stop)
                    .pipe(Effect.map((result) => stopped !== undefined || result.status === "completed"))
                : Effect.succeed(false),
            ),
            recoverMedia: (failure, request) =>
              Effect.sync(() => {
                if (mediaRecoveries <= 0) return false
                const media = SessionModelRequest.measureMedia(request.messages)
                if (failure.details.kind === "media-limit") {
                  const detail = [failure.message, failure.reason.body]
                    .filter((v): v is string => Boolean(v))
                    .join("\n")
                  return mediaLimits.recordCountFailure(sessionID, loaded.model, detail, media.counts)
                }
                return mediaLimits.recordPayloadFailure(sessionID, loaded.model, media.bytes)
              }),
            recoverSignature: Effect.sync(() => {
              if (!recoverSignature) return false
              signatures.reject(loaded.model)
              return true
            }),
          })
          .pipe(
            Effect.provideService(Environment.CurrentWorkingDirectory, activeCwd),
            Effect.onError(() => boundary(false, true).pipe(Effect.ignore)),
          )
        if (stopped) return stopped
        retryAttempt = undefined
        if (dispatch?.prepared()) preparedAssistant = assistantMessageID
        started = true
        const completed = yield* SessionStep.Outcome.$match(outcome, {
          Replan: () => Effect.succeed("replan" as const),
          Completed: Effect.fnUntraced(function* (outcome) {
            if (loaded.intent?.format?.type === "json_schema") {
              const response = (yield* store.message(assistantMessageID))?.message
              const structured =
                response?.type === "assistant"
                  ? response.content.filter((part) => part.type === "tool" && part.name === "StructuredOutput")
                  : []
              const validFinish =
                response?.type === "assistant" &&
                (response.finish === "stop" || response.finish === "tool-calls") &&
                !response.error
              if (validFinish && structured.some((part) => part.type === "tool" && part.state.status === "completed"))
                return false
              const format = loaded.intent.format
              const previous = loaded.messages.slice(
                loaded.messages.findLastIndex((message) => message.type === "user") + 1,
              )
              const failures = previous.flatMap((message) =>
                message.type === "assistant"
                  ? message.content.filter(
                      (part) =>
                        part.type === "tool" && part.name === "StructuredOutput" && part.state.status === "error",
                    )
                  : [],
              ).length
              if (
                !validFinish ||
                !outcome.needsContinuation ||
                (structured.length > 0 && failures >= (format.retryCount ?? 2))
              )
                return yield* new StepFailedError({
                  error: {
                    type: "structured-output.invalid",
                    message: "The model did not produce a complete valid StructuredOutput result",
                  },
                })
            }
            // The Session is about to go idle, which leaves the background summary time to finish.
            if (!outcome.needsContinuation) {
              execution?.select?.()
              yield* compaction.precompute(
                store.context(sessionID).pipe(Effect.map((messages) => ({ ...loaded, messages }))),
                undefined,
                execution?.checkpoint,
              )
            }
            return outcome.needsContinuation
          }),
          Retry: Effect.fnUntraced(function* (outcome) {
            retryAttempt = outcome.decision.attempt
            yield* retry
              .wait({
                decision: outcome.decision,
                error: outcome.error,
                assistantMessageID,
              })
              .pipe(
                Effect.onInterrupt(() =>
                  outcome.freshAssistant || interruption?.() === "shutdown"
                    ? Effect.void
                    : settleAssistant(sessionID, assistantMessageID),
                ),
              )
            if (outcome.freshAssistant) assistantMessageID = SessionMessage.ID.create()
          }),
          OutputLimit: Effect.fn("SessionRunner.continueOutputLimit")(function* (outcome) {
            // The current response is included. User input or any other finish breaks the streak.
            const recent = yield* db
              .select({
                type: SessionMessageTable.type,
                finish: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.finish')`,
              })
              .from(SessionMessageTable)
              .where(
                and(
                  eq(SessionMessageTable.session_id, sessionID),
                  inArray(SessionMessageTable.type, ["user", "assistant"]),
                ),
              )
              .orderBy(desc(SessionMessageTable.seq))
              .limit(3)
              .all()
              .pipe(Effect.orDie)
            const exhausted =
              recent.length === 3 && recent.every((row) => row.type === "assistant" && row.finish === "length")
            if (exhausted)
              return yield* new StepFailedError({
                error: {
                  type: "output-limit",
                  message: "Response still truncated after two output token limit continuations",
                },
              })
            if (outcome.needsContinuation) return true
            yield* bus.publish(
              SessionEvent.Synthetic,
              { sessionID, text: CONTINUE_AFTER_OUTPUT_LIMIT },
              {
                commit: () => (execution?.guard ?? Effect.void).pipe(Effect.orDie),
              },
            )
            assistantMessageID = SessionMessage.ID.create()
          }),
          Compacted: Effect.fnUntraced(function* () {
            recoverOverflow = false
            mediaLimits.clearSession(sessionID)
            assistantMessageID = SessionMessage.ID.create()
          }),
          TrimMedia: Effect.fnUntraced(function* () {
            mediaRecoveries--
          }),
          RequireSignature: Effect.fnUntraced(function* () {
            recoverSignature = false
          }),
          RecoverFull: Effect.fnUntraced(function* () {
            recoverContinuation = false
          }),
        })
        if (completed === "replan") return paused ? ("paused" as const) : completed
        if (completed !== undefined)
          return { assistantMessageID, continuing: completed, control: yield* boundary(completed, !!interruption?.()) }
      }
    })

    const settleStaleCompactions = Effect.fn("SessionRunner.settleStaleCompactions")(function* (
      sessionID: SessionSchema.ID,
      guard: Effect.Effect<void>,
    ) {
      // A process death skips compaction finalizers. Include orphans behind a
      // completed checkpoint, and settle newest first to match event projection.
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "compaction"),
            sql`json_extract(${SessionMessageTable.data}, '$.status') = 'running'`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      for (const row of rows) {
        const message = yield* SessionHistory.decodeMessageRow(row)
        if (message.type !== "compaction") continue
        yield* bus.publish(
          SessionEvent.Compaction.Failed,
          {
            sessionID,
            reason: message.reason,
            inputID: message.id,
            error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
          },
          { commit: () => guard },
        )
      }
    })

    const settleStaleToolCalls = Effect.fn("SessionRunner.settleStaleToolCalls")(function* (
      sessionID: SessionSchema.ID,
      guard: Effect.Effect<void>,
    ) {
      for (const message of yield* SessionHistory.incompleteAssistants(db, sessionID)) {
        if (message.type !== "assistant") continue
        for (const tool of message.content) {
          if (tool.type !== "tool" || (tool.state.status !== "streaming" && tool.state.status !== "running")) continue
          const evidence = yield* db
            .select()
            .from(SessionExecutionToolTable)
            .where(
              and(
                eq(SessionExecutionToolTable.session_id, sessionID),
                eq(SessionExecutionToolTable.assistant_id, message.id),
                eq(SessionExecutionToolTable.call_id, tool.id),
              ),
            )
            .get()
            .pipe(Effect.orDie)
          const metadata = { ...(tool.state.status === "running" ? tool.state.metadata : {}), ...evidence?.metadata }
          const childID =
            tool.name === "subagent" && typeof metadata.sessionID === "string" ? metadata.sessionID : undefined
          const label = childID ? `${tool.name} (sessionID: ${childID})` : tool.name
          const retainedInput = evidence?.raw_input
          // A bare input start has no call, arguments, or progress to replay to the provider.
          const uncertain =
            tool.state.status === "running" ||
            tool.state.input !== "" ||
            !!retainedInput ||
            Object.keys(metadata).length > 0
          const failure = [
            SessionEvent.Tool.Failed,
            {
              sessionID,
              assistantMessageID: message.id,
              id: tool.id,
              error: uncertain
                ? {
                    type: "tool.uncertain",
                    message: `Tool execution was interrupted: ${label}. Its outcome is uncertain: it may have partially or fully executed. Inspect current state before repeating non-idempotent work. Any retained output is incomplete.`,
                  }
                : { type: "aborted", message: `Tool execution interrupted: ${label}` },
              ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
              executed: tool.executed === true,
            },
            {
              commit: () =>
                guard.pipe(
                  Effect.andThen(
                    evidence
                      ? db
                          .delete(SessionExecutionToolTable)
                          .where(
                            and(
                              eq(SessionExecutionToolTable.session_id, sessionID),
                              eq(SessionExecutionToolTable.assistant_id, message.id),
                              eq(SessionExecutionToolTable.call_id, tool.id),
                              eq(SessionExecutionToolTable.fence, evidence.fence),
                              eq(SessionExecutionToolTable.attempt_id, evidence.attempt_id),
                            ),
                          )
                          .pipe(Effect.orDie, Effect.asVoid)
                      : Effect.void,
                  ),
                ),
            },
          ] as const
          if (tool.state.status === "streaming" && retainedInput) {
            yield* bus.publishAll([
              [
                SessionEvent.Tool.Input.Ended,
                { sessionID, assistantMessageID: message.id, id: tool.id, text: retainedInput },
              ],
              failure,
            ])
            continue
          }
          yield* bus.publish(...failure)
        }
        yield* settleAssistant(sessionID, message.id)
      }
    })

    return Service.of({
      drain: (input) => drain(input).pipe(Effect.annotateSpans("session.id", input.sessionID)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Environment.node,
    Flag.node,
    LocationLifecycle.node,
    Environments.node,
    aiClient,
    SessionContext.node,
    Model.node,
    ModelResolver.node,
    SessionModelTransport.node,
    SessionStore.node,
    SessionInbox.node,
    SessionCompaction.node,
    Plugin.node,
    PluginHooks.node,
    Job.node,
    SessionTitle.node,
    MediaLimit.node,
    ThinkingSignature.node,
    Snapshot.node,
    PersistentPty.node,
    ServerHandoff.node,
    CodeModeRepl.node,
    ToolOutput.node,
    Database.node,
    SessionQueueRuntime.node,
  ],
})
