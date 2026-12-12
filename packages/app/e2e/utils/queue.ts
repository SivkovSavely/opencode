import { Predicate, Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import type { MockAnswer, MockServerConfig } from "./mock-server"

type QueueControls = {
  beforeSubmit?: () => Promise<void>
  submitAnswer?: MockAnswer | ((input: SessionQueue.Submit) => MockAnswer | undefined)
  afterSubmit?: MockAnswer
  updateAnswer?: MockAnswer | ((input: SessionQueue.Update) => MockAnswer | undefined)
  beforeSnapshot?: () => Promise<void>
}

export function queueFixture(sessionID: string) {
  const entries: SessionQueue.Entry[] = []
  const submits: SessionQueue.Submit[] = []
  const updates: SessionQueue.Update[] = []
  const state = { revision: 0, paused: false, blocked: false }

  const controls: QueueControls = {}

  const snapshot = (id = sessionID) => ({ sessionID: id, ...state, items: entries })
  const response = (id = sessionID): MockAnswer => ({ status: 200, body: { data: snapshot(id) } })

  const handle: NonNullable<MockServerConfig["queue"]> = async (input) => {
    if (input.action === "snapshot") {
      const answer = structuredClone(response(input.sessionID))
      await controls.beforeSnapshot?.()

      return answer
    }

    if (input.action === "submit") {
      const body = Schema.decodeUnknownSync(Schema.Struct({ input: SessionQueue.Submit }))(input.body)
      submits.push(body.input)
      await controls.beforeSubmit?.()

      const answer = Predicate.isFunction(controls.submitAnswer) ? controls.submitAnswer(body.input) : controls.submitAnswer

      if (answer) return answer
      const old = entries.find((item) => item.id === body.input.id)

      const entry =
        old ??
        Schema.decodeUnknownSync(SessionQueue.Entry)({
          ...body.input,
          sessionID: input.sessionID,
          delivery: body.input.delivery ?? "queue",
          state: "pending",
          position: entries.length,
          created: Date.now(),
        })

      if (!old) {
        entries.push(entry)
        state.revision++
      }

      return controls.afterSubmit ?? { status: 200, body: { data: entry } }
    }

    if (input.action === "resume") {
      state.paused = false
      state.blocked = false
      state.revision++

      return response()
    }

    if (input.action === "flush") return response()
    const body = Schema.decodeUnknownSync(Schema.Struct({ input: SessionQueue.Update }))(input.body).input
    updates.push(body)
    const answer = Predicate.isFunction(controls.updateAnswer) ? controls.updateAnswer(body) : controls.updateAnswer

    if (answer) return answer
    const change = body.mutation

    if (change.action === "pause") state.paused = change.paused

    if (change.action === "clear")
      entries.splice(
        0,
        entries.length,
        ...entries.filter((item) => item.state !== "pending" || item.delivery !== "queue"),
      )

    if (change.action === "delete")
      entries.splice(0, entries.length, ...entries.filter((item) => item.id !== change.id))

    if (change.action === "convert") {
      const index = entries.findIndex((item) => item.id === change.id)
      entries[index] = { ...entries[index], delivery: change.delivery }
    }

    if (change.action === "reorder")
      change.ids.forEach((id, position) => {
        const index = entries.findIndex((item) => item.id === id)
        entries[index] = { ...entries[index], position }
      })
    state.revision++

    return response()
  }

  const add = (
    id: string,
    text: string,
    delivery: SessionQueue.Delivery = "queue",
    status: SessionQueue.State = "pending",
  ) => {
    const entry = Schema.decodeUnknownSync(SessionQueue.Entry)({
      id,
      sessionID,
      delivery,
      state: status,
      position: entries.length,
      created: 0,
      payload: {
        kind: "prompt",
        text,
        agent: "build",
        model: { providerID: "opencode", id: "queue-model", variant: "default" },
      },
    })

    entries.push(entry)

    return entry
  }

  return { entries, submits, updates, state, controls, snapshot, handle, add }
}

export function legacyQueueFixture(sessionID: string, directory: string) {
  const draft = (id: string, text: string) => ({
    id,
    sessionID,
    sessionDirectory: directory,
    agent: "build",
    model: { providerID: "opencode", modelID: "queue-model" },
    variant: "default",
    context: [],
    prompt: [{ type: "text", content: text, start: 0, end: text.length }],
  })

  return {
    items: {
      [sessionID]: [
        {
          ...draft("legacy-command", "/review first\nsecond"),
          selection: { model: { providerID: "opencode", modelID: "legacy-selected" }, variant: "default" },
        },
        {
          ...draft("legacy-image", "retained image"),
          prompt: [
            { type: "text", content: "retained image", start: 0, end: 14 },
            { type: "skill", name: "research", content: "$research", start: 14, end: 23 },
            {
              type: "image",
              id: "legacy-image",
              filename: "retained.png",
              mime: "image/png",
              dataUrl: "data:image/png;base64,aGVsbG8=",
            },
          ],
        },
      ],
    },
    failed: { [sessionID]: "old interrupted browser backlog" },
    paused: {},
    edit: { untouched: { comment: "keep source metadata" } },
  }
}
