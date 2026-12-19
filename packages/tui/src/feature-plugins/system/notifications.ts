import type { Event, Session } from "@opencode-ai/sdk/v2"
import type { TuiAttentionSoundName, TuiPlugin, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { BuiltinTuiPlugin } from "../builtins"
import { Schema } from "effect"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ status: Schema.String })))

const id = "internal:notifications"

type SessionError = Extract<Event, { type: "session.error" }>["properties"]["error"]

function lookup(api: TuiPluginApi, sessionID: string) {
  return api.client.session.get({ sessionID }).then((result) => result.data).catch(() => undefined)
}

async function notify(api: TuiPluginApi, source: string | Session, message: string, sound: TuiAttentionSoundName) {
  const session = typeof source === "string" ? api.state.session.get(source) ?? await lookup(api, source) : source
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
  const active = new Map<string, boolean>()
  const errored = new Set<string>()
  const questions = new Set<string>()
  const permissions = new Set<string>()
  const goals = new Map<string, { reading: boolean; dirty: boolean; directory: string }>()

  async function check(sessionID: string, directory: string) {
    const goal = goals.get(sessionID) ?? { reading: false, dirty: false, directory }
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
      if (!goal.dirty && status && !/^(active|running|verifying|waiting|pending)(_|$)/.test(status)) {
        goals.delete(sessionID)
        if (status === "complete" || status === "blocked") void notify(api, sessionID, "Session done", "done")
        return
      }
    } while (goal.dirty)
    goal.reading = false
  }

  api.event.on("server.connected", async () => {
    const tracked = new Set(goals.keys())
    for (const [id, goal] of goals) void check(id, goal.directory)
    // The project list has no older-page cursor. Grow the window until it covers all roots.
    for (let limit = 100; ; limit *= 2) {
      const result = await api.client.session.list({ roots: true, limit }).catch(() => undefined)
      if (!result?.data) return
      for (const session of result.data) {
        if (session.parentID || session.metadata?.goalStatus !== "active" || tracked.has(session.id)) continue
        tracked.add(session.id)
        if (!goals.has(session.id)) void check(session.id, session.directory)
      }
      if (result.data.length < limit) return
    }
  })

  api.event.on("session.updated", (event) => {
    const session = event.properties.info
    if (session.parentID) return
    const status = session.metadata?.goalStatus
    if ((status === "paused" || status === "cancelled") && (goals.has(session.id) || active.get(session.id))) {
      goals.delete(session.id)
      active.delete(session.id)
      return
    }
    if (goals.has(session.id) || status === "active") void check(session.id, session.directory)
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

  api.event.on("session.status", async (event) => {
    const sessionID = event.properties.sessionID
    if (event.properties.status.type === "busy" || event.properties.status.type === "retry") {
      active.set(sessionID, goals.has(sessionID) || api.state.session.get(sessionID)?.metadata?.goalStatus === "active")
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

    const session = api.state.session.get(sessionID) ?? await lookup(api, sessionID)
    if (!session || active.has(sessionID)) return
    if (session.parentID) return notify(api, session, "Session done", "subagent_done")
    if (session.metadata?.goalStatus === "active") return void check(sessionID, session.directory)
    void notify(api, session, "Session done", "done")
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
