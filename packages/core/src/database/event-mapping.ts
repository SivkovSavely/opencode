export * as EventMapping from "./event-mapping.js"

import { Schema } from "effect"
import { isDeepStrictEqual } from "node:util"
import { Event } from "@opencode/schema/event"
import { SessionEvent } from "@opencode/schema/session-event"
import type { Bus } from "../bus.js"
import type { EventSource } from "./event-source.js"
import type { Type } from "./event-source-v1.js"
import { EventHistory } from "./event-history.js"
import { EventLegacy } from "./event-legacy.js"
import { EventSourceProjection } from "./event-source-projection.js"
import type { EventSourceV1 } from "./event-source-v1.js"

/** Executable support boundary, not a claim that every source aggregate is projectable. */
export const Support = {
  "session.created.1": "implemented: native creation and full historical state, entity times and exact known usage",
  "session.updated.1": "implemented: pinned ordered snapshot/bookmark-only fold at explicit import application time",
  "session.deleted.1": "implemented: deleted aggregate fact without a recreated Session or cleanup authority",
  "message.updated.1": "implemented: settled legacy snapshots, parent/message identity and original entity times",
  "message.removed.1":
    "implemented: final native history excludes removed message; exact source mutation and application-time correspondence retained",
  "message.part.updated.1":
    "implemented: typed content/media or meaningful historical observation, exact source part correspondence",
  "message.part.removed.1":
    "implemented: final native content excludes removed part; exact original facts and application-time correspondence retained",
  "session.next.agent.switched.1": "implemented: typed native agent selection with explicit message correspondence",
  "session.next.model.switched.1": "implemented: typed native model selection with explicit message correspondence",
  "session.next.moved.1":
    "implemented: explicitly trusted local historical placement; foreign/workspace identity refuses without resolution",
  "session.next.prompted.1":
    "implemented: completed inbox pair, self-contained media, original prompt selection metadata; external references refuse",
  "session.next.prompt.admitted.1": "implemented: matched completed delivery only; unmatched executable work refuses",
  "session.next.context.updated.1":
    "implemented: lower-authority synthetic historical observation, never system/developer instruction authority",
  "session.next.synthetic.1": "implemented: completed synthetic inbox delivery retaining source message ID",
  "session.next.shell.started.1":
    "implemented: historical shell message with exact call correspondence and creation; no invented executable/cwd",
  "session.next.shell.ended.1":
    "implemented: complete historical output and observed completion; unknown runtime terminal reason/exit stay absent",
  "session.next.step.started.1":
    "implemented: settled historical assistant fold; entity creation, not provider dispatch",
  "session.next.step.ended.2":
    "implemented: historical assistant terminal with observed finish, exact known usage and entity completion",
  "session.next.step.failed.2": "implemented: historical failed assistant; unknown usage stays absent",
  "session.next.text.started.1": "implemented: ordered source textID to native content ordinal",
  "session.next.text.ended.1": "implemented: matching historical text and source identity",
  "session.next.tool.input.started.1": "implemented: original callID and tool entity creation in a settled fold",
  "session.next.tool.input.ended.1": "implemented: original raw arguments retained in native replay metadata",
  "session.next.tool.called.1": "implemented: original structured input and provider executed/metadata facts",
  "session.next.tool.progress.1":
    "implemented: ordered durable checkpoints in native tool replay metadata, including structured partial results",
  "session.next.tool.success.1":
    "implemented: settled text/self-contained media, original provider/structured/result/outputPaths; external references refuse",
  "session.next.tool.failed.1":
    "implemented: failed tool with latest durable partial content, checkpoint history and original input/result/provider facts",
  "session.next.reasoning.started.1": "implemented: source reasoningID/ordinal/provider metadata and entity time",
  "session.next.reasoning.ended.1": "implemented: matching reasoning text and completion time",
  "session.next.retried.1":
    "implemented: meaningful historical retry observation; no scheduled wait or fabricated assistant/deadline",
  "session.next.compaction.started.1": "implemented: whole settled historical compaction; pending compaction refuses",
  "session.next.compaction.ended.1":
    "implemented: native historical summary, recent text in metadata; unknown model/cost/tokens stay absent",
  "session.next.revert.staged.1":
    "implemented: exact message/content/snapshot/diff/file historical boundary with native correspondence",
  "session.next.revert.cleared.1": "implemented: native cleared event with source timestamp",
  "session.next.revert.committed.1":
    "implemented: pinned exclusive-tail deletion retaining source boundary, exact message correspondence",
} satisfies Record<Type, string>

export function prepare(
  source: readonly EventSource.Envelope[],
  options: { applicationTime?: number; messageMetadata?: ReadonlyMap<string, Record<string, unknown>> } = {},
) {
  const legacy = EventLegacy.prepare(source)
  // Synthetic observations cannot enforce a legacy checkpoint or its retained context.
  for (const { part } of legacy.parts.values())
    if (part.type === "compaction" && part.tail_start_id && !legacy.deleted.has(part.sessionID))
      throw new Error(`Cannot map legacy compaction tail: ${part.id}`)
  for (const { info } of legacy.folded)
    if (info.role === "assistant" && info.summary && info.finish && !info.error)
      throw new Error(`Cannot map completed legacy compaction summary: ${info.id}`)
  const hasLegacy = source.some(
    (event) =>
      event.type.startsWith("message.") || event.type === "session.deleted.1" || event.type === "session.updated.1",
  )
  if (hasLegacy && !Number.isSafeInteger(options.applicationTime))
    throw new Error(
      `Cannot map ${source.find((event) => event.type.startsWith("message.") || event.type === "session.deleted.1" || event.type === "session.updated.1")?.id}: explicit import applicationTime required, not historical edit/removal time`,
    )
  const history = EventHistory.prepare(source.filter((event) => !legacy.deleted.has(event.aggregate_id)))
  const historicalIDs = new Map<string, Event.ID[]>()
  const placement = new Map<Event.ID, number>()
  const events: (Bus.SerializedEvent & { created: number })[] = []
  const correspondence: {
    sourceID: string
    nativeIDs: Event.ID[]
    timeOrigin: string
    times: { nativeID: Event.ID; created: number; origin: string }[]
    messageIDs: Record<string, string>
    contentOrdinals?: Record<string, number>
    partMessages?: Record<string, string>
  }[] = []
  const sessions = new Map<string, Extract<EventSource.Envelope, { type: "session.created.1" }>["payload"]["info"]>()
  const messages = new Map<string, string>()
  const state = (info: typeof EventSourceV1.Session.Type) => ({
    placement: {
      projectID: info.projectID,
      location: {
        directory: info.directory,
        ...(info.workspaceID === undefined ? {} : { workspaceID: info.workspaceID }),
      },
      parentID: info.parentID ?? null,
      subpath: info.path,
    },
    title: info.title,
    slug: info.slug,
    version: info.version,
    bookmarked: info.bookmarked ?? false,
    agent: info.agent,
    model: info.model,
    metadata: info.metadata,
    cost: info.cost ?? 0,
    tokens: info.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    shareURL: info.share?.url,
    summary: info.summary,
    summaryDiffs: info.summary?.diffs,
    revert:
      info.revert === undefined
        ? undefined
        : {
            ...info.revert,
            messageID: messages.get(info.revert.messageID) ?? info.revert.messageID,
            experimental: { boundary: "after" },
          },
    time: { created: info.time.created, updated: info.time.updated, archived: info.time.archived },
  })
  const last = new Map<string, number>()
  const positions = new Map<string, number>()
  const sourceByID = new Map(source.map((event) => [event.id, event]))
  const lastSourceByAggregate = new Map(source.map((event) => [event.aggregate_id, event]))
  const correspondenceByAggregate = new Map<string, typeof correspondence>()
  const admitted = new Map(
    source.flatMap((event) =>
      event.type === "session.next.prompt.admitted.1"
        ? [[JSON.stringify([event.aggregate_id, event.payload.messageID]), event] as const]
        : [],
    ),
  )
  const prompted = new Map(
    source.flatMap((event) =>
      event.type === "session.next.prompted.1"
        ? [[JSON.stringify([event.aggregate_id, event.payload.messageID]), event] as const]
        : [],
    ),
  )
  const cancelled = new Map<string, Extract<EventSource.Envelope, { type: "session.next.revert.committed.1" }>>()
  EventSourceProjection.inputs(source, cancelled)
  for (const event of source) {
    const refuse = (reason: string): never => {
      throw new Error(`Cannot map ${event.id} (${event.type}): ${reason}`)
    }
    if (event.seq !== (positions.get(event.aggregate_id) ?? -1) + 1) refuse("source order/gap")
    positions.set(event.aggregate_id, event.seq)
    const nativeIDs: Event.ID[] = []
    const times: { nativeID: Event.ID; created: number; origin: string }[] = []
    const messageIDs: Record<string, string> = {}
    const timeOrigin =
      event.type === "session.created.1"
        ? "info.time.created"
        : event.type === "session.updated.1"
          ? "info.time.updated"
          : "timestamp"
    const emit = (
      definition: Event.DurableDefinition,
      data: Record<string, unknown>,
      created: number,
      origin = `${event.id}.data.${timeOrigin}`,
    ) => {
      if (!Number.isSafeInteger(created) || Math.abs(created) > 8640000000000000)
        refuse("historical time is outside exact native millisecond representation")
      const decoded = Schema.decodeUnknownSync(definition.data)(
        Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
      )
      const id = Event.ID.make(`${event.id}_native_${nativeIDs.length}`)
      placement.set(
        id,
        definition === SessionEvent.HistoricalMessageImported && historical && historical.message.type !== "compaction"
          ? (sourceByID.get(historical.sources[0])?.seq ?? event.seq)
          : event.seq,
      )
      const seq = (last.get(event.aggregate_id) ?? -1) + 1
      last.set(event.aggregate_id, seq)
      nativeIDs.push(id)
      times.push({ nativeID: id, created, origin })
      events.push({
        id,
        type: Event.versionedType(definition.type, definition.durable.version),
        aggregateID: event.aggregate_id,
        seq,
        created,
        data: Schema.encodeUnknownSync(definition.data)(decoded) as Record<string, unknown>,
      })
      return id
    }
    if (
      event.type !== "session.created.1" &&
      !sessions.has(event.aggregate_id) &&
      !legacy.deleted.has(event.aggregate_id)
    )
      refuse("source creation fact required")
    const historical = history.get(event.id)
    if (legacy.deleted.has(event.aggregate_id)) {
      correspondence.push({
        sourceID: event.id,
        nativeIDs,
        timeOrigin: "import application time; historical deletion time absent",
        times,
        messageIDs,
      })
      continue
    }
    if (historical) {
      messageIDs[historical.messageID] = historical.messageID
      if (historical.terminalID === event.id) {
        if (messages.has(historical.messageID)) refuse("duplicate visible historical message identity")
        messages.set(historical.messageID, historical.messageID)
        if (!("timestamp" in event.payload)) return refuse("historical terminal observation required")
        emit(
          SessionEvent.HistoricalMessageImported,
          { sessionID: event.aggregate_id, message: JSON.parse(JSON.stringify(historical.message)) },
          historical.completionTimestamp ?? event.payload.timestamp,
          `${historical.completionSourceID ?? event.id}.data.timestamp (historical completion observation; entity creation retained separately)`,
        )
        historicalIDs.set(event.id, [...nativeIDs])
      }
      correspondence.push({
        sourceID: event.id,
        nativeIDs,
        timeOrigin,
        times,
        messageIDs,
        contentOrdinals: historical.ordinals,
      })
      continue
    }
    switch (event.type) {
      case "session.created.1": {
        const info = event.payload.info
        if (sessions.has(event.aggregate_id)) refuse("duplicate creation")
        emit(
          SessionEvent.Created,
          {
            sessionID: info.id,
            projectID: info.projectID,
            location: {
              directory: info.directory,
              ...(info.workspaceID === undefined ? {} : { workspaceID: info.workspaceID }),
            },
            subpath: info.path,
            parentID: info.parentID,
            slug: info.slug,
            title: info.title,
            agent: info.agent,
            model: info.model,
            metadata: info.metadata,
            version: info.version,
          },
          info.time.created,
        )
        if (info.bookmarked !== undefined)
          emit(SessionEvent.BookmarkChanged, { sessionID: info.id, bookmarked: info.bookmarked }, info.time.created)
        sessions.set(event.aggregate_id, info)
        break
      }
      case "session.updated.1": {
        const previous = sessions.get(event.aggregate_id)
        if (!previous) return refuse("source creation fact required")
        // The pinned projector treats bookmark-only updates specially. The ordered fold owns that state;
        // neither an entity's updated time nor an ignored snapshot field is a runtime mutation fact.
        const info = legacy.updates.get(event.id)
        if (!info) return refuse("ordered source snapshot required")
        sessions.set(event.aggregate_id, info)
        emit(
          SessionEvent.HistoricalStateApplied,
          {
            sessionID: event.aggregate_id,
            deleted: false,
            state: JSON.parse(JSON.stringify(state(info))),
          },
          options.applicationTime ?? refuse("explicit import applicationTime required"),
          "explicit import application time; ordered source snapshot, not historical mutation time",
        )
        break
      }
      case "message.updated.1":
        messages.set(event.payload.info.id, event.payload.info.id)
        messageIDs[event.payload.info.id] = event.payload.info.id
        break
      case "message.part.updated.1":
        messageIDs[event.payload.part.messageID] = event.payload.part.messageID
        break
      case "message.part.removed.1":
      case "message.removed.1":
        messageIDs[event.payload.messageID] = event.payload.messageID
        break
      case "session.next.context.updated.1":
      case "session.next.retried.1": {
        const messageID =
          event.type === "session.next.context.updated.1" ? event.payload.messageID : event.id.replace(/^evt_/, "msg_")
        if (messages.has(messageID)) refuse("duplicate historical observation identity")
        emit(
          SessionEvent.HistoricalMessageImported,
          {
            sessionID: event.aggregate_id,
            message: {
              id: messageID,
              type: "synthetic",
              time: { created: event.payload.timestamp },
              text:
                event.type === "session.next.context.updated.1"
                  ? event.payload.text
                  : `Retry observed (attempt ${event.payload.attempt}): ${event.payload.error.message}`,
              ...(event.type === "session.next.retried.1"
                ? {
                    description: "Historical retry observation; no wait scheduled",
                    metadata: { historicalRetry: event.payload },
                  }
                : {}),
            },
          },
          event.payload.timestamp,
        )
        messages.set(messageID, messageID)
        messageIDs[messageID] = messageID
        break
      }
      case "session.next.moved.1": {
        const previous = sessions.get(event.aggregate_id)
        if (!previous) return refuse("source creation fact required")
        emit(
          SessionEvent.Moved,
          {
            sessionID: event.aggregate_id,
            projectID: previous.projectID,
            location: event.payload.location,
            subpath: event.payload.subdirectory,
          },
          event.payload.timestamp,
        )
        break
      }
      case "session.next.agent.switched.1":
      case "session.next.model.switched.1": {
        if (messages.has(event.payload.messageID)) refuse("duplicate visible selection message identity")
        const id =
          event.type === "session.next.agent.switched.1"
            ? emit(
                SessionEvent.AgentSelected,
                { sessionID: event.aggregate_id, agent: event.payload.agent },
                event.payload.timestamp,
              )
            : emit(
                SessionEvent.ModelSelected,
                { sessionID: event.aggregate_id, model: event.payload.model },
                event.payload.timestamp,
              )
        const target = id.replace(/^evt_/, "msg_")
        messages.set(event.payload.messageID, target)
        messageIDs[event.payload.messageID] = target
        break
      }
      case "session.next.prompt.admitted.1": {
        const key = JSON.stringify([event.aggregate_id, event.payload.messageID])
        const delivered = prompted.get(key)
        const cancellation = cancelled.get(event.payload.messageID)
        if (!delivered && admitted.get(key) === event && cancellation && cancellation.seq > event.seq) {
          const nativeID = Event.ID.make(`${cancellation.id}_native_0`)
          correspondence.push({
            sourceID: event.id,
            nativeIDs: [nativeID],
            timeOrigin: "ordered source committed revert cancelled unpromoted admission",
            times: [{ nativeID, created: cancellation.payload.timestamp, origin: `${cancellation.id}.data.timestamp` }],
            messageIDs: {},
          })
          continue
        }
        if (
          admitted.get(key) !== event ||
          !delivered ||
          delivered.seq <= event.seq ||
          delivered.payload.delivery !== event.payload.delivery ||
          delivered.payload.timestamp !== event.payload.timestamp ||
          !isDeepStrictEqual(delivered.payload.prompt, event.payload.prompt)
        )
          return refuse("unmatched/divergent historical prompt admission; cannot restore executable pending input")
        // Both source facts correspond to the completed native pair planned at the promoted fact.
        correspondence.push({
          sourceID: event.id,
          nativeIDs: [Event.ID.make(`${delivered.id}_native_0`), Event.ID.make(`${delivered.id}_native_1`)],
          timeOrigin: "matched prompted.timestamp; admitted.timestamp",
          times: [
            {
              nativeID: Event.ID.make(`${delivered.id}_native_0`),
              created: event.payload.timestamp,
              origin: `${event.id}.data.timestamp`,
            },
            {
              nativeID: Event.ID.make(`${delivered.id}_native_1`),
              created: delivered.payload.timestamp,
              origin: `${delivered.id}.data.timestamp`,
            },
          ],
          messageIDs: { [event.payload.messageID]: event.payload.messageID },
        })
        continue
      }
      case "session.next.prompted.1":
      case "session.next.synthetic.1": {
        const data = event.payload
        if (messages.has(data.messageID)) refuse("duplicate visible message identity")
        const admission = admitted.get(JSON.stringify([event.aggregate_id, data.messageID]))
        emit(
          SessionEvent.InboxEnqueued,
          {
            sessionID: data.sessionID,
            inboxID: data.messageID,
            item:
              event.type === "session.next.prompted.1"
                ? {
                    type: "user",
                    delivery: event.payload.delivery,
                    payload: {
                      text: event.payload.prompt.text,
                      ...(event.payload.prompt.files === undefined
                        ? {}
                        : {
                            files: event.payload.prompt.files.map((file) => ({
                              ...EventLegacy.attachment(file.uri, file.mime, file.name),
                              ...(file.description === undefined ? {} : { description: file.description }),
                              ...(file.source === undefined ? {} : { mention: file.source }),
                            })),
                          }),
                      metadata: { historicalPrompt: event.payload.prompt },
                      ...(event.payload.prompt.agents === undefined
                        ? {}
                        : {
                            agents: event.payload.prompt.agents.map((agent) => ({
                              name: agent.name,
                              ...(agent.source === undefined ? {} : { mention: agent.source }),
                            })),
                          }),
                    },
                  }
                : { type: "synthetic", delivery: "queue", payload: { text: event.payload.text } },
          },
          admission?.payload.timestamp ?? data.timestamp,
          `${admission?.id ?? event.id}.data.timestamp`,
        )
        emit(SessionEvent.InboxDelivered, { sessionID: data.sessionID, inboxID: data.messageID }, data.timestamp)
        messages.set(data.messageID, data.messageID)
        messageIDs[data.messageID] = data.messageID
        break
      }
      case "session.next.revert.staged.1": {
        const revert = event.payload.revert
        const messageID = messages.get(revert.messageID)
        if (!messageID) refuse("unrepresentable or missing exact revert boundary")
        emit(
          SessionEvent.HistoricalStateApplied,
          {
            sessionID: event.aggregate_id,
            deleted: false,
            revert: { ...revert, messageID, experimental: { boundary: "after" } },
          },
          event.payload.timestamp,
        )
        break
      }
      case "session.next.revert.cleared.1":
        emit(SessionEvent.RevertEvent.Cleared, { sessionID: event.aggregate_id }, event.payload.timestamp)
        break
      case "session.next.revert.committed.1": {
        const to = messages.get(event.payload.messageID)
        if (!to) refuse("missing exact revert message correspondence")
        emit(
          SessionEvent.HistoricalStateApplied,
          { sessionID: event.aggregate_id, deleted: false, keep: to },
          event.payload.timestamp,
        )
        break
      }
      default:
        refuse(Support[event.type])
    }
    correspondence.push({ sourceID: event.id, nativeIDs, timeOrigin, times, messageIDs })
  }
  const appendHistorical = (
    aggregateID: string,
    seed: string,
    definition: Event.DurableDefinition,
    data: Record<string, unknown>,
    created = options.applicationTime,
    position = (lastSourceByAggregate.get(aggregateID)?.seq ?? -1) + 1,
  ) => {
    if (created === undefined || !Number.isSafeInteger(created) || Math.abs(created) > 8640000000000000)
      throw new Error("Explicit exact import applicationTime required")
    const decoded = Schema.decodeUnknownSync(definition.data)(JSON.parse(JSON.stringify(data)))
    const id = Event.ID.make(`${seed}_historical`)
    placement.set(id, position)
    const seq = (last.get(aggregateID) ?? -1) + 1
    last.set(aggregateID, seq)
    events.push({
      id,
      aggregateID,
      seq,
      created,
      type: Event.versionedType(definition.type, definition.durable.version),
      data: Schema.encodeUnknownSync(definition.data)(decoded) as Record<string, unknown>,
    })
    return id
  }
  const legacyNative = new Map<string, Event.ID>()
  const legacyByMessage = new Map(legacy.folded.map((value) => [value.info.id, value]))
  const observationByPart = new Map<string, { nativeID: Event.ID; messageID: string }>()
  for (const value of legacy.folded) {
    const id = appendHistorical(
      value.aggregateID,
      value.sourceID,
      SessionEvent.HistoricalMessageImported,
      {
        sessionID: value.aggregateID,
        message: value.message,
      },
      options.applicationTime,
      value.seq,
    )
    legacyNative.set(value.info.id, id)
  }
  for (const value of legacy.observations) {
    const nativeID = appendHistorical(
      value.aggregateID,
      value.sourceID,
      SessionEvent.HistoricalMessageImported,
      {
        sessionID: value.aggregateID,
        message: value.message,
      },
      options.applicationTime,
      value.seq,
    )
    observationByPart.set(value.partID, { nativeID, messageID: value.messageID })
  }
  const metadataByAggregate = new Map<string, Record<string, Record<string, unknown>>>()
  for (const item of correspondence) {
    const original = sourceByID.get(item.sourceID)
    if (!original) throw new Error(`Missing source correspondence: ${item.sourceID}`)
    const group = correspondenceByAggregate.get(original.aggregate_id) ?? []
    group.push(item)
    correspondenceByAggregate.set(original.aggregate_id, group)
    for (const [id, adapted] of Object.entries(item.messageIDs)) {
      const metadata = options.messageMetadata?.get(id)
      if (metadata === undefined) continue
      const values = metadataByAggregate.get(original.aggregate_id) ?? {}
      values[adapted] = metadata
      metadataByAggregate.set(original.aggregate_id, values)
    }
  }
  for (const [aggregateID, info] of legacy.states) {
    const applicationTime = options.applicationTime ?? info.time.updated
    if (!legacy.deleted.has(aggregateID) && info.time.compacting !== undefined)
      throw new Error(`Unsettled legacy compaction cannot restore executable state: ${aggregateID}`)
    const lastSource = lastSourceByAggregate.get(aggregateID)
    if (!lastSource) continue
    const deleted = legacy.deleted.has(aggregateID)
    const stateID = appendHistorical(
      aggregateID,
      `${lastSource.id}_state`,
      SessionEvent.HistoricalStateApplied,
      {
        sessionID: aggregateID,
        deleted,
        ...(deleted
          ? {}
          : {
              state: { ...state(info), messageMetadata: metadataByAggregate.get(aggregateID) },
            }),
      },
      applicationTime,
    )
    for (const item of correspondenceByAggregate.get(aggregateID) ?? []) {
      const original = sourceByID.get(item.sourceID)
      if (
        original?.aggregate_id !== aggregateID ||
        (!deleted &&
          !original.type.startsWith("message.") &&
          original.type !== "session.updated.1" &&
          original.type !== "session.created.1")
      )
        continue
      if (deleted) item.nativeIDs = [stateID]
      else if (original.type.startsWith("message.")) {
        const id = Object.keys(item.messageIDs)[0]
        item.nativeIDs = [legacyNative.get(id) ?? stateID]
        const folded = legacyByMessage.get(id)
        if (folded) item.contentOrdinals = folded.contentOrdinals
        if (original.type === "message.part.updated.1") {
          const observation = observationByPart.get(original.payload.part.id)
          if (observation) {
            item.nativeIDs = [observation.nativeID]
            item.partMessages = { [original.payload.part.id]: observation.messageID }
          }
        }
      } else item.nativeIDs.push(stateID)
      const origin =
        options.applicationTime === undefined
          ? "ordered source Session state time.updated; entity times retained separately"
          : "explicit import application time; not historical mutation time"
      if (deleted || original.type.startsWith("message.")) {
        item.timeOrigin = origin
        item.times = item.nativeIDs.map((nativeID) => ({ nativeID, created: applicationTime, origin }))
      } else item.times.push({ nativeID: stateID, created: applicationTime, origin })
    }
  }
  const nativeByID = new Map(events.map((event) => [event.id, event]))
  for (const item of correspondence) {
    const historical = history.get(item.sourceID)
    if (historical?.terminalID) {
      item.nativeIDs = historicalIDs.get(historical.terminalID) ?? []
      item.times = item.nativeIDs.map((id) => {
        const native = nativeByID.get(id)
        if (!native) throw new Error(`Missing historical native correspondence: ${item.sourceID}`)
        return {
          nativeID: id,
          created: native.created,
          origin: `${historical.completionSourceID ?? historical.terminalID}.data.timestamp (historical completion observation)`,
        }
      })
    }
  }
  const identities = new Map<string, { aggregateID: string; kind: "message" | "part"; id: string }>()
  const identify = (aggregateID: string, kind: "message" | "part", id: string) => {
    const key = JSON.stringify([kind, id])
    const previous = identities.get(key)
    if (previous && previous.aggregateID !== aggregateID)
      throw new Error(`Source entity identity crosses aggregates: ${id}`)
    identities.set(key, { aggregateID, kind, id })
  }
  for (const event of source) {
    const data = event.payload
    if ("info" in data && "role" in data.info) identify(event.aggregate_id, "message", data.info.id)
    if ("messageID" in data) identify(event.aggregate_id, "message", data.messageID)
    if ("assistantMessageID" in data) identify(event.aggregate_id, "message", data.assistantMessageID)
    if ("part" in data) {
      identify(event.aggregate_id, "message", data.part.messageID)
      identify(event.aggregate_id, "part", data.part.id)
    }
    if ("partID" in data) identify(event.aggregate_id, "part", data.partID)
  }
  for (const item of correspondence) {
    const original = sourceByID.get(item.sourceID)
    if (!original) throw new Error(`Missing source correspondence: ${item.sourceID}`)
    for (const [id, adapted] of Object.entries(item.messageIDs)) {
      identify(original.aggregate_id, "message", id)
      identify(original.aggregate_id, "message", adapted)
    }
    for (const id of Object.values(item.partMessages ?? {})) identify(original.aggregate_id, "message", id)
  }
  const aggregateOrder = new Map([...lastSourceByAggregate.keys()].map((id, index) => [id, index]))
  const nativeSequences = new Map<string, number>()
  const orderedEvents = events
    .sort(
      (a, b) =>
        (aggregateOrder.get(a.aggregateID) ?? 0) - (aggregateOrder.get(b.aggregateID) ?? 0) ||
        (placement.get(a.id) ?? 0) - (placement.get(b.id) ?? 0),
    )
    .map((event) => {
      const seq = (nativeSequences.get(event.aggregateID) ?? -1) + 1
      nativeSequences.set(event.aggregateID, seq)
      return { ...event, seq }
    })
  return {
    source: source.map(({ payload: _, ...event }) => event),
    events: orderedEvents,
    correspondence,
    identities: [...identities.values()],
  }
}
