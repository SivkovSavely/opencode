import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Session } from "./session"
import { SessionID, MessageID, PartID } from "./schema"
import { Provider } from "@/provider/provider"
import { ModelReference } from "@/provider/model-reference"
import { MessageV2 } from "./message-v2"
import { Token } from "@/util/token"
import { SessionProcessor } from "./processor"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import { NotFoundError } from "@/storage/storage"

import { Effect, Layer, Context, Schema, Option } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { SessionHandoffControl } from "@opencode-ai/core/session/handoff-control"
import { SessionCooperativePause } from "@opencode-ai/core/session/cooperative-pause"
import { SessionHandoffRecoveryQueue } from "@opencode-ai/core/session/handoff-recovery-queue"
import { SessionHandoffEnrollment } from "@opencode-ai/core/session/handoff-enrollment"
import { SessionHandoffNotification } from "@opencode-ai/core/session/handoff-notification"
import { InstanceState } from "@/effect/instance-state"
import { isOverflow as overflow, usable } from "./overflow"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { buildPrompt } from "@opencode-ai/core/session/compaction"
import { SessionCompactionEvent } from "@opencode-ai/schema/session-compaction-event"
import { sql } from "drizzle-orm"

export const Event = SessionCompactionEvent

export const PRUNE_MINIMUM = 20_000
export const PRUNE_PROTECT = 40_000
const TOOL_OUTPUT_MAX_CHARS = 2_000
const PRUNE_PROTECTED_TOOLS = ["skill"]
const MIN_PRESERVE_RECENT_TOKENS = 2_000
const MAX_PRESERVE_RECENT_TOKENS = 15_000
type Turn = {
  start: number
  end: number
  id: MessageID
}

type Tail = {
  start: number
  id: MessageID
}

type CompletedCompaction = {
  userIndex: number
  assistantIndex: number
  summary: string | undefined
}

const truncate = (value: string) =>
  value.length <= TOOL_OUTPUT_MAX_CHARS ? value : `${value.slice(0, TOOL_OUTPUT_MAX_CHARS)}\n[truncated]`

const serialize = (message: SessionV1.WithParts) => {
  if (message.info.role === "user") {
    const text = message.parts
      .filter((part): part is SessionV1.TextPart => part.type === "text" && !part.ignored)
      .map((part) => part.text)
      .filter(Boolean)
      .join("\n")
    const files = message.parts.flatMap((part) =>
      part.type === "file" ? [`[Attached ${part.mime}: ${part.filename ?? "file"}]`] : [],
    )
    return [...(text ? [`[User]: ${text}`] : []), ...files].join("\n")
  }
  const notices = (message.info.watchNotifications ?? []).map((notice) => `[Watch notification]: ${notice.text}`)
  const content = message.parts
    .flatMap((part) => {
      if (part.type === "text") return part.text ? [`[Assistant]: ${part.text}`] : []
      if (part.type === "reasoning") return part.text ? [`[Assistant reasoning]: ${part.text}`] : []
      if (part.type !== "tool") return []
      const call = `[Assistant tool call]: ${part.tool}(${JSON.stringify(part.state.input)})`
      if (part.state.status === "completed") {
        const attachments = (part.state.attachments ?? []).map(
          (item) => `[Attached ${item.mime}: ${item.filename ?? "file"}]`,
        )
        const output = part.state.time.compacted
          ? "[Old tool result content cleared]"
          : truncate([part.state.output, ...attachments].join("\n"))
        return [call, `[Tool result]: ${output}`]
      }
      if (part.state.status === "error") return [call, `[Tool error]: ${part.state.error}`]
      return [call]
    })
    .join("\n")
  return [...notices, content].filter(Boolean).join("\n")
}

function summaryText(message: SessionV1.WithParts) {
  const text = message.parts
    .filter((part): part is SessionV1.TextPart => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim()
  return text || undefined
}

function completedCompactions(messages: SessionV1.WithParts[]) {
  const users = new Map<MessageID, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (!msg.parts.some((part) => part.type === "compaction")) continue
    users.set(msg.info.id, i)
  }

  return messages.flatMap((msg, assistantIndex): CompletedCompaction[] => {
    if (msg.info.role !== "assistant") return []
    if (!msg.info.summary || !msg.info.finish || msg.info.error) return []
    const userIndex = users.get(msg.info.parentID)
    if (userIndex === undefined) return []
    return [{ userIndex, assistantIndex, summary: summaryText(msg) }]
  })
}

function preserveRecentBudget(input: { cfg: ConfigV1.Info; model: Provider.Model }) {
  return (
    input.cfg.compaction?.preserve_recent_tokens ??
    Math.min(MAX_PRESERVE_RECENT_TOKENS, Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.floor(usable(input) * 0.25)))
  )
}

function turns(messages: SessionV1.WithParts[]) {
  const result: Turn[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (msg.parts.some((part) => part.type === "compaction")) continue
    result.push({
      start: i,
      end: messages.length,
      id: msg.info.id,
    })
  }
  for (let i = 0; i < result.length - 1; i++) {
    result[i].end = result[i + 1].start
  }
  return result
}

function splitTurn(input: {
  messages: SessionV1.WithParts[]
  turn: Turn
  model: Provider.Model
  budget: number
  estimate: (input: { messages: SessionV1.WithParts[]; model: Provider.Model }) => Effect.Effect<number>
}) {
  return Effect.gen(function* () {
    if (input.budget <= 0) return undefined
    if (input.turn.end - input.turn.start <= 1) return undefined
    for (let start = input.turn.start + 1; start < input.turn.end; start++) {
      const size = yield* input.estimate({
        messages: input.messages.slice(start, input.turn.end),
        model: input.model,
      })
      if (size > input.budget) continue
      return {
        start,
        id: input.messages[start]!.info.id,
      } satisfies Tail
    }
    return undefined
  })
}

export interface Interface {
  readonly isOverflow: (input: {
    tokens: SessionV1.Assistant["tokens"]
    model: Provider.Model
  }) => Effect.Effect<boolean>
  readonly prune: (input: { sessionID: SessionID }) => Effect.Effect<void>
  readonly process: (input: {
    parentID: MessageID
    messages: SessionV1.WithParts[]
    sessionID: SessionID
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<"continue" | "stop">
  readonly create: (input: {
    sessionID: SessionID
    agent: string
    model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
    format?: SessionV1.User["format"]
    auto: boolean
    overflow?: boolean
    sourceUserMessageID?: MessageID
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionCompaction") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const session = yield* Session.Service
    const agents = yield* Agent.Service
    const plugin = yield* Plugin.Service
    const processors = yield* SessionProcessor.Service
    const provider = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service

    const isOverflow = Effect.fn("SessionCompaction.isOverflow")(function* (input: {
      tokens: SessionV1.Assistant["tokens"]
      model: Provider.Model
    }) {
      return overflow({
        cfg: yield* config.get(),
        tokens: input.tokens,
        model: input.model,
        outputTokenMax: flags.outputTokenMax,
      })
    })

    const estimate = Effect.fn("SessionCompaction.estimate")(function* (input: {
      messages: SessionV1.WithParts[]
      model: Provider.Model
    }) {
      const msgs = yield* MessageV2.toModelMessagesEffect(input.messages, input.model)
      return Token.estimate(JSON.stringify(msgs))
    })

    const select = Effect.fn("SessionCompaction.select")(function* (input: {
      messages: SessionV1.WithParts[]
      cfg: ConfigV1.Info
      model: Provider.Model
    }) {
      const limit = input.cfg.compaction?.tail_turns
      if (limit !== undefined && limit <= 0) return { head: input.messages, tail_start_id: undefined }
      const budget = preserveRecentBudget({ cfg: input.cfg, model: input.model })
      const all = turns(input.messages)
      if (!all.length) return { head: input.messages, tail_start_id: undefined }
      const recent = limit === undefined ? all : all.slice(-limit)

      let total = 0
      let keep: Tail | undefined
      for (let i = recent.length - 1; i >= 0; i--) {
        const turn = recent[i]!
        // estimate lazily so cost stays proportional to the retained tail, not the whole session
        const size = yield* estimate({
          messages: input.messages.slice(turn.start, turn.end),
          model: input.model,
        })
        if (total + size <= budget) {
          total += size
          keep = { start: turn.start, id: turn.id }
          continue
        }
        const remaining = budget - total
        const split = yield* splitTurn({
          messages: input.messages,
          turn,
          model: input.model,
          budget: remaining,
          estimate,
        })
        if (split) keep = split
        else if (!keep) {
          yield* Effect.logInfo("tail fallback", { budget, size, total })
        }
        break
      }

      if (!keep || keep.start === 0) return { head: input.messages, tail_start_id: undefined }
      return {
        head: input.messages.slice(0, keep.start),
        tail_start_id: keep.id,
      }
    })

    // goes backwards through parts until there are PRUNE_PROTECT tokens worth of tool
    // calls, then erases output of older tool calls to free context space
    const prune = Effect.fn("SessionCompaction.prune")(function* (input: { sessionID: SessionID }) {
      const cfg = yield* config.get()
      if (!cfg.compaction?.prune) return
      yield* Effect.logInfo("pruning")

      const msgs = yield* session
        .messages({ sessionID: input.sessionID })
        .pipe(Effect.catchIf(NotFoundError.isInstance, () => Effect.succeed(undefined)))
      if (!msgs) return

      let total = 0
      let pruned = 0
      const toPrune: SessionV1.ToolPart[] = []
      let turns = 0

      loop: for (let msgIndex = msgs.length - 1; msgIndex >= 0; msgIndex--) {
        const msg = msgs[msgIndex]
        if (msg.info.role === "user") turns++
        if (turns < 2) continue
        if (msg.info.role === "assistant" && msg.info.summary) break loop
        for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
          const part = msg.parts[partIndex]
          if (part.type !== "tool") continue
          if (part.state.status !== "completed") continue
          if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue
          if (part.state.time.compacted) break loop
          const estimate = Token.estimate(part.state.output)
          total += estimate
          if (total <= PRUNE_PROTECT) continue
          pruned += estimate
          toPrune.push(part)
        }
      }

      yield* Effect.logInfo("found", { pruned, total })
      if (pruned > PRUNE_MINIMUM) {
        for (const part of toPrune) {
          if (part.state.status === "completed") {
            part.state.time.compacted = Date.now()
            yield* session.updatePart(part)
          }
        }
        yield* Effect.logInfo("pruned", { count: toPrune.length })
      }
    })

    const processCompaction = Effect.fn("SessionCompaction.process")(function* (input: {
      parentID: MessageID
      messages: SessionV1.WithParts[]
      sessionID: SessionID
      auto: boolean
      overflow?: boolean
    }) {
      const parent = input.messages.findLast((m) => m.info.id === input.parentID)
      if (!parent || parent.info.role !== "user") {
        throw new Error(`Compaction parent must be a user message: ${input.parentID}`)
      }
      const userMessage = parent.info
      const ctx = yield* InstanceState.context
      const action = input.auto
        ? yield* SessionHandoffNotification.context(database, input.sessionID, input.parentID).pipe(Effect.orDie)
        : undefined
      const compactionPart = parent.parts.find((part): part is SessionV1.CompactionPart => part.type === "compaction")

      let messages = input.messages
      let replay:
        | {
            info: SessionV1.User
            parts: SessionV1.Part[]
            notices: string[]
          }
        | undefined
      if (input.overflow) {
        const idx = input.messages.findIndex((m) => m.info.id === input.parentID)
        for (let i = idx - 1; i >= 0; i--) {
          const msg = input.messages[i]
          if (msg.info.role === "user" && !msg.parts.some((p) => p.type === "compaction")) {
            const notices = input.messages.slice(i + 1, idx).flatMap(({ info }) =>
              info.role === "assistant" ? (info.watchNotifications ?? []).map((notice) => notice.text) : [],
            )
            replay = { info: msg.info, parts: msg.parts, notices }
            messages = input.messages.slice(0, i)
            break
          }
        }
        const hasContent =
          replay && messages.some((m) => m.info.role === "user" && !m.parts.some((p) => p.type === "compaction"))
        if (!hasContent) {
          replay = undefined
          messages = input.messages
        }
      }

      const agent = yield* agents.get("compaction")
      const fallback = action?.selection ?? userMessage.model
      const model = agent.model
        ? yield* provider.getModel(agent.model.providerID, agent.model.modelID).pipe(Effect.orDie)
        : yield* provider
            .getModel(ProviderV2.ID.make(fallback.providerID), ModelV2.ID.make(fallback.modelID))
            .pipe(Effect.orDie)
      const variant = agent.model ? (agent.variant ?? "default") : (fallback.variant ?? "default")
      if (agent.model) ModelReference.validateVariant(model, agent.variant)
      if (action && variant !== "default" && !model.variants?.[variant])
        throw new Error("unsupported_variant: compaction selection is unavailable")
      const configuredSelection = agent.model
        ? { providerID: agent.model.providerID, modelID: agent.model.modelID, variant: agent.variant ?? "default" }
        : null
      const dispatchSelection = { providerID: model.providerID, modelID: model.id, variant }
      const cfg = yield* config.get()
      const history = compactionPart && messages.at(-1)?.info.id === input.parentID ? messages.slice(0, -1) : messages
      const prior = completedCompactions(history)
      const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
      const previousSummary = prior.at(-1)?.summary
      const selected = yield* select({
        messages: history.filter((_, index) => !hidden.has(index)),
        cfg,
        model,
      })
      // Allow plugins to inject context or replace compaction prompt.
      const compacting = yield* plugin.trigger(
        "experimental.session.compacting",
        { sessionID: input.sessionID },
        { context: [], prompt: undefined },
      )
      const msgs = structuredClone(selected.head)
      yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })
      const conversation = msgs.map(serialize).filter(Boolean).join("\n\n")
      const nextPrompt =
        compacting.prompt ??
        [
          buildPrompt({
            previousSummary,
            context: [conversation],
          }),
          ...compacting.context,
        ]
          .filter(Boolean)
          .join("\n\n")
      const msg: SessionV1.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: input.parentID,
        sessionID: input.sessionID,
        mode: "compaction",
        agent: "compaction",
        variant: action ? (variant === "default" ? undefined : variant) : userMessage.model.variant,
        summary: true,
        path: {
          cwd: ctx.directory,
          root: ctx.worktree,
        },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: model.id,
        providerID: model.providerID,
        time: {
          created: Math.max(Date.now(), userMessage.time.created + 1),
        },
      }
      const dispatch = yield* database.db
        .transaction(
          () =>
            Effect.gen(function* () {
              if (yield* SessionCooperativePause.active(database, input.sessionID)) return false
              const held = yield* database.db.get<{ worker_held: number }>(sql`
                SELECT worker_held FROM session_queue_state WHERE session_id = ${input.sessionID}`)
              if (held?.worker_held) return false
              yield* session.updateMessage(msg)
              if (action)
                yield* SessionHandoffControl.summary(
                  database,
                  input.sessionID,
                  msg.id,
                  input.parentID,
                  configuredSelection,
                  dispatchSelection,
                  false,
                )
              return true
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
      if (!dispatch) return "continue"
      const processor = yield* processors.create({
        assistantMessage: msg,
        sessionID: input.sessionID,
        model,
      })
      let dispatched = false
      let dispatchBlocked = false
      const dispatchBoundary = () =>
        database.db.transaction(
          () =>
            Effect.gen(function* () {
              const held = yield* database.db.get<{ worker_held: number }>(sql`
                SELECT worker_held FROM session_queue_state WHERE session_id = ${input.sessionID}`)
              if (held?.worker_held) {
                dispatchBlocked = true
                return yield* new RuntimeLifecycle.RuntimeDrainingError({ message: "Worker is held" })
              }
              if (yield* SessionCooperativePause.active(database, input.sessionID)) {
                dispatchBlocked = true
                return yield* new RuntimeLifecycle.RuntimeDrainingError({ message: "Session is paused" })
              }
              dispatched = true
            }),
          { behavior: "immediate" },
        )
      const result = yield* processor.process({
        user: action
          ? {
              ...userMessage,
              model: {
                providerID: model.providerID,
                modelID: model.id,
                variant: variant === "default" ? undefined : variant,
              },
            }
          : userMessage,
        ...(action?.enrolled
          ? {
              expectedSelection: dispatchSelection,
              onDispatch: () =>
                database.db
                  .transaction(
                    () =>
                      Effect.gen(function* () {
                        yield* SessionHandoffControl.summary(
                          database,
                          input.sessionID,
                          msg.id,
                          input.parentID,
                          configuredSelection,
                          dispatchSelection,
                          true,
                        )
                        yield* dispatchBoundary()
                      }),
                    { behavior: "immediate" },
                  )
                  .pipe(Effect.catchTag("SqlError", Effect.die)),
              onUnsupportedDispatch: () =>
                SessionHandoffControl.unsupportedDispatch(database, action).pipe(Effect.orDie),
            }
          : {}),
        ...(action?.enrolled ? {} : { beforeDispatch: dispatchBoundary }),
        agent,
        sessionID: input.sessionID,
        tools: {},
        system: [],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: [
                  nextPrompt,
                  ...(compacting.prompt ? ["The following is the conversation history:", conversation] : []),
                ]
                  .filter(Boolean)
                  .join("\n\n"),
              },
            ],
          },
        ],
        model,
      })
      if (!dispatched) {
        if (dispatchBlocked) {
          yield* session.removeMessage({ sessionID: input.sessionID, messageID: msg.id })
          return "continue"
        }
        return "stop"
      }
      if (dispatchBlocked) return "stop"

      if (result === "compact") {
        processor.message.error = new SessionV1.ContextOverflowError({
          message: replay
            ? "Conversation history too large to compact - exceeds model context limit"
            : "Session too large to compact - context exceeds model limit even after stripping media",
        }).toObject()
        processor.message.finish = "error"
        yield* session.updateMessage(processor.message)
        return "stop"
      }

      if (compactionPart && selected.tail_start_id && compactionPart.tail_start_id !== selected.tail_start_id) {
        yield* session.updatePart({
          ...compactionPart,
          tail_start_id: selected.tail_start_id,
        })
      }

      if (result === "continue" && input.auto) {
        if (replay) {
          yield* database.db
            .transaction(
              () =>
                Effect.gen(function* () {
                  const original = replay.info
                  const replayID = MessageID.ascending()
                  yield* SessionHandoffRecoveryQueue.preauthorizeCompaction(database, input.sessionID, replayID)
                  const replayMsg = yield* session.updateMessage({
                    id: replayID,
                    role: "user",
                    sessionID: input.sessionID,
                    time: { created: Math.max(Date.now(), msg.time.created + 1) },
                    agent: original.agent,
                    model: original.model,
                    format: original.format ? Schema.decodeUnknownSync(SessionV1.Format)(original.format) : undefined,
                    tools: original.tools,
                    system: original.system,
                  })
                  // The tail starts before the replayed turn, so its assistants already project their notices.
                  const notices =
                    compactionPart && selected.tail_start_id
                      ? []
                      : replay.notices.map((text) => ({ type: "text" as const, synthetic: true, text }))
                  for (const part of [...replay.parts, ...notices]) {
                    if (part.type === "compaction") continue
                    const replayPart =
                      part.type === "file" && MessageV2.isMedia(part.mime)
                        ? { type: "text" as const, text: `[Attached ${part.mime}: ${part.filename ?? "file"}]` }
                        : part
                    yield* session.updatePart({
                      ...replayPart,
                      id: PartID.ascending(),
                      messageID: replayMsg.id,
                      sessionID: input.sessionID,
                    })
                  }
                  yield* session.updatePart({
                    id: PartID.ascending(),
                    messageID: replayMsg.id,
                    sessionID: input.sessionID,
                    type: "text",
                    synthetic: true,
                    metadata: { compaction_continue: true },
                    text: "Continue the same request after context compaction.",
                  })
                  if (action)
                    yield* SessionHandoffControl.compaction(
                      database,
                      input.sessionID,
                      input.parentID,
                      replayMsg.id,
                      "continuation",
                    )
                }),
              { behavior: "immediate" },
            )
            .pipe(Effect.orDie)
        }

        if (!replay) {
          const info = yield* provider.getProvider(userMessage.model.providerID)
          if (
            (yield* plugin.trigger(
              "experimental.compaction.autocontinue",
              {
                sessionID: input.sessionID,
                agent: userMessage.agent,
                model: yield* provider
                  .getModel(userMessage.model.providerID, userMessage.model.modelID)
                  .pipe(Effect.orDie),
                provider: {
                  source: info.source,
                  info,
                  options: info.options,
                },
                message: userMessage,
                overflow: input.overflow === true,
              },
              { enabled: true },
            )).enabled
          ) {
            yield* database.db
              .transaction(
                () =>
                  Effect.gen(function* () {
                    const continuationID = MessageID.ascending()
                    yield* SessionHandoffRecoveryQueue.preauthorizeCompaction(database, input.sessionID, continuationID)
                    const continueMsg = yield* session.updateMessage({
                      id: continuationID,
                      role: "user",
                      sessionID: input.sessionID,
                       time: { created: Math.max(Date.now(), msg.time.created + 1) },
                      agent: userMessage.agent,
                      model: userMessage.model,
                      format: userMessage.format
                        ? Schema.decodeUnknownSync(SessionV1.Format)(userMessage.format)
                        : undefined,
                      system: userMessage.system,
                    })
                    const text =
                      (input.overflow
                        ? "The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context. If the user was asking about attached images or files, explain that the attachments were too large to process and suggest they try again with smaller or fewer files.\n\n"
                        : "") +
                      "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."
                    yield* session.updatePart({
                      id: PartID.ascending(),
                      messageID: continueMsg.id,
                      sessionID: input.sessionID,
                      type: "text",
                      // Internal marker for auto-compaction followups so provider plugins
                      // can distinguish them from manual post-compaction user prompts.
                      // This is not a stable plugin contract and may change or disappear.
                      metadata: { compaction_continue: true },
                      synthetic: true,
                      text,
                      time: {
                        start: Date.now(),
                        end: Date.now(),
                      },
                    })
                    if (action)
                      yield* SessionHandoffControl.compaction(
                        database,
                        input.sessionID,
                        input.parentID,
                        continueMsg.id,
                        "continuation",
                      )
                  }),
                { behavior: "immediate" },
              )
              .pipe(Effect.orDie)
          }
        }
      }

      if (processor.message.error) return "stop"
      if (result === "continue") {
        yield* events.publish(Event.Compacted, { sessionID: input.sessionID })
      }
      return result
    })

    const create = Effect.fn("SessionCompaction.create")(function* (input: {
      sessionID: SessionID
      agent: string
      model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
      format?: SessionV1.User["format"]
      auto: boolean
      overflow?: boolean
      sourceUserMessageID?: MessageID
    }) {
      yield* database.db
        .transaction(
          () =>
            Effect.gen(function* () {
              const persisted = input.sourceUserMessageID
                ? yield* session.findMessage(
                    input.sessionID,
                    (message) => message.info.id === input.sourceUserMessageID,
                  )
                : undefined
              const source =
                persisted && Option.isSome(persisted) && persisted.value.info.role === "user"
                  ? persisted.value.info
                  : undefined
              const head = yield* session.messages({ sessionID: input.sessionID, limit: 1 })
              if (!input.auto) yield* SessionHandoffEnrollment.close(database, input.sessionID, "competing")
              const messageID = MessageID.ascending()
              if (input.auto)
                yield* SessionHandoffRecoveryQueue.preauthorizeCompaction(database, input.sessionID, messageID)
              const msg = yield* session.updateMessage({
                id: messageID,
                role: "user",
                model: source?.model ?? input.model,
                format:
                  source?.format ??
                  (input.format ? Schema.decodeUnknownSync(SessionV1.Format)(input.format) : undefined),
                system: source?.system,
                sessionID: input.sessionID,
                agent: source?.agent ?? input.agent,
                time: { created: Math.max(Date.now(), (head.at(-1)?.info.time.created ?? 0) + 1) },
              })
              yield* session.updatePart({
                id: PartID.ascending(),
                messageID: msg.id,
                sessionID: msg.sessionID,
                type: "compaction",
                auto: input.auto,
                overflow: input.overflow,
              })
              if (input.auto && input.sourceUserMessageID)
                yield* SessionHandoffControl.compaction(
                  database,
                  input.sessionID,
                  input.sourceUserMessageID,
                  msg.id,
                  "request",
                )
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)
    })

    return Service.of({
      isOverflow,
      prune,
      process: processCompaction,
      create,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Config.node,
    Session.node,
    Agent.node,
    Plugin.node,
    SessionProcessor.node,
    Provider.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    Database.node,
  ],
})

export * as SessionCompaction from "./compaction"
