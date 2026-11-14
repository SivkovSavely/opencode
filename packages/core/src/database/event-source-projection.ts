export * as EventSourceProjection from "./event-source-projection.js"

import { Schema } from "effect"
import { castDraft, type WritableDraft } from "immer"
import { isDeepStrictEqual } from "node:util"
import { EventSourceV1 } from "./event-source-v1.js"
import type { EventSource } from "./event-source.js"

type Message = WritableDraft<typeof EventSourceV1.ProjectedMessage.Type>
type Assistant = Extract<Message, { type: "assistant" }>

/** Pinned source read-model semantics, not native execution semantics or a second event runner. */
export function prepare(events: readonly EventSource.Envelope[]) {
  const messages = new Map<string, { aggregateID: string; seq: number; payload: Message }>()
  const shells = new Map<string, string>()
  const current = new Map<string, string>()
  const key = (sessionID: string, callID: string) => JSON.stringify([sessionID, callID])
  for (const event of events) {
    const append = (input: unknown) => {
      const payload = castDraft(Schema.decodeUnknownSync(EventSourceV1.ProjectedMessage)(input))
      if (messages.has(payload.id)) throw new Error(`Duplicate source projected message identity: ${event.id}`)
      messages.set(payload.id, { aggregateID: event.aggregate_id, seq: event.seq, payload })
    }
    const data = event.payload
    switch (event.type) {
      case "session.deleted.1":
        for (const [id, row] of messages) if (row.aggregateID === event.aggregate_id) messages.delete(id)
        break
      case "session.next.agent.switched.1":
        append({
          id: event.payload.messageID,
          type: "agent-switched",
          agent: event.payload.agent,
          time: { created: event.payload.timestamp },
        })
        break
      case "session.next.model.switched.1":
        append({
          id: event.payload.messageID,
          type: "model-switched",
          model: event.payload.model,
          time: { created: event.payload.timestamp },
        })
        break
      case "session.next.prompted.1":
        append({
          ...event.payload.prompt,
          id: event.payload.messageID,
          type: "user",
          time: { created: event.payload.timestamp },
        })
        break
      case "session.next.synthetic.1":
        append({
          id: event.payload.messageID,
          type: "synthetic",
          sessionID: event.aggregate_id,
          text: event.payload.text,
          time: { created: event.payload.timestamp },
        })
        break
      case "session.next.context.updated.1":
        append({
          id: event.payload.messageID,
          type: "system",
          text: event.payload.text,
          time: { created: event.payload.timestamp },
        })
        break
      case "session.next.shell.started.1":
        shells.set(key(event.aggregate_id, event.payload.callID), event.payload.messageID)
        append({
          id: event.payload.messageID,
          type: "shell",
          callID: event.payload.callID,
          command: event.payload.command,
          output: "",
          time: { created: event.payload.timestamp },
        })
        break
      case "session.next.shell.ended.1": {
        const id = shells.get(key(event.aggregate_id, event.payload.callID))
        const shell = id === undefined ? undefined : messages.get(id)?.payload
        if (shell?.type !== "shell") throw new Error(`Missing source shell witness start: ${event.id}`)
        shell.output = event.payload.output
        shell.time.completed = event.payload.timestamp
        break
      }
      case "session.next.step.started.1": {
        const id = current.get(event.aggregate_id)
        const previous = id === undefined ? undefined : messages.get(id)?.payload
        if (previous?.type === "assistant" && previous.time.completed === undefined)
          previous.time.completed = event.payload.timestamp
        append({
          id: event.payload.assistantMessageID,
          type: "assistant",
          agent: event.payload.agent,
          model: event.payload.model,
          time: { created: event.payload.timestamp },
          content: [],
          ...(event.payload.snapshot ? { snapshot: { start: event.payload.snapshot } } : {}),
        })
        current.set(event.aggregate_id, event.payload.assistantMessageID)
        break
      }
      case "session.next.compaction.ended.1":
        append({
          id: event.payload.messageID,
          type: "compaction",
          reason: event.payload.reason,
          summary: event.payload.text,
          recent: event.payload.recent,
          time: { created: event.payload.timestamp },
        })
        break
      case "session.next.revert.committed.1": {
        const boundary = messages.get(event.payload.messageID)
        if (!boundary || boundary.aggregateID !== event.aggregate_id)
          throw new Error(`Missing source retained boundary: ${event.id}`)
        for (const [id, row] of messages)
          if (row.aggregateID === event.aggregate_id && row.seq > boundary.seq) messages.delete(id)
        break
      }
    }
    if (!("assistantMessageID" in data) || event.type === "session.next.step.started.1") continue
    const assistant = messages.get(data.assistantMessageID)?.payload
    if (assistant?.type !== "assistant") throw new Error(`Missing source assistant witness start: ${event.id}`)
    const tool = (callID: string) =>
      assistant.content.findLast(
        (item): item is Extract<Assistant["content"][number], { type: "tool" }> =>
          item.type === "tool" && item.id === callID,
      )
    switch (event.type) {
      case "session.next.step.ended.2":
        assistant.time.completed = event.payload.timestamp
        assistant.finish = event.payload.finish
        assistant.cost = event.payload.cost
        assistant.tokens = castDraft(event.payload.tokens)
        if (event.payload.snapshot || event.payload.files)
          assistant.snapshot = {
            ...assistant.snapshot,
            end: event.payload.snapshot,
            files: castDraft(event.payload.files),
          }
        break
      case "session.next.step.failed.2":
        assistant.time.completed = event.payload.timestamp
        assistant.finish = "error"
        assistant.error = castDraft(event.payload.error)
        break
      case "session.next.text.started.1":
        assistant.content.push({ type: "text", id: event.payload.textID, text: "" })
        break
      case "session.next.text.ended.1": {
        const item = assistant.content.findLast((item) => item.type === "text" && item.id === event.payload.textID)
        if (!item || item.type !== "text") throw new Error(`Missing source text start: ${event.id}`)
        item.text = event.payload.text
        break
      }
      case "session.next.reasoning.started.1":
        assistant.content.push({
          type: "reasoning",
          id: event.payload.reasoningID,
          text: "",
          providerMetadata: castDraft(event.payload.providerMetadata),
          time: { created: event.payload.timestamp },
        })
        break
      case "session.next.reasoning.ended.1": {
        const item = assistant.content.findLast(
          (item) => item.type === "reasoning" && item.id === event.payload.reasoningID,
        )
        if (!item || item.type !== "reasoning") throw new Error(`Missing source reasoning start: ${event.id}`)
        item.text = event.payload.text
        item.time = { created: item.time?.created ?? event.payload.timestamp, completed: event.payload.timestamp }
        if (event.payload.providerMetadata !== undefined)
          item.providerMetadata = castDraft(event.payload.providerMetadata)
        break
      }
      case "session.next.tool.input.started.1":
        assistant.content.push({
          type: "tool",
          id: event.payload.callID,
          name: event.payload.name,
          state: { status: "pending", input: "" },
          time: { created: event.payload.timestamp },
        })
        break
      case "session.next.tool.input.ended.1": {
        const item = tool(event.payload.callID)
        if (item?.state.status === "pending") item.state.input = event.payload.text
        break
      }
      case "session.next.tool.called.1": {
        const item = tool(event.payload.callID)
        if (!item) throw new Error(`Missing source tool input: ${event.id}`)
        item.provider = castDraft(event.payload.provider)
        item.time.ran = event.payload.timestamp
        item.state = { status: "running", input: castDraft(event.payload.input), structured: {}, content: [] }
        break
      }
      case "session.next.tool.progress.1": {
        const item = tool(event.payload.callID)
        if (item?.state.status !== "running") throw new Error(`Missing source running tool: ${event.id}`)
        item.state.structured = castDraft(event.payload.structured)
        item.state.content = castDraft(event.payload.content)
        break
      }
      case "session.next.tool.success.1":
      case "session.next.tool.failed.1": {
        const item = tool(event.payload.callID)
        if (!item || (item.state.status !== "pending" && item.state.status !== "running"))
          throw new Error(`Missing source terminal tool input: ${event.id}`)
        const previous = item.state
        item.provider = {
          executed: event.payload.provider.executed || item.provider?.executed === true,
          metadata: item.provider?.metadata,
          resultMetadata: castDraft(event.payload.provider.metadata),
        }
        item.time.completed = event.payload.timestamp
        if (event.type === "session.next.tool.success.1") {
          if (previous.status !== "running") throw new Error(`Source success without called tool: ${event.id}`)
          item.state = {
            status: "completed",
            input: previous.input,
            structured: castDraft(event.payload.structured),
            content: castDraft(event.payload.content),
            outputPaths: [...(event.payload.outputPaths ?? [])],
            result: event.payload.result,
          }
          break
        }
        item.state = {
          status: "error",
          input: typeof previous.input === "string" ? {} : previous.input,
          structured: previous.status === "running" ? previous.structured : {},
          content: previous.status === "running" ? previous.content : [],
          error: castDraft(event.payload.error),
          result: event.payload.result,
        }
        break
      }
    }
  }
  return messages
}

export function reconcile(snapshot: Awaited<ReturnType<typeof EventSource.scan>>) {
  const expected = prepare(snapshot.events)
  const actual = new Map(snapshot.readModels.durableMessages.map((row) => [row.payload.id, row]))
  for (const [id, row] of expected) {
    const witness = actual.get(id)
    // Envelope metadata was not stored in V1 event rows; its projected value is an irreducible witness fact.
    const payload =
      witness?.payload.metadata === undefined ? row.payload : { ...row.payload, metadata: witness.payload.metadata }
    if (
      !witness ||
      witness.identity.session_id !== row.aggregateID ||
      witness.identity.seq !== row.seq ||
      witness.identity.time_created !== row.payload.time.created ||
      !isDeepStrictEqual(JSON.parse(JSON.stringify(payload)), JSON.parse(JSON.stringify(witness.payload)))
    )
      throw new Error(`Source projected witness divergence: ${id}`)
  }
  for (const id of actual.keys()) if (!expected.has(id)) throw new Error(`Unexpected source projected witness: ${id}`)
  const expectedInputs = inputs(snapshot.events)
  const actualInputs = new Map(snapshot.readModels.inputs.map((row) => [row.payload.id, row.payload]))
  for (const [id, value] of expectedInputs)
    if (!isDeepStrictEqual(actualInputs.get(id), value))
      throw new Error(`Source input witness divergence or absence: ${id}`)
  for (const id of actualInputs.keys())
    if (!expectedInputs.has(id)) throw new Error(`Unexpected source input witness: ${id}`)
  return expected
}

export function inputs(
  events: readonly EventSource.Envelope[],
  cancelled?: Map<string, Extract<EventSource.Envelope, { type: "session.next.revert.committed.1" }>>,
) {
  const result = new Map<string, typeof EventSourceV1.Input.Type>()
  const positions = new Map<string, number>()
  for (const event of events) {
    switch (event.type) {
      case "session.next.prompt.admitted.1":
      case "session.next.prompted.1": {
        const data = event.payload
        const previous = result.get(data.messageID)
        result.set(data.messageID, {
          id: data.messageID,
          session_id: event.aggregate_id,
          prompt: data.prompt,
          delivery: data.delivery,
          admitted_seq: previous?.admitted_seq ?? event.seq,
          promoted_seq: event.type === "session.next.prompted.1" ? event.seq : null,
          time_created: previous?.time_created ?? data.timestamp,
        })
        if (event.type === "session.next.prompted.1") positions.set(data.messageID, event.seq)
        break
      }
      case "session.next.synthetic.1":
      case "session.next.agent.switched.1":
      case "session.next.model.switched.1":
      case "session.next.context.updated.1":
      case "session.next.shell.started.1":
      case "session.next.compaction.ended.1":
        positions.set(event.payload.messageID, event.seq)
        break
      case "session.next.step.started.1":
        positions.set(event.payload.assistantMessageID, event.seq)
        break
      case "session.next.revert.committed.1": {
        const boundary = positions.get(event.payload.messageID)
        if (boundary === undefined) throw new Error(`Missing source input revert boundary: ${event.id}`)
        for (const [id, value] of result)
          if (
            value.session_id === event.aggregate_id &&
            (value.admitted_seq > boundary || (value.promoted_seq !== null && value.promoted_seq > boundary))
          ) {
            if (value.promoted_seq === null) cancelled?.set(id, event)
            result.delete(id)
          }
        break
      }
      case "session.deleted.1":
        for (const [id, value] of result) if (value.session_id === event.aggregate_id) result.delete(id)
        break
    }
  }
  return result
}
