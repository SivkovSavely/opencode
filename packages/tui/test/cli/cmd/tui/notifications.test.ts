import { describe, expect, test } from "bun:test"
import Notifications from "../../../../src/feature-plugins/system/notifications"
import type { Event, PermissionRequest, QuestionRequest, Session } from "@opencode-ai/sdk/v2"
import type { TuiAttentionNotifyInput } from "@opencode-ai/plugin/tui"
import { createTuiPluginApi } from "../../../fixture/tui-plugin"

async function setup(status = "none", newer = 0) {
  const commands: unknown[] = []
  const notifications: TuiAttentionNotifyInput[] = []
  const handlers = new Map<Event["type"], ((event: Event) => void)[]>()
  const session = (id: string, title: string, parentID?: string): Session => ({
    id,
    title,
    slug: id,
    projectID: "project",
    directory: "/workspace",
    ...(parentID && { parentID }),
    version: "0.0.0-test",
    time: { created: 0, updated: 0 },
  })
  const sessions: Record<string, Session> = {
    session: { ...session("session", "Demo session"), metadata: status === "active" ? { goalStatus: status } : undefined },
    verifier: { ...session("verifier", "Hidden", "session"), metadata: { goalVerifier: true } },
    subagent: session("subagent", "Subagent session", "session"),
    abort: session("abort", "Abort session"),
    timeout: session("timeout", "Timeout session"),
  }

  const history = Array.from({ length: newer }, (_, i) => ({
    ...session(`old_${i}`, "Finished"), metadata: { goalStatus: "complete" },
  }))
  const list = async ({ limit = 100 }) => ({ data: [...history, ...Object.values(sessions)].slice(0, limit) })
  await Notifications.tui(
    createTuiPluginApi({
      client: { session: { list, get: async ({ sessionID }: { sessionID: string }) => ({ data: sessions[sessionID] }), command: async (input: unknown) => {
        commands.push(input)
        expect(input).toEqual({ sessionID: "session", directory: "/workspace", command: "goal", arguments: "" })
        return { data: { parts: [{ type: "text", text: JSON.stringify({ status }) }] } }
      } } } as never,
      attention: {
        async notify(input) {
          notifications.push(input)
          return { ok: true, notification: true, sound: true }
        },
      },
      event: {
        on: <Type extends Event["type"]>(type: Type, handler: (event: Extract<Event, { type: Type }>) => void) => {
          const list = handlers.get(type) ?? []
          const wrapped = handler as (event: Event) => void
          list.push(wrapped)
          handlers.set(type, list)
          return () => {
            handlers.set(
              type,
              (handlers.get(type) ?? []).filter((item) => item !== wrapped),
            )
          }
        },
      },
      state: {
        session: {
          get: (sessionID: string) => status === "cold" ? undefined : sessions[sessionID],
        },
      },
    }),
    undefined,
    {} as never,
  )

  return {
    commands,
    notifications,
    update(next: string) {
      status = next
      sessions.session!.metadata = { goalStatus: next }
      this.emit({ id: next, type: "session.updated", properties: { sessionID: "session", info: sessions.session! } })
    },
    emit(event: Event) {
      for (const handler of handlers.get(event.type) ?? []) handler(event)
    },
  }
}

function question(id: string, sessionID = "session"): QuestionRequest {
  return {
    id,
    sessionID,
    questions: [],
  }
}

function permission(id: string, sessionID = "session"): PermissionRequest {
  return {
    id,
    sessionID,
    permission: "edit",
    patterns: [],
    metadata: {},
    always: [],
  }
}

const questionNotification: TuiAttentionNotifyInput = {
  title: "Demo session",
  message: "Question needs input",
  notification: { when: "blurred" },
  sound: { name: "question", when: "always" },
}

const permissionNotification: TuiAttentionNotifyInput = {
  title: "Demo session",
  message: "Permission needs input",
  notification: { when: "blurred" },
  sound: { name: "permission", when: "always" },
}

describe("internal notifications TUI plugin", () => {
  test.each(["paused", "cancelled"])("%s before idle suppresses only the interrupted turn", async (status) => {
    await interrupted(status, "before busy")
    await interrupted(status, "after busy")
  })

  async function interrupted(status: string, order: "before busy" | "after busy") {
    const harness = await setup("active")
    const send = (type: "busy" | "idle") =>
      harness.emit({ id: type, type: "session.status", properties: { sessionID: "session", status: { type } } })
    if (order === "before busy") harness.update("active")
    send("busy")
    if (order === "after busy") harness.update("active")
    harness.update(status)
    await Bun.sleep(0)
    send("idle")
    expect(harness.notifications).toEqual([])
    send("busy")
    harness.update(status)
    send("idle")
    expect(harness.notifications.map((item) => item.message)).toEqual(["Session done"])
  }

  test.each(["update", "reconnect", "reconnect beyond 100 roots"])("discovers untracked active goals on %s", async (source) => {
    const harness = await setup("active", source === "reconnect beyond 100 roots" ? 250 : 0)
    if (source === "update") harness.update("active")
    else harness.emit({ id: "connected", type: "server.connected", properties: {} })
    await Bun.sleep(0)
    expect(harness.commands).toHaveLength(1)
    harness.update("complete")
    await Bun.sleep(0)
    expect(harness.notifications.map(item => item.message)).toEqual(["Session done"])
  })
  test("cold alerts resolve ordinary sessions and hide verifiers", async () => {
    const harness = await setup("cold")
    for (const sessionID of ["session", "verifier"]) {
      harness.emit({ id: "q", type: "question.asked", properties: question(sessionID, sessionID) })
      harness.emit({ id: "p", type: "permission.asked", properties: permission(sessionID, sessionID) })
      harness.emit({ id: "b", type: "session.status", properties: { sessionID, status: { type: "busy" } } })
      harness.emit({ id: "e", type: "session.error", properties: { sessionID } })
    }
    await Bun.sleep(0)
    expect(harness.notifications.map(n => n.message)).toEqual(["Question needs input", "Permission needs input", "Session error"])
  })
  test("ordinary idle skips goal status", async () => {
    const harness = await setup()
    for (const type of ["busy", "idle"] as const) {
      harness.emit({ id: type, type: "session.status", properties: { sessionID: "session", status: { type } } })
    }
    expect(harness.commands).toEqual([])
  })
  test.each(["complete", "blocked"])("waits for the parent goal to become %s once", async (status) => {
    const harness = await setup("active")
    for (const type of ["busy", "idle"] as const) {
      harness.emit({ id: type, type: "session.status", properties: { sessionID: "session", status: { type } } })
    }
    await Bun.sleep(0)
    expect(harness.notifications).toEqual([])
    harness.update(status)
    await Bun.sleep(0)
    harness.update(status)
    await Bun.sleep(0)
    expect(harness.notifications.map((item) => item.message)).toEqual(["Session done"])
  })

  test.each(["missing", "verifier"])("does not announce %s sessions", async (sessionID) => {
    const harness = await setup()
    for (const type of ["busy", "idle", "busy"] as const) {
      harness.emit({ id: type, type: "session.status", properties: { sessionID, status: { type } } })
    }
    harness.emit({ id: "error", type: "session.error", properties: { sessionID } })
    expect(harness.notifications).toEqual([])
  })

  test("notifies for question and permission requests with blurred notifications and always-on sounds", async () => {
    const harness = await setup()

    harness.emit({ id: "event-1", type: "question.asked", properties: question("question-1") })
    harness.emit({ id: "event-2", type: "permission.asked", properties: permission("permission-1") })

    expect(harness.notifications).toEqual([questionNotification, permissionNotification])
  })

  test("dedupes pending questions and permissions until they are resolved", async () => {
    const harness = await setup()

    harness.emit({ id: "event-1", type: "question.asked", properties: question("question-1") })
    harness.emit({ id: "event-2", type: "question.asked", properties: question("question-1") })
    harness.emit({
      id: "event-3",
      type: "question.replied",
      properties: { sessionID: "session", requestID: "question-1", answers: [] },
    })
    harness.emit({ id: "event-4", type: "question.asked", properties: question("question-1") })

    harness.emit({ id: "event-5", type: "permission.asked", properties: permission("permission-1") })
    harness.emit({ id: "event-6", type: "permission.asked", properties: permission("permission-1") })
    harness.emit({
      id: "event-7",
      type: "permission.replied",
      properties: { sessionID: "session", requestID: "permission-1", reply: "once" },
    })
    harness.emit({ id: "event-8", type: "permission.asked", properties: permission("permission-1") })

    expect(harness.notifications).toEqual([
      questionNotification,
      questionNotification,
      permissionNotification,
      permissionNotification,
    ])
  })

  test("notifies when an active session becomes idle and suppresses no-op idle", async () => {
    const harness = await setup()

    harness.emit({
      id: "event-1",
      type: "session.status",
      properties: { sessionID: "session", status: { type: "idle" } },
    })
    harness.emit({
      id: "event-2",
      type: "session.status",
      properties: { sessionID: "session", status: { type: "busy" } },
    })
    harness.emit({
      id: "event-3",
      type: "session.status",
      properties: { sessionID: "session", status: { type: "idle" } },
    })

    await Bun.sleep(0)
    expect(harness.notifications).toEqual([
      {
        title: "Demo session",
        message: "Session done",
        notification: { when: "blurred" },
        sound: { name: "done", when: "always" },
      },
    ])
  })

  test("uses sound-only notifications and subagent_done sound for subagent sessions", async () => {
    const harness = await setup()

    harness.emit({ id: "event-1", type: "question.asked", properties: question("question-1", "subagent") })
    harness.emit({
      id: "event-2",
      type: "session.status",
      properties: { sessionID: "subagent", status: { type: "busy" } },
    })
    harness.emit({
      id: "event-3",
      type: "session.status",
      properties: { sessionID: "subagent", status: { type: "idle" } },
    })

    expect(harness.notifications).toEqual([
      {
        title: "Subagent session",
        message: "Question needs input",
        notification: false,
        sound: { name: "question", when: "always" },
      },
      {
        title: "Subagent session",
        message: "Session done",
        notification: false,
        sound: { name: "subagent_done", when: "always" },
      },
    ])
  })

  test("notifies session errors once and suppresses the following idle done notification", async () => {
    const harness = await setup()

    harness.emit({
      id: "event-1",
      type: "session.status",
      properties: { sessionID: "session", status: { type: "busy" } },
    })
    harness.emit({
      id: "event-2",
      type: "session.error",
      properties: { sessionID: "session", error: { name: "UnknownError", data: { message: "boom" } } },
    })
    harness.emit({
      id: "event-3",
      type: "session.status",
      properties: { sessionID: "session", status: { type: "idle" } },
    })

    expect(harness.notifications).toEqual([
      {
        title: "Demo session",
        message: "Session error",
        notification: { when: "blurred" },
        sound: { name: "error", when: "always" },
      },
    ])
  })

  test("special-cases aborts and model response timeouts", async () => {
    const harness = await setup()

    harness.emit({
      id: "event-1",
      type: "session.status",
      properties: { sessionID: "abort", status: { type: "busy" } },
    })
    harness.emit({
      id: "event-2",
      type: "session.error",
      properties: { sessionID: "abort", error: { name: "MessageAbortedError", data: { message: "Aborted" } } },
    })
    harness.emit({
      id: "event-3",
      type: "session.status",
      properties: { sessionID: "timeout", status: { type: "busy" } },
    })
    harness.emit({
      id: "event-4",
      type: "session.error",
      properties: { sessionID: "timeout", error: { name: "UnknownError", data: { message: "SSE read timed out" } } },
    })

    expect(harness.notifications).toEqual([
      {
        title: "Abort session",
        message: "Session aborted",
        notification: { when: "blurred" },
        sound: { name: "error", when: "always" },
      },
      {
        title: "Timeout session",
        message: "Model stopped responding",
        notification: { when: "blurred" },
        sound: { name: "error", when: "always" },
      },
    ])
  })
})
