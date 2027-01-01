import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { env } from "node:process"
import { PermissionV1 } from "@opencode-ai/core/v1/permission"
import { Image } from "@/image/image"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Deferred, Duration, Effect, Exit, Layer, Context, Scope, Schema, Option, Semaphore } from "effect"
import * as Stream from "effect/Stream"
import { Agent } from "@/agent/agent"
import { Config } from "@/config/config"
import { withInstanceActivity } from "@/effect/instance-registry"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Snapshot } from "@/snapshot"
import { Session } from "./session"
import { bindMetrics } from "./limit-metrics"
import { SessionLimits } from "./limits"
import { LLM } from "./llm"
import { MessageV2 } from "./message-v2"
import { isOverflow } from "./overflow"
import { PartID } from "./schema"
import type { SessionID } from "./schema"
import { SessionRetry } from "./retry"
import { SessionStatus } from "./status"
import { SessionSummary } from "./summary"
import type { Provider } from "@/provider/provider"
import { Question } from "@/question"
import { errorMessage } from "@/util/error"
import { isRecord } from "@/util/record"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { Usage, type LLMEvent } from "@opencode-ai/llm"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { isDeepStrictEqual } from "node:util"

const DOOM_LOOP_THRESHOLD = 3

function nonzeroShellExit(tool: string, exit: unknown) {
  return tool === "bash" && typeof exit === "number" && Number.isInteger(exit) && exit !== 0
}
export type Result = "compact" | "stop" | "continue"

export interface Handle {
  readonly message: SessionV1.Assistant
  readonly toolCall: (toolCallID: string) => {
    readonly update: (
      update: (part: SessionV1.ToolPart) => SessionV1.ToolPart,
    ) => Effect.Effect<SessionV1.ToolPart | undefined>
    readonly complete: (output: {
      title: string
      metadata: Record<string, any>
      output: string
      attachments?: SessionV1.FilePart[]
    }) => Effect.Effect<void>
  }
  readonly process: (
    streamInput: LLM.StreamInput & { onUnsupportedDispatch?: () => Effect.Effect<void> },
  ) => Effect.Effect<Result>
}

type Input = {
  unattended?: boolean
  assistantMessage: SessionV1.Assistant
  sessionID: SessionID
  model: Provider.Model
}

export interface Interface {
  readonly create: (input: Input) => Effect.Effect<Handle>
}

type ToolCall = {
  partID: SessionV1.ToolPart["id"]
  messageID: SessionV1.ToolPart["messageID"]
  sessionID: SessionV1.ToolPart["sessionID"]
  done: Deferred.Deferred<void>
}

interface ProcessorContext extends Input {
  toolcalls: Record<string, ToolCall>
  shouldBreak: boolean
  snapshot: string | undefined
  blocked: boolean
  needsCompaction: boolean
  currentText: SessionV1.TextPart | undefined
  reasoningMap: Record<string, SessionV1.ReasoningPart>
}

type StreamEvent = LLMEvent

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionProcessor") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const session = yield* Session.Service
    const config = yield* Config.Service
    const snapshot = yield* Snapshot.Service
    const agents = yield* Agent.Service
    const llm = yield* LLM.Service
    const permission = yield* Permission.Service
    const plugin = yield* Plugin.Service
    const summary = yield* SessionSummary.Service
    const scope = yield* Scope.Scope
    const status = yield* SessionStatus.Service
    const image = yield* Image.Service
    const events = yield* EventV2Bridge.Service
    const database = yield* Database.Service
    const runtime = Option.getOrElse(
      yield* Effect.serviceOption(RuntimeLifecycle.Service),
      () => RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable(),
    )

    const create = Effect.fn("SessionProcessor.create")(function* (input: Input) {
      yield* bindMetrics(database, input.sessionID, input.model.limit.context)
      const unattended = input.unattended
      // Pre-capture snapshot before the LLM stream starts. The AI SDK
      // may execute tools internally before emitting start-step events,
      // so capturing inside the event handler can be too late.
      const fence = yield* runtime.ownershipFence(input.sessionID)
      yield* Effect.logInfo("snapshot initialization started", {
        sessionID: input.sessionID,
        messageID: input.assistantMessage.id,
        directory: input.assistantMessage.path.cwd,
        operation: "snapshot.track",
        phase: "snapshot-initialization",
        ownerLineage: runtime.identity.lineage,
        ownerInstance: runtime.identity.instance,
        fence,
      })
      const initialSnapshot = yield* snapshot.track().pipe(
        Effect.onExit((exit) =>
          Effect.logInfo("snapshot initialization exited", {
            sessionID: input.sessionID,
            messageID: input.assistantMessage.id,
            directory: input.assistantMessage.path.cwd,
            phase: "snapshot-initialization",
            ownerLineage: runtime.identity.lineage,
            ownerInstance: runtime.identity.instance,
            fence,
            outcome: Exit.isSuccess(exit) ? "success" : Cause.hasInterrupts(exit.cause) ? "interrupted" : "failure",
            hasDefects: Exit.isFailure(exit) && Cause.hasDies(exit.cause),
            interruptors: Exit.isFailure(exit) ? Array.from(Cause.interruptors(exit.cause)) : [],
            ...(Exit.isFailure(exit)
              ? RuntimeLifecycle.recoveryFailureFields(exit.cause, "snapshot-initialization")
              : {}),
            operation: "snapshot.track",
            rowTransitioned: false,
          }),
        ),
      )
      const ctx: ProcessorContext = {
        assistantMessage: input.assistantMessage,
        sessionID: input.sessionID,
        model: input.model,
        toolcalls: {},
        shouldBreak: false,
        snapshot: initialSnapshot,
        blocked: false,
        needsCompaction: false,
        currentText: undefined,
        reasoningMap: {},
      }
      let aborted = false
      const toolLock = yield* Semaphore.make(1)
      const earlyUpdates = new Map<string, Array<Parameters<ReturnType<Handle["toolCall"]>["update"]>[0]>>()
      const earlyCompletions = new Map<string, Parameters<ReturnType<Handle["toolCall"]>["complete"]>[0]>()
      const settled = new Set<string>()
      let closed = false
      let attempt = 0
      const toolCallKey = (id: string) => `${attempt}:${id}`

      const parse = (e: unknown) =>
        MessageV2.fromError(e, {
          providerID: input.model.providerID,
          aborted,
        })

      const settleToolCall = Effect.fn("SessionProcessor.settleToolCall")(function* (toolCallID: string) {
        const done = ctx.toolcalls[toolCallID]?.done
        delete ctx.toolcalls[toolCallID]
        earlyUpdates.delete(toolCallID)
        earlyCompletions.delete(toolCallID)
        settled.add(toolCallID)
        if (done) yield* Deferred.succeed(done, undefined).pipe(Effect.ignore)
      })

      const readToolCall = Effect.fn("SessionProcessor.readToolCall")(function* (toolCallID: string) {
        const call = ctx.toolcalls[toolCallID]
        if (!call) return undefined
        const part = yield* session.getPart({
          partID: call.partID,
          messageID: call.messageID,
          sessionID: call.sessionID,
        })
        if (!part || part.type !== "tool") {
          delete ctx.toolcalls[toolCallID]
          return undefined
        }
        return { call, part }
      })

      const updateToolCall = Effect.fn("SessionProcessor.updateToolCall")(function* (
        toolCallID: string,
        update: (part: SessionV1.ToolPart) => SessionV1.ToolPart,
      ) {
        if (closed || settled.has(toolCallID)) return undefined
        const match = yield* readToolCall(toolCallID)
        if (!match) {
          // SDK execution can report progress before the stream consumer registers the call.
          earlyUpdates.set(toolCallID, [...(earlyUpdates.get(toolCallID) ?? []), update])
          return undefined
        }
        const part = yield* session.updatePart(update(match.part))
        ctx.toolcalls[toolCallID] = {
          ...match.call,
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        return part
      })

      let checkLoop = false
      const completeToolCall = Effect.fn("SessionProcessor.completeToolCall")(function* (
        toolCallID: string,
        output: {
          title: string
          metadata: Record<string, any>
          output: string
          attachments?: SessionV1.FilePart[]
        },
      ) {
        if (closed || settled.has(toolCallID)) return
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status === "pending") {
          if (!earlyCompletions.has(toolCallID)) earlyCompletions.set(toolCallID, output)
          return
        }
        if (match.part.state.status !== "running") return
        yield* session.updatePart({
          ...match.part,
          state: {
            status: "completed",
            input: match.part.state.input,
            output: output.output,
            metadata: output.metadata,
            title: output.title,
            time: { start: match.part.state.time.start, end: Date.now() },
            attachments: output.attachments,
          },
        })
        if (nonzeroShellExit(match.part.tool, output.metadata?.exit)) checkLoop = true
        yield* runtime.progress(ctx.sessionID)
        yield* settleToolCall(toolCallID)
      })

      const failToolCall = Effect.fn("SessionProcessor.failToolCall")(function* (toolCallID: string, error: unknown) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return false
        yield* session.updatePart({
          ...match.part,
          state: {
            status: "error",
            input: match.part.state.input,
            error: errorMessage(error),
            // Keep metadata streamed while running so failures retain progress detail (e.g. execute's child calls).
            metadata: match.part.state.metadata,
            time: { start: match.part.state.time.start, end: Date.now() },
          },
        })
        if (error instanceof PermissionV1.RejectedError || error instanceof Question.RejectedError) {
          ctx.blocked = ctx.shouldBreak
        } else {
          checkLoop = true
        }
        yield* settleToolCall(toolCallID)
        return true
      })

      const finishReasoning = Effect.fn("SessionProcessor.finishReasoning")(function* (reasoningID: string) {
        if (!(reasoningID in ctx.reasoningMap)) return
        // oxlint-disable-next-line no-self-assign -- reactivity trigger
        ctx.reasoningMap[reasoningID].text = ctx.reasoningMap[reasoningID].text
        ctx.reasoningMap[reasoningID].time = { ...ctx.reasoningMap[reasoningID].time, end: Date.now() }
        yield* session.updatePart(ctx.reasoningMap[reasoningID])
        delete ctx.reasoningMap[reasoningID]
      })

      const ensureToolCall = Effect.fn("SessionProcessor.ensureToolCall")(function* (
        input: { id: string; name: string; providerExecuted?: boolean },
        toolCallID: string,
      ) {
        if (closed || settled.has(toolCallID)) return
        const existing = yield* readToolCall(toolCallID)
        if (existing) {
          if (!input.providerExecuted || existing.part.metadata?.providerExecuted) return existing
          const part = yield* session.updatePart({
            ...existing.part,
            metadata: { ...existing.part.metadata, providerExecuted: true },
          })
          ctx.toolcalls[toolCallID] = {
            ...existing.call,
            partID: part.id,
            messageID: part.messageID,
            sessionID: part.sessionID,
          }
          return { call: ctx.toolcalls[toolCallID], part }
        }
        const part = yield* session.updatePart({
          id: PartID.ascending(),
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.assistantMessage.sessionID,
          type: "tool",
          tool: input.name,
          callID: input.id,
          state: { status: "pending", input: {}, raw: "" },
          metadata: input.providerExecuted ? { providerExecuted: true } : undefined,
        } satisfies SessionV1.ToolPart)
        ctx.toolcalls[toolCallID] = {
          done: yield* Deferred.make<void>(),
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        const updates = earlyUpdates.get(toolCallID) ?? []
        earlyUpdates.delete(toolCallID)
        for (const update of updates) yield* updateToolCall(toolCallID, update)
        return { call: ctx.toolcalls[toolCallID], part }
      })

      const isFilePart = (value: unknown): value is SessionV1.FilePart => Schema.is(SessionV1.FilePart)(value)

      const toolResultOutput = (
        value: Extract<StreamEvent, { type: "tool-result" }>,
      ): { title: string; metadata: Record<string, any>; output: string; attachments?: SessionV1.FilePart[] } => {
        if (isRecord(value.result.value) && typeof value.result.value.output === "string") {
          return {
            title: typeof value.result.value.title === "string" ? value.result.value.title : value.name,
            metadata: isRecord(value.result.value.metadata) ? value.result.value.metadata : {},
            output: value.result.value.output,
            attachments: Array.isArray(value.result.value.attachments)
              ? value.result.value.attachments.filter(isFilePart)
              : undefined,
          }
        }
        return {
          title: value.name,
          metadata: value.result.type === "json" && isRecord(value.result.value) ? value.result.value : {},
          output:
            typeof value.result.value === "string" ? value.result.value : (JSON.stringify(value.result.value) ?? ""),
        }
      }

      const handleEvent = Effect.fnUntraced(function* (value: StreamEvent) {
        switch (value.type) {
          case "reasoning-start":
            if (value.id in ctx.reasoningMap) return
            ctx.reasoningMap[value.id] = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "reasoning",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.reasoningMap[value.id])
            return

          case "reasoning-delta":
            // Match dev: silently drop orphan deltas (no preceding reasoning-start).
            if (!(value.id in ctx.reasoningMap)) return
            ctx.reasoningMap[value.id].text += value.text
            if (value.providerMetadata) ctx.reasoningMap[value.id].metadata = value.providerMetadata
            yield* session.updatePartDelta({
              sessionID: ctx.reasoningMap[value.id].sessionID,
              messageID: ctx.reasoningMap[value.id].messageID,
              partID: ctx.reasoningMap[value.id].id,
              field: "text",
              delta: value.text,
            })
            return

          case "reasoning-end":
            if (value.providerMetadata && value.id in ctx.reasoningMap) {
              ctx.reasoningMap[value.id].metadata = value.providerMetadata
            }
            yield* finishReasoning(value.id)
            return

          case "tool-input-start":
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            yield* ensureToolCall(value, toolCallKey(value.id)).pipe(toolLock.withPermits(1))
            return

          case "tool-input-delta":
            yield* ensureToolCall(value, toolCallKey(value.id)).pipe(toolLock.withPermits(1))
            return

          case "tool-input-end": {
            yield* ensureToolCall(value, toolCallKey(value.id)).pipe(toolLock.withPermits(1))
            return
          }

          case "tool-call": {
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            const input = isRecord(value.input) ? value.input : { value: value.input }
            const toolCallID = toolCallKey(value.id)
            yield* Effect.gen(function* () {
              yield* ensureToolCall(value, toolCallID)
              yield* updateToolCall(toolCallID, (match) => ({
                ...match,
                tool: value.name,
                state:
                  match.state.status === "pending"
                    ? { status: "running", input, time: { start: Date.now() } }
                    : { ...match.state, input },
                metadata: match.metadata?.providerExecuted
                  ? { ...value.providerMetadata, providerExecuted: true }
                  : value.providerMetadata,
              }))
              const output = earlyCompletions.get(toolCallID)
              if (output) yield* completeToolCall(toolCallID, output)
            }).pipe(toolLock.withPermits(1))
            SessionLimits.refresh(ctx.sessionID)

            const parts = yield* MessageV2.parts(ctx.assistantMessage.id).pipe(
              Effect.provideService(Database.Service, database),
            )
            const recentParts = parts.slice(-DOOM_LOOP_THRESHOLD)

            if (
              recentParts.length !== DOOM_LOOP_THRESHOLD ||
              !recentParts.every(
                (part) =>
                  part.type === "tool" &&
                  part.tool === value.name &&
                  part.state.status !== "pending" &&
                  JSON.stringify(part.state.input) === JSON.stringify(input),
              )
            ) {
              return
            }

            if (unattended) {
              ctx.blocked = true
              return yield* Effect.fail(new Error(`Stopped unattended doom_loop: repeated ${value.name} call`))
            }
            const agent = yield* agents.get(ctx.assistantMessage.agent)
            yield* permission.ask({
              permission: "doom_loop",
              patterns: [value.name],
              sessionID: ctx.assistantMessage.sessionID,
              metadata: { tool: value.name, input },
              always: [value.name],
              ruleset: agent.permission,
            })
            return
          }

          case "tool-result": {
            if (value.result.type === "error") {
              yield* failToolCall(toolCallKey(value.id), value.result.value).pipe(toolLock.withPermits(1))
              return
            }
            const rawOutput = toolResultOutput(value)
            const normalized = yield* Effect.forEach(rawOutput.attachments ?? [], (attachment) =>
              attachment.mime.startsWith("image/")
                ? image.normalize(attachment).pipe(
                    Effect.catchIf(
                      (error) => error instanceof Image.ResizerUnavailableError,
                      () => Effect.succeed(attachment),
                    ),
                    Effect.exit,
                  )
                : Effect.succeed(Exit.succeed<SessionV1.FilePart>(attachment)),
            )
            const omitted = normalized.filter(Exit.isFailure).length
            const attachments = normalized.filter(Exit.isSuccess).map((item) => item.value)
            const output = {
              ...rawOutput,
              output:
                omitted === 0
                  ? rawOutput.output
                  : `${rawOutput.output}\n\n[${omitted} image${omitted === 1 ? "" : "s"} omitted: could not be resized below the image size limit.]`,
              attachments: attachments.length ? attachments : undefined,
            }
            yield* completeToolCall(toolCallKey(value.id), output).pipe(toolLock.withPermits(1))
            return
          }

          case "tool-error": {
            yield* failToolCall(toolCallKey(value.id), value.error ?? new Error(value.message)).pipe(
              toolLock.withPermits(1),
            )
            return
          }

          case "provider-error":
            throw new Error(value.message)

          case "step-start":
            if (!ctx.snapshot) ctx.snapshot = yield* snapshot.track()
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              snapshot: ctx.snapshot,
              type: "step-start",
            })
            return

          case "step-finish": {
            const completedSnapshot = yield* snapshot.track()
            yield* Effect.forEach(Object.keys(ctx.reasoningMap), finishReasoning)
            // Anthropic reports thinking blocks it removed before the model saw the
            // prompt. Prefix mismatches mean opencode changed history behind a signed
            // block; log them so the churn can be tracked down.
            const dropped = isRecord(value.providerMetadata?.anthropic)
              ? value.providerMetadata.anthropic.inputTransformations
              : undefined
            if (Array.isArray(dropped) && dropped.length > 0) {
              yield* Effect.logWarning("thinking blocks dropped by provider", {
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.id,
                model: ctx.model.id,
                transformations: JSON.stringify(dropped),
              })
            }
            const usage = Session.getUsage({
              model: ctx.model,
              usage: value.usage ?? new Usage({}),
              metadata: value.providerMetadata,
            })
            ctx.assistantMessage.finish = value.reason
            ctx.assistantMessage.cost += usage.cost
            ctx.assistantMessage.tokens = usage.tokens
            yield* session.updatePart({
              id: PartID.ascending(),
              reason: value.reason,
              snapshot: completedSnapshot,
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "step-finish",
              tokens: usage.tokens,
              cost: usage.cost,
            })
            yield* session.updateMessage(ctx.assistantMessage)
            SessionLimits.refresh(ctx.sessionID)
            yield* runtime.progress(ctx.sessionID)
            if (ctx.snapshot) {
              const patch = yield* snapshot.patch(ctx.snapshot)
              if (patch.files.length) {
                yield* session.updatePart({
                  id: PartID.ascending(),
                  messageID: ctx.assistantMessage.id,
                  sessionID: ctx.sessionID,
                  type: "patch",
                  hash: patch.hash,
                  files: patch.files,
                })
              }
              ctx.snapshot = undefined
            }
            if (env.OPENCODE_MANAGED_PROFILE !== "1")
              yield* summary
                .summarize({
                  sessionID: ctx.sessionID,
                  messageID: ctx.assistantMessage.parentID,
                })
                .pipe(Effect.ignore, withInstanceActivity, Effect.forkIn(scope))
            if (
              !ctx.assistantMessage.summary &&
              isOverflow({ cfg: yield* config.get(), tokens: usage.tokens, model: ctx.model })
            ) {
              ctx.needsCompaction = true
            }
            return
          }

          case "text-start":
            ctx.currentText = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "text",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.currentText)
            return

          case "text-delta":
            if (!ctx.currentText) return
            ctx.currentText.text += value.text
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePartDelta({
              sessionID: ctx.currentText.sessionID,
              messageID: ctx.currentText.messageID,
              partID: ctx.currentText.id,
              field: "text",
              delta: value.text,
            })
            return

          case "text-end":
            if (!ctx.currentText) return
            // oxlint-disable-next-line no-self-assign -- reactivity trigger
            ctx.currentText.text = ctx.currentText.text
            ctx.currentText.text = (yield* plugin.trigger(
              "experimental.text.complete",
              {
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.id,
                partID: ctx.currentText.id,
              },
              { text: ctx.currentText.text },
            )).text
            {
              const end = Date.now()
              ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
            }
            if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePart(ctx.currentText)
            ctx.currentText = undefined
            return

          case "finish":
            return
        }
      })

      const cleanup = Effect.fn("SessionProcessor.cleanup")(function* () {
        if (ctx.snapshot) {
          const patch = yield* snapshot.patch(ctx.snapshot)
          if (patch.files.length) {
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.sessionID,
              type: "patch",
              hash: patch.hash,
              files: patch.files,
            })
          }
          ctx.snapshot = undefined
        }

        if (ctx.currentText) {
          const end = Date.now()
          ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
          yield* session.updatePart(ctx.currentText)
          ctx.currentText = undefined
        }

        for (const part of Object.values(ctx.reasoningMap)) {
          const end = Date.now()
          yield* session.updatePart({
            ...part,
            time: { start: part.time.start ?? end, end },
          })
        }
        ctx.reasoningMap = {}

        yield* Effect.forEach(
          Object.values(ctx.toolcalls),
          (call) => Deferred.await(call.done).pipe(Effect.timeout("250 millis"), Effect.ignore),
          { concurrency: "unbounded" },
        )

        yield* Effect.gen(function* () {
          closed = true
          for (const toolCallID of Object.keys(ctx.toolcalls)) {
            const match = yield* readToolCall(toolCallID)
            if (!match) continue
            const part = match.part
            if (part.state.status === "completed" || part.state.status === "error") continue
            const end = Date.now()
            const metadata = "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {}
            yield* session.updatePart({
              ...part,
              state: {
                ...part.state,
                status: "error",
                error: "Tool execution aborted",
                metadata: { ...metadata, interrupted: true },
                time: { start: "time" in part.state ? part.state.time.start : end, end },
              },
            })
          }
          ctx.toolcalls = {}
          earlyUpdates.clear()
          earlyCompletions.clear()
        }).pipe(toolLock.withPermits(1))
        ctx.assistantMessage.time.completed = Date.now()
        yield* session.updateMessage(ctx.assistantMessage)
      })

      const halt = Effect.fn("SessionProcessor.halt")(function* (e: unknown) {
        yield* Effect.logError("process", {
          "session.id": input.sessionID,
          messageID: input.assistantMessage.id,
          ownerLineage: runtime.identity.lineage,
          ownerInstance: runtime.identity.instance,
          fence,
          ...RuntimeLifecycle.recoveryFailureFields(Cause.die(e), "provider-turn"),
          rowTransitioned: false,
        })
        const error = parse(e)
        if (SessionV1.ContextOverflowError.isInstance(error)) {
          if ((yield* config.get()).compaction?.auto === false && !ctx.assistantMessage.summary) {
            ctx.assistantMessage.error = error
            ctx.assistantMessage.finish = "error"
            yield* events.publish(Session.Event.Error, { sessionID: ctx.sessionID, error })
            yield* status.set(ctx.sessionID, { type: "idle" })
            return
          }
          ctx.needsCompaction = true
          yield* events.publish(Session.Event.Error, { sessionID: ctx.sessionID, error })
          return
        }
        ctx.assistantMessage.error = error
        yield* events.publish(Session.Event.Error, {
          sessionID: ctx.assistantMessage.sessionID,
          error: ctx.assistantMessage.error,
        })
        yield* status.set(ctx.sessionID, { type: "idle" })
      })

      const process = Effect.fn("SessionProcessor.process")(function* (
        streamInput: LLM.StreamInput & { onUnsupportedDispatch?: () => Effect.Effect<void> },
      ) {
        yield* Effect.logInfo("process", {
          "session.id": input.sessionID,
          messageID: input.assistantMessage.id,
        })
        ctx.needsCompaction = false
        ctx.shouldBreak = (yield* config.get()).experimental?.continue_loop_on_deny !== true
        let retry = false

        return yield* Effect.gen(function* () {
          yield* Effect.gen(function* () {
            if (retry) yield* Effect.sync(() => attempt++).pipe(toolLock.withPermits(1))
            retry = true
            ctx.currentText = undefined
            ctx.reasoningMap = {}
            yield* status.set(ctx.sessionID, { type: "busy" })
            const stream = llm.stream(streamInput)

            yield* stream.pipe(
              Stream.tap((event) => handleEvent(event)),
              Stream.takeUntil(() => ctx.needsCompaction),
              Stream.runDrain,
              Effect.tapError((error) =>
                Schema.is(Schema.Struct({ _tag: Schema.Literal("UnsupportedDispatch") }))(error)
                  ? (streamInput.onUnsupportedDispatch?.() ?? Effect.void)
                  : Effect.void,
              ),
            )
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                aborted = true
                if (!ctx.assistantMessage.error) {
                  yield* halt(new DOMException("Aborted", "AbortError"))
                }
              }),
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) => Effect.fail(Cause.squash(cause)),
            ),
            Effect.retry(
              SessionRetry.policy({
                provider: input.model.providerID,
                parse,
                set: (info) =>
                  Effect.gen(function* () {
                    yield* Effect.logInfo("restart diagnostic retry scheduled", {
                      sessionID: ctx.sessionID,
                      attempt: info.attempt,
                      provider: input.model.providerID,
                      retryAt: info.next,
                      remainingMs: Math.max(0, info.next - Date.now()),
                      message: info.message.slice(0, 200),
                      messageLength: info.message.length,
                      action: info.action,
                    })
                    yield* runtime.retry(ctx.sessionID, info.next, info.attempt)
                    yield* status.set(ctx.sessionID, {
                      type: "retry",
                      attempt: info.attempt,
                      message: info.message,
                      action: info.action,
                      next: info.next,
                    })
                  }),
                wait: (duration) =>
                  Effect.gen(function* () {
                    const waitMs = Duration.toMillis(duration)
                    yield* Effect.logInfo("restart diagnostic retry wait beginning", {
                      sessionID: ctx.sessionID,
                      provider: input.model.providerID,
                      waitMs,
                    })
                    const scheduled = status.get(ctx.sessionID)
                    const retryStatus = yield* scheduled
                    if (retryStatus.type !== "retry")
                      return yield* new RuntimeLifecycle.RuntimeDrainingError({ message: "Retry status was cleared" })
                    const outcome = yield* Effect.raceFirst(
                      Effect.sleep(duration).pipe(Effect.as("deadline" as const)),
                      Effect.raceFirst(
                        runtime
                          .awaitRetryWake(ctx.sessionID, retryStatus.attempt, retryStatus.next)
                          .pipe(Effect.as("manual" as const)),
                        runtime.awaitDraining.pipe(Effect.as("drain" as const)),
                      ),
                    )
                    const resumed = outcome !== "drain" ? yield* runtime.resumeRetry(ctx.sessionID) : undefined
                    yield* Effect.logInfo("restart diagnostic retry wait ended", {
                      sessionID: ctx.sessionID,
                      provider: input.model.providerID,
                      outcome:
                        outcome === "deadline"
                          ? "retry_deadline"
                          : outcome === "manual"
                            ? "manual_retry"
                            : "runtime_drain",
                      waitMs,
                      resumeRetry: resumed,
                    })
                    if (outcome === "drain" || !resumed) {
                      yield* new RuntimeLifecycle.RuntimeDrainingError({ message: "Runtime is draining" })
                    }
                    yield* status.set(ctx.sessionID, { type: "busy" })
                  }),
              }),
            ),
            Effect.catchIf(
              (error) => error instanceof RuntimeLifecycle.RuntimeDrainingError,
              () =>
                Effect.gen(function* () {
                  yield* Effect.logInfo("restart diagnostic RuntimeDrainingError consumed", {
                    sessionID: ctx.sessionID,
                    provider: input.model.providerID,
                  })
                }),
            ),
            Effect.catch(halt),
            Effect.ensuring(cleanup()),
          )

          if (ctx.needsCompaction) return "compact"
          if (ctx.blocked || ctx.assistantMessage.error) return "stop"
          if (unattended && checkLoop) {
            const { items } = yield* MessageV2.page({ sessionID: ctx.sessionID, limit: DOOM_LOOP_THRESHOLD }).pipe(
              Effect.provideService(Database.Service, database),
              Effect.orDie,
            )
            if (items.at(-1)?.info.id !== ctx.assistantMessage.id) return "continue"
            const steps = items.map(({ info, parts }) => {
              if (info.role !== "assistant" || info.parentID !== ctx.assistantMessage.parentID || info.error) return []
              return parts.filter((part) => part.type === "tool").map(({ tool, state }) => {
                const call = { tool, input: state.input }
                if (state.status !== "error" && state.status !== "completed") return call
                if (state.metadata?.interrupted) return call
                if (state.status === "error") return { ...call, error: state.error }
                const exit = state.metadata?.exit
                if (nonzeroShellExit(tool, exit)) return { ...call, exit, output: state.output }
                return call
              })
            })
            for (const last of steps.at(-1) ?? []) {
              if (!("error" in last || "exit" in last)) continue
              // Unrelated tools can run alongside a retry, but a step without it breaks the streak.
              const calls = steps
                .flatMap((step) => {
                  const matches = step.filter((call) => call.tool === last.tool && isDeepStrictEqual(call.input, last.input))
                  return matches.length ? matches : [undefined]
                })
                .slice(-DOOM_LOOP_THRESHOLD)
              if (calls.length < DOOM_LOOP_THRESHOLD || !calls.every((call) => isDeepStrictEqual(call, last))) continue
              const outcome = "exit" in last ? `exit ${last.exit}` : "failure"
              yield* halt(new Error(`Stopped unattended doom_loop: repeated ${last.tool} ${outcome}`))
              yield* session.updateMessage(ctx.assistantMessage)
              return "stop"
            }
          }
          return "continue"
        })
      })

      return {
        get message() {
          return ctx.assistantMessage
        },
        toolCall: (id) => {
          // Keep callbacks from an aborted execution bound to its original provider attempt.
          const key = toolCallKey(id)
          return {
            update: (update) => updateToolCall(key, update).pipe(toolLock.withPermits(1)),
            complete: (output) => completeToolCall(key, output).pipe(toolLock.withPermits(1)),
          }
        },
        process,
      } satisfies Handle
    })

    return Service.of({ create })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Session.node,
    Config.node,
    Snapshot.node,
    Agent.node,
    LLM.node,
    Permission.node,
    Plugin.node,
    SessionSummary.node,
    SessionStatus.node,
    Image.node,
    EventV2Bridge.node,
    Database.node,
  ],
})

export * as SessionProcessor from "./processor"
