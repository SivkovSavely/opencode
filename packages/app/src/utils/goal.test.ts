import { expect, test } from "bun:test"
import { beginGoalCommand, goalEvents, goalRunning, goalState, goalVerifier, isGoalReviewer, refreshGoal, stopGoal, updateGoal } from "./goal"
import { ServerScope } from "./server-scope"

const scope = ServerScope.local
const parts = (status: string) => [{ type: "text", text: JSON.stringify({ objective: "test", status, history: [] }) }]

test("live siblings share parent discovery and only the pending reviewer is hidden", async () => {
  let reads = 0
  const history = [{ sessionID: "ses_hidden", stage: "blind", model: "a/b", verdict: "pending" }]
  const client = { session: { command: async () => {
    reads++
    return { data: { parts: [{ type: "text", text: JSON.stringify({ objective: "work", status: "active", history }) }] } }
  } } }
  const events = goalEvents(scope, client as unknown as Parameters<typeof refreshGoal>[0]["client"], () => {})
  expect(goalVerifier({ parentID: "parent", metadata: { goalVerifier: true } })).toBe(true)
  expect(goalVerifier({ parentID: "parent" })).toBe(false)
  expect(goalVerifier({ metadata: { goalVerifier: true } })).toBe(false)
  await events.updated("/repo", "ordinary")
  expect(reads).toBe(0)
  const pending = events.verifier("/repo", "ses_parent", "ses_live")
  expect(isGoalReviewer(scope, "ses_live")).toBe(true)
  await pending
  expect(isGoalReviewer(scope, "ses_hidden")).toBe(true)
  expect(isGoalReviewer(scope, "ses_parent")).toBe(false)
  expect(reads).toBe(1)
  events.dispose()
})

test("notification lookup after reconnect registers unknown reviewers without syncing", async () => {
  const session = { parentID: "parent", metadata: { goalVerifier: true } }
  const client = { session: { get: async () => ({ data: session }) } }
  const events = goalEvents(scope, client as unknown as Parameters<typeof refreshGoal>[0]["client"], () => {})
  await events.reconnect()
  expect(isGoalReviewer(scope, "cold_child")).toBe(false)
  expect((await events.lookup("/repo", "cold_child"))?.parentID).toBe("parent")
  expect(isGoalReviewer(scope, "cold_child")).toBe(true)
  events.dispose()
})

test("unknown idle checks once and ordinary updates never poll", async () => {
  const notices: string[] = []
  let reads = 0
  const client = { session: { command: async () => {
    reads++
    return { data: { parts: [] } }
  } } }
  const events = goalEvents(scope, client as unknown as Parameters<typeof refreshGoal>[0]["client"], (_, id) => notices.push(id))
  expect(events.idle("/repo", "ordinary")).toBe(true)
  await events.updated("/repo", "ordinary")
  await events.updated("/repo", "ordinary")
  expect(notices).toEqual(["ordinary"])
  expect(reads).toBe(1)
  events.dispose()
})

test("cold discovery tracks running goals for reconnect without announcing history", async () => {
  const notices: string[] = []
  let status = "active"
  const client = { session: { command: async () => ({ data: { parts: parts(status) } }) } }
  const events = goalEvents(scope, client as unknown as Parameters<typeof refreshGoal>[0]["client"], (_, id) => notices.push(id))
  await refreshGoal({ scope, directory: "/repo", client: client as unknown as Parameters<typeof refreshGoal>[0]["client"] }, "ses_background")
  expect(notices).toEqual([])
  status = "complete"
  await events.reconnect()
  expect(notices).toEqual(["ses_background"])
  await events.verifier("/repo", "ses_unseen", "ses_old")
  expect(notices).toEqual(["ses_background"])
  events.dispose()
})

test.each(["complete", "blocked"])("a late %s touch notifies once after intermediate idle", async (status) => {
  const id = `ses_${status}`
  const notices: string[] = []
  let reads = 0
  const client = { session: { command: async () => ({ data: { parts: parts(++reads === 1 ? "active" : status) } }) } }
  const events = goalEvents(scope, client as unknown as Parameters<typeof refreshGoal>[0]["client"], (_, session) => notices.push(session))
  if (status === "blocked") updateGoal(scope, id, parts("active"))
  expect(events.idle("/repo", id)).toBe(true)
  await events.touch("/repo", id)
  expect(notices).toEqual([])
  await Promise.all(Array.from({ length: 20 }, () => events.touch("/repo", id)))
  await events.touch("/repo", "unrelated")
  expect(events.idle("/repo", id)).toBe(true)
  expect(reads).toBe(2)
  expect(notices).toEqual([id])
  events.busy(id)
  expect(events.idle("/repo", id)).toBe(true)
  await events.updated("/repo", id)
  expect(notices).toEqual([id, id])
  events.dispose()
})

test.each(["none", "complete", "blocked"])("idle discovers another client's goal over cached %s", async (status) => {
  const id = `remote_${status}`
  updateGoal(scope, id, parts(status))
  const notices: string[] = []
  const client = { session: { command: async () => ({ data: { parts: parts("active") } }) } }
  const events = goalEvents(scope, client as unknown as Parameters<typeof refreshGoal>[0]["client"], (_, id) => notices.push(id))
  expect(events.idle("/repo", id)).toBe(true)
  await events.updated("/repo", id)
  expect(goalState(scope, id)?.status).toBe("active")
  expect(notices).toEqual([])
  events.dispose()
})

test("cold status lookup restores adjudication details without a command catalog", async () => {
  const history = [
    { stage: "first", model: "a/b", verdict: "continue", sessionID: "ses_first" },
    { stage: "adjudication", model: "c/d", verdict: "complete", sessionID: "ses_judge", finding: "a\nb", resolution: "fixed" },
  ]
  const goal = { objective: "check", status: "complete", history }
  const client = { session: { command: async (request: unknown) => {
    expect(request).toEqual({ directory: "/repo", sessionID: "ses_cold", command: "goal", arguments: "" })
    return { data: { parts: [{ type: "text", text: JSON.stringify(goal) }] } }
  } } }
  await refreshGoal({ scope, directory: "/repo", client: client as unknown as Parameters<typeof refreshGoal>[0]["client"] }, "ses_cold")
  expect(goalState(scope, "ses_cold")).toEqual(goal)
  expect(isGoalReviewer(scope, "ses_judge")).toBe(true)
  expect(isGoalReviewer(scope, "ses_other")).toBe(false)
})

test("a goal command supersedes refreshes started before and during the command", async () => {
  const id = "ses_resume"
  const client = { session: { command: async () => ({ data: { parts: parts("paused") } }) } }
  const sdk = { scope, directory: "/repo", client: client as unknown as Parameters<typeof refreshGoal>[0]["client"] }
  updateGoal(scope, id, parts("none"))
  const before = refreshGoal(sdk, id)
  const current = beginGoalCommand(scope, id)
  await before
  expect(goalState(scope, id)?.status).toBe("none")
  const during = refreshGoal(sdk, id)
  if (current()) updateGoal(scope, id, parts("active"))
  await during
  expect(goalState(scope, id)?.status).toBe("active")
})

test("a delayed active status cannot undo Stop", async () => {
  const id = "ses_stop"
  const current = beginGoalCommand(scope, id)
  updateGoal(scope, id, parts("active"))
  const client = { session: { command: async () => ({ data: { parts: parts("active") } }) } }
  const pending = refreshGoal({ scope, directory: "/repo", client: client as unknown as Parameters<typeof refreshGoal>[0]["client"] }, id)
  stopGoal(scope, id)
  updateGoal(scope, id, parts("paused"))
  expect(current()).toBe(false)
  await pending
  expect(goalState(scope, id)?.status).toBe("paused")
})

test("waiting and verification keep Stop available; malformed status does not clear history", () => {
  const row = { stage: "blind", variant: "low", model: "a/b", verdict: "pending", sessionID: "ses_child" }
  const goal = { objective: "check", status: "verifying", history: [row] }
  updateGoal(scope, "ses_review", [{ type: "text", text: JSON.stringify(goal) }])
  updateGoal(scope, "ses_review", [{ type: "text", text: "bad" }])
  expect(goalState(scope, "ses_review")).toEqual(goal)
  expect(goalRunning("verifying")).toBe(true)
  expect(goalRunning("waiting")).toBe(true)
  expect(goalRunning("complete")).toBe(false)
})
