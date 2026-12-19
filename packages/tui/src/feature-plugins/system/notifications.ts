import type { Event } from "@opencode-ai/sdk/v2"
import type { TuiAttentionSoundName, TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { BuiltinTuiPlugin } from "../builtins"
import { Schema } from "effect"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ status: Schema.String })))

const id = "internal:notifications"

type SessionError = Extract<Event, { type: "session.error" }>["properties"]["error"]

function notify(api: TuiPluginApi, sessionID: string | undefined, message: string, sound: TuiAttentionSoundName) {
  const session = sessionID ? api.state.session.get(sessionID) : undefined
  if (!session || (session.parentID && session.metadata?.goalVerifier === true)) return
  const isSubagent = session?.parentID !== undefined
  void api.attention.notify({
    title: session?.title,
    message,
    notification: isSubagent ? false : { when: "blurred" },
    sound: { name: sound, when: "always" },
  })
}

function sessionErrorMessage(error: SessionError) {
  if (error?.name === "MessageAbortedError") return "Session aborted"
  const data = error?.data
  if (data && typeof data === "object" && "message" in data && data.message === "SSE read timed out") {
    return "Model stopped responding"
  }
  return "Session error"
}

const tui: TuiPlugin = async (api) => {
  const active = new Set<string>()
  const errored = new Set<string>()
  const questions = new Set<string>()
  const permissions = new Set<string>()
  const goals = new Map<string, { running: boolean; reading: boolean; dirty: boolean }>()

  async function check(sessionID: string, directory: string) {
    const goal = goals.get(sessionID) ?? { running: false, reading: false, dirty: false }
    if (goal.reading) {
      goal.dirty = true
      return
    }
    goals.set(sessionID, goal)
    goal.reading = true
    do {
      goal.dirty = false
      const result = await api.client.session.command({ sessionID, directory, command: "goal", arguments: "" }).catch(() => undefined)
      if (goals.get(sessionID) !== goal) return
      const parsed = decode(result?.data?.parts.find((part) => part.type === "text")?.text)
      const status = parsed._tag === "Some" ? parsed.value.status : undefined
      if (status && /^(active|running|verifying|waiting|pending)(_|$)/.test(status)) goal.running = true
      else if (!goal.dirty && (status || !goal.running)) {
        goals.delete(sessionID)
        if (!goal.running || status === "complete" || status === "blocked") notify(api, sessionID, "Session done", "done")
        return
      }
    } while (goal.dirty)
    goal.reading = false
  }

  api.event.on("session.updated", (event) => {
    const session = event.properties.info
    if (goals.has(session.id)) void check(session.id, session.directory)
  })

  api.event.on("session.deleted", (event) => {
    goals.delete(event.properties.info.id)
  })

  api.event.on("question.asked", (event) => {
    if (questions.has(event.properties.id)) return
    questions.add(event.properties.id)
    notify(api, event.properties.sessionID, "Question needs input", "question")
  })

  api.event.on("question.replied", (event) => {
    questions.delete(event.properties.requestID)
  })

  api.event.on("question.rejected", (event) => {
    questions.delete(event.properties.requestID)
  })

  api.event.on("permission.asked", (event) => {
    if (permissions.has(event.properties.id)) return
    permissions.add(event.properties.id)
    notify(api, event.properties.sessionID, "Permission needs input", "permission")
  })

  api.event.on("permission.replied", (event) => {
    permissions.delete(event.properties.requestID)
  })

  api.event.on("session.status", (event) => {
    const sessionID = event.properties.sessionID
    if (event.properties.status.type === "busy" || event.properties.status.type === "retry") {
      active.add(sessionID)
      goals.delete(sessionID)
      errored.delete(sessionID)
      return
    }

    if (event.properties.status.type !== "idle") return
    if (!active.has(sessionID)) return
    active.delete(sessionID)

    if (errored.has(sessionID)) {
      errored.delete(sessionID)
      return
    }

    const session = api.state.session.get(sessionID)
    if (!session) return
    if (session.parentID) return notify(api, sessionID, "Session done", "subagent_done")
    void check(sessionID, session.directory)
  })

  api.event.on("session.error", (event) => {
    const sessionID = event.properties.sessionID
    if (!sessionID) return
    if (!active.has(sessionID)) return
    errored.add(sessionID)
    notify(api, sessionID, sessionErrorMessage(event.properties.error), "error")
  })
}

const plugin: BuiltinTuiPlugin = {
  id,
  tui,
}

export default plugin
